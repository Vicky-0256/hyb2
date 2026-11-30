"""COMRADES(ViennaRNA) of one region, or of two regions joined by the
100-nt spacer: the web's COMRADES (web/comrades-analysis.js and the
comrades-fold path of web/structure.worker.js), shared by the desktop's
structure task (desktop/runtime/structure.py) and ``bin/comrades``.

Each eligible chimera (both arms inside the region) is hybridised with
RNAduplex by default; explicit ``evidence_engine: "rnacofold"`` reproduces
the original COMRADES evidence model. Its pairs are counted as evidence (a pair
once, whichever arm was sequenced first), the strongest 1,001 are merged into
stems, weak pairs are trimmed from the stems' ends, the stems become hard-pair
constraints, and ViennaRNA MFE folds are fitted with the constraints added
one by one (in rank order, then in seeded random orders). The structure
whose pairs carry the most evidence wins.

``fold_program: "mfold"`` fits the constraints with mfold 3.6 instead of
ViennaRNA (COMRADES(mfold), mfold.py; at 37 °C, minimum loop 3). The evidence
engine is independent of this final structure-fitting program.
"""
from __future__ import annotations

import gzip
import math
import time
from pathlib import Path
from typing import Any, Callable, Dict, Iterable, List, Optional, Sequence, Tuple

from hyb2analysis.fold_text import checked_fold_text, unsupported_bases
from hyb2analysis.engine_parameters import engine_parameters
from . import mfold, vienna

_SETTINGS = engine_parameters("desktop")["comrades"]
ORIGINAL_EVIDENCE_LIMIT = 1001
# A stem loses the pairs at its ends that have less than this share of its
# best pair's observations (hyb2 gk-dev's bp2hyb trim_fraction; 0 keeps them).
STEM_TRIM_FRACTION = 0.05
SCORE_ENDPOINT_CAP = 1_000_000  # Lau bp_score.sh: make_VARNA_scores_2.sh -m
MAX_EVIDENCE_RECORDS = 50_000
# The web folds at most 3,000 nt; each accepted stem refolds the region.
MAX_COMRADES_NT = 3000
CANONICAL = vienna.CANONICAL
# the program the stem constraints are fitted with, and the engine name it gives
FOLD_PROGRAMS = {"viennarna": "COMRADES(ViennaRNA)", "mfold": "COMRADES(mfold)"}
EVIDENCE_ENGINES = {"rnaduplex": "RNAduplex", "rnacofold": "RNAcofold"}


def evidence_model(params: Dict[str, Any]) -> str:
    return EVIDENCE_ENGINES[params["evidence_engine"]]


def engine_name(params: Dict[str, Any]) -> str:
    return FOLD_PROGRAMS[params.get("fold_program", "viennarna")]


def fold_program_version(params: Dict[str, Any]) -> str:
    """The fitting program's version; either evidence engine is ViennaRNA's."""
    if params.get("fold_program") == "mfold":
        return "mfold " + (mfold.version() or "unknown") + "; " + evidence_model(params) + ": ViennaRNA " + vienna.version()
    return vienna.version()


def parameters(raw: Any) -> Dict[str, Any]:
    """The web's COMRADES(ViennaRNA) settings, checked as structure-controller.js."""
    raw = raw if isinstance(raw, dict) else {}
    known = {"temperature", "min_loop", "constraint_limit", "random_folds", "seed", "homodimer_only", "fold_program", "evidence_engine"}
    unknown = set(raw) - known
    if unknown:
        raise ValueError("unknown COMRADES parameter: " + ", ".join(sorted(unknown)))
    evidence_engine = raw.get("evidence_engine", "rnaduplex")
    if not isinstance(evidence_engine, str) or evidence_engine not in EVIDENCE_ENGINES:
        raise ValueError("evidence_engine must be rnaduplex or rnacofold")
    thermo = {k: raw[k] for k in ("temperature", "min_loop") if k in raw}
    if raw.get("fold_program") == "mfold":  # Fixed by its energy tables, not configurable ViennaRNA defaults.
        thermo.setdefault("temperature", mfold.TEMPERATURE)
        thermo.setdefault("min_loop", mfold.MIN_LOOP)
    base = vienna.parameters(thermo, settings=_SETTINGS)
    out = dict(temperature=base["temperature"], min_loop=base["min_loop"], seed="HYB2-Web",
               homodimer_only=False, fold_program="viennarna", evidence_engine=evidence_engine)
    for key, catalog_key, label in (("constraint_limit", "constraintLimit", "Evidence stem constraints"),
                                    ("random_folds", "randomFoldCount", "Randomised folds")):
        value = raw.get(key, _SETTINGS["defaults"][catalog_key])
        lo, hi = _SETTINGS["ranges"][catalog_key]
        if isinstance(value, bool) or not isinstance(value, int) or not lo <= value <= hi:
            raise ValueError(f"{label} must be a whole number from {lo} to {hi}.")
        out[key] = value
    if "seed" in raw:
        if not isinstance(raw["seed"], str) or not raw["seed"].strip(_JS_SPACE):
            raise ValueError("Enter a reproducibility seed for randomised constraint ordering.")
        out["seed"] = js_seed(raw["seed"])
    if "homodimer_only" in raw:
        if not isinstance(raw["homodimer_only"], bool):
            raise ValueError("homodimer_only must be a boolean")
        out["homodimer_only"] = raw["homodimer_only"]
    if "fold_program" in raw:
        if raw["fold_program"] not in FOLD_PROGRAMS:
            raise ValueError("fold_program must be viennarna or mfold")
        out["fold_program"] = raw["fold_program"]
    if out["fold_program"] == "mfold":
        if out["min_loop"] != mfold.MIN_LOOP:
            raise ValueError(f"mfold's minimum hairpin loop is fixed at {mfold.MIN_LOOP}; set Minimum hairpin loop to {mfold.MIN_LOOP}.")
        if out["temperature"] != mfold.TEMPERATURE:
            raise ValueError(f"mfold folds at {mfold.TEMPERATURE:g} °C only (its version 3.0 energies); "
                             f"set Temperature to {mfold.TEMPERATURE:g} or fold with ViennaRNA.")
    return out


# ---------------------------------------------------------------------------
# evidence arms (prepareReferenceAssembly for one region)
# ---------------------------------------------------------------------------

def _hybfile():
    from . import hybfile
    return hybfile


def _new_skipped() -> Dict[str, int]:
    return {"outsideSelectedRegions": 0, "homodimerFilter": 0, "invalidSequence": 0, "invalidRows": 0}


# progress is reported about every this many lines
_PROGRESS_LINES = 4096


def _records(hyb_paths: Sequence[Path], homodimer_only: bool, skipped: Sequence[Dict[str, int]],
             progress: Optional[Callable[[int], None]] = None) -> Iterable[Tuple[bytes, int, Any]]:
    """``(line, number, record)`` of every parsed row of the .hyb files, read
    once, that passes the homodimer filter; the invalid and filtered rows
    are counted in each of ``skipped``.  ``progress(bytes_done)`` is given
    the bytes read so far (compressed bytes for .gz, as the file sizes)."""
    hybfile = _hybfile()
    base = 0
    for path in hyb_paths:
        path = Path(path)
        with open(path, "rb") as raw:
            handle = gzip.GzipFile(fileobj=raw, mode="rb") if hybfile.is_gzip(path) else raw
            try:
                for number, line in enumerate(hybfile.lines(handle), 1):
                    if progress is not None and number % _PROGRESS_LINES == 0:
                        progress(base + raw.tell())
                    try:
                        record = hybfile.parse(line)
                    except ValueError:
                        for counts in skipped:
                            counts["invalidRows"] += 1
                        continue
                    if record is None:
                        continue
                    homodimer = record.gene1 == record.gene2 and record.overlap is not None and record.overlap >= 5
                    if homodimer_only and not homodimer:
                        for counts in skipped:
                            counts["homodimerFilter"] += 1
                        continue
                    yield line, number, record
            finally:
                if handle is not raw:
                    handle.close()
        base += path.stat().st_size
        if progress is not None:
            progress(base)


def _record_id(line: bytes, number: int) -> str:
    """The web's record id (parser.worker.js): column 1, else "line_<n>"."""
    first = line.split(b"\t", 1)[0].strip()
    return first.decode("utf-8", "replace") if first else f"line_{number}"


def window_arms(hyb_paths: Sequence[Path], gene: str, sequence: str, windows: Sequence[Tuple[int, int]],
                homodimer_only: bool = False, progress: Optional[Callable[[int], None]] = None
                ) -> List[Tuple[List[Dict[str, Any]], Dict[str, int]]]:
    """Per window ``(start, end)``: the arms of every record with both arms
    on ``gene`` inside it, in window positions (1 = ``start``), file order,
    and its skipped rows.  The .hyb files are read once for all windows;
    ``progress`` as :func:`_records`."""
    name = gene.encode()
    found: List[List[Dict[str, Any]]] = [[] for _ in windows]
    skipped = [_new_skipped() for _ in windows]
    regions = [sequence[start - 1:end] for start, end in windows]
    for line, number, record in _records(hyb_paths, homodimer_only, skipped, progress):
        on_gene = record.gene1 == name and record.gene2 == name
        for index, (start, end) in enumerate(windows):
            if not (on_gene and start <= record.start1 and record.end1 <= end
                    and start <= record.start2 and record.end2 <= end):
                skipped[index]["outsideSelectedRegions"] += 1
                continue
            region = regions[index]
            one = region[record.start1 - start:record.end1 - start + 1]
            two = region[record.start2 - start:record.end2 - start + 1]
            if unsupported_bases(one + two):
                skipped[index]["invalidSequence"] += 1
                continue
            arms = found[index]
            arms.append({"one": one, "two": two, "oneStart": record.start1 - start + 1,
                         "twoStart": record.start2 - start + 1, "recordId": _record_id(line, number)})
            if len(arms) > MAX_EVIDENCE_RECORDS:
                raise ValueError(f"This region contains more than {MAX_EVIDENCE_RECORDS} eligible HYB rows. "
                                 "Select a smaller region before running arm-pair evidence generation.")
    return list(zip(found, skipped))


def evidence_arms(hyb_paths: Sequence[Path], gene: str, sequence: str, start: int, end: int,
                  homodimer_only: bool = False) -> Tuple[List[Dict[str, Any]], Dict[str, int]]:
    """The arms of every record with both arms on ``gene`` inside
    ``start``-``end``, in region positions (1 = ``start``), file order."""
    return window_arms(hyb_paths, gene, sequence, [(start, end)], homodimer_only)[0]


# The web's spacer between two regions (comrades-analysis.js originalLinker):
# HYB2's original 50 A + 50 T, as RNA.
LINKER = "A" * 50 + "U" * 50


def paired_arms(hyb_paths: Sequence[Path], regions: Sequence[Dict[str, Any]], prepared: str,
                homodimer_only: bool = False, progress: Optional[Callable[[int], None]] = None
                ) -> Tuple[List[Dict[str, Any]], Dict[str, int]]:
    """The web's two-region layout (prepareReferenceAssembly with two regions,
    not cofold): every record with one arm in each region, in positions of
    ``prepared`` (region 1 + :data:`LINKER` + region 2). Its arms keep the
    record's order, as hyb2_fold projected them for
    comradesMakeConstraints_2: RNAcofold's MFE of one&two can differ from
    that of two&one. ``regions`` carry gene_id, start, end and
    prepared_start; ``progress`` as :func:`_records`."""
    names = [r["gene_id"].encode() for r in regions]
    arms: List[Dict[str, Any]] = []
    skipped = _new_skipped()

    def inside(gene, s, e, index):
        r = regions[index]
        return gene == names[index] and r["start"] <= s and e <= r["end"]

    def arm(s, e, index):
        r = regions[index]
        begin = r["prepared_start"] + s - r["start"]
        return begin, prepared[begin - 1:begin + e - s]

    for line, number, record in _records(hyb_paths, homodimer_only, [skipped], progress):
        one, two = (record.gene1, record.start1, record.end1), (record.gene2, record.start2, record.end2)
        if inside(*one, 0) and inside(*two, 1):
            in_one, in_two = 0, 1
        elif inside(*two, 0) and inside(*one, 1):
            in_one, in_two = 1, 0
        else:
            skipped["outsideSelectedRegions"] += 1
            continue
        (start_one, seq_one), (start_two, seq_two) = arm(one[1], one[2], in_one), arm(two[1], two[2], in_two)
        if unsupported_bases(seq_one + seq_two):
            skipped["invalidSequence"] += 1
            continue
        arms.append({"one": seq_one, "two": seq_two, "oneStart": start_one, "twoStart": start_two,
                     "recordId": _record_id(line, number)})
        if len(arms) > MAX_EVIDENCE_RECORDS:
            raise ValueError(f"These regions contain more than {MAX_EVIDENCE_RECORDS} eligible HYB rows. "
                             "Select smaller regions before running arm-pair evidence generation.")
    return arms, skipped


def paired_sequence(regions: Sequence[Dict[str, Any]]) -> Tuple[str, List[Dict[str, Any]]]:
    """The web's two-region assembly: region 1 + :data:`LINKER` + region 2,
    and the regions with their ``prepared_start`` for :func:`paired_arms`."""
    one, two = regions[0]["sequence"], regions[1]["sequence"]
    prepared = one + checked_fold_text(LINKER, "COMRADES spacer") + two
    if len(prepared) > MAX_COMRADES_NT:
        raise ValueError(f"{len(prepared)} nt (both regions and the 100-nt spacer) exceeds the COMRADES "
                         f"limit of {MAX_COMRADES_NT} nt; choose shorter regions")
    return prepared, [dict(regions[0], prepared_start=1), dict(regions[1], prepared_start=len(one) + len(LINKER) + 1)]


def spacer_position(length_one: int) -> Callable[[int], Optional[int]]:
    """A position of region 1 + spacer + region 2 as one of region 1 + region 2
    (``length_one`` nt of region 1), None on the spacer."""
    low, high = length_one + 1, length_one + len(LINKER)
    return lambda k: k if k < low else (k - len(LINKER) if k > high else None)


def without_spacer(folded: Dict[str, Any], length_one: int, length_two: int) -> Dict[str, Any]:
    """:func:`fold` of a :func:`paired_sequence` on the two regions alone
    (region 1 + region 2 positions): its pairs, dot-bracket and fitted
    constraints, without the pairs that use a spacer base, which are counted."""
    local = spacer_position(length_one)
    pairs = [(local(i), local(j), bracket, bonus) for i, j, bracket, bonus in folded["pairs"]
             if local(i) is not None and local(j) is not None]
    dot = ["."] * (length_one + length_two)
    for i, j, _, _ in pairs:
        dot[i - 1], dot[j - 1] = "(", ")"
    hard = [[local(i), local(j)] for i, j in folded["hard_pairs"] if local(i) is not None and local(j) is not None]
    return {"structure": "".join(dot), "pairs": pairs, "hard_pairs": hard,
            "spacer_pairs_left_out": len(folded["pairs"]) - len(pairs)}


# ---------------------------------------------------------------------------
# the analysis core (comrades-analysis.js)
# ---------------------------------------------------------------------------

def _dot_pairs(structure: str) -> List[Tuple[int, int]]:
    stack, pairs = [], []
    for position, ch in enumerate(structure, 1):
        if ch == "(":
            stack.append(position)
        elif ch == ")":
            pairs.append((stack.pop(), position))
    return sorted(pairs)


def cofold(one: str, two: str, temperature: float, min_loop: int) -> List[Tuple[int, int]]:
    """RNAcofold MFE pairs of one&two (hyb2_vienna_cofold), positions over one+two."""
    import RNA
    md = RNA.md()
    md.temperature = temperature
    md.min_loop_size = min_loop
    fc = RNA.fold_compound(one + "&" + two, md, RNA.OPTION_MFE | RNA.OPTION_HYBRID)
    structure, energy = fc.mfe_dimer()
    structure = structure.replace("&", "")
    if not math.isfinite(energy) or len(structure) != len(one) + len(two):
        raise ValueError("ViennaRNA RNAcofold returned an invalid two-strand structure.")
    return _dot_pairs(structure)


def duplex(one: str, two: str, temperature: float) -> List[Tuple[int, int]]:
    """Local RNAduplex pairs expressed over the full one+two sequences."""
    import RNA
    saved = RNA.cvar.temperature
    try:
        RNA.cvar.temperature = temperature
        hit = RNA.duplexfold(one, two)
    finally:
        RNA.cvar.temperature = saved
    left, _, right = hit.structure.partition("&")
    opens = [hit.i - len(left) + k + 1 for k, char in enumerate(left) if char == "("]
    closes = [hit.j + k for k, char in enumerate(right) if char == ")"]
    if not math.isfinite(hit.energy) or len(opens) != len(closes):
        raise ValueError("ViennaRNA RNAduplex returned an invalid duplex.")
    return [(i, len(one) + j) for i, j in zip(opens, reversed(closes))]


def map_cofold_pairs(job: Dict[str, Any], pairs: Sequence[Tuple[int, int]]) -> List[Tuple[int, int]]:
    first, total = len(job["one"]), len(job["one"]) + len(job["two"])
    return [(job["oneStart"] + left - 1, job["twoStart"] + right - first - 1)
            for left, right in pairs if 1 <= left <= first < right <= total]


def aggregate_evidence(mapped: Iterable[Tuple[Any, ...]]) -> List[Dict[str, Any]]:
    """Observations per base pair, strongest first, with ``one`` the lower
    position: chimeras are sequenced in both arm orders, and keeping (i, j)
    apart from (j, i) would split one pair's count. An observation may carry
    its HYB record id as a third item, and each pair keeps the first 20
    (``recordIds``, the web's aggregateEvidence)."""
    counts: Dict[Tuple[int, int], int] = {}
    ids: Dict[Tuple[int, int], List[str]] = {}
    for item in mapped:
        one, two = sorted(item[:2])
        if one >= 1 and one != two:
            counts[(one, two)] = counts.get((one, two), 0) + 1
            kept = ids.setdefault((one, two), [])
            if len(item) > 2 and item[2] is not None and len(kept) < 20:
                kept.append(str(item[2]))
    entries = [{"one": one, "two": two, "count": n, "recordIds": ids[(one, two)]} for (one, two), n in counts.items()]
    return sorted(entries, key=lambda e: (-e["count"], e["one"], e["two"]))


def select_fragment_evidence(evidence, begin: int, end: int, limit: int = ORIGINAL_EVIDENCE_LIMIT):
    kept = [e for e in evidence if begin <= e["one"] <= end and begin <= e["two"] <= end]
    return sorted(kept, key=lambda e: (-e["count"], e["one"], e["two"]))[:limit]


def _trim_stem_ends(stem: Dict[str, Any], fraction: float) -> None:
    """Drop the pairs at either end of a stem whose count is below ``fraction``
    of its best pair's; pairs inside the stem are kept."""
    pairs = stem["evidencePairs"]  # one ascending, two descending
    cutoff = fraction * max(pair["count"] for pair in pairs)
    low, high = 0, len(pairs) - 1
    while low < high and pairs[low]["count"] < cutoff:
        low += 1
    while high > low and pairs[high]["count"] < cutoff:
        high -= 1
    kept = pairs[low:high + 1]
    if len(kept) < len(pairs):
        stem.update(oneStart=kept[0]["one"], oneEnd=kept[-1]["one"], twoStart=kept[-1]["two"], twoEnd=kept[0]["two"],
                    length=len(kept), support=sum(pair["count"] for pair in kept), evidencePairs=kept)


def merge_touching_stems(evidence, trim_fraction: float = STEM_TRIM_FRACTION) -> List[Dict[str, Any]]:
    """Pairs that touch on a diagonal, merged into stems, strongest first.
    Merging joins neighbouring pairs whatever their counts, so one weak pair
    could lengthen a strong stem and, as a forced constraint, block the stem
    next to it; ``trim_fraction`` removes such pairs from the stems' ends."""
    stems: List[Dict[str, Any]] = []
    for entry in sorted(evidence, key=lambda e: (e["one"], e["two"])):
        one, two, count = entry["one"], entry["two"], entry["count"]
        existing = next((s for s in stems if one == s["oneEnd"] + 1 and two == s["twoStart"] - 1), None)
        if existing:
            existing["oneStart"] = min(existing["oneStart"], one)
            existing["oneEnd"] = max(existing["oneEnd"], one)
            existing["twoStart"] = min(existing["twoStart"], two)
            existing["twoEnd"] = max(existing["twoEnd"], two)
            existing["length"] += 1
            existing["support"] += count
            existing["evidencePairs"].append({"one": one, "two": two, "count": count})
        else:
            stems.append({"oneStart": one, "oneEnd": one, "twoStart": two, "twoEnd": two, "length": 1, "support": count,
                          "evidencePairs": [{"one": one, "two": two, "count": count}]})
    if trim_fraction > 0:
        for stem in stems:
            _trim_stem_ends(stem, trim_fraction)
    stems.sort(key=lambda s: (-s["support"], -s["length"], s["oneStart"], s["twoStart"]))
    return [dict(stem, rank=index + 1) for index, stem in enumerate(stems)]


def _expand(constraint) -> List[Tuple[int, int]]:
    return [(constraint["left"] + k, constraint["right"] - k) for k in range(constraint["length"])]


def stems_to_constraints(stems, limit: int) -> List[Dict[str, Any]]:
    out = []
    for stem in stems:
        overlap = 1 + min(stem["oneEnd"], stem["twoEnd"]) - max(stem["oneStart"], stem["twoStart"])
        if overlap > 0:
            continue
        if len(out) == limit:
            break
        c = sorted((stem["oneStart"], stem["oneEnd"], stem["twoStart"], stem["twoEnd"]))
        constraint = {"id": f"F{len(out) + 1}", "rank": stem["rank"], "left": c[0], "right": c[3],
                      "length": c[1] - c[0] + 1, "support": stem["support"]}
        constraint["pairs"] = _expand(constraint)
        out.append(constraint)
    return out


def flatten(constraints) -> List[Tuple[int, int]]:
    pairs = [pair for constraint in constraints for pair in constraint["pairs"]]
    return sorted(pairs, key=lambda p: (p[0], -p[1]))


def validate_constraint_set(constraints, sequence: str, min_loop: int) -> Tuple[bool, str, List[Tuple[int, int]]]:
    pairs = flatten(constraints)
    endpoints = set()
    for index, (left, right) in enumerate(pairs):
        if left < 1 or right > len(sequence) or left >= right:
            return False, "outside-sequence", pairs
        if right - left - 1 < min_loop:
            return False, "minimum-loop", pairs
        if sequence[left - 1] + sequence[right - 1] not in CANONICAL:
            return False, "non-canonical", pairs
        if left in endpoints or right in endpoints:
            return False, "reused-endpoint", pairs
        endpoints.update((left, right))
        for other_left, other_right in pairs[:index]:
            if other_left < left < other_right < right or left < other_left < right < other_right:
                return False, "crossing-pairs", pairs
    return True, "", pairs


def _imul(a: int, b: int) -> int:
    """JavaScript's Math.imul: the low 32 bits of a*b, as a signed integer."""
    product = (a * b) & 0xFFFFFFFF
    return product - 0x100000000 if product & 0x80000000 else product


# JavaScript's String.prototype.trim whitespace (not Python's: no \x1c-\x1f
# or \x85, but U+FEFF).
_JS_SPACE = "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"


def js_seed(text: str) -> str:
    """The web's ``String(seed).trim().slice(0, 128)``: 128 UTF-16 code units.
    A cut through an emoji leaves half of it, as in the web; that lone
    surrogate is hashed (hash_seed) but cannot be written as UTF-8, so
    seed_label shows it."""
    units = text.strip(_JS_SPACE).encode("utf-16-le", "surrogatepass")[:256]
    return units.decode("utf-16-le", "surrogatepass")


def seed_label(seed: str) -> str:
    """The seed as text to store and show: a lone surrogate as U+FFFD."""
    return "".join("\ufffd" if 0xD800 <= ord(char) <= 0xDFFF else char for char in seed)


def hash_seed(text: str) -> int:
    """FNV-1a over the UTF-16 code units (JavaScript's charCodeAt)."""
    data = text.encode("utf-16-le", "surrogatepass")
    value = 2166136261
    for k in range(0, len(data), 2):
        value = (value ^ (data[k] | data[k + 1] << 8)) & 0xFFFFFFFF
        value = _imul(value, 16777619) & 0xFFFFFFFF
    return value


def mulberry32(seed: int) -> Callable[[], float]:
    state = [seed & 0xFFFFFFFF]

    def random() -> float:
        state[0] = (state[0] + 0x6D2B79F5) & 0xFFFFFFFF
        value = state[0]
        value = _imul(value ^ (value >> 15), value | 1) & 0xFFFFFFFF
        value ^= (value + (_imul(value ^ (value >> 7), value | 61) & 0xFFFFFFFF)) & 0xFFFFFFFF
        return ((value ^ (value >> 14)) & 0xFFFFFFFF) / 4294967296

    return random


def seeded_shuffle(items: Sequence[Any], seed: str) -> List[Any]:
    shuffled = list(items)
    random = mulberry32(hash_seed(seed))
    for index in range(len(shuffled) - 1, 0, -1):
        swap = math.floor(random() * (index + 1))
        shuffled[index], shuffled[swap] = shuffled[swap], shuffled[index]
    return shuffled


def score_structure_pairs(pairs, support: Dict[Tuple[int, int], int]) -> Dict[str, Any]:
    matched, matched_support, score, per_pair = 0, 0, 0, []
    for left, right in pairs:
        s = support.get((min(left, right), max(left, right)), 0)
        per_pair.append(s)
        if s > 0:
            matched += 1
            matched_support += s
            score += 2 * min(s, SCORE_ENDPOINT_CAP)
    return {"pair_support": per_pair, "matched_pairs": matched, "matched_support": matched_support, "score": score}


# ---------------------------------------------------------------------------
# the fold (runComradesFold)
# ---------------------------------------------------------------------------

def _folder(params: Dict[str, Any]) -> Callable[..., Dict[str, Any]]:
    """The constrained MFE fold of the fitting program: vienna.fold or mfold.fold
    (mfold found once, so a missing mfold fails before any fold)."""
    if params.get("fold_program") != "mfold":
        return vienna.fold
    try:
        executable = mfold.find()
        mfold.data_dir(executable)
    except mfold.MfoldUnavailable as error:
        raise ValueError(str(error)) from error
    return lambda sequence, p, pairs: mfold.fold(sequence, p, pairs, executable=executable)


def _fit(sequence: str, ordered, params: Dict[str, Any], folder: Optional[Callable[..., Dict[str, Any]]] = None):
    folder = folder or vienna.fold
    program = "mfold" if params.get("fold_program") == "mfold" else "vienna"
    accepted, rejected, result = [], [], None
    for candidate in ordered:
        ok, reason, pairs = validate_constraint_set(accepted + [candidate], sequence, params["min_loop"])
        if not ok:
            rejected.append({"id": candidate["id"], "rank": candidate["rank"], "reason": reason})
            continue
        try:
            result = folder(sequence, params, pairs)
            accepted.append(candidate)
        except ValueError:
            rejected.append({"id": candidate["id"], "rank": candidate["rank"], "reason": program + "-incompatible"})
    if result is None:
        result = folder(sequence, params, [])
    return result, accepted, rejected


def fold(sequence: str, arms: Sequence[Dict[str, Any]], params: Dict[str, Any],
         progress: Optional[Callable[[str, int, int], None]] = None) -> Dict[str, Any]:
    """The web's COMRADES(ViennaRNA) result for one region: a record in the
    shape of structure.fold_one's, with the evidence and the ensemble.
    ``progress(stage, done, total)`` follows the selected arm evidence
    ("RNAduplex evidence" or "RNAcofold evidence") then the constrained fits
    ("constrained folds": the rank-order fit and each randomised one)."""
    started = time.monotonic()
    sequence = checked_fold_text(sequence)
    if not arms:
        raise ValueError("No HYB records have both arms inside the selected region.")
    mapped: List[Tuple[int, int, Optional[str]]] = []
    with_pairs = 0
    pair_model = evidence_model(params)
    cache: Dict[Tuple[str, str], List[Tuple[int, int]]] = {}
    for index, job in enumerate(arms):
        key = (job["one"], job["two"])
        if key not in cache:
            cache[key] = (duplex(job["one"], job["two"], params["temperature"]) if params["evidence_engine"] == "rnaduplex"
                          else cofold(job["one"], job["two"], params["temperature"], params["min_loop"]))
        pairs = map_cofold_pairs(job, cache[key])
        if pairs:
            with_pairs += 1
            mapped.extend((one, two, job.get("recordId")) for one, two in pairs)
        if progress and (index == len(arms) - 1 or index % max(1, len(arms) // 80) == 0):
            progress(pair_model + " evidence", index + 1, len(arms))
    all_evidence = aggregate_evidence(mapped)
    selected = select_fragment_evidence(all_evidence, 1, len(sequence))
    stems = merge_touching_stems(selected)
    constraints = stems_to_constraints(stems, params["constraint_limit"])
    if not selected or not constraints:
        raise ValueError(pair_model + " did not produce a non-overlapping base-pair stem that can constrain the selected region.")

    # The 1,001-pair shortlist chooses constraints only. Score each fitted
    # pair against every mapped observation, counting either arm orientation.
    counts: Dict[Tuple[int, int], int] = {}
    for e in all_evidence:
        key = (min(e["one"], e["two"]), max(e["one"], e["two"]))
        counts[key] = counts.get(key, 0) + e["count"]
    candidates = []

    def annotate(fitted, run: int, randomised: bool):
        result, accepted, rejected = fitted
        pairs = [(i, j) for i, j, _, _ in result["pairs"]]
        score = score_structure_pairs(pairs, counts)
        candidates.append({"result": result, "accepted": accepted, "rejected": rejected, "run": run,
                           "randomised": randomised, "score": score})

    fits = params["random_folds"] + 1
    folder = _folder(params)
    annotate(_fit(sequence, constraints, params, folder), 0, False)
    if progress:
        progress("constrained folds", 1, fits)
    for run in range(1, fits):
        annotate(_fit(sequence, seeded_shuffle(constraints, f"{params['seed']}:{run}"), params, folder), run, True)
        if progress:
            progress("constrained folds", run + 1, fits)
    candidates.sort(key=lambda c: (-c["score"]["score"], -c["score"]["matched_pairs"], c["result"]["energy"], c["run"]))
    best = candidates[0]
    result = dict(best["result"])
    support = best["score"]["pair_support"]
    # the pair "bonus" the desktop shades arcs by: each pair's raw evidence count
    result["pairs"] = [(i, j, bracket, float(support[k])) for k, (i, j, bracket, _) in enumerate(result["pairs"])]
    result["type"] = engine_name(params)
    result["hard_pairs"] = [list(p) for p in flatten(best["accepted"])]
    result["evidence"] = {
        "source": "hyb-rna-duplex-evidence" if params["evidence_engine"] == "rnaduplex" else "hyb-rna-cofold-evidence",
        "pairModel": pair_model, "inputRecords": len(arms), "cofoldsWithIntermolecularPairs": with_pairs,
        "mappedPairObservations": len(mapped), "uniqueBasePairs": len(all_evidence),
        "scoredBasePairs": len(counts),
        "scoringVersion": "all-pairs-capped-v1",
        "scoredEvidencePairs": [{"one": i, "two": j, "count": n} for (i, j), n in counts.items()],
        "selectedBasePairs": len(selected), "rankedStems": len(stems), "requestedStemConstraints": len(constraints),
        # the web's evidence table and download (at most ORIGINAL_EVIDENCE_LIMIT pairs, region positions)
        "selectedEvidencePairs": [{"one": e["one"], "two": e["two"], "count": e["count"],
                                   "recordIds": e.get("recordIds") or []} for e in selected],
        "acceptedStemConstraints": [{k: c[k] for k in ("id", "rank", "left", "right", "length", "support")} for c in best["accepted"]],
        "rejectedStemConstraints": best["rejected"], "evidenceLimit": ORIGINAL_EVIDENCE_LIMIT,
        "evidenceWeight": "one per eligible HYB row", "comradesScore": best["score"]["score"],
        "matchedEvidencePairs": best["score"]["matched_pairs"],
    }
    result["randomisation"] = {
        "requestedFolds": params["random_folds"], "seed": seed_label(params["seed"]), "selectedRun": best["run"],
        "selectedRunWasRandomised": best["randomised"],
        "structures": [{"run": c["run"], "randomised": c["randomised"], "energy": c["result"]["energy"],
                        "comradesScore": c["score"]["score"], "matchedEvidencePairs": c["score"]["matched_pairs"],
                        "acceptedStemConstraints": [a["id"] for a in c["accepted"]],
                        "rejectedStemConstraints": len(c["rejected"]), "dotBracket": c["result"]["structure"]}
                       for c in candidates],
    }
    result["seconds"] = {"bonus": 0.0, "fold": round(time.monotonic() - started, 2)}
    return result
