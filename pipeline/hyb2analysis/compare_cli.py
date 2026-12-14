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
from xml.sax.saxutils import escape

import numpy as np

from . import coverage, differential, hybfile, query

BIN_SIZE = coverage.BIN_SIZE
_SQLITE_MAGIC = b"SQLite format 3\x00"
# Positions must fit the packed cell key. Bound expansion memory by cells,
# not arm length: long, narrow rectangles remain valid contacts.
_MAX_POSITION = 2 ** 31 - 1
_CHUNK = 16384
_BATCH_CELLS = 1 << 22
_SHIFT = 1 << 32
_MAX_SVG_CELLS = 8000
_SVG_GRID_TARGET = 160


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


def _build_contact_file(hyb: Path, gene: str, out_path: Path) -> Path:
    """``coverage.write_contact`` (hyb2_coverage's contact.txt, as the desktop makes it) of a .hyb(.gz)."""
    with tempfile.TemporaryDirectory() as tmp:
        return coverage.write_contact(_materialize_plain_hyb(hyb, Path(tmp)), gene, out_path)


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
# ---------------------------------------------------------------------------

def _nice_ticks(vmin: float, vmax: float, target: int = 5) -> List[float]:
    if vmax <= vmin:
        return [vmin]
    span = vmax - vmin
    raw_step = span / max(1, target)
    mag = 10.0 ** math.floor(math.log10(raw_step))
    norm = raw_step / mag
    if norm <= 1.5:
        step = 1.0 * mag
    elif norm <= 3.0:
        step = 2.0 * mag
    elif norm <= 7.0:
        step = 5.0 * mag
    else:
        step = 10.0 * mag
    start = math.ceil(vmin / step - 1e-9) * step
    ticks: List[float] = []
    cur = start
    while cur <= vmax + step * 1e-9:
        ticks.append(0.0 if abs(cur) < 1e-12 else cur)
        cur += step
    return ticks


def _fmt_tick(val: float) -> str:
    if abs(val - round(val)) < 1e-9:
        return str(int(round(val)))
    return f"{val:.3g}"


def _lerp_color(c0: Tuple[int, int, int], c1: Tuple[int, int, int], t: float) -> str:
    t = max(0.0, min(1.0, t))
    r = int(round(c0[0] + (c1[0] - c0[0]) * t))
    g = int(round(c0[1] + (c1[1] - c0[1]) * t))
    b = int(round(c0[2] + (c1[2] - c0[2]) * t))
    return f"#{r:02x}{g:02x}{b:02x}"


def _differential_colors(scores: Sequence[float]) -> List[str]:
    """The paper's blue/white/red scale, interpolated in CIELAB as in ggplot2."""
    t = np.clip(np.asarray(scores, dtype=float) / 2.0, -1.0, 1.0)[:, None]
    # sRGB anchors in CIELAB, D65 white point.
    white = np.array([100.0, 0.0, 0.0])
    red = np.array([53.240794, 80.092460, 67.203197])
    blue = np.array([32.297011, 79.187520, -107.860162])
    lab = white + np.abs(t) * (np.where(t >= 0, red, blue) - white)
    fy = (lab[:, 0] + 16.0) / 116.0
    f = np.column_stack((fy + lab[:, 1] / 500.0, fy, fy - lab[:, 2] / 200.0))
    xyz = np.where(f > 6 / 29, f ** 3, 3 * (6 / 29) ** 2 * (f - 4 / 29))
    xyz *= [0.95047, 1.0, 1.08883]
    linear = np.clip(xyz @ np.array([
        [3.2404542, -0.9692660, 0.0556434],
        [-1.5371385, 1.8760108, -0.2040259],
        [-0.4985314, 0.0415560, 1.0572252],
    ]), 0.0, 1.0)
    rgb = np.where(linear <= 0.0031308, 12.92 * linear, 1.055 * linear ** (1 / 2.4) - 0.055)
    return [f"#{r:02x}{g:02x}{b:02x}" for r, g, b in np.rint(255 * rgb).astype(np.uint8)]


def _render_differential_svg(
    out_path: Path,
    *,
    results: Dict[str, List[Any]],
    label_one: str,
    label_two: str,
    description: str,
) -> Path:
    """Paper-style differential map; retain every finite-padj 10-nt cell."""
    lfc = np.asarray(results["log2FoldChange"], dtype=float)
    padj = np.asarray(results["padj"], dtype=float)
    keep = np.isfinite(lfc) & np.isfinite(padj)
    xs = np.asarray(results["x"], dtype=float)[keep]
    ys = np.asarray(results["y"], dtype=float)[keep]
    scores = -np.log10(np.maximum(padj[keep], 1e-300)) * np.where(lfc[keep] > 0, 1.0, -1.0)
    limit = max(float(xs.max()), float(ys.max())) + BIN_SIZE if len(xs) else float(BIN_SIZE)

    width, height = 720, 680  # 18 x 17 cm, as in the paper's plotting script.
    left, top, size = 40, 46, 596
    bar_x, bar_y, bar_w, bar_h = 680, 244, 10, 204
    parts = [
        '<?xml version="1.0" encoding="UTF-8"?>\n',
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width} {height}" width="18cm" height="17cm" '
        f'data-view-box="0 0 {width} {height}" data-limit="{limit:.0f}" data-bin-size="{BIN_SIZE}" tabindex="0">\n',
        f'<title>Differential Contact Map ({escape(label_one)} vs {escape(label_two)})</title>\n',
        f'<desc>{escape(description)} All finite adjusted p-values; red is positive log2 fold change, '
        'blue is negative. Color magnitude is -log10(adjusted p), capped at 2. '
        'In a browser, scroll over the panel to zoom, drag to pan, and double-click or press Home to reset. '
        'The + and - keys zoom around the panel center.</desc>\n',
        '<style>text{font-family:Arial,Helvetica,sans-serif;font-size:13.5px;fill:#000}'
        '.one{fill:#f00}.two{fill:#00f}.tick{font-size:12.5px;fill:#4d4d4d}</style>\n',
        f'<rect width="{width}" height="{height}" fill="#fff"/>\n',
        f'<text x="{left}" y="17" class="one">red: enriched in {escape(label_one)}</text>\n',
        f'<text x="{left}" y="37" class="two">blue: enriched in {escape(label_two)}</text>\n',
        '<defs>\n<clipPath id="panel">',
        f'<rect x="{left}" y="{top}" width="{size}" height="{size}"/>',
        '</clipPath>\n<linearGradient id="significance" x1="0" y1="0" x2="0" y2="1">\n',
    ]
    for offset, color in zip(np.linspace(0, 100, 257), _differential_colors(np.linspace(2, -2, 257))):
        parts.append(f'<stop offset="{offset:g}%" stop-color="{color}"/>\n')
    parts.append('</linearGradient>\n</defs>\n<g id="grid">\n')

    for tick in _nice_ticks(0, limit):
        px = left + tick / limit * size
        py = top + size - tick / limit * size
        parts.extend([
            f'<line x1="{px:.4f}" y1="{top}" x2="{px:.4f}" y2="{top + size}" stroke="#ebebeb"/>\n',
            f'<line x1="{left}" y1="{py:.4f}" x2="{left + size}" y2="{py:.4f}" stroke="#ebebeb"/>\n',
            f'<line x1="{px:.4f}" y1="{top + size}" x2="{px:.4f}" y2="{top + size + 4}" stroke="#333"/>\n',
            f'<line x1="{left - 4}" y1="{py:.4f}" x2="{left}" y2="{py:.4f}" stroke="#333"/>\n',
            f'<text x="{px:.4f}" y="{top + size + 18}" text-anchor="middle" class="tick">{_fmt_tick(tick)}</text>\n',
            f'<text transform="translate({left - 8} {py:.4f}) rotate(-90)" text-anchor="middle" '
            f'class="tick">{_fmt_tick(tick)}</text>\n',
        ])
    parts.append('</g>\n')

    # Unlike coverage/similarity previews, do not merge or widen these cells:
    # each color represents one statistical test. geom_tile centers on x/y.
    cell_width = BIN_SIZE / limit * size
    parts.append('<g id="contacts" clip-path="url(#panel)">\n')
    for x, y, color in zip(xs, ys, _differential_colors(scores)):
        px = left + (x - BIN_SIZE / 2) / limit * size
        py = top + size - (y + BIN_SIZE / 2) / limit * size
        parts.append(f'<rect x="{px:.15g}" y="{py:.15g}" width="{cell_width:.15g}" '
                     f'height="{cell_width:.15g}" fill="{color}" data-x="{x:.0f}" data-y="{y:.0f}"/>\n')
    parts.append('</g>\n')
    if not len(xs):
        parts.append(f'<text x="{left + size / 2}" y="{top + size / 2}" text-anchor="middle" '
                     'class="tick">No cells with finite adjusted p-values</text>\n')
    parts.extend([
        f'<rect x="{left}" y="{top}" width="{size}" height="{size}" fill="none" stroke="#333" stroke-width="0.7"/>\n',
        f'<text x="{left + size / 2}" y="{height - 4}" text-anchor="middle">Arm 1 (nt)</text>\n',
        f'<text transform="translate(16 {top + size / 2}) rotate(-90)" text-anchor="middle">Arm 2 (nt)</text>\n',
        f'<rect x="{bar_x}" y="{bar_y}" width="{bar_w}" height="{bar_h}" fill="url(#significance)"/>\n',
        f'<text transform="translate({bar_x + 24} {bar_y + bar_h / 2}) rotate(90)" '
        'text-anchor="middle">-log10 adjusted p</text>\n',
    ])
    for y, label in ((bar_y, "2"), (bar_y + bar_h / 2, "0"), (bar_y + bar_h, "2")):
        parts.extend([
            f'<line x1="{bar_x}" y1="{y}" x2="{bar_x + 4}" y2="{y}" stroke="#000" stroke-width="0.5"/>\n',
            f'<line x1="{bar_x + bar_w - 4}" y1="{y}" x2="{bar_x + bar_w}" y2="{y}" stroke="#000" stroke-width="0.5"/>\n',
            f'<text transform="translate({bar_x - 14} {y}) rotate(90)" text-anchor="middle">{label}</text>\n',
        ])
    # Browser SVG geometry is single precision. Reproject from integer nt
    # coordinates when zooming, instead of magnifying tiny absolute rectangles.
    # Inline code keeps the export standalone and needs no package assets/CDN.
    parts.append(r'''<script><![CDATA[
(() => {
  const svg = document.currentScript.ownerSVGElement;
  const cells = [...svg.querySelectorAll('#contacts rect')].map(node => ({
    node, x: Number(node.dataset.x), y: Number(node.dataset.y), shown: true,
  }));
  if (!cells.length) return;
  const panel = svg.querySelector('#panel rect');
  const left = Number(panel.getAttribute('x'));
  const top = Number(panel.getAttribute('y'));
  const size = Number(panel.getAttribute('width'));
  const limit = Number(svg.dataset.limit);
  const bin = Number(svg.dataset.binSize);
  const home = svg.dataset.viewBox;
  const grid = svg.querySelector('#grid');
  let view = { x: 0, y: 0, span: limit };
  let pending = false;
  let drag = null;

  function ticks(start, end) {
    const raw = (end - start) / 5;
    const mag = 10 ** Math.floor(Math.log10(raw));
    const norm = raw / mag;
    const step = (norm <= 1.5 ? 1 : norm <= 3 ? 2 : norm <= 7 ? 5 : 10) * mag;
    const values = [];
    for (let t = Math.ceil(start / step - 1e-9) * step; t <= end + step * 1e-9; t += step) values.push(t);
    return values;
  }

  function render() {
    pending = false;
    const half = bin / 2;
    const width = bin / view.span * size;
    for (const cell of cells) {
      const visible = cell.x + half > view.x && cell.x - half < view.x + view.span
        && cell.y + half > view.y && cell.y - half < view.y + view.span;
      if (visible !== cell.shown) {
        cell.node.style.display = visible ? '' : 'none';
        cell.shown = visible;
      }
      if (!visible) continue;
      cell.node.setAttribute('x', left + (cell.x - view.x - half) / view.span * size);
      cell.node.setAttribute('y', top + size - (cell.y - view.y + half) / view.span * size);
      cell.node.setAttribute('width', width);
      cell.node.setAttribute('height', width);
    }
    grid.innerHTML = ticks(view.x, view.x + view.span).map(t => {
      const x = left + (t - view.x) / view.span * size;
      return `<line x1="${x}" y1="${top}" x2="${x}" y2="${top + size}" stroke="#ebebeb"/>
        <line x1="${x}" y1="${top + size}" x2="${x}" y2="${top + size + 4}" stroke="#333"/>
        <text x="${x}" y="${top + size + 18}" text-anchor="middle" class="tick">${t}</text>`;
    }).join('') + ticks(view.y, view.y + view.span).map(t => {
      const y = top + size - (t - view.y) / view.span * size;
      return `<line x1="${left}" y1="${y}" x2="${left + size}" y2="${y}" stroke="#ebebeb"/>
        <line x1="${left - 4}" y1="${y}" x2="${left}" y2="${y}" stroke="#333"/>
        <text transform="translate(${left - 8} ${y}) rotate(-90)" text-anchor="middle" class="tick">${t}</text>`;
    }).join('');
  }

  function setView(x, y, span) {
    span = Math.max(bin, Math.min(limit, span));
    view = { x: Math.max(0, Math.min(limit - span, x)), y: Math.max(0, Math.min(limit - span, y)), span };
    if (!pending) {
      pending = true;
      requestAnimationFrame(render);
    }
  }

  function point(event) {
    return new DOMPoint(event.clientX, event.clientY).matrixTransform(svg.getScreenCTM().inverse());
  }

  function inside(p) {
    return p.x >= left && p.x <= left + size && p.y >= top && p.y <= top + size;
  }

  function zoom(p, factor) {
    const span = Math.max(bin, Math.min(limit, view.span * factor));
    setView(view.x + (p.x - left) / size * (view.span - span),
      view.y + (top + size - p.y) / size * (view.span - span), span);
  }

  svg.addEventListener('wheel', event => {
    const p = point(event);
    if (event.ctrlKey || drag || event.deltaY === 0 || !inside(p)) return;
    event.preventDefault();
    const pixels = event.deltaY * (event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? svg.clientHeight : 1);
    zoom(p, Math.exp(pixels * 0.002));
  }, { passive: false });
  svg.addEventListener('pointerdown', event => {
    const p = point(event);
    if (event.button !== 0 || drag || !inside(p)) return;
    event.preventDefault();
    svg.focus({ preventScroll: true });
    drag = { id: event.pointerId, point: p, view };
    svg.setPointerCapture(event.pointerId);
    svg.style.cursor = 'grabbing';
  });
  svg.addEventListener('pointermove', event => {
    if (!drag || event.pointerId !== drag.id) return;
    const p = point(event);
    setView(drag.view.x - (p.x - drag.point.x) / size * drag.view.span,
      drag.view.y + (p.y - drag.point.y) / size * drag.view.span, drag.view.span);
  });
  function stopPan(event) {
    if (drag && (!event || event.pointerId === drag.id)) {
      const id = drag.id;
      drag = null;
      svg.style.cursor = '';
      if (svg.hasPointerCapture(id)) svg.releasePointerCapture(id);
    }
  }
  for (const name of ['pointerup', 'pointercancel', 'lostpointercapture']) svg.addEventListener(name, stopPan);
  svg.addEventListener('dblclick', event => {
    if (inside(point(event))) {
      stopPan();
      setView(0, 0, limit);
    }
  });
  svg.addEventListener('keydown', event => {
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (!['Home', '0', '+', '=', '-'].includes(event.key)) return;
    stopPan();
    if (event.key === 'Home' || event.key === '0') setView(0, 0, limit);
    else zoom({ x: left + size / 2, y: top + size / 2 }, event.key === '-' ? 1.25 : 0.8);
    event.preventDefault();
  });

  // Also rebase viewBox zooms requested by an embedding SVG viewer. Keep the
  // actual browser viewport small: a tiny viewBox near x=600 loses precision.
  function readViewBox() {
    const value = svg.getAttribute('viewBox');
    if (value === home) {
      stopPan();
      setView(0, 0, limit);
      return;
    }
    const box = (value || '').trim().split(/[\s,]+/).map(Number);
    if (box.length === 4 && box.every(Number.isFinite) && box[2] > 0 && box[3] > 0) {
      stopPan();
      // Absolute requests use the original export, not the current window.
      const span = Math.max(box[2], box[3]) / size * limit;
      const x = (box[0] + box[2] / 2 - left) / size * limit;
      const y = (top + size - box[1] - box[3] / 2) / size * limit;
      setView(x - span / 2, y - span / 2, span);
    }
    svg.setAttribute('viewBox', home);
    // Ignore only our own normalization, not a later external reset to home.
    observer.takeRecords();
  }
  const observer = new MutationObserver(readViewBox);
  observer.observe(svg, { attributes: true, attributeFilter: ['viewBox'] });
  if (svg.getAttribute('viewBox') !== home) readViewBox();
})();
]]></script>
</svg>
''')
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text("".join(parts), encoding="utf-8")
    return out_path


def _downsample_heatmap(
    xs: np.ndarray,
    ys: np.ndarray,
    vals: np.ndarray,
    bin_size: int,
    max_x: float,
    max_y: float,
    *,
    diverging: bool,
) -> Tuple[np.ndarray, np.ndarray, np.ndarray, float, float]:
    if len(xs) <= _MAX_SVG_CELLS:
        return xs.astype(np.float64), ys.astype(np.float64), vals.astype(np.float64), float(bin_size), float(bin_size)
    cell_x = max(float(bin_size), max_x / _SVG_GRID_TARGET)
    cell_y = max(float(bin_size), max_y / _SVG_GRID_TARGET)
    gx = (xs // cell_x).astype(np.int64)
    gy = (ys // cell_y).astype(np.int64)
    keys = gx * _SHIFT + gy
    order = np.argsort(keys, kind="stable")
    sk = keys[order]
    sv = vals[order]
    breaks = np.flatnonzero(np.concatenate(([True], sk[1:] != sk[:-1])))
    uk = sk[breaks]
    if diverging:
        # keep the extreme signed score within each display bucket
        out_v = np.empty(len(uk), dtype=np.float64)
        ends = np.append(breaks[1:], len(sv))
        for idx, (lo, hi) in enumerate(zip(breaks, ends)):
            chunk = sv[lo:hi]
            out_v[idx] = float(chunk[int(np.argmax(np.abs(chunk)))])
    else:
        out_v = np.maximum.reduceat(sv.astype(np.float64), breaks)
    ux = (uk // _SHIFT).astype(np.float64) * cell_x
    uy = (uk % _SHIFT).astype(np.float64) * cell_y
    return ux, uy, out_v, cell_x, cell_y


def _render_heatmap_svg(
    out_path: Path,
    *,
    title: str,
    subtitle: str,
    xlabel: str,
    ylabel: str,
    legend_title: str,
    xs: Sequence[int],
    ys: Sequence[int],
    values: Sequence[float],
    bin_size: int = BIN_SIZE,
    max_x: Optional[float] = None,
    max_y: Optional[float] = None,
    diverging: bool = False,
    vmin: float = 0.0,
    vmax: float = 1.0,
    high_color: Tuple[int, int, int] = (17, 24, 39),
    low_color: Tuple[int, int, int] = (37, 99, 235),
    empty_message: str = "No contacts to display",
) -> Path:
    width, height = 740, 650
    left, top, size = 84, 72, 490
    bar_x, bar_y, bar_w, bar_h = left + size + 28, top + 60, 18, 280

    x_arr = np.asarray(xs, dtype=np.float64)
    y_arr = np.asarray(ys, dtype=np.float64)
    v_arr = np.asarray(values, dtype=np.float64)

    dom_x = float(max_x) if max_x and max_x > 0 else (float(x_arr.max()) + bin_size if len(x_arr) else 100.0)
    dom_y = float(max_y) if max_y and max_y > 0 else (float(y_arr.max()) + bin_size if len(y_arr) else 100.0)
    if max_x is None and max_y is None:
        dom_x = dom_y = max(dom_x, dom_y)

    parts: List[str] = [
        '<?xml version="1.0" encoding="UTF-8"?>\n',
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width} {height}" width="{width}" height="{height}">\n',
        "<style>",
        "text{font-family:system-ui,-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;fill:#111827}",
        ".title{font-size:15px;font-weight:700}",
        ".sub{font-size:12px;fill:#4b5563}",
        ".axis{font-size:12px;font-weight:600}",
        ".tick{font-size:10px;fill:#374151}",
        "</style>\n",
        f'<rect width="{width}" height="{height}" fill="#ffffff"/>\n',
        f'<text x="{left}" y="30" class="title">{escape(title)}</text>\n',
        f'<text x="{left}" y="49" class="sub">{escape(subtitle)}</text>\n',
        f'<rect x="{left}" y="{top}" width="{size}" height="{size}" fill="#ffffff" stroke="#d1d5db" stroke-width="1"/>\n',
    ]

    # Gridlines & ticks
    for tick in _nice_ticks(0.0, dom_x, 5):
        px = left + (tick / dom_x) * size
        parts.append(f'<line x1="{px:.1f}" y1="{top}" x2="{px:.1f}" y2="{top + size}" stroke="#f3f4f6" stroke-width="1"/>\n')
        parts.append(f'<line x1="{px:.1f}" y1="{top + size}" x2="{px:.1f}" y2="{top + size + 5}" stroke="#374151" stroke-width="1"/>\n')
        parts.append(f'<text x="{px:.1f}" y="{top + size + 18}" text-anchor="middle" class="tick">{escape(_fmt_tick(tick))}</text>\n')

    for tick in _nice_ticks(0.0, dom_y, 5):
        py = top + size - (tick / dom_y) * size
        parts.append(f'<line x1="{left}" y1="{py:.1f}" x2="{left + size}" y2="{py:.1f}" stroke="#f3f4f6" stroke-width="1"/>\n')
        parts.append(f'<line x1="{left - 5}" y1="{py:.1f}" x2="{left}" y2="{py:.1f}" stroke="#374151" stroke-width="1"/>\n')
        parts.append(f'<text x="{left - 9}" y="{py + 3:.1f}" text-anchor="end" class="tick">{escape(_fmt_tick(tick))}</text>\n')

    if len(x_arr):
        dx, dy, dv, cw, ch = _downsample_heatmap(x_arr, y_arr, v_arr, bin_size, dom_x, dom_y, diverging=diverging)
        rw = max(1.2, (cw / dom_x) * size)
        rh = max(1.2, (ch / dom_y) * size)
        white = (255, 255, 255)
        parts.append('<g shape-rendering="crispEdges">\n')
        if diverging:
            bound = max(abs(vmin), abs(vmax), 1e-9)
            for xv, yv, vv in zip(dx.tolist(), dy.tolist(), dv.tolist()):
                if vv >= 0:
                    col = _lerp_color(white, high_color, min(1.0, vv / bound))
                else:
                    col = _lerp_color(white, low_color, min(1.0, -vv / bound))
                px = left + (xv / dom_x) * size
                py = top + size - ((yv + ch) / dom_y) * size
                parts.append(f'<rect x="{px:.1f}" y="{py:.1f}" width="{rw:.1f}" height="{rh:.1f}" fill="{col}"/>\n')
        else:
            top_v = vmax if vmax > 0 else (float(dv.max()) if len(dv) else 1.0)
            for xv, yv, vv in zip(dx.tolist(), dy.tolist(), dv.tolist()):
                t = min(1.0, max(0.0, vv / top_v)) if top_v > 0 else 0.0
                col = _lerp_color(white, high_color, t)
                px = left + (xv / dom_x) * size
                py = top + size - ((yv + ch) / dom_y) * size
                parts.append(f'<rect x="{px:.1f}" y="{py:.1f}" width="{rw:.1f}" height="{rh:.1f}" fill="{col}"/>\n')
        parts.append("</g>\n")
    else:
        parts.append(
            f'<text x="{left + size / 2:.1f}" y="{top + size / 2:.1f}" text-anchor="middle" '
            f'class="sub">{escape(empty_message)}</text>\n'
        )

    # Plot border on top of tiles
    parts.append(f'<rect x="{left}" y="{top}" width="{size}" height="{size}" fill="none" stroke="#374151" stroke-width="1"/>\n')

    # Axis titles
    parts.append(f'<text x="{left + size / 2:.1f}" y="{top + size + 42}" text-anchor="middle" class="axis">{escape(xlabel)}</text>\n')
    parts.append(
        f'<text x="24" y="{top + size / 2:.1f}" text-anchor="middle" class="axis" '
        f'transform="rotate(-90 24 {top + size / 2:.1f})">{escape(ylabel)}</text>\n'
    )

    # Colorbar legend
    grad_id = "grad_legend"
    high_hex = f"#{high_color[0]:02x}{high_color[1]:02x}{high_color[2]:02x}"
    low_hex = f"#{low_color[0]:02x}{low_color[1]:02x}{low_color[2]:02x}"
    parts.append("<defs>\n")
    parts.append(f'<linearGradient id="{grad_id}" x1="0" y1="0" x2="0" y2="1">\n')
    if diverging:
        parts.append(f'<stop offset="0%" stop-color="{high_hex}"/>\n')
        parts.append('<stop offset="50%" stop-color="#ffffff"/>\n')
        parts.append(f'<stop offset="100%" stop-color="{low_hex}"/>\n')
    else:
        parts.append(f'<stop offset="0%" stop-color="{high_hex}"/>\n')
        parts.append('<stop offset="100%" stop-color="#ffffff"/>\n')
    parts.append("</linearGradient>\n</defs>\n")
    parts.append(
        f'<rect x="{bar_x}" y="{bar_y}" width="{bar_w}" height="{bar_h}" '
        f'fill="url(#{grad_id})" stroke="#374151" stroke-width="1"/>\n'
    )
    parts.append(f'<text x="{bar_x}" y="{bar_y - 12}" class="tick" font-weight="600">{escape(legend_title)}</text>\n')
    if diverging:
        bound = max(abs(vmin), abs(vmax))
        labels = [
            (bar_y + 4, f"+{_fmt_tick(bound)}"),
            (bar_y + bar_h / 2 + 4, "0"),
            (bar_y + bar_h + 3, f"-{_fmt_tick(bound)}"),
        ]
    else:
        top_v = vmax if vmax > 0 else (float(v_arr.max()) if len(v_arr) else 0.0)
        labels = [
            (bar_y + 4, _fmt_tick(top_v)),
            (bar_y + bar_h / 2 + 4, _fmt_tick(top_v / 2.0)),
            (bar_y + bar_h + 3, "0"),
        ]
    for ly, text in labels:
        parts.append(f'<text x="{bar_x + bar_w + 6}" y="{ly:.1f}" class="tick">{escape(text)}</text>\n')

    parts.append("</svg>\n")
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text("".join(parts), encoding="utf-8")
    return out_path


def _render_viewpoint_svg(
    out_path: Path,
    *,
    title: str,
    subtitle: str,
    ylabel: str,
    starts: Sequence[int],
    ends: Sequence[int],
    values: Sequence[float],
    x_min: int,
    x_max: Optional[int],
) -> Path:
    width, height = 840, 420
    left, top, plot_w, plot_h = 78, 66, 720, 285

    s_arr = np.asarray(starts, dtype=np.float64)
    e_arr = np.asarray(ends, dtype=np.float64)
    v_arr = np.asarray(values, dtype=np.float64)
    lo = float(x_min)
    hi = float(x_max) if x_max is not None and x_max >= x_min else (float(e_arr.max()) if len(e_arr) else lo + 100.0)
    if hi <= lo:
        hi = lo + 1.0
    max_y = float(v_arr.max()) if len(v_arr) and float(v_arr.max()) > 0 else 1.0

    parts: List[str] = [
        '<?xml version="1.0" encoding="UTF-8"?>\n',
        f'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 {width} {height}" width="{width}" height="{height}">\n',
        "<style>",
        "text{font-family:system-ui,-apple-system,Segoe UI,Roboto,Helvetica,Arial,sans-serif;fill:#111827}",
        ".title{font-size:15px;font-weight:700}",
        ".sub{font-size:12px;fill:#4b5563}",
        ".axis{font-size:12px;font-weight:600}",
        ".tick{font-size:10px;fill:#374151}",
        "</style>\n",
        f'<rect width="{width}" height="{height}" fill="#ffffff"/>\n',
        f'<text x="{left}" y="28" class="title">{escape(title)}</text>\n',
        f'<text x="{left}" y="47" class="sub">{escape(subtitle)}</text>\n',
        f'<rect x="{left}" y="{top}" width="{plot_w}" height="{plot_h}" fill="#ffffff" stroke="#d1d5db" stroke-width="1"/>\n',
    ]

    for tick in _nice_ticks(lo, hi, 6):
        px = left + ((tick - lo) / (hi - lo)) * plot_w
        parts.append(f'<line x1="{px:.1f}" y1="{top}" x2="{px:.1f}" y2="{top + plot_h}" stroke="#f3f4f6" stroke-width="1"/>\n')
        parts.append(f'<line x1="{px:.1f}" y1="{top + plot_h}" x2="{px:.1f}" y2="{top + plot_h + 5}" stroke="#374151" stroke-width="1"/>\n')
        parts.append(f'<text x="{px:.1f}" y="{top + plot_h + 18}" text-anchor="middle" class="tick">{escape(_fmt_tick(tick))}</text>\n')

    for tick in _nice_ticks(0.0, max_y, 5):
        py = top + plot_h - (tick / max_y) * plot_h
        parts.append(f'<line x1="{left}" y1="{py:.1f}" x2="{left + plot_w}" y2="{py:.1f}" stroke="#f3f4f6" stroke-width="1"/>\n')
        parts.append(f'<line x1="{left - 5}" y1="{py:.1f}" x2="{left}" y2="{py:.1f}" stroke="#374151" stroke-width="1"/>\n')
        parts.append(f'<text x="{left - 9}" y="{py + 3:.1f}" text-anchor="end" class="tick">{escape(_fmt_tick(tick))}</text>\n')

    if len(v_arr) and float(v_arr.max()) > 0:
        if len(v_arr) > 900:
            step = int(math.ceil(len(v_arr) / 900))
            trimmed = len(v_arr) - (len(v_arr) % step)
            s_ds = s_arr[:trimmed].reshape(-1, step)[:, 0]
            e_ds = e_arr[:trimmed].reshape(-1, step)[:, -1]
            v_ds = v_arr[:trimmed].reshape(-1, step).max(axis=1)
            if trimmed < len(v_arr):
                s_ds = np.append(s_ds, s_arr[trimmed])
                e_ds = np.append(e_ds, e_arr[-1])
                v_ds = np.append(v_ds, float(v_arr[trimmed:].max()))
            s_arr, e_arr, v_arr = s_ds, e_ds, v_ds

        mids = 0.5 * (s_arr + e_arr)
        pts = [(left + ((m - lo) / (hi - lo)) * plot_w, top + plot_h - (v / max_y) * plot_h)
               for m, v in zip(mids.tolist(), v_arr.tolist())]
        baseline_y = top + plot_h
        poly = [f"{pts[0][0]:.1f},{baseline_y:.1f}"] + [f"{x:.1f},{y:.1f}" for x, y in pts] + [f"{pts[-1][0]:.1f},{baseline_y:.1f}"]
        line = [f"{x:.1f},{y:.1f}" for x, y in pts]
        parts.append(f'<polygon points="{" ".join(poly)}" fill="#64748b" fill-opacity="0.35"/>\n')
        parts.append(f'<polyline points="{" ".join(line)}" fill="none" stroke="#0f172a" stroke-width="1.5"/>\n')
    else:
        parts.append(
            f'<text x="{left + plot_w / 2:.1f}" y="{top + plot_h / 2:.1f}" text-anchor="middle" '
            f'class="sub">No viewpoint coverage in range</text>\n'
        )

    parts.append(f'<rect x="{left}" y="{top}" width="{plot_w}" height="{plot_h}" fill="none" stroke="#374151" stroke-width="1"/>\n')
    parts.append(f'<text x="{left + plot_w / 2:.1f}" y="{top + plot_h + 40}" text-anchor="middle" class="axis">Nucleotide position (nt)</text>\n')
    parts.append(
        f'<text x="22" y="{top + plot_h / 2:.1f}" text-anchor="middle" class="axis" '
        f'transform="rotate(-90 22 {top + plot_h / 2:.1f})">{escape(ylabel)}</text>\n'
    )
    parts.append("</svg>\n")
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text("".join(parts), encoding="utf-8")
    return out_path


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
            contacts.append(_build_contact_file(hyb, gene, out_contact))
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
    sim_cap = float(np.quantile(sim_vals, args.quantile)) if sim_vals else 0.0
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
        vmin=0.0,
        vmax=sim_cap,
        high_color=(34, 139, 34),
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
            _build_contact_file(src, args.gene, tsv_path)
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
