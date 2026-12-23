"""Golden and unit tests for the Python port of hyb2 step 1.

The golden files were produced by the legacy ``sam_filt`` + ``sam2hyb -e 0``
on ``data/testData.sam`` (macOS one-true-awk 20200816, LANG=C.UTF-8).
"""
import gzip
import importlib.util
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(HERE.parent))

from hyb2analysis.hybfile import raw_read_count  # noqa: E402
from hyb2pipe import Options, awk, blast, collapse, energy, extsort, finalize, hybrids, inputs, run, sam, sam2hyb  # noqa: E402


TESTDATA_SAM = ROOT / "data/testData.sam"
HAS_TESTDATA_SAM = TESTDATA_SAM.is_file()


class GoldenTest(unittest.TestCase):
    @unittest.skipUnless(HAS_TESTDATA_SAM, "data/testData.sam fixture not present")
    def test_testdata_sam_matches_legacy_byte_for_byte(self):
        with tempfile.TemporaryDirectory() as tmp:
            packed = Path(tmp) / "testData.sam.gz"
            packed.write_bytes(gzip.compress((ROOT / "data/testData.sam").read_bytes()))
            for source in (ROOT / "data/testData.sam", packed):
                with self.subTest(source=source.name):
                    result = run(source, ROOT / "data/Zika_18S_formatted.fasta", Path(tmp) / ("out-" + source.name) / "testData")
                    for produced, golden in ((result.hyb, "testData.hyb"), (result.homodimers, "testData_homodimers.hyb"),
                                             (result.stats, "testData_hybrids.hyb_stats.txt")):
                        self.assertEqual(produced.read_bytes(), (HERE / "golden" / golden).read_bytes(), golden)
                    self.assertEqual(result.counts["hybrids"], 10411)


class AwkTest(unittest.TestCase):
    def test_one_true_awk_iteration_order(self):
        # keys "1".."n" pushed on bucket heads; hash("1") = 49 so "2"..; growth at 101 keys
        array = awk.BwkArray()
        for i in range(1, 4):
            array[str(i)] = i
        self.assertEqual(list(array.keys()), ["2", "3", "1"])
        big = awk.BwkArray()
        for i in range(1, 150):
            big[str(i)] = i
        self.assertEqual(sorted(big.keys(), key=int), [str(i) for i in range(1, 150)])

    def test_comparisons_follow_awk_strnum_rules(self):
        self.assertEqual(awk.compare("10", "9"), 1)
        self.assertEqual(awk.compare("1.2e-14", "1.2E-14"), 0)
        self.assertEqual(awk.compare("abc", "abd"), -1)
        self.assertEqual(awk.compare_const(".", 5), -1)
        self.assertTrue(awk.truthy("x"))
        self.assertFalse(awk.truthy("0.0"))

    def test_sort_key_and_last_resort(self):
        lines = ["b\tAC\tx", "a\tAC\ty", "c\tAB\tz"]
        self.assertEqual(awk.sort_lines_by_field(lines, 2), ["c\tAB\tz", "b\tAC\tx", "a\tAC\ty"])

    def test_substr_clipping(self):
        self.assertEqual(awk.substr("ACGUACGU", 0, 3), "AC")
        self.assertEqual(awk.substr("ACGU", 3, 10), "GU")


class StageTest(unittest.TestCase):
    def test_sam_filt_splits_single_splice(self):
        line = "r1\t0\tg\t100\t40\t10S20M300N30M5S\t*\t0\t0\tSEQ\tQUAL\tAS:i:50\tNM:i:0"
        out = list(sam.sam_filt([line]))
        self.assertEqual(len(out), 2)
        self.assertEqual(out[0].split("\t")[5], "10S20M35S")
        self.assertEqual(out[1].split("\t")[1:6], ["256", "g", "420", "40", "30S30M5S"])

    def test_sam_filt_splice_arms_with_indels_match_legacy_script(self):
        # 3S10M2I8M1D5M | 200N | 25M4S on a 57-nt read: 24 reference and 28 read bases before the N
        lines = ["@SQ\tSN:g\tLN:5000"]
        for flag in ("0", "16"):
            lines.append("r%s\t%s\tg\t1000\t40\t3S10M2I8M1D5M200N25M4S\t*\t0\t0\t%s\t*\tAS:i:40\tNM:i:3"
                         % (flag, flag, "C" * 57))
        out = list(sam.sam_filt(lines))
        # what bin/sam_filt (one-true-awk 20200816) printed for these lines: each arm
        # keeps the other fields and gets the empty fields 14-20 the script printed
        tail = "\t*\t0\t0\t%s\t*\tAS:i:40\tNM:i:3" % ("C" * 57) + "\t" * 7
        self.assertEqual(out, ["@SQ\tSN:g\tLN:5000",
                               "r0\t0\tg\t1000\t40\t3S10M2I8M1D5M29S" + tail, "r0\t256\tg\t1224\t40\t28S25M4S" + tail,
                               "r16\t16\tg\t1000\t40\t3S10M2I8M1D5M29S" + tail, "r16\t272\tg\t1224\t40\t28S25M4S" + tail])
        rows = [line.split("\t") for line in out[1:]]
        blast_rows = [sam.blast_row(row, 5000).split("\t")[6:10] for row in rows]
        self.assertEqual(blast_rows, [["4", "28", "1000", "1023"], ["29", "53", "1224", "1248"],
                                      ["30", "54", "1023", "1000"], ["5", "29", "1248", "1224"]])

    def test_sam_filt_drops_double_splice_and_normalises_ids(self):
        self.assertEqual(list(sam.sam_filt(["r\t0\tg\t1\t1\t5M1N5M1N5M\t*"])), [])
        out = list(sam.sam_filt(["M1:7:FC:3:1101:1:2\t0\tg\t1\t40\t5M\t*"]))
        self.assertTrue(out[0].startswith("1101-1-2_1\t0\tg\t1"))

    def test_sam_filt_counts_skipped_records_by_kind(self):
        read = "ACGT" * 10
        rows = ["@SQ\tSN:toy\tLN:160",
                f"read_1\t0\ttoy\t1\t60\t20M20S\t*\t0\t0\t{read}\t*\tAS:i:40\tNM:i:0",
                f"read_1\t2048\ttoy\t41\t60\t20M20H\t*\t0\t0\t{read[:20]}\t*\tAS:i:40\tNM:i:0",
                f"read_1\t256\ttoy\t81\t60\t20S20M\t*\t0\t0\t{read}\t*\tAS:i:40\tNM:i:0",
                f"M1:7:FC:3:1101:1:2\t2064\ttoy\t1\t60\t20M\t*\t0\t0\t{read[:20]}\t*\tAS:i:20\tNM:i:0",
                f"dup\t1024\ttoy\t1\t60\t20M\t*\t0\t0\t{read[:20]}\t*\tAS:i:20\tNM:i:0",
                f"qc\t528\ttoy\t1\t60\t20M\t*\t0\t0\t{read[:20]}\t*\tAS:i:20\tNM:i:0",
                f"none\t4\t*\t0\t0\t*\t*\t0\t0\t{read}\t*"]
        stderr = io.StringIO()
        kept = list(sam.sam_filt(rows, stderr))
        self.assertEqual([row.split("\t")[1] for row in kept], ["SN:toy", "0", "256"])
        messages = stderr.getvalue().splitlines()
        self.assertEqual(len(messages), 3)
        self.assertIn("skipped 1 unmapped SAM records (flag 0x4)", messages[0])
        self.assertIn("warning: skipped 2 supplementary alignments (flag 0x800)", messages[1])
        self.assertIn("chimeric arms reported as supplementary alignments are not used", messages[1])
        self.assertIn("warning: skipped 2 SAM records whose flag is not 0, 16, 256 or 272", messages[2])
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "mixed.sam"
            path.write_text("\n".join(rows) + "\n")
            with mock.patch("sys.stderr", io.StringIO()):
                result = run(path, ROOT / "data/Zika_18S_formatted.fasta", Path(tmp) / "out")
            self.assertEqual(result.counts["hybrids"], 1)

    def test_chimera_types_drop_unmatched_intramolecular(self):
        base = ["id", "SEQ", ".", "G", "1", "10", "50", "60", "1e-5", "G", "11", "20", "50", "60", "1e-5", "", "0"]
        self.assertEqual(finalize.add_chimera_types(["\t".join(base)]), ["\t".join(base) + "\tType_8"])

    def test_collapse_keeps_one_line_per_sequence(self):
        lines = ["a_1\tAAA\t.", "b_1\tAAA\t.", "c_1\tCCC\t."]
        result = collapse._collapse(lines, 2, collapse.hyb_key)
        self.assertEqual(sorted(line.split("\t")[1] for line in result), ["AAA", "CCC"])

    def test_reference_ranking_uses_suffix_counts_and_legacy_metadata(self):
        lines = [f"{name}\t{gene}\t100\t20\t0\t0\t1\t20\t1\t20\t1e-8\t40\tACGT"
                 for name, gene in (("sample_2_7", "A"), ("read_12_lane7", "A"), ("read_15", "B"))]
        ranked = [line.split("\t") for line in _reference_ranking(lines)]
        self.assertEqual([(row[0], int(row[1])) for row in ranked], [("A", 19), ("B", 15)])
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "blast.tsv"
            path.write_text("\n".join(lines) + "\n")
            self.assertEqual(blast.ranking_file(path, Path(tmp), 1), ["A", "B"])

    def test_reference_formatting(self):
        fasta = [">ENSG_1|GENE|protein_coding", "ACGU", "ACGU", ">X||y", "GG", ">Z|pseudogene", "AA", ">W|lncRNA", "CC"]
        self.assertEqual(inputs.format_reference(fasta),
                         [">ENSG-1_GENE_mRNA", "ACGUACGU", ">W_lncRNA", "CC"])

    def test_reference_files_follow_the_formatting_rules(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            # CRLF lines, a wrapped sequence and an empty biotype field (|| becomes _unknown_: dropped)
            for name, text, expected in (
                    ("wrapped", ">alpha|protein_coding\r\nGGGG\r\nAAAA\r\n>skip||kind\r\nCCCC\r\n>b|t\r\nUU\r\n",
                     [">alpha_mRNA", "GGGGAAAA", ">b_t", "UU"]),
                    ("ensembl", ">ENSG1_ENST1|Zika_virus|protein_coding\nAC\n", [">ENSG1-ENST1_Zika-virus_mRNA", "AC"])):
                with self.subTest(name=name):
                    source = base / (name + ".fa")
                    source.write_bytes(text.encode())
                    self.assertTrue(inputs.needs_formatting(source))
                    self.assertEqual(inputs.format_reference(inputs.iter_lines(source)), expected)
            dummy_sam = base / "reads.sam"
            dummy_sam.write_text("@SQ\tSN:a\tLN:10\n")
            for name, text, error in (("comment", ">a|x\nAC\n#note\nGU\n", "comment"),
                                      ("duplicate", ">a|x\nAC\n>a|x\nGU\n", "duplicate FASTA ID")):
                with self.subTest(name=name):
                    source = base / (name + ".fa")
                    source.write_text(text)
                    with self.assertRaises(ValueError) as caught:
                        run(dummy_sam, source, base / name)
                    self.assertIn(error, str(caught.exception))
            with self.assertRaises(ValueError):
                inputs.needs_formatting(base / "duplicate.fa")
            # a '|' outside the headers does not rename the reference
            plain = base / "plain.fa"
            plain.write_text(">a\nAC\n;c|d\n>b\nGU\n")
            self.assertFalse(inputs.needs_formatting(plain))

    def test_fastq_collapse(self):
        fastq = ["@r1 x", "ACGT", "+", "IIII", "@r2", "ACGT", "+", "IIII", "@r3", "GGGG", "+", "IIII"]
        with tempfile.TemporaryDirectory() as tmp:
            src, out = Path(tmp) / "r.fastq", Path(tmp) / "r.fa"
            src.write_text("".join(line + "\n" for line in fastq))
            inputs.collapse_fastq(src, out, Path(tmp))
            self.assertEqual(out.read_text().splitlines(), [">1_2", "ACGT", ">2_1", "GGGG"])

    def test_energy_uses_plain_numbers(self):
        hyb = "r_1\tACGU\t.\tg\t1\t4\t1\t4\t1e-3\tg\t5\t8\t5\t8\t1e-3\t"
        with tempfile.TemporaryDirectory() as tmp:
            src, dst = Path(tmp) / "in.hyb", Path(tmp) / "out.hyb"
            src.write_text(hyb + "\n")
            energy.add_line_energies_file(src, dst, [">g", "ACGUACGU"], lambda pairs: [-9.5 for _ in pairs])
            self.assertEqual(dst.read_text().split("\t")[2], "-9.50")


def _has_viennarna():
    try:
        import RNA  # noqa: F401
        return True
    except ImportError:
        return False


class ViennaEnergyTest(unittest.TestCase):
    @unittest.skipUnless(_has_viennarna(), "ViennaRNA Python package not installed")
    def test_energy_keeps_columns_and_adds_numeric_dg(self):
        golden = (HERE / "golden/testData.hyb").read_text().splitlines()[:200]
        stripped = []
        for line in golden:  # back to the pre-annotation 16-field shape
            cols = line.split("\t")
            stripped.append("\t".join(cols[:16]))
        with tempfile.TemporaryDirectory() as tmp:
            src, dst = Path(tmp) / "in.hyb", Path(tmp) / "out.hyb"
            src.write_text("".join(line + "\n" for line in stripped), newline="\n")
            energy.add_line_energies_file(src, dst, inputs.iter_lines(ROOT / "data/Zika_18S_formatted.fasta"),
                                          energy.engine_folder("rnacofold"))
            out = dst.read_text().splitlines()
        self.assertEqual(len(out), len(stripped))
        for before, after in zip(stripped, out):
            a, b = before.split("\t"), after.split("\t")
            self.assertEqual(len(a), len(b))
            self.assertEqual(a[:2] + a[3:], b[:2] + b[3:])
            self.assertLess(float(b[2]), 0)

    @unittest.skipUnless(_has_viennarna(), "ViennaRNA Python package not installed")
    def test_parallel_folding_matches_serial(self):
        hyb = (HERE / "golden/testData.hyb").read_text().splitlines()[:600]
        table = energy.reference_table(inputs.iter_lines(ROOT / "data/Zika_18S_formatted.fasta"))
        pairs = [(p[1], p[2]) for p in (energy.bit_pair(line, table) for line in hyb) if p is not None]
        self.assertEqual(energy.default_folder(3)(pairs), energy.default_folder()(pairs))


# In-memory ports of the legacy scripts: the oracles that the streaming
# stages, which read and write files with bounded memory, must reproduce.

def _sam2blast(lines):
    """``bin/sam2blast_3``.  The reference length is the running sum of
    ``@SQ LN`` headers seen so far, exactly as the original computed it."""
    dblen = 0
    for line in lines:
        li = line.strip()
        if not li.startswith("@"):
            row = sam.blast_row(li.split(), dblen)
            if row is not None:
                yield row
        elif li.startswith("@SQ"):
            dblen += sam.reference_length(li)


def _mtophits(lines):
    """``mtophits_blast``.  Note the original keeps a single global ``eval``
    that is only refreshed on the first hit of each read."""
    count = {}
    best = ""
    out = []
    for line in lines:
        f = awk.fields(line)
        read_id = awk.field(f, 1)
        count[read_id] = count.get(read_id, 0) + 1
        if count[read_id] == 1:
            out.append(line)
            best = awk.field(f, 11)
        if count[read_id] != 1 and awk.compare(awk.field(f, 11), best) == 0:
            out.append(line)
    return out


def _reference_ranking(lines):
    """``create_reference_file.pl``: gene names ranked by sense read counts,
    ties in first-seen order."""
    total = 0.0
    seen = set()
    for line in lines:
        fld = awk.perl_split(line, "\t")
        if fld[0] not in seen:
            seen.add(fld[0])
            total += raw_read_count(fld[0].encode("utf-8"))
    counts = {}
    for line in lines:
        fld = awk.perl_split(line, "\t")
        current = raw_read_count(fld[0].encode("utf-8"))
        if len(fld) > 9 and awk.to_num(fld[9]) > awk.to_num(fld[8]) and not blast._EXCLUDED.search(line):
            counts[fld[1]] = counts.get(fld[1], 0.0) + current
    ranked = sorted(counts, key=lambda name: -counts[name])
    return ["%s\t%s\t%s" % (name, awk.num_str(counts[name]), "%.15g" % (100 * counts[name] / total)) for name in ranked]


def _mtop_hybrids(blast_lines, **options):
    """``get_mtop_hybrids.pl`` over a whole BLAST table."""
    caller = hybrids.MtopCaller(**options)
    out = []
    for line in blast_lines:
        out.extend(caller.feed(line))
    out.extend(caller.finish())
    return out


def _attach_sequences(hybrid_lines, sam_lines):
    """``getseqs_sam`` + ``txt2hyb.awk``: replace column 2 with the read
    sequence from the SAM file (the last alignment of a read wins)."""
    wanted = {awk.field(awk.fields(line), 1) for line in hybrid_lines}
    seq = {}
    for line in sam_lines:
        f = awk.fields(line)
        key = awk.field(f, 1)
        if key in wanted:
            seq[key] = awk.field(f, 10)
    out = []
    for line in hybrid_lines:
        f = awk.fields(line)
        value = seq.get(awk.field(f, 1), "")
        if awk.truthy(value):
            out.append("".join((value if i == 1 else item) + "\t" for i, item in enumerate(f)))
    return out


def _add_energies(hyb_lines, fasta_lines, folder):
    """``add_dG_hyb_2.pl``: dG looked up by the whole read ID in a table keyed
    by the first two '_'-parts of each pair's name, the last pair winning."""
    table = energy.reference_table(fasta_lines)
    pairs = [pair for pair in (energy.bit_pair(line, table) for line in hyb_lines) if pair is not None]
    energies = energy._fold_unique(folder, [(a, b) for _, a, b in pairs], {})
    dg = {}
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


def _fastq_to_rows(lines):
    """``solexa2fasta.awk | fasta2tab.awk``: [name, sequence] per read."""
    it = iter(lines)
    fasta = []
    for raw in it:
        line = raw.rstrip("\r\n")
        if not line.startswith("@"):
            continue
        f = awk.fields(line)
        f[0] = ">" + f[0]
        header = " ".join(f)
        fasta.append(header)
        seq = next(it, None)
        fasta.append(header if seq is None else seq.rstrip("\r\n"))
        next(it, None)
        next(it, None)
    rows = []
    for line in fasta:
        if line.startswith("#") or line == "":
            continue
        if line.startswith(">"):
            rows.append([line[1:], ""])
        elif rows:
            rows[-1][1] += line
    return rows


def _collapse_reads(rows):
    """``make_comp_fasta.pl``: unique sequences named ``rank_count``."""
    barcodes = bool(rows) and re.match(r"^[^\t]*_[A-Z]*\t", rows[0][0] + "\t" + rows[0][1]) is not None
    counts = {}
    barcoded = {}
    seen = set()
    for name, seq in rows:
        counts[seq] = counts.get(seq, 0) + 1
        if barcodes:
            code = name.split("_")[-1]
            if (seq, code) not in seen:
                seen.add((seq, code))
                barcoded[seq] = barcoded.get(seq, 0) + 1
    if barcodes:
        lines = ["%s\t%d\t%d" % (seq, counts[seq], barcoded[seq]) for seq in counts]
        lines.sort(key=lambda line: (-counts[line.split("\t")[0]], -barcoded[line.split("\t")[0]], line.encode()))
    else:
        lines = ["%s\t%d" % (seq, counts[seq]) for seq in counts]
        lines.sort(key=lambda line: (-counts[line.split("\t")[0]], line.encode()))
    out = []
    for number, line in enumerate(lines, 1):
        f = awk.fields(line)
        if barcodes:
            out += [">%d-%s_%s" % (number, awk.field(f, 3), awk.field(f, 2)), awk.field(f, 1)]
        else:
            out += [">%d_%s" % (number, awk.field(f, 2)), awk.field(f, 1)]
    return out


def _legacy_sam2hyb(sam_lines, reference_lines, options, folder=None):
    """The in-memory composition the streaming pipeline must reproduce."""
    blast_lines = list(_sam2blast(sam_lines))
    ranking = _reference_ranking(_mtophits(collapse._collapse(blast_lines, 13, collapse.blast_key)))
    called = _mtop_hybrids(blast_lines, blast_threshold=options.blast_threshold,
                           max_overlap=options.max_overlap, max_hits=options.max_hits)
    unique = list(hybrids.iter_unique_hybrids(ranking, _attach_sequences(called, sam_lines)))
    if options.energy:
        unique = _add_energies(unique, reference_lines, folder)
    final = finalize.add_chimera_types(finalize.add_overlaps(finalize.filter_homopolymers(
        collapse._collapse(unique, 2, collapse.hyb_key))))
    return final, finalize.homodimers(final), finalize.hybrid_stats(final)


def _fake_folder(pairs):
    return [None if len(a) % 7 == 0 else -(len(a) * 3 + len(b)) / 4.0 for a, b in pairs]


class DuplexEnergyTest(unittest.TestCase):
    """The .hyb dG column from the RNAduplex default."""

    def _hyb(self):
        hyb = (HERE / "golden/testData.hyb").read_text().splitlines()[:200] \
            if (HERE / "golden/testData.hyb").exists() else None
        if not hyb:
            self.skipTest("no golden testData.hyb")
        return hyb

    def test_line_energies_do_not_depend_on_read_names(self):
        reference = list(inputs.iter_lines(ROOT / "data/Zika_18S_formatted.fasta"))
        lines = [line for line in self._hyb() if line and not line.startswith("#")][:60]
        renamed = ["read:%d/abc\t%s" % (i, line.split("\t", 1)[1]) for i, line in enumerate(lines)]
        fold = lambda pairs: [-(len(a) + len(b)) / 4.0 for a, b in pairs]  # noqa: E731
        with tempfile.TemporaryDirectory() as tmp:
            outs = []
            for name, body in (("a", lines), ("b", renamed)):
                src, dst = Path(tmp) / (name + ".tsv"), Path(tmp) / (name + ".out")
                src.write_text("".join(line + "\n" for line in body))
                energy.add_line_energies_file(src, dst, reference, fold, chunk=7)
                outs.append([line.split("\t")[2] for line in dst.read_text().splitlines()])
        self.assertEqual(outs[0], outs[1])
        self.assertTrue(all(value != "." for value in outs[0]), outs[0][:5])

    def test_each_distinct_arm_pair_is_folded_once(self):
        reference = list(inputs.iter_lines(ROOT / "data/Zika_18S_formatted.fasta"))
        lines = [line for line in self._hyb() if line and not line.startswith("#")][:40]
        # every hybrid three times under other names, spread over chunks
        body = ["r%d_%d\t%s" % (k, i, line.split("\t", 1)[1]) for k in range(3) for i, line in enumerate(lines)]
        calls = []

        def fold(pairs):  # order-sensitive, so a value given to the wrong pair shows
            calls.extend(pairs)
            return [-(len(a) * 7 + len(b) + sum(map(ord, a[:3]))) / 8.0 for a, b in pairs]

        table = energy.reference_table(reference)
        pairs = [(p[1], p[2]) for p in (energy.bit_pair(line, table) for line in body) if p]
        self.assertEqual(len(pairs), len(body))
        expected = ["%.2f" % value for value in fold(pairs)]
        with tempfile.TemporaryDirectory() as tmp:
            src = Path(tmp) / "in.tsv"
            src.write_text("".join(line + "\n" for line in body))
            for limit in (energy._FOLD_CACHE_LIMIT, 30):  # 30: the cache is cleared mid-file
                calls.clear()
                dst = Path(tmp) / ("out%d.tsv" % limit)
                with mock.patch.object(energy, "_FOLD_CACHE_LIMIT", limit):
                    energy.add_line_energies_file(src, dst, reference, fold, chunk=17)
                self.assertEqual([line.split("\t")[2] for line in dst.read_text().splitlines()], expected)
                if limit > len(body):
                    self.assertEqual(sorted(calls), sorted(set(pairs)))

    def test_missing_vienna_stops_before_mapping(self):
        from unittest import mock
        with tempfile.TemporaryDirectory() as tmp, mock.patch.dict(sys.modules, {"RNA": None}), \
                mock.patch.object(energy.shutil, "which", lambda name: None):
            path = Path(tmp) / "in.sam"
            sample_sam = (TESTDATA_SAM.read_text()[:20000] if HAS_TESTDATA_SAM
                          else "@SQ\tSN:toy\tLN:160\nread_1\t0\ttoy\t1\t60\t20M\t*\t0\t0\t" + "ACGT" * 5 + "\t*\n")
            path.write_text(sample_sam)
            with self.assertRaises(energy.EnergyUnavailable) as caught:
                sam2hyb(path, ROOT / "data/Zika_18S_formatted.fasta", Path(tmp) / "out/x", Options(energy=True))
            self.assertIn("RNAduplex", str(caught.exception))
            self.assertFalse((Path(tmp) / "out/x.work").exists() and any((Path(tmp) / "out/x.work").iterdir()))

    @unittest.skipUnless(_has_viennarna(), "ViennaRNA Python package not installed")
    def test_rnaduplex_values(self):
        pairs = [("GGGAAACCCUUUGGG", "CCCAAAGGGUUUCCC"), ("AAAAAAAA", "AAAAAAAA"), ("", "ACGU"),
                 ("GCGCGCATAT", "ATATGCGCGC")]
        values = energy.duplex_folder(1)(pairs)
        self.assertAlmostEqual(values[0], -28.1, places=1)
        self.assertIsNone(values[1])  # no pair (RNAduplex: ".&.", 100000)
        self.assertIsNone(values[2])  # empty arm: not folded
        self.assertAlmostEqual(values[3], -16.0, places=1)  # T read as U
        many = [(a, b) for a, b in pairs if a] * 300
        self.assertEqual(energy.duplex_folder(4)(many), energy.duplex_folder(1)(many))

    @unittest.skipUnless(_has_viennarna() and shutil.which("RNAduplex"), "needs ViennaRNA and the RNAduplex program")
    def test_rnaduplex_program_matches_the_module(self):
        pairs = [("GGGAAACCCUUUGGG", "CCCAAAGGGUUUCCC"), ("AAAAAAAA", "AAAAAAAA"), ("", "ACGU"),
                 ("GCGCGCATAT", "ATATGCGCGC")]
        self.assertEqual(energy._duplex_cli_chunk(shutil.which("RNAduplex"), pairs), energy.duplex_folder(1)(pairs))

    def test_unknown_engine_is_refused(self):
        with self.assertRaises(ValueError):
            energy.engine_folder("mfold")


def _fake_duplex_folder(workers=None):
    """Stand-in for RNAduplex in the run tests: dG = -(len(a) + len(b)) / 4."""
    return lambda pairs: [-(len(a) + len(b)) / 4.0 for a, b in pairs]


def _no_duplex_folder(workers=None):
    raise energy.EnergyUnavailable("the dG column needs the ViennaRNA Python package or RNAduplex on PATH")


class EnergyBackendTest(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.base = Path(tmp.name)
        self.ref = self.base / "reference.fa"
        self.ref.write_text(">toy\n" + "ACGT" * 40 + "\n")
        self.sam = self.base / "reads.sam"
        read = "ACGT" * 10
        self.sam.write_text("@SQ\tSN:toy\tLN:160\n"
                            f"read_1\t0\ttoy\t1\t60\t20M20S\t*\t0\t0\t{read}\t*\tAS:i:40\tNM:i:0\n"
                            f"read_1\t256\ttoy\t81\t60\t20S20M\t*\t0\t0\t{read}\t*\tAS:i:40\tNM:i:0\n")

    def test_sam_header_tags_are_order_independent(self):
        body = self.sam.read_text().splitlines()[1:]
        expected = run(self.sam, self.ref, self.base / "baseline").hyb.read_bytes()
        blast_expected = list(_sam2blast(self.sam.read_text().splitlines()))
        for header in ("@SQ\tSN:toy\tLN:160\tUR:file:ref.fa", "@SQ\tLN:160\tSN:toy",
                       "@SQ\tSN:toy\tUR:file:LN:999\tLN:160"):
            with self.subTest(header=header):
                lines = [header, *body]
                self.sam.write_text("\n".join(lines) + "\n")
                result = run(self.sam, self.ref, self.base / "tags", Options(resume=False))
                self.assertEqual(result.hyb.read_bytes(), expected)
                self.assertEqual(list(_sam2blast(lines)), blast_expected)

    def test_read_names_with_underscores_keep_the_suffix_count(self):
        original = self.sam.read_text()
        for name in ("read_7", "sample_read_7", "sample_2_7"):
            with self.subTest(name=name):
                self.sam.write_text(original.replace("read_1", name))
                result = run(self.sam, self.ref, self.base / name)
                self.assertEqual(result.hyb.read_text().split("\t")[0], name)
                self.assertEqual(result.stats.read_text(), "type1:type2\tcollapsed\tall\ntoy:toy\t1\t7\n")

    def test_counts_mapped_single_and_chimeric_reads(self):
        from hyb2pipe import pipeline as pipeline_module

        # In raw reads: 1_5 is unmapped, 2_3 has one hit, 3_7 two (a hybrid),
        # and once_1 has a single hit.
        read = "ACGT" * 10
        self.sam.write_text("@SQ\tSN:toy\tLN:160\n"
                            f"1_5\t4\t*\t0\t0\t*\t*\t0\t0\t{read}\t*\n"
                            f"2_3\t0\ttoy\t1\t60\t40M\t*\t0\t0\t{read}\t*\tAS:i:40\tNM:i:0\n"
                            f"3_7\t0\ttoy\t1\t60\t20M20S\t*\t0\t0\t{read}\t*\tAS:i:20\tNM:i:0\n"
                            f"3_7\t256\ttoy\t81\t60\t20S20M\t*\t0\t0\t{read}\t*\tAS:i:20\tNM:i:0\n"
                            f"once_1\t0\ttoy\t41\t60\t40M\t*\t0\t0\t{read}\t*\tAS:i:40\tNM:i:0\n")
        expected = {"mapped_reads": 3 + 7 + 1, "single_reads": 3 + 1, "chimeric_reads": 7}
        with mock.patch("sys.stderr", io.StringIO()):
            fresh = run(self.sam, self.ref, self.base / "fresh")
            again = run(self.sam, self.ref, self.base / "fresh")  # from the finished checkpoint
            # without sam_filt the scan itself skips the unmapped record
            raw = sam2hyb(self.sam, self.ref, self.base / "raw")
            with mock.patch.object(pipeline_module, "_annotate", side_effect=KeyboardInterrupt):
                with self.assertRaises(KeyboardInterrupt):
                    run(self.sam, self.ref, self.base / "resumed")
            resumed = run(self.sam, self.ref, self.base / "resumed")
        self.assertEqual(fresh.counts["hybrids"], 1)
        for result in (fresh, again, raw, resumed):
            self.assertEqual({key: result.counts.get(key) for key in expected}, expected)

    def test_later_invalid_sam_name_is_rejected(self):
        original = self.sam.read_text()
        for name in ("once", "read_0"):
            self.sam.write_text(original.replace("read_1\t256", name + "\t256"))
            for process in (run, sam2hyb):
                with self.subTest(name=name, process=process), self.assertRaisesRegex(ValueError, name):
                    process(self.sam, self.ref, self.base / "invalid")

    def test_resume_checks_retained_sam_after_cleanup(self):
        from hyb2pipe import energy_stage_pending

        for mode in ("plain", "gz"):
            out = self.base / mode
            options = Options(keep_sam=mode, energy=True, tmp_dir=self.base / "work")
            with self.subTest(mode=mode), mock.patch.object(energy, "engine_folder", return_value=_fake_duplex_folder()):
                first = run(self.sam, self.ref, out, options)
                stages = []
                hit = run(self.sam, self.ref, out, options, progress=lambda stage, detail: stages.append(stage))
                self.assertNotIn("blast", stages)
                self.assertEqual(hit.sam, first.sam)
                unpack = gzip.decompress if mode == "gz" else bytes
                expected = unpack(first.sam.read_bytes())
                for missing in (True, False):
                    if missing:
                        first.sam.unlink()
                    else:
                        first.sam.write_bytes(b"!" * first.sam.stat().st_size)
                    self.assertTrue(energy_stage_pending(self.sam, self.ref, out, options))
                    repaired = run(self.sam, self.ref, out, options)
                    self.assertEqual(repaired.sam, first.sam)
                    self.assertEqual(unpack(repaired.sam.read_bytes()), expected)

    def test_resume_checks_content_and_requires_digests(self):
        out = self.base / "content"
        result = run(self.sam, self.ref, out)
        for path in (result.hyb, result.stats):
            expected = path.read_bytes()
            path.write_bytes(b"!" * len(expected))
            run(self.sam, self.ref, out)
            self.assertEqual(path.read_bytes(), expected)
        for path, before, after in ((self.sam, b"read_1", b"read_2"), (self.ref, b"ACGT", b"TGCA")):
            stat = path.stat()
            path.write_bytes(path.read_bytes().replace(before, after))
            os.utime(path, ns=(stat.st_atime_ns, stat.st_mtime_ns))
            stages = []
            result = run(self.sam, self.ref, out, progress=lambda stage, detail: stages.append(stage))
            self.assertIn("blast", stages)
            self.assertEqual(result.counts["mapped_reads"], 2)
        checkpoint = out.with_suffix(".checkpoint.json")
        for legacy in ("input", "output"):
            data = json.loads(checkpoint.read_text())
            item = data["input"] if legacy == "input" else data["stages"]["annotate"]["outputs"][0]
            del item["sha256"]
            checkpoint.write_text(json.dumps(data))
            stages = []
            run(self.sam, self.ref, out, progress=lambda stage, detail: stages.append(stage))
            self.assertIn("annotate", stages)

    def test_resume_rebuilds_missing_energy_inputs(self):
        from hyb2pipe import pipeline as pipeline_module

        for engine in energy.ENGINES:
            options = Options(energy=True, threads=1, energy_engine=engine)
            with mock.patch.object(energy, "engine_folder", return_value=_fake_duplex_folder()):
                fresh = run(self.sam, self.ref, self.base / (engine + "-fresh"), options)
                expected = [path.read_bytes() for path in (fresh.hyb, fresh.homodimers, fresh.stats)]
                for loss in ("hyb", "stats", "energy"):
                    with self.subTest(engine=engine, loss=loss):
                        out = self.base / (engine + "-" + loss)
                        if loss == "energy":
                            with mock.patch.object(pipeline_module, "_annotate", side_effect=KeyboardInterrupt):
                                with self.assertRaises(KeyboardInterrupt):
                                    run(self.sam, self.ref, out, options)
                            (Path(str(out) + ".work") / "energy.tsv").unlink()
                        else:
                            first = run(self.sam, self.ref, out, options)
                            if loss == "hyb":
                                first.hyb.unlink()
                            else:
                                first.stats.write_text("truncated\n")
                        resumed = run(self.sam, self.ref, out, options)
                        self.assertEqual([path.read_bytes() for path in (resumed.hyb, resumed.homodimers, resumed.stats)], expected)
                        self.assertEqual(resumed.counts, fresh.counts)
                        self.assertTrue(resumed.energy_ran)

    def test_original_positional_options_work_through_sam2hyb(self):
        args = (0.1, 4, 10, True, 2, "plain", self.base / "work", 8, False)
        options = Options(*args)
        self.assertEqual((options.blast_threshold, options.max_overlap, options.max_hits, options.energy,
                          options.threads, options.keep_sam, options.tmp_dir, options.memory_mb, options.resume), args)
        self.assertEqual(options.energy_engine, "rnaduplex")
        self.assertEqual(Options(*args, energy_engine="rnacofold").energy_engine, "rnacofold")
        with mock.patch.object(energy, "duplex_folder", side_effect=_fake_duplex_folder) as select:
            result = sam2hyb(self.sam, self.ref, self.base / "legacy", options)
        select.assert_called_once_with(2)
        self.assertEqual(result.counts["hybrids"], 1)

    @unittest.skipUnless(_has_viennarna(), "ViennaRNA Python package not installed")
    def test_cli_cofold_and_default_duplex_keep_each_rows_energy_on_run_and_resume(self):
        from contextlib import redirect_stdout, redirect_stderr
        from hyb2pipe.__main__ import main

        # The first pair folds only within an arm. The two read IDs share a
        # legacy energy key but their own arm pairs have different energies.
        one, two = "GGGGAAAACCCC", "AAAAAAAAAAAA"
        three, four = "GGGAAACCCTTTGGG", "CCCAAAGGGTTTCCC"
        self.ref.write_text(">toy\n" + one + two + three + four + "\n")
        body = []
        for name, a, b, start in (("lane_1", one, two, 1), ("lane_1_second_1", three, four, 25)):
            for flag, pos, cigar in ((0, start, f"{len(a)}M{len(b)}S"),
                                     (256, start + len(a), f"{len(a)}S{len(b)}M")):
                body.append(f"{name}\t{flag}\ttoy\t{pos}\t60\t{cigar}\t*\t0\t0\t{a+b}\t*\tAS:i:40\tNM:i:0")
        self.sam.write_text("@SQ\tSN:toy\tLN:54\n" + "\n".join(body) + "\n")
        out = self.base / "default"
        args = ["-i", str(self.sam), "-d", str(self.ref), "-o", str(out), "-e", "1", "-p", "1",
                "--energy-engine", "rnacofold"]
        with redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
            self.assertEqual(main(args), 0)
        hyb = out.with_suffix(".hyb")
        rows = [line.split("\t") for line in hyb.read_text().splitlines()]
        self.assertEqual({row[0]: row[2] for row in rows}, {"lane_1": "-5.40", "lane_1_second_1": "-28.10"})
        checkpoint = out.with_suffix(".checkpoint.json")
        saved = json.loads(checkpoint.read_text())
        self.assertEqual(saved["stages"]["energy"]["provenance"]["engine"], "rnacofold")
        expected = hyb.read_bytes()
        with mock.patch.object(energy, "engine_folder", side_effect=AssertionError("recomputed on resume")), \
                redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
            self.assertEqual(main(args), 0)
        self.assertEqual(hyb.read_bytes(), expected)
        # A pre-migration checkpoint cannot reuse its old read-ID assignment.
        del saved["energy_key"]["assignment"]
        checkpoint.write_text(json.dumps(saved))
        hyb.write_bytes(expected.replace(b"-5.40", b"-9.99"))
        with redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
            self.assertEqual(main(args), 0)
        self.assertEqual(hyb.read_bytes(), expected)

        # Omitting the engine now recomputes only energy/annotation with
        # RNAduplex. The hairpin-only row has no intermolecular duplex.
        cofold_checkpoint = json.loads(checkpoint.read_text())
        default_args = args[:-2]
        with redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
            self.assertEqual(main(default_args), 0)
        duplex_rows = [line.split("\t") for line in hyb.read_text().splitlines()]
        self.assertEqual({row[0]: row[2] for row in duplex_rows}, {"lane_1": ".", "lane_1_second_1": "-28.10"})
        self.assertEqual([row[:2] + row[3:] for row in duplex_rows], [row[:2] + row[3:] for row in rows])
        saved = json.loads(checkpoint.read_text())
        self.assertEqual(saved["stages"]["energy"]["provenance"]["engine"], "rnaduplex")
        for stage, record in cofold_checkpoint["stages"].items():
            if stage not in ("energy", "annotate"):
                self.assertEqual(saved["stages"][stage], record)
        expected = hyb.read_bytes()
        with mock.patch.object(energy, "engine_folder", side_effect=AssertionError("recomputed on resume")), \
                redirect_stdout(io.StringIO()), redirect_stderr(io.StringIO()):
            self.assertEqual(main(default_args), 0)
        self.assertEqual(hyb.read_bytes(), expected)

    def test_cli_run_and_resume_keep_the_selected_program_and_version(self):
        for engine, program in (("rnaduplex", "RNAduplex"), ("rnacofold", "RNAcofold")):
            with self.subTest(engine=engine):
                executable = str(self.base / program)
                options = Options(energy=True, threads=1, energy_engine=engine)
                out = self.base / engine
                checkpoint = Path(str(out) + ".checkpoint.json")

                def invoke(args, **kwargs):
                    self.assertEqual(args[0], executable)
                    if args[1:] == ["--version"]:
                        return subprocess.CompletedProcess(args, 0, program + " 2.7.3-test\n")
                    self.assertIn("--noconv", args)
                    self.assertIn("ACG", kwargs["input"])
                    return subprocess.CompletedProcess(args, 0, "((((&)))) (-3.50)\n")

                with mock.patch.dict(sys.modules, {"RNA": None}), \
                        mock.patch.object(energy.shutil, "which", return_value=executable) as which, \
                        mock.patch.object(energy.subprocess, "run", side_effect=invoke) as command:
                    result = run(self.sam, self.ref, out, options)
                which.assert_called_once_with(program)
                self.assertEqual(result.hyb.read_text().split("\t")[2], "-3.50")
                self.assertEqual(result.energy["engine"], engine)
                self.assertEqual(result.energy["executable"], executable)
                self.assertEqual(result.energy["version"], "2.7.3-test")
                self.assertEqual(command.call_count, 2)  # the version and the actual fold
                saved = json.loads(checkpoint.read_text())
                self.assertEqual(saved["stages"]["energy"]["provenance"], result.energy)
                with mock.patch.object(energy, "engine_folder", side_effect=AssertionError("selected on resume")), \
                        mock.patch.object(energy, "provenance", side_effect=AssertionError("probed on resume")):
                    resumed = run(self.sam, self.ref, out, options)
                    self.assertFalse(resumed.energy_ran)
                    self.assertEqual(resumed.energy, result.energy)
                    del saved["stages"]["energy"]["provenance"]
                    checkpoint.write_text(json.dumps(saved))
                    legacy = run(self.sam, self.ref, out, options)
                self.assertEqual(legacy.energy["engine"], engine)
                self.assertIsNone(legacy.energy["version"])
                self.assertIsNone(legacy.energy["executable"])


class DuplexRunTest(unittest.TestCase):
    """Result.energy and resuming across energy settings."""

    def test_provenance(self):
        record = energy.provenance("rnaduplex")
        self.assertEqual(record["engine"], "rnaduplex")
        self.assertEqual(record["program"], "ViennaRNA RNAduplex")
        if _has_viennarna():
            import RNA
            self.assertEqual(record["version"], RNA.__version__)

    @unittest.skipUnless(HAS_TESTDATA_SAM, "data/testData.sam fixture not present")
    def test_energy_settings_resume_earlier_stages(self):
        from unittest import mock
        from hyb2pipe import pipeline as pipeline_module
        sam_in, ref = ROOT / "data/testData.sam", ROOT / "data/Zika_18S_formatted.fasta"
        with tempfile.TemporaryDirectory() as tmp, mock.patch.object(energy, "duplex_folder", _fake_duplex_folder):
            on = Options(energy=True, energy_engine="rnaduplex")
            fresh = run(sam_in, ref, Path(tmp) / "fresh/x", on)
            expected = energy.provenance("rnaduplex")
            self.assertEqual(fresh.energy, expected)
            dg = [line.split("\t")[2] for line in fresh.hyb.read_text().splitlines() if not line.startswith("#")]
            self.assertTrue(dg and all(value.startswith("-") for value in dg), dg[:5])

            # an energy=False run interrupted in its last stage, its checkpoint
            # rewritten in the format from before energy_key
            out = Path(tmp) / "out/x"
            with mock.patch.object(pipeline_module, "_annotate", side_effect=KeyboardInterrupt):
                with self.assertRaises(KeyboardInterrupt):
                    run(sam_in, ref, out)
            ck_path = Path(str(out) + ".checkpoint.json")
            old = json.loads(ck_path.read_text())
            del old["energy_key"]
            old["options"]["energy"] = False
            ck_path.write_text(json.dumps(old))
            stages = []
            resumed = run(sam_in, ref, out, on, progress=lambda stage, detail: stages.append(stage))
            self.assertEqual(stages, ["energy", "annotate", "done"])
            self.assertEqual(resumed.hyb.read_bytes(), fresh.hyb.read_bytes())
            self.assertEqual(resumed.counts, fresh.counts)
            self.assertEqual(resumed.energy, expected)
            # a finished run reports the recorded provenance
            stages = []
            again = run(sam_in, ref, out, on, progress=lambda stage, detail: stages.append(stage))
            self.assertEqual(stages, ["done"])
            self.assertEqual(again.energy, expected)
            # energy off again: the work files are gone, so it reruns from the start
            stages = []
            off = run(sam_in, ref, out, progress=lambda stage, detail: stages.append(stage))
            self.assertIn("blast", stages)
            self.assertIsNone(off.energy)
            self.assertEqual(off.hyb.read_bytes(), (HERE / "golden/testData.hyb").read_bytes())

            # a changed option other than energy still restarts
            out2 = Path(tmp) / "out2/x"
            with mock.patch.object(pipeline_module, "_annotate", side_effect=KeyboardInterrupt):
                with self.assertRaises(KeyboardInterrupt):
                    run(sam_in, ref, out2)
            stages = []
            run(sam_in, ref, out2, Options(energy=True, max_hits=9, energy_engine="rnaduplex"), progress=lambda stage, detail: stages.append(stage))
            self.assertIn("blast", stages)
            self.assertIn("hybrids", stages)

    @unittest.skipUnless(HAS_TESTDATA_SAM, "data/testData.sam fixture not present")
    def test_resume_past_energy_needs_no_vienna(self):
        from unittest import mock
        from hyb2pipe import energy_stage_pending
        from hyb2pipe import pipeline as pipeline_module
        sam_in, ref = ROOT / "data/testData.sam", ROOT / "data/Zika_18S_formatted.fasta"
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "out/x"
            on = Options(energy=True, energy_engine="rnaduplex")
            self.assertTrue(energy_stage_pending(sam_in, ref, out, on))
            self.assertFalse(energy_stage_pending(sam_in, ref, out, Options()))
            # the energy stage finishes, then the run is interrupted in annotate
            with mock.patch.object(energy, "duplex_folder", _fake_duplex_folder), \
                    mock.patch.object(pipeline_module, "_annotate", side_effect=KeyboardInterrupt):
                with self.assertRaises(KeyboardInterrupt):
                    run(sam_in, ref, out, on)
            self.assertFalse(energy_stage_pending(sam_in, ref, out, on))
            self.assertTrue(energy_stage_pending(sam_in, ref, out, Options(energy=True, resume=False, energy_engine="rnaduplex")))
            self.assertTrue(energy_stage_pending(sam_in, ref, out, Options(energy=True, energy_engine="rnacofold")))
            self.assertTrue(energy_stage_pending(sam_in, ref, out, Options(energy=True, max_hits=9, energy_engine="rnaduplex")))
            expected = energy.provenance("rnaduplex")
            with mock.patch.object(energy, "duplex_folder", _no_duplex_folder):
                stages = []
                resumed = run(sam_in, ref, out, on, progress=lambda stage, detail: stages.append(stage))
                self.assertEqual(stages, ["annotate", "done"])
                self.assertEqual(resumed.energy, expected)  # the recorded provenance
                self.assertFalse(resumed.energy_ran)
                again = run(sam_in, ref, out, on)
                self.assertEqual(again.energy, expected)
                self.assertFalse(again.energy_ran)
                self.assertFalse(energy_stage_pending(sam_in, ref, out, on))
            dg = [line.split("\t")[2] for line in resumed.hyb.read_text().splitlines() if not line.startswith("#")]
            self.assertTrue(dg and all(value.startswith("-") for value in dg), dg[:5])

            # a fresh run without a dG engine still stops before mapping
            fresh = Path(tmp) / "fresh/x"
            stages = []
            with mock.patch.object(energy, "duplex_folder", _no_duplex_folder):
                with self.assertRaises(energy.EnergyUnavailable):
                    run(sam_in, ref, fresh, on, progress=lambda stage, detail: stages.append(stage))
            self.assertFalse(set(stages) & {"map", "blast", "hybrids", "energy", "annotate"}, stages)
            self.assertFalse(Path(str(fresh) + ".work").exists())
            with mock.patch.object(energy, "duplex_folder", _fake_duplex_folder):
                ran = run(sam_in, ref, fresh, on)
            self.assertTrue(ran.energy_ran)


class StreamingTest(unittest.TestCase):
    """The bounded-memory stages against the in-memory ports, with tiny
    memory budgets so every external sort spills to disk."""

    @classmethod
    def setUpClass(cls):
        cls.filtered = list(sam.sam_filt(inputs.iter_lines(TESTDATA_SAM))) if HAS_TESTDATA_SAM else None
        cls.reference = list(inputs.iter_lines(ROOT / "data/Zika_18S_formatted.fasta"))

    def _compare(self, lines, options=Options(), folder=None):
        from unittest import mock
        expected = _legacy_sam2hyb(lines, self.reference, options, folder)
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "in.sam"
            path.write_text("".join(line + "\n" for line in lines))
            with mock.patch.object(energy, "default_folder", lambda workers=None: folder):
                result = sam2hyb(path, ROOT / "data/Zika_18S_formatted.fasta", Path(tmp) / "out/x", options)
            got = [p.read_text().splitlines() for p in (result.hyb, result.homodimers, result.stats)]
        self.assertEqual(got[0], expected[0])
        self.assertEqual(got[1], expected[1])
        self.assertEqual(got[2], expected[2])
        return result

    @unittest.skipUnless(HAS_TESTDATA_SAM, "data/testData.sam fixture not present")
    def test_reads_out_of_order(self):
        # interleave blocks so reads reappear after their hybrids were called
        body = [line for line in self.filtered if not line.startswith("@")]
        header = [line for line in self.filtered if line.startswith("@")]
        blocks = [body[i:i + 5] for i in range(0, len(body), 5)]
        shuffled = header + [line for pair in zip(blocks[::2], blocks[1::2] + [[]]) for block in pair for line in block[::-1]]
        self._compare(shuffled[:40000], Options(memory_mb=1))

    @unittest.skipUnless(HAS_TESTDATA_SAM, "data/testData.sam fixture not present")
    def test_energy_in_chunks_with_repeated_ids(self):
        body = [line for line in self.filtered if not line.startswith("@")][:30000]
        header = [line for line in self.filtered if line.startswith("@")]
        # the same reads twice, far apart: repeated read IDs reach the energy step
        result = self._compare(header + body + body[:8000], Options(memory_mb=1, energy=True, energy_engine="rnacofold"), _fake_folder)
        self.assertGreater(result.counts["hybrids"], 0)

    def test_collapse_file_matches_collapse(self):
        import random
        rng = random.Random(1)
        with tempfile.TemporaryDirectory() as tmp:
            for trial in range(200):
                blast_like = trial % 2 == 1
                lines = []
                for _ in range(rng.randint(0, 60)):
                    read = "r%d_%d" % (rng.randint(1, 8), rng.randint(1, 3))
                    seq = "".join(rng.choice("AC") for _ in range(rng.randint(1, 4)))
                    if blast_like:
                        lines.append("\t".join([read, rng.choice("gh"), "99", "1", "0", "0", "1", "5", str(rng.randint(1, 9)),
                                                "9", "1e-%d" % rng.randint(1, 3), "20.0", seq]))
                    else:
                        lines.append("\t".join([read, seq, ".", "g", str(rng.randint(1, 3)), "5", "", ""]))
                field, key = (13, collapse.blast_key) if blast_like else (2, collapse.hyb_key)
                src, dst = Path(tmp) / "in", Path(tmp) / "out"
                src.write_text("".join(line + "\n" for line in lines))
                collapse._collapse_file(src, dst, field, key, Path(tmp), 0.0005)
                self.assertEqual(dst.read_text().splitlines(), collapse._collapse(lines, field, key), trial)

    def test_fastq_collapse_spills_identically(self):
        import random
        rng = random.Random(2)
        with tempfile.TemporaryDirectory() as tmp:
            for trial in range(60):
                barcoded = trial % 3 == 0
                lines = []
                for i in range(rng.randint(0, 300)):
                    name = "@r%d" % i + ("_%s" % rng.choice(["AAC", "GT", "T"]) if barcoded else " x  y")
                    lines += [name, rng.choice(["", "#x", ">zz", "A", "AC", "ACG", "CA", "GG", "T"]), "+", "II"]
                    if rng.random() < 0.05:
                        lines.append("junk")
                if rng.random() < 0.2:
                    lines = lines[:-rng.randint(1, 3)]
                src, out = Path(tmp) / "a.fastq", Path(tmp) / "o.fa"
                src.write_text("".join(line + "\n" for line in lines))
                inputs.collapse_fastq(src, out, Path(tmp), memory_mb=0.0002 if trial % 2 else 100, workers=1)
                self.assertEqual(out.read_text().splitlines(), _collapse_reads(_fastq_to_rows(lines)), trial)

    def test_external_sort_merges_runs(self):
        import random
        rng = random.Random(3)
        records = ["".join(rng.choice("ab\0c") for _ in range(rng.randint(0, 6))) for _ in range(5000)]
        with tempfile.TemporaryDirectory() as tmp:
            self.assertEqual(list(extsort.sort_records(iter(records), Path(tmp), 0.001)), sorted(records))

    @unittest.skipUnless(HAS_TESTDATA_SAM, "data/testData.sam fixture not present")
    def test_resume_skips_finished_stages(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "out/testData"
            first = run(ROOT / "data/testData.sam", ROOT / "data/Zika_18S_formatted.fasta", out)
            checkpoint = json.loads(Path(str(out) + ".checkpoint.json").read_text())
            self.assertTrue(all(stage["done"] for stage in checkpoint["stages"].values()))
            self.assertFalse(Path(str(out) + ".work").exists())
            stages = []
            again = run(ROOT / "data/testData.sam", ROOT / "data/Zika_18S_formatted.fasta", out,
                        progress=lambda stage, detail: stages.append(stage))
            self.assertEqual(stages, ["done"])
            self.assertEqual(again.counts, first.counts)
            # a run interrupted in the last stage continues there
            from unittest import mock
            from hyb2pipe import pipeline as pipeline_module
            out2 = Path(tmp) / "out2/testData"
            with mock.patch.object(pipeline_module, "_annotate", side_effect=KeyboardInterrupt):
                with self.assertRaises(KeyboardInterrupt):
                    run(ROOT / "data/testData.sam", ROOT / "data/Zika_18S_formatted.fasta", out2)
            stages = []
            resumed = run(ROOT / "data/testData.sam", ROOT / "data/Zika_18S_formatted.fasta", out2,
                          progress=lambda stage, detail: stages.append(stage))
            self.assertEqual(stages, ["annotate", "done"])
            self.assertEqual(resumed.hyb.read_bytes(), (HERE / "golden/testData.hyb").read_bytes())
            self.assertEqual(resumed.counts, first.counts)
            # changed options invalidate the checkpoint
            stages = []
            run(ROOT / "data/testData.sam", ROOT / "data/Zika_18S_formatted.fasta", out, Options(max_hits=9),
                progress=lambda stage, detail: stages.append(stage))
            self.assertIn("blast", stages)

    @unittest.skipUnless(HAS_TESTDATA_SAM, "data/testData.sam fixture not present")
    def test_keep_sam_options(self):
        with tempfile.TemporaryDirectory() as tmp:
            none = run(ROOT / "data/testData.sam", ROOT / "data/Zika_18S_formatted.fasta", Path(tmp) / "a")
            self.assertIsNone(none.sam)
            plain = run(ROOT / "data/testData.sam", ROOT / "data/Zika_18S_formatted.fasta", Path(tmp) / "b",
                        Options(keep_sam="plain", tmp_dir=Path(tmp) / "t"))
            self.assertEqual(plain.sam.read_text().splitlines(), self.filtered)
            packed = run(ROOT / "data/testData.sam", ROOT / "data/Zika_18S_formatted.fasta", Path(tmp) / "c",
                         Options(keep_sam="gz"))
            import gzip
            self.assertEqual(gzip.decompress(packed.sam.read_bytes()), plain.sam.read_bytes())
            self.assertEqual(list((Path(tmp) / "t").iterdir()), [])


class Bowtie2StreamTest(unittest.TestCase):
    def test_killed_bowtie2_reports_exit_not_parse_error(self):
        # A real subprocess exits abruptly in the middle of its last record.
        child = r"import os; os.write(1, b'@HD\tVN:1.0\nread_1\t0\tgen'); os.kill(os.getpid(), 9)"
        with mock.patch.object(inputs, "_tool", return_value=sys.executable):
            stream = inputs.Bowtie2Stream(Path("r.fa"), Path("idx"), threads=1, options=["-c", child])
        self.addCleanup(stream.close)
        lines = []
        with self.assertRaises(subprocess.CalledProcessError) as error:
            lines.extend(stream)
        self.assertEqual(error.exception.returncode, 9 if os.name == "nt" else -9)
        self.assertEqual(lines, ["@HD\tVN:1.0"])


class CliTest(unittest.TestCase):
    def test_rejects_unknown_input_type(self):
        from hyb2pipe.__main__ import main
        with tempfile.TemporaryDirectory() as tmp:
            bad = Path(tmp) / "x.txt"
            bad.write_text("")
            self.assertEqual(main(["-i", str(bad), "-d", str(ROOT / "data/Zika_18S_formatted.fasta"), "-o", str(Path(tmp) / "o")]), 2)

    def _main(self, *args):
        from hyb2pipe.__main__ import main
        err = io.StringIO()
        with mock.patch.object(sys, "stderr", err), mock.patch.object(sys, "stdout", io.StringIO()):
            status = main([str(a) for a in args])
        return status, err.getvalue()

    def test_nonfinite_thresholds_fail_before_changing_outputs(self):
        from hyb2pipe.__main__ import main
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            reference, reads, output = base / "ref.fa", base / "reads.sam", base / "out"
            reference.write_text(">toy\n" + "ACGT" * 40 + "\n")
            sequence = "ACGT" * 10
            reads.write_text("@SQ\tSN:toy\tLN:160\n"
                             f"read_1\t0\ttoy\t1\t60\t20M20S\t*\t0\t0\t{sequence}\t*\tAS:i:40\tNM:i:0\n"
                             f"read_1\t256\ttoy\t81\t60\t20S20M\t*\t0\t0\t{sequence}\t*\tAS:i:40\tNM:i:0\n")
            args = ["-i", str(reads), "-d", str(reference), "-o", str(output), "-p", "1"]
            status, err = self._main(*args, "-v", "1e-1", "-m", "4e0")
            self.assertEqual(status, 0, err)
            self.assertEqual(len(output.with_suffix(".hyb").read_text().splitlines()), 1)
            before = {path: path.read_bytes() for path in base.rglob("*") if path.is_file()}

            for option in ("-v", "-m"):
                for value in ("nan", "inf", "-inf", "1e309"):
                    for json_progress in (False, True):
                        with self.subTest(option=option, value=value, json_progress=json_progress):
                            stdout, stderr = io.StringIO(), io.StringIO()
                            flags = ["--json-progress"] if json_progress else []
                            with mock.patch.object(sys, "stdout", stdout), mock.patch.object(sys, "stderr", stderr):
                                status = main([*args, option + "=" + value, *flags])
                            self.assertEqual(status, 2)
                            if json_progress:
                                message = json.loads(stdout.getvalue())
                                self.assertEqual(message["type"], "error")
                                detail = message["error"]
                                self.assertEqual(stderr.getvalue(), "")
                            else:
                                self.assertEqual(stdout.getvalue(), "")
                                detail = stderr.getvalue()
                            self.assertIn(option, detail)
                            self.assertIn("finite number", detail)
                            after = {path: path.read_bytes() for path in base.rglob("*") if path.is_file()}
                            self.assertEqual(after, before)

    def test_truncated_gzip_is_an_input_error(self):
        with tempfile.TemporaryDirectory() as tmp:
            packed = Path(tmp) / "reads.sam.gz"
            raw = (TESTDATA_SAM.read_bytes() if HAS_TESTDATA_SAM
                   else b"@SQ\tSN:toy\tLN:160\n" + b"".join(
                       f"read_{i}_1\t0\ttoy\t1\t60\t20M\t*\t0\t0\t{'ACGT' * 5}\t*\tAS:i:40\tNM:i:0\n".encode()
                       for i in range(1, 500)
                   ))
            compressed = gzip.compress(raw)
            packed.write_bytes(compressed[:min(5000, max(20, len(compressed) // 2))])
            status, err = self._main("-i", packed, "-d", ROOT / "data/Zika_18S_formatted.fasta", "-o", Path(tmp) / "o")
            self.assertEqual(status, 2)
            self.assertIn("error: %s: Compressed file ended" % packed, err)

    def test_warns_when_no_hybrids_are_found(self):
        with tempfile.TemporaryDirectory() as tmp:
            junk = Path(tmp) / "junk.sam"
            junk.write_text("not a sam\n")
            status, err = self._main("-i", junk, "-d", ROOT / "data/Zika_18S_formatted.fasta", "-o", Path(tmp) / "o")
            self.assertEqual(status, 0)
            self.assertIn("warning: no hybrids found in", err)

    @unittest.skipUnless(HAS_TESTDATA_SAM and energy._vienna_version(), "needs data/testData.sam and ViennaRNA")
    def test_warns_when_reference_lacks_a_gene_for_dg(self):
        with tempfile.TemporaryDirectory() as tmp:
            reads = Path(tmp) / "reads.sam"
            reads.write_text("".join((ROOT / "data/testData.sam").read_text().splitlines(keepends=True)[:4000]))
            full = ROOT / "data/Zika_18S_formatted.fasta"
            status, err = self._main("-i", reads, "-d", full, "-o", Path(tmp) / "a", "-e", 1)
            self.assertEqual((status, "warning" in err), (0, False))
            text = full.read_text()
            start = text.index(">18S_rRNA")
            no18s = Path(tmp) / "no18s.fasta"
            no18s.write_text(text[:start] + text[text.index(">", start + 1):])
            status, err = self._main("-i", reads, "-d", no18s, "-o", Path(tmp) / "b", "-e", 1)
            self.assertEqual(status, 0)
            rows = [line.split("\t") for line in (Path(tmp) / "b.hyb").read_text().splitlines()]
            missing = sum(1 for cols in rows if cols[2] == ".")
            self.assertGreater(missing, 0)
            self.assertIn("warning: %d of %d hybrids have no dG" % (missing, len(rows)), err)
            self.assertIn("These genes are not in the -d reference: 18S_rRNA.", err)

    def test_dg_warning_names_only_genes_missing_from_the_reference(self):
        from hyb2pipe.__main__ import _warnings
        with tempfile.TemporaryDirectory() as tmp:
            hyb = Path(tmp) / "x.hyb"
            row = ["r1_1", "AAAA", ".", "Zika_virusRNA", "1", "4", "1", "4", "1e-5", "18S_rRNA", "5", "8", "1", "4", "1e-5"]
            hyb.write_text("\t".join(row) + "\n" + "\t".join(["r2_1", "AAAA", "-5.00"] + row[3:]) + "\n")
            # both genes are in the reference the run used, whose IDs needed no
            # rewriting: a '.' there means no duplex, not a missing gene
            result = mock.Mock(hyb=hyb, counts={"hybrids": 2}, reference=ROOT / "data/Zika_18S_formatted.fasta")
            [message] = _warnings(result, True, Path("in.sam"))
            self.assertIn("1 of 2 hybrids have no dG", message)
            self.assertNotIn("not in the -d reference", message)
            self.assertIn("form no duplex", message)
            result.reference = Path(tmp) / "zika.fa"
            result.reference.write_text(">Zika_virusRNA\nACGU\n")
            [message] = _warnings(result, True, Path("in.sam"))
            self.assertIn("These genes are not in the -d reference: 18S_rRNA.", message)

    def test_dg_warning_reads_the_reference_only_when_a_dg_is_missing(self):
        from hyb2pipe.__main__ import _warnings
        with tempfile.TemporaryDirectory() as tmp:
            hyb = Path(tmp) / "ok.hyb"
            hyb.write_text("# header\n"
                           "r1_1\tAAAA\t-4.50\tGeneA\t1\t4\t1\t4\t1e-5\tGeneB\t5\t8\t1\t4\t1e-5\n"
                           "r2_1\tCCCC\t-6.10\tGeneA\t1\t4\t2\t5\t1e-5\tGeneA\t5\t8\t6\t9\t1e-5\n")
            result = mock.Mock(hyb=hyb, counts={"hybrids": 2}, reference=Path(tmp) / "does_not_exist.fasta")
            with mock.patch("hyb2pipe.inputs.iter_lines") as iter_lines, \
                    mock.patch("hyb2pipe.energy.reference_table") as reference_table:
                self.assertEqual(list(_warnings(result, True, Path("in.sam"))), [])
            iter_lines.assert_not_called()
            reference_table.assert_not_called()

    def test_integer_options_outside_their_range_exit_with_status_2(self):
        from hyb2pipe.__main__ import main
        base = ["-i", "reads.sam", "-d", "ref.fa", "-o", "out"]
        result = mock.Mock(hyb=Path("out.hyb"), homodimers=Path("out_homodimers.hyb"), stats=Path("out_stats.txt"),
                           sam=None, counts={"hybrids": 0})

        def accepted(*args):
            with mock.patch("hyb2pipe.__main__.run", return_value=result) as pipeline, \
                    mock.patch.object(sys, "stdout", io.StringIO()), mock.patch.object(sys, "stderr", io.StringIO()):
                self.assertEqual(main([*base, *args]), 0)
            return pipeline.call_args[0][3]

        defaults = accepted()
        self.assertEqual((defaults.threads, defaults.min_length, defaults.seed_length), (None, 18, 10))
        # both sides of every bound: --seed-length is Bowtie2's -L, which takes 4 to 31
        for option, field, rejected, allowed in (("--memory-mb", "memory_mb", ("-1", "0"), ("1",)),
                                                 ("-p", "threads", ("-1", "0"), ("1",)),
                                                 ("--min-length", "min_length", ("-1", "0"), ("1",)),
                                                 ("--seed-length", "seed_length", ("0", "3", "32"), ("4", "31"))):
            for value in allowed:
                with self.subTest(option=option, value=value):
                    self.assertEqual(getattr(accepted(option, value), field), int(value))
            for value in rejected:
                for json_progress in (False, True):
                    with self.subTest(option=option, value=value, json_progress=json_progress):
                        stdout, stderr = io.StringIO(), io.StringIO()
                        flags = ["--json-progress"] if json_progress else []
                        with mock.patch("hyb2pipe.__main__.run") as pipeline, mock.patch.object(sys, "stdout", stdout), \
                                mock.patch.object(sys, "stderr", stderr):
                            status = main([*base, option, value, *flags])
                        pipeline.assert_not_called()
                        self.assertEqual(status, 2)
                        if json_progress:
                            self.assertEqual(stderr.getvalue(), "")
                            detail = json.loads(stdout.getvalue())["error"]
                        else:
                            self.assertEqual(stdout.getvalue(), "")
                            detail = stderr.getvalue()
                        self.assertIn(option, detail)
                        self.assertIn("from 4 to 31" if option == "--seed-length" else "positive integer", detail)

    @unittest.skipUnless(HAS_TESTDATA_SAM, "data/testData.sam fixture not present")
    def test_scientific_blast_threshold(self):
        with tempfile.TemporaryDirectory() as tmp:
            out = Path(tmp) / "out"
            status, err = self._main("-i", ROOT / "data/testData.sam", "-d", ROOT / "data/Zika_18S_formatted.fasta",
                                     "-o", out, "-v", "1e-5")
            self.assertEqual(status, 0, err)
            self.assertEqual(len(Path(str(out) + ".hyb").read_text().splitlines()), 10013)  # 10411 with the default 0.1

    def test_paired_sam_records_are_an_error(self):
        read = "ACGT" * 10
        rows = ["@SQ\tSN:toy\tLN:160",
                f"read_1\t0\ttoy\t1\t60\t20M20S\t*\t0\t0\t{read}\t*\tAS:i:40\tNM:i:0",
                f"pair\t99\ttoy\t1\t60\t20M\t=\t81\t100\t{read[:20]}\t*\tAS:i:20\tNM:i:0"]
        message = ("sam_filt: SAM line 3 (read pair) has flag 99, which marks a paired-end read (0x1); "
                   "Hyb2 expects single-end reads, so map the reads as single-end")
        with self.assertRaises(ValueError) as caught:
            list(sam.sam_filt(rows, io.StringIO()))
        self.assertEqual(str(caught.exception), message)
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "paired.sam"
            path.write_text("\n".join(rows) + "\n")
            status, err = self._main("-i", path, "-d", ROOT / "data/Zika_18S_formatted.fasta", "-o", Path(tmp) / "py/out")
            self.assertEqual(status, 2)
            self.assertIn(message, err)
            self.assertFalse((Path(tmp) / "py/out.hyb").exists())

    def test_sam_read_names_without_a_count_or_starting_with_at_are_an_error(self):
        read = "ACGT" * 10
        hint = ("Give Hyb2 the reads instead (FASTA or FASTQ): it collapses identical reads and names them "
                "<rank>_<count> before mapping.")
        cases = {"read": 'read name "read" does not end in _<count> (as in 1_523), from which Hyb2 takes the number '
                         "of identical reads. " + hint,
                 "@read_2": 'read name "@read_2" starts with @, so its SAM lines read as header lines. ' + hint}
        with tempfile.TemporaryDirectory() as tmp:
            for number, (name, message) in enumerate(cases.items()):
                with self.subTest(name=name):
                    path = Path(tmp) / ("names%d.sam" % number)
                    path.write_text("@HD\tVN:1.0\n@SQ\tSN:toy\tLN:160\n@PG\tID:bowtie2\n@CO\tany text\n"
                                    "%s\t0\ttoy\t1\t60\t20M20S\t*\t0\t0\t%s\t*\tAS:i:40\tNM:i:0\n" % (name, read))
                    out = Path(tmp) / ("py%d" % number) / "out"
                    status, err = self._main("-i", path, "-d", ROOT / "data/Zika_18S_formatted.fasta", "-o", out)
                    self.assertEqual(status, 2)
                    self.assertIn(message, err)
                    self.assertFalse(Path(str(out) + ".hyb").exists())

    @unittest.skipUnless(HAS_TESTDATA_SAM and inputs._tool("bowtie2-align-s", "bowtie2") and inputs._tool("bowtie2-build-s", "bowtie2-build"), "needs data/testData.sam and Bowtie2")
    def test_fasta_reads_are_collapsed_and_counted_unless_already_collapsed(self):
        # Raw FASTA reads have no <rank>_<count> name, so they are collapsed and
        # renamed as FASTQ reads are; a read named >@... (as solexa2fasta.awk
        # wrote them) gives the same .hyb, and reads already named so are mapped
        # as they are.  Trimming is off, so cutadapt is not needed.
        rows = [line.split("\t") for line in inputs.iter_lines(ROOT / "data/testData.sam") if not line.startswith("@")]
        names, copies = [], {}
        for row in rows:
            if row[1] == "0" and row[0] not in names and len(names) < 1500:
                names.append(row[0])
                copies[row[9]] = 1 + len(copies) % 3
        raw = [(seq, copy) for copy in range(3) for seq, count in copies.items() if copy < count]
        texts = {"plain": "".join(">r%d.%d\n%s\n" % (i, copy, seq) for i, (seq, copy) in enumerate(raw)),
                 "at": "".join(">@r%d.%d extra\n%s\n" % (i, copy, seq) for i, (seq, copy) in enumerate(raw)),
                 "collapsed": "".join(">%s\n%s\n" % item for item in zip(names, copies))}
        outputs = {}
        with tempfile.TemporaryDirectory() as tmp:
            for label, text in texts.items():
                reads = Path(tmp) / (label + ".fasta")
                reads.write_text(text)
                result = run(reads, ROOT / "data/Zika_18S_formatted.fasta", Path(tmp) / label / "out",
                             Options(threads=2, adapter=None))
                outputs[label] = result.hyb.read_bytes()
        self.assertEqual(outputs["at"], outputs["plain"])
        counted = 0
        for row in outputs["plain"].decode().splitlines():
            name, seq = row.split("\t")[:2]
            self.assertRegex(name, r"^[0-9]+_[0-9]+$")
            if seq in copies:
                self.assertEqual(int(name.split("_")[1]), copies[seq], row)
                counted += 1
        self.assertGreater(counted, 100)
        kept = {row.split("\t")[0] for row in outputs["collapsed"].decode().splitlines()}
        self.assertGreater(len(kept), 100)
        self.assertLessEqual(kept, set(names))

    # trim_adapters runs the cutadapt package of this Python, else cutadapt on the PATH
    @unittest.skipUnless(HAS_TESTDATA_SAM and inputs._tool("bowtie2-align-s", "bowtie2") and inputs._tool("bowtie2-build-s", "bowtie2-build")
                         and (importlib.util.find_spec("cutadapt") or inputs._tool("cutadapt")), "needs data/testData.sam, Bowtie2 and cutadapt")
    def test_reads_are_adapter_trimmed_before_collapsing(self):
        # Reads ending in the 3' adapter give the same .hyb as the same reads
        # trimmed by hand and mapped without trimming; reads under 18 nt
        # without the adapter are dropped.
        adapter = inputs.MAPPING_DEFAULTS["adapter"]
        rows = [line.split("\t") for line in inputs.iter_lines(ROOT / "data/testData.sam") if not line.startswith("@")]
        reads = list(dict.fromkeys(row[9] for row in rows if row[1] == "0"))[:1500]
        raw = "".join(">r%d\n%s%s\n" % (i, seq, adapter) for i, seq in enumerate(reads))
        raw += ">short\nACGTACGTACGT%s\n" % adapter
        trimmed = "".join(">r%d\n%s\n" % (i, seq) for i, seq in enumerate(reads) if len(seq) >= 18)
        reference = ROOT / "data/Zika_18S_formatted.fasta"
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            (base / "raw.fasta").write_text(raw)
            (base / "trimmed.fasta").write_text(trimmed)
            expected = run(base / "trimmed.fasta", reference, base / "by_hand/out", Options(threads=2, adapter=None))
            result = run(base / "raw.fasta", reference, base / "py/out", Options(threads=2))
            self.assertGreater(expected.counts["hybrids"], 0)
            self.assertEqual(result.hyb.read_bytes(), expected.hyb.read_bytes())
            self.assertEqual(result.counts["reads"], len(reads))  # the short read is gone
            self.assertIn("Reads written (passing filters):", (base / "py/out.cutadapt.log").read_text())

    @unittest.skipUnless(HAS_TESTDATA_SAM and inputs._tool("bowtie2-align-s", "bowtie2") and inputs._tool("bowtie2-build-s", "bowtie2-build"), "needs data/testData.sam and Bowtie2")
    def test_fastq_path_maps_with_bowtie2(self):
        with tempfile.TemporaryDirectory() as tmp:
            reads = Path(tmp) / "reads.fastq"
            rows = [line.split("\t") for line in inputs.iter_lines(ROOT / "data/testData.sam") if not line.startswith("@")]
            seen, out = set(), []
            for row in rows:
                if row[1] == "0" and row[0] not in seen and len(seen) < 3000:
                    seen.add(row[0])
                    out += ["@" + row[0], row[9], "+", row[10]]
            reads.write_text("\n".join(out) + "\n")
            result = run(reads, ROOT / "data/Zika_18S_formatted.fasta", Path(tmp) / "fq", Options(threads=2))
            self.assertGreater(result.counts["hybrids"], 0)
            # the Bowtie2 index went with the work directory
            self.assertEqual(sorted(path.name for path in Path(tmp).iterdir()),
                             ["fq.checkpoint.json", "fq.cutadapt.log", "fq.hyb", "fq_homodimers.hyb",
                              "fq_hybrids.hyb_stats.txt", "reads.fastq"])
            # the same output with another reference maps against that reference, not the old index
            renamed = Path(tmp) / "renamed.fasta"
            names = {"Zika_virusRNA": "geneC_mRNA", "18S_rRNA": "geneD_rRNA", "PAX6_mRNA": "geneE_mRNA"}
            text = (ROOT / "data/Zika_18S_formatted.fasta").read_text()
            for old, new in names.items():
                text = text.replace(">" + old, ">" + new)
            renamed.write_text(text)
            again = run(reads, renamed, Path(tmp) / "fq", Options(threads=2))
            self.assertGreater(again.counts["hybrids"], 0)
            hyb = again.hyb.read_text()
            self.assertIn("geneD_rRNA", hyb)
            self.assertEqual([old for old in names if old in hyb], [])

    def test_bowtie2_index_is_tied_to_the_reference_and_never_partial(self):
        with tempfile.TemporaryDirectory() as tmp:
            calls = []

            def build(args, **kwargs):
                calls.append(args)
                Path(args[2] + ".1.bt2").write_text(Path(args[1]).read_text())
                if len(calls) == 3:
                    raise subprocess.CalledProcessError(1, args)

            ref, prefix = Path(tmp) / "ref.fa", Path(tmp) / "out.index"
            with mock.patch.object(inputs, "_tool", return_value="bowtie2-build"), \
                    mock.patch.object(inputs.subprocess, "run", side_effect=build):
                ref.write_text(">a\nACGU\n")
                inputs.bowtie2_index(ref, prefix)
                inputs.bowtie2_index(ref, prefix)
                self.assertEqual(len(calls), 1)  # same reference: reused
                ref.write_text(">c\nGGCC\n")
                inputs.bowtie2_index(ref, prefix)
                self.assertEqual(len(calls), 2)  # other reference: rebuilt
                self.assertEqual(Path(str(prefix) + ".1.bt2").read_text(), ">c\nGGCC\n")
                ref.write_text(">d\nUUUU\n")
                with self.assertRaises(subprocess.CalledProcessError):
                    inputs.bowtie2_index(ref, prefix)  # interrupted build
                inputs.bowtie2_index(ref, prefix)
                self.assertEqual(len(calls), 4)  # the interrupted build is not reused
                self.assertEqual(Path(str(prefix) + ".1.bt2").read_text(), ">d\nUUUU\n")


if __name__ == "__main__":
    unittest.main()
