import gzip
import json
import os
import random
import shutil
import subprocess
import sys
import tempfile
import unittest
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from threading import Barrier, Lock
from unittest.mock import patch

from desktop.runtime.bridge import handle
from desktop.runtime.project import load_manifest, new_project, register_task_run, validate_project_directory

ROOT = Path(__file__).resolve().parents[3]
GENE = "TEST_virusRNA"
LENGTH = 2000


def _rows(seed, enriched):
    """Random intramolecular hybrids; ``enriched`` adds a block at 300x1500."""
    rng = random.Random(seed)
    rows = []
    for k in range(3000):
        a0 = rng.randint(1, LENGTH - 60)
        b0 = rng.randint(1, LENGTH - 60)
        rows.append((a0, a0 + rng.randint(15, 40), b0, b0 + rng.randint(15, 40)))
    for _ in range(enriched):
        a0 = 300 + rng.randint(0, 20)
        b0 = 1500 + rng.randint(0, 20)
        rows.append((a0, a0 + 25, b0, b0 + 25))
    return "".join(f"{k}_1\tACGU\t.\t{GENE}\t1\t20\t{a0}\t{a1}\t1e-5\t{GENE}\t21\t40\t{b0}\t{b1}\t1e-5\t\t-10\tType_1\n"
                   for k, (a0, a1, b0, b1) in enumerate(rows))


class CompareRunTests(unittest.TestCase):
    def setUp(self):
        from desktop.runtime.samples import add_reference, add_sample

        self.tmp = tempfile.TemporaryDirectory()
        base = Path(self.tmp.name)
        self.project = base / "p.hyb2proj"
        new_project(self.project, "Compare")
        ref = base / "ref.fa"
        ref.write_text(f">{GENE}\n" + "ACGU" * (LENGTH // 4) + "\n")
        reference = add_reference(self.project, ref, mode="linked")["reference"]
        self.ids = []
        for name, seed, enriched in (("a1", 1, 300), ("a2", 2, 280), ("a3", 5, 320), ("b1", 3, 0), ("b2", 4, 0)):
            path = base / f"{name}.hyb"
            path.write_text(_rows(seed, enriched))
            sample = add_sample(self.project, path, name=name, reference_id=reference["id"], gene_id=GENE,
                                condition=name[0], mode="linked")
            self.ids.append(sample["id"])

    def tearDown(self):
        self.tmp.cleanup()

    def _request(self, **extra):
        request = {"operation": "compare_run", "project_path": str(self.project), "task_id": "cmp1",
                   "samples_one": self.ids[:3], "samples_two": self.ids[3:],
                   "parameters": {"label_one": "A", "label_two": "B"}}
        request.update(extra)
        return request

    def test_run_register_list_and_read(self):
        # Existing projects may carry contacts made by the old permissive
        # parser. With HYB available, those stale counts must not be reused.
        manifest = load_manifest(self.project)
        first = manifest["samples"][0]
        source = self.project / first["reads"]["path"]
        valid_lines = source.read_text().splitlines()
        expected_total = sum((int(f[7]) // 10 - int(f[6]) // 10 + 1) *
                             (int(f[13]) // 10 - int(f[12]) // 10 + 1)
                             for f in (line.split("\t") for line in valid_lines))
        with source.open("a") as stream:
            stream.write("#" + valid_lines[0] + "\n")
        stale = self.project / "stale.contact.txt"
        stale.write_text("# old contact\nx\ty\tcount\n10\t30\t999999\n")
        first.setdefault("outputs", {})["contact"] = "stale.contact.txt"
        (self.project / "project.json").write_text(json.dumps(manifest))
        result = handle(self._request(), repo_root=ROOT)
        self.assertTrue(result["ok"], result)
        out = self.project / "comparisons" / "cmp1"
        for name in ("results.tsv", "significant.tsv", "interactions.tsv", "similarity.tsv", "summary.json"):
            self.assertTrue((out / name).is_file(), name)
        # Contact counts are rebuilt from valid records, including old projects.
        self.assertEqual(len(list((out / "contacts").glob("*.contact.txt"))), 5)
        self.assertEqual(sum(_cells(out / "contacts" / f"{self.ids[0]}.{GENE}.contact.txt").values()), expected_total)
        self.assertIn("999999", stale.read_text())  # do not overwrite the old output
        summary = json.loads((out / "summary.json").read_text())
        self.assertEqual(summary["label_one"], "A")
        # target-RNA library sizes: each sample's records (the appended comment is not one)
        self.assertEqual((summary["normalization"], summary["library_sizes"]),
                         ("hyb-target-rna", [3300, 3280, 3320, 3000, 3000]))
        self.assertGreater(summary["significant_up"], 0)
        self.assertGreater(summary["interactions_up"], 0)
        interactions = (out / "interactions.tsv").read_text().splitlines()
        top = interactions[1].split("\t")
        self.assertEqual(top[0], "up")
        self.assertTrue(280 <= int(top[1]) <= 350 and 1480 <= int(top[2]) <= 1550, top)

        # what the desktop scheduler does when the task ends
        run_dir = Path(result["run_dir"])
        (run_dir / "status.json").write_text(json.dumps({"task_id": "cmp1", "kind": "compare", "status": "succeeded"}))
        register_task_run(self.project, "cmp1")
        manifest = load_manifest(self.project)
        entry = manifest["comparisons"][0]
        self.assertEqual(entry["id"], "cmp1")
        self.assertEqual(entry["samples_one"], self.ids[:3])
        self.assertEqual(entry["paths"]["significant"], "comparisons/cmp1/significant.tsv")
        self.assertEqual(entry["paths"]["similarity"], "comparisons/cmp1/similarity.tsv")
        self.assertEqual(entry["summary"]["similarity_cells"], summary["similarity_cells"])
        self.assertEqual(validate_project_directory(self.project), [])

        listed = handle({"operation": "list_comparisons", "path": str(self.project)})
        self.assertEqual([item["id"] for item in listed["comparisons"]], ["cmp1"])
        self.assertTrue(listed["comparisons"][0]["available"])
        read = handle({"operation": "read_comparison", "path": str(self.project), "comparison_id": "cmp1", "limit": 5})
        self.assertEqual(len(read["cells"]["x"]), min(5, summary["significant"]))
        self.assertEqual(read["truncated"], summary["significant"] > 5)
        self.assertEqual(len(read["interactions"]), summary["interactions"])
        self.assertEqual(len(read["similarity"]["x"]), min(5, summary["similarity_cells"]))
        self.assertEqual(read["similarity"]["count"], sorted(read["similarity"]["count"], reverse=True))
        self.assertEqual(read["summary"]["normalization"], "hyb-target-rna")
        # earlier builds wrote the normalization as {"method": ...}
        (out / "summary.json").write_text(json.dumps(
            {**summary, "normalization": {"method": "median_of_ratios", "library_sizes": None}}))
        legacy = handle({"operation": "read_comparison", "path": str(self.project), "comparison_id": "cmp1"})["summary"]
        self.assertEqual((legacy["normalization"], legacy["library_sizes"]), ("median-of-ratios", None))
        with self.assertRaisesRegex(ValueError, "does not exist"):
            handle({"operation": "read_comparison", "path": str(self.project), "comparison_id": "nope"})

    @unittest.skipUnless(shutil.which("node"), "Node is required for three-client Compare parity")
    def test_hyb_precedes_stale_contacts_in_all_clients(self):
        sys.path.insert(0, str(ROOT / "pipeline"))
        from hyb2analysis import coverage

        manifest = load_manifest(self.project)
        samples = manifest["samples"]
        sources = [self.project / sample["reads"]["path"] for sample in samples]
        stale = self.project / "stale.contact.txt"
        coverage.write_contact(sources[0], GENE, stale)
        stale.write_text("# stale counts\nx\ty\tcount\n" + "".join(
            f"{x}\t{y}\t{count + 37}\n" for (x, y), count in _cells(stale).items()))
        original = stale.read_bytes()
        samples[0].setdefault("outputs", {})["contact"] = stale.name
        (self.project / "project.json").write_text(json.dumps(manifest))

        native = handle(self._request(), repo_root=ROOT)
        self.assertTrue(native["ok"], native)
        out = self.project / "comparisons" / "cmp1"
        table = Path(self.tmp.name) / "samples.tsv"
        table.write_text("".join(f"{source}\t{stale if i == 0 else '-'}\t{'one' if i < 3 else 'two'}\n"
                                 for i, source in enumerate(sources)))
        cli_out = Path(self.tmp.name) / "cli"
        cli = subprocess.run([sys.executable, "-B", "-m", "hyb2analysis", "compare", "-i", str(table),
            "-a", GENE, "-o", str(cli_out)], cwd=ROOT, text=True, capture_output=True,
            env={**os.environ, "PYTHONPATH": str(ROOT / "pipeline")})
        self.assertEqual(cli.returncode, 0, cli.stderr)
        request = Path(self.tmp.name) / "web.json"
        request.write_text(json.dumps({"samples": [
            {"id": sample["id"], "label": sample["name"], "fileName": source.name,
             "path": str(source), "condition": "A" if i < 3 else "B", "rnaX": GENE, "rnaY": GENE}
            for i, (sample, source) in enumerate(zip(samples, sources))],
            "labels": {"A": "A", "B": "B"}, "options": {}, "probability": 0.95}))
        web = json.loads(subprocess.check_output([shutil.which("node"), str(REFERENCE_JS), str(request)],
                                                  cwd=ROOT, text=True))
        for sample, source, cells in zip(samples, sources, web["cells"]):
            expected = {}
            for line in source.read_text().splitlines():
                fields = line.split("\t")
                for x in range(int(fields[6]) // 10 * 10, int(fields[7]) + 1, 10):
                    for y in range(int(fields[12]) // 10 * 10, int(fields[13]) + 1, 10):
                        expected[x, y] = expected.get((x, y), 0) + 1
            self.assertEqual({(x, y): count for x, y, count in cells}, expected)
            self.assertEqual(_cells(out / "contacts" / f"{sample['id']}.{GENE}.contact.txt"), expected)
            self.assertEqual(_cells(cli_out / "contacts" / f"{source.stem}.{GENE}.contact.txt"), expected)
        self.assertEqual((cli_out / "results.tsv").read_bytes(), (out / "results.tsv").read_bytes())
        self.assertEqual((out / "counts.table.txt").read_text(), web["counts"])
        for directory in (out, cli_out):
            summary = json.loads((directory / "summary.json").read_text())
            self.assertGreater(summary["significant_up"], 0)
            for key, web_key in (("cells_total", "cellsTotal"), ("cells_tested", "cellsTested"),
                                 ("significant", "significant"), ("significant_up", "significantUp"),
                                 ("interactions_up", "interactionsUp"), ("interactions_down", "interactionsDown")):
                self.assertEqual(summary[key], web["summary"][web_key], key)
        self.assertEqual(stale.read_bytes(), original)

    def test_mapped_homodimers_match_cli_gene_column(self):
        from desktop.runtime.samples import add_reference, update_sample

        base = Path(self.tmp.name)
        ref = base / "other.fa"
        ref.write_text(">decoy\nACGU\n>targetB\n" + "A" * LENGTH + "\n")
        other = add_reference(self.project, ref, mode="linked")["reference"]
        mapping = {}
        rows = []
        for i, sample in enumerate(load_manifest(self.project)["samples"]):
            source = self.project / sample["reads"]["path"]
            gene = GENE if i < 3 else "targetB"
            if i >= 3:
                source.write_text(source.read_text().replace(GENE, gene))
                update_sample(self.project, sample["id"], {"reference_id": other["id"], "gene_id": "decoy"})
            mapping[sample["id"]] = {"gene_id": gene, "gene2": gene}
            rows.append(f"{source}\t-\t{'one' if i < 3 else 'two'}\t{gene}\n")
        result = handle(self._request(parameters={"rna_by_sample": mapping}), repo_root=ROOT)
        self.assertTrue(result["ok"], result)
        out = self.project / "comparisons" / "cmp1"
        table = base / "mapped.tsv"
        table.write_text("hyb\tcontact\tcondition\tgene\n" + "".join(rows))
        cli_out = base / "cli"
        cli = subprocess.run([sys.executable, "-B", "-m", "hyb2analysis", "compare", "-i", str(table),
                              "-o", str(cli_out)], cwd=ROOT, text=True, capture_output=True,
                             env={**os.environ, "PYTHONPATH": str(ROOT / "pipeline")})
        self.assertEqual(cli.returncode, 0, cli.stderr)
        for folder in (out, cli_out):
            summary = json.loads((folder / "summary.json").read_text())
            self.assertEqual(summary["library_sizes"], [3300, 3280, 3320, 3000, 3000])
        for name in ("results.tsv", "significant.tsv", "interactions.tsv", "similarity.tsv"):
            self.assertEqual((out / name).read_bytes(), (cli_out / name).read_bytes(), name)

    def test_gzipped_hyb_compares_as_plain(self):
        # A .hyb.gz sample that the index stage has not decompressed yet is
        # counted from its records, as the CLI counts it.
        from desktop.runtime.samples import add_sample

        gz_ids = []
        for sample in load_manifest(self.project)["samples"]:
            source = self.project / sample["reads"]["path"]
            gz = source.with_name(source.name + ".gz")
            gz.write_bytes(gzip.compress(source.read_bytes()))
            gz_ids.append(add_sample(self.project, gz, name=sample["name"] + "-gz", reference_id=sample["reference_id"],
                                     gene_id=GENE, condition=sample["condition"], mode="linked")["id"])
        for task, ids in (("plain", self.ids), ("gz", gz_ids)):
            result = handle(self._request(task_id=task, samples_one=ids[:3], samples_two=ids[3:]), repo_root=ROOT)
            self.assertTrue(result["ok"], result)
        plain, packed = self.project / "comparisons" / "plain", self.project / "comparisons" / "gz"
        for plain_id, gz_id in zip(self.ids, gz_ids):
            self.assertEqual(_cells(packed / "contacts" / f"{gz_id}.{GENE}.contact.txt"),
                             _cells(plain / "contacts" / f"{plain_id}.{GENE}.contact.txt"), gz_id)
        # the same test result; only the header's sample names differ
        self.assertEqual((packed / "results.tsv").read_text().splitlines()[1:],
                         (plain / "results.tsv").read_text().splitlines()[1:])

    def test_contact_only_compare_checks_grid_and_rows(self):
        manifest = load_manifest(self.project)
        first = manifest["samples"][0]
        first["reads"]["format"] = "fastq"
        first.setdefault("outputs", {})["contact"] = "input.contact.txt"
        (self.project / "project.json").write_text(json.dumps(manifest))
        contact = self.project / "input.contact.txt"
        for n, text in enumerate(("# hyb2-contact bin_size=5 measure=records\n10 30 4",
                                  "# hyb2-contact bin_size=10 measure=reads\n10 30 4",
                                  "10 30\n4 20 40 1", "10 30 -1")):
            with self.subTest(text=text):
                contact.write_text(text)
                result = handle(self._request(task_id=f"invalid{n}"), repo_root=ROOT)
                self.assertFalse(result["ok"])
                self.assertIn("input.contact.txt:1:", result["error"])

    def test_duplicate_hyb_alias_and_independent_same_name(self):
        manifest = load_manifest(self.project)
        first, other = manifest["samples"][0], manifest["samples"][3]
        source = self.project / first["reads"]["path"]
        target = self.project / source.name
        other["outputs"]["hyb"] = target.name
        (self.project / "project.json").write_text(json.dumps(manifest))
        target.hardlink_to(source)
        result = handle(self._request(), repo_root=ROOT)
        self.assertFalse(result["ok"])
        self.assertIn("same file", result["error"])
        self.assertFalse((self.project / "comparisons/cmp1/contacts").exists())

        target.unlink()
        shutil.copyfile(self.project / other["reads"]["path"], target)
        result = handle(self._request(task_id="independent"), repo_root=ROOT)
        self.assertTrue(result["ok"], result)

    def test_duplicate_contact_only_input(self):
        manifest = load_manifest(self.project)
        for sample in (manifest["samples"][0], manifest["samples"][3]):
            sample["reads"]["format"] = "fastq"
            sample["outputs"]["contact"] = "shared.contact.txt"
        (self.project / "shared.contact.txt").write_text("10 30 4\n")
        (self.project / "project.json").write_text(json.dumps(manifest))
        result = handle(self._request(), repo_root=ROOT)
        self.assertFalse(result["ok"])
        self.assertIn("same file", result["error"])

    def test_rejects_bad_requests(self):
        with self.assertRaisesRegex(ValueError, "both conditions"):
            handle(self._request(samples_two=[self.ids[0], self.ids[3]]), repo_root=ROOT)
        with self.assertRaisesRegex(ValueError, "at least three"):
            handle(self._request(samples_one=[self.ids[0]], samples_two=[self.ids[3]]), repo_root=ROOT)
        with self.assertRaisesRegex(ValueError, "similarity_min must be an integer"):
            handle(self._request(parameters={"similarity_min": 0}), repo_root=ROOT)
        with self.assertRaisesRegex(ValueError, "unknown compare parameters"):
            handle(self._request(parameters={"alpha": 0.1}), repo_root=ROOT)
        result = handle(self._request(samples_two=[self.ids[3], "missing"], task_id="cmp2"), repo_root=ROOT)
        self.assertFalse(result["ok"])
        self.assertIn("unknown sample", result["error"])


GENE_X, GENE_Y = "TEST_rnaX", "TEST_rnaY"
LENGTH_X, LENGTH_Y = 1000, 800
NODE = shutil.which("node")
REFERENCE_JS = Path(__file__).resolve().parent / "web_compare_reference.js"
TOP_MAPS_GOLDEN = ROOT / "desktop" / "app" / "views" / "testdata" / "compare_top_maps"


def _pair_rows(seed, enriched):
    """X x Y hybrids, about half written Y x X; ``enriched`` adds a block at
    X 300 x Y 500.  Rows the web parser rejects and X x X rows are mixed in."""
    rng = random.Random(seed)
    lines = ["# a comment line\n"]
    for k in range(1500 + enriched):
        if k < 1500:
            x0, y0 = rng.randint(1, LENGTH_X - 60), rng.randint(1, LENGTH_Y - 60)
        else:
            x0, y0 = 300 + rng.randint(0, 20), 500 + rng.randint(0, 20)
        x1, y1 = x0 + rng.randint(15, 40), y0 + rng.randint(15, 40)
        if rng.random() < 0.5:
            fields = (GENE_X, x0, x1, GENE_Y, y0, y1)
        else:
            fields = (GENE_Y, y0, y1, GENE_X, x0, x1)
        lines.append(f"{k}_1\tACGU\t.\t{fields[0]}\t1\t20\t{fields[1]}\t{fields[2]}\t1e-5\t{fields[3]}\t21\t40\t"
                     f"{fields[4]}\t{fields[5]}\t1e-5\t\t-10\tType_1\n")
    lines.append(f"x1_1\tACGU\t.\t{GENE_X}\t1\t20\t50\t70\t1e-5\t{GENE_X}\t21\t40\t400\t420\t1e-5\t\t-10\tType_1\n")
    lines.append(f"x2_1\tACGU\t.\t{GENE_X}\t1\t20\t90\t70\t1e-5\t{GENE_Y}\t21\t40\t400\t420\t1e-5\t\t-10\tType_1\n")
    lines.append(f"x3_1\tACGU\t.\t{GENE_X}\t1\t20\t50\t70\t1e-5\t{GENE_Y}\t21\t40\t400\t420\n")
    lines.append(f"x4_1\tACGU\t.\t{GENE_X}\t1\t20\t0\t70\t1e-5\t{GENE_Y}\t21\t40\t400\t420\t1e-5\t\t-10\tType_1\n")
    return "".join(lines)


def _golden_maps(maps):
    """A small top_maps.json for the Go test's golden files: the run's first
    region with 12 cells per replicate, plus a "down" copy of it in which the
    last replicate has no cell (the web's "No contacts in this window")."""
    up = maps["regions"][0]
    down = {**up, "direction": "down", "rank": 1, "log2FoldChange": -up["log2FoldChange"], "padj": 0.000123456}
    first = [cells[:12] for cells in maps["panels"][0]]
    return {**maps, "regions": [up, down], "panels": [first, first[:-1] + [[]]]}


def _cells(path):
    """{(x, y): count} of a contact.txt."""
    out = {}
    for line in Path(path).read_text().splitlines():
        parts = line.split("\t")
        if len(parts) == 3 and parts[0].isdigit():
            out[(int(parts[0]), int(parts[1]))] = int(parts[2])
    return out


class InterRnaCompareTests(unittest.TestCase):
    """RNA X != RNA Y, counted as the web's differential test counts it."""

    def setUp(self):
        from desktop.runtime.samples import add_reference, add_sample

        self.tmp = tempfile.TemporaryDirectory()
        base = Path(self.tmp.name)
        self.project = base / "p.hyb2proj"
        new_project(self.project, "Inter-RNA")
        ref = base / "ref.fa"
        ref.write_text(f">{GENE_X}\n" + "ACGU" * (LENGTH_X // 4) + f"\n>{GENE_Y}\n" + "ACGU" * (LENGTH_Y // 4) + "\n")
        reference = add_reference(self.project, ref, mode="linked")["reference"]
        self.ids, self.paths = [], []
        for name, seed, enriched in (("a1", 11, 260), ("a2", 12, 240), ("b1", 13, 0), ("b2", 14, 0)):
            path = base / f"{name}.hyb"
            path.write_text(_pair_rows(seed, enriched))
            sample = add_sample(self.project, path, name=name, reference_id=reference["id"], gene_id=GENE_X,
                                condition=name[0], mode="linked")
            self.ids.append(sample["id"])
            self.paths.append(path)

    def tearDown(self):
        self.tmp.cleanup()

    def _run(self, task="pair1", **parameters):
        request = {"operation": "compare_run", "project_path": str(self.project), "task_id": task,
                   "samples_one": self.ids[:2], "samples_two": self.ids[2:],
                   "parameters": {"label_one": "A", "label_two": "B", "gene2": GENE_Y, **parameters}}
        result = handle(request, repo_root=ROOT)
        self.assertTrue(result["ok"], result)
        return self.project / "comparisons" / task

    def test_mapped_inter_rna_quick_test_registration_and_exports(self):
        from desktop.runtime.name_matching import set_reference_match
        from desktop.runtime.samples import add_reference, set_sample_stage, update_sample
        sys.path.insert(0, str(ROOT / "pipeline"))
        from hyb2analysis import index, query

        baseline = self._run(task="shared")
        ref = Path(self.tmp.name) / "other.fa"
        ref.write_text(">physicalX\n" + "A" * 1400 + "\n>partnerB\n" + "G" * 920 + "\n>decoy\n" + "U" * 3000 + "\n")
        other = add_reference(self.project, ref, mode="linked")["reference"]
        set_reference_match(self.project, other["id"], "targetB", "physicalX")
        mapping = {}
        for i, (sample_id, path) in enumerate(zip(self.ids, self.paths)):
            x, y = (GENE_X, GENE_Y) if i < 2 else ("targetB", "partnerB")
            if i >= 2:
                # Decoys affect only whole-library CPM. Half the pair rows have reversed arms.
                path.write_text(path.read_text().replace(GENE_X, x).replace(GENE_Y, y) +
                                _rows(i, 0).replace(GENE, "decoy"))
                update_sample(self.project, sample_id, {"reference_id": other["id"], "gene_id": "decoy"})
            mapping[sample_id] = {"gene_id": x, "gene2": y}
            relative = f"samples/{sample_id}/idx.hyb2idx"
            index.build(path, self.project / relative)
            set_sample_stage(self.project, sample_id, "index", "succeeded", task_id="idx", outputs={"index": relative})
        mapping = dict(reversed(list(mapping.items())))
        request = {"operation": "compare_bins", "project_path": str(self.project), "sample_ids_a": self.ids[:2],
                   "sample_ids_b": self.ids[2:], "gene": GENE_X, "gene2": GENE_Y, "orientation": "both",
                   "rna_by_sample": mapping, "bin_size": 10}
        try:
            quick = handle(request, repo_root=ROOT)["result"]
            self.assertEqual((quick["length"], quick["length2"]), (1400, 920))
            self.assertEqual(quick["libraries_a"] + quick["libraries_b"], [1761, 1741, 4501, 4501])
            self.assertEqual(quick["rna_by_sample"], mapping)
            self.assertTrue(any(quick["b_count"]))
            self.assertEqual(quick["b"], [round(c * 1e6 / 4501 / 2, 6) for c in quick["b_count"]])
            coarse = handle({**request, "max_cells": 80}, repo_root=ROOT)["result"]
            self.assertLessEqual(coarse["cells"], 80)
            self.assertTrue(any(coarse["b_count"]))
            raw = handle({**request, "normalisation": "none"}, repo_root=ROOT)["result"]
            self.assertEqual(raw["b"], [c / 2 for c in quick["b_count"]])
            with self.assertRaisesRegex(ValueError, "agree"):
                handle({**request, "gene": "targetB"}, repo_root=ROOT)
            invalid = [None, {}, {**mapping, "extra": mapping[self.ids[0]]},
                       {**mapping, self.ids[-1]: mapping[self.ids[0]]}]
            for pair in ([], {"gene_id": GENE_X}, {"gene_id": GENE_X, "gene2": False},
                         {"gene_id": " ", "gene2": GENE_Y}, {"gene_id": GENE_X, "gene2": "missing"}):
                invalid.append({**mapping, self.ids[0]: pair})
            for bad in invalid:
                with self.subTest(bad=bad), self.assertRaisesRegex(ValueError, "rna_by_sample"):
                    handle({**request, "rna_by_sample": bad}, repo_root=ROOT)
                with self.subTest(bad=bad), self.assertRaisesRegex(ValueError, "rna_by_sample"):
                    self._run(task="invalid", gene2=None, rna_by_sample=bad)
            with self.assertRaisesRegex(ValueError, "cannot be combined"):
                self._run(task="invalid", rna_by_sample=mapping)
            self.assertFalse((self.project / "comparisons" / "invalid").exists())
        finally:
            query.close_all()
        out = self._run(task="mapped", gene2=None, rna_by_sample=mapping)
        for name in ("counts.table.txt", "names.table", "results.tsv", "significant.tsv", "interactions.tsv", "similarity.tsv"):
            self.assertEqual((out / name).read_bytes(), (baseline / name).read_bytes(), name)
        counts = (out / "counts.table.txt").read_text().splitlines()[1:]
        expected = {}
        for line in counts:
            key, a1, a2, b1, b2 = line.split("\t")
            expected[tuple(map(int, key.split("_")))] = (int(a1) + int(a2), int(b1) + int(b2))
        self.assertEqual(dict(zip(zip(quick["x"], quick["y"]), zip(quick["a_count"], quick["b_count"]))), expected)
        summary = json.loads((out / "summary.json").read_text())
        self.assertEqual(summary["library_sizes"], [1761, 1741, 1501, 1501])
        maps = json.loads((out / "top_maps.json").read_text())
        self.assertEqual([(s["rna_x"], s["rna_y"]) for s in maps["samples"]],
                         [(GENE_X, GENE_Y)] * 2 + [("targetB", "partnerB")] * 2)
        status = self.project / "runs" / "mapped" / "status.json"
        status.write_text(json.dumps({"task_id": "mapped", "kind": "compare", "status": "succeeded"}))
        register_task_run(self.project, "mapped")
        entry = handle({"operation": "list_comparisons", "path": str(self.project)})["comparisons"][0]
        self.assertEqual(entry["parameters"]["rna_by_sample"], mapping)

    def test_pair_cells_by_hand(self):
        from desktop.runtime import compare

        hyb = Path(self.tmp.name) / "tiny.hyb"
        tail = "\t1e-5\t\t-10\tType_1\n"
        hyb.write_text(f"r1\tA\t.\t{GENE_X}\t1\t2\t5\t14\t1\t{GENE_Y}\t1\t2\t21\t29{tail}"   # x 0,10 x y 20
                       f"r2\tA\t.\t{GENE_Y}\t1\t2\t25\t25\t1\t{GENE_X}\t1\t2\t12\t12{tail}"  # swapped: x 10 x y 20
                       f"r3\tA\t.\t{GENE_X}\t1\t2\t5\t14\t1\t{GENE_X}\t1\t2\t21\t29{tail}")  # X x X: not counted
        packed = hyb.with_name("tiny.hyb.gz")
        packed.write_bytes(gzip.compress(hyb.read_bytes()))
        for path in (hyb, packed):
            keys, counts, records = compare.pair_cells(path, GENE_X, GENE_Y)
            self.assertEqual(records, 2, path.name)
            self.assertEqual({(k >> 32, k & 0xFFFFFFFF): int(c) for k, c in zip(keys.tolist(), counts.tolist())},
                             {(0, 20): 1, (10, 20): 2}, path.name)

    def test_concurrent_pair_contact_writes_publish_complete_files(self):
        from desktop.runtime import compare

        base = Path(self.tmp.name)
        first, second = base / "first.hyb", base / "second.hyb"
        tail = "\t1e-5\t\t-10\tType_1\n"
        first.write_text(f"r1\tA\t.\t{GENE_X}\t1\t2\t5\t14\t1\t{GENE_Y}\t1\t2\t21\t29{tail}" * 2)
        second.write_text(f"r2\tA\t.\t{GENE_X}\t1\t2\t31\t49\t1\t{GENE_Y}\t1\t2\t51\t69{tail}")
        out = base / "shared.contact.txt"
        before = set(base.iterdir())
        header = f"# hybrids between {GENE_X} and {GENE_Y}\nx\ty\tcount\n".encode("utf-8")
        expected = [header + b"0\t20\t2\n10\t20\t2\n",
                    header + b"30\t50\t1\n30\t60\t1\n40\t50\t1\n40\t60\t1\n"]
        ready, publish_lock = Barrier(2, timeout=30), Lock()
        real_replace = os.replace
        published = []

        def replace_together(source, target):
            ready.wait()  # Both writers have finished writing before either publishes.
            with publish_lock:  # Observe each real replacement before the next one.
                real_replace(source, target)
                published.append(Path(target).read_bytes())

        with patch.object(compare.os, "replace", side_effect=replace_together):
            with ThreadPoolExecutor(max_workers=2) as executor:
                futures = [executor.submit(compare.write_pair_contact, hyb, GENE_X, GENE_Y, out)
                           for hyb in (first, second)]
                self.assertEqual([future.result() for future in futures], [2, 1])
        self.assertCountEqual(published, expected)
        self.assertIn(out.read_bytes(), expected)
        self.assertEqual(set(base.iterdir()), before | {out})

    def test_pair_contact_replace_failure_preserves_files(self):
        from desktop.runtime import compare

        base = Path(self.tmp.name)
        hyb = base / "replace.hyb"
        hyb.write_text(f"r1\tA\t.\t{GENE_X}\t1\t2\t5\t14\t1\t{GENE_Y}\t1\t2\t21\t29\t1e-5\n")
        out = base / "replace.contact.txt"
        out.write_bytes(b"previous contact output\n")
        sentinel = out.with_name("." + out.name + ".tmp")
        sentinel.write_bytes(b"another writer's temporary data\n")
        before = set(base.iterdir())

        with patch.object(compare.os, "replace", side_effect=PermissionError("replacement denied")):
            with self.assertRaisesRegex(PermissionError, "replacement denied"):
                compare.write_pair_contact(hyb, GENE_X, GENE_Y, out)
        self.assertEqual(out.read_bytes(), b"previous contact output\n")
        self.assertEqual(sentinel.read_bytes(), b"another writer's temporary data\n")
        self.assertEqual(set(base.iterdir()), before)

    def test_pair_cells_skip_malformed_rows(self):
        from desktop.runtime import compare

        hyb = Path(self.tmp.name) / "huge.hyb"
        out = Path(self.tmp.name) / "huge.contact.txt"
        tail = "\t1e-5\t\t-10\tType_1\n"
        hyb.write_text(f"r1\tA\t.\t{GENE_X}\t1\t2\t5\t14\t1\t{GENE_Y}\t1\t2\t21\t29{tail}"
                       f"r4\tA\t.\t{GENE_X}\t1\t2\t1\t20000\t1\t{GENE_Y}\t1\t2\t1\t9{tail}")  # an arm of 20,000 nt
        keys, counts, records = compare.pair_cells(hyb, GENE_X, GENE_Y)
        self.assertEqual(records, 2)
        self.assertEqual({(k >> 32, k & 0xFFFFFFFF): int(c) for k, c in zip(keys.tolist(), counts.tolist())},
                         {(0, 20): 1, (10, 20): 1, **{(x, 0): 1 for x in range(0, 20001, 10)}})
        self.assertEqual(compare.write_pair_contact(hyb, GENE_X, GENE_Y, out), 2)
        original = out.read_bytes()
        valid = hyb.read_text()
        for coordinate in (2 ** 31, 2 ** 32 + 11, 2 ** 40):
            with self.subTest(coordinate=coordinate):
                hyb.write_text(valid + f"bad\tA\t.\t{GENE_X}\t1\t2\t{coordinate}\t{coordinate}\t1\t{GENE_Y}\t1\t2\t1\t1{tail}")
                with self.assertRaisesRegex(ValueError, "coordinate"):
                    compare.write_pair_contact(hyb, GENE_X, GENE_Y, out)
                self.assertEqual(out.read_bytes(), original)

        # Removing the length cut-off must not permit an unbounded temporary
        # allocation. Fail the map, rather than reporting a partial count.
        hyb.write_text(f"r1\tA\t.\t{GENE_X}\t1\t2\t1\t1000000\t1\t{GENE_Y}\t1\t2\t1\t1000000{tail}")
        with self.assertRaisesRegex(ValueError, "too many contact cells"):
            compare.write_pair_contact(hyb, GENE_X, GENE_Y, out)

    def test_run_writes_pair_maps_and_exports(self):
        out = self._run()
        summary = json.loads((out / "summary.json").read_text())
        self.assertGreater(summary["significant_up"], 0)
        top = (out / "interactions.tsv").read_text().splitlines()[1].split("\t")
        self.assertEqual(top[0], "up")
        self.assertTrue(280 <= int(top[1]) <= 350 and 480 <= int(top[2]) <= 550, top)
        contacts = sorted((out / "contacts").glob("*.contact.txt"))
        self.assertEqual(len(contacts), 4)
        self.assertTrue(all(f"{GENE_X}__{GENE_Y}" in path.name for path in contacts))
        self.assertTrue(all(item["records"] == 1500 + extra for item, extra in zip(summary["inputs"], (260, 240, 0, 0))))
        # library sizes count all of RNA X's records: x1 (X x X) too, not the rejected rows
        self.assertEqual(summary["library_sizes"], [1500 + extra + 1 for extra in (260, 240, 0, 0)])
        counts = (out / "counts.table.txt").read_text().splitlines()
        self.assertEqual(counts[0], "feature_id\t" + "\t".join(self.ids))
        self.assertEqual(len(counts) - 1, summary["cells_total"])
        self.assertEqual((out / "names.table").read_text(), "".join(
            f"{i}\t{'condition_one' if k < 2 else 'condition_two'}\n" for k, i in enumerate(self.ids)))
        # the results and the web's exports, nothing else
        self.assertEqual(sorted(path.name for path in out.iterdir()),
                         ["contacts", "counts.table.txt", "interactions.tsv", "names.table", "results.tsv",
                          "significant.tsv", "similarity.tsv", "summary.json", "top_maps.json"])
        maps = json.loads((out / "top_maps.json").read_text())
        self.assertEqual([r["direction"] for r in maps["regions"]].count("up"), min(10, summary["interactions_up"]))
        self.assertEqual(maps["samples"][0]["rna_y"], GENE_Y)
        listed = handle({"operation": "list_comparisons", "path": str(self.project)})
        self.assertEqual(listed["comparisons"], [])  # not registered yet; registration copies gene2 with the rest
        self.assertEqual(json.loads((Path(self.project) / "runs" / "pair1" / "result.json").read_text())
                         ["comparison"]["parameters"]["gene2"], GENE_Y)

    def test_no_pair_cells_in_any_sample_is_rejected(self):
        request = {"operation": "compare_run", "project_path": str(self.project), "task_id": "pair2",
                   "samples_one": self.ids[:2], "samples_two": self.ids[2:],
                   "parameters": {"gene2": "TEST_missing"}}
        result = handle(request, repo_root=ROOT)
        self.assertFalse(result["ok"])
        self.assertIn("fewer than two cells", result["error"])

    @unittest.skipUnless(NODE, "node runs the web app's own code")
    def test_matches_the_web(self):
        out = self._run(min_count=2, range=100, padj_cutoff=0.05)
        summary = json.loads((out / "summary.json").read_text())
        maps = json.loads((out / "top_maps.json").read_text())
        top_maps = _golden_maps(maps)
        if not os.environ.get("HYB2_WRITE_GOLDEN"):
            # The golden was made on arm64 macOS. Another C library can move the
            # DESeq results' last bits, so they get the web comparison's
            # tolerances, and the web makes its files from the golden.
            stored_maps = json.loads((TOP_MAPS_GOLDEN / "top_maps.json").read_text())
            regions = []
            for ours, stored in zip(top_maps["regions"], stored_maps["regions"]):
                self.assertAlmostEqual(ours["log2FoldChange"], stored["log2FoldChange"],
                                       delta=1e-6 * abs(stored["log2FoldChange"]))
                self.assertAlmostEqual(ours["padj"], stored["padj"], delta=1e-5 * stored["padj"])
                regions.append({**ours, "log2FoldChange": stored["log2FoldChange"], "padj": stored["padj"]})
            self.assertEqual({**top_maps, "regions": regions}, stored_maps)
            top_maps = stored_maps
        request = {"samples": [{"id": i, "label": n, "fileName": p.name, "condition": "A" if k < 2 else "B",
                                "path": str(p), "rnaX": GENE_X, "rnaY": GENE_Y}
                               for k, (i, n, p) in enumerate(zip(self.ids, ("a1", "a2", "b1", "b2"), self.paths))],
                   "labels": {"A": "A", "B": "B"}, "options": {"minCount": 2, "radius": 100, "padjCutoff": 0.05},
                   "probability": 0.95, "topMaps": top_maps}
        request_path = Path(self.tmp.name) / "request.json"
        request_path.write_text(json.dumps(request))
        web = json.loads(subprocess.run([NODE, str(REFERENCE_JS), str(request_path)], capture_output=True,
                                        encoding="utf-8", check=True).stdout)
        # the same cells in every sample's map
        for item, cells, records in zip(summary["inputs"], web["cells"], web["records"]):
            self.assertEqual(_cells(item["contact"]), {(x, y): n for x, y, n in cells}, item["id"])
            self.assertEqual(item["records"], records)
        # the same export files, byte for byte
        self.assertEqual((out / "counts.table.txt").read_text(), web["counts"])
        self.assertEqual((out / "names.table").read_text(), web["names"])
        # the same test result
        s = web["summary"]
        for key, web_key in (("cells_total", "cellsTotal"), ("cells_tested", "cellsTested"), ("significant", "significant"),
                             ("significant_up", "significantUp"), ("interactions_up", "interactionsUp"),
                             ("interactions_down", "interactionsDown")):
            self.assertEqual(summary[key], s[web_key], key)
        self.assertEqual(summary["library_sizes"], s["librarySizes"])
        rows =[line.split("\t") for line in (out / "interactions.tsv").read_text().splitlines()[1:]]
        self.assertEqual([(r[0], int(r[1]), int(r[2])) for r in rows],
                         [(r["direction"], r["x"], r["y"]) for r in web["interactions"]])
        for r, w in zip(rows, web["interactions"]):
            self.assertAlmostEqual(float(r[3]), w["log2FoldChange"], delta=1e-6 * abs(w["log2FoldChange"]))
            self.assertAlmostEqual(float(r[4]), w["padj"], delta=1e-5 * w["padj"])
        # Top 10 local maps: the same windows, cells and contrast cap
        self.assertEqual([(r["direction"], r["rank"], r["x1"], r["x2"], r["y1"], r["y2"]) for r in maps["regions"]],
                         [(r["direction"], r["rank"], r["x1"], r["x2"], r["y1"], r["y2"]) for r in web["maps"]["regions"]])
        for panel, web_panel in zip(maps["panels"], web["maps"]["panels"]):
            self.assertEqual(panel, [sorted(cells) for cells in web_panel])
        # the desktop writes the ZIP's files from top_maps.json; the Go test
        # compares them with these files, made by the web's mapFiles
        golden = {f["path"]: f["text"] for f in web["files"] if f["path"] != "parameters.json"}
        stored = {path.name: path.read_text(encoding="utf-8") for path in TOP_MAPS_GOLDEN.glob("*")
                  if path.name != "top_maps.json"}
        if os.environ.get("HYB2_WRITE_GOLDEN"):
            TOP_MAPS_GOLDEN.mkdir(parents=True, exist_ok=True)
            for old in TOP_MAPS_GOLDEN.glob("*"):
                old.unlink()
            for name, text in golden.items():
                (TOP_MAPS_GOLDEN / name).write_text(text, encoding="utf-8", newline="\n")
            (TOP_MAPS_GOLDEN / "top_maps.json").write_text(json.dumps(request["topMaps"], indent=1),
                                                       encoding="utf-8", newline="\n")
            stored = golden
        self.assertEqual(stored, golden)


if __name__ == "__main__":
    unittest.main()
