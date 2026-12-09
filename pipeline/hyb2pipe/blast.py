"""BLAST-table stages: ``mtophits_blast`` and ``create_reference_file.pl``."""
from __future__ import annotations

import re
from pathlib import Path
from typing import Dict, List

from . import awk, extsort
from .collapse import iter_file

if __package__ == "hyb2pipe":
    from hyb2analysis.hybfile import raw_read_count
else:
    from ..hyb2analysis.hybfile import raw_read_count


_EXCLUDED = re.compile(r"_pr-tr|pseudo|different|all_hits")


def ranking_file(collapsed: Path, tmp_dir: Path, memory_mb: float) -> List[str]:
    """``mtophits_blast | create_reference_file.pl`` over the file written by
    ``collapse.collapse_file`` from the BLAST table, with bounded memory:
    gene names ranked by sense read counts.

    ``mtophits_blast`` needs to know whether a line is the first of its read
    ID; an external sort of (read ID, line number) marks those lines in a bit
    set, then one pass replays ``mtophits_blast`` (including its single global
    ``best``, only refreshed on the first hit of each read) and the ranking.
    Perl iterated an unordered hash, so ties had no defined order; here ties
    keep first-seen order.  Only the gene order is used downstream, so the
    returned lines carry only the gene names.
    """
    def records():
        for number, line in enumerate(iter_file(collapsed)):
            yield "%s\0%012d" % (awk.field(awk.fields(line), 1), number)

    ordered = extsort.sort_records(records(), tmp_dir, memory_mb)
    first = extsort.BitSet(ordered.count)
    previous = None
    for record in ordered:
        read_id, number = record.rsplit("\0", 1)
        if read_id != previous:
            first.add(int(number))
            previous = read_id
    counts: Dict[str, float] = {}
    best = ""
    for number, line in enumerate(iter_file(collapsed)):
        f = awk.fields(line)
        if number in first:
            best = awk.field(f, 11)
        elif awk.compare(awk.field(f, 11), best) != 0:
            continue
        # create_reference_file.pl on a line mtophits_blast kept
        fld = awk.perl_split(line, "\t")
        current = raw_read_count(fld[0].encode("utf-8"))
        if len(fld) > 9 and awk.to_num(fld[9]) > awk.to_num(fld[8]) and not _EXCLUDED.search(line):
            counts[fld[1]] = counts.get(fld[1], 0.0) + current
    return sorted(counts, key=lambda name: -counts[name])
