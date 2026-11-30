"""Folding energy of each hybrid's two arms, the .hyb dG column (``-e 1``).

Default: ViennaRNA's ``RNAduplex`` on each hybrid's own two arms
(``duplex_folder``, ``add_line_energies_file``), with intermolecular pairs only.
``energy_engine="rnacofold"`` also allows each arm to fold internally.
``add_energies`` and ``add_energies_file`` retain the original hyb2 read-ID
assignment, with the same default engine; pass an explicit RNAcofold folder
for legacy comparisons. New pipeline runs use per-row assignment.

Deliberate fix: the legacy ``sed 's/ /\\t/g'`` turned RNAcofold's ``( -9.50)``
into a dG value with an embedded TAB, shifting every later column for
|dG| < 10.  Here dG is always written as a plain ``%.2f`` number.
"""
from __future__ import annotations

import os
import re
import shutil
import subprocess
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path
from typing import Callable, Dict, Iterable, List, Optional, Sequence, Tuple

from . import awk

Folder = Callable[[Sequence[Tuple[str, str]]], List[Optional[float]]]


class _CommandFolder:
    """Use the same executable for every chunk and for the run record."""

    def __init__(self, executable: str,
                 fold_chunk: Callable[[str, Sequence[Tuple[str, str]]], List[Optional[float]]]) -> None:
        self.executable = os.path.abspath(executable)
        self._fold_chunk = fold_chunk

    def __call__(self, pairs: Sequence[Tuple[str, str]]) -> List[Optional[float]]:
        return self._fold_chunk(self.executable, list(pairs))


class EnergyUnavailable(RuntimeError):
    pass


def reference_table(fasta_lines: Iterable[str]) -> Dict[str, str]:
    """``fasta2tab.awk`` followed by awk ``seq[$1] = $2`` (first header word)."""
    rows: List[List[str]] = []
    for raw in fasta_lines:
        line = raw.rstrip("\n")
        if line.startswith("#") or line == "":
            continue
        if line.startswith(">"):
            rows.append([line[1:] + "\t"])
        elif rows:
            rows[-1].append(line)
    table: Dict[str, str] = {}
    for row in rows:
        f = awk.fields("".join(row))
        table[awk.field(f, 1)] = awk.field(f, 2)
    return table


def bit_pairs(hyb_lines: Iterable[str], table: Dict[str, str]) -> List[Tuple[str, str, str]]:
    """(energy_key, bit1_seq, bit2_seq) for every sense/sense hybrid."""
    return [pair for pair in (bit_pair(line, table) for line in hyb_lines) if pair is not None]


def bit_pair(line: str, table: Dict[str, str]) -> Optional[Tuple[str, str, str]]:
    f = awk.fields(line)
    get = lambda n: awk.field(f, n)
    if awk.compare(get(8), get(7)) < 0 or awk.compare(get(14), get(13)) < 0:
        return None
    s1 = awk.substr(table.get(get(4), ""), awk.to_num(get(7)), 1 + awk.to_num(get(8)) - awk.to_num(get(7)))
    s2 = awk.substr(table.get(get(10), ""), awk.to_num(get(13)), 1 + awk.to_num(get(14)) - awk.to_num(get(13)))
    return (pair_key(f), s1, s2)


def pair_key(f: List[str]) -> str:
    # add_dG keys energies by the first two '_'-separated parts of the bit name
    key = _PAIR_KEY.match("%s_%s_%s_%s" % (awk.field(f, 1), awk.field(f, 4), awk.field(f, 7), awk.field(f, 8)))
    return key.group(1) if key else ""


_PAIR_KEY = re.compile(r"^([^_]*_[^_]*)")
_SIMPLE_ID = re.compile(r"[^_]*_[^_]*")
_ALNUM = re.compile(r"[a-zA-Z0-9]")
_DIGIT = re.compile(r"[0-9]")


def _passthrough(cols: List[str]) -> bool:
    return cols[0].startswith("#") or not _ALNUM.search(cols[0])


def _with_dg(cols: List[str], value: str) -> str:
    if len(cols) < 3:
        cols += [""] * (3 - len(cols))
    cols[2] = value if _DIGIT.search(value) else "."
    return "\t".join(cols)


# Folded pairs kept between chunks of one file; cleared when full, so memory stays bounded.
_FOLD_CACHE_LIMIT = 200_000


def _fold_unique(folder: Folder, pairs: Sequence[Tuple[str, str]], cache: Dict[Tuple[str, str], Optional[float]]
                 ) -> List[Optional[float]]:
    """``folder(pairs)``, folding each distinct arm pair once.  Reads that
    collapse to one hybrid repeat the same pair, and every pair folds
    independently, so the values are those of folding every pair."""
    new: Dict[Tuple[str, str], Optional[float]] = {}
    for pair in pairs:
        if pair not in cache and pair not in new:
            new[pair] = None
    todo = list(new)
    new.update(zip(todo, folder(todo)))
    out = [cache[pair] if pair in cache else new[pair] for pair in pairs]
    if len(cache) + len(new) > _FOLD_CACHE_LIMIT:
        cache.clear()
    cache.update(new)
    return out


def add_energies_file(src: Path, dst: Path, fasta_lines: Iterable[str], tmp_dir: Path, folder: Optional[Folder] = None,
                      workers: Optional[int] = None, chunk: int = 50000) -> None:
    """``add_energies`` over a file, folding ``chunk`` hybrids at a time.

    ``add_energies`` looks dG up by the whole read ID in a table keyed by
    the first two '_'-parts of each pair's name, the last pair winning.  A
    line can only receive its own pair's dG unless keys repeat or cross
    between lines; a first pass with a Bloom filter finds such keys
    (``shared``) and only those go through an exact global table.
    """
    from .collapse import iter_file
    from .extsort import Bloom

    folder = folder or engine_folder(DEFAULT_ENGINE, workers)
    table = reference_table(fasta_lines)
    seen = Bloom(16)
    shared = set()
    for line in iter_file(src):
        cols = line.split("\t")
        f = awk.fields(line)
        lookup = None if _passthrough(cols) else cols[0]
        own = pair_key(f) if not (awk.compare(awk.field(f, 8), awk.field(f, 7)) < 0
                                  or awk.compare(awk.field(f, 14), awk.field(f, 13)) < 0) else None
        if lookup is not None and _SIMPLE_ID.fullmatch(lookup):
            if seen.add(lookup):
                shared.add(lookup)
        if own is not None and own != lookup and seen.add(own):
            shared.add(own)
    shared_dg: Dict[str, str] = {}
    folded: Dict[Tuple[str, str], Optional[float]] = {}
    staged = Path(str(dst) + ".stage") if shared else dst
    with open(staged, "w", encoding="utf-8", newline="\n") as out:
        def flush(lines: List[str]) -> None:
            pairs = [bit_pair(line, table) for line in lines]
            energies = iter(_fold_unique(folder, [(p[1], p[2]) for p in pairs if p is not None], folded))
            for line, pair in zip(lines, pairs):
                value = next(energies) if pair is not None else None
                own = "" if value is None else "%.2f" % value
                if pair is not None and value is not None and pair[0] in shared:
                    shared_dg[pair[0]] = own
                cols = line.split("\t")
                if shared:
                    out.write("%s\0%s\0%s\n" % (pair[0] if pair is not None else "", own, line))
                elif _passthrough(cols):
                    out.write(line + "\n")
                else:
                    # not shared: dg[cols[0]] exists only as this line's own pair
                    out.write(_with_dg(cols, own if pair is not None and pair[0] == cols[0] else "") + "\n")

        batch: List[str] = []
        for line in iter_file(src):
            batch.append(line)
            if len(batch) >= chunk:
                flush(batch)
                batch = []
        flush(batch)
    if not shared:
        return
    with open(dst, "w", encoding="utf-8", newline="\n") as out:
        for record in iter_file(staged):
            key, own, line = record.split("\0", 2)
            cols = line.split("\t")
            if _passthrough(cols):
                out.write(line + "\n")
            elif cols[0] in shared:
                out.write(_with_dg(cols, shared_dg.get(cols[0], "")) + "\n")
            else:
                out.write(_with_dg(cols, own if key == cols[0] else "") + "\n")
    staged.unlink()


def _vienna_chunk(pairs: Sequence[Tuple[str, str]]) -> List[float]:
    import RNA  # type: ignore
    return [RNA.fold_compound(a + "&" + b).mfe_dimer()[1] for a, b in pairs]


def _cofold_cli_chunk(executable: str, pairs: Sequence[Tuple[str, str]]) -> List[Optional[float]]:
    if not pairs:
        return []
    text = "".join(">p%d\n%s&%s\n" % (i, a, b) for i, (a, b) in enumerate(pairs))
    done = subprocess.run([executable, "--noconv", "--noPS"], input=text, capture_output=True, text=True, check=True)
    values = [float(m) for m in re.findall(r"\(\s*(-?\d+\.\d+)\)\s*$", done.stdout, re.M)]
    if len(values) != len(pairs):
        raise EnergyUnavailable("RNAcofold returned %d energies for %d pairs" % (len(values), len(pairs)))
    return values


def default_folder(workers: Optional[int] = None) -> Folder:
    """ViennaRNA Python bindings (spread over ``workers`` processes, default one
    per CPU), else an
    ``RNAcofold`` executable.  Each pair folds independently, so the result
    does not depend on the number of workers."""
    try:
        import RNA  # type: ignore  # noqa: F401

        def fold(pairs):
            pairs = list(pairs)
            # ~6.9x faster with 8 workers on 3000 pairs (10-core Mac), output unchanged.
            count = max(1, min(workers or os.cpu_count() or 1, len(pairs) // 200 or 1))
            if count == 1:
                return _vienna_chunk(pairs)
            size = -(-len(pairs) // (count * 4))
            chunks = [pairs[i:i + size] for i in range(0, len(pairs), size)]
            with ProcessPoolExecutor(max_workers=count) as pool:
                return [value for chunk in pool.map(_vienna_chunk, chunks) for value in chunk]
        return fold
    except ImportError:
        pass
    exe = shutil.which("RNAcofold")
    if exe:
        return _CommandFolder(exe, _cofold_cli_chunk)
    raise EnergyUnavailable("folding energy needs the ViennaRNA Python package or RNAcofold on PATH")


# ---------------------------------------------------------------------------
# RNAduplex (ViennaRNA): intermolecular pairs of each hybrid's two arms, the
# model of the original Hyb pipeline's dG column
# ---------------------------------------------------------------------------

ENGINES = ("rnaduplex", "rnacofold")
DEFAULT_ENGINE = "rnaduplex"
# RNAduplex's dG when the two arms form no pair (".&.", 100000 kcal/mol)
_NO_HYBRID = 1000.0
DUPLEX_CHUNK = 2000


def _vienna_version() -> Optional[str]:
    try:
        import RNA  # type: ignore
    except Exception:
        return None
    version = getattr(RNA, "__version__", None)
    return str(version) if version else None


def describe_engine(engine: str, executable: Optional[str] = None, version: Optional[str] = None) -> Dict[str, object]:
    """Describe the energy settings without requiring an installed backend."""
    if engine == "rnaduplex":
        return {"engine": "rnaduplex", "program": "ViennaRNA RNAduplex", "version": version,
                "executable": executable, "parameters": "RNA, 37 \u00b0C (ViennaRNA defaults)",
                "scope": "each hybrid's two arms, intermolecular pairs only"}
    return {"engine": "rnacofold", "program": "ViennaRNA RNAcofold", "version": version,
            "executable": executable, "parameters": "ViennaRNA defaults (37 \u00b0C)",
            "scope": "each hybrid's two arms, including intramolecular pairs"}


def provenance(engine: str, executable: Optional[str] = None, *, folder: Optional[Folder] = None) -> Dict[str, object]:
    """Record the ViennaRNA module version or the selected command's path and version."""
    if isinstance(folder, _CommandFolder):
        executable = folder.executable
    if executable is None:
        return describe_engine(engine, version=_vienna_version())
    try:
        result = subprocess.run([executable, "--version"], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                stderr=subprocess.STDOUT, encoding="utf-8", errors="replace", timeout=3, check=True)
        match = re.search(r"\b(\d+(?:\.\d+){1,3}(?:[-+][0-9A-Za-z.-]+)?)", result.stdout)
        version = match.group(1) if match else None
    except (OSError, subprocess.SubprocessError):
        version = None
    return describe_engine(engine, executable=executable, version=version)


def _duplex_value(energy: float, structure: str) -> Optional[float]:
    if "(" not in structure or energy != energy or energy >= _NO_HYBRID:
        return None
    return energy


def _duplex_chunk(pairs: Sequence[Tuple[str, str]]) -> List[Optional[float]]:
    """RNAduplex dG of each pair (ViennaRNA's Python module); None for an empty
    arm or arms that form no pair."""
    import RNA  # type: ignore

    values: List[Optional[float]] = []
    for a, b in pairs:
        if not a or not b:
            values.append(None)
            continue
        hit = RNA.duplexfold(a.upper().replace("T", "U"), b.upper().replace("T", "U"))
        values.append(_duplex_value(hit.energy, hit.structure))
    return values


def _duplex_cli_chunk(executable: str, pairs: Sequence[Tuple[str, str]]) -> List[Optional[float]]:
    """As ``_duplex_chunk`` with the ``RNAduplex`` program, which reads the two
    arms of each pair as consecutive sequences."""
    values: List[Optional[float]] = [None] * len(pairs)
    todo = [i for i, (a, b) in enumerate(pairs) if a and b]
    if not todo:
        return values
    text = "".join(">%d\n%s\n>%d\n%s\n" % (i, pairs[i][0].upper().replace("T", "U"), i,
                                               pairs[i][1].upper().replace("T", "U")) for i in todo)
    try:
        done = subprocess.run([executable, "--noconv"], input=text, capture_output=True, text=True, check=True)
    except OSError as error:
        raise EnergyUnavailable("RNAduplex could not be started (%s): %s" % (executable, error)) from error
    except subprocess.CalledProcessError as error:
        raise EnergyUnavailable("RNAduplex failed with exit status %d." % error.returncode) from error
    rows = [line for line in done.stdout.splitlines() if "&" in line]
    if len(rows) != len(todo):
        raise EnergyUnavailable("RNAduplex returned %d duplexes for %d pairs" % (len(rows), len(todo)))
    for i, row in zip(todo, rows):
        match = re.search(r"\(\s*(-?\d+(?:\.\d+)?)\)\s*$", row)
        if not match:
            raise EnergyUnavailable("RNAduplex wrote an unreadable line: %r" % row)
        values[i] = _duplex_value(float(match.group(1)), row.split()[0])
    return values


def duplex_folder(workers: Optional[int] = None) -> Folder:
    """RNAduplex dG of each pair: ViennaRNA's Python module over ``workers``
    processes (default one per CPU), else an ``RNAduplex`` executable.  Each
    pair is independent, so the result does not depend on the chunking or
    the number of workers."""
    try:
        import RNA  # type: ignore  # noqa: F401
    except ImportError:
        exe = shutil.which("RNAduplex")
        if not exe:
            raise EnergyUnavailable("the dG column needs the ViennaRNA Python package or RNAduplex on PATH")
        return _CommandFolder(exe, _duplex_cli_chunk)

    def fold(pairs):
        pairs = list(pairs)
        count = max(1, min(workers or os.cpu_count() or 1, -(-len(pairs) // 500)))
        if count == 1:
            return _duplex_chunk(pairs)
        size = max(100, min(DUPLEX_CHUNK, -(-len(pairs) // (count * 4))))
        chunks = [pairs[i:i + size] for i in range(0, len(pairs), size)]
        with ProcessPoolExecutor(max_workers=count) as pool:
            return [value for chunk in pool.map(_duplex_chunk, chunks) for value in chunk]
    return fold


def engine_folder(engine: str, workers: Optional[int] = None) -> Folder:
    """The folder of a dG engine: ``rnaduplex`` (default) or ``rnacofold``."""
    if engine == "rnaduplex":
        return duplex_folder(workers)
    if engine == "rnacofold":
        return default_folder(workers)
    raise ValueError("energy_engine must be one of %s: %r" % (", ".join(ENGINES), engine))


def add_line_energies_file(src: Path, dst: Path, fasta_lines: Iterable[str], folder: Folder,
                           chunk: int = 50000) -> None:
    """dG of each hybrid line's own two arms, ``chunk`` lines at a time.
    Unlike ``add_energies_file`` (legacy add_dG_hyb_2.pl, keyed by the first
    two '_'-parts of the read ID), nothing depends on the read-name format."""
    from .collapse import iter_file

    table = reference_table(fasta_lines)
    folded: Dict[Tuple[str, str], Optional[float]] = {}
    with open(dst, "w", encoding="utf-8", newline="\n") as out:
        def flush(lines: List[str]) -> None:
            pairs = [None if _passthrough(line.split("\t")) else bit_pair(line, table) for line in lines]
            # Missing reference arms keep a missing dG, not a one-arm fold
            # (or a native RNAcofold crash for an empty sequence).
            pairs = [pair if pair is not None and pair[1] and pair[2] else None for pair in pairs]
            energies = iter(_fold_unique(folder, [(p[1], p[2]) for p in pairs if p is not None], folded))
            for line, pair in zip(lines, pairs):
                cols = line.split("\t")
                if _passthrough(cols):
                    out.write(line + "\n")
                    continue
                value = next(energies) if pair is not None else None
                out.write(_with_dg(cols, "" if value is None else "%.2f" % value) + "\n")

        batch: List[str] = []
        for line in iter_file(src):
            batch.append(line)
            if len(batch) >= chunk:
                flush(batch)
                batch = []
        flush(batch)


def add_energies(hyb_lines: Sequence[str], fasta_lines: Iterable[str], folder: Optional[Folder] = None,
                 workers: Optional[int] = None) -> List[str]:
    folder = folder or engine_folder(DEFAULT_ENGINE, workers)
    pairs = bit_pairs(hyb_lines, reference_table(fasta_lines))
    energies = _fold_unique(folder, [(a, b) for _, a, b in pairs], {})
    dg: Dict[str, str] = {}
    for (key, _, _), value in zip(pairs, energies):
        if value is not None:
            dg[key] = "%.2f" % value
    out = []
    for line in hyb_lines:
        cols = line.split("\t")
        if cols[0].startswith("#") or not re.search(r"[a-zA-Z0-9]", cols[0]):
            out.append(line)
            continue
        value = dg.get(cols[0], "")
        if len(cols) < 3:
            cols += [""] * (3 - len(cols))
        cols[2] = value if re.search(r"[0-9]", value) else "."
        out.append("\t".join(cols))
    return out
