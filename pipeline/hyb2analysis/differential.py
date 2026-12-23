"""Port of ``bin/hyb2_compare`` (statistics and interaction split, no plots).

``hyb2_compare -i table -o OUT -m MIN -r RANGE`` turns each sample's
contact.txt (10-nt cells, see :mod:`coverage`) into one count table keyed by
``x_y``, runs ``DESeq_run.R`` (rows with ``rowSums > MIN``,
condition_one vs condition_two, ``alpha=0.01``), keeps ``padj < 0.05`` and
then ``DESeq_interaction_split_select.py`` merges significant cells into
interactions: walking the cells by increasing padj, a cell is kept unless it
lies within ``RANGE`` nt (in both x and y) of a cell already kept with the
same direction.

Differences from the legacy script, all intentional:

- statistics come from :mod:`deseq` (numpy port of DESeq2 1.46; padj rank
  correlation with R is 1.0 on the ZIKV comparisons);
- the legacy split prepends a dummy cell (0, 0) to both lists, which hides
  real interactions within RANGE of the origin; it is not reproduced;
- cells are compared as integers, and ties in padj keep table order;
- the CLI and desktop pass target-RNA library sizes (:func:`rna_library_sizes`)
  instead of letting DESeq2 estimate median-of-ratios size factors, which
  remain the fallback when an input is contact-only.

Outputs (``compare`` writes them into one directory)::

    results.tsv        all tested cells, by padj (NA last): x y <counts...>
                       baseMean log2FoldChange lfcSE stat pvalue padj
    significant.tsv    the padj < cutoff rows of results.tsv
    interactions.tsv   merged interactions: direction x y log2FoldChange padj
                       baseMean (direction "up" = higher in condition one)
    summary.json       counts, size factors, dispersion trend, timings
"""
from __future__ import annotations

import json
import math
import os
import tempfile
import time
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple, Union

import numpy as np

from . import deseq, hybfile
from .coverage import BIN_SIZE

PathLike = Union[str, "os.PathLike[str]"]
Progress = Optional[Callable[[str, str], None]]

DEFAULTS = {"min_count": 2, "range": 100, "alpha": 0.01, "padj_cutoff": 0.05}
_SHIFT = np.int64(1) << np.int64(32)


def rna_library_sizes(hybs: Sequence[Optional[PathLike]], genes: Sequence[Optional[str]],
                      progress: Progress = None) -> Tuple[Optional[List[int]], str]:
    """``(sizes, normalization)``: each sample's valid HYB records with either
    arm on its target RNA ("hyb-target-rna"), one per record, not per read
    count or covered cell.  A sample without a HYB (contact-only) leaves the
    whole test to median-of-ratios: ``(None, "median-of-ratios")``."""
    if any(hyb is None for hyb in hybs):
        return None, "median-of-ratios"
    sizes = []
    for hyb, gene in zip(hybs, genes):
        if progress:
            progress("normalization", f"target-RNA library size of {Path(hyb).name} ({gene})")
        target = gene.encode("utf-8")
        size = sum(1 for record in hybfile.records(Path(hyb), {}) if target in (record.gene1, record.gene2))
        if not size:
            raise ValueError(f"{hyb} has no records on {gene}, so its target-RNA library size is zero; "
                             "leave it out of the test or choose another RNA")
        sizes.append(size)
    return sizes, "hyb-target-rna"


def read_contact(path: PathLike, *, for_compare: bool = False) -> Tuple[np.ndarray, np.ndarray]:
    """Return packed ``x << 32 | y`` keys and counts, one pair per data line.

    Only compare requires record counts on the fixed coverage grid. Legacy
    maps have no metadata, so check the coordinates even without a declaration.
    """
    keys, counts = [], []
    header_allowed = True
    with open(path, encoding="utf-8-sig", errors="surrogateescape") as handle:
        for number, line in enumerate(handle, 1):
            line = line.strip()
            if not line:
                continue
            if line.startswith("#"):
                if for_compare:
                    fields = line[1:].split()
                    if fields[:1] == ["hyb2-contact"] and sorted(fields[1:]) != [f"bin_size={BIN_SIZE}", "measure=records"]:
                        raise ValueError(f"{path}:{number}: compare requires bin_size={BIN_SIZE} measure=records; got {line}")
                continue
            fields = line.split()
            if header_allowed and fields == ["x", "y", "count"]:
                header_allowed = False
                continue
            header_allowed = False
            if len(fields) != 3 or not line.isascii() or not all(field.isdigit() for field in fields):
                raise ValueError(f"{path}:{number}: expected x, y, count as three non-negative integers")
            x, y, count = map(int, fields)
            # The high half of the packed int64 key must not wrap its sign.
            if max(x, y) >= 2 ** 31:
                raise ValueError(f"{path}:{number}: cell coordinates out of range")
            if count >= 2 ** 63:
                raise ValueError(f"{path}:{number}: count out of range")
            if for_compare and (x % BIN_SIZE or y % BIN_SIZE):
                raise ValueError(f"{path}:{number}: compare requires a {BIN_SIZE}-nt grid; got ({x}, {y})")
            keys.append((x << 32) | y)
            counts.append(count)
    return np.asarray(keys, dtype=np.int64), np.asarray(counts, dtype=np.int64)


def accumulate_counts(target: np.ndarray, rows: np.ndarray, counts: np.ndarray) -> None:
    """Sum non-negative counts into a fresh column without int64 wraparound."""
    if not len(counts) or int(counts.max()) * len(counts) < 2**63:
        np.add.at(target, rows, counts)
        return
    # Only exceptionally large weights need exact, per-cell checks.
    for row, count in zip(rows, counts):
        total = int(target[row]) + int(count)
        if total >= 2**63:
            raise ValueError("contact count exceeds the signed 64-bit range")
        target[row] = total


def count_table(contacts: Sequence[PathLike], *, for_compare: bool = False) -> Tuple[np.ndarray, np.ndarray]:
    """``(keys, counts[cells, samples])`` over the union of cells (missing = 0)."""
    parts = [read_contact(path, for_compare=for_compare) for path in contacts]
    keys = np.unique(np.concatenate([part[0] for part in parts])) if parts else np.zeros(0, dtype=np.int64)
    table = np.zeros((len(keys), len(parts)), dtype=np.int64)
    for column, (part_keys, part_counts) in enumerate(parts):
        index = np.searchsorted(keys, part_keys)
        accumulate_counts(table[:, column], index, part_counts)
    if for_compare and table.size and int(table.max()) * len(parts) >= 2**63:
        if any(sum(map(int, row)) >= 2**63 for row in table):
            raise ValueError("contact count across samples exceeds the signed 64-bit range")
    return keys, table


def split_interactions(x: np.ndarray, y: np.ndarray, lfc: np.ndarray, padj: np.ndarray, radius: int) -> List[int]:
    """Indices of the cells kept by the greedy interaction split, by padj.

    Cells are visited by increasing padj; one is kept unless an already kept
    cell of the same direction lies within ``radius`` in both x and y.
    """
    order = np.argsort(padj, kind="stable")
    kept: List[int] = []
    width = radius + 1  # kept cells bucketed on this grid: only 3 x 3 buckets to search
    for direction in (1, -1):
        grid: Dict[Tuple[int, int], List[Tuple[int, int]]] = {}
        for index in order:
            if np.sign(lfc[index]) != direction:
                continue
            xi, yi = int(x[index]), int(y[index])
            bx, by = xi // width, yi // width
            if any(abs(cx - xi) <= radius and abs(cy - yi) <= radius
                   for gx in (bx - 1, bx, bx + 1) for gy in (by - 1, by, by + 1)
                   for cx, cy in grid.get((gx, gy), ())):
                continue
            grid.setdefault((bx, by), []).append((xi, yi))
            kept.append(int(index))
    return kept


def _fmt(value: float) -> str:
    """A number as the web writes it: JavaScript's String(number), "NA" for none."""
    if value is None or math.isnan(float(value)):
        return "NA"
    return js_number(float(value))


def js_number(value: float) -> str:
    """JavaScript's Number.prototype.toString: the shortest round-trip digits,
    plain notation for 1e-6 <= |value| < 1e21 and exponent form (``1e-7``,
    ``1.5e+21``) outside it."""
    if math.isnan(value):
        return "NaN"
    if math.isinf(value):
        return "Infinity" if value > 0 else "-Infinity"
    if value == 0:
        return "0"
    sign = "-" if value < 0 else ""
    mantissa, _, exponent = ("%r" % abs(value)).partition("e")
    whole, _, fraction = mantissa.partition(".")
    body = whole + fraction
    digits = body.lstrip("0")
    # n: the decimal point sits n digits after the first significant digit
    n = len(whole) + int(exponent or 0) - (len(body) - len(digits))
    digits = digits.rstrip("0")
    k = len(digits)
    if k <= n <= 21:
        text = digits + "0" * (n - k)
    elif 0 < n <= 21:
        text = digits[:n] + "." + digits[n:]
    elif -6 < n <= 0:
        text = "0." + "0" * -n + digits
    else:
        e = n - 1
        text = digits[0] + ("." + digits[1:] if k > 1 else "") + "e" + ("+" if e >= 0 else "-") + str(abs(e))
    return sign + text


def _atomic_text(path: Path, write: Callable[[Any], None]) -> None:
    fd, tmp = tempfile.mkstemp(prefix="." + path.name + ".", suffix=".tmp", dir=str(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as handle:
            write(handle)
        os.replace(tmp, path)
    except BaseException:
        Path(tmp).unlink(missing_ok=True)
        raise


def compare(contacts: Sequence[PathLike], names: Sequence[str], condition_one: Sequence[bool], out_dir: PathLike,
            *, min_count: int = 2, radius: int = 100, alpha: float = 0.01, padj_cutoff: float = 0.05,
            similarity_min: int = 1, progress: Progress = None,
            library_sizes: Optional[Sequence[float]] = None, normalization: Optional[str] = None) -> Dict[str, Any]:
    """Run the comparison and write the five outputs into ``out_dir``.

    Optional ``library_sizes`` are each sample's target-RNA read count (or
    supplied focal-RNA coverage), in sample order. They set DESeq size factors
    relative to their geometric mean; raw integer counts stay unchanged.
    Without them DESeq estimates median-of-ratios size factors. summary.json
    records ``normalization`` (default "supplied-target-rna" with library
    sizes, else "median-of-ratios") and the library sizes.
    """
    started = time.monotonic()
    say = progress or (lambda stage, detail: None)
    if len(contacts) != len(names) or len(names) != len(condition_one):
        raise ValueError("contacts, names and condition_one must have the same length")
    one = np.asarray(condition_one, dtype=bool)
    if one.sum() < 1 or (~one).sum() < 1 or len(one) < 3:
        raise ValueError("a comparison needs both conditions and at least three samples")
    if isinstance(min_count, bool) or not isinstance(min_count, int) or min_count < 0:
        raise ValueError("min_count must be a non-negative integer")
    if isinstance(radius, bool) or not isinstance(radius, int) or radius < 0:
        raise ValueError("range must be a non-negative integer")
    if isinstance(similarity_min, bool) or not isinstance(similarity_min, int) or similarity_min < 1:
        raise ValueError("similarity_min must be a positive integer")
    size_factors = None
    if library_sizes is not None:
        library_sizes = np.asarray(library_sizes, dtype=float)
        if (library_sizes.shape != (len(names),) or not np.isfinite(library_sizes).all()
                or (library_sizes <= 0).any()):
            raise ValueError("library_sizes must supply finite positive read coverage for every sample")
        size_factors = library_sizes / np.exp(np.log(library_sizes).mean())
    out = Path(out_dir)
    out.mkdir(parents=True, exist_ok=True)

    say("table", "reading %d contact maps" % len(contacts))
    t0 = time.monotonic()
    keys, table = count_table(contacts, for_compare=True)
    total_cells = len(keys)
    sim = similarity(keys, table, one, similarity_min)
    keep = table.sum(axis=1) > min_count
    keys, table = keys[keep], table[keep]
    if len(keys) < 2:
        raise ValueError("fewer than two cells pass the minimum count; nothing to test")
    table_seconds = time.monotonic() - t0

    say("deseq", "DESeq2 Wald test on %d cells" % len(keys))
    t0 = time.monotonic()
    res = deseq.deseq_two_conditions(table, one, alpha=alpha, size_factors=size_factors)
    test_seconds = time.monotonic() - t0

    say("write", "writing results")
    x = (keys // _SHIFT).astype(np.int64)
    y = (keys % _SHIFT).astype(np.int64)
    padj = res["padj"]
    sort_key = np.where(np.isnan(padj), np.inf, padj)
    order = np.argsort(sort_key, kind="stable")
    columns = ["baseMean", "log2FoldChange", "lfcSE", "stat", "pvalue", "padj"]
    header = "\t".join(["x", "y"] + list(names) + columns) + "\n"
    significant = order[sort_key[order] < padj_cutoff]

    def rows(indices):
        for i in indices:
            yield "\t".join([str(int(x[i])), str(int(y[i]))] + [str(int(v)) for v in table[i]]
                            + [_fmt(res[c][i]) for c in columns]) + "\n"

    def write_all(handle):
        handle.write(header)
        handle.writelines(rows(order))

    def write_significant(handle):
        handle.write(header)
        handle.writelines(rows(significant))

    _atomic_text(out / "results.tsv", write_all)
    _atomic_text(out / "significant.tsv", write_significant)

    kept = split_interactions(x[significant], y[significant], res["log2FoldChange"][significant],
                              padj[significant], radius)
    interactions = [int(significant[k]) for k in kept]

    def write_interactions(handle):
        handle.write("direction\tx\ty\tlog2FoldChange\tpadj\tbaseMean\n")
        for i in interactions:
            direction = "up" if res["log2FoldChange"][i] > 0 else "down"
            handle.write("\t".join([direction, str(int(x[i])), str(int(y[i])), _fmt(res["log2FoldChange"][i]),
                                    _fmt(padj[i]), _fmt(res["baseMean"][i])]) + "\n")

    _atomic_text(out / "interactions.tsv", write_interactions)

    def write_similarity(handle):
        handle.write("x\ty\tcount\tcount_one\tcount_two\n")
        for row in zip(sim["x"], sim["y"], sim["count"], sim["count_one"], sim["count_two"]):
            handle.write("\t".join(str(int(v)) for v in row) + "\n")

    _atomic_text(out / "similarity.tsv", write_similarity)
    lfc_sig = res["log2FoldChange"][significant]
    up = sum(1 for i in interactions if res["log2FoldChange"][i] > 0)
    summary = {
        "version": 1,
        "samples": [{"name": name, "condition": "one" if flag else "two"} for name, flag in zip(names, one)],
        "parameters": {"min_count": min_count, "range": radius, "alpha": alpha, "padj_cutoff": padj_cutoff,
                       "similarity_min": similarity_min},
        "cells_total": int(total_cells),
        "cells_tested": int(len(keys)),
        "cells_with_padj": int(np.sum(~np.isnan(padj))),
        "significant": int(len(significant)),
        "significant_up": int(np.sum(lfc_sig > 0)),
        "significant_down": int(np.sum(lfc_sig < 0)),
        "interactions": len(interactions),
        "interactions_up": up,
        "interactions_down": len(interactions) - up,
        "similarity_cells": int(len(sim["x"])),
        "similarity_cap": sim["cap"],
        "similarity_floor": sim["floor"],
        "normalization": normalization or ("median-of-ratios" if library_sizes is None else "supplied-target-rna"),
        "library_sizes": None if library_sizes is None else library_sizes.tolist(),
        "size_factors": [float(v) for v in res["sizeFactors"]],
        "dispersion_trend": ({"type": "parametric", "asymptDisp": float(res["trend"][0]), "extraPois": float(res["trend"][1])}
                             if res["fitType"] == "parametric" else {"type": "local"}),
        "disp_prior_var": float(res["dispPriorVar"]),
        "filter_threshold": float(res["filterThreshold"]),
        "max_coordinate": int(max(x.max(), y.max())) if len(x) else 0,
        "engine": "hyb2analysis.deseq (numpy port of DESeq2 1.46 Wald test)",
        "timings": {"table_s": round(table_seconds, 2), "test_s": round(test_seconds, 2),
                    "total_s": round(time.monotonic() - started, 2)},
    }
    _atomic_text(out / "summary.json", lambda handle: json.dump(summary, handle, indent=2))
    return summary


def similarity(keys: np.ndarray, table: np.ndarray, condition_one: np.ndarray, minimum: int = 1) -> Dict[str, Any]:
    """HYB2's similarity heatmap (bin/plot_similarity_map + similarity_heatmap.R).

    The original runs on two contact maps; given one merged map per condition
    (the condition's .hyb files concatenated, i.e. its samples' counts summed)
    it keeps every cell present in both and reports the smaller count.  Cells
    below ``minimum`` are dropped from each map first (1 keeps all).  ``cap``
    is the 95% quantile of the counts (R's default quantile), the top of
    similarity_heatmap.R's colour scale.
    """
    one = np.asarray(condition_one, dtype=bool)
    count_one = table[:, one].sum(axis=1)
    count_two = table[:, ~one].sum(axis=1)
    keep = (count_one >= max(1, minimum)) & (count_two >= max(1, minimum))
    count = np.minimum(count_one, count_two)[keep]
    k = keys[keep]
    return {"x": (k // _SHIFT).astype(np.int64), "y": (k % _SHIFT).astype(np.int64), "count": count,
            "count_one": count_one[keep], "count_two": count_two[keep],
            "cap": float(np.quantile(count, 0.95)) if len(count) else 0.0,
            "floor": float(count.min()) if len(count) else 0.0}


def read_similarity(path: PathLike, *, limit: Optional[int] = None) -> Dict[str, List[int]]:
    """Columns x, y, count of similarity.tsv, strongest cells first when limited."""
    rows = []
    with open(path, "r", encoding="utf-8") as handle:
        handle.readline()
        for line in handle:
            parts = line.split("\t")
            rows.append((int(parts[0]), int(parts[1]), int(parts[2])))
    if limit is not None and len(rows) > limit:
        rows.sort(key=lambda row: -row[2])
        rows = rows[:limit]
    return {"x": [r[0] for r in rows], "y": [r[1] for r in rows], "count": [r[2] for r in rows]}


def read_significant(path: PathLike, *, limit: Optional[int] = None) -> Dict[str, List[Any]]:
    """Columns x, y, log2FoldChange, padj, baseMean of significant.tsv (padj order)."""
    out: Dict[str, List[Any]] = {"x": [], "y": [], "log2FoldChange": [], "padj": [], "baseMean": []}
    with open(path, "r", encoding="utf-8") as handle:
        header = handle.readline().rstrip("\n").split("\t")
        col = {name: index for index, name in enumerate(header)}
        for n, line in enumerate(handle):
            if limit is not None and n >= limit:
                break
            parts = line.rstrip("\n").split("\t")
            out["x"].append(int(parts[0]))
            out["y"].append(int(parts[1]))
            for name in ("log2FoldChange", "padj", "baseMean"):
                value = parts[col[name]]
                out[name].append(None if value == "NA" else float(value))
    return out


def read_interactions(path: PathLike) -> List[Dict[str, Any]]:
    rows = []
    with open(path, "r", encoding="utf-8") as handle:
        handle.readline()
        for line in handle:
            direction, x, y, lfc, padj, base = line.rstrip("\n").split("\t")
            rows.append({"direction": direction, "x": int(x), "y": int(y),
                         "log2FoldChange": None if lfc == "NA" else float(lfc),
                         "padj": None if padj == "NA" else float(padj),
                         "baseMean": None if base == "NA" else float(base)})
    return rows
