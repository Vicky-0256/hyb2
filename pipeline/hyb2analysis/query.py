"""Queries over one or more analysis indexes (replicates are merged by summing).

Every function takes ``indexes``: a list of index paths.  Gene and type names
are resolved per index, so indexes built from different files merge by name.

``compare_bins`` puts two such merged groups (conditions) on one bin grid.

Contact maps use the legacy ``plot_hybrids_3.awk USE_ENTIRE_HYBRIDS=1``
rule at the requested bin size: a hybrid adds one to every
``bin(arm 1) x bin(arm 2)`` cell its two arms cover, where
``bin(p) = bin_size * floor(p / bin_size)``.  At ``bin_size=10`` the cells
equal ``contact.txt`` exactly.
"""
from __future__ import annotations

import heapq
import itertools
import json
import os
import re
import sqlite3
import threading
import unicodedata
from collections import OrderedDict
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Sequence, Tuple, Union

import numpy as np

from . import hybfile
from .differential import js_number
from .index import FORMAT, RECT_COLUMNS, RECT_COLUMNS_V1, VERSION

PathLike = Union[str, "os.PathLike[str]"]

MAX_GRID_CELLS = 25_000_000
# measure -> rects weight column: one per record, cluster support (the web's
# "support", hybfile), or the raw read count from the read ids
MEASURES = {"records": "count", "support": "support", "reads": "reads"}
MAX_LIMIT = 10_000
_RECT_CACHE_BYTES = 512 * 1024 * 1024


class IndexError_(ValueError):
    """A missing, stale or foreign index."""


class _Index:
    def __init__(self, path: Path):
        self.path = path
        stat = path.stat()
        self.stamp = (stat.st_size, stat.st_mtime_ns)
        # as_uri escapes "#", "%" and "?" in folder names; the index opens read-only.
        self.con = sqlite3.connect(path.absolute().as_uri() + "?mode=ro", uri=True, check_same_thread=False)
        try:
            self.meta = {k: json.loads(v) for k, v in self.con.execute("SELECT key, value FROM meta")}
        except sqlite3.DatabaseError as error:
            self.con.close()
            raise IndexError_("not an analysis index: %s (%s)" % (path, error))
        if self.meta.get("format") != FORMAT or self.meta.get("version") != VERSION:
            self.con.close()
            raise IndexError_("unsupported analysis index: %s" % path)
        self.genes = {name: (gid, max_end) for gid, name, max_end in self.con.execute("SELECT id, name, max_end FROM genes")}
        self.gene_names = {gid: name for name, (gid, _) in self.genes.items()}
        self.types = {name: tid for tid, name in self.con.execute("SELECT id, name FROM types")}
        self.type_names = {tid: name for name, tid in self.types.items()}
        self.spans = {(g1, g2): (s1, s2) for g1, g2, s1, s2 in self.con.execute("SELECT g1, g2, max_span1, max_span2 FROM pairs")}
        # cluster support (hybfile) came after version 1: older indexes count one per record
        self.has_support = any(row[1] == "support" for row in self.con.execute("PRAGMA table_info(rects)"))
        self.support_total = int(self.meta["support"]) if self.has_support and "support" in self.meta else int(self.meta["records"])
        self.support_sql = "support" if self.has_support else "1"

        self._extents: Optional[Dict[str, Tuple[int, int]]] = None

    def gene(self, name: str) -> Optional[int]:
        entry = self.genes.get(name)
        return entry[0] if entry else None

    def extents(self) -> Dict[str, Tuple[int, int]]:
        """``{gene: (smallest arm start, largest arm end)}`` over both arms."""
        if self._extents is None:
            try:
                rows = self.con.execute("SELECT name, min_start, max_end FROM genes").fetchall()
                extents = {name: (lo, hi) for name, lo, hi in rows if lo is not None}
            except sqlite3.OperationalError:  # index built before genes.min_start existed
                lows: Dict[int, int] = {}
                for (g1, g2) in self.spans:
                    row = self.con.execute("SELECT min(s1) FROM hybrids WHERE g1 = ? AND g2 = ?", (g1, g2)).fetchone()
                    if row[0] is not None:
                        lows[g1] = min(lows.get(g1, row[0]), row[0])
                    row = self.con.execute("SELECT min(s2) FROM hybrids WHERE g1 = ? AND g2 = ?", (g1, g2)).fetchone()
                    if row[0] is not None:
                        lows[g2] = min(lows.get(g2, row[0]), row[0])
                extents = {name: (lows[gid], max_end) for name, (gid, max_end) in self.genes.items() if gid in lows}
            self._extents = extents
        return self._extents


_lock = threading.Lock()
_open: Dict[str, _Index] = {}
_rects: "OrderedDict[Tuple[str, Tuple[int, int], int, int], Dict[str, np.ndarray]]" = OrderedDict()
_rect_bytes = 0


def _get(path: PathLike) -> _Index:
    key = os.path.abspath(os.fspath(path))
    p = Path(key)
    if not p.is_file():
        raise IndexError_("analysis index not found: %s" % key)
    stat = p.stat()
    with _lock:
        index = _open.get(key)
        if index is not None and index.stamp == (stat.st_size, stat.st_mtime_ns):
            return index
        if index is not None:
            # The index was rebuilt. Other threads may still be querying the
            # old _Index, so its connection is not closed here: it closes
            # when the last of them lets go of it (sqlite3 closes a
            # connection when it is garbage collected). Its cached search
            # tables are forgotten so the cache no longer holds it.
            _forget_found(index)
        index = _open[key] = _Index(p)
        return index


def _indexes(indexes: Sequence[PathLike]) -> List[_Index]:
    if isinstance(indexes, (str, os.PathLike)):
        indexes = [indexes]
    if not indexes:
        raise ValueError("at least one analysis index is required")
    return [_get(path) for path in indexes]


def close_all() -> None:
    global _rect_bytes, _found_rows
    with _lock:
        for index in _open.values():
            index.con.close()
        _open.clear()
        _rects.clear()
        _rect_bytes = 0
        _found_tables.clear()
        _found_rows = 0
        _cursors.clear()


# --------------------------------------------------------------------------
# summary


def _single_summary(index: _Index, with_pairs: bool = True, with_arm_lengths: bool = False) -> Dict[str, Any]:
    con = index.con
    extents = index.extents()
    genes = [{"name": n, "length": m, "max_end": m, "min_start": extents.get(n, (None, m))[0], "records": r, "reads": rd}
             for n, m, r, rd in con.execute("SELECT name, max_end, records, reads FROM genes ORDER BY records DESC, name")]
    types = [{"name": n, "records": r, "reads": rd}
             for n, r, rd in con.execute("SELECT name, records, reads FROM types ORDER BY records DESC, name")]
    pairs = [{"gene1": index.gene_names[g1], "gene2": index.gene_names[g2], "records": r, "reads": rd}
             for g1, g2, r, rd in con.execute("SELECT g1, g2, records, reads FROM pairs ORDER BY records DESC")] if with_pairs else None
    meta = index.meta
    out = {
        "index": str(index.path), "source": meta.get("source_path"), "built_at": meta.get("built_at"),
        "records": meta["records"], "reads": meta["reads"], "records_with_reads": meta["records_with_reads"],
        "with_dg": meta["with_dg"], "intra_records": meta["intra_records"], "inter_records": meta["inter_records"],
        "invalid": meta["invalid"], "skipped": meta["skipped"], "errors": meta.get("errors", []),
        "genes": genes, "types": types,
        # the web's per-dataset uniqueRNAs / uniquePairs (pairs in either arm order count once)
        "unique_rnas": len(genes),
        "unique_pairs": con.execute("SELECT count(*) FROM (SELECT DISTINCT min(g1, g2), max(g1, g2) FROM pairs)").fetchone()[0],
    }
    if with_pairs:
        out["pairs"] = pairs
    if with_arm_lengths:
        out["arm_lengths"] = [[length, records] for length, records in con.execute(
            "SELECT e1 - s1 + e2 - s2 + 2 AS length, count(*) FROM hybrids GROUP BY length ORDER BY length")]
    return out


def _merge_named(lists: Iterable[List[Dict[str, Any]]], keys: Sequence[str], sums: Sequence[str],
                 maxes: Sequence[str] = (), mins: Sequence[str] = ()) -> List[Dict[str, Any]]:
    merged: Dict[tuple, Dict[str, Any]] = {}
    for items in lists:
        for item in items:
            key = tuple(item[k] for k in keys)
            entry = merged.get(key)
            if entry is None:
                merged[key] = dict(item)
                continue
            for name in sums:
                entry[name] += item[name]
            for name in maxes:
                entry[name] = max(entry[name], item[name])
            for name in mins:
                if item[name] is not None:
                    entry[name] = item[name] if entry[name] is None else min(entry[name], item[name])
    return sorted(merged.values(), key=lambda item: (-item["records"],) + tuple(item[k] for k in keys))


def _check_lengths(lengths: Optional[Dict[str, int]]) -> Dict[str, int]:
    if lengths is None:
        return {}
    if not isinstance(lengths, dict) or any(not isinstance(k, str) or isinstance(v, bool) or not isinstance(v, int) or v < 0
                                            for k, v in lengths.items()):
        raise ValueError("lengths must map gene names to non-negative integers")
    return lengths


def _apply_lengths(genes: List[Dict[str, Any]], lengths: Dict[str, int]) -> Dict[str, Dict[str, Any]]:
    """Set ``length`` from the reference when known; return ``{gene: {min, max}}`` extents."""
    extents = {}
    for gene in genes:
        known = lengths.get(gene["name"])
        gene["length"] = known if known is not None else gene["max_end"]
        gene["length_source"] = "reference" if known is not None else "observed"
        extents[gene["name"]] = {"min": gene["min_start"], "max": gene["max_end"]}
    return extents


def summary(indexes: Sequence[PathLike], lengths: Optional[Dict[str, int]] = None, *, pairs: bool = True,
            arm_lengths: bool = False) -> Dict[str, Any]:
    """Per-index summaries plus a merged total (``merged``).

    ``genes[]`` rows are ``{name, length, length_source, max_end, min_start,
    records, reads}``: ``length`` is the reference length from ``lengths``
    (gene name -> nt) when known, otherwise the largest arm end seen
    (``length_source`` says which).  Each part and ``merged`` also carry
    ``extents: {gene: {min, max}}``, the observed arm coordinate range.
    ``pairs=False`` leaves out ``pairs[]`` (every gene pair: the bulk of a
    large sample's summary) for callers that only need the counts.
    ``arm_lengths=True`` adds ``arm_lengths: [[length, records], ...]``, the
    records by the combined length of their two arms (nt, both reference
    intervals inclusive), shortest first: the desktop's batch-energy run-time
    estimate.
    """
    if not isinstance(pairs, bool):
        raise ValueError("pairs must be a boolean")
    if not isinstance(arm_lengths, bool):
        raise ValueError("arm_lengths must be a boolean")
    lengths = _check_lengths(lengths)
    parts = [_single_summary(index, pairs, arm_lengths) for index in _indexes(indexes)]
    merged = {name: sum(part[name] for part in parts)
              for name in ("records", "reads", "records_with_reads", "with_dg", "intra_records", "inter_records", "invalid", "skipped")}
    merged["genes"] = _merge_named((p["genes"] for p in parts), ("name",), ("records", "reads"), ("length", "max_end"), ("min_start",))
    merged["types"] = _merge_named((p["types"] for p in parts), ("name",), ("records", "reads"))
    if pairs:
        merged["pairs"] = _merge_named((p["pairs"] for p in parts), ("gene1", "gene2"), ("records", "reads"))
    if arm_lengths:
        counts: Dict[int, int] = {}
        for part in parts:
            for length, records in part["arm_lengths"]:
                counts[length] = counts.get(length, 0) + records
        merged["arm_lengths"] = [[length, counts[length]] for length in sorted(counts)]
    for part in parts:
        part["extents"] = _apply_lengths(part["genes"], lengths)
    merged["extents"] = _apply_lengths(merged["genes"], lengths)
    return {"indexes": parts, "merged": merged}


# --------------------------------------------------------------------------
# overview (the web's Overview page and its rna_counts.csv / rna_pairs.csv)

_COUNT_FIELDS = ("records", "support", "reads", "read_records", "overlap_total", "overlap_records")
# index meta counters added after version 1 shipped (absent from older indexes)
_SPLIT_COUNTS = ("skipped_comment", "skipped_blank", "canonical_records", "legacy_column16")


# The web sorts names with localeCompare: ICU's root collation, in which
# spaces and punctuation come before symbols, digits and then letters, a
# letter's accents and then its case (lower first) only break ties.
_COLLATION_ORDER = " _-,;:!?.'\"()[]{}@*/\\&#%`^+<=>|~$0123456789abcdefghijklmnopqrstuvwxyz"
_COLLATION_RANK = {c: i for i, c in enumerate(_COLLATION_ORDER)}


def _name_key(name: str) -> Tuple[Any, ...]:
    primary, accents, case = [], [], []
    for char in name:
        parts = unicodedata.normalize("NFD", char)
        base = parts[0].lower()
        primary.append(_COLLATION_RANK.get(base, len(_COLLATION_ORDER) + ord(base)))
        accents.append(tuple(ord(mark) for mark in parts[1:]))
        case.append(parts[0] != base)
    return primary, accents, case, name


def overview(indexes: Sequence[PathLike], limit: Optional[int] = None) -> Dict[str, Any]:
    """Counts of the web's Overview over the indexes together.

    ``rnas[]`` count each record once per arm on the RNA (``records`` is the
    web's arm occurrences); ``pairs[]`` are RNA pairs in name order. Each has
    ``records, support, reads, read_records`` (records whose id carries a read
    count), ``overlap_total, overlap_records``. Both lists are sorted by
    support, then name, and cut to ``limit`` when given; ``unique_rnas`` and
    ``unique_pairs`` count them all.
    ``errors[]`` are the invalid lines each index kept, ``{line, error,
    content, index}`` (``index``: position in ``indexes``); ``omitted_errors``
    counts the invalid lines without such a detail.
    ``skipped`` is comment and blank lines together; ``skipped_comment``,
    ``skipped_blank``, ``canonical_records`` (standard 17/18-column records)
    and ``legacy_column16`` (the web's ambiguousColumn16Records) are ``None``
    when an index was built before they were counted. ``indexes[]`` has each
    index's own ``records, invalid, homodimer_records``.
    """
    if limit is not None and limit < 0:
        raise ValueError("limit must be zero or more")
    rnas: Dict[str, List[float]] = {}
    pairs: Dict[Tuple[str, str], List[float]] = {}
    types: Dict[str, List[int]] = {}
    # one collation key per distinct name: building it is the slow part of the sorts
    keys: Dict[str, Tuple[Any, ...]] = {}

    def name_key(name: str) -> Tuple[Any, ...]:
        key = keys.get(name)
        if key is None:
            key = keys[name] = _name_key(name)
        return key

    totals = dict.fromkeys(("records", "support", "reads", "read_records", "with_dg", "overlap_records",
                            "homodimer_records", "homodimer_reads", "intra_records", "inter_records",
                            "invalid", "skipped"), 0)
    split: Dict[str, Optional[int]] = dict.fromkeys(_SPLIT_COUNTS, 0)
    parts: List[Dict[str, Any]] = []
    errors: List[Dict[str, Any]] = []
    for position, index in enumerate(_indexes(indexes)):
        before = dict(totals)
        support = "support" if index.has_support else "1"
        rows = index.con.execute(
            "SELECT g1, g2, count(*), sum(%s), sum(reads), sum(reads > 0), sum(overlap), count(overlap), count(dg),"
            " sum(g1 = g2 AND overlap >= 5), sum(CASE WHEN g1 = g2 AND overlap >= 5 THEN reads ELSE 0 END)"
            " FROM hybrids GROUP BY g1, g2" % support)
        for g1, g2, n, sup, reads, read_records, overlap_total, overlap_records, with_dg, homodimers, homodimer_reads in rows:
            counts = (n, sup, reads, read_records, overlap_total or 0, overlap_records)
            for gene in (index.gene_names[g1], index.gene_names[g2]):
                entry = rnas.setdefault(gene, [0] * len(_COUNT_FIELDS))
                for i, value in enumerate(counts):
                    entry[i] += value
            pair = tuple(sorted((index.gene_names[g1], index.gene_names[g2]), key=name_key))
            entry = pairs.setdefault(pair, [0] * len(_COUNT_FIELDS))
            for i, value in enumerate(counts):
                entry[i] += value
            for name, value in zip(("records", "support", "reads", "read_records", "overlap_records", "with_dg",
                                    "homodimer_records", "homodimer_reads"),
                                   (n, sup, reads, read_records, overlap_records, with_dg, homodimers or 0, homodimer_reads or 0)):
                totals[name] += value
            totals["intra_records" if g1 == g2 else "inter_records"] += n
        for name, records, sup in index.con.execute(
                "SELECT t.name, count(*), sum(%s) FROM hybrids h JOIN types t ON t.id = h.type GROUP BY t.name" % support):
            entry = types.setdefault(name, [0, 0])
            entry[0] += records
            entry[1] += sup
        totals["invalid"] += int(index.meta.get("invalid", 0))
        totals["skipped"] += int(index.meta.get("skipped", 0))
        for name in _SPLIT_COUNTS:
            value = index.meta.get(name)
            split[name] = None if value is None or split[name] is None else split[name] + int(value)
        parts.append({"records": totals["records"] - before["records"], "invalid": int(index.meta.get("invalid", 0)),
                      "homodimer_records": totals["homodimer_records"] - before["homodimer_records"]})
        errors.extend(dict(error, index=position) for error in index.meta.get("errors", []))

    def number(value: float) -> Any:
        return int(value) if float(value).is_integer() else value

    def rows(items, rank, identity) -> List[Dict[str, Any]]:
        # rank on the raw counts, then build the rows that are kept
        keys = sorted(items, key=rank) if limit is None else heapq.nsmallest(limit, items, key=rank)
        return [dict(identity(key), **{field: number(value) for field, value in zip(_COUNT_FIELDS, items[key])})
                for key in keys]

    by_support = _COUNT_FIELDS.index("support")
    rna_rows = rows(rnas, lambda name: (-rnas[name][by_support],) + name_key(name), lambda name: {"name": name})
    pair_rows = rows(pairs, lambda pair: (-pairs[pair][by_support],) + name_key(pair[0]) + name_key(pair[1]),
                     lambda pair: {"gene1": pair[0], "gene2": pair[1]})
    type_rows = sorted(({"name": name, "records": r, "support": s} for name, (r, s) in types.items()),
                       key=lambda r: (-r["records"],) + name_key(r["name"]))
    return dict(totals, **split, unique_rnas=len(rnas), unique_pairs=len(pairs), rnas=rna_rows, pairs=pair_rows,
                types=type_rows, indexes=parts, errors=errors, omitted_errors=max(0, totals["invalid"] - len(errors)))


def rna_names(indexes: Sequence[PathLike]) -> List[str]:
    """The distinct RNA names of the indexes, in the web's name order."""
    names = set()
    for index in _indexes(indexes):
        names.update(index.genes)
    return sorted(names, key=_name_key)


# --------------------------------------------------------------------------
# contact bins


def _load_rects(index: _Index, g1: int, g2: int) -> Optional[Dict[str, np.ndarray]]:
    global _rect_bytes
    key = (str(index.path), (g1, g2)) + index.stamp
    with _lock:
        cached = _rects.get(key)
        if cached is not None:
            _rects.move_to_end(key)
            return cached
    columns = RECT_COLUMNS if index.has_support else RECT_COLUMNS_V1
    row = index.con.execute("SELECT n, dtypes, %s FROM rects WHERE g1 = ? AND g2 = ?" % ", ".join(columns), (g1, g2)).fetchone()
    if row is None:
        return None
    dtypes = json.loads(row[1])
    arrays = {name: np.frombuffer(blob, dtype=dtypes[name]) for name, blob in zip(columns, row[2:])}
    if not index.has_support:
        arrays["support"] = arrays["count"]
    size = sum(array.nbytes for array in arrays.values())
    with _lock:
        _rects[key] = arrays
        _rect_bytes += size
        while _rect_bytes > _RECT_CACHE_BYTES and len(_rects) > 1:
            _, old = _rects.popitem(last=False)
            _rect_bytes -= sum(array.nbytes for array in old.values())
    return arrays


def _region(region: Any) -> Optional[Tuple[int, int, int, int]]:
    """``{"x": [start, end], "y": [start, end]}`` (nt, inclusive); either may be omitted."""
    if region is None:
        return None
    if not isinstance(region, dict):
        raise ValueError("region must be an object with x and/or y [start, end]")
    out = []
    for axis in ("x", "y"):
        span = region.get(axis)
        if span is None:
            out.extend((0, None))
            continue
        if (not isinstance(span, (list, tuple)) or len(span) != 2
                or any(isinstance(v, bool) or not isinstance(v, (int, float)) for v in span)):
            raise ValueError("region.%s must be [start, end]" % axis)
        start, end = int(span[0]), int(span[1])
        if start > end:
            raise ValueError("region.%s start must not exceed end" % axis)
        out.extend((max(0, start), end))
    return tuple(out)  # type: ignore[return-value]


def _type_mask(index: _Index, rects: Dict[str, np.ndarray], types: Optional[Sequence[str]]) -> Optional[np.ndarray]:
    if not types:
        return None
    wanted = [index.types[name] for name in types if name in index.types]
    return np.isin(rects["type"], np.asarray(wanted, dtype=rects["type"].dtype))


def _rasterise(parts: List[Tuple[np.ndarray, ...]], bin_size: int, bounds: Tuple[int, int, int, int]):
    """Sum rectangles into a dense grid (2-D difference array + cumulative sums)."""
    bx0, bx1, by0, by1 = bounds
    nx, ny = bx1 - bx0 + 1, by1 - by0 + 1
    if nx <= 0 or ny <= 0:
        return np.zeros((0, 0), dtype=np.int64)
    if nx * ny > MAX_GRID_CELLS:
        raise ValueError("contact map would need %d cells; increase bin_size or narrow the region" % (nx * ny))
    width = ny + 1
    grid = np.zeros((nx + 1) * width, dtype=np.int64)
    for s1, e1, s2, e2, weight in parts:
        a = np.clip(s1 // bin_size, bx0, None) - bx0
        b = np.clip(e1 // bin_size, None, bx1) - bx0 + 1
        e = np.clip(s2 // bin_size, by0, None) - by0
        f = np.clip(e2 // bin_size, None, by1) - by0 + 1
        np.add.at(grid, a * width + e, weight)
        np.subtract.at(grid, a * width + f, weight)
        np.subtract.at(grid, b * width + e, weight)
        np.add.at(grid, b * width + f, weight)
    grid = grid.reshape(nx + 1, width)
    np.cumsum(grid, axis=0, out=grid)
    np.cumsum(grid, axis=1, out=grid)
    return grid[:nx, :ny]


ORIENTATIONS = ("oriented", "both")
HOMODIMER_SUBSETS = ("only", "exclude")


def _homodimer_rects(index: _Index, g: int, sign: int) -> Dict[str, np.ndarray]:
    """The homodimer-proxy hybrids of RNA ``g`` as one-record rectangles
    (the index's rectangles group records without their overlap score);
    ``sign`` -1 makes them subtract from a map."""
    rows = index.con.execute("SELECT s1, e1, s2, e2, type, reads, %s FROM hybrids WHERE g1 = ? AND g2 = ? AND %s"
                             % (index.support_sql, HOMODIMER), (g, g)).fetchall()
    table = np.asarray(rows, dtype=np.int64).reshape(-1, 7)
    out = {name: table[:, i] for i, name in enumerate(("s1", "e1", "s2", "e2", "type"))}
    out["count"] = np.full(len(table), sign, dtype=np.int64)
    out["reads"], out["support"] = sign * table[:, 5], sign * table[:, 6]
    return out


def _check_measure(measure: str) -> None:
    if measure not in MEASURES:
        raise ValueError("measure must be 'records', 'support' or 'reads'")


def _pair_rects(index: _Index, g1: Optional[int], g2: Optional[int], swapped: bool) -> Optional[Dict[str, np.ndarray]]:
    """Rectangles of the oriented pair ``(g1, g2)``; ``swapped`` loads ``(g2, g1)`` with the arms exchanged."""
    if g1 is None or g2 is None:
        return None
    rects = _load_rects(index, g2, g1) if swapped else _load_rects(index, g1, g2)
    if rects is None or not swapped:
        return rects
    out = dict(rects)
    out["s1"], out["e1"], out["s2"], out["e2"] = rects["s2"], rects["e2"], rects["s1"], rects["e1"]
    return out


def _contact_grid(indexes: List[_Index], gene: str, gene2: Optional[str], bin_size: int, region,
                  types: Optional[Sequence[str]], measure: str, orientation: str = "oriented",
                  homodimer: Optional[str] = None):
    """Per-index rectangle selections and the merged grid.

    ``orientation="both"`` adds the hybrids whose arm 1 is on ``gene2`` and
    arm 2 on ``gene`` with the arms swapped (the browser's "normalised"
    pairs).  For an intramolecular map (``gene2 == gene``) both settings keep
    the legacy rule: x = arm 1, y = arm 2, no mirroring.  ``homodimer``
    ``"only"`` / ``"exclude"`` keeps or drops the homodimer-proxy hybrids
    (both arms on one RNA, overlap score >= 5), as the web's contact map.
    """
    if homodimer is not None and homodimer not in HOMODIMER_SUBSETS:
        raise ValueError("homodimer must be 'only' or 'exclude'")
    if isinstance(bin_size, bool) or not isinstance(bin_size, int) or not 1 <= bin_size <= 100_000:
        raise ValueError("bin_size must be an integer between 1 and 100000")
    _check_measure(measure)
    if orientation not in ORIENTATIONS:
        raise ValueError("orientation must be 'oriented' or 'both'")
    gene2 = gene2 or gene
    bounds_nt = _region(region)
    selections = []
    length_x = length_y = 0
    for index in indexes:
        g1, g2 = index.gene(gene), index.gene(gene2)
        if g1 is not None:
            length_x = max(length_x, index.genes[gene][1])
        if g2 is not None:
            length_y = max(length_y, index.genes[gene2][1])
        found = [rects for rects in (_pair_rects(index, g1, g2, False),
                                     _pair_rects(index, g1, g2, True) if orientation == "both" and gene2 != gene else None)
                 if rects is not None]
        if homodimer == "only":
            found = [_homodimer_rects(index, g1, 1)] if found and gene2 == gene else []
        elif homodimer == "exclude" and found and gene2 == gene:
            found.append(_homodimer_rects(index, g1, -1))
        if not found:
            selections.append(None)
            continue
        s1, e1, s2, e2 = (np.concatenate([rects[k].astype(np.int64) for rects in found]) for k in ("s1", "e1", "s2", "e2"))
        weight = np.concatenate([rects[MEASURES[measure]].astype(np.int64) for rects in found])
        masks = [_type_mask(index, rects, types) for rects in found]
        mask = None if masks[0] is None else np.concatenate(masks)
        if bounds_nt is not None:
            x0, x1, y0, y1 = bounds_nt
            # keep rectangles that reach the region's bins
            keep = np.ones(len(s1), dtype=bool)
            keep &= e1 // bin_size >= x0 // bin_size
            if x1 is not None:
                keep &= s1 // bin_size <= x1 // bin_size
            keep &= e2 // bin_size >= y0 // bin_size
            if y1 is not None:
                keep &= s2 // bin_size <= y1 // bin_size
            mask = keep if mask is None else (mask & keep)
        if mask is not None:
            s1, e1, s2, e2, weight = s1[mask], e1[mask], s2[mask], e2[mask], weight[mask]
        selections.append((s1, e1, s2, e2, weight))
    present = [sel for sel in selections if sel is not None and len(sel[0])]
    # The selected total bounds every cell, including when exclusion
    # subtracts a subset of the original rectangles. Check before rasterising.
    if measure != "records" and sum(int(sel[4].max()) * len(sel[4]) for sel in present) >= 2**63:
        if sum(sum(map(int, sel[4])) for sel in present) >= 2**63:
            raise ValueError("contact total exceeds the signed 64-bit range")
    if bounds_nt is not None:
        x0, x1, y0, y1 = bounds_nt
        bx0, by0 = x0 // bin_size, y0 // bin_size
        bx1 = (x1 if x1 is not None else max([int(sel[1].max()) for sel in present] or [x0])) // bin_size
        by1 = (y1 if y1 is not None else max([int(sel[3].max()) for sel in present] or [y0])) // bin_size
    else:
        bx0 = by0 = 0
        bx1 = max([int(sel[1].max()) for sel in present] or [0]) // bin_size
        by1 = max([int(sel[3].max()) for sel in present] or [0]) // bin_size
    return selections, (bx0, bx1, by0, by1), (length_x, length_y)


def _grid_size(bounds: Tuple[int, int, int, int]) -> int:
    return max(0, bounds[1] - bounds[0] + 1) * max(0, bounds[3] - bounds[2] + 1)


def _coarser(bounds: Tuple[int, int, int, int], bin_size: int) -> int:
    """The doubled bin size, from ``bin_size``, whose grid over ``bounds``
    (bins of ``bin_size``) fits ``MAX_GRID_CELLS``: auto-binning starts there
    instead of asking for a dense grid it cannot allocate."""
    x0, x1 = bounds[0] * bin_size, bounds[1] * bin_size
    y0, y1 = bounds[2] * bin_size, bounds[3] * bin_size
    size = bin_size
    while size < 100_000 and (x1 // size - x0 // size + 1) * (y1 // size - y0 // size + 1) > MAX_GRID_CELLS:
        size = min(2 * size, 100_000)
    return size


def _cells(grid: np.ndarray, bounds, bin_size: int):
    ix, iy = np.nonzero(grid)
    return (ix + bounds[0]) * bin_size, (iy + bounds[2]) * bin_size, grid[ix, iy]


def _lengths_for(lengths: Dict[str, int], gene: str, gene2: Optional[str], observed: Tuple[int, int]) -> Tuple[int, int]:
    return (lengths.get(gene, observed[0]), lengths.get(gene2 or gene, observed[1]))


def contact_bins(indexes: Sequence[PathLike], gene: str, bin_size: int = 10, region: Any = None, *,
                 gene2: Optional[str] = None, types: Optional[Sequence[str]] = None, measure: str = "records",
                 max_cells: Optional[int] = None, orientation: str = "oriented", fixed_bin: bool = False,
                 lengths: Optional[Dict[str, int]] = None, homodimer: Optional[str] = None) -> Dict[str, Any]:
    """Non-empty contact-map cells for ``gene`` (x = arm 1, y = arm 2).

    Returns ``{gene, gene2, bin_size, requested_bin_size, adjusted, measure,
    orientation, fixed_bin, length, length2, region, cells, total, max, x: [],
    y: [], count: []}`` where ``x``/``y`` are bin starts in nt (row-major
    order) and ``total`` is the summed weight of the hybrids drawn.  With
    ``max_cells`` the bin size is doubled (up to 100,000; bins whose grid
    would exceed ``MAX_GRID_CELLS`` are skipped) until the map has at most
    that many non-empty cells, unless ``fixed_bin`` (then the requested bin is kept, so
    maps of several datasets line up; the dense-grid guard still applies).
    ``length``/``length2`` are reference lengths from ``lengths`` when known,
    otherwise the largest arm end seen.
    """
    if not isinstance(fixed_bin, bool):
        raise ValueError("fixed_bin must be a boolean")
    lengths = _check_lengths(lengths)
    opened = _indexes(indexes)
    requested = bin_size
    while True:
        selections, bounds, observed = _contact_grid(opened, gene, gene2, bin_size, region, types, measure, orientation, homodimer)
        parts = [sel for sel in selections if sel is not None and len(sel[0])]
        if not fixed_bin and max_cells is not None and parts and bin_size < 100_000 and _grid_size(bounds) > MAX_GRID_CELLS:
            # every finer map is too large to build, so it cannot be the answer
            bin_size = max(min(2 * bin_size, 100_000), _coarser(bounds, bin_size))
            continue
        grid = _rasterise(parts, bin_size, bounds) if parts else np.zeros((0, 0), dtype=np.int64)
        cells = int(np.count_nonzero(grid))
        if fixed_bin or max_cells is None or cells <= max_cells or bin_size >= 100_000:
            break
        bin_size = min(2 * bin_size, 100_000)  # the largest bin the grid takes
    x, y, count = _cells(grid, bounds, bin_size)
    length, length2 = _lengths_for(lengths, gene, gene2, observed)
    # Match the Region validator: a short reference cannot hide observed arms.
    length, length2 = max(length, observed[0]), max(length2, observed[1])
    return {
        "gene": gene, "gene2": gene2 or gene, "bin_size": bin_size, "requested_bin_size": requested,
        "adjusted": bin_size != requested, "measure": measure, "orientation": orientation, "fixed_bin": fixed_bin,
        "homodimer": homodimer,
        "length": length, "length2": length2,
        "region": region, "cells": cells, "total": int(sum(int(sel[4].sum()) for sel in parts)),
        "max": int(count.max()) if len(count) else 0,
        "x": x.tolist(), "y": y.tolist(), "count": count.tolist(),
    }


def _union_bounds(*bounds: Tuple[int, int, int, int]) -> Tuple[int, int, int, int]:
    return (min(b[0] for b in bounds), max(b[1] for b in bounds), min(b[2] for b in bounds), max(b[3] for b in bounds))


def _side_grid(selections, bin_size: int, bounds) -> np.ndarray:
    parts = [sel for sel in selections if sel is not None and len(sel[0])]
    if parts:
        return _rasterise(parts, bin_size, bounds)
    nx, ny = bounds[1] - bounds[0] + 1, bounds[3] - bounds[2] + 1
    if nx * ny > MAX_GRID_CELLS:
        raise ValueError("contact map would need %d cells; increase bin_size or narrow the region" % (nx * ny))
    return np.zeros((nx, ny), dtype=np.int64)


NORMALISATIONS = ("library", "none")


def _library(index: _Index, measure: str) -> int:
    if measure == "support":
        return index.support_total
    return int(index.meta[measure])


def compare_bins(indexes_a: Sequence[PathLike], indexes_b: Sequence[PathLike], gene: str, bin_size: int = 10,
                 region: Any = None, *, gene2: Optional[str] = None, types: Optional[Sequence[str]] = None,
                 measure: str = "records", orientation: str = "oriented", max_cells: Optional[int] = None,
                 fixed_bin: bool = False, lengths: Optional[Dict[str, int]] = None,
                 normalisation: str = "library",
                 rna_pairs: Optional[Sequence[Tuple[str, str, int, int]]] = None) -> Dict[str, Any]:
    """Two conditions on one shared bin grid (descriptive, no statistics),
    as the web Compare page (``computeComparison`` in web/analysis-data.js).

    ``rna_pairs`` gives (X, Y, X length, Y length) for each index in A then B
    order. Match positions on the shared grid without aligning sequences.
    Each index is one dataset.  With ``normalisation="library"`` a dataset's
    counts are scaled to per million of its own library (its total records,
    cluster support or reads, by ``measure``); a condition's value is the
    mean of its datasets' values.  Cells non-empty on either side are
    returned in row-major order::

        {gene, gene2, bin_size, requested_bin_size, adjusted, measure, orientation,
         normalisation, length, length2, region, cells, library_a, library_b,
         libraries_a, libraries_b, pseudocount,
         x: [], y: [], a: [], b: [], a_count: [], b_count: [], effect: [], log2ratio: []}

    ``a``/``b`` are the condition values, ``a_count``/``b_count`` the summed
    raw counts, ``effect = log2((a + p) / (b + p))`` with ``p`` 1 (per
    million) or 0.5 (raw means, ``normalisation="none"``), and ``log2ratio``
    its negation (B over A).  ``max_cells`` doubles the shared bin size
    (unless ``fixed_bin``; as ``contact_bins``) until the union has at most
    that many cells.
    """
    if not isinstance(fixed_bin, bool):
        raise ValueError("fixed_bin must be a boolean")
    if normalisation not in NORMALISATIONS:
        raise ValueError("normalisation must be 'library' or 'none'")
    _check_measure(measure)
    lengths = _check_lengths(lengths)
    side_a, side_b = _indexes(indexes_a), _indexes(indexes_b)
    if rna_pairs is not None:
        if len(rna_pairs) != len(side_a) + len(side_b):
            raise ValueError("rna_pairs must give one RNA pair per index")
        for pair in rna_pairs:
            if (not isinstance(pair, (tuple, list)) or len(pair) != 4 or
                    not all(isinstance(name, str) and name.strip() for name in pair[:2]) or
                    not all(type(size) is int and size >= 0 for size in pair[2:])):
                raise ValueError("rna_pairs needs two RNA names and their lengths per index")
        gene, gene2 = rna_pairs[0][:2]

    def select(indexes, offset):
        if rna_pairs is None:
            return _contact_grid(indexes, gene, gene2, bin_size, region, types, measure, orientation)
        selections, bounds = [], []
        length_x = length_y = 0
        for i, index in enumerate(indexes, offset):
            x, y, nx, ny = rna_pairs[i]
            parts, extent, observed = _contact_grid([index], x, y, bin_size, region, types, measure, orientation)
            selections.extend(parts)
            bounds.append(extent)
            length_x, length_y = max(length_x, nx or observed[0]), max(length_y, ny or observed[1])
        return selections, _union_bounds(*bounds), (length_x, length_y)

    libraries_a = [_library(index, measure) for index in side_a]
    libraries_b = [_library(index, measure) for index in side_b]
    requested = bin_size
    while True:
        sel_a, bounds_a, observed_a = select(side_a, 0)
        sel_b, bounds_b, observed_b = select(side_b, len(side_a))
        bounds = _union_bounds(bounds_a, bounds_b)
        if (not fixed_bin and max_cells is not None and bin_size < 100_000 and _grid_size(bounds) > MAX_GRID_CELLS
                and any(sel is not None and len(sel[0]) for sel in sel_a + sel_b)):
            bin_size = max(min(2 * bin_size, 100_000), _coarser(bounds, bin_size))
            continue
        # running sums per condition, not one grid per dataset
        occupied = None
        sums = []
        for selections, libraries in ((sel_a, libraries_a), (sel_b, libraries_b)):
            raw = scaled = None
            for sel, library in zip(selections, libraries):
                grid = _side_grid([sel], bin_size, bounds)
                if occupied is None:
                    occupied = np.zeros(grid.shape, dtype=bool)
                occupied |= grid != 0
                if raw is None:
                    raw = grid.copy()
                else:
                    raw += grid
                    if rna_pairs is not None and measure != "records" and np.any(raw < 0):
                        raise ValueError("contact total exceeds the signed 64-bit range")
                if normalisation == "library":
                    values = grid * (1e6 / max(1, library))
                    if scaled is None:
                        scaled = values
                    else:
                        scaled += values
                    del values
                del grid
            sums.append((raw, scaled, len(selections)))
        ix, iy = np.nonzero(occupied)
        del occupied
        if fixed_bin or max_cells is None or len(ix) <= max_cells or bin_size >= 100_000:
            break
        del sums
        bin_size = min(2 * bin_size, 100_000)

    def side(raw: np.ndarray, scaled: Optional[np.ndarray], datasets: int) -> Tuple[np.ndarray, np.ndarray]:
        count = raw[ix, iy]
        total = scaled[ix, iy] if scaled is not None else count.astype(np.float64)
        return count, total / datasets

    count_a, norm_a = side(*sums[0])
    count_b, norm_b = side(*sums[1])
    del sums
    pseudocount = 1.0 if normalisation == "library" else 0.5
    effect = np.log2((norm_a + pseudocount) / (norm_b + pseudocount))
    observed = (max(observed_a[0], observed_b[0]), max(observed_a[1], observed_b[1]))
    length, length2 = observed if rna_pairs is not None else _lengths_for(lengths, gene, gene2, observed)
    return {
        "gene": gene, "gene2": gene2 or gene, "bin_size": bin_size, "requested_bin_size": requested,
        "adjusted": bin_size != requested, "measure": measure, "orientation": orientation,
        "normalisation": normalisation, "length": length, "length2": length2, "region": region,
        "cells": int(len(ix)), "library_a": sum(libraries_a), "library_b": sum(libraries_b),
        "libraries_a": libraries_a, "libraries_b": libraries_b, "pseudocount": pseudocount,
        "x": ((ix + bounds[0]) * bin_size).tolist(), "y": ((iy + bounds[2]) * bin_size).tolist(),
        "a": np.round(norm_a, 6).tolist(), "b": np.round(norm_b, 6).tolist(),
        "a_count": count_a.tolist(), "b_count": count_b.tolist(),
        "effect": np.round(effect, 6).tolist(), "log2ratio": np.round(-effect, 6).tolist(),
    }


def top_interactions(indexes: Sequence[PathLike], gene: str, bin_size: int = 10, n: int = 50, *,
                     gene2: Optional[str] = None, region: Any = None, types: Optional[Sequence[str]] = None,
                     measure: str = "records", orientation: str = "oriented") -> Dict[str, Any]:
    """The ``n`` strongest contact cells, with the per-index counts behind each.

    Ties are broken by position (x, then y).  Each row is
    ``{x, y, x_end, y_end, count, per_index: [..]}``.
    """
    if isinstance(n, bool) or not isinstance(n, int) or not 1 <= n <= MAX_LIMIT:
        raise ValueError("n must be an integer between 1 and %d" % MAX_LIMIT)
    opened = _indexes(indexes)
    selections, bounds, lengths = _contact_grid(opened, gene, gene2, bin_size, region, types, measure, orientation)
    shape = (bounds[1] - bounds[0] + 1, bounds[3] - bounds[2] + 1)
    present = [sel is not None and len(sel[0]) > 0 for sel in selections]
    total = None
    for sel, has in zip(selections, present):
        if has:
            grid = _rasterise([sel], bin_size, bounds)
            if total is None:
                total = grid.copy()
            else:
                total += grid
            del grid
    if total is None:
        # nothing in the region: no grid (an empty region can still be huge)
        total = np.zeros((0,), dtype=np.int64)
    flat = total.reshape(-1)
    nonzero = np.flatnonzero(flat)
    if len(nonzero) > n:
        # partial selection, then exact ordering of the candidates (ties included)
        threshold = np.partition(flat[nonzero], len(nonzero) - n)[len(nonzero) - n]
        nonzero = nonzero[flat[nonzero] >= threshold]
    order = nonzero[np.lexsort((nonzero, -flat[nonzero]))][:n]
    counts = flat[order]
    del total, flat
    # the per-index counts of the chosen cells only: one index's grid at a time
    per_index = np.zeros((len(order), len(selections)), dtype=np.int64)
    if len(order) and sum(present) > 1:
        for column, (sel, has) in enumerate(zip(selections, present)):
            if has:
                per_index[:, column] = _rasterise([sel], bin_size, bounds).reshape(-1)[order]
    elif len(order):
        per_index[:, present.index(True)] = counts
    rows = []
    for row, cell in enumerate(order.tolist()):
        ix, iy = divmod(cell, shape[1])
        x, y = (ix + bounds[0]) * bin_size, (iy + bounds[2]) * bin_size
        rows.append({"x": x, "y": y, "x_end": x + bin_size - 1, "y_end": y + bin_size - 1, "count": int(counts[row]),
                     "per_index": per_index[row].tolist()})
    return {"gene": gene, "gene2": gene2 or gene, "bin_size": bin_size, "measure": measure,
            "length": lengths[0], "length2": lengths[1], "indexes": [str(i.path) for i in opened], "rows": rows}


# --------------------------------------------------------------------------
# hybrids


_ORDERS = {
    "file": ("id", False),
    "reads": ("reads", True),
    "support": ("support", True),
    "position": ("s1", False),
    "dg": ("dg", False),
}

HOMODIMER = "g1 = g2 AND overlap IS NOT NULL AND overlap >= 5"  # the web's homodimer proxy

# search: the hybrid ids whose text matches, as a temp table in the index's
# own connection (SQLite joins it without a Python call per row), by (index,
# its stamp, query). The tables are bounded by their ids in all; the latest
# query is kept over every index, so paging a search never rereads a .hyb.
_found_tables: "OrderedDict[Tuple[str, Tuple[int, int], str], Tuple[_Index, str, int]]" = OrderedDict()
_found_rows = 0
_FOUND_ROWS = 20_000_000
_found_serial = itertools.count()


def _forget_found(index: _Index) -> None:
    """Drop the cache entries of ``index``'s search tables (call under
    ``_lock``); the tables go with its connection."""
    global _found_rows
    for key in [k for k, entry in _found_tables.items() if entry[0] is index]:
        _found_rows -= _found_tables.pop(key)[2]


def _drop_found(index: _Index, table: str) -> None:
    try:
        index.con.execute("DROP TABLE IF EXISTS temp.%s" % table)
        index.con.commit()
    except sqlite3.Error:  # the index was closed (reopened after a rebuild): the table went with it
        pass


def _field_text(value: bytes) -> str:
    """A HYB text field, trimmed with JavaScript's String.trim whitespace."""
    return hybfile.strip_field(value).decode("utf-8", "replace")


def _search_table(index: _Index, query: str) -> str:
    """Find the hybrids whose id, sequence, RNA names, chimera type or overlap
    score contain ``query`` (case-insensitive; the web's interaction search,
    over the same fields joined by spaces). The id and sequence are read from
    the sample's .hyb, which must be the file the index was built from.
    Returns the name of the temp table of their ids."""
    return _found_table(index, query, lambda: _scan_search(index, query))


def _evalue_table(index: _Index, max_evalue: float) -> str:
    """The temp table of the hybrids whose arm e-values (.hyb columns 9 and
    15) are all at most ``max_evalue``; a missing e-value passes, as the
    web's maximum e-value filter."""
    return _found_table(index, "\x00evalue:%r" % float(max_evalue), lambda: _scan_evalue(index, max_evalue))


def _found_table(index: _Index, query: str, scan) -> str:
    """The temp table of the ids ``scan`` finds, cached by (index, stamp, query)."""
    global _found_rows
    key = (str(index.path), index.stamp, query)
    with _lock:
        entry = _found_tables.get(key)
        if entry is not None and entry[0] is index:
            _found_tables.move_to_end(key)
            return entry[1]
    found = scan()
    table = "hyb2_found_%d" % next(_found_serial)
    index.con.execute("CREATE TEMP TABLE %s(id INTEGER PRIMARY KEY)" % table)
    index.con.executemany("INSERT INTO temp.%s VALUES (?)" % table, ((rid,) for rid in found))
    index.con.commit()
    dropped = []
    with _lock:
        old = _found_tables.pop(key, None)
        if old is not None:
            _found_rows -= old[2]
            dropped.append(old[:2])
        _found_tables[key] = (index, table, len(found))
        _found_rows += len(found)
        for other in list(_found_tables):
            if _found_rows <= _FOUND_ROWS:
                break
            if other[2] != query:
                gone = _found_tables.pop(other)
                _found_rows -= gone[2]
                dropped.append(gone[:2])
    for old_index, old_table in dropped:
        _drop_found(old_index, old_table)
    return table


def _checked_source(index: _Index, what: str) -> str:
    """The sample's .hyb, which must be unchanged since the index was built."""
    meta = index.meta
    source = meta.get("source_path")
    try:
        stat = os.stat(source) if source else None
    except OSError:
        stat = None
    if stat is None or stat.st_size != meta.get("source_size") or stat.st_mtime_ns != meta.get("source_mtime_ns"):
        raise ValueError("%s reads the sample's .hyb file, which has moved or changed since its index was built" % what)
    return source


def _scan_evalue(index: _Index, max_evalue: float) -> List[int]:
    """The ids of the hybrids with no arm e-value above ``max_evalue``, read from the .hyb."""
    source = _checked_source(index, "the e-value filter")
    found = []
    with open(source, "rb") as handle:
        for rid, offset in index.con.execute("SELECT id, offset FROM hybrids ORDER BY offset"):
            handle.seek(offset)
            cols = handle.readline().rstrip(b"\r\n").split(b"\t", 15)
            if all(value is None or value <= max_evalue for value in (_evalue(cols, 8), _evalue(cols, 14))):
                found.append(rid)
    return found


def _evalue(cols: List[bytes], k: int) -> Optional[float]:
    """Column ``k`` of a split .hyb line as an optional number (the web's
    parseOptionalNumber: none unless it is a finite decimal/scientific value)."""
    if len(cols) <= k:
        return None
    return hybfile._optional_number(cols[k])


# Display labels from web/ui-kit.js; the bridge parity test searches every
# pattern category using that production UI catalog, not a browser mock.
_CHIMERA_LABELS = {
    "Type 1": "Separated · 5′ arm first",
    "Type 2": "Separated · 3′ arm first",
    "Type 3": "Overlap · 5′ arm starts first",
    "Type 4": "Shared end · 5′ arm longer",
    "Type 5": "5′ arm contains 3′ arm",
    "Type 6": "Shared start · 5′ arm longer",
    "Type 7": "Overlap · 3′ arm starts first",
    "Type 8": "Identical intervals",
    "Type 9": "Shared end · 3′ arm longer",
    "Type 10": "Shared start · 3′ arm longer",
    "Type 11": "3′ arm contains 5′ arm",
    "Type 12": "Touching · 5′ arm first",
    "Type 13": "Touching · 3′ arm first",
    "Intermolecular": "Different RNAs",
}


def _chimera_search_text(value: str) -> str:
    """Stored type, display code and pattern name, as the Web search sees them."""
    code = re.sub(r"^Type[_ ]?([0-9]+)$", r"Type \1", value, flags=re.I | re.ASCII)
    return " ".join(dict.fromkeys((value, code, _CHIMERA_LABELS.get(code, value))))


def _scan_search(index: _Index, query: str) -> List[int]:
    """The ids of the hybrids whose text contains ``query``, read from the .hyb."""
    source = _checked_source(index, "search")
    names = index.gene_names
    types = {key: _chimera_search_text(value) for key, value in index.type_names.items()}
    found = []
    rows = iter(index.con.execute("SELECT id, offset, g1, g2, type, overlap FROM hybrids ORDER BY offset"))
    row = next(rows, None)
    offset = 0
    with open(source, "rb") as handle:
        for line_number, line in enumerate(handle, 1):
            if row is None:
                break
            if offset == row[1]:
                rid, _, g1, g2, ctype, overlap = row
                cols = line.rstrip(b"\r\n").split(b"\t", 2)
                text = " ".join((_field_text(cols[0]) or "line_%d" % line_number, _field_text(cols[1]),
                                 names[g1], names[g2], types.get(ctype, ""),
                                 "" if overlap is None else js_number(float(overlap)))).lower()
                if query in text:
                    found.append(rid)
                row = next(rows, None)
            offset += len(line)
    return found


def _filter_sql(index: _Index, filters: Dict[str, Any]) -> Optional[Tuple[str, list]]:
    """WHERE clause for one index; ``None`` when the filter cannot match."""
    clauses: List[str] = []
    params: list = []
    g1 = g2 = None
    if filters.get("gene1") is not None:
        g1 = index.gene(str(filters["gene1"]))
        if g1 is None:
            return None
        clauses.append("g1 = ?")
        params.append(g1)
    if filters.get("gene2") is not None:
        g2 = index.gene(str(filters["gene2"]))
        if g2 is None:
            return None
        clauses.append("g2 = ?")
        params.append(g2)
    g = None
    if filters.get("gene") is not None:
        g = index.gene(str(filters["gene"]))
        if g is None:
            return None
    if filters.get("partner") is not None:
        # the web's RNA + partner: the pair in either arm order; a partner
        # alone is an RNA on either arm
        p = index.gene(str(filters["partner"]))
        if p is None:
            return None
        if g is None:
            g = p
        else:
            clauses.append("((g1 = ? AND g2 = ?) OR (g1 = ? AND g2 = ?))")
            params.extend((g, p, p, g))
            g = None
    if g is not None:
        clauses.append("(g1 = ? OR g2 = ?)")
        params.extend((g, g))
    if filters.get("intra") is not None:
        clauses.append("g1 = g2" if filters["intra"] else "g1 != g2")
    homodimer = filters.get("homodimer")
    if homodimer is not None:
        if homodimer not in ("only", "exclude"):
            raise ValueError("homodimer must be \"only\" or \"exclude\"")
        clauses.append("(%s)" % HOMODIMER if homodimer == "only" else "NOT (%s)" % HOMODIMER)
    search = filters.get("search")
    if search is not None:
        if not isinstance(search, str):
            raise ValueError("search must be text")
        query = search.strip().lower()
        if query:
            clauses.append("id IN temp.%s" % _search_table(index, query))
    if filters.get("id") is not None:
        rid = filters["id"]
        if isinstance(rid, bool) or not isinstance(rid, int):
            raise ValueError("id must be an integer")
        clauses.append("id = ?")
        params.append(rid)
    either = filters.get("either")
    if either is not None:
        if not isinstance(either, list) or not all(isinstance(item, dict) for item in either):
            raise ValueError("either must be a list of filter objects")
        sides: List[str] = []
        side_params: list = []
        every = False
        for item in either:
            part = _filter_sql(index, item)
            if part is None:
                continue
            if not part[0]:
                every = True  # this side matches every row
                break
            sides.append("(%s)" % part[0][len(" WHERE "):])
            side_params.extend(part[1])
        if not every:
            if not sides:
                return None
            clauses.append("(%s)" % " OR ".join(sides))
            params.extend(side_params)
    anchor = filters.get("anchor")
    if anchor is not None:
        part = _anchor_sql(index, anchor)
        if part is None:
            return None
        clauses.append(part[0])
        params.extend(part[1])
    max_evalue = filters.get("max_evalue")
    if max_evalue is not None:
        if isinstance(max_evalue, bool) or not isinstance(max_evalue, (int, float)) or max_evalue != max_evalue:
            raise ValueError("max_evalue must be a number")
        if max_evalue < 0:
            return None  # an impossible filter also excludes missing e-values
        clauses.append("id IN temp.%s" % _evalue_table(index, max_evalue))
    region = _region(filters.get("region"))
    if region is not None:
        x0, x1, y0, y1 = region
        if filters.get("region", {}).get("x") is not None:
            clauses.append("e1 >= ? AND s1 <= ?")
            params.extend((x0, x1))
            # bound the start so SQLite can range-scan the (g1, g2, s1) index
            if g1 is not None and g2 is not None:
                span = index.spans.get((g1, g2), (0, 0))[0]
                clauses.append("s1 >= ?")
                params.append(x0 - span)
        if filters.get("region", {}).get("y") is not None:
            clauses.append("e2 >= ? AND s2 <= ?")
            params.extend((y0, y1))
    types = filters.get("types")
    if types:
        if not isinstance(types, (list, tuple)):
            raise ValueError("types must be a list of chimera type names")
        ids = [index.types[t] for t in types if t in index.types]
        if not ids:
            return None
        clauses.append("type IN (%s)" % ",".join("?" * len(ids)))
        params.extend(ids)
    for key, column, op in (("min_reads", "reads", ">="), ("max_reads", "reads", "<="),
                            ("min_support", index.support_sql, ">="),
                            ("min_dg", "dg", ">="), ("max_dg", "dg", "<=")):
        value = filters.get(key)
        if value is not None:
            if isinstance(value, bool) or not isinstance(value, (int, float)):
                raise ValueError("%s must be a number" % key)
            clauses.append("%s %s ?" % (column, op))
            params.append(value)
    return (" WHERE " + " AND ".join(clauses) if clauses else ""), params


def _anchor_sql(index: _Index, anchor: Any) -> Optional[Tuple[str, list]]:
    """The ``region`` query's rows as a WHERE clause: an arm on ``gene``
    overlapping (or, ``overlap`` ``"contained"``, inside) ``[start, end]``,
    either arm order, the other arm on ``partner`` (inside ``[partner_start,
    partner_end]`` when given). ``None`` when a gene is not in the index."""
    if not isinstance(anchor, dict):
        raise ValueError("anchor must be an object")
    gene, partner = anchor.get("gene"), anchor.get("partner")
    if not isinstance(gene, str) or not gene or (partner is not None and (not isinstance(partner, str) or not partner)):
        raise ValueError("anchor gene and partner must be names")
    lo, hi = _span(anchor.get("start"), "anchor start"), _span(anchor.get("end"), "anchor end")
    if lo is None or hi is None or lo > hi:
        raise ValueError("anchor needs a start not after its end")
    plo, phi = _span(anchor.get("partner_start"), "anchor partner_start"), _span(anchor.get("partner_end"), "anchor partner_end")
    if (plo is None) != (phi is None) or (plo is not None and (partner is None or plo > phi)):
        raise ValueError("an anchor partner range needs a partner, a start and an end, start not after end")
    rule = anchor.get("overlap") or "any"
    if rule not in OVERLAP_RULES:
        raise ValueError("anchor overlap must be 'any' or 'contained'")
    g = index.gene(gene)
    p = index.gene(partner) if partner is not None else None
    if g is None or (partner is not None and p is None):
        return None

    def within(start: str, end: str, a: int, b: int) -> Tuple[str, list]:
        if rule == "contained":
            return "%s >= ? AND %s <= ?" % (start, end), [a, b]
        return "%s <= ? AND %s >= ?" % (start, end), [b, a]

    sides, params = [], []
    for mine, other, arm, other_arm in (("g1", "g2", ("s1", "e1"), ("s2", "e2")), ("g2", "g1", ("s2", "e2"), ("s1", "e1"))):
        sql, values = ["%s = ?" % mine], [g]
        if p is not None:
            sql.append("%s = ?" % other)
            values.append(p)
        clause, more = within(arm[0], arm[1], lo, hi)
        sql.append(clause)
        values += more
        if plo is not None:
            clause, more = within(other_arm[0], other_arm[1], plo, phi)
            sql.append(clause)
            values += more
        sides.append("(%s)" % " AND ".join(sql))
        params += values
    return "(%s OR %s)" % tuple(sides), params


def _type_source(cols: List[bytes]) -> str:
    """Where a line's chimera type comes from, as the web's parseAnnotations:
    the actual column when the HYB2 layout names one (column 17, or column 18 of
    sam2hyb's 18 columns with an empty column 16), else ``inferred``."""
    if len(cols) >= 18 and not hybfile.strip_field(cols[15]):
        column = 18
    elif len(cols) >= 17:
        column = 17
    else:
        return "inferred"
    return f"column_{column}" if hybfile._type_name(cols[column - 1]) else "inferred"


def _line_numbers(source: str, offsets: Iterable[int]) -> Dict[int, int]:
    """1-based source lines at byte offsets, counted in one forward scan."""
    count, out = 0, {}
    with open(source, "rb") as handle:
        for offset in sorted(set(offsets)):
            left = offset - handle.tell()
            while left > 0:
                chunk = handle.read(min(left, 1 << 22))
                if not chunk:
                    break
                count += chunk.count(b"\n")
                left -= len(chunk)
            out[offset] = count + 1
    return out


def _read_lines(source: Optional[str], meta: Dict[str, Any], offsets: List[int], line_numbers: bool = False) -> Dict[int, Dict[str, Any]]:
    """What the index does not keep of each row, read back from the .hyb
    when it is unchanged: ``{name, sequence, evalue1, evalue2, raw,
    read_start1, read_end1, read_start2, read_end2, type_source}`` and, with
    ``line_numbers``, ``line``. Names and sequences are trimmed; a blank name
    becomes ``line_N`` at its physical source line. ``raw`` stays unchanged."""
    if not source or not offsets:
        return {}
    try:
        stat = os.stat(source)
        if stat.st_size != meta.get("source_size") or stat.st_mtime_ns != meta.get("source_mtime_ns"):
            return {}
        out = {}
        with open(source, "rb") as handle:
            for offset in sorted(set(offsets)):
                handle.seek(offset)
                line = handle.readline().rstrip(b"\r\n")
                cols = line.split(b"\t")
                out[offset] = {"name": _field_text(cols[0]),
                               "sequence": _field_text(cols[1]) if len(cols) > 1 else "",
                               "evalue1": _evalue(cols, 8), "evalue2": _evalue(cols, 14), "raw": line.decode("utf-8", "replace"),
                               "read_start1": _evalue(cols, 4), "read_end1": _evalue(cols, 5),
                               "read_start2": _evalue(cols, 10), "read_end2": _evalue(cols, 11),
                               "type_source": _type_source(cols)}
        needed = [offset for offset, item in out.items() if line_numbers or not item["name"]]
        if needed:
            for offset, number in _line_numbers(source, needed).items():
                item = out[offset]
                item["name"] = item["name"] or "line_%d" % number
                if line_numbers:
                    item["line"] = number
        return out
    except OSError:
        return {}


_ROW_COLUMN = {"id": 0, "s1": 2, "reads": 7, "dg": 8, "support": 12}


def _merge_key(row: tuple, column: str, descending: bool, number: int) -> tuple:
    """Sort key matching each index's SQL ORDER BY, extended across indexes."""
    if column == "id":
        return (number, row[0])
    value = row[_ROW_COLUMN[column]]
    if value is None:
        return (True, 0, number, row[0])
    return (False, -value if descending else value, number, row[0])


# "Load more": where each index's stream stood after a page, so the next
# page reads on from there instead of every row before its offset. By
# (indexes and stamps, filters, order) -> {"total": n, "ends": {offset: cursors}}.
_cursors: "OrderedDict[tuple, Dict[str, Any]]" = OrderedDict()
_CURSOR_QUERIES = 32
_CURSOR_ENDS = 16


def _after(expression: str, descending: bool, cursor: Tuple[Any, int]) -> Tuple[str, list]:
    """SQL for the rows after ``cursor`` (sort value, id) in ``expression IS NULL, expression, id`` order."""
    value, rid = cursor
    if expression == "id":
        return "id > ?", [rid]
    if value is None:
        return "(%s IS NULL AND id > ?)" % expression, [rid]
    return ("(%s IS NULL OR %s %s ? OR (%s = ? AND id > ?))" % (expression, expression, "<" if descending else ">", expression),
            [value, value, rid])


def hybrids(indexes: Sequence[PathLike], filters: Optional[Dict[str, Any]] = None, limit: int = 100, offset: int = 0, *,
            order: str = "file", with_sequence: bool = True, with_raw: bool = False,
            partners: bool = False, count_mode: str = "support", with_line: bool = False,
            totals: bool = False) -> Dict[str, Any]:
    """Filtered hybrid rows across indexes.

    ``filters``: ``gene1``, ``gene2``, ``gene`` (either arm), ``partner`` (with
    ``gene``: the pair in either arm order, as the web's RNA + partner; alone,
    either arm), ``intra`` (bool),
    ``homodimer`` (``"only"``/``"exclude"``: same RNA and overlap >= 5),
    ``search`` (text, see ``_search_table``),
    ``region`` (``{"x": [s, e], "y": [s, e]}``, overlap with arm 1 / arm 2),
    ``types`` (list), ``min_reads``/``max_reads``, ``min_support``,
    ``min_dg``/``max_dg`` (a row without dG never matches these),
    ``max_evalue`` (no arm e-value above it; read from the .hyb, see
    ``_evalue_table``; a negative cap matches nothing),
    ``anchor`` (``{gene, start, end, overlap?, partner?,
    partner_start?, partner_end?}``: the rows ``region`` counts, see
    ``_anchor_sql``), ``id`` (a row id: that row of each index), ``either``
    (a list of filter objects: the rows matching any of them, e.g. both arm
    orders of a contact map cell).
    ``order``: ``file`` (index order, then file order), ``reads`` / ``support``
    (raw reads / cluster support, desc; missing reads count as zero),
    ``position`` (arm 1 start), ``dg`` (asc, missing last). All ties keep
    index selection order, then file order, as the Web provider does.
    Returns ``{total, limit, offset, order, rows: [{index, id, name, sequence,
    evalue1, evalue2, read_start1, read_end1, read_start2, read_end2,
    type_source, gene1, start1, end1, gene2, start2, end2, reads, support,
    dg, overlap, type}]}`` (the read coordinates are the .hyb's columns 5, 6,
    11 and 12; ``type_source`` is ``column_17``, ``column_18`` or ``inferred``, as the web's
    record); ``with_raw`` adds each row's .hyb line as ``raw``
    (the web's HYB export), ``with_line`` its 1-based line number as ``line``
    (a scan of the file up to the row, so meant for a row or a few). ``partners`` with a ``gene`` filter adds
    ``partners: [{name, records, support}]``, the web's partner panel: the
    other arm's RNA of each matching row, most first by ``count_mode``
    (``support`` or ``records``). ``totals`` adds ``support_total`` and
    ``reads_total``, the cluster support and raw reads of all the matching
    rows (a contact map region's counts: its cells' sum would count a row
    once per bin pair its arms cover).
    """
    filters = dict(filters or {})
    if isinstance(limit, bool) or not isinstance(limit, int) or not 0 <= limit <= MAX_LIMIT:
        raise ValueError("limit must be an integer between 0 and %d" % MAX_LIMIT)
    if isinstance(offset, bool) or not isinstance(offset, int) or offset < 0:
        raise ValueError("offset must be a non-negative integer")
    if order not in _ORDERS:
        raise ValueError("order must be one of %s" % ", ".join(sorted(_ORDERS)))
    if count_mode not in ("support", "records"):
        raise ValueError("count_mode must be \"support\" or \"records\"")
    column, descending = _ORDERS[order]
    opened = _indexes(indexes)
    key = (tuple((str(index.path), index.stamp) for index in opened), json.dumps(filters, sort_keys=True, default=repr), order)
    with _lock:
        known = _cursors.get(key)
        if known is not None:
            _cursors.move_to_end(key)
        total = known["total"] if known is not None else None
        base = max((end for end in known["ends"] if end <= offset), default=0) if known is not None else 0
        cursors = known["ends"][base] if base else [None] * len(opened)
    skip = offset - base
    counted = 0
    sums = [0, 0]  # support, reads
    streams = []
    for number, index in enumerate(opened):
        where = _filter_sql(index, filters)
        if where is None:
            continue
        clause, params = where
        if total is None:
            counted += index.meta["records"] if not clause else index.con.execute("SELECT count(*) FROM hybrids" + clause, params).fetchone()[0]
        if totals:
            support, reads = index.con.execute("SELECT coalesce(sum(%s), 0), coalesce(sum(reads), 0) FROM hybrids%s"
                                               % (index.support_sql, clause), params).fetchone()
            sums[0] += support
            sums[1] += reads
        if limit == 0:
            continue
        expression = index.support_sql if column == "support" else column
        if cursors[number] is not None:
            after, more = _after(expression, descending, cursors[number])
            clause, params = clause + (" AND " if clause else " WHERE ") + after, params + more
        sort = "%s IS NULL, %s %s, id" % (expression, expression, "DESC" if descending else "ASC")
        rows = index.con.execute(
            "SELECT id, g1, s1, e1, g2, s2, e2, reads, dg, overlap, type, offset, %s FROM hybrids%s ORDER BY %s LIMIT ?"
            % (index.support_sql, clause, sort), params + [skip + limit]).fetchall()
        streams.append([(_merge_key(row, column, descending, number), number, row) for row in rows])
    total = counted if total is None else total
    consumed = list(heapq.merge(*streams, key=lambda item: item[0]))[:skip + limit] if streams else []
    merged = consumed[skip:]
    if limit:
        reached = list(cursors)
        for _, number, row in consumed:
            reached[number] = (row[_ROW_COLUMN[column]], row[0])
        with _lock:
            entry = _cursors.setdefault(key, {"total": total, "ends": {}})
            _cursors.move_to_end(key)
            entry["ends"][offset + len(merged)] = reached
            while len(entry["ends"]) > _CURSOR_ENDS:
                del entry["ends"][min(entry["ends"])]
            while len(_cursors) > _CURSOR_QUERIES:
                _cursors.popitem(last=False)
    lookups: Dict[int, Dict[int, Dict[str, Any]]] = {}
    if with_sequence or with_raw or with_line:
        for number, index in enumerate(opened):
            offs = [row[11] for _, n, row in merged if n == number]
            lookups[number] = _read_lines(index.meta.get("source_path"), index.meta, offs, with_line)
    out = []
    for _, number, row in merged:
        index = opened[number]
        read = lookups.get(number, {}).get(row[11], {})
        item = {"index": number, "id": row[0], "name": read.get("name"), "sequence": read.get("sequence"),
                "evalue1": read.get("evalue1"), "evalue2": read.get("evalue2"),
                "read_start1": read.get("read_start1"), "read_end1": read.get("read_end1"),
                "read_start2": read.get("read_start2"), "read_end2": read.get("read_end2"), "type_source": read.get("type_source"),
                "gene1": index.gene_names[row[1]], "start1": row[2], "end1": row[3],
                "gene2": index.gene_names[row[4]], "start2": row[5], "end2": row[6],
                "reads": row[7], "support": row[12], "dg": row[8], "overlap": row[9], "type": index.type_names.get(row[10])}
        if with_raw:
            item["raw"] = read.get("raw")
        if with_line:
            item["line"] = read.get("line")
        out.append(item)
    result = {"total": total, "limit": limit, "offset": offset, "order": order, "rows": out}
    if totals:
        result["support_total"], result["reads_total"] = sums
    if partners and filters.get("gene") is not None:
        result["partners"] = _partner_counts(opened, filters, count_mode)
    return result


def _partner_counts(opened: List[_Index], filters: Dict[str, Any], count_mode: str) -> List[Dict[str, Any]]:
    """The other arm's RNA of the rows matching ``filters`` (with ``gene``),
    with their record and support totals merged by name across indexes."""
    totals: Dict[str, List[int]] = {}
    for index in opened:
        where = _filter_sql(index, filters)
        g = index.gene(str(filters["gene"]))
        if where is None or g is None:
            continue
        clause, params = where
        for other, records, support in index.con.execute(
                "SELECT CASE WHEN g1 = ? THEN g2 ELSE g1 END, count(*), sum(%s) FROM hybrids%s GROUP BY 1"
                % (index.support_sql, clause), [g] + params):
            entry = totals.setdefault(index.gene_names[other], [0, 0])
            entry[0] += records
            entry[1] += int(support or 0)
    rank = 0 if count_mode == "records" else 1
    rows = sorted(totals.items(), key=lambda item: (-item[1][rank], item[0]))
    return [{"name": name, "records": records, "support": support} for name, (records, support) in rows]


# --------------------------------------------------------------------------
# viewpoint and region (aggregated over the rectangles, so a sample of
# millions of hybrids answers in well under a second)


MAX_PROFILE_BINS = 30_000
OVERLAP_RULES = ("any", "contained")


def _anchor_parts(opened: List[_Index], gene: str, partner: Optional[str], types: Optional[Sequence[str]],
                  homodimer: Optional[str] = None, *, distinct: bool = False):
    """Rectangles of every pair with ``gene`` on either arm (``partner`` on the other).

    Yields ``(rects, on1, on2, name1, name2)``: ``on1`` when arm 1 is the
    anchor (``gene``), ``on2`` when arm 2 is; ``name1``/``name2`` are the
    pair's gene names.  An intramolecular pair has both arms on the anchor.
    ``homodimer`` ``"exclude"`` adds the homodimer-proxy hybrids with
    negative weights, so it suits callers that only add the rectangles up.
    """
    if homodimer is not None and homodimer not in HOMODIMER_SUBSETS:
        raise ValueError("homodimer must be 'only' or 'exclude'")
    for index in opened:
        anchor = index.gene(gene)
        if anchor is None:
            continue
        other = index.gene(partner) if partner else None
        if partner and other is None:
            continue
        for (g1, g2) in sorted(index.spans):
            on1 = g1 == anchor and (other is None or g2 == other)
            on2 = g2 == anchor and (other is None or g1 == other)
            if not (on1 or on2):
                continue
            rects = _load_rects(index, g1, g2)
            if rects is None or not len(rects["s1"]):
                continue
            found = [rects]
            if distinct and homodimer and g1 == g2:
                # Region ranks distinct interactions. Filter before grouping:
                # the same coordinates and type can have different scores.
                predicate = HOMODIMER if homodimer == "only" else "NOT (%s)" % HOMODIMER
                rows = index.con.execute(
                    "SELECT s1,e1,s2,e2,type,count(*),sum(reads),sum(%s) FROM hybrids "
                    "WHERE g1=? AND g2=? AND %s GROUP BY s1,e1,s2,e2,type"
                    % (index.support_sql, predicate), (g1, g2)).fetchall()
                keys = ("s1", "e1", "s2", "e2", "type", "count", "reads", "support")
                found = [dict(zip(keys, np.asarray(rows, dtype=np.int64).T))] if rows else []
            elif homodimer == "only":
                found = [_homodimer_rects(index, g1, 1)] if g1 == g2 else []
            elif homodimer == "exclude" and g1 == g2:
                found.append(_homodimer_rects(index, g1, -1))
            for rects in found:
                mask = _type_mask(index, rects, types)
                if mask is not None:
                    rects = {key: value[mask] for key, value in rects.items()}
                if len(rects["s1"]):
                    yield rects, on1, on2, index.gene_names[g1], index.gene_names[g2]


def _anchor_range(opened: List[_Index], gene: str, lengths: Dict[str, int]) -> Tuple[Optional[int], Optional[int], Optional[int]]:
    """``(observed min, observed max, length)`` of ``gene`` over the indexes."""
    lows, highs = [], []
    for index in opened:
        extent = index.extents().get(gene)
        if extent is not None:
            lows.append(extent[0])
            highs.append(extent[1])
    observed_max = max(highs) if highs else None
    return (min(lows) if lows else None), observed_max, lengths.get(gene, observed_max)


def _check_range_limit(gene: str, start: Optional[int], end: Optional[int],
                       reference_length: Optional[int], observed_end: Optional[int]) -> None:
    """A mapped reference caps typed ranges, but never excludes observed arms."""
    if reference_length is not None and reference_length > 0:
        limit = max(reference_length, observed_end or 0)
        if max(start or 0, end or 0) > limit:
            raise ValueError("coordinates for %s must not exceed its last position (%d)" % (gene, limit))


def _span(value: Any, name: str) -> Optional[int]:
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, (int, float)) or value != int(value):
        raise ValueError("%s must be an integer" % name)
    if value < 1:
        raise ValueError("%s must be at least 1" % name)
    return int(value)


def _overlaps(start: np.ndarray, end: np.ndarray, lo: int, hi: int, rule: str) -> np.ndarray:
    if rule == "contained":
        return (start >= lo) & (end <= hi)
    return (start <= hi) & (end >= lo)


class _ProfileBins:
    """Accumulate inclusive, clipped intervals without allocating per nucleotide."""

    def __init__(self, lo: int, hi: int, bin_size: int):
        span = hi - lo + 1
        self.width = max(bin_size, -(-span // MAX_PROFILE_BINS))
        count = -(-span // self.width)
        self.starts = lo + np.arange(count, dtype=np.int64) * self.width
        self.ends = np.minimum(self.starts + self.width - 1, hi)
        self.edges = np.zeros(count, dtype=np.float64)
        self.diff = np.zeros(count, dtype=np.float64)

    def add(self, left: np.ndarray, right: np.ndarray, weight: np.ndarray) -> None:
        first = (left - self.starts[0]) // self.width
        last = (right - self.starts[0]) // self.width
        np.add.at(self.edges, first, weight * (np.minimum(right, self.ends[first]) - left + 1))
        crosses = first != last
        if crosses.any():
            end = last[crosses]
            w = weight[crosses]
            np.add.at(self.edges, end, w * (right[crosses] - self.starts[end] + 1))
            # Every bin strictly between the boundaries has full coverage.
            np.add.at(self.diff, first[crosses] + 1, w)
            np.subtract.at(self.diff, end, w)

    def means(self) -> np.ndarray:
        sizes = self.ends - self.starts + 1
        return (np.cumsum(self.diff) * sizes + self.edges) / sizes


def _add_partner(partners: Dict[str, List[int]], name: str, rects: Dict[str, np.ndarray], mask: np.ndarray) -> None:
    entry = partners.setdefault(name, [0, 0, 0])
    for slot, column in enumerate(("count", "support", "reads")):
        entry[slot] += int(rects[column][mask].astype(np.int64).sum())


def _partner_rows(partners: Dict[str, List[int]]) -> List[Dict[str, Any]]:
    """By cluster support, then name, as the web Region Explorer orders its partners."""
    rows = [{"name": name, "records": int(v[0]), "support": int(v[1]), "reads": int(v[2])}
            for name, v in partners.items() if v[0]]
    return sorted(rows, key=lambda row: (-row["support"],) + _name_key(row["name"]))


def viewpoint(indexes: Sequence[PathLike], gene: str, start: Optional[int] = None, end: Optional[int] = None, *,
              partner: Optional[str] = None, types: Optional[Sequence[str]] = None, measure: str = "records",
              bin_size: int = 1, lengths: Optional[Dict[str, int]] = None, homodimer: Optional[str] = None,
              full_reference: bool = False) -> Dict[str, Any]:
    """Interaction coverage along ``gene`` (the viewpoint) and its partners.

    Every arm on ``gene`` (both arms of an intramolecular hybrid) adds its
    weight (1 per record, its cluster support or its reads, by ``measure``) to each
    nucleotide it covers inside ``[start, end]`` (inclusive; default: the
    observed start to the observed end, as the web's Viewpoint).
    A positive mapped reference length caps the range at the larger of
    that length and the unfiltered observed end; without it there is no cap.
    ``full_reference`` is the web's "Full mapped reference": 1 to the
    reference length in ``lengths`` (``start``/``end`` are ignored; nothing
    when the length is unknown).  ``bin_size`` > 1 reports the
    mean per nucleotide of each bin, as the web Viewpoint does; the bin grows
    so there are at most 30,000 bins (``adjusted``).

    Returns ``{gene, partner, start, end, length, measure, requested_bin_size,
    bin_size, adjusted, records, reads, arms, max, bins: {start: [], end: [],
    value: []}, partners: [{name, records, support, reads}]}``; ``records``/
    ``support``/``reads`` count the hybrids with an arm in the range, ``arms``
    the arms (records).  ``homodimer`` ``"only"``/``"exclude"`` keeps or drops
    the homodimer-proxy hybrids, as the web's Viewpoint.
    """
    _check_measure(measure)
    if isinstance(bin_size, bool) or not isinstance(bin_size, int) or not 1 <= bin_size <= 100_000:
        raise ValueError("bin_size must be an integer between 1 and 100000")
    lengths = _check_lengths(lengths)
    opened = _indexes(indexes)
    low, observed_max, length = _anchor_range(opened, gene, lengths)
    if full_reference:
        lo, hi = 1, lengths.get(gene)
    else:
        lo = _span(start, "start")
        hi = _span(end, "end")
        lo = lo if lo is not None else (low if low is not None else 1)
        hi = hi if hi is not None else observed_max
        _check_range_limit(gene, lo, hi, lengths.get(gene), observed_max)
    if hi is not None and lo > hi:
        raise ValueError("start must not exceed end")
    out = {"gene": gene, "partner": partner, "length": length, "measure": measure, "requested_bin_size": bin_size,
           "bin_size": bin_size, "adjusted": False, "records": 0, "support": 0, "reads": 0, "arms": 0, "max": 0.0,
           "start": lo, "end": hi, "bins": {"start": [], "end": [], "value": []}, "partners": []}
    if hi is None:
        return out
    profile = _ProfileBins(lo, hi, bin_size)
    partners: Dict[str, List[int]] = {}
    records = support = reads = arms = 0
    for rects, on1, on2, name1, name2 in _anchor_parts(opened, gene, partner, types, homodimer):
        count = rects["count"].astype(np.int64)
        weight = rects[MEASURES[measure]].astype(np.float64)
        matched = {}
        for arm, on in (("1", on1), ("2", on2)):
            if not on:
                continue
            s = rects["s" + arm].astype(np.int64)
            e = rects["e" + arm].astype(np.int64)
            keep = (s <= hi) & (e >= lo)
            matched[arm] = keep
            if not keep.any():
                continue
            profile.add(np.maximum(s[keep], lo), np.minimum(e[keep], hi), weight[keep])
            arms += int(count[keep].sum())
        none = np.zeros(len(count), dtype=bool)
        first, second = matched.get("1", none), matched.get("2", none)
        hit = first | second
        records += int(count[hit].sum())
        support += int(rects["support"][hit].astype(np.int64).sum())
        reads += int(rects["reads"][hit].astype(np.int64).sum())
        # partner: arm 2's gene where arm 1 is the anchor in range, else arm 1's
        for name, mask in ((name2, first), (name1, second & ~first)):
            if mask.any():
                _add_partner(partners, name, rects, mask)
    starts, ends, width = profile.starts, profile.ends, profile.width
    values = profile.means()
    out.update({"bin_size": width, "adjusted": width != bin_size, "records": records, "support": support, "reads": reads,
                "arms": arms,
                "max": float(values.max()) if len(values) else 0.0,
                "bins": {"start": starts.tolist(), "end": ends.tolist(), "value": values.tolist()},
                "partners": _partner_rows(partners)})
    return out


def _top(reads: np.ndarray, count: np.ndarray, s1: np.ndarray, rows: np.ndarray, k: int) -> np.ndarray:
    """Up to ``k`` of ``rows`` by reads, then records, then position (the
    rectangles are stored sorted by arm 1 start, so by row number)."""
    if len(rows) > k:
        values = reads[rows]
        cut = np.partition(values, len(values) - k)[len(values) - k]
        above, tied = rows[values > cut], rows[values == cut]
        need = k - len(above)
        if len(tied) > need:
            counts = count[tied]
            cut = np.partition(counts, len(counts) - need)[len(counts) - need]
            more = tied[counts > cut]
            tied = np.concatenate([more, tied[counts == cut][:need - len(more)]])
        rows = np.concatenate([above, tied])
    return rows[np.lexsort((rows, -count[rows], -reads[rows]))]


def _lookup(part: Dict[str, Any], key: tuple) -> Tuple[int, int]:
    """(records, reads) of one distinct interaction in a part (0, 0 when absent)."""
    s1 = part["s1"]
    lo, hi = np.searchsorted(s1, key[0], "left"), np.searchsorted(s1, key[0], "right")
    if lo == hi:
        return 0, 0
    window = slice(lo, hi)
    match = (part["e1"][window] == key[1]) & (part["s2"][window] == key[2]) & (part["e2"][window] == key[3]) \
        & (part["types"][part["type"][window]] == key[4]) & part["hit"][window]
    return int(part["count"][window][match].sum()), int(part["reads"][window][match].sum())


def region(indexes: Sequence[PathLike], gene: str, start: int, end: int, *, partner: Optional[str] = None,
           partner_start: Optional[int] = None, partner_end: Optional[int] = None, overlap: str = "any",
           types: Optional[Sequence[str]] = None, limit: int = 100, measure: str = "support",
           lengths: Optional[Dict[str, int]] = None, orientation: str = "both",
           homodimer: Optional[str] = None) -> Dict[str, Any]:
    """Hybrids with an arm on ``gene:[start, end]`` (and the other arm on
    ``partner``, inside ``[partner_start, partner_end]`` when given), as the
    web Region Explorer: either arm order matches by default. ``oriented``
    requires arm 1 on the anchor, as for an unmirrored contact map cell.
    ``homodimer`` keeps (``only``) or drops (``exclude``) the map's proxy.

    ``overlap``: ``any`` (the arm overlaps the range) or ``contained``.
    ``lengths`` supplies mapped reference bounds, as for ``viewpoint``.
    Returns ``{gene, start, end, partner, partner_start, partner_end, overlap,
    measure, records, support, reads, distinct, partners: [{name, records,
    support, reads}], profile: {bin_size, adjusted, start: [], end: [],
    value: []}, rows: [...], rows_exact}``.  The profile adds each matching
    hybrid's weight (``measure``; the web's is cluster support) to every bin
    of ``[start, end]`` its anchor arm covers.  ``rows`` are the
    ``limit`` strongest distinct interactions (same genes, coordinates and
    type, summed over the indexes): ``{gene1, start1, end1, gene2, start2,
    end2, type, records, reads}`` by reads, then records, then arm 1 start.
    Over several indexes they come from each index's strongest candidates;
    ``rows_exact`` is false in the rare case that bound cannot prove the
    order, and ``distinct`` (the number of distinct interactions) is only
    given for one index.
    """
    if orientation not in ("both", "oriented"):
        raise ValueError("orientation must be 'both' or 'oriented'")
    lo, hi = _span(start, "start"), _span(end, "end")
    if lo is None or hi is None:
        raise ValueError("start and end are required")
    if lo > hi:
        raise ValueError("start must not exceed end")
    plo, phi = _span(partner_start, "partner_start"), _span(partner_end, "partner_end")
    if (plo is None) != (phi is None):
        raise ValueError("partner_start and partner_end go together")
    if plo is not None and not partner:
        raise ValueError("a partner range needs a partner gene")
    if plo is not None and plo > phi:
        raise ValueError("partner_start must not exceed partner_end")
    if overlap not in OVERLAP_RULES:
        raise ValueError("overlap must be 'any' or 'contained'")
    _check_measure(measure)
    if isinstance(limit, bool) or not isinstance(limit, int) or not 0 <= limit <= MAX_LIMIT:
        raise ValueError("limit must be an integer between 0 and %d" % MAX_LIMIT)
    lengths = _check_lengths(lengths)
    opened = _indexes(indexes)
    for name, lower, upper in ((gene, lo, hi), (partner, plo, phi)):
        if lower is not None and lengths.get(name, 0) > 0:
            _, observed_end, _ = _anchor_range(opened, name, lengths)
            _check_range_limit(name, lower, upper, lengths[name], observed_end)
    span = hi - lo + 1
    requested = 50 if span > 1000 else 25 if span > 500 else 10
    width = max(requested, -(-span // MAX_PROFILE_BINS))
    nbins = -(-span // width)
    marks: List[np.ndarray] = []  # first bins (+weight) and bins after the last (-weight)
    marked: List[np.ndarray] = []
    partners: Dict[str, List[int]] = {}
    records = support = reads = 0
    per_index: List[List[Dict[str, Any]]] = []
    for index in opened:
        parts = []
        type_names = np.asarray([index.type_names.get(t, "") for t in range(max(index.type_names, default=0) + 1)], dtype=object)
        for rects, on1, on2, name1, name2 in _anchor_parts([index], gene, partner, types, homodimer, distinct=True):
            if orientation == "oriented":
                if not on1:
                    continue
                on2 = False
            s1 = rects["s1"].astype(np.int64)
            if len(s1) > 1 and not bool(np.all(s1[1:] >= s1[:-1])):  # indexes store them sorted; _lookup needs it
                order = np.argsort(s1, kind="stable")
                rects = {key: value[order] for key, value in rects.items()}
                s1 = s1[order]
            count = rects["count"].astype(np.int64)
            weight = rects["reads"].astype(np.int64)
            profile_weight = rects[MEASURES[measure]].astype(np.float64)
            e1 = rects["e1"].astype(np.int64)
            s2, e2 = rects["s2"].astype(np.int64), rects["e2"].astype(np.int64)
            none = np.zeros(len(s1), dtype=bool)
            forward = _overlaps(s1, e1, lo, hi, overlap) if on1 else none
            reverse = _overlaps(s2, e2, lo, hi, overlap) if on2 else none
            if plo is not None:
                forward = forward & _overlaps(s2, e2, plo, phi, overlap)
                reverse = reverse & _overlaps(s1, e1, plo, phi, overlap)
            hit = forward | reverse
            if not hit.any():
                continue
            records += int(count[hit].sum())
            support += int(rects["support"][hit].astype(np.int64).sum())
            reads += int(weight[hit].sum())
            for name, mask in ((name2, forward), (name1, reverse & ~forward)):
                if mask.any():
                    _add_partner(partners, name, rects, mask)
            # profile: every anchor arm of a matching hybrid, clipped to the range
            for anchored, s, e in ((on1, s1, e1), (on2, s2, e2)):
                if not anchored:
                    continue
                keep = hit & (s <= hi) & (e >= lo)
                if keep.any():
                    first = (np.maximum(s[keep], lo) - lo) // width
                    last = (np.minimum(e[keep], hi) - lo) // width
                    w = profile_weight[keep]
                    marks += [first, last + 1]
                    marked += [w, -w]
            parts.append({"name1": name1, "name2": name2, "s1": s1, "e1": e1, "s2": s2, "e2": e2,
                          "type": rects["type"].astype(np.int64), "types": type_names, "count": count, "reads": weight,
                          "hit": hit, "rows": np.flatnonzero(hit)})
        per_index.append(parts)

    def key_of(part: Dict[str, Any], i: int) -> tuple:
        return (int(part["s1"][i]), int(part["e1"][i]), int(part["s2"][i]), int(part["e2"][i]),
                part["types"][part["type"][i]], part["name1"], part["name2"])

    rows: List[Dict[str, Any]] = []
    exact = True
    distinct = sum(len(part["rows"]) for part in per_index[0]) if len(opened) == 1 and per_index else None
    if limit:
        k = limit if len(opened) == 1 else max(4 * limit, 200)
        candidates: Dict[tuple, List[int]] = {}
        bound = 0
        for parts in per_index:
            ranks: List[Tuple[int, int, int, int, int]] = []
            for number, part in enumerate(parts):
                rows_ = _top(part["reads"], part["count"], part["s1"], part["rows"], k)
                ranks.extend(zip((-part["reads"][rows_]).tolist(), (-part["count"][rows_]).tolist(),
                                 part["s1"][rows_].tolist(), [number] * len(rows_), rows_.tolist()))
            ranks.sort()
            if len(ranks) > k:
                # the full key only breaks ties at the cut, so build it for those alone
                cut = ranks[k - 1][:3]
                ranks = [rank for rank in ranks if rank[:3] <= cut]
            best = sorted((rank[0], rank[1], rank[2], key_of(parts[rank[3]], rank[4])) for rank in ranks)[:k]
            if len(best) == k:
                bound += -best[-1][0]
            for item in best:
                candidates.setdefault(item[3], [0, 0])
        by_pair: Dict[Tuple[str, str], List[Dict[str, Any]]] = {}
        for parts in per_index:
            for part in parts:
                by_pair.setdefault((part["name1"], part["name2"]), []).append(part)
        for item_key, total in candidates.items():
            for part in by_pair.get((item_key[5], item_key[6]), ()):
                got = _lookup(part, item_key)
                total[0] += got[0]
                total[1] += got[1]
        ranked = sorted(candidates.items(), key=lambda kv: (-kv[1][1], -kv[1][0], kv[0][0], kv[0]))[:limit]
        if len(opened) > 1 and len(ranked) == limit and ranked[-1][1][1] < bound:
            exact = False
        for item_key, (n, r) in ranked:
            rows.append({"gene1": item_key[5], "start1": item_key[0], "end1": item_key[1], "gene2": item_key[6],
                         "start2": item_key[2], "end2": item_key[3], "type": item_key[4] or None, "records": n, "reads": r})
    starts = lo + np.arange(nbins, dtype=np.int64) * width
    diff = (np.bincount(np.concatenate(marks), weights=np.concatenate(marked), minlength=nbins + 1) if marks
            else np.zeros(nbins + 1, dtype=np.float64))
    return {"gene": gene, "start": lo, "end": hi, "partner": partner, "partner_start": plo, "partner_end": phi,
            "overlap": overlap, "measure": measure, "records": records, "support": support, "reads": reads,
            "distinct": distinct,
            "partners": _partner_rows(partners),
            "profile": {"bin_size": width, "adjusted": width != requested, "start": starts.tolist(),
                        "end": np.minimum(starts + width - 1, hi).tolist(),
                        "value": np.rint(np.cumsum(diff[:nbins])).astype(np.int64).tolist()},
            "rows": rows, "rows_exact": exact}
