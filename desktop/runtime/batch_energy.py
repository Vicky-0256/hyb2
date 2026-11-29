"""HYB binding energies: column 3 of a sample's .hyb, recalculated.

Bridge operation ``batch_energy_run`` (a task).  Request::

    {"operation": "batch_energy_run", "project_path": ..., "task_id": ..., "run_dir": ...,
     "sample_id": ..., "workers": 4,
     "parameters": {"engine": "rnaduplex" | "rnacofold" | "cplcofold" | "cplcofold-pk",
                    "records": "all" | "filtered", "filters": {<analysis_hybrids filters>}}}

As the web's "HYB binding energies" tool (web/batch-tools.js): the two arms
of each chosen record are cut from the sample's reference (columns 4, 7, 8
and 10, 13, 14; 1-based, inclusive, T read as U) and cofolded with

* ``rnacofold``: ViennaRNA RNAcofold MFE, default model (37 C), as the
  HYB2 pipeline computes the dG column (hyb2pipe.energy). Each arm may also
  pair with itself;
* ``rnaduplex``: explicit ViennaRNA RNAduplex (intermolecular pairs only,
  37 C). Arms that form no pair keep their energy (noted in the audit);
* ``cplcofold``: CPLcofold (``cplfold.fold`` through
  web/cplfold/cplfold_web.py) with the web batch's settings: DP09, no HYB
  evidence, beam 200, energy delta 5, three phase-1 candidates, pseudoknots
  off;
* ``cplcofold-pk``: the same with the pseudoknot phase, whose DP09 term is
  an experimental ranking score, not a validated free energy.

``records: "filtered"`` takes the rows matching ``filters`` (the Interactions
page's) in the sample's analysis index, which must be built from the
current .hyb.  Only column 3 of updated rows changes (two decimals);
comments, invalid rows, extra columns and line endings are kept.  Rows
that are unmapped, antisense, ambiguous, over the length limit (2,000 nt
of both arms for RNAduplex and RNAcofold, 500 for CPLcofold) or not chosen keep their
energy and are listed in the audit.

The run directory gets ``energies.hyb``, ``audit.tsv`` (line id status
old_energy new_energy note), ``parameters.json`` and
``hyb2-energies-<engine>.zip`` (the three under ``hyb2-energies-<engine>/``,
as the web's ZIP), plus ``progress.json`` and ``result.json``. When energies
change, a new analysis index is built beside the result and the sample
switches to this working copy atomically. Original inputs and old outputs
are never overwritten.
"""
from __future__ import annotations

import gzip
import hashlib
import json
import math
import os
import re
import sys
import time
import zipfile
from concurrent.futures import ProcessPoolExecutor, as_completed
from multiprocessing import get_context
from pathlib import Path
from typing import Any, Dict, List, Optional, Set, Tuple

from hyb2analysis.reference import read_fasta
from hyb2analysis.fold_text import checked_fold_text

from . import trust as _trust
from .name_matching import fasta_id_for_rna
from .project import _atomic_write_json, _mutate_manifest, load_manifest, safe_relative_path, validate_project_directory
from .structure import ProgressWriter, _now, load_cplfold_web, stop_pool
from .task_paths import evidence_inputs, resolve_run_dir, safe_task_id

# The web batch's engines: label, combined arm limit, pairs per job.
ENGINES: Dict[str, Dict[str, Any]] = {
    "rnaduplex": {"name": "ViennaRNA RNAduplex", "max_length": 2000, "chunk": 2000},
    "rnacofold": {"name": "ViennaRNA RNAcofold", "max_length": 2000, "chunk": 64},
    "cplcofold": {"name": "CPLcofold, pseudoknots off", "max_length": 500, "chunk": 4, "pseudoknots": False},
    "cplcofold-pk": {"name": "CPLcofold, pseudoknots allowed (DP09 ranking score)", "max_length": 500, "chunk": 4,
                     "pseudoknots": True},
}
# Fixed preset shown on the desktop Binding energies page and saved in parameters.json.
# Beam 200 reaches RNAcofold's MFE on nested arm pairs; with pseudoknots, three
# phase-1 candidates can find lower energies than the RNA Structure task's one.
CPLCOFOLD_SETTINGS = {"beamSize": 200, "energyDelta": 5, "maxPhase1": 3, "energyModel": "DP09", "alpha": 0.0, "beta": 0.0}
BATCH_LIMIT = 2000
AUDIT_HEADER = "line\tid\tstatus\told_energy\tnew_energy\tnote"
INVALID_ENERGY_NOTE = "invalid energy returned"
NO_HYBRID_NOTE = "RNAduplex found no pair between the arms"
def _parameters(raw: Any) -> Dict[str, Any]:
    raw = raw if isinstance(raw, dict) else {}
    unknown = sorted(set(raw) - {"engine", "records", "filters"})
    if unknown:
        raise ValueError("unknown batch energy parameters: " + ", ".join(unknown))
    engine = raw.get("engine", "rnacofold")
    if engine not in ENGINES:
        raise ValueError("engine must be rnaduplex, rnacofold, cplcofold or cplcofold-pk")
    records = raw.get("records", "all")
    if records not in ("all", "filtered"):
        raise ValueError("records must be 'all' or 'filtered'")
    filters = raw.get("filters")
    if filters is not None and not isinstance(filters, dict):
        raise ValueError("filters must be an object")
    return {"engine": engine, "records": records, "filters": dict(filters or {}) if records == "filtered" else None}


# ---------------------------------------------------------------------------
# records and arms
# ---------------------------------------------------------------------------

def _pipeline_modules(root: Path) -> Tuple[Any, Any, Any]:
    """hyb2analysis (hybfile, index, query): the rules that decide which lines are records."""
    package = Path(root) / "pipeline"
    if not (package / "hyb2analysis" / "__init__.py").is_file():
        raise ValueError("the analysis backend (hyb2analysis) is not bundled")
    if str(package) not in sys.path:
        sys.path.insert(0, str(package))
    from hyb2analysis import hybfile, index, query

    return hybfile, index, query


def _is_record(hybfile: Any, index: Any, line: bytes) -> bool:
    """A valid record, as the analysis index counts them (its ids are their ordinals)."""
    if index._fast_parse(line.split(b"\t")) is not None:
        return True
    try:
        return hybfile.parse(line) is not None
    except ValueError:
        return False


def _open_hyb(path: Path):
    return gzip.open(path, "rb") if str(path).endswith(".gz") else open(path, "rb", buffering=1 << 20)


def reference_sequences(path: Path) -> Dict[str, str]:
    """Name -> sequence; names as read_fasta gives them (the .hyb gene IDs)."""
    return {name: sequence for name, sequence in read_fasta(path)}


def arms(cols: List[str], sequences: Dict[str, str], max_length: int, engine_label: str,
         matches: Optional[Dict[str, str]] = None) -> Tuple[str, str]:
    """The two arm sequences of a .hyb row (web: Hyb2Batch.prepareEnergy); ValueError says why not."""
    if len(cols) < 15:
        raise ValueError("Incomplete HYB row")
    out = []
    for name_col, start_col, end_col in ((3, 6, 7), (9, 12, 13)):
        name = cols[name_col].strip()
        sequence = sequences.get(fasta_id_for_rna(name, matches) if matches else name)
        if sequence is None:
            raise ValueError("No mapped FASTA for " + name)
        try:
            start, end = int(cols[start_col].strip()), int(cols[end_col].strip())
        except ValueError:
            start = end = 0
        if start < 1 or end < start:
            raise ValueError("Invalid or antisense reference interval")
        if end > len(sequence):
            raise ValueError("Interval exceeds FASTA length")
        try:
            out.append(checked_fold_text(sequence[start - 1:end]))
        except ValueError as error:
            raise ValueError("Unsupported or ambiguous reference bases") from error
    total = len(out[0]) + len(out[1])
    if total > BATCH_LIMIT:
        raise ValueError(f"Combined arms exceed the {BATCH_LIMIT:,} nt batch limit")
    if total > max_length:
        raise ValueError(f"Combined arms exceed the {max_length:,} nt {engine_label} limit")
    return out[0], out[1]


def rewrite_energy(line: bytes, energy: float) -> bytes:
    """Column 3 replaced by ``energy`` with two decimals; everything else as it was."""
    parts = line.split(b"\t", 3)
    parts[2] = ("%.2f" % energy).encode("ascii")
    return b"\t".join(parts)


# ---------------------------------------------------------------------------
# folding
# ---------------------------------------------------------------------------

def fold_pairs(root: str, engine: str, pairs: List[Tuple[str, str]]) -> List[float]:
    """The binding energy of each (arm 1, arm 2), kcal/mol, two decimals."""
    if engine == "rnacofold":
        from .energy import cofold

        return [cofold(a, b) for a, b in pairs]
    spec = ENGINES[engine]
    module = load_cplfold_web(Path(root))
    out = []
    for a, b in pairs:
        result = module.fold({"sequence": a, "sequenceTwo": b, "evidenceMode": "none", "evidenceArms": [],
                              "allowPseudoknot": spec["pseudoknots"], "maxSequenceLength": spec["max_length"],
                              **CPLCOFOLD_SETTINGS}, host="desktop", hard_max_length=spec["max_length"])
        energy = result.get("energy")
        if isinstance(energy, bool) or not isinstance(energy, (int, float)) or not math.isfinite(energy):
            raise ValueError("CPLcofold returned no energy")
        out.append(round(float(energy), 2))
    return out


def _fold_chunk(root: str, engine: str, start: int, pairs: List[Tuple[str, str]]) -> Tuple[int, List[float]]:
    return start, fold_pairs(root, engine, pairs)


def _worker_init(root: str, engine: str) -> None:
    os.environ["NUMBA_NUM_THREADS"] = "1"
    if engine == "rnacofold":
        return
    try:
        import numba

        numba.set_num_threads(1)
    except (ImportError, AttributeError, ValueError):
        pass
    load_cplfold_web(Path(root))


def _pipe_energy(root: Path) -> Any:
    """The shared pipeline's ViennaRNA energy backends."""
    package = Path(root) / "pipeline"
    if str(package) not in sys.path:
        sys.path.insert(0, str(package))
    from hyb2pipe import energy

    return energy


def engine_version(root: Path, engine: str) -> Optional[str]:
    if engine in ("rnaduplex", "rnacofold"):
        from .energy import vienna_version

        version = vienna_version()
        return "ViennaRNA " + version if version else None
    try:
        return "CPLfold " + str(getattr(load_cplfold_web(root), "CPLFOLD_SOURCE_REVISION", "?"))
    except (OSError, ImportError):
        return None


# ---------------------------------------------------------------------------
# filtered records
# ---------------------------------------------------------------------------

def _index_path(project: Path, sample: Dict[str, Any]) -> Path:
    index = (sample.get("outputs") or {}).get("index") if isinstance(sample.get("outputs"), dict) else None
    if not isinstance(index, str) or not index:
        raise ValueError("the sample has no analysis index yet: build it on the Data page to use the Interactions filters")
    if os.path.isabs(index):
        _trust.require(project, index, "sample index")
        return Path(index).resolve()
    if not safe_relative_path(index):
        raise ValueError("sample index must be a project-relative or absolute path")
    target = (project / index).resolve()
    if project not in target.parents:
        raise ValueError("sample index escapes the project")
    return target


def selected_ids(root: Path, index_path: Path, hyb_path: Path, filters: Dict[str, Any]) -> Set[int]:
    """Ids (valid-record ordinals) of the index rows matching ``filters``."""
    _, _, query = _pipeline_modules(root)
    meta = query._get(index_path).meta
    stat = hyb_path.stat()
    if stat.st_size != meta.get("source_size") or stat.st_mtime_ns != meta.get("source_mtime_ns"):
        raise ValueError("the sample's analysis index is older than its .hyb file: rebuild the index first")
    ids: Set[int] = set()
    offset = 0
    while True:
        page = query.hybrids([index_path], filters, query.MAX_LIMIT, offset, order="file", with_sequence=False)
        rows = page["rows"]
        ids.update(int(row["id"]) for row in rows)
        offset += len(rows)
        if not rows or offset >= page["total"]:
            return ids


# ---------------------------------------------------------------------------
# task
# ---------------------------------------------------------------------------

def _tsv(value: Any) -> str:
    return re.sub(r"[\t\r\n]", " ", "" if value is None else str(value))


def _workers(request: Dict[str, Any], jobs: int) -> int:
    value = request.get("workers", 1)
    if isinstance(value, bool) or not isinstance(value, int) or value < 1:
        raise ValueError("workers must be a positive integer")
    return max(1, min(value, os.cpu_count() or 1, jobs))


def _duration(seconds: float) -> str:
    seconds = max(1, round(seconds))
    return f"{seconds} s" if seconds < 90 else f"{round(seconds / 60)} min" if seconds < 5400 else f"{seconds / 3600:.1f} h"


def _batch_energy_run(request: Dict[str, Any], repo_root: Optional[Path], state: Dict[str, Any]) -> Dict[str, Any]:
    started = time.monotonic()
    root = Path(repo_root or Path(__file__).resolve().parents[2]).resolve()
    raw_path = request.get("project_path")
    if not isinstance(raw_path, str) or not raw_path.strip():
        raise ValueError("project path must be a non-empty string")
    project = Path(raw_path).expanduser().resolve()
    errors = validate_project_directory(project)
    if errors:
        raise ValueError("invalid project: " + "; ".join(errors))
    task_id = safe_task_id(request.get("task_id"), "batch-energy-")
    sample_id = request.get("sample_id")
    if not isinstance(sample_id, str) or not sample_id:
        raise ValueError("sample_id is required")
    params = _parameters(request.get("parameters"))
    engine = ENGINES[params["engine"]]
    duplex = params["engine"] == "rnaduplex"
    manifest = load_manifest(project)
    sample = next((s for s in manifest.get("samples") or [] if isinstance(s, dict) and s.get("id") == sample_id), None)
    if sample is None:
        raise ValueError(f"unknown sample: {sample_id}")
    reference_record = next((r for r in manifest.get("references") or [] if r.get("id") == sample.get("reference_id")), None)
    inputs = evidence_inputs(project, {"sample_ids": [sample_id]})
    hyb_path, reference = inputs["hyb_paths"][0], inputs["reference"]
    reference_stat = reference.stat()
    run_dir = resolve_run_dir(project, task_id, request.get("run_dir"))
    state.update(run_dir=run_dir, task_id=task_id)
    progress = ProgressWriter(run_dir)

    progress("prepare", "reading the reference", None, None, units="none", force=True)
    sequences = reference_sequences(reference)
    chosen: Optional[Set[int]] = None
    if params["records"] == "filtered":
        progress("prepare", "selecting the records matching the Interactions filters", None, None, units="none", force=True)
        chosen = selected_ids(root, _index_path(project, sample), hyb_path, params["filters"])
    hybfile, index, _ = _pipeline_modules(root)

    # 1. the records, their arms or why they keep their energy
    total_bytes = hyb_path.stat().st_size
    label = "CPLcofold" if params["engine"].startswith("cplcofold") else "batch"
    notes: List[Tuple[int, str, str, Optional[int], str]] = []  # line, id, old, item, note
    pairs: List[Tuple[str, str]] = []
    source_digest = hashlib.sha256()
    with _open_hyb(hyb_path) as handle:
        record = 0
        for line_no, line in enumerate(hybfile.lines(handle), 1):
            source_digest.update(line)
            if not _is_record(hybfile, index, line):
                continue
            record += 1
            cols = line.rstrip(b"\r\n").decode("utf-8", "replace").split("\t")
            rid, old = cols[0].lstrip("﻿"), cols[2] if len(cols) > 2 else ""
            if chosen is not None and record not in chosen:
                notes.append((line_no, rid, old, None, "not selected by the Interactions filters"))
                continue
            try:
                pairs.append(arms(cols, sequences, engine["max_length"], label, inputs["matches"]))
                notes.append((line_no, rid, old, len(pairs) - 1, ""))
            except ValueError as error:
                notes.append((line_no, rid, old, None, str(error)))
            if record % 20000 == 0:
                progress("read", "reading the .hyb records", None, None, units="none")
    if not notes:
        raise ValueError("No HYB records available.")

    # 2. fold, chunk by chunk; energies come back in input order
    energies: List[Optional[float]] = [None] * len(pairs)
    chunk = engine["chunk"]
    starts = list(range(0, len(pairs), chunk))
    workers = _workers(request, max(len(pairs) // 500 if duplex else len(starts), 1))
    fold_started = time.monotonic()
    done = 0

    def report() -> None:
        left = len(pairs) - done
        rate = done / max(time.monotonic() - fold_started, 1e-9)
        tail = f"; about {_duration(left / rate)} left." if done and left else "."
        progress("fold", f"{done:,} / {len(pairs):,} energies calculated with {engine['name']} on {workers} "
                 f"worker{'s' if workers != 1 else ''}{tail}", done, len(pairs), units="records")

    progress("fold", f"starting {engine['name']} for {len(pairs):,} records", 0, len(pairs), units="records", force=True)
    if duplex:
        # the pipeline's RNAduplex folder, chunk by chunk; None: the arms form no pair
        energy_module = _pipe_energy(root)
        try:
            folder = energy_module.duplex_folder(workers)
        except energy_module.EnergyUnavailable as error:
            raise ValueError(str(error)) from error
        for start in starts:
            energies[start:start + chunk] = folder(pairs[start:start + chunk])
            done += len(pairs[start:start + chunk])
            report()
    elif workers <= 1:
        for start in starts:
            energies[start:start + chunk] = fold_pairs(str(root), params["engine"], pairs[start:start + chunk])
            done += len(pairs[start:start + chunk])
            report()
    else:
        pool = ProcessPoolExecutor(max_workers=workers, mp_context=get_context("spawn"), initializer=_worker_init,
                                   initargs=(str(root), params["engine"]))
        try:
            futures = [pool.submit(_fold_chunk, str(root), params["engine"], start, pairs[start:start + chunk]) for start in starts]
            for future in as_completed(futures):
                start, values = future.result()
                energies[start:start + len(values)] = values
                done += len(values)
                report()
        except BaseException:
            # one failing chunk fails the run now: the chunks not started
            # are dropped and the run does not wait for the running ones
            stop_pool(pool)
            raise
        pool.shutdown(wait=True)
    fold_seconds = time.monotonic() - fold_started

    # 3. the updated .hyb (only column 3 of updated rows), audit and parameters
    progress("write", "writing the updated .hyb", None, None, units="none", force=True)
    audit = [AUDIT_HEADER]
    updates: Dict[int, Tuple[str, float]] = {}
    updated = unchanged = 0
    for line_no, rid, old, item, note in notes:
        if item is None:
            unchanged += 1
            audit.append("\t".join(_tsv(v) for v in (line_no, rid, "unchanged", old, old, note)))
            continue
        energy = energies[item]
        if energy is None or not math.isfinite(energy):
            # one bad fold keeps its row's energy (noted in the audit)
            # instead of failing the whole run
            unchanged += 1
            note = NO_HYBRID_NOTE if duplex and energy is None else INVALID_ENERGY_NOTE
            audit.append("\t".join(_tsv(v) for v in (line_no, rid, "unchanged", old, old, note)))
            continue
        updates[line_no] = (old, energy)
        updated += 1
        audit.append("\t".join(_tsv(v) for v in (line_no, rid, "updated", old, "%.2f" % energy, "")))
    out_hyb = run_dir / "energies.hyb"
    temporary = out_hyb.with_name("." + out_hyb.name + ".tmp")
    try:
        written_digest = hashlib.sha256()
        source_stat = hyb_path.stat()
        with _open_hyb(hyb_path) as source, open(temporary, "wb") as target:
            for line_no, line in enumerate(hybfile.lines(source), 1):
                written_digest.update(line)
                update = updates.get(line_no)
                if update is not None:
                    parts = line.split(b"\t", 3)
                    if len(parts) < 4 or parts[2].decode("utf-8", "replace") != update[0]:
                        raise ValueError(f"Source row changed at line {line_no}")
                    line = rewrite_energy(line, update[1])
                target.write(line)
        # Linked inputs can change while folding. Include every source byte,
        # including skipped rows and EOF, before publishing any result files.
        if written_digest.digest() != source_digest.digest():
            raise ValueError("Source HYB changed during energy calculation; calculate again.")
        os.replace(temporary, out_hyb)
    finally:
        temporary.unlink(missing_ok=True)
    audit_text = "\n".join(audit) + "\n"
    (run_dir / "audit.tsv").write_text(audit_text, encoding="utf-8")
    metadata = {
        "engine": engine["name"],
        "engineVersion": engine_version(root, params["engine"]),
        "temperature": 37,
        "minimumLoop": 3 if params["engine"] == "rnacofold" else None,
        "energyModel": {"rnacofold": "Turner 2004 (ViennaRNA default)",
                        "rnaduplex": "Turner 2004 (ViennaRNA default), intermolecular pairs only"}.get(params["engine"], "CPLfold DP09"),
        "pseudoknots": params["engine"] == "cplcofold-pk",
        "cplcofold": dict(CPLCOFOLD_SETTINGS, evidence="none") if params["engine"].startswith("cplcofold") else None,
        "executable": None,  # every engine runs in-process
        "records": "interaction-filters" if params["records"] == "filtered" else "all",
        "filters": params["filters"],
        "updated": updated, "unchanged": unchanged, "validRecords": len(notes),
        "workers": workers, "elapsedSeconds": round(fold_seconds, 1),
        "sample": sample_id, "sourceFile": hyb_path.name, "reference": reference.name,
        "maximumCombinedArmLength": engine["max_length"], "completedAt": _now(),
    }
    parameters_text = json.dumps(metadata, indent=2) + "\n"
    (run_dir / "parameters.json").write_text(parameters_text, encoding="utf-8")
    base = "hyb2-energies-" + params["engine"]
    archive = run_dir / (base + ".zip")
    with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.write(out_hyb, base + "/energies.hyb")
        zf.writestr(base + "/audit.tsv", audit_text)
        zf.writestr(base + "/parameters.json", parameters_text)
    out_index = run_dir / "energies.index.sqlite"
    if updated:
        progress("index", "indexing the updated HYB for the analysis table", None, None, units="none", force=True)
        index.build(out_hyb, out_index, progress=lambda done, total:
                    progress("index", "indexing the updated HYB", done, total))

        def publish(current_manifest: Dict[str, Any]) -> None:
            current = next((s for s in current_manifest["samples"] if s.get("id") == sample_id), None)
            current_reference = next((r for r in current_manifest["references"] if r.get("id") == sample.get("reference_id")), None)
            if current is None or any(current.get(key) != sample.get(key) for key in
                                      ("created_at", "reads", "outputs", "stages", "reference_id")) \
                    or current_reference != reference_record:
                raise ValueError("Sample or reference mapping changed during energy calculation; calculate again.")
            for path, before in ((hyb_path, source_stat), (reference, reference_stat)):
                after = path.stat()
                if (after.st_size, after.st_mtime_ns) != (before.st_size, before.st_mtime_ns):
                    raise ValueError("Source HYB or reference changed during energy calculation; calculate again.")
            status_path = run_dir / "status.json"
            if status_path.is_file() and json.loads(status_path.read_text()).get("status") in ("cancelling", "cancelled"):
                raise ValueError("Energy calculation cancelled; the active dataset is unchanged.")
            # One manifest write exposes both the HYB and its index. A failed
            # build or stale task cannot leave a half-updated analysis dataset.
            current["outputs"].update(hyb=out_hyb.relative_to(project).as_posix(),
                                      index=out_index.relative_to(project).as_posix())
            current["stages"]["index"] = {"status": "succeeded", "task_id": task_id, "updated_at": _now()}
            current["energy"] = {"source": "computed", "engine": params["engine"], "program": engine["name"],
                                 "version": metadata["engineVersion"], "parameters": parameters_text.strip(),
                                 "scope": f"{updated} of {len(notes)} records updated; other rows retain their previous energy",
                                 "recorded_at": _now()}

    summary = {"updated": updated, "unchanged": unchanged, "valid_records": len(notes), "engine": params["engine"],
               "engine_name": engine["name"], "records": params["records"], "sample_id": sample_id,
               "source_file": hyb_path.name, "workers": workers}
    message = (f"{updated:,} energies updated with {engine['name']} in {_duration(time.monotonic() - started)}; "
               f"{unchanged:,} valid rows unchanged. Comments and unparsed source lines are preserved. Download the audit for details.")
    result = {"ok": True, "status": "succeeded", "task_id": task_id, "run_dir": str(run_dir), "output": str(out_hyb),
              "outputs": {"hyb": str(out_hyb), "audit": str(run_dir / "audit.tsv"), "parameters": str(run_dir / "parameters.json"),
                          "zip": str(archive), **({"index": str(out_index)} if updated else {})},
              "summary": summary, "message": message, "seconds": round(time.monotonic() - started, 2)}
    _atomic_write_json(run_dir / "result.json", result)
    if updated:
        _mutate_manifest(project, publish)
    progress("done", message, None, None, units="none", force=True)
    return result


def batch_energy_run(request: Dict[str, Any], repo_root: Optional[Path] = None) -> Dict[str, Any]:
    """Bridge entry point; failures after the run directory exists go to result.json."""
    state: Dict[str, Any] = {}
    try:
        return _batch_energy_run(request, repo_root, state)
    except Exception as error:  # noqa: BLE001 - every failure must reach result.json
        run_dir = state.get("run_dir")
        if run_dir is None:
            raise
        result = {"ok": False, "status": "failed", "task_id": state.get("task_id"), "run_dir": str(run_dir),
                  "error": str(error) or error.__class__.__name__}
        ProgressWriter(run_dir)("failed", result["error"], None, None, units="none", force=True)
        _atomic_write_json(run_dir / "result.json", result)
        return result
