"""``python3 -m hyb2analysis compare|coverage|viewpoint`` (NumPy, no R).

``compare`` makes each sample's contact map as the desktop's comparisons do
(:func:`coverage.write_contact`, or an inter-RNA map counted as the web
counts it) and runs :func:`differential.compare`.  ``coverage`` and
``viewpoint`` read a .hyb(.gz) or an analysis index (:func:`index.build`) and
give the same cells and profiles from either (:func:`query.contact_bins`,
:func:`query.viewpoint`). All HYB paths use the web/index record parser.
Packed contact keys require positions no greater than ``_MAX_POSITION``;
oversized per-record expansions fail rather than silently dropping long arms.
Each command also draws a small SVG.  They take over from the removed
``hyb2_compare``, ``hyb2_coverage`` and ``plot_viewpoint`` scripts.
"""
from __future__ import annotations

import argparse
import gzip
import json
import math
import os
import sys
import tempfile
import zlib
from pathlib import Path
from typing import Any, Dict, Iterator, List, NamedTuple, Optional, Sequence, Tuple

import numpy as np

from . import coverage, differential, hybfile, query
from .compare_svg import (
    SIMILARITY_HIGH_COLOR,
    _MAX_SVG_CELLS,
    _SVG_GRID_TARGET,
    _cielab_color,
    _differential_colors,
    _downsample_heatmap,
    _fmt_tick,
    _lab_to_srgb,
    _lerp_color,
    _nice_ticks,
    _render_differential_svg,
    _render_heatmap_svg,
    _render_viewpoint_svg,
    _srgb_to_lab,
)

BIN_SIZE = coverage.BIN_SIZE
_SQLITE_MAGIC = b"SQLite format 3\x00"
# Positions must fit the packed cell key. Bound expansion memory by cells,
# not arm length: long, narrow rectangles remain valid contacts.
_MAX_POSITION = 2 ** 31 - 1
_CHUNK = 16384
_BATCH_CELLS = 1 << 22
_SHIFT = 1 << 32


def _is_sqlite(path: Path) -> bool:
    if path.suffix.lower() in (".sqlite", ".sqlite3", ".hyb2idx", ".db"):
        return True
    try:
        with open(path, "rb") as handle:
            return handle.read(len(_SQLITE_MAGIC)) == _SQLITE_MAGIC
    except OSError:
        return False


def _is_contact_path(path: Path) -> bool:
    name = path.name.lower()
    return name.endswith(".contact.txt") or name.endswith(".contact.tsv")


def _sample_stem(path: Path) -> str:
    name = path.name
    for suffix in (".contact.txt", ".contact.tsv", ".hyb.gz", ".hyb", ".txt", ".tsv", ".gz"):
        if name.lower().endswith(suffix):
            return name[: -len(suffix)] or path.stem
    return path.stem


def _unique_names(paths: Sequence[Path]) -> List[str]:
    """Sample names from the file names; each also gives its own contact file
    name (``_safe_filename``, compared without case)."""
    taken: set = set()
    out: List[str] = []
    for path in paths:
        base = name = _sample_stem(path)
        count = 1
        while _safe_filename(name).lower() in taken:
            count += 1
            name = f"{base}_{count}"
        taken.add(_safe_filename(name).lower())
        out.append(name)
    return out


def _safe_filename(text: str) -> str:
    return "".join(c if c.isalnum() or c in "._-" else "_" for c in text)


def _check_output_paths(inputs: Sequence[Optional[Path]], outputs: Sequence[Path]) -> None:
    """Check the whole batch before writing, including symlink and hard-link aliases."""
    seen = {}
    for group, writing in ((inputs, False), (outputs, True)):
        for path in group:
            if path is None:
                continue
            keys = [str(path.resolve()).casefold()]
            try:
                stat = path.stat()
            except FileNotFoundError:
                pass
            else:
                if stat.st_ino:
                    keys.append((stat.st_dev, stat.st_ino))
            for key in keys:
                if writing and key in seen:
                    raise ValueError(f"output path collision: {path} conflicts with {seen[key]}")
                seen[key] = path


def _hyb_lines(hyb: Path) -> Iterator[bytes]:
    """The lines of a .hyb, gzip-compressed or not (told by its first bytes)."""
    try:
        yield from hybfile.file_lines(hyb)
    except (EOFError, zlib.error, gzip.BadGzipFile) as error:  # a truncated or corrupt .gz
        raise ValueError(f"{hyb}: {error}") from error


def _warn_skipped(hyb: Path, skipped: Dict[str, int]) -> None:
    if skipped.get("invalid"):
        print(f"warning: {hyb}: skipped {skipped['invalid']} lines that are not .hyb records", file=sys.stderr)


def _is_homodimer(record: hybfile.Record) -> bool:
    """The web's homodimer proxy (``query.HOMODIMER``): both arms on one RNA, overlap score >= 5."""
    return record.gene1 == record.gene2 and record.overlap is not None and record.overlap >= 5


def _materialize_plain_hyb(hyb: Path, tmp_dir: Path) -> Path:
    """Return a plain uncompressed .hyb path for ``coverage.write_contact``."""
    if not hybfile.is_gzip(hyb):
        return hyb
    plain = tmp_dir / "plain.hyb"
    with open(plain, "wb") as dst:
        dst.writelines(_hyb_lines(hyb))
    return plain


def _parse_condition(value: str, lineno: int, table_path: Path) -> str:
    norm = value.strip().lower()
    if norm in ("condition_one", "one", "1"):
        return "condition_one"
    if norm in ("condition_two", "two", "2"):
        return "condition_two"
    if norm in ("", "-"):
        raise ValueError(f"{table_path}:{lineno}: condition label must not be empty")
    return value.strip()


def _resolve_table_path(raw: str, table_dir: Path) -> Path:
    path = Path(raw).expanduser()
    if not path.is_absolute() and not path.exists():
        candidate = table_dir / path
        if candidate.exists():
            return candidate
    return path


class Entry(NamedTuple):
    hyb: Optional[Path]
    contact: Optional[Path]
    condition: str
    gene: Optional[str]
    library_size: Optional[float]


def _parse_sample_table(table_path: Path) -> List[Entry]:
    """Read paths, condition labels and optional genes or read coverage.

    Columns are TAB-separated, or whitespace-separated in a line without a
    TAB: ``<hyb or contact.txt> <condition>``, hyb2_compare's
    ``<hyb> <contact.txt> <condition>`` (``-`` for no contact.txt), or those
    three columns plus focal-RNA read coverage. Numeric fourth-column values
    select coverage for the whole table; every sample must then supply a
    finite positive value. Text fourth columns retain the legacy gene IDs
    (``-a`` overrides them). A ``coverage`` or ``gene`` header disambiguates.
    ``#`` lines and a header row are skipped; relative paths are found from
    the working directory, else from the table's directory.
    """
    if not table_path.is_file():
        raise ValueError(f"sample table not found: {table_path}")
    rows = []
    fourth_column = ""
    table_dir = table_path.parent
    lines = table_path.read_text(encoding="utf-8-sig").splitlines()
    for lineno, raw_line in enumerate(lines, start=1):
        stripped = raw_line.strip()
        if not stripped or stripped.startswith("#"):
            continue
        cols = [c.strip() for c in (raw_line.split("\t") if "\t" in raw_line else stripped.split())]
        if len(cols) not in (2, 3, 4):
            raise ValueError(f"{table_path}:{lineno}: expected 2, 3 or 4 columns, got {len(cols)}")
        condition = cols[1] if len(cols) == 2 else cols[2]
        # A real condition can itself be named "group" or "condition".
        if (not rows and condition.lower() in ("condition", "group", "cond")
                and cols[0].lower() in ("hyb", "contact", "file", "sample", "hyb_file", "contact_file")):
            fourth_column = cols[3].lower() if len(cols) == 4 else ""
            continue
        try:
            library_size = float(cols[3]) if len(cols) == 4 else None
        except ValueError:
            library_size = None
        rows.append((lineno, cols, library_size))
    if not rows:
        raise ValueError(f"sample table is empty: {table_path}")

    coverage_column = fourth_column in ("coverage", "library_size", "reads") or (
        fourth_column not in ("gene", "gene_id") and any(size is not None for _, _, size in rows)
    )
    entries: List[Entry] = []
    for lineno, cols, library_size in rows:
        condition = _parse_condition(cols[1] if len(cols) == 2 else cols[2], lineno, table_path)
        if coverage_column:
            if library_size is None or not math.isfinite(library_size) or library_size <= 0:
                raise ValueError(f"{table_path}:{lineno}: fourth-column read coverage must be finite and positive "
                                 "for every sample; do not mix coverage and gene columns")
            gene = None
        else:
            library_size = None
            gene = cols[3] if len(cols) == 4 and cols[3] not in ("", "-") else None
        if len(cols) >= 3:
            hyb_raw, contact_raw = cols[0], cols[1]
            hyb = None if hyb_raw in ("", "-") else _resolve_table_path(hyb_raw, table_dir)
            contact = None if contact_raw in ("", "-") else _resolve_table_path(contact_raw, table_dir)
            if hyb is None and contact is None:
                raise ValueError(f"{table_path}:{lineno}: both hyb and contact columns are empty")
        else:
            item = _resolve_table_path(cols[0], table_dir)
            if _is_contact_path(item):
                hyb, contact = None, item
            else:
                hyb, contact = item, None
        entries.append(Entry(hyb, contact, condition, gene, library_size))
    return entries


def _iter_hyb_pair_arms(
    hyb: Path,
    gene_x: str,
    gene_y: str,
    skipped: Dict[str, int],
    *,
    homodimer: Optional[str] = None,
    measure: str = "records",
):
    """Yield ``(x_start, x_end, y_start, y_end, weight)`` for ``gene_x`` x ``gene_y``.

    When ``gene_x != gene_y``, arms on ``(gene_y, gene_x)`` are swapped so ``x``
    always belongs to ``gene_x`` and ``y`` to ``gene_y``.  ``homodimer``
    ``"only"`` keeps the homodimer-proxy hybrids and ``"exclude"`` drops them,
    so ``"only"`` leaves an inter-RNA map empty (as ``query.contact_bins``).
    Positions past ``_MAX_POSITION`` fail the map instead of dropping records
    or overflowing packed keys. Arm length does not change eligibility.
    """
    gx = gene_x.encode("utf-8")
    gy = gene_y.encode("utf-8")
    same = gx == gy
    for rec in hybfile.records(hyb, skipped):
        if rec.gene1 == gx and rec.gene2 == gy:
            s1, e1, s2, e2 = rec.start1, rec.end1, rec.start2, rec.end2
        elif not same and rec.gene1 == gy and rec.gene2 == gx:
            s1, e1, s2, e2 = rec.start2, rec.end2, rec.start1, rec.end1
        else:
            continue
        if homodimer is not None and _is_homodimer(rec) != (homodimer == "only"):
            continue
        if max(s1, e1, s2, e2) > _MAX_POSITION:
            raise ValueError(f"contact arm coordinates exceed {_MAX_POSITION}")
        if measure == "reads":
            w = int(rec.reads)
        elif measure == "support":
            w = int(rec.support)
        else:
            w = 1
        if w:
            yield s1, e1, s2, e2, w


def _hyb_contact_cells(
    hyb: Path,
    gene_x: str,
    gene_y: str,
    skipped: Dict[str, int],
    *,
    bin_size: int = BIN_SIZE,
    measure: str = "records",
    homodimer: Optional[str] = None,
) -> Tuple[np.ndarray, np.ndarray, np.ndarray, int]:
    """Compute ``(x_bins, y_bins, counts, record_count)`` for ``gene_x`` x ``gene_y``."""
    parts_keys: List[np.ndarray] = []
    parts_counts: List[np.ndarray] = []
    records = 0

    def flush(batch: List[Tuple[int, int, int, int, int]]) -> None:
        arr = np.asarray(batch, dtype=np.int64)
        bins = arr[:, :4] // bin_size
        a, b, e, f = bins[:, 0], bins[:, 1], bins[:, 2], bins[:, 3]
        nx, ny = b - a + 1, f - e + 1
        cells = nx * ny
        owner = np.repeat(np.arange(len(cells)), cells)
        offset = np.arange(int(cells.sum()), dtype=np.int64) - np.repeat(np.cumsum(cells) - cells, cells)
        keys = (a[owner] + offset // ny[owner]) * bin_size * _SHIFT + (e[owner] + offset % ny[owner]) * bin_size
        if measure == "records":  # every weight is 1: counting is a plain sort, not an argsort
            unique, counts = np.unique(keys, return_counts=True)
        else:
            unique, inverse = np.unique(keys, return_inverse=True)
            counts = np.zeros(len(unique), dtype=np.int64)
            differential.accumulate_counts(counts, inverse, arr[owner, 4])
        parts_keys.append(unique)
        parts_counts.append(counts)

    batch: List[Tuple[int, int, int, int, int]] = []
    cells = 0
    for s1, e1, s2, e2, w in _iter_hyb_pair_arms(hyb, gene_x, gene_y, skipped, homodimer=homodimer, measure=measure):
        size = (e1 // bin_size - s1 // bin_size + 1) * (e2 // bin_size - s2 // bin_size + 1)
        if size > _BATCH_CELLS:
            raise ValueError("a hybrid covers too many contact cells; use coverage with a larger --bin-size")
        if batch and (len(batch) >= _CHUNK or cells + size > _BATCH_CELLS):
            flush(batch)
            batch, cells = [], 0
        batch.append((s1, e1, s2, e2, w))
        records += 1
        cells += size
    if batch:
        flush(batch)
    if not parts_keys:
        empty = np.zeros(0, dtype=np.int64)
        return empty, empty, empty, 0
    keys = np.concatenate(parts_keys)
    counts = np.concatenate(parts_counts)
    unique, inverse = np.unique(keys, return_inverse=True)
    merged = np.zeros(len(unique), dtype=np.int64)
    differential.accumulate_counts(merged, inverse, counts)
    xs = (unique // _SHIFT).astype(np.int64)
    ys = (unique % _SHIFT).astype(np.int64)
    return xs, ys, merged, records


def _write_contact_tsv(path: Path, gene_x: str, gene_y: str, xs: Sequence[int], ys: Sequence[int], counts: Sequence[int],
                       *, bin_size: int = BIN_SIZE, measure: str = "records") -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix="." + path.name + ".", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(f"# hybrids between {gene_x} and {gene_y}\n")
            if bin_size != BIN_SIZE or measure != "records":
                handle.write(f"# hyb2-contact bin_size={bin_size} measure={measure}\n")
            if len(xs):
                handle.write("x\ty\tcount\n")
                for x, y, c in zip(xs, ys, counts):
                    handle.write(f"{int(x)}\t{int(y)}\t{int(c)}\n")
        os.replace(tmp, path)
    except BaseException:
        Path(tmp).unlink(missing_ok=True)
        raise
    return path


def _build_contact_file(hyb: Path, gene: str, out_path: Path, skipped: Optional[Dict[str, int]] = None) -> Path:
    """``coverage.write_contact`` (hyb2_coverage's contact.txt, as the desktop makes it) of a .hyb(.gz)."""
    with tempfile.TemporaryDirectory() as tmp:
        return coverage.write_contact(_materialize_plain_hyb(hyb, Path(tmp)), gene, out_path, skipped=skipped)


def _read_fasta_gene_length(fasta: Path, gene: str) -> Optional[int]:
    from . import reference

    if not fasta.is_file():
        raise ValueError(f"reference FASTA not found: {fasta}")
    opener = gzip.open if fasta.name.lower().endswith(".gz") else open
    length = None
    # Exhaust all records: a duplicate after the requested RNA is invalid too.
    for name, _, chunks in reference.fasta_record_chunks(
            fasta, open_text=lambda path: opener(path, "rt", encoding="utf-8", errors="replace")):
        if name == gene:
            length = sum(len(chunk) for chunk in chunks)
    return length


def _hyb_viewpoint(
    hyb: Path,
    gene: str,
    start: Optional[int],
    end: Optional[int],
    *,
    partner: Optional[str] = None,
    measure: str = "records",
    bin_size: int = 1,
    homodimer: Optional[str] = None,
    ref_length: Optional[int] = None,
    skipped: Optional[Dict[str, int]] = None,
) -> Dict[str, Any]:
    """``query.viewpoint`` of a .hyb: the same bins, records and default range."""
    target = gene.encode("utf-8")
    other = partner.encode("utf-8") if partner else None
    arms: List[Tuple[int, int, int, float]] = []  # (record number, start, end, weight)
    # the default end: the gene's last arm end in any record, as the index's genes.max_end
    obs_max: Optional[int] = None

    for number, rec in enumerate(hybfile.records(hyb, {} if skipped is None else skipped)):
        for name, end_ in ((rec.gene1, rec.end1), (rec.gene2, rec.end2)):
            if name == target and (obs_max is None or end_ > obs_max):
                obs_max = end_
        on1 = rec.gene1 == target and (other is None or rec.gene2 == other)
        on2 = rec.gene2 == target and (other is None or rec.gene1 == other)
        if not (on1 or on2):
            continue
        # homodimers are intramolecular: "only" leaves out every inter-RNA record
        if homodimer is not None and _is_homodimer(rec) != (homodimer == "only"):
            continue
        if measure == "reads":
            w = float(rec.reads)
        elif measure == "support":
            w = float(rec.support)
        else:
            w = 1.0
        if on1:
            arms.append((number, rec.start1, rec.end1, w))
        if on2:
            arms.append((number, rec.start2, rec.end2, w))

    lo = start if start is not None else 1
    hi = end if end is not None else (ref_length if ref_length is not None else obs_max)
    if hi is not None and lo > hi:
        raise ValueError("start must not exceed end")
    query._check_range_limit(gene, lo, hi, ref_length, obs_max)
    out = {
        "gene": gene,
        "partner": partner,
        "start": lo,
        "end": hi,
        "length": ref_length if ref_length is not None else obs_max,
        "bin_size": bin_size,
        "measure": measure,
        "records": 0,
        "bins": {"start": [], "end": [], "value": []},
        "max": 0.0,
    }
    if hi is None or hi < 1:
        return out
    profile = query._ProfileBins(lo, hi, bin_size)
    records = 0
    previous = None
    for offset in range(0, len(arms), _CHUNK):
        left, right, weights = [], [], []
        for number, s, e, w in arms[offset:offset + _CHUNK]:
            if s <= hi and e >= lo:
                if number != previous:  # both arms of a record are adjacent
                    records += 1
                    previous = number
                left.append(max(s, lo))
                right.append(min(e, hi))
                weights.append(w)
        if left:
            profile.add(np.asarray(left), np.asarray(right), np.asarray(weights))
    values = profile.means()
    out.update({
        "records": records,
        "bin_size": profile.width,
        "bins": {"start": profile.starts.tolist(), "end": profile.ends.tolist(), "value": values.tolist()},
        "max": float(values.max()) if len(values) else 0.0,
    })
    return out


# ---------------------------------------------------------------------------
# Pure-Python SVG plotting (zero external dependencies)
# SVG rendering and CIELAB colour helpers live in compare_svg.py and are
# re-exported above for callers and tests importing them from compare_cli.
# ---------------------------------------------------------------------------
# Subcommand runners
# ---------------------------------------------------------------------------

def run_compare(args: argparse.Namespace) -> int:
    if args.input is not None and (args.one or args.two):
        raise ValueError("pass either -i/--input or --one/--two, not both")
    if args.input is not None:
        entries = _parse_sample_table(args.input)
    else:
        if not args.one or not args.two:
            raise ValueError("pass -i/--input sample table OR both --one and --two")
        entries = [Entry(None, path, condition, None, None) if _is_contact_path(path)
                   else Entry(path, None, condition, None, None)
                   for condition, paths in (("condition_one", args.one), ("condition_two", args.two)) for path in paths]

    # differential.compare's checks, made before anything is written
    if args.min_count < 0:
        raise ValueError("-m/--min-count must not be negative")
    if args.range < 0:
        raise ValueError("-r/--range must not be negative")
    if args.similarity_min < 1:
        raise ValueError("--similarity-min must be at least 1")
    if not 0 < args.padj <= 1:
        raise ValueError("--padj must be in (0, 1]")
    if not 0 < args.alpha <= 1:
        raise ValueError("--alpha must be in (0, 1]")
    if not 0 < args.quantile <= 1:
        raise ValueError("-q/--quantile must be in (0, 1]")

    names = _unique_names([entry.hyb if entry.hyb is not None else entry.contact for entry in entries])
    conditions = list(dict.fromkeys(entry.condition for entry in entries))
    if len(conditions) != 2 or len(entries) < 3:
        raise ValueError("a comparison needs exactly two conditions and at least three samples")
    # Named conditions use first appearance for the contrast. Legacy aliases
    # keep one/two semantics even when the condition-two rows come first.
    if set(conditions) == {"condition_one", "condition_two"}:
        conditions = ["condition_one", "condition_two"]
    condition_one = [entry.condition == conditions[0] for entry in entries]
    library_sizes = [entry.library_size for entry in entries] if entries[0].library_size is not None else None
    # As the desktop's comparisons (desktop/runtime/compare.py): a sample's map
    # is of its own gene (-a overrides the table's gene column) and, with -b,
    # of that gene x -b. Always rebuild from a supplied HYB: cached contacts
    # may contain counts from older parsers. Contact-only inputs stay usable.
    out_dir = Path(args.out_dir)
    targets = [out_dir / filename for filename in (
        "results.tsv", "significant.tsv", "interactions.tsv", "similarity.tsv",
        "summary.json", "differential_map.svg", "similarity_heatmap.svg",
    )]
    plan = []
    sources = {}
    for name, (hyb, contact, _, row_gene, _) in zip(names, entries):
        gene = args.gene or row_gene
        partner = args.gene2 or gene
        if hyb is None:
            if not contact.is_file():
                raise ValueError(f"contact file not found: {contact}")
            plan.append((name, None, contact, gene, partner))
        elif not gene:
            raise ValueError(f"{name}: give the gene of its contact map (-a/--gene, or a gene column in the "
                             "-i table) to make the map from the .hyb; coverage tables require -a/--gene")
        elif not hyb.is_file():
            raise ValueError(f"HYB file not found: {hyb}")
        else:
            tag = _safe_filename(gene if partner == gene else f"{gene}__{partner}")
            target = out_dir / "contacts" / f"{_safe_filename(name)}.{tag}.contact.txt"
            targets.append(target)
            plan.append((name, hyb, target, gene, partner))
        source = hyb if hyb is not None else contact
        info = source.stat()
        identity = (info.st_dev, info.st_ino) if info.st_ino else source.resolve()
        if identity in sources:
            raise ValueError(f"duplicate sample: {source} refers to the same file as {sources[identity]}")
        sources[identity] = source

    inputs = [args.input] + [p for entry in entries for p in (entry.hyb, entry.contact)]
    _check_output_paths(inputs, targets)

    normalization = None  # differential.compare's "supplied-target-rna" for a coverage column
    if library_sizes is None:
        library_sizes, normalization = differential.rna_library_sizes(
            [hyb for _, hyb, _, _, _ in plan], [gene for _, _, _, gene, _ in plan])
        if library_sizes is None:
            print("warning: contact-only inputs have no target-RNA library sizes, so size factors are "
                  "median-of-ratios; give HYB files or a coverage column to normalize by RNA reads", file=sys.stderr)

    out_dir.mkdir(parents=True, exist_ok=True)
    contacts: List[Path] = []
    for _, hyb, out_contact, gene, partner in plan:
        if hyb is None:
            contacts.append(out_contact)
            continue
        if partner == gene:
            skipped_fast: Dict[str, int] = {}
            contacts.append(_build_contact_file(hyb, gene, out_contact, skipped=skipped_fast))
            _warn_skipped(hyb, skipped_fast)
            continue
        skipped: Dict[str, int] = {}
        xs, ys, counts, _ = _hyb_contact_cells(hyb, gene, partner, skipped)
        _warn_skipped(hyb, skipped)
        contacts.append(_write_contact_tsv(out_contact, gene, partner, xs.tolist(), ys.tolist(), counts.tolist()))

    summary = differential.compare(
        contacts,
        names,
        condition_one,
        out_dir,
        min_count=args.min_count,
        radius=args.range,
        alpha=args.alpha,
        padj_cutoff=args.padj,
        similarity_min=args.similarity_min,
        library_sizes=library_sizes,
        normalization=normalization,
    )

    genes = sorted({gene for _, _, _, gene, _ in plan if gene})
    partners = sorted({partner for _, _, _, _, partner in plan if partner})
    axis_x = " / ".join(genes) + " (nt)" if genes else "Arm 1 (nt)"
    axis_y = " / ".join(partners) + " (nt)" if partners else "Arm 2 (nt)"
    max_coord = float(summary.get("max_coordinate", 0)) + BIN_SIZE
    default_labels = {"condition_one": "Condition 1", "condition_two": "Condition 2"}
    label_one = args.label_one or default_labels.get(conditions[0], conditions[0])
    label_two = args.label_two or default_labels.get(conditions[1], conditions[1])
    summary.update(label_one=label_one, label_two=label_two)
    differential._atomic_text(out_dir / "summary.json", lambda handle: json.dump(summary, handle, indent=2))

    _render_differential_svg(
        out_dir / "differential_map.svg",
        # results.tsv and significant.tsv share the same column-based reader.
        results=differential.read_significant(out_dir / "results.tsv"),
        label_one=label_one,
        label_two=label_two,
        description=f"Arm 1: {axis_x}; Arm 2: {axis_y}.",
    )

    sim = differential.read_similarity(out_dir / "similarity.tsv")
    sim_vals = sim["count"]
    sim_min = float(min(sim_vals)) if sim_vals else 0.0
    sim_cap = max(1.0, float(np.quantile(sim_vals, args.quantile))) if sim_vals else 0.0
    _render_heatmap_svg(
        out_dir / "similarity_heatmap.svg",
        title=f"Similarity Heatmap ({label_one} & {label_two})",
        subtitle=(
            f"shared cells: {len(sim_vals)} | min count: {args.similarity_min} | "
            f"{int(round(args.quantile * 100))}% cap: {_fmt_tick(sim_cap)}"
        ),
        xlabel=axis_x,
        ylabel=axis_y,
        legend_title="Min count",
        xs=sim["x"],
        ys=sim["y"],
        values=sim_vals,
        bin_size=BIN_SIZE,
        max_x=max_coord if max_coord > BIN_SIZE else None,
        max_y=max_coord if max_coord > BIN_SIZE else None,
        diverging=False,
        vmin=sim_min,
        vmax=sim_cap,
        high_color=SIMILARITY_HIGH_COLOR,
        cielab=True,
        empty_message="No shared contact cells",
    )

    print(str(out_dir))
    return 0


def _resolve_output_targets(out: Optional[Path], default_dir: Path, default_tsv_name: str, svg_name: str, tsv_exts: Tuple[str, ...]) -> Tuple[Path, Path]:
    """The table and SVG paths for ``-o`` (a directory, or a table file); the
    writers make the directory, so a failed run leaves none behind."""
    if out is None:
        out_dir = default_dir
        return out_dir / default_tsv_name, out_dir / svg_name
    if out.is_dir() or not out.name.lower().endswith(tsv_exts):
        return out / default_tsv_name, out / svg_name
    return out, out.parent / svg_name


def run_coverage(args: argparse.Namespace) -> int:
    src = Path(args.input)
    if not src.is_file():
        raise ValueError(f"input file not found: {src}")
    if not 1 <= args.bin_size <= 100_000:  # the bin sizes query.contact_bins takes
        raise ValueError("--bin-size must be from 1 to 100000")
    if not 0 < args.quantile <= 1:
        raise ValueError("-q/--quantile must be in (0, 1]")

    homodimer = None if args.homodimer == "all" else args.homodimer
    partner = args.gene2 or args.gene
    stem = _sample_stem(src)
    gene_tag = _safe_filename(args.gene if partner == args.gene else f"{args.gene}-{partner}")
    tsv_path, svg_path = _resolve_output_targets(
        args.out, src.parent, f"{stem}.{gene_tag}.contact.txt", "contact_map.svg", (".txt", ".tsv")
    )
    _check_output_paths([src], [tsv_path, svg_path])

    if _is_sqlite(src):
        try:
            data = query.contact_bins(
                [src],
                args.gene,
                bin_size=args.bin_size,
                gene2=args.gene2,
                measure=args.measure,
                orientation="both" if partner != args.gene else "oriented",
                fixed_bin=True,
                homodimer=homodimer,
            )
        finally:
            query.close_all()
        xs, ys, counts = data["x"], data["y"], data["count"]
        _write_contact_tsv(tsv_path, args.gene, partner, xs, ys, counts, bin_size=args.bin_size, measure=args.measure)
    else:
        if partner == args.gene and args.bin_size == BIN_SIZE and args.measure == "records" and homodimer is None:
            skipped_fast: Dict[str, int] = {}
            _build_contact_file(src, args.gene, tsv_path, skipped=skipped_fast)
            _warn_skipped(src, skipped_fast)
            keys, table = differential.count_table([tsv_path])
            xs = (keys // _SHIFT).tolist()
            ys = (keys % _SHIFT).tolist()
            counts = table[:, 0].tolist() if len(keys) else []
        else:
            skipped: Dict[str, int] = {}
            x_arr, y_arr, c_arr, _ = _hyb_contact_cells(
                src, args.gene, partner, skipped, bin_size=args.bin_size, measure=args.measure, homodimer=homodimer
            )
            _warn_skipped(src, skipped)
            xs, ys, counts = x_arr.tolist(), y_arr.tolist(), c_arr.tolist()
            _write_contact_tsv(tsv_path, args.gene, partner, xs, ys, counts, bin_size=args.bin_size, measure=args.measure)

    cap = float(np.quantile(counts, args.quantile)) if counts else 0.0
    cell_contributions = int(sum(counts))
    pair_label = args.gene if partner == args.gene else f"{args.gene} x {partner}"
    _render_heatmap_svg(
        svg_path,
        title=f"Contact Density Map: {pair_label}",
        subtitle=(
            f"cells: {len(counts)} | cell contributions ({args.measure}): {cell_contributions} | bin: {args.bin_size} nt | "
            f"{int(round(args.quantile * 100))}% cap: {_fmt_tick(cap)}"
        ),
        xlabel=f"{args.gene} (nt)",
        ylabel=f"{partner} (nt)",
        legend_title="Count",
        xs=xs,
        ys=ys,
        values=counts,
        bin_size=args.bin_size,
        diverging=False,
        vmin=0.0,
        vmax=cap,
        high_color=(17, 24, 39),
        empty_message=f"No contacts found for {pair_label}",
    )

    print(str(tsv_path))
    return 0


def run_viewpoint(args: argparse.Namespace) -> int:
    src = Path(args.input)
    if not src.is_file():
        raise ValueError(f"input file not found: {src}")
    if not 1 <= args.bin_size <= 100_000:  # the bin sizes query.viewpoint takes
        raise ValueError("--bin-size must be from 1 to 100000")
    if args.start is not None and args.start < 1:
        raise ValueError("--start must be at least 1")
    if args.end is not None and args.end < 1:
        raise ValueError("--end must be at least 1")
    if args.start is not None and args.end is not None and args.start > args.end:
        raise ValueError("--start must not exceed --end")

    lengths: Optional[Dict[str, int]] = None
    ref_len: Optional[int] = None
    if args.reference is not None:
        try:
            ref_len = _read_fasta_gene_length(args.reference, args.gene)
        except (EOFError, zlib.error) as error:  # a truncated or corrupt .gz
            raise ValueError(f"{args.reference}: {error}") from error
        if ref_len is None:
            raise ValueError(f"gene {args.gene!r} not found in reference {args.reference}")
        lengths = {args.gene: ref_len}

    homodimer = None if args.homodimer == "all" else args.homodimer
    stem = _sample_stem(src)
    gene_tag = _safe_filename(args.gene if not args.gene2 else f"{args.gene}_{args.gene2}")
    gplot_path, svg_path = _resolve_output_targets(
        args.out, src.parent, f"{stem}_{gene_tag}.gplot", "viewpoint.svg", (".gplot", ".tsv", ".txt")
    )
    _check_output_paths([src, args.reference], [gplot_path, svg_path])

    # both paths: from --start (default 1) to --end, else the gene's length
    # in -d, else the gene's last arm end
    if _is_sqlite(src):
        try:
            data = query.viewpoint(
                [src],
                args.gene,
                start=args.start or 1,
                end=args.end if args.end is not None else ref_len,
                partner=args.gene2,
                measure=args.measure,
                bin_size=args.bin_size,
                lengths=lengths,
                homodimer=homodimer,
            )
        finally:
            query.close_all()
    else:
        skipped: Dict[str, int] = {}
        data = _hyb_viewpoint(
            src,
            args.gene,
            args.start,
            args.end,
            partner=args.gene2,
            measure=args.measure,
            bin_size=args.bin_size,
            homodimer=homodimer,
            ref_length=ref_len,
            skipped=skipped,
        )
        _warn_skipped(src, skipped)

    starts = data["bins"]["start"]
    ends = data["bins"]["end"]
    values = data["bins"]["value"]
    span_end = data["end"] or 0

    gplot_path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(prefix="." + gplot_path.name + ".", suffix=".tmp", dir=str(gplot_path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
            handle.write(f"#{stem}_{gene_tag}_{span_end}\n")
            for pos, val in zip(starts, values):
                fval = float(val)
                val_str = str(int(fval)) if fval.is_integer() else str(fval)
                handle.write(f"{int(pos)}\t{val_str}\n")
        os.replace(tmp, gplot_path)
    except BaseException:
        Path(tmp).unlink(missing_ok=True)
        raise

    pair_label = args.gene if not args.gene2 else f"{args.gene} (partner: {args.gene2})"
    _render_viewpoint_svg(
        svg_path,
        title=f"Viewpoint Coverage: {pair_label}",
        subtitle=(
            f"records: {data['records']} | bin: {data['bin_size']} nt | "
            f"peak ({args.measure}): {_fmt_tick(float(data['max']))}"
        ),
        ylabel=f"Coverage ({args.measure})",
        starts=starts,
        ends=ends,
        values=values,
        x_min=int(data["start"]),
        x_max=data["end"],
    )

    print(str(gplot_path))
    return 0


class _Parser(argparse.ArgumentParser):
    """Usage errors as one line on stderr, exit status 2 (subcommand parsers share the class)."""

    def error(self, message: str):
        self.exit(2, f"{self.prog}: error: {message} (see --help)\n")


def build_parser() -> argparse.ArgumentParser:
    parser = _Parser(
        prog="hyb2analysis",
        description="Pure-Python HYB2 analysis CLI (differential comparison, contact maps, viewpoints)",
    )
    sub = parser.add_subparsers(dest="command", required=True)

    p_cmp = sub.add_parser("compare", help="Differential interaction analysis and SVG heatmaps",
                           description="Use each sample file once. Contact-only inputs require 10-nt record counts. "
                                       "For older files without metadata, verify the bin size and measure before use.")
    p_cmp.add_argument("-i", "--input", type=Path, default=None,
                       help="Sample table: <hyb or contact.txt> <condition>, or <hyb> <contact.txt or -> <condition> "
                            "[<coverage or gene>]. Numeric fourth columns supply positive focal-RNA read coverage "
                            "for every sample; text columns are legacy gene IDs (headers coverage/gene disambiguate). "
                            "Use exactly two condition labels: first vs second, or legacy condition_one/condition_two "
                            "(aliases one/two, 1/2). A supplied HYB always rebuilds the map (-a or a gene column is "
                            "required); contact.txt is used only without a HYB")
    p_cmp.add_argument("--one", action="extend", nargs="+", type=Path, default=[],
                       help="Condition 1 .hyb or .contact.txt files")
    p_cmp.add_argument("--two", action="extend", nargs="+", type=Path, default=[],
                       help="Condition 2 .hyb or .contact.txt files")
    p_cmp.add_argument("-a", "--gene", default=None,
                       help="Gene of the contact maps made from .hyb inputs (overrides the -i table's gene column)")
    p_cmp.add_argument("-b", "--gene2", default=None, help="Optional second gene ID for inter-RNA maps")
    defaults = differential.DEFAULTS  # also the desktop's (desktop/runtime/compare.py)
    p_cmp.add_argument("-m", "--min-count", type=int, default=defaults["min_count"],
                       help="Cells are tested when their count over all samples exceeds this (default %(default)s)")
    p_cmp.add_argument("-r", "--range", type=int, default=defaults["range"],
                       help="Interaction merge radius in nt (default %(default)s)")
    p_cmp.add_argument("--alpha", type=float, default=defaults["alpha"],
                       help="DESeq2 independent filtering alpha (default %(default)s)")
    p_cmp.add_argument("--padj", type=float, default=defaults["padj_cutoff"],
                       help="Adjusted p-value cutoff (default %(default)s)")
    p_cmp.add_argument("--similarity-min", type=int, default=1, help="Minimum count per condition in similarity.tsv (default 1)")
    p_cmp.add_argument("-q", "--quantile", type=float, default=0.95, help="Color scale upper quantile for similarity SVG (default 0.95)")
    p_cmp.add_argument("--label-one", default=None, help="Display label for condition 1")
    p_cmp.add_argument("--label-two", default=None, help="Display label for condition 2")
    p_cmp.add_argument("-o", "--out-dir", type=Path, required=True, help="Output directory")
    p_cmp.set_defaults(func=run_compare)

    p_cov = sub.add_parser("coverage", help="Contact map TSV (.contact.txt) and contact_map.svg")
    p_cov.add_argument("-i", "--input", type=Path, required=True, help="Input .hyb(.gz) or .sqlite/.hyb2idx index")
    p_cov.add_argument("-a", "--gene", required=True, help="Target gene ID")
    p_cov.add_argument("-b", "--gene2", default=None, help="Optional second gene ID for inter-RNA maps")
    p_cov.add_argument("-o", "--out", type=Path, default=None, help="Output .contact.txt file or output directory")
    p_cov.add_argument("--bin-size", type=int, default=BIN_SIZE, help="Bin size in nt, 1 to 100000 (default 10)")
    p_cov.add_argument("-q", "--quantile", type=float, default=0.95, help="Color scale upper quantile (default 0.95)")
    p_cov.add_argument("--measure", choices=("records", "support", "reads"), default="records", help="Count weighting (default records)")
    p_cov.add_argument("--homodimer", choices=("all", "only", "exclude"), default="all", help="Homodimer handling (default all)")
    p_cov.set_defaults(func=run_coverage)

    p_vp = sub.add_parser("viewpoint", help="1D viewpoint coverage TSV (.gplot) and viewpoint.svg")
    p_vp.add_argument("-i", "--input", type=Path, required=True, help="Input .hyb(.gz) or .sqlite/.hyb2idx index")
    p_vp.add_argument("-a", "--gene", required=True, help="Viewpoint gene ID")
    p_vp.add_argument("-b", "--gene2", default=None, help="Optional partner gene ID")
    p_vp.add_argument("-d", "--reference", type=Path, default=None, help="Optional reference FASTA for gene length")
    p_vp.add_argument("--start", type=int, default=None, help="1-based start coordinate")
    p_vp.add_argument("--end", type=int, default=None, help="1-based end coordinate")
    p_vp.add_argument("--bin-size", type=int, default=1, help="Bin size in nt, 1 to 100000 (default 1)")
    p_vp.add_argument("--measure", choices=("records", "support", "reads"), default="records", help="Count weighting (default records)")
    p_vp.add_argument("--homodimer", choices=("all", "only", "exclude"), default="all", help="Homodimer handling (default all)")
    p_vp.add_argument("-o", "--out", type=Path, default=None, help="Output .gplot file or output directory")
    p_vp.set_defaults(func=run_viewpoint)

    return parser


def main(argv: Optional[Sequence[str]] = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return args.func(args)
    except (ValueError, OSError) as error:
        print("error: " + " ".join(str(error).splitlines()), file=sys.stderr)
        return 2
