import gzip
import json
import sys
import shutil
import os
import random
import tempfile
import unittest
from pathlib import Path
from unittest import mock

from desktop.runtime import detector
from desktop.runtime.bridge import handle
from desktop.runtime.project import new_project

ROOT = Path(__file__).resolve().parents[3]
GENE = "TEST_virusRNA"
# `RNAcofold --noconv --noPS` of ViennaRNA 2.7.2 (the pinned version) on
# _sequence(240, seed=3)[:60] & _sequence(120, seed=8)[49:110]: the
# structure, and its dG at 37 °C and at 30 °C (-T 30)
RNACOFOLD_CLI = (".....................(((((((((....(((......)))((((((((......&"
                 ".)))..)))))(((.(((..((.(((....))).))..))))))......)))))))))..", -33.90, -39.22)


def _module():
    from desktop.runtime.structure import load_cplfold_web
    return load_cplfold_web(ROOT)


def _sequence(length, seed=7):
    rng = random.Random(seed)
    return "".join(rng.choice("ACGU") for _ in range(length))


def _hyb_rows(length, count, seed=11, gene=GENE, other=None):
    rng = random.Random(seed)
    rows = []
    for k in range(count):
        a0 = rng.randint(1, length - 60)
        a1 = a0 + rng.randint(15, 40)
        b0 = rng.randint(1, length - 60)
        b1 = b0 + rng.randint(15, 40)
        g2 = other if (other and k % 5 == 0) else gene
        rows.append(f"{k}_1\tACGU\t.\t{gene}\t1\t20\t{a0}\t{a1}\t1e-5\t{g2}\t21\t40\t{b0}\t{b1}\t1e-5\t\t-10\tType_1\n")
    # a heavily duplicated block exercises weight-dependent truncation
    rows.extend([f"dup_1\tACGU\t.\t{gene}\t1\t20\t30\t55\t1e-5\t{gene}\t21\t40\t200\t226\t1e-5\t\t-10\tType_1\n"] * 400)
    return rows


class SparseBonusTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        try:
            cls.web = _module()
        except ImportError as error:  # pragma: no cover
            raise unittest.SkipTest("cplfold_web dependencies unavailable: %s" % error)

    def test_sparse_matches_dense(self):
        import numpy as np
        from collections import Counter
        for length, count in ((300, 150), (1200, 400)):
            rng = random.Random(length)
            arms = []
            for _ in range(count):
                a0 = rng.randint(1, length - 50); b0 = rng.randint(1, length - 50)
                arms.append((a0, a0 + rng.randint(10, 45), b0, b0 + rng.randint(10, 45)))
            arms += [(5, 30, length - 40, length - 10)] * 300 + [(1, 12, length - 11, length)] * 3
            dense, dense_summary = self.web.build_hyb_bonus_matrix(length, arms)
            for use_numba in (True, False):
                fast, summary = self.web.build_hyb_bonus_matrix_fast(length, Counter(arms), use_numba=use_numba)
                np.testing.assert_array_equal(fast > 0, dense > 0)
                np.testing.assert_allclose(fast, dense, rtol=0, atol=1e-12)
                self.assertEqual(summary["inputRecords"], len(arms))
                self.assertEqual(summary["uniqueBlocks"], dense_summary["uniqueBlocks"])
                self.assertAlmostEqual(summary["gaussianStandardDeviation"], dense_summary["gaussianStandardDeviation"], places=9)
                self.assertEqual(fast.dtype, np.float64)

    def test_listing_matches_dense_entries(self):
        arms = [(3, 8, 20, 25), (3, 8, 20, 25), (1, 4, 40, 44)]
        dense, summary = self.web.build_hyb_bonus_matrix(60, arms)
        fast, _ = self.web.build_hyb_bonus_matrix_fast(60, arms)
        listing = self.web.bonus_matrix_listing(fast)
        self.assertEqual([(e["one"], e["two"]) for e in listing["bonusEntries"]],
                         [(e["one"], e["two"]) for e in summary["bonusEntries"]])
        self.assertEqual(len(listing["nucleotideSupport"]), 60)

    def test_hyb_streaming_strips_padded_rna_names(self):
        # as hyb2analysis.hybfile.parse: " GENE " in columns 4 and 10 is GENE
        tail = "\t1e-5\t\t-10\tType_1\n"
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "padded.hyb"
            path.write_text(f"r1\tACGU\t-1\t {GENE} \t1\t5\t10\t14\t1e-5\t{GENE}  \t1\t5\t30\t34{tail}"
                            f"r2\tACGU\t-1\t{GENE}\t1\t5\t10\t14\t1e-5\t OTHER\t1\t5\t30\t34{tail}")
            self.assertEqual(list(self.web.iter_hyb_arms([path], GENE)), [(GENE, 10, 14, 30, 34)])
            self.assertEqual(list(self.web.iter_hyb_rows([path], [GENE, "OTHER"])),
                             [(GENE, 10, 14, GENE, 30, 34), (GENE, 10, 14, "OTHER", 30, 34)])

    def test_empty_evidence(self):
        bonus, summary = self.web.build_hyb_bonus_matrix_fast(50, [])
        self.assertIsNone(bonus)
        self.assertEqual(summary["inputRecords"], 0)

    def test_hyb_streaming_filters_and_reads_gzip(self):
        rows = _hyb_rows(400, 50, other="OTHER_gene")
        with tempfile.TemporaryDirectory() as tmp:
            plain = Path(tmp) / "a.hyb"
            text = "".join(rows).encode()
            plain.write_bytes(text)
            expected = [(GENE, int(cols[6]), int(cols[7]), int(cols[12]), int(cols[13]))
                        for cols in (row.split("\t") for row in rows) if cols[9] == GENE]
            for name, packed in (("b.hyb.gz", True), ("b.HYB.GZ", True), ("b.hyb", True), ("plain.hyb.gz", False)):
                path = Path(tmp) / name
                path.write_bytes(gzip.compress(text) if packed else text)
                with self.subTest(name=name):
                    seen = []
                    arms = list(self.web.iter_hyb_arms([plain, path], GENE, progress=seen.append))
                    self.assertEqual(arms, expected * 2)
                    self.assertEqual(seen[-1], plain.stat().st_size + path.stat().st_size)
            collected = self.web.collect_hyb_arms([plain], GENE, 400, windows=[(1, 200), (101, 400)])
            for (start, end), counter in zip([(1, 200), (101, 400)], collected["windows"]):
                for a0, a1, b0, b1 in counter:
                    self.assertTrue(1 <= a0 <= a1 <= end - start + 1 and 1 <= b0 <= b1 <= end - start + 1)


class LimitsTests(unittest.TestCase):
    def test_formula_and_modes(self):
        snapshot = {"total_bytes": 32 * 2**30, "available_bytes": 8 * 2**30}
        with mock.patch.dict(os.environ, {}, clear=False):
            os.environ.pop("HYB2_CPLFOLD_MAX_NT", None); os.environ.pop("HYB2_MEMORY_BUDGET_MB", None)
            limits = detector.cplfold_limits(snapshot=snapshot)
        self.assertEqual(limits["memory_budget_bytes"], 8 * 2**30)
        self.assertGreater(limits["pseudoknot_free_max_nt"], limits["pseudoknot_max_nt"])
        for key, pk in (("pseudoknot_free_max_nt", False), ("pseudoknot_max_nt", True)):
            n = limits[key]
            self.assertLessEqual(detector.cplfold_memory_estimate(n, pk), limits["memory_budget_bytes"])
            self.assertGreater(detector.cplfold_memory_estimate(n + 1, pk), limits["memory_budget_bytes"])
        # A 32 GB machine can fold the 10.8 kb ZIKV genome pseudoknot-free when idle.
        self.assertGreater(limits["pseudoknot_free_max_nt_idle"], 10_807)

    def test_override_and_wrapper(self):
        with mock.patch.dict(os.environ, {"HYB2_CPLFOLD_MAX_NT": "1234"}):
            limits = detector.cplfold_limits()
            self.assertEqual(limits["source"], "HYB2_CPLFOLD_MAX_NT")
            self.assertEqual(detector.cplfold_max_nt(), 1234)
            self.assertEqual(detector.cplfold_max_nt(False), 1234)
        with mock.patch.dict(os.environ, {"HYB2_MEMORY_BUDGET_MB": "1024"}):
            os.environ.pop("HYB2_CPLFOLD_MAX_NT", None)
            limits = detector.cplfold_limits()
            self.assertEqual(limits["memory_budget_source"], "HYB2_MEMORY_BUDGET_MB")
            self.assertEqual(detector.cplfold_max_nt(True), limits["pseudoknot_max_nt"])

    def test_memory_snapshot_reports_total(self):
        self.assertGreater(detector.memory_snapshot()["total_bytes"] or 0, 0)


class StructureRunTests(unittest.TestCase):
    length = 320

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.project = Path(self.tmp.name) / "p.hyb2proj"
        new_project(self.project, "Structure")
        (self.project / "data").mkdir()
        self.sequence = _sequence(self.length)
        (self.project / "data" / "ref.fa").write_text(f">{GENE} test\n{self.sequence[:150]}\n{self.sequence[150:]}\n")
        (self.project / "data" / "a.hyb").write_text("".join(_hyb_rows(self.length, 80)))
        self.external = Path(self.tmp.name) / "linked.hyb"
        self.external.write_text("".join(_hyb_rows(self.length, 40, seed=5)))

    def tearDown(self):
        self.tmp.cleanup()

    def _request(self, **extra):
        request = {"operation": "structure_run", "project_path": str(self.project), "reference": "data/ref.fa",
                   "hyb_paths": ["data/a.hyb", str(self.external)], "gene_id": GENE}
        request.update(extra)
        return request

    def test_genome_mode_writes_outputs(self):
        result = handle(self._request(task_id="genome1", parameters={"beam": 50}), repo_root=ROOT)
        self.assertTrue(result["ok"], result)
        out = self.project / "structures" / "genome1"
        lines = (out / "structure.dbn").read_text().splitlines()
        self.assertEqual(lines[1], self.sequence)
        self.assertEqual(len(lines[2]), self.length)
        self.assertNotIn("[", lines[2])  # genome mode is pseudoknot-free by default
        meta = json.loads((out / "meta.json").read_text())
        self.assertEqual(meta["mode"], "genome")
        self.assertFalse(meta["parameters"]["allow_pseudoknot"])
        self.assertGreater(meta["records"][0]["evidence"]["inputRecords"], 400)
        pairs = (out / "pairs.tsv").read_text().splitlines()
        self.assertEqual(pairs[0], "window_start\twindow_end\ti\tj\tbracket\tbonus")
        self.assertEqual(len(pairs) - 1, lines[2].count("("))
        # HYB bonus at full precision
        bonuses = [row.split("\t")[5] for row in pairs[1:]]
        self.assertTrue(all(repr(float(b)) == b for b in bonuses), bonuses[:5])
        self.assertTrue(any(len(b.split(".")[-1]) > 4 for b in bonuses), bonuses[:5])
        ct = (out / "structure.ct").read_text().splitlines()
        self.assertEqual(len(ct), self.length + 1)
        run_dir = Path(result["run_dir"])
        self.assertEqual(json.loads((run_dir / "result.json").read_text())["status"], "succeeded")
        progress = json.loads((run_dir / "progress.json").read_text())
        self.assertEqual(set(progress) >= {"stage", "detail", "bytes_done", "bytes_total", "updated_at"}, True)
        self.assertEqual(result["structure"]["path"], "structures/genome1")
        # What was folded and how long it took feed the desktop's estimates.
        self.assertEqual(progress["work"], {"lengths": [self.length], "beam": 50, "max_phase1": 1, "workers": 1,
                                            "pseudoknot": False, "guided": True})
        performance = result["performance"]
        self.assertEqual((performance["lengths"], performance["beam"], performance["workers"]), ([self.length], 50, 1))
        self.assertGreater(performance["seconds"], 0)

    def test_progress_says_what_is_folded_while_reading_evidence(self):
        # The desktop's time-left estimate needs the work from the start.
        from desktop.runtime import structure
        real = structure.load_cplfold_web
        seen = []

        class Spy:
            def __init__(self, module):
                self._module = module

            def __getattr__(self, name):
                return getattr(self._module, name)

            def collect_hyb_arms(self, *args, **kwargs):
                progress = json.loads((self_project / "runs" / "evwork" / "progress.json").read_text())
                seen.append(progress.get("work"))
                return self._module.collect_hyb_arms(*args, **kwargs)

        self_project = self.project
        with mock.patch.object(structure, "load_cplfold_web", lambda root: Spy(real(root))):
            result = handle(self._request(task_id="evwork", parameters={"beam": 50}), repo_root=ROOT)
        self.assertTrue(result["ok"], result)
        self.assertEqual(seen, [{"lengths": [self.length], "beam": 50, "max_phase1": 1, "workers": 1,
                                 "pseudoknot": False, "guided": True}])

    def test_windows_parallel_matches_serial(self):
        windows = [{"start": 1, "end": 160}, {"start": 120, "end": 300}, {"start": 200, "end": 320}]
        serial = handle(self._request(task_id="serial", mode="windows", windows=windows, workers=1,
                                      parameters={"beam": 30}), repo_root=ROOT)
        parallel = handle(self._request(task_id="parallel", mode="windows", windows=windows, workers=2,
                                        parameters={"beam": 30}), repo_root=ROOT)
        self.assertTrue(serial["ok"] and parallel["ok"], (serial, parallel))
        self.assertEqual(parallel["summary"]["workers"], 2)
        a = (self.project / "structures" / "serial" / "structure.dbn").read_text().split("\n")
        b = (self.project / "structures" / "parallel" / "structure.dbn").read_text().split("\n")
        self.assertEqual(a, b)
        meta = json.loads((self.project / "structures" / "parallel" / "meta.json").read_text())
        self.assertFalse(meta["parameters"]["allow_pseudoknot"])  # the web's default, also for windows
        self.assertEqual([r["start"] for r in meta["records"]], [1, 120, 200])
        with mock.patch.dict(os.environ, {"HYB2_TASK_CPUS": "1"}):
            capped = handle(self._request(task_id="capped", mode="windows", windows=windows,
                                          parameters={"beam": 30}), repo_root=ROOT)
        self.assertEqual(capped["summary"]["workers"], 1)

    def test_samples_resolve_from_schema_2_manifest(self):
        from desktop.runtime.samples import add_reference, add_sample
        reference = add_reference(self.project, self.project / "data" / "ref.fa", mode="linked")["reference"]
        # s2 is a linked .hyb: it has no outputs.hyb, the reads file is the evidence
        ids = [add_sample(self.project, path, name=name, reference_id=reference["id"], gene_id=GENE, mode=mode)["id"]
               for name, path, mode in (("s1", self.project / "data" / "a.hyb", "copied"), ("s2", self.external, "linked"))]
        request = {"operation": "structure_run", "project_path": str(self.project), "sample_ids": ids,
                   "task_id": "samples", "parameters": {"beam": 30}}
        result = handle(request, repo_root=ROOT)
        self.assertTrue(result["ok"], result)
        meta = json.loads((self.project / "structures" / "samples" / "meta.json").read_text())
        self.assertEqual([s["id"] for s in meta["evidence_inputs"]["samples"]], ids)
        explicit = handle(self._request(task_id="explicit", parameters={"beam": 30}), repo_root=ROOT)
        self.assertEqual((self.project / "structures" / "samples" / "structure.dbn").read_text().split("\n")[1:],
                         (self.project / "structures" / "explicit" / "structure.dbn").read_text().split("\n")[1:])
        self.assertTrue(explicit["ok"])

    def test_fasta_names_follow_hyb2_renaming(self):
        from desktop.runtime.samples import read_fasta_sequences
        from desktop.runtime.structure import read_fasta
        path = Path(self.tmp.name) / "formatted.fa"
        path.write_text(">ENSG1|ENST1|GENE_A|protein_coding\nACGU\n>ENSG2|ENST2|B|lncRNA\nGGCC\n")
        self.assertEqual([name for name, _ in read_fasta(path)], [s["name"] for s in read_fasta_sequences(path)])

    def test_rejects_bad_requests(self):
        with self.assertRaises(ValueError):
            handle(self._request(mode="windows", windows=[{"start": 0, "end": 50}]), repo_root=ROOT)
        with self.assertRaisesRegex(ValueError, "outside 1-320"):
            handle(self._request(mode="windows", windows=[{"start": 300, "end": 321}]), repo_root=ROOT)
        with mock.patch.dict(os.environ, {"HYB2_TASK_MEM_MB": "64"}):
            with self.assertRaisesRegex(ValueError, "windows mode"):
                handle(self._request(), repo_root=ROOT)
        with self.assertRaises(ValueError):
            handle(self._request(parameters={"alpha": 3}), repo_root=ROOT)
        with self.assertRaises(ValueError):
            handle(self._request(hyb_paths=["../outside.hyb"]), repo_root=ROOT)
        with self.assertRaisesRegex(ValueError, "windows mode"):
            handle(self._request(memory_budget_mb=64), repo_root=ROOT)
        # A gene that is not in the (single-sequence) reference is refused
        # as such, not folded as the reference's only sequence.
        with self.assertRaisesRegex(ValueError, "gene_id MISSING is not a sequence of the reference FASTA"):
            handle(self._request(task_id="nogene", gene_id="MISSING"), repo_root=ROOT)
        # Evidence without chimeras of the gene fails in result.json.
        (self.project / "data" / "other.hyb").write_text("".join(_hyb_rows(self.length, 20, gene="OTHER_virusRNA")))
        failed = handle(self._request(task_id="noevidence", hyb_paths=["data/other.hyb"]), repo_root=ROOT)
        self.assertFalse(failed["ok"])
        self.assertIn("no intramolecular", failed["error"])
        stored = json.loads((Path(failed["run_dir"]) / "result.json").read_text())
        self.assertEqual(stored["status"], "failed")


if __name__ == "__main__":
    unittest.main()


class ReferenceOnlyTests(unittest.TestCase):
    def setUp(self):
        from desktop.runtime.samples import add_reference
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.project = Path(tmp.name) / "p.hyb2proj"
        new_project(self.project, "Reference only")
        self.one, self.two = _sequence(240, seed=3), _sequence(120, seed=8)
        fasta = Path(tmp.name) / "ref.fa"
        fasta.write_text(f">A\n{self.one}\n>B\n{self.two}\n")
        self.ref = add_reference(self.project, fasta)["reference"]["id"]
        for name, target in [("A", "B"), ("B", "")]:
            self.call("set_reference_match", rna=name, sequence=target)

    def call(self, operation, **fields):
        request = dict(operation=operation, project_path=str(self.project), reference_id=self.ref)
        return handle({**request, **fields}, repo_root=ROOT)

    def test_preview(self):
        self.assertEqual(self.call("read_reference_sequence", name="A")["sequence"], self.two)
        with self.assertRaisesRegex(ValueError, "not matched"):
            self.call("read_reference_sequence", name="B")
        for name, expected in [("A", self.one), ("B", self.two)]:
            self.assertEqual(self.call("read_reference_sequence", name="\0fasta:" + name)["sequence"], expected)

    def test_folds(self):
        for mode, kwargs, bases in [
            ("genome", {}, self.two),
            ("windows", {"windows": [{"start": 2, "end": 60}]}, self.two[1:60]),
            ("cofold", {"regions": [{"gene_id": "A", "start": 1, "end": 60},
                                   {"gene_id": "B", "start": 50, "end": 110}]}, self.one[:60] + "&" + self.two[49:110]),
        ]:
            with self.subTest(mode=mode):
                result = self.call("structure_run", sample_ids=[], task_id=mode, engine="viennarna", mode=mode,
                                   gene_id="A" if mode == "cofold" else "B", **kwargs)
                self.assertTrue(result["ok"], result)
                self.assertEqual(result["structure"]["parameters"]["reference_id"], self.ref)
                self.assertEqual(result["structure"]["sample_ids"], [])
                out = self.project / "structures" / mode
                meta = json.loads((out / "meta.json").read_text(encoding="utf-8"))
                self.assertEqual(meta["evidence_inputs"]["samples"], [])
                self.assertEqual(meta["evidence_inputs"]["hyb"], [])
                self.assertFalse((out / "arms.json").exists())
                _, sequence, structure = (out / "structure.dbn").read_text(encoding="utf-8").splitlines()
                self.assertEqual(sequence, bases)
                if mode == "cofold":
                    self.assertEqual((structure, meta["records"][0]["energy"]), RNACOFOLD_CLI[:2])
                else:
                    import RNA
                    self.assertEqual(structure, RNA.fold(bases)[0])

    def test_ambiguous_or_guided_requests_fail(self):
        for fields in [{"engine": engine} for engine in ("cplfold", "comrades", "iris")] + [
            {"engine": "cplcofold", "mode": "cofold", "regions": [{"gene_id": "A", "start": 1, "end": 40}] * 2},
            {"sample_ids": ["missing"]}, {"hyb_paths": ["missing"]}, {"reference": "other.fa"},
            {"reference_id": "missing"}, {"reference_id": ""}, {"source": "paste", "sequence": self.one},
            {"gene_id": "missing"}, {"gene_id": ""}, {"sample_ids": ""},
        ]:
            with self.subTest(fields=fields), self.assertRaises(ValueError):
                self.call("structure_run", **{"engine": "viennarna", "gene_id": "A", **fields})


class ViennaRunTests(unittest.TestCase):
    """engine "viennarna": the web's ViennaRNA MFE mode with hard pairs."""
    length = 180

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.project = Path(self.tmp.name) / "p.hyb2proj"
        new_project(self.project, "Vienna")
        (self.project / "data").mkdir()
        self.sequence = _sequence(self.length, seed=3)
        (self.project / "data" / "ref.fa").write_text(f">{GENE} test\n{self.sequence}\n")
        (self.project / "data" / "a.hyb").write_text("".join(_hyb_rows(self.length, 10)))

    def tearDown(self):
        self.tmp.cleanup()

    def _run(self, **extra):
        request = {"operation": "structure_run", "project_path": str(self.project), "reference": "data/ref.fa",
                   "hyb_paths": ["data/a.hyb"], "gene_id": GENE, "engine": "viennarna"}
        request.update(extra)
        return handle(request, repo_root=ROOT)

    def _canonical_pair(self, start=1, end=None, loop=3):
        end = end or self.length
        for i in range(start, end + 1):
            for j in range(i + loop + 1, end + 1):
                if self.sequence[i - 1] + self.sequence[j - 1] in {"GC", "CG"}:
                    return i, j
        raise AssertionError("no G-C pair")

    def test_catalog_defaults_reach_vienna_and_comrades_runs(self):
        from hyb2analysis import comrades, vienna
        from hyb2analysis.engine_parameters import COMRADES_COUNTS, VIENNA_SETTINGS, engine_parameters

        with mock.patch.dict(VIENNA_SETTINGS, temperature=(0, 100, 29.5), minLoopSize=(0, 12, 5)), \
                mock.patch.dict(COMRADES_COUNTS, constraintLimit=(1, 50, 2), randomFoldCount=(0, 1000, 1)):
            desktop = engine_parameters("desktop")
            for engines in (desktop, engine_parameters("web")):
                thermo = {"temperature": 29.5, "minLoopSize": 5}
                self.assertEqual(engines["vienna"]["defaults"], thermo)
                self.assertEqual(engines["comrades"]["defaults"], dict(thermo, constraintLimit=2, randomFoldCount=1))
        with mock.patch.dict(vienna._SETTINGS, desktop["vienna"]), mock.patch.dict(comrades._SETTINGS, desktop["comrades"]):
            for engine in ("viennarna", "comrades"):
                result = self._run(engine=engine, task_id=engine)  # omit all settings
                self.assertTrue(result["ok"], result)
                meta = json.loads((self.project / "structures" / engine / "meta.json").read_text())
                self.assertEqual((meta["parameters"]["temperature"], meta["parameters"]["min_loop"]), (29.5, 5))
                if engine == "comrades":
                    record = meta["records"][0]["comrades"]
                    self.assertEqual(record["evidence"]["requestedStemConstraints"], 2)
                    self.assertEqual(len(record["randomisation"]["structures"]), 2)  # ranked + one random fold
            fixed = comrades.parameters({"fold_program": "mfold"})
            self.assertEqual((fixed["temperature"], fixed["min_loop"]), (37, 3))

    def test_non_wire_or_out_of_range_defaults_are_not_exported(self):
        from hyb2analysis.engine_parameters import COMRADES_COUNTS, VIENNA_SETTINGS, engine_parameters

        for settings, key in ((VIENNA_SETTINGS, "temperature"), (VIENNA_SETTINGS, "minLoopSize"),
                              (COMRADES_COUNTS, "constraintLimit"), (COMRADES_COUNTS, "randomFoldCount")):
            lo, hi, _ = settings[key]
            invalid = [None, True, "1", float("nan"), float("inf"), lo - 1, hi + 1]
            if key != "temperature":
                invalid.extend([1.0, 1.5])  # integer fields must also be readable by native integer consumers
            for value in invalid:
                with mock.patch.dict(settings, {key: (lo, hi, value)}):
                    for host in ("web", "desktop"):
                        with self.subTest(host=host, key=key, value=value), self.assertRaisesRegex(ValueError, key):
                            engine_parameters(host)

    def test_omitted_and_explicit_values_obey_the_current_range(self):
        from hyb2analysis import comrades, vienna

        for module, wire, native, bounds in ((vienna, "temperature", "temperature", (0, 30)),
                                             (vienna, "minLoopSize", "min_loop", (0, 2)),
                                             (comrades, "constraintLimit", "constraint_limit", (1, 50)),
                                             (comrades, "randomFoldCount", "random_folds", (1, 1000))):
            # Simulate a stale in-memory catalog after export, leaving the old default unchanged.
            with mock.patch.dict(module._SETTINGS["ranges"], {wire: bounds}):
                for raw in ({}, {native: module._SETTINGS["defaults"][wire]}):
                    with self.subTest(key=wire, raw=raw), self.assertRaisesRegex(ValueError, f"{bounds[0]} to {bounds[1]}"):
                        module.parameters(raw)
                self.assertEqual(module.parameters({native: bounds[0]})[native], bounds[0])

    def test_mfe_matches_rnafold(self):
        import RNA
        result = self._run(task_id="v1", parameters={"temperature": 30, "min_loop": 4})
        self.assertTrue(result["ok"], result)
        out = self.project / "structures" / "v1"
        lines = (out / "structure.dbn").read_text(encoding="utf-8").splitlines()
        md = RNA.md()
        md.temperature, md.min_loop_size = 30, 4
        structure, energy = RNA.fold_compound(self.sequence, md, RNA.OPTION_MFE).mfe()
        self.assertEqual(lines[2], structure)
        self.assertIn("ViennaRNA MFE, 30 °C, min loop 4", lines[0])
        meta = json.loads((out / "meta.json").read_text())
        self.assertEqual((meta["engine"], meta["parameters"]["temperature"]), ("ViennaRNA", 30.0))
        self.assertAlmostEqual(meta["records"][0]["energy"], round(energy, 2))
        self.assertEqual(result["performance"]["engine"], "viennarna")
        self.assertEqual(result["structure"]["summary"]["pairs"], structure.count("("))
        # what the desktop scheduler does when the task ends
        from desktop.runtime.project import register_task_run
        (Path(result["run_dir"]) / "status.json").write_text(json.dumps({"task_id": "v1", "kind": "structure", "status": "succeeded"}))
        register_task_run(self.project, "v1")
        read = handle({"operation": "read_structure", "path": str(self.project), "structure_id": "v1"}, repo_root=ROOT)
        self.assertEqual(read["records"][0]["dbn"], structure)
        # plain MFE carries no HYB evidence: no bonus, not 0.0
        tsv = (out / "pairs.tsv").read_text().splitlines()[1:]
        self.assertEqual({row.split("\t")[5] for row in tsv}, {""})
        self.assertIsNone(read["records"][0]["bonus"])
        self.assertEqual(meta["records"][0]["pairs_with_bonus"], 0)

    def test_hard_pairs(self):
        i, j = self._canonical_pair(start=40, end=120)
        result = self._run(task_id="v2", mode="windows", windows=[{"start": 31, "end": 130}],
                           parameters={"hard_pairs": [[i, j]]})
        self.assertTrue(result["ok"], result)
        out = self.project / "structures" / "v2"
        tsv = (out / "pairs.tsv").read_text().splitlines()[1:]
        self.assertIn((i, j), {(int(r.split("\t")[2]), int(r.split("\t")[3])) for r in tsv})
        self.assertIn("1 hard pairs", (out / "structure.dbn").read_text().splitlines()[0])

    def test_rejects(self):
        i, j = self._canonical_pair(start=40, end=120)
        bad_pair = next((a, b) for a in range(1, 50) for b in range(a + 4, 60)
                        if self.sequence[a - 1] + self.sequence[b - 1] in {"AA", "CC", "GG", "UU", "AC", "CA"})
        for extra in ({"parameters": {"temperature": 101}}, {"parameters": {"min_loop": 13}},
                      {"parameters": {"beam": 20}}, {"parameters": {"hard_pairs": [[j, i]]}},
                      {"parameters": {"hard_pairs": [list(bad_pair)]}},
                      {"parameters": {"hard_pairs": [[i, j], [i, j]]}},
                      {"parameters": {"hard_pairs": [[i, i + 2]]}},
                      {"mode": "windows", "windows": [{"start": 1, "end": 20}], "parameters": {"hard_pairs": [[i, j]]}},
                      {"engine": "unafold"}):
            with self.assertRaises(ValueError, msg=extra):
                self._run(task_id="bad", **extra)
        # crossing hard pairs
        from hyb2analysis.vienna import check_hard_pairs
        seq = "GGGGAAAACCCCAAAAGGGGAAAACCCC"
        with self.assertRaises(ValueError):
            check_hard_pairs([(1, 12), (5, 17)], seq.replace("A", "C", 0), 3)
        self.assertEqual(check_hard_pairs([(17, 28), (1, 12)], seq, 3), [(1, 12), (17, 28)])


class ComradesRunTests(unittest.TestCase):
    """engine "comrades": the web's COMRADES(ViennaRNA) HYB-guided mode."""
    length = 260

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.project = Path(self.tmp.name) / "p.hyb2proj"
        new_project(self.project, "Comrades")
        (self.project / "data").mkdir()
        self.sequence = _sequence(self.length, seed=9)
        (self.project / "data" / "ref.fa").write_text(f">{GENE} test\n{self.sequence}\n")
        rows = [r for r in _hyb_rows(self.length, 60, seed=4) if not r.startswith("dup_")]
        (self.project / "data" / "a.hyb").write_text("".join(rows))

    def tearDown(self):
        self.tmp.cleanup()

    def _run(self, **extra):
        request = {"operation": "structure_run", "project_path": str(self.project), "reference": "data/ref.fa",
                   "hyb_paths": ["data/a.hyb"], "gene_id": GENE, "engine": "comrades"}
        request.update(extra)
        return handle(request, repo_root=ROOT)

    def test_fold_and_ensemble(self):
        result = self._run(task_id="c1", parameters={"random_folds": 3, "seed": "s1"})
        self.assertTrue(result["ok"], result)
        out = self.project / "structures" / "c1"
        meta = json.loads((out / "meta.json").read_text())
        self.assertEqual(meta["engine"], "COMRADES(ViennaRNA)")
        self.assertEqual((meta["parameters"]["random_folds"], meta["parameters"]["seed"]), (3, "s1"))
        comrades = meta["records"][0]["comrades"]
        self.assertEqual(comrades["evidence"]["inputRecords"], 60)
        self.assertEqual(len(comrades["randomisation"]["structures"]), 4)
        self.assertGreater(meta["records"][0]["pairs_with_bonus"], 0)
        # the evidence pairs behind the web's evidence table and download, strongest first
        listed = comrades["evidence"]["selectedEvidencePairs"]
        self.assertEqual(len(listed), comrades["evidence"]["selectedBasePairs"])
        self.assertEqual([e["count"] for e in listed], sorted((e["count"] for e in listed), reverse=True))
        self.assertTrue(all(1 <= e["one"] <= self.length and 1 <= e["two"] <= self.length for e in listed))
        # each with up to 20 of its HYB record ids (the web's example_record_ids)
        self.assertTrue(all(1 <= len(e["recordIds"]) <= min(20, e["count"]) for e in listed))
        self.assertFalse((out / "candidates.json").exists())  # no CPLfold candidates
        # the raw HYB arms under the arcs (the web's rawHybArms), window positions
        sample = json.loads((out / "arms.json").read_text())["records"][0]
        self.assertEqual((sample["rows"], sum(b[4] for b in sample["shown"])), (60, 60))
        self.assertTrue(all(1 <= b[0] <= b[1] <= self.length and 1 <= b[2] <= b[3] <= self.length for b in sample["shown"]))
        # the accepted stem constraints are pairs of the structure
        dbn = (out / "structure.dbn").read_text(encoding="utf-8").splitlines()
        self.assertIn("COMRADES(ViennaRNA), 37 °C, RNAduplex evidence, min loop 3, 3 randomised folds, seed s1", dbn[0])
        pairs = {(int(r.split("\t")[2]), int(r.split("\t")[3])) for r in (out / "pairs.tsv").read_text().splitlines()[1:]}
        self.assertTrue(meta["parameters"]["hard_pairs"])
        self.assertTrue({tuple(p) for p in meta["parameters"]["hard_pairs"]} <= pairs)
        # the same seed gives the same structure
        again = self._run(task_id="c2", parameters={"random_folds": 3, "seed": "s1"})
        self.assertTrue(again["ok"], again)
        self.assertEqual((self.project / "structures" / "c2" / "structure.dbn").read_text().splitlines()[2], dbn[2])

    def test_rejects(self):
        for extra in ({"parameters": {"random_folds": 1001}}, {"parameters": {"constraint_limit": 0}},
                      {"parameters": {"seed": " "}}, {"parameters": {"homodimer_only": 1}},
                      {"parameters": {"hard_pairs": []}}, {"parameters": {"allow_long": 1}}):
            with self.assertRaises(ValueError, msg=extra):
                self._run(task_id="bad", **extra)
        # no chimera inside the window: the task fails and says why
        (self.project / "data" / "a.hyb").write_text("")
        failed = self._run(task_id="empty")
        self.assertFalse(failed["ok"])
        self.assertIn("chimeras have both arms inside", failed["error"])
        # over 3,000 nt only once the desktop user confirmed it (allow_long),
        # and with ViennaRNA only: it then reads the (empty) evidence
        (self.project / "data" / "ref.fa").write_text(f">{GENE} test\n{_sequence(3001)}\n")
        with self.assertRaisesRegex(ValueError, r"3001 nt exceeds the COMRADES\(ViennaRNA\) limit of 3000 nt"):
            self._run(task_id="long")
        with self.assertRaisesRegex(ValueError, r"3001 nt exceeds the COMRADES\(mfold\) limit of 3000 nt"):
            self._run(task_id="long", parameters={"allow_long": True, "fold_program": "mfold"})
        confirmed = self._run(task_id="long", parameters={"allow_long": True})
        self.assertIn("chimeras have both arms inside 1-3001", confirmed["error"])


@unittest.skipIf(sys.platform == "win32", "mfold 3.6 has no Windows build")
class ComradesMfoldTests(ComradesRunTests):
    """COMRADES(mfold): fold_program "mfold" fits the stems with mfold 3.6."""

    def _fake(self, honours=True):
        """A stand-in mfold: the MFE is ViennaRNA's with the forced pairs of
        s.aux (or without them, when honours is False), written as mfold's .ct."""
        directory = Path(self.tmp.name) / ("mfold" if honours else "mfold-ignores")
        (directory / "bin").mkdir(parents=True)
        (directory / "share" / "mfold").mkdir(parents=True)
        (directory / "share" / "mfold" / "stack.dat").write_text("x")
        script = directory / "bin" / "mfold"
        script.write_text(f"""#!{sys.executable}
import sys, os
sys.path[:0] = [{str(ROOT / "pipeline")!r}, {str(ROOT / "third_party" / "cplfold")!r}]
if sys.argv[1:] == ["-V"]:
    print("mfold version 3.6"); sys.exit(0)
assert os.path.exists("stack.dat"), "tables not linked"
seq = "".join(l.strip() for l in open("s.seq") if not l.startswith(">"))
pairs = []
if {honours!r} and os.path.exists("s.aux"):
    pairs = [tuple(int(x) for x in l.split()[1:3]) for l in open("s.aux")]
from hyb2analysis import vienna
r = vienna.fold(seq, {{"temperature": 37.0, "min_loop": 3}}, pairs)
with open("s.ct", "w") as out:
    out.write(f"{{len(seq)}}\\t dG = {{r['energy']:.2f}}   [initially {{r['energy']:.2f}}] s\\n")
    partner = {{}}
    for i, j, _, _ in r["pairs"]:
        partner[i], partner[j] = j, i
    for k, base in enumerate(seq, 1):
        out.write(f"{{k}}\\t{{base}}\\t{{k - 1}}\\t{{k + 1 if k < len(seq) else 0}}\\t{{partner.get(k, 0)}}\\t{{k}}\\t0\\t0\\n")
""")
        script.chmod(0o755)
        return str(script)

    def test_mfold_fits_the_stems(self):
        from unittest import mock

        with mock.patch.dict(os.environ, {"HYB2_MFOLD": self._fake()}):
            result = self._run(task_id="m1", parameters={"fold_program": "mfold"})
        self.assertTrue(result["ok"], result)
        out = self.project / "structures" / "m1"
        meta = json.loads((out / "meta.json").read_text())
        self.assertEqual(meta["engine"], "COMRADES(mfold)")
        self.assertEqual(meta["parameters"]["fold_program"], "mfold")
        self.assertTrue(meta["engine_version"].startswith("mfold 3.6; RNAduplex: ViennaRNA "), meta["engine_version"])
        self.assertIn("COMRADES(mfold), 37 °C, RNAduplex evidence, min loop 3", (out / "structure.dbn").read_text(encoding="utf-8").splitlines()[0])
        pairs = {(int(r.split("\t")[2]), int(r.split("\t")[3])) for r in (out / "pairs.tsv").read_text().splitlines()[1:]}
        self.assertTrue(meta["parameters"]["hard_pairs"])
        self.assertTrue({tuple(p) for p in meta["parameters"]["hard_pairs"]} <= pairs)
        # the same stems and structure as ViennaRNA, which the fake folds with
        vienna_run = self._run(task_id="v1")
        self.assertTrue(vienna_run["ok"], vienna_run)
        vienna_meta = json.loads((self.project / "structures" / "v1" / "meta.json").read_text())
        self.assertEqual(vienna_meta["parameters"]["fold_program"], "viennarna")
        self.assertEqual(meta["parameters"]["hard_pairs"], vienna_meta["parameters"]["hard_pairs"])

    def test_mfold_that_ignores_forced_pairs_accepts_none(self):
        from unittest import mock

        with mock.patch.dict(os.environ, {"HYB2_MFOLD": self._fake(honours=False)}):
            result = self._run(task_id="m2", parameters={"fold_program": "mfold"})
        self.assertTrue(result["ok"], result)
        meta = json.loads((self.project / "structures" / "m2" / "meta.json").read_text())
        comrades = meta["records"][0]["comrades"]
        # a stem is accepted only when the folded structure holds it
        self.assertTrue({tuple(p) for p in meta["parameters"]["hard_pairs"]} <=
                        {(int(r.split("\t")[2]), int(r.split("\t")[3])) for r in
                         (self.project / "structures" / "m2" / "pairs.tsv").read_text().splitlines()[1:]})
        self.assertTrue(all(r["reason"] in ("mfold-incompatible", "crossing-pairs", "reused-endpoint", "minimum-loop",
                                            "non-canonical", "outside-sequence")
                            for r in comrades["evidence"]["rejectedStemConstraints"]))

    def test_mfold_rejects(self):
        from unittest import mock

        with mock.patch.dict(os.environ, {"HYB2_MFOLD": self._fake()}):
            for parameters in ({"fold_program": "mfold", "min_loop": 4}, {"fold_program": "mfold", "temperature": 25},
                               {"fold_program": "unafold"}):
                with self.assertRaises(ValueError, msg=parameters):
                    self._run(task_id="bad", parameters=parameters)
        # no mfold: the request fails before reading the chimeras, saying how to install it
        with mock.patch.dict(os.environ, {"HYB2_MFOLD": str(Path(self.tmp.name) / "gone")}):
            with self.assertRaisesRegex(ValueError, "not an executable file"):
                self._run(task_id="none", parameters={"fold_program": "mfold"})

    @unittest.skipUnless(shutil.which("mfold") or os.environ.get("HYB2_MFOLD") or
                         Path("/opt/homebrew/Caskroom/miniforge/base/envs/hyb2-mfold/bin/mfold").exists(),
                         "needs mfold 3.6 (conda install -c bioconda mfold)")
    def test_real_mfold(self):
        from hyb2analysis import mfold

        record = mfold.fold("GGGGAAAACCCCAUUUUUUUUUUUAAAAAAAAAA", {"temperature": 37.0, "min_loop": 3},
                            [(14, 34), (15, 33), (16, 32)])
        self.assertEqual(record["structure"], "((((....)))).(((((((((...)))))))))")
        self.assertEqual(record["energy"], -7.9)
        # G1-A34 cannot pair: mfold finds no structure (or one without it), so the fit rejects it
        with self.assertRaisesRegex(ValueError, "lacks hard pair|found no structure"):
            mfold.fold("GGGGAAAACCCCAUUUUUUUUUUUAAAAAAAAAA", {"temperature": 37.0, "min_loop": 3}, [(1, 34)])
        self.assertEqual(mfold.version(), "3.6")


class CofoldRunTests(unittest.TestCase):
    """engine "cplcofold": two regions as two strands, as the web's CPLcofold."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.project = Path(self.tmp.name) / "p.hyb2proj"
        new_project(self.project, "Cofold")
        (self.project / "data").mkdir()
        self.one, self.two = _sequence(240, seed=3), _sequence(120, seed=8)
        (self.project / "data" / "ref.fa").write_text(f">{GENE} test\n{self.one}\n>OTHER_RNA\n{self.two}\n")
        row = "r{k}\tACGU\t.\t{g1}\t1\t20\t{a0}\t{a1}\t1e-5\t{g2}\t21\t40\t{b0}\t{b1}\t1e-5\t\t-10\tType_1\n"
        rows = [row.format(k=k, g1=GENE, a0=5, a1=30, g2=GENE, b0=180, b1=205) for k in range(6)]      # between
        rows += [row.format(k=10 + k, g1=GENE, a0=185, a1=200, g2=GENE, b0=8, b1=25) for k in range(3)]  # reversed
        rows += [row.format(k=20 + k, g1=GENE, a0=2, a1=12, g2=GENE, b0=30, b1=40) for k in range(2)]    # region 1
        rows += [row.format(k=30, g1=GENE, a0=5, a1=30, g2=GENE, b0=100, b1=120)]                        # outside
        rows += [row.format(k=40 + k, g1=GENE, a0=5, a1=30, g2="OTHER_RNA", b0=60, b1=85) for k in range(4)]
        (self.project / "data" / "a.hyb").write_text("".join(rows))

    def tearDown(self):
        self.tmp.cleanup()

    def _run(self, regions, **extra):
        request = {"operation": "structure_run", "project_path": str(self.project), "reference": "data/ref.fa",
                   "hyb_paths": ["data/a.hyb"], "gene_id": regions[0][0], "engine": "cplcofold", "mode": "cofold",
                   "regions": [{"gene_id": g, "start": s, "end": e} for g, s, e in regions]}
        request.update(extra)
        return handle(request, repo_root=ROOT)

    def test_same_rna(self):
        from desktop.runtime.structure import read_structure
        result = self._run([(GENE, 1, 60), (GENE, 170, 230)], task_id="co1")
        self.assertTrue(result["ok"], result)
        out = self.project / "structures" / "co1"
        meta = json.loads((out / "meta.json").read_text())
        self.assertEqual((meta["engine"], meta["mode"]), ("CPLcofold", "cofold"))
        rows = meta["records"][0]["evidence_rows"]
        self.assertEqual((rows["between"], rows["within_one"], rows["within_two"]), (9, 2, 0))
        self.assertEqual(meta["records"][0]["evidence"]["inputRecords"], 11)
        dbn = (out / "structure.dbn").read_text().splitlines()
        self.assertEqual(dbn[1], self.one[:60] + "&" + self.one[169:230])
        self.assertEqual(dbn[2].index("&"), 60)
        self.assertEqual(meta["parameters"]["alpha"], 0.5)  # omitted, as in the web bridge
        self.assertIn("CPLcofold pseudoknot-free, alpha 0.5,", dbn[0])
        # the web's energyMetadata (energy model and kind) of the selected candidate
        self.assertIsInstance(meta["energy_metadata"], dict)
        # registered with its regions, and read back on the RNA's positions
        from desktop.runtime.project import _structure_entry
        entry = _structure_entry(self.project.resolve(), "co1", result)
        self.assertEqual((entry["mode"], entry["regions"][1]), ("cofold", {"gene_id": GENE, "start": 170, "end": 230}))
        manifest = json.loads((self.project / "project.json").read_text())
        manifest["structures"] = [entry]
        (self.project / "project.json").write_text(json.dumps(manifest))
        record = read_structure(self.project, "co1")["records"][0]
        self.assertEqual(record["cutpoint"], 60)
        self.assertEqual(record["positions"][:2], [1, 2])
        self.assertEqual(record["positions"][60], 170)
        self.assertEqual((record["window_start"], record["window_end"]), (1, 230))
        self.assertEqual(len(record["bonus"]), len(record["pairs"]))
        for i, j in record["pairs"]:
            self.assertTrue((1 <= i <= 60 or 170 <= i <= 230) and (1 <= j <= 60 or 170 <= j <= 230))
        # the web's candidates (A+B indices) and two-strand bonus-matrix export
        self.assertEqual(record["candidates"][0]["structure"], dbn[2].replace("&", ""))
        self.assertEqual(len(record["nucleotide_support"]), 121)
        text = Path(record["bonus_matrix_path"]).read_text()
        self.assertIn("# cutpoint=60\n# strand_lengths=60,61\n", text)
        cells = [line.split("\t") for line in text.splitlines() if line[0].isdigit()]
        self.assertTrue(cells and all(1 <= int(a) < int(b) <= 121 for a, b, _ in cells))
        self.assertEqual(meta["records"][0]["evidence"]["nonzeroUpperTriangleCells"], len(cells))
        # the raw HYB arms in A+B positions: every row used as evidence
        self.assertEqual(record["arms"]["rows"], 11)
        self.assertTrue(all(1 <= b[0] <= b[1] <= 121 and 1 <= b[2] <= b[3] <= 121 for b in record["arms"]["shown"]))

    def test_homodimer_filter(self):
        # CPLcofold's homodimer filter folds the same region twice from the
        # homodimer proxies only, as the web: both arms on one RNA, overlap score >= 5
        row = "h{k}\tACGU\t.\t{g1}\t1\t20\t{a0}\t{a1}\t1e-5\t{g2}\t21\t40\t{b0}\t{b1}\t1e-5\t\t{ov}\tType_1\n"
        rows = [row.format(k=k, g1=GENE, a0=10, a1=30, g2=GENE, b0=15, b1=35, ov=16) for k in range(3)]
        rows += [row.format(k=3, g1=GENE, a0=10, a1=30, g2=GENE, b0=20, b1=40, ov=5)]           # at the threshold
        rows += [row.format(k=4, g1=GENE, a0=10, a1=30, g2=GENE, b0=30, b1=50, ov=4)]           # below it
        rows += [row.format(k=5 + k, g1=GENE, a0=2, a1=12, g2=GENE, b0=30, b1=40, ov=-10) for k in range(2)]
        rows += [row.format(k=7, g1=GENE, a0=10, a1=30, g2="OTHER_RNA", b0=15, b1=35, ov=16)]   # two RNAs
        (self.project / "data" / "h.hyb").write_text("".join(rows))
        for task, homodimer, rows_used in (("hd1", True, 4), ("hd2", False, 7)):
            result = self._run([(GENE, 1, 60), (GENE, 1, 60)], task_id=task, hyb_paths=["data/h.hyb"],
                               parameters={"homodimer_only": homodimer})
            self.assertTrue(result["ok"], result)
            meta = json.loads((self.project / "structures" / task / "meta.json").read_text())
            self.assertEqual(meta["records"][0]["evidence_rows"]["between"], rows_used)
            self.assertEqual(meta["evidence_inputs"]["rows"].endswith(", homodimer proxies only"), homodimer)
            self.assertIs(meta["parameters"]["homodimer_only"], homodimer)

    def test_two_rnas_and_sequence_only(self):
        result = self._run([(GENE, 1, 60), ("OTHER_RNA", 50, 110)], task_id="co2")
        self.assertTrue(result["ok"], result)
        meta = json.loads((self.project / "structures" / "co2" / "meta.json").read_text())
        self.assertEqual(meta["gene_id"], f"{GENE} + OTHER_RNA")
        self.assertEqual(meta["records"][0]["evidence_rows"]["between"], 4)
        alone = self._run([(GENE, 1, 60), ("OTHER_RNA", 50, 110)], task_id="co3", parameters={"evidence": "none"})
        self.assertTrue(alone["ok"], alone)
        meta = json.loads((self.project / "structures" / "co3" / "meta.json").read_text())
        self.assertTrue(meta["evidence_inputs"]["rows"].startswith("none"))
        self.assertEqual(meta["records"][0]["pairs_with_bonus"], 0)
        # the desktop's estimate charges no bonus matrix to a sequence-only fold
        self.assertEqual((alone["performance"]["guided"], alone["performance"]["pseudoknot"]), (False, False))
        self.assertTrue(result["performance"]["guided"])
        self.assertIn("sequence only", (self.project / "structures" / "co3" / "structure.dbn").read_text())
        # as the web's: no eligible record mapped, rather than not attached
        arms = json.loads((self.project / "structures" / "co3" / "arms.json").read_text())
        self.assertEqual(arms["records"], [{"rows": 0, "unique": 0, "shown": []}])

    def test_rnacofold_of_two_regions_matches_the_cli(self):
        # engine "viennarna" of two regions: RNAcofold of region 1 & region 2, sequences alone
        structure, energy, energy_30 = RNACOFOLD_CLI
        regions = [(GENE, 1, 60), ("OTHER_RNA", 50, 110)]
        result = self._run(regions, task_id="rc1", engine="viennarna")
        self.assertTrue(result["ok"], result)
        out = self.project / "structures" / "rc1"
        self.assertEqual((out / "structure.dbn").read_text(encoding="utf-8").splitlines(), [
            f">{GENE}:1-60 + OTHER_RNA:50-110 RNAcofold MFE, 37 °C, min loop 3, energy {energy:.2f}",
            self.one[:60] + "&" + self.two[49:110], structure])
        meta = json.loads((out / "meta.json").read_text())
        self.assertEqual((meta["engine"], meta["mode"], meta["records"][0]["energy"]), ("RNAcofold", "cofold", energy))
        # the samples give the reference only: no chimera is read or mapped
        self.assertEqual(meta["evidence_inputs"]["hyb"], [])
        self.assertFalse((out / "arms.json").exists())
        warm = self._run(regions, task_id="rc2", engine="viennarna", parameters={"temperature": 30})
        self.assertEqual(warm["summary"]["energy"], energy_30)

    def test_omitted_numeric_task_parameters_match_web_after_range_change(self):
        from desktop.runtime import structure
        web = _module()
        from hyb2analysis.engine_parameters import CPL_SEARCH, engine_parameters
        with mock.patch.dict(CPL_SEARCH, beamSize=(1, 10, 7)):
            with mock.patch.object(structure, "_ENGINES", engine_parameters("desktop")):
                result = self._run([(GENE, 1, 10), (GENE, 21, 30)], task_id="defaults", parameters={"evidence": "none"})
                self.assertTrue(result["ok"], result)
                native = json.loads((self.project / "structures/defaults/meta.json").read_text())["parameters"]
                browser = web.fold({"sequence": self.one[:10], "sequenceTwo": self.one[20:30]})
                self.assertEqual(browser["maxSequenceLength"], 75)
                for n, w, expected in (("beam", "beamSize", 7), ("max_phase1", "maxPhase1", 1),
                                       ("energy_delta", "energyDelta", 5), ("alpha", "alpha", 0.5), ("beta", "beta", 0)):
                    self.assertEqual((native[n], browser["parameters"][w]), (expected, expected), n)
        with mock.patch.dict(CPL_SEARCH, beamSize=(1, 10, 11)):
            for platform in ("desktop", "web"):
                with self.assertRaisesRegex(ValueError, "beamSize: invalid default"):
                    engine_parameters(platform)

    def test_reference_regions_follow_fold_alphabet(self):
        from hyb2analysis.fold_text import FOLD_TEXT
        (self.project / "data" / "ref.fa").write_text(f">{GENE}\n{'G' * 10}T{'C' * 12}\n")
        with mock.patch.dict(FOLD_TEXT, alphabet="ACG"):
            with self.assertRaisesRegex(ValueError, "region 2 .*unsupported symbols: U"):
                self._run([(GENE, 1, 10), (GENE, 11, 23)], task_id="excluded", parameters={"evidence": "none"})
            result = self._run([(GENE, 1, 10), (GENE, 12, 23)], task_id="allowed", parameters={"evidence": "none"})
            self.assertTrue(result["ok"], result)
            dbn = (self.project / "structures" / "allowed" / "structure.dbn").read_text().splitlines()
            self.assertEqual(dbn[1], "G" * 10 + "&" + "C" * 12)

    def test_rejects(self):
        for regions, extra in (([(GENE, 1, 60)], {}), ([(GENE, 1, 60), (GENE, 200, 300)], {}),
                               ([(GENE, 1, 60), ("NOPE", 1, 30)], {}),
                               ([(GENE, 1, 60), (GENE, 170, 230)], {"parameters": {"energy_model": "CC06"}}),
                               ([(GENE, 1, 60), (GENE, 170, 230)], {"parameters": {"beam": 500}}),
                               ([(GENE, 1, 60), (GENE, 170, 230)], {"mode": "windows"}),
                               ([(GENE, 1, 60), (GENE, 170, 230)], {"parameters": {"evidence": "maybe"}})):
            with self.assertRaises(ValueError, msg=(regions, extra)):
                self._run(regions, task_id="bad", **extra)
        # no chimera inside the regions: the task fails and says why
        failed = self._run([(GENE, 100, 140), (GENE, 150, 168)], task_id="none")
        self.assertFalse(failed["ok"])
        self.assertIn("no chimeras have both arms", failed["error"])


def _register(project, task_id, result):
    """Add a finished structure run to project.json, as register_task_run does."""
    from desktop.runtime.project import _structure_entry
    entry = _structure_entry(project.resolve(), task_id, result)
    manifest = json.loads((project / "project.json").read_text())
    manifest["structures"] = [*(manifest.get("structures") or []), entry]
    (project / "project.json").write_text(json.dumps(manifest))


class CandidateTests(unittest.TestCase):
    """CPLfold candidates, nucleotide support and the bonus-matrix export
    (the web's candidate table, "Download candidates" and "Download bonus matrix")."""
    length = StructureRunTests.length
    setUp, tearDown, _request = StructureRunTests.setUp, StructureRunTests.tearDown, StructureRunTests._request

    def test_candidates_and_bonus_matrix(self):
        import numpy as np
        from desktop.runtime.structure import read_structure
        params = {"beam": 30, "allow_pseudoknot": True, "max_phase1": 4}
        result = handle(self._request(task_id="cand1", parameters=params), repo_root=ROOT)
        self.assertTrue(result["ok"], result)
        out = self.project / "structures" / "cand1"
        self.assertEqual(result["structure"]["paths"]["candidates"], "structures/cand1/candidates.json")
        body = json.loads((out / "candidates.json").read_text())
        candidates = body["records"][0]["candidates"]
        self.assertGreaterEqual(len(candidates), 2)
        self.assertEqual([c["rank"] for c in candidates], list(range(len(candidates))))
        dbn = (out / "structure.dbn").read_text().splitlines()
        best = candidates[0]
        self.assertEqual(best["structure"], dbn[2])
        for candidate in candidates:
            self.assertEqual(len(candidate["structure"]), self.length)
            self.assertEqual(candidate["pairs"], candidate["structure"].count("(") + candidate["structure"].count("["))
            self.assertEqual(len(candidate["bonus"]), candidate["pairs"])
            self.assertIsInstance(candidate["energy"], float)
            self.assertIn("effective_energy", candidate)
            self.assertIn(candidate["topology"], ("nested", "pseudoknotted"))
        support = body["records"][0]["nucleotide_support"]
        self.assertEqual(len(support), self.length)
        self.assertGreater(max(support), 0)
        meta = json.loads((out / "meta.json").read_text())
        self.assertEqual((meta["records"][0]["candidates"], meta["records"][0]["bonus_matrix"]),
                         (len(candidates), "bonus_matrix.tsv"))
        # the export is what bin/cplfold --bonus-matrix-file reads, and is the
        # folded matrix: the RNAduplex arm-pair support
        text = (out / "bonus_matrix.tsv").read_text()
        self.assertTrue(text.startswith("# HYB2 CPLfold bonus matrix\n"))
        self.assertIn(f"# sequence_length={self.length}\n", text)
        self.assertIn("# support_kernel=duplex\n", text)
        from cplfold.bonus import load_bonus_matrix_file
        loaded = load_bonus_matrix_file(str(out / "bonus_matrix.tsv"), self.length)
        module = _module()
        arms = module.collect_hyb_arms([str(self.project / "data" / "a.hyb"), str(self.external)], GENE, self.length)
        counts, _ = module.arm_pair_counts(self.sequence, arms["genome"], kernel="duplex")
        dense, _ = module.build_support_bonus_matrix(self.length, arms["genome"], "duplex", pairs=counts)
        np.fill_diagonal(dense, 0)
        self.assertLessEqual(float(np.abs(loaded - dense).max()), 1e-7)
        self.assertAlmostEqual(max(support), round(float(dense.max()), 6), places=5)
        # read back for the desktop: candidates, support and the matrix file
        _register(self.project, "cand1", result)
        record = read_structure(self.project, "cand1")["records"][0]
        self.assertEqual(len(record["candidates"]), len(candidates))
        self.assertEqual(record["selected_candidate"], 0)
        self.assertEqual(len(record["nucleotide_support"]), self.length)
        self.assertEqual(record["bonus_matrix_path"], str((out / "bonus_matrix.tsv").resolve()))
        # the raw HYB arms drawn under the arcs: every row, most frequent block first
        shown = record["arms"]["shown"]
        self.assertEqual(record["arms"]["rows"], sum(arms["genome"].values()))
        self.assertEqual(record["arms"]["unique"], len(arms["genome"]))
        self.assertEqual(sum(block[4] for block in shown), record["arms"]["rows"])
        self.assertEqual([block[4] for block in shown], sorted((block[4] for block in shown), reverse=True))
        self.assertTrue(all(1 <= b[0] <= b[1] <= self.length and 1 <= b[2] <= b[3] <= self.length for b in shown))

    def test_windows_and_sequence_only(self):
        from desktop.runtime.structure import read_structure
        windows = [{"start": 1, "end": 160}, {"start": 120, "end": 300}]
        result = handle(self._request(task_id="cand2", mode="windows", windows=windows, workers=2,
                                      parameters={"beam": 20}), repo_root=ROOT)
        self.assertTrue(result["ok"], result)
        out = self.project / "structures" / "cand2"
        self.assertTrue((out / "bonus_matrix_1-160.tsv").is_file())
        self.assertIn("# sequence_length=181\n", (out / "bonus_matrix_120-300.tsv").read_text())
        _register(self.project, "cand2", result)
        records = read_structure(self.project, "cand2")["records"]
        self.assertEqual([Path(r["bonus_matrix_path"]).name for r in records],
                         ["bonus_matrix_1-160.tsv", "bonus_matrix_120-300.tsv"])
        self.assertEqual([Path(r["cij_path"]).name for r in records], ["cij_1-160.tsv", "cij_120-300.tsv"])
        self.assertTrue(all(r["candidates"] for r in records))
        # sequence only: candidates without bonus, no matrix
        alone = handle(self._request(task_id="cand3", parameters={"evidence": "none", "beam": 20}), repo_root=ROOT)
        self.assertTrue(alone["ok"], alone)
        _register(self.project, "cand3", alone)
        record = read_structure(self.project, "cand3")["records"][0]
        self.assertTrue(record["candidates"])
        self.assertIsNone(record["candidates"][0]["bonus"])
        self.assertIsNone(record["nucleotide_support"])
        self.assertNotIn("bonus_matrix_path", record)
        self.assertNotIn("cij_path", record)
        self.assertFalse(list((self.project / "structures" / "cand3").glob("bonus_matrix*")))

    def test_bonus_matrix_name_is_not_a_path(self):
        from desktop.runtime.structure import read_structure
        result = handle(self._request(task_id="cand4", parameters={"beam": 20}), repo_root=ROOT)
        _register(self.project, "cand4", result)
        meta_path = self.project / "structures" / "cand4" / "meta.json"
        meta = json.loads(meta_path.read_text())
        meta["records"][0]["bonus_matrix"] = "../../project.json"
        meta["records"][0]["cij_file"] = "../../project.json"
        meta_path.write_text(json.dumps(meta))
        self.assertNotIn("bonus_matrix_path", read_structure(self.project, "cand4")["records"][0])
        self.assertNotIn("cij_path", read_structure(self.project, "cand4")["records"][0])


class SequenceOnlyTests(StructureRunTests):
    """CPLfold with parameters.evidence "none": no chimera is read."""

    def test_sequence_only(self):
        result = handle(self._request(task_id="seq1", parameters={"evidence": "none"}), repo_root=ROOT)
        self.assertTrue(result["ok"], result)
        meta = json.loads((self.project / "structures" / "seq1" / "meta.json").read_text())
        self.assertTrue(meta["evidence_inputs"]["rows"].startswith("none"))
        self.assertEqual(meta["records"][0]["pairs_with_bonus"], 0)
        # as the web's sequence-only CPLfold: no raw HYB data attached
        self.assertFalse((self.project / "structures" / "seq1" / "arms.json").exists())
        # an empty .hyb is no obstacle
        (self.project / "data" / "a.hyb").write_text("")
        self.external.write_text("")
        again = handle(self._request(task_id="seq2", parameters={"evidence": "none"}), repo_root=ROOT)
        self.assertTrue(again["ok"], again)


class PairedComradesTests(CofoldRunTests):
    """engine "comrades", mode "paired": the web's two-region COMRADES layouts."""

    def _paired(self, regions, **extra):
        return self._run(regions, engine="comrades", mode="paired", **extra)

    def test_long_range_and_intermolecular(self):
        from desktop.runtime.project import _structure_entry
        from desktop.runtime.structure import read_structure
        with (self.project / "data" / "ref.fa").open("a") as reference:
            reference.write(">not_selected\nN\n")
        result = self._paired([(GENE, 1, 60), (GENE, 170, 230)], task_id="pc1")
        self.assertTrue(result["ok"], result)
        out = self.project / "structures" / "pc1"
        meta = json.loads((out / "meta.json").read_text())
        self.assertEqual((meta["engine"], meta["mode"]), ("COMRADES(ViennaRNA)", "paired"))
        # only chimeras with one arm in each region; region 1 rows are not used
        self.assertIn("one arm in each region (9)", meta["evidence_inputs"]["rows"])
        record = meta["records"][0]
        self.assertEqual(record["comrades"]["evidence"]["inputRecords"], 9)
        self.assertEqual((record["cutpoint"], record["length"]), (60, 121))
        dbn = (out / "structure.dbn").read_text(encoding="utf-8").splitlines()
        self.assertEqual(dbn[1], self.one[:60] + "&" + self.one[169:230])
        self.assertIn("COMRADES(ViennaRNA), 37 °C", dbn[0])
        entry = _structure_entry(self.project.resolve(), "pc1", result)
        self.assertEqual(entry["mode"], "paired")
        manifest = json.loads((self.project / "project.json").read_text())
        manifest["structures"] = [entry]
        (self.project / "project.json").write_text(json.dumps(manifest))
        read = read_structure(self.project, "pc1")["records"][0]
        self.assertEqual(read["positions"][60], 170)
        # the raw HYB arms in A+B positions without the spacer: one arm in each
        # region, in the .hyb's arm order
        self.assertEqual(read["arms"]["rows"], 9)
        self.assertTrue(all(1 <= b[0] <= b[1] <= 60 < b[2] <= b[3] <= 121 or 1 <= b[2] <= b[3] <= 60 < b[0] <= b[1] <= 121
                            for b in read["arms"]["shown"]))
        # the fitted stems are pairs of the structure, on the RNA
        pairs = {tuple(p) for p in read["pairs"]}
        self.assertTrue({tuple(p) for p in meta["parameters"]["hard_pairs"]} <= pairs)
        inter = self._paired([(GENE, 1, 60), ("OTHER_RNA", 50, 110)], task_id="pc2")
        self.assertTrue(inter["ok"], inter)
        self.assertIn("one arm in each region (4)",
                      json.loads((self.project / "structures" / "pc2" / "meta.json").read_text())["evidence_inputs"]["rows"])

    def test_paired_rejects(self):
        failed = self._paired([(GENE, 100, 140), (GENE, 150, 168)], task_id="none")
        self.assertFalse(failed["ok"])
        self.assertIn("one arm in each", failed["error"])
        with self.assertRaises(ValueError):
            self._run([(GENE, 1, 60), (GENE, 170, 230)], engine="viennarna", mode="paired", task_id="bad")
        with (self.project / "data" / "ref.fa").open("a") as reference:
            reference.write("N\n")  # on OTHER_RNA, outside its selected window
        with self.assertRaisesRegex(ValueError, "OTHER_RNA.*unsupported symbols: N"):
            self._paired([(GENE, 1, 60), ("OTHER_RNA", 50, 110)], task_id="flank")
        with self.assertRaisesRegex(ValueError, "exceeds the COMRADES"):
            long = "".join(random.Random(1).choice("ACGU") for _ in range(3000))
            (self.project / "data" / "ref.fa").write_text(f">{GENE} test\n{long}\n")
            self._paired([(GENE, 1, 1500), (GENE, 1501, 3000)], task_id="long")
        # confirmed on the desktop (allow_long): 3,100 nt joined, then the evidence
        confirmed = self._paired([(GENE, 1, 1500), (GENE, 1501, 3000)], task_id="long", parameters={"allow_long": True})
        self.assertIn("one arm in each", confirmed["error"])
        from hyb2analysis.fold_text import FOLD_TEXT
        (self.project / "data" / "ref.fa").write_text(f">{GENE}\n{'G' * 10}{'C' * 10}\n")
        with mock.patch.dict(FOLD_TEXT, alphabet="ACG"), self.assertRaisesRegex(ValueError, "spacer contains unsupported symbols: U"):
            self._paired([(GENE, 1, 10), (GENE, 11, 20)], task_id="spacer")


class TwoStrandReviewTests(CofoldRunTests):
    """Overlapping regions and counted evidence (code review fixes)."""

    def test_overlapping_regions_are_drawn_on_ab_indices(self):
        from desktop.runtime.project import _structure_entry
        from desktop.runtime.structure import read_structure
        # the homodimer layout: the same region twice
        result = self._run([(GENE, 1, 60), (GENE, 1, 60)], task_id="ov1", engine="comrades", mode="paired")
        self.assertTrue(result["ok"], result)
        entry = _structure_entry(self.project.resolve(), "ov1", result)
        manifest = json.loads((self.project / "project.json").read_text())
        manifest["structures"] = [entry]
        (self.project / "project.json").write_text(json.dumps(manifest))
        record = read_structure(self.project, "ov1")["records"][0]
        self.assertEqual(record["positions"], list(range(1, 121)))
        self.assertEqual(len(set(record["positions"])), 120)
        for i, j in record["pairs"]:
            self.assertLess(i, j)
        meta = json.loads((self.project / "structures" / "ov1" / "meta.json").read_text())
        self.assertTrue(meta["records"][0]["overlapping_regions"])
        # the .ct keeps each base's position on its RNA
        ct = (self.project / "structures" / "ov1" / "structure.ct").read_text().splitlines()
        self.assertEqual((ct[1].split("\t")[5], ct[61].split("\t")[5]), ("1", "1"))

    def test_counted_evidence_matches_rows(self):
        import numpy as np
        module = _module()
        arms = [(5, 30, 70, 95)] * 4 + [(2, 12, 30, 40)] * 2 + [(65, 80, 100, 110)]
        counted = {}
        for arm in arms:
            counted[arm] = counted.get(arm, 0) + 1
        rows, summary_rows = module.build_cofold_hyb_bonus_matrix(120, 60, arms)
        blocks, summary_blocks = module.build_cofold_hyb_bonus_matrix(120, 60, counted)
        self.assertLessEqual(float(np.abs(rows - blocks).max()), 1e-6)
        for key in ("inputRecords", "uniqueBlocks", "meanArmLength"):
            self.assertAlmostEqual(summary_rows[key], summary_blocks[key])
        seq = _sequence(120, seed=2)
        common = {"sequence": seq[:60], "sequenceTwo": seq[60:], "evidenceMode": "hyb-blocks", "alpha": 0.5,
                  "allowPseudoknot": False, "maxSequenceLength": 120}
        by_rows = module.fold({**common, "evidenceArms": [dict(zip(("oneStart", "oneEnd", "twoStart", "twoEnd"), a)) for a in arms]})
        by_blocks = module.fold({**common, "evidenceArmCounts": [[*a, n] for a, n in counted.items()]})
        self.assertEqual(by_rows["dotBracket"], by_blocks["dotBracket"])
        self.assertEqual(by_rows["evidence"]["inputRecords"], 7)
        with self.assertRaises(ValueError):
            module.fold({**common, "evidenceArmCounts": [[55, 65, 70, 80, 1]]})  # an arm across the break
