import io
import json
import os
import sys
import random
import tempfile
import unittest
import zipfile
from pathlib import Path

from desktop.runtime.bridge import handle
from desktop.runtime.project import new_project

ROOT = Path(__file__).resolve().parents[3]
GENE_A, GENE_B = "TEST_A_virusRNA", "TEST_B_virusRNA"


def _random(length, seed):
    rng = random.Random(seed)
    return "".join(rng.choice("ACGU") for _ in range(length))


def _row(name, g1, s1, e1, g2, s2, e2, energy="-10.5", end="\n"):
    return f"{name}\tACGU\t{energy}\t{g1}\t1\t20\t{s1}\t{e1}\t1e-5\t{g2}\t21\t40\t{s2}\t{e2}\t1e-5\t\t-10\tType_1{end}"


class BatchEnergyTests(unittest.TestCase):
    """batch_energy_run through the bridge on a one-sample project."""

    def setUp(self):
        from desktop.runtime.samples import add_reference, add_sample

        self.tmp = tempfile.TemporaryDirectory()
        base = Path(self.tmp.name)
        # A non-ASCII folder, as under a Chinese user name: 丁 is E4 B8 81 in
        # UTF-8, which Windows' cp1252 cannot decode and cp936 misreads.
        self.project = base / "丁.hyb2proj"
        new_project(self.project, "Batch energy")
        self.seq_a, self.seq_b = _random(400, 1), _random(300, 2).replace("U", "T")  # B written as DNA
        ref = base / "ref.fa"
        ref.write_text(f">{GENE_A}\n{self.seq_a}\n>{GENE_B}\n{self.seq_b}\n")
        reference = add_reference(self.project, ref, mode="linked")["reference"]
        self.lines = [
            "# a comment line\n",
            _row("1_1", GENE_A, 10, 30, GENE_A, 200, 222),
            _row("2_1", GENE_A, 10, 30, "MISSING_RNA", 5, 20),
            "not a hyb line\n",
            _row("3_1", GENE_A, 390, 420, GENE_A, 1, 20),  # past the end of A
            _row("4_6", GENE_A, 50, 70, GENE_B, 100, 125, energy=".", end="\r\n"),
        ]
        self.hyb = base / "s.hyb"
        self.hyb.write_bytes("".join(self.lines).encode())
        self.sample = add_sample(self.project, self.hyb, name="s1", reference_id=reference["id"], gene_id=GENE_A,
                                 mode="linked")["id"]

    def tearDown(self):
        from hyb2analysis import query

        query.close_all()  # Windows cannot delete an index that is still open
        self.tmp.cleanup()

    def _run(self, task_id, **extra):
        run = self.project / "runs" / task_id
        run.mkdir(parents=True)
        # The shell's status.json: UTF-8, naming the run directory.
        (run / "status.json").write_bytes(json.dumps({"status": "running", "run_dir": str(run)}, ensure_ascii=False).encode())
        request = {"operation": "batch_energy_run", "project_path": str(self.project), "task_id": task_id,
                   "run_dir": str(run), "sample_id": self.sample}
        request.update(extra)
        return handle(request, repo_root=ROOT), run

    def _audit(self, run):
        lines = (run / "audit.tsv").read_text().splitlines()
        self.assertEqual(lines[0], "line\tid\tstatus\told_energy\tnew_energy\tnote")
        return [line.split("\t") for line in lines[1:]]

    def test_rnacofold_all_records(self):
        from desktop.runtime.energy import cofold
        from desktop.runtime.project import load_manifest

        built = handle({"operation": "analysis_index_build", "project_path": str(self.project), "sample_id": self.sample,
                        "task_id": "index-1", "run_dir": str(self._mkrun("index-1"))}, repo_root=ROOT)
        self.assertTrue(built["ok"], built)
        original = self.hyb.read_bytes()
        before = load_manifest(self.project)["samples"][0]
        old_index = self.project / before["outputs"]["index"]
        old_index_bytes = old_index.read_bytes()

        result, run = self._run("batch-energy-1", parameters={"engine": "rnacofold"})
        self.assertTrue(result["ok"], result)
        self.assertEqual((result["summary"]["updated"], result["summary"]["unchanged"]), (2, 2))
        self.assertTrue(result["message"].endswith("; 2 valid rows unchanged. Comments and unparsed source lines are preserved. "
                                                   "Download the audit for details."), result["message"])
        one =cofold(self.seq_a[9:30], self.seq_a[199:222])
        four = cofold(self.seq_a[49:70], self.seq_b[99:125].replace("T", "U"))
        out = (run / "energies.hyb").read_bytes().decode()
        want = list(self.lines)
        want[1] = want[1].replace("\t-10.5\t", "\t%.2f\t" % one, 1)
        want[5] = want[5].replace("\t.\t", "\t%.2f\t" % four, 1)
        self.assertEqual(out, "".join(want))  # comments, invalid rows and the CRLF kept
        audit = self._audit(run)
        self.assertEqual([(r[0], r[1], r[2]) for r in audit],
                         [("2", "1_1", "updated"), ("3", "2_1", "unchanged"), ("5", "3_1", "unchanged"), ("6", "4_6", "updated")])
        self.assertEqual(audit[1][5], "No mapped FASTA for MISSING_RNA")
        self.assertEqual(audit[2][5], "Interval exceeds FASTA length")
        self.assertEqual((audit[3][3], audit[3][4]), (".", "%.2f" % four))
        meta = json.loads((run / "parameters.json").read_text())
        self.assertEqual((meta["engine"], meta["records"], meta["minimumLoop"], meta["updated"]), ("ViennaRNA RNAcofold", "all", 3, 2))
        with zipfile.ZipFile(run / "hyb2-energies-rnacofold.zip") as zf:
            self.assertEqual(sorted(zf.namelist()), ["hyb2-energies-rnacofold/audit.tsv", "hyb2-energies-rnacofold/cij.tsv",
                                                     "hyb2-energies-rnacofold/energies.hyb",
                                                     "hyb2-energies-rnacofold/parameters.json"])
            self.assertEqual(zf.read("hyb2-energies-rnacofold/energies.hyb").decode(), out)
        self.assertEqual(json.loads((run / "result.json").read_text())["outputs"]["hyb"], str((run / "energies.hyb").resolve()))
        self.assertTrue((run / "progress.json").is_file())

        # The table, raw-row exports and later filtered calculations must all
        # read the working copy, without changing the input or its old index.
        after = load_manifest(self.project)["samples"][0]
        self.assertEqual(after["reads"], before["reads"])
        self.assertEqual(self.hyb.read_bytes(), original)
        self.assertEqual(old_index.read_bytes(), old_index_bytes)
        query = {"operation": "analysis_hybrids", "project_path": str(self.project), "sample_ids": [self.sample],
                 "limit": 100, "with_raw": True}
        rows = handle(query, repo_root=ROOT)["result"]["rows"]
        self.assertEqual([r["dg"] for r in rows], [float(f"{one:.2f}"), -10.5, -10.5, float(f"{four:.2f}")])
        self.assertEqual([r["raw"] for r in rows], [want[i].rstrip("\r\n") for i in (1, 2, 4, 5)])
        self.assertEqual(self.project / after["outputs"]["hyb"], run / "energies.hyb")
        self.assertNotEqual(after["outputs"]["index"], before["outputs"]["index"])
        self.assertEqual(after["stages"]["index"]["status"], "succeeded")
        again, next_run = self._run("batch-energy-2", parameters={"engine": "rnaduplex", "records": "filtered",
                                                               "filters": {"min_reads": 3}})
        self.assertTrue(again["ok"], again)
        self.assertEqual(self._audit(next_run)[0][2:5], ["unchanged", f"{one:.2f}", f"{one:.2f}"])
        self.assertEqual(self.hyb.read_bytes(), original)
        self.assertEqual((run / "energies.hyb").read_bytes().decode(), out)

    def test_failed_publication_keeps_the_active_dataset(self):
        from unittest.mock import patch

        from desktop.runtime import batch_energy
        from desktop.runtime.project import load_manifest

        built = handle({"operation": "analysis_index_build", "project_path": str(self.project), "sample_id": self.sample,
                        "task_id": "index-1", "run_dir": str(self._mkrun("index-1"))}, repo_root=ROOT)
        self.assertTrue(built["ok"], built)
        before = load_manifest(self.project)["samples"][0]
        old_index = self.project / before["outputs"]["index"]
        original_index = old_index.read_bytes()
        original_source = self.hyb.read_bytes()
        _, index, _ = batch_energy._pipeline_modules(ROOT)
        build, write = index.build, batch_energy._atomic_write_json

        for failure in ("index", "result", "reference", "sample", "cancel", "source"):
            with self.subTest(failure=failure):
                task_id = "fail-" + failure
                expected = load_manifest(self.project)

                def build_with_interference(*args, **kwargs):
                    nonlocal expected
                    if failure == "index":
                        raise OSError("index write failed")
                    result = build(*args, **kwargs)
                    if failure == "reference":
                        changed = handle({"operation": "set_reference_match", "project_path": str(self.project),
                                          "reference_id": before["reference_id"], "rna": GENE_A, "sequence": GENE_B},
                                         repo_root=ROOT)
                        self.assertTrue(changed["ok"], changed)
                    elif failure == "sample":
                        # Simulate another index task finishing before publication.
                        def finish(manifest):
                            manifest["samples"][0]["stages"]["index"]["task_id"] = "newer-index"
                        batch_energy._mutate_manifest(self.project, finish)
                    elif failure == "cancel":
                        write(self.project / "runs" / task_id / "status.json", {"status": "cancelled"})
                    elif failure == "source":
                        self.hyb.write_bytes(original_source + b"# edited while indexing\n")
                    expected = load_manifest(self.project)
                    return result

                def write_result(path, value):
                    if failure == "result" and value.get("ok"):
                        raise OSError("result write failed")
                    return write(path, value)

                with patch.object(index, "build", build_with_interference), \
                        patch.object(batch_energy, "_atomic_write_json", write_result):
                    result, run = self._run(task_id, parameters={"engine": "rnacofold"})
                self.assertFalse(result["ok"], result)
                self.assertEqual(load_manifest(self.project), expected)
                self.assertEqual(old_index.read_bytes(), original_index)
                self.assertEqual(self.hyb.read_bytes(), original_source + (b"# edited while indexing\n" if failure == "source" else b""))
                self.assertFalse(json.loads((run / "result.json").read_text())["ok"])
                self.assertEqual(load_manifest(self.project)["samples"][0]["outputs"], before["outputs"])

        # A valid retry publishes normally after failed or cancelled runs.
        result, run = self._run("recovered", parameters={"engine": "rnacofold"})
        self.assertTrue(result["ok"], result)
        self.assertEqual(self.project / load_manifest(self.project)["samples"][0]["outputs"]["hyb"], run / "energies.hyb")
        self.assertEqual(old_index.read_bytes(), original_index)

    def test_changed_source_does_not_publish_energies(self):
        import gzip
        from unittest.mock import patch

        from desktop.runtime import batch_energy
        from desktop.runtime.project import load_manifest
        from desktop.runtime.samples import add_sample

        original = list(self.lines)
        original[1] = original[1].replace("\t-10.5\t", "\t.\t", 1)
        data = "".join(original).encode()
        # Both computed rows have the same old energy. Checking only column 3
        # misses this exchange and assigns each row the other row's energy.
        swapped = list(original)
        swapped[1], swapped[5] = swapped[5], swapped[1]
        variants = {
            "unchanged": data,
            "reordered": "".join(swapped).encode(),
            "truncated": "".join(original[:-1]).encode(),
            "unmapped-row": data.replace(b"MISSING_RNA", b"OTHER_RNA"),
            "comment": data.replace(b"a comment", b"a changed comment"),
        }
        fold = batch_energy.fold_pairs
        reference = load_manifest(self.project)["references"][0]["id"]
        for compressed in (False, True):
            source = self.hyb.with_suffix(".hyb.gz") if compressed else self.hyb
            for name, changed in variants.items():
                with self.subTest(compressed=compressed, change=name):
                    source.write_bytes(gzip.compress(data) if compressed else data)
                    # A successful run now switches that sample's working
                    # copy, so each source-change case needs its own sample.
                    self.sample = add_sample(self.project, source, name=f"source-{compressed}-{name}",
                                             reference_id=reference, gene_id=GENE_A, mode="linked")["id"]
                    energies = []

                    def change_after_fold(pairs, engine):
                        values = fold(pairs, engine)
                        energies.extend(energy for energy, _ in values)
                        source.write_bytes(gzip.compress(changed) if compressed else changed)
                        return values

                    with patch.object(batch_energy, "fold_pairs", change_after_fold):
                        result, run = self._run(f"changed-{compressed}-{name}", parameters={"engine": "rnacofold"})
                    self.assertEqual(len(energies), 2)
                    self.assertNotEqual(energies[0], energies[1])
                    self.assertEqual(gzip.decompress(source.read_bytes()) if compressed else source.read_bytes(), changed)
                    if name == "unchanged":
                        self.assertTrue(result["ok"], result)
                        self.assertEqual([row[4] for row in self._audit(run) if row[2] == "updated"],
                                         [f"{value:.2f}" for value in energies])
                        continue
                    self.assertFalse(result["ok"], result)
                    self.assertIn("changed", result["error"].lower())
                    for output in ("energies.hyb", ".energies.hyb.tmp", "audit.tsv", "cij.tsv", "parameters.json",
                                   "hyb2-energies-rnacofold.zip"):
                        self.assertFalse((run / output).exists(), output)
                    self.assertFalse(json.loads((run / "result.json").read_text())["ok"])

    def test_changed_reference_does_not_publish_zero_pair_support(self):
        from unittest.mock import patch

        from desktop.runtime import batch_energy
        from desktop.runtime.project import load_manifest

        self.hyb.write_text(_row("empty_1", GENE_A, 1, 3, GENE_B, 1, 3))
        original = self.hyb.read_bytes()
        reference = self.hyb.with_name("ref.fa")
        fold = batch_energy.fold_pairs
        for engine in ("rnacofold", "rnaduplex"):
            with self.subTest(engine=engine):
                reference.write_text(f">{GENE_A}\nAAA\n>{GENE_B}\nAAA\n")
                before = load_manifest(self.project)

                def change_after_fold(pairs, engine):
                    values = fold(pairs, engine)
                    self.assertEqual(values[0][1], [])
                    reference.write_text(f">{GENE_A}\nAAA\n>{GENE_B}\nUUU\n# changed\n")
                    return values

                with patch.object(batch_energy, "fold_pairs", change_after_fold):
                    result, run = self._run("reference-" + engine, parameters={"engine": engine})
                self.assertFalse(result["ok"], result)
                self.assertIn("Reference changed", result["error"])
                self.assertEqual(load_manifest(self.project), before)
                self.assertEqual(self.hyb.read_bytes(), original)
                for name in ("energies.hyb", "cij.tsv", f"hyb2-energies-{engine}.zip"):
                    self.assertFalse((run / name).exists(), name)

    def test_batch_uses_the_selected_reference_match_for_each_arm(self):
        from desktop.runtime.energy import cofold
        from desktop.runtime.project import load_manifest

        ref = load_manifest(self.project)["references"][0]["id"]
        for rna, target in [(GENE_A, GENE_B), (GENE_B, "")]:
            handle({"operation": "set_reference_match", "project_path": str(self.project),
                    "reference_id": ref, "rna": rna, "sequence": target}, repo_root=ROOT)
        result, run = self._run("mapped", parameters={"engine": "rnacofold"})
        self.assertEqual(result["summary"]["updated"], 1)
        audit = self._audit(run)
        self.assertEqual(audit[0][4], "%.2f" % cofold(self.seq_b[9:30].replace("T", "U"), self.seq_b[199:222].replace("T", "U")))
        self.assertIn("not matched", audit[3][5])

    def test_only_selected_arms_follow_the_shared_alphabet(self):
        from unittest.mock import patch

        from desktop.runtime.energy import cofold
        from desktop.runtime.samples import add_sample
        from hyb2analysis.fold_text import FOLD_TEXT

        ref = self.hyb.with_name("toy.fa")
        ref.write_text(">toy\nNacgggTcccgc?\n")
        rows = [
            _row("1_1", "toy", 2, 7, "toy", 8, 12),  # T in arm 1
            _row("2_1", "toy", 2, 6, "toy", 7, 12),  # T in arm 2
            _row("3_1", "toy", 2, 6, "toy", 8, 12),  # T, N and ? outside the windows
        ]
        hyb = ref.with_suffix(".hyb")
        hyb.write_bytes("".join(rows).encode())
        sample = add_sample(self.project, hyb, reference=ref, gene_id="toy")["id"]
        with patch.dict(FOLD_TEXT, alphabet="ACG"):
            result, run = self._run("batch-windows", sample_id=sample, parameters={"engine": "rnacofold"})

        self.assertTrue(result["ok"], result)
        energy = "%.2f" % cofold("ACGGG", "CCCGC")
        note = "Unsupported or ambiguous reference bases"
        self.assertEqual(self._audit(run), [["1", "1_1", "unchanged", "-10.5", "-10.5", note],
                                            ["2", "2_1", "unchanged", "-10.5", "-10.5", note],
                                            ["3", "3_1", "updated", "-10.5", energy, ""]])
        expected = rows[0] + rows[1] + rows[2].replace("\t-10.5\t", f"\t{energy}\t", 1)
        self.assertEqual((run / "energies.hyb").read_bytes(), expected.encode())

    def test_parallel_workers_match(self):
        from desktop.runtime.project import load_manifest
        from desktop.runtime.samples import add_sample

        reference = load_manifest(self.project)["references"][0]["id"]
        for engine, size in (("rnacofold", 65), ("rnaduplex", 1001)):
            with self.subTest(engine=engine):
                # Multiple chunks, including duplicate loci and a partial last chunk.
                self.hyb.write_text("".join(_row(f"{i}_1", GENE_A, i % 65 + 1, i % 65 + 20,
                                                GENE_B, i % 65 + 50, i % 65 + 70) for i in range(size)))
                sample = add_sample(self.project, self.hyb, name=engine, reference_id=reference, gene_id=GENE_A,
                                    mode="linked")["id"]
                one, run_one = self._run(engine + "-1", sample_id=sample, parameters={"engine": engine})
                two, run_two = self._run(engine + "-2", sample_id=sample, parameters={"engine": engine}, workers=2)
                self.assertTrue(one["ok"] and two["ok"], (one, two))
                self.assertEqual(two["summary"]["workers"], min(2, os.cpu_count() or 1))
                self.assertEqual(one["cij"], two["cij"])
                for name in ("energies.hyb", "cij.tsv"):
                    self.assertEqual((run_one / name).read_bytes(), (run_two / name).read_bytes())

    def test_cij_counts_use_mapped_positions_and_selected_row_weights(self):
        from desktop.runtime.samples import add_reference, add_sample

        ref = self.hyb.with_name("cij.fa")
        ref.write_text(">ref_A\nAAAGGGAAAA\n>ref_B\nUUCCCUU\n>ref_C\nUUCCCUU\n>hairpin\nGGGAAACCC\n>homodimer\nGGGCCC\n")
        reference = add_reference(self.project, ref, mode="linked")["reference"]["id"]
        for rna, target in (("alias_A", "ref_A"), ("alias_B", "ref_B")):
            handle({"operation": "set_reference_match", "project_path": str(self.project),
                    "reference_id": reference, "rna": rna, "sequence": target}, repo_root=ROOT)
        source = self.hyb.with_name("cij.hyb")
        source.write_text("".join([
            _row("support_1", "alias_A", 4, 6, "alias_B", 3, 5),
            _row("repeat_9", "alias_A", 4, 6, "alias_B", 3, 5),
            _row("reverse_2", "alias_B", 3, 5, "alias_A", 4, 6),
            _row("other_1", "alias_A", 4, 6, "ref_C", 3, 5),
            _row("internal_1", "hairpin", 1, 9, "alias_A", 1, 3),
            _row("empty_1", "alias_A", 1, 3, "alias_A", 7, 9),
            _row("homodimer_1", "homodimer", 1, 6, "homodimer", 1, 6),
            _row("unmapped_1", "alias_A", 4, 6, "missing", 3, 5),
        ]))
        original = source.read_bytes()
        header = "reference_i\tposition_i\treference_j\tposition_j\tCij\n"
        # The two physical mirror pairs of each homodimer coordinate both
        # contribute, as in the existing CLI support kernels (not deduplicated).
        expected = (header + "".join(f"ref_A\t{i}\tref_B\t{j}\t3\n" for i, j in ((4, 5), (5, 4), (6, 3))) +
                    "".join(f"homodimer\t{i}\thomodimer\t{j}\t2\n" for i, j in ((1, 6), (2, 5), (3, 4))) +
                    "".join(f"ref_A\t{i}\tref_C\t{j}\t1\n" for i, j in ((4, 5), (5, 4), (6, 3))))
        for engine in ("rnacofold", "rnaduplex"):
            with self.subTest(engine=engine):
                sample = add_sample(self.project, source, name=engine, reference_id=reference,
                                    gene_id="alias_A", mode="linked")["id"]
                result, run = self._run("cij-" + engine, sample_id=sample, parameters={"engine": engine})
                self.assertTrue(result["ok"], result)
                self.assertIn("cij", result, "binding-energy results must retain their pair evidence")
                self.assertEqual({key: value for key, value in result["cij"].items() if key != "preview"},
                                 {"evaluatedRecords": 7, "recordsWithPairs": 5, "supportedPairs": 9,
                                  "observations": 18, "maximumCount": 3})
                self.assertEqual(Path(result["outputs"]["cij"]).read_text(), expected)
                self.assertEqual(result["cij"]["preview"][0],
                                 {"referenceI": "ref_A", "positionI": 4, "referenceJ": "ref_B", "positionJ": 5, "count": 3})
                with zipfile.ZipFile(result["outputs"]["zip"]) as archive:
                    self.assertEqual(archive.read(f"hyb2-energies-{engine}/cij.tsv").decode(), expected)
                metadata = json.loads((run / "parameters.json").read_text())
                self.assertEqual(metadata["cij"]["supportedPairs"], 9)
                self.assertNotIn("preview", metadata["cij"])
                if engine == "rnacofold":
                    self.assertEqual(self._audit(run)[4][4], "-1.20", "internal pairs lower energy but add no Cij")
                else:
                    self.assertEqual(self._audit(run)[4][2], "unchanged")

                filtered, _ = self._run("cij-filtered-" + engine, sample_id=sample,
                                        parameters={"engine": engine, "records": "filtered", "filters": {"min_reads": 3}})
                self.assertTrue(filtered["ok"], filtered)
                self.assertEqual(filtered["cij"]["evaluatedRecords"], 1)
                self.assertEqual(filtered["cij"]["observations"], 3, "read multiplicity 9 is not Cij weight")
                self.assertEqual(Path(filtered["outputs"]["cij"]).read_text(), header +
                                 "".join(f"ref_A\t{i}\tref_B\t{j}\t1\n" for i, j in ((4, 5), (5, 4), (6, 3))))
                empty, _ = self._run("cij-empty-" + engine, sample_id=sample,
                                     parameters={"engine": engine, "records": "filtered", "filters": {"min_reads": 100}})
                self.assertTrue(empty["ok"], empty)
                self.assertEqual(empty["cij"]["evaluatedRecords"], 0, "uncomputed is distinct from zero support")
                self.assertEqual(empty["cij"]["preview"], [])
                self.assertEqual(Path(empty["outputs"]["cij"]).read_text(), header)
                self.assertEqual(source.read_bytes(), original)

    def test_filtered_records_use_the_index(self):
        built = handle({"operation": "analysis_index_build", "project_path": str(self.project), "sample_id": self.sample,
                        "task_id": "index-1", "run_dir": str(self._mkrun("index-1"))}, repo_root=ROOT)
        self.assertTrue(built["ok"], built)
        result, run = self._run("batch-energy-1", parameters={"engine": "rnacofold", "records": "filtered",
                                                               "filters": {"min_reads": 3}})
        self.assertTrue(result["ok"], result)
        audit = self._audit(run)
        self.assertEqual([r[2] for r in audit], ["unchanged", "unchanged", "unchanged", "updated"])
        self.assertEqual(audit[0][5], "not selected by the Interactions filters")
        self.assertEqual(json.loads((run / "parameters.json").read_text())["filters"], {"min_reads": 3})
        # the Interactions page's RNA with arm positions (web semantics): the
        # RNA on either arm, each range on its own arm
        for task, filters, want in (("batch-energy-3", {"gene": GENE_B, "region": {"x": [50, 60]}}, "4_6"),
                                    ("batch-energy-4", {"gene": GENE_A, "region": {"y": [195, 200]}}, "1_1")):
            result, run = self._run(task, parameters={"engine": "rnacofold", "records": "filtered", "filters": filters})
            self.assertTrue(result["ok"], result)
            self.assertEqual([r[1] for r in self._audit(run) if r[2] == "updated"], [want], filters)
        # A working .hyb changed after its index was built is refused; the
        # original input is no longer the active dataset after calculation.
        active = Path(result["outputs"]["hyb"])
        active.write_bytes(active.read_bytes() + b"\n")
        stale, _ = self._run("batch-energy-2", parameters={"records": "filtered", "filters": {}})
        self.assertFalse(stale["ok"])
        self.assertIn("rebuild the index", stale["error"])

    def test_rnaduplex_default(self):
        """Default RNAduplex (bundled ViennaRNA); arms that
        form no pair keep the row's energy."""
        from unittest import mock

        import RNA

        result, run = self._run("batch-energy-1", workers=2)
        self.assertTrue(result["ok"], result)
        self.assertEqual((result["summary"]["updated"], result["summary"]["unchanged"]), (2, 2))
        self.assertEqual(result["summary"]["engine_name"], "ViennaRNA RNAduplex")
        dg = lambda a, b: "%.2f" % RNA.duplexfold(a, b).energy  # noqa: E731
        out = (run / "energies.hyb").read_bytes().decode()
        want = list(self.lines)
        want[1] = want[1].replace("\t-10.5\t", "\t%s\t" % dg(self.seq_a[9:30], self.seq_a[199:222]), 1)
        want[5] = want[5].replace("\t.\t", "\t%s\t" % dg(self.seq_a[49:70], self.seq_b[99:125].replace("T", "U")), 1)
        self.assertEqual(out, "".join(want))
        meta = json.loads((run / "parameters.json").read_text())
        self.assertEqual((meta["engineVersion"], meta["executable"], meta["cplcofold"]), ("ViennaRNA " + RNA.__version__, None, None))
        self.assertTrue((run / "hyb2-energies-rnaduplex.zip").is_file())

        # arms with no pair: kept, and the audit says why
        from desktop.runtime import batch_energy
        with mock.patch.object(batch_energy, "fold_pairs", lambda pairs, engine: [(None, []) for _ in pairs]):
            result, run = self._run("batch-energy-2", parameters={"engine": "rnaduplex"})
        self.assertEqual((result["summary"]["updated"], result["summary"]["unchanged"]), (0, 4))
        self.assertEqual(self._audit(run)[0][5], "RNAduplex found no pair between the arms")
        self.assertEqual(result["cij"]["evaluatedRecords"], 2)
        self.assertEqual(result["cij"]["supportedPairs"], 0)

        # without ViennaRNA the run fails and says so
        with mock.patch.dict(sys.modules, {"RNA": None}):
            result, run = self._run("batch-energy-3", parameters={"engine": "rnaduplex"})
        self.assertFalse(result["ok"])
        self.assertIn("RNAduplex", result["error"])

    def test_rejects_bad_requests(self):
        base = {"operation": "batch_energy_run", "project_path": str(self.project), "sample_id": self.sample}
        for engine in ("cplcofold", "cplcofold-pk"):
            with self.subTest(engine=engine), self.assertRaisesRegex(ValueError, "engine must be rnacofold or rnaduplex"):
                handle({**base, "parameters": {"engine": engine, "records": "filtered"}}, repo_root=ROOT)
        for bad in ({"engine": "linearfold"}, {"records": "some"}, {"other": 1}, {"records": "filtered", "filters": []}):
            with self.assertRaises(ValueError):
                handle({**base, "parameters": bad}, repo_root=ROOT)
        with self.assertRaises(ValueError):
            handle({**base, "sample_id": "nope"}, repo_root=ROOT)
        # no analysis index yet: the filtered mode says so in result.json
        result, run = self._run("batch-energy-1", parameters={"records": "filtered", "filters": {}})
        self.assertFalse(result["ok"])
        self.assertIn("no analysis index", json.loads((run / "result.json").read_text())["error"])

    def test_non_finite_energy_keeps_the_row(self):
        from unittest import mock

        from desktop.runtime import batch_energy

        real = batch_energy.fold_pairs

        def fold(pairs, engine):
            values = real(pairs, engine)
            return [(float("nan"), values[0][1])] + values[1:]

        with mock.patch.object(batch_energy, "fold_pairs", fold):
            result, run = self._run("batch-energy-1", parameters={"engine": "rnacofold"})
        self.assertTrue(result["ok"], result)
        self.assertEqual((result["summary"]["updated"], result["summary"]["unchanged"]), (1, 3))
        self.assertEqual(result["cij"]["evaluatedRecords"], 1)
        self.assertTrue(all(row["referenceJ"] == GENE_B for row in result["cij"]["preview"]))
        audit = self._audit(run)
        self.assertEqual((audit[0][2], audit[0][4], audit[0][5]), ("unchanged", "-10.5", "invalid energy returned"))
        self.assertEqual(audit[3][2], "updated")
        out = (run / "energies.hyb").read_bytes().decode().splitlines(keepends=True)
        self.assertEqual(out[1], self.lines[1])  # its energy is kept

    def test_failing_chunk_cancels_the_others(self):
        from concurrent.futures import Future
        from unittest import mock

        from desktop.runtime import batch_energy

        pools = []

        class Pool:
            def __init__(self, *args, **kwargs):
                self.futures, self.shutdowns = [], []
                pools.append(self)

            def submit(self, fn, start, pairs, engine):
                future = Future()
                if not self.futures:
                    future.set_exception(RuntimeError("fold crashed"))
                self.futures.append(future)  # the others never finish
                return future

            def shutdown(self, wait=True, cancel_futures=False):
                self.shutdowns.append((wait, cancel_futures))

        with mock.patch.object(batch_energy, "ProcessPoolExecutor", Pool), \
                mock.patch.dict(batch_energy.ENGINES["rnacofold"], {"chunk": 1}):
            result, run = self._run("batch-energy-1", parameters={"engine": "rnacofold"}, workers=2)
        self.assertFalse(result["ok"])
        self.assertIn("fold crashed", json.loads((run / "result.json").read_text())["error"])
        self.assertEqual(pools[0].shutdowns, [(False, True)])

    def _mkrun(self, task_id):
        run = self.project / "runs" / task_id
        run.mkdir(parents=True)
        return run


class RewriteTests(unittest.TestCase):
    def test_only_column_three_changes(self):
        from desktop.runtime.batch_energy import rewrite_energy

        self.assertEqual(rewrite_energy(b"a\tb\t-1\td\te\r\n", -12.345), b"a\tb\t-12.35\td\te\r\n")
        self.assertEqual(rewrite_energy(b"a\tb\t.\td", 0.0), b"a\tb\t0.00\td")


if __name__ == "__main__":
    unittest.main()
