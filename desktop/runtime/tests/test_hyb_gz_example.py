"""Gzipped .hyb samples, the Import check's invalid rows and the bundled example data set."""
import gzip
import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from desktop.runtime import samples
from desktop.runtime.bridge import handle
from desktop.runtime.project import new_project, validate_manifest
from hyb2analysis import query


ROOT = Path(__file__).resolve().parents[3]
GOLDEN = ROOT / "pipeline" / "tests" / "golden" / "testData.hyb"
EXAMPLE = ROOT / "web" / "assets" / "examples" / "zikv-virion"
BAD_LINE = "bad_1\tACGU\t.\tZika_virusRNA\t1\t2\t0\t5\t1e-5\n"


class HybGzTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.dir = Path(self.tmp.name)
        self.project = self.dir / "p.hyb2proj"
        new_project(self.project, "Gzipped hyb")
        self.saved_path = list(sys.path)

    def tearDown(self):
        query.close_all()  # Windows cannot delete an index that is still open
        sys.path[:] = self.saved_path
        self.tmp.cleanup()

    def call(self, operation, **request):
        request.setdefault("path", str(self.project))
        response = handle({"operation": operation, **request}, repo_root=ROOT)
        self.assertTrue(response.get("ok"), response)
        return response

    def manifest(self):
        manifest = json.loads((self.project / "project.json").read_text(encoding="utf-8"))
        self.assertEqual(validate_manifest(manifest), [])
        return manifest

    def run_sample(self, sample_id, task_id):
        run_dir = self.project / "runs" / task_id
        run_dir.mkdir(parents=True)
        return self.call("sample_pipeline_run", path=None, project_path=str(self.project), sample_id=sample_id,
                         task_id=task_id, run_dir=str(run_dir))

    def gz_hyb(self, name, extra=""):
        path = self.dir / name
        lines = GOLDEN.read_text(encoding="utf-8").splitlines(keepends=True)
        with gzip.open(path, "wt", encoding="utf-8", newline="") as out:  # LF, as the golden
            out.writelines(lines[:3] + [extra] + lines[3:200])
        return path

    def test_format_and_stem(self):
        self.assertEqual(samples.detect_read_format(Path("ZAFR_REP1_1in10.hyb.gz")), "hyb")
        self.assertEqual(samples.detect_read_format(Path("A.HYB.GZ")), "hyb")
        self.assertEqual(samples.read_stem(Path("ZAFR_REP1_1in10.hyb.gz")), "ZAFR_REP1_1in10")
        with self.assertRaisesRegex(ValueError, r"\.hyb\[\.gz\]"):
            samples.detect_read_format(Path("notes.txt.gz"))
        # A data folder proposes the .hyb.gz once, with its plain copy as a duplicate.
        folder = self.dir / "data"
        folder.mkdir()
        self.gz_hyb("data/S_REP1.hyb.gz")
        (folder / "S_REP1.hyb").write_text(GOLDEN.read_text(encoding="utf-8"))
        scan = samples.scan_data_folder(folder)
        self.assertEqual([(Path(s["path"]).name, s["format"], s["condition"], s["replicate"]) for s in scan["samples"]],
                         [("S_REP1.hyb.gz", "hyb", "S", 1)])
        self.assertEqual(len(scan["duplicates"]), 1)

    def test_gz_sample_is_decompressed_indexed_and_reports_invalid_rows(self):
        source = self.gz_hyb("given.hyb.gz", BAD_LINE)
        sample = self.call("add_sample", source=str(source), mode="copied", gene_id="Zika_virusRNA")["sample"]
        self.assertEqual(sample["reads"]["format"], "hyb")
        self.assertIsNone(sample["outputs"]["hyb"])  # the .gz is not an indexable output
        estimate = samples.estimate_sample(sample)
        self.assertEqual(estimate["uncompressed_bytes"], int(sample["reads"]["size_bytes"] * samples.GZ_EXPANSION))

        result = self.run_sample(sample["id"], "sample-gz")
        self.assertEqual(result["status"], "succeeded", result)
        stored = next(s for s in self.manifest()["samples"] if s["id"] == sample["id"])
        self.assertEqual([stored["stages"][k]["status"] for k in ("map", "hyb", "index")], ["skipped", "skipped", "succeeded"])
        self.assertEqual(stored["outputs"]["hyb"], "samples/%s/given.hyb" % sample["id"])
        plain = self.project / stored["outputs"]["hyb"]
        with gzip.open(source, "rb") as handle_:
            self.assertEqual(plain.read_bytes(), handle_.read())
        self.assertEqual(result["output"], str(plain.resolve()))
        self.assertTrue((self.project / stored["outputs"]["index"]).is_file())
        self.assertTrue((self.project / stored["outputs"]["contact"]).is_file())
        self.assertEqual(list((self.project / "samples" / sample["id"]).glob(".gunzip-*")), [])

        # Running it again decompresses onto the same working copy.
        again = self.run_sample(sample["id"], "sample-gz-again")
        self.assertTrue(again["ok"], again)
        self.assertEqual(self.manifest()["samples"][0]["outputs"]["hyb"], stored["outputs"]["hyb"])

        overview = self.call("analysis_overview", path=None, project_path=str(self.project), sample_ids=[sample["id"]])["result"]
        self.assertEqual(overview["records"], 200)
        self.assertEqual(overview["invalid"], 1)
        self.assertEqual(overview["omitted_errors"], 0)
        error, = overview["errors"]
        self.assertEqual((error["line"], error["sample_id"], error["index"]), (4, sample["id"], 0))
        self.assertTrue(error["error"])
        self.assertEqual(error["content"], BAD_LINE.rstrip("\n"))

    def test_gunzip_file_limit(self):
        source = self.gz_hyb("big.hyb.gz")
        target = self.dir / "out" / "big.hyb"
        target.parent.mkdir()
        with self.assertRaisesRegex(ValueError, "decompresses to more than"):
            samples.gunzip_file(source, target, limit=100)
        self.assertEqual(list(target.parent.iterdir()), [])

    @unittest.skipUnless(shutil.which("node"), "Node is required for the Web import worker")
    def test_compression_is_detected_from_contents_across_interfaces(self):
        gene = "probe_virusRNA"
        ref = self.dir / "ref.fa"
        ref.write_text(f">{gene}\nGGGAAAAAACCC\n")
        reference = samples.add_reference(self.project, ref, mode="linked")["reference"]
        text = (f"r1_5\tGGGCCC\t.\t{gene}\t1\t3\t1\t3\t.\t{gene}\t4\t6\t10\t12\t.\t\t-7\tType_1\n"
                f"r2_2\tGGCC\t.\t{gene}\t1\t2\t2\t3\t.\t{gene}\t3\t4\t10\t11\t.\t\t-7\tType_1\n")
        counts = {(1, 12): 1, (2, 11): 2, (3, 10): 2}
        cases = [("plain", "sample.hyb", False), ("gzip", "sample.hyb.gz", True),
                 ("uppercase", "sample.HYB.GZ", True), ("no-suffix", "sample.hyb", True),
                 ("plain-gz", "sample.hyb.gz", False)]
        for name, filename, compressed in cases:
            folder = self.dir / name
            folder.mkdir()
            source = folder / filename
            original = gzip.compress(text.encode(), mtime=0) if compressed else text.encode()
            source.write_bytes(original)
            sample = samples.add_sample(self.project, source, mode="linked", reference_id=reference["id"], gene_id=gene)["id"]

            with self.subTest(case=name, interface="web"):
                request = folder / "web.json"
                request.write_text(json.dumps({"path": str(source), "hybridQueries": [
                    {"selection": "sample", "query": {"limit": 100}}]}))
                web, = json.loads(subprocess.check_output([
                    shutil.which("node"), str(Path(__file__).with_name("web_compare_reference.js")), str(request)], text=True))
                self.assertEqual(web["total"], 2)
                self.assertEqual([row["raw"] for row in web["rows"]], text.splitlines())

            with self.subTest(case=name, interface="cli-coverage"):
                out = folder / "contact.txt"
                cli = subprocess.run([sys.executable, "-B", "-m", "hyb2analysis", "coverage", "-i", str(source),
                                      "-a", gene, "-o", str(out)], cwd=ROOT / "pipeline", capture_output=True, text=True)
                self.assertEqual(cli.returncode, 0, cli.stderr)
                self.assertEqual(out.read_text().splitlines()[2:], ["0\t10\t2"])

            with self.subTest(case=name, interface="cli-structure"):
                cli = subprocess.run([sys.executable, "-IB", str(ROOT / "bin/comrades"), "--reference", str(ref),
                                      "--hyb", str(source), "--random-folds", "0"],
                                     capture_output=True, text=True)
                self.assertEqual(cli.returncode, 0, cli.stderr)
                result = json.loads(cli.stdout)
                self.assertEqual(result["evidence"]["inputRecords"], 2)
                self.assertEqual({(p["one"], p["two"]): p["count"] for p in result["evidence"]["scoredEvidencePairs"]}, counts)
                self.assertEqual(result["structure"], "(((......)))")

            with self.subTest(case=name, interface="desktop-structure"):
                task = name + "-structure"
                self.call("structure_run", project_path=str(self.project), task_id=task, engine="comrades", gene_id=gene,
                          reference=str(ref), hyb_paths=[str(source)], parameters={"random_folds": 0})
                record = json.loads((self.project / "structures" / task / "meta.json").read_text())["records"][0]
                evidence = record["comrades"]["evidence"]
                self.assertEqual(evidence["inputRecords"], 2)
                self.assertEqual({(p["one"], p["two"]): p["count"] for p in evidence["scoredEvidencePairs"]}, counts)
                self.assertEqual((self.project / "structures" / task / "structure.dbn").read_text().splitlines()[2], "(((......)))")

            with self.subTest(case=name, interface="desktop-index"):
                run = self.project / "runs" / (name + "-index")
                run.mkdir(parents=True)
                self.call("sample_pipeline_run", project_path=str(self.project), sample_id=sample,
                          task_id=name + "-index", run_dir=str(run))
                result = self.call("analysis_hybrids", project_path=str(self.project), sample_ids=[sample],
                                   limit=100, with_raw=True)["result"]
                self.assertEqual(result["total"], 2)
                self.assertEqual([row["raw"] for row in result["rows"]], text.splitlines())

            with self.subTest(case=name, interface="desktop-energy"):
                # Indexing creates a plain working copy; import separately so
                # batch energy must read the original compression variant.
                energy_sample = samples.add_sample(self.project, source, mode="linked", name=name + "-energy",
                                                   reference_id=reference["id"], gene_id=gene)["id"]
                run = self.project / "runs" / (name + "-energy")
                run.mkdir(parents=True)
                result = self.call("batch_energy_run", project_path=str(self.project), sample_id=energy_sample,
                                   task_id=name + "-energy", run_dir=str(run), parameters={"engine": "rnaduplex"})
                self.assertEqual(result["summary"]["updated"], 2)
                self.assertEqual(result["summary"]["source_file"], source.name)
                # RNAduplex 2.7.2 CLI: GGG&CCC = -2.50, GG&CC = 0.80 kcal/mol.
                want = text.replace("\t.\t", "\t-2.50\t", 1)
                lines = want.splitlines(keepends=True)
                lines[1] = lines[1].replace("\t.\t", "\t0.80\t", 1)
                self.assertEqual((run / "energies.hyb").read_text(), "".join(lines))
                rows = [line.split("\t") for line in (run / "cij.tsv").read_text().splitlines()[1:]]
                self.assertEqual({(int(row[1]), int(row[3])): int(row[4]) for row in rows}, counts)

            self.assertEqual(source.read_bytes(), original, name + ": original input must not be modified")


@unittest.skipUnless((EXAMPLE / "ZAFR_REP1_1in10.hyb.gz").is_file(), "the example data set is not in this checkout")
class ExampleDataTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.project = Path(self.tmp.name) / "example.hyb2proj"
        new_project(self.project, "ZIKV virion example")

    def tearDown(self):
        query.close_all()  # Windows cannot delete an index that is still open
        self.tmp.cleanup()

    def call(self, operation, **request):
        return handle({"operation": operation, "path": str(self.project), **request}, repo_root=ROOT)

    def test_example_data_is_copied_into_an_empty_project(self):
        result = self.call("add_example_data")
        self.assertTrue(result["ok"], result)
        manifest = json.loads((self.project / "project.json").read_text(encoding="utf-8"))
        self.assertEqual(validate_manifest(manifest), [])
        self.assertEqual([(r["label"], r["sequences"][0]["name"], r["annotation"]["file_name"]) for r in manifest["references"]],
                         [("ZAFR", "ZIKV_African_KX377335-1_virusRNA", "NC_035889.gb"),
                          ("ZASI", "ZIKV_FrenchPolynesian_KJ776791-2_virusRNA", "NC_035889.gb")])
        rows = [(s["name"], s["condition"], s["replicate"], s["reads"]["format"], s["reads"]["mode"], s["gene_id"])
                for s in manifest["samples"]]
        self.assertEqual(rows, [
            ("ZAFR_REP1", "ZAFR", 1, "hyb", "copied", "ZIKV_African_KX377335-1_virusRNA"),
            ("ZAFR_REP2", "ZAFR", 2, "hyb", "copied", "ZIKV_African_KX377335-1_virusRNA"),
            ("ZASI_REP2", "ZASI", 2, "hyb", "copied", "ZIKV_FrenchPolynesian_KJ776791-2_virusRNA"),
            ("ZASI_REP3", "ZASI", 3, "hyb", "copied", "ZIKV_FrenchPolynesian_KJ776791-2_virusRNA")])
        for sample in manifest["samples"]:
            source = sample["name"].replace("ZASI", "ZILM") + "_1in10.hyb.gz"
            self.assertEqual(sample["metadata"], {"bundled_example": "zikv-virion", "source_file": source})
            self.assertTrue(sample["reads"]["path"].endswith(source))
            self.assertTrue((self.project / sample["reads"]["path"]).is_file())
            self.assertTrue(sample["reads"]["path"].startswith("inputs/"))
        # Nothing is linked from outside the project.
        self.assertEqual(self.call("list_samples")["untrusted_links"], [])
        again = None
        with self.assertRaisesRegex(ValueError, "without references or samples"):
            again = self.call("add_example_data")
        self.assertIsNone(again)

    def test_example_sample_indexes_with_the_web_record_count(self):
        self.assertTrue(self.call("add_example_data")["ok"])
        sample = next(s for s in json.loads((self.project / "project.json").read_text(encoding="utf-8"))["samples"]
                      if s["name"] == "ZASI_REP3")
        run_dir = self.project / "runs" / "example-index"
        run_dir.mkdir(parents=True)
        result = handle({"operation": "sample_pipeline_run", "project_path": str(self.project), "sample_id": sample["id"],
                         "task_id": "example-index", "run_dir": str(run_dir)}, repo_root=ROOT)
        self.assertEqual(result["status"], "succeeded", result)
        overview = handle({"operation": "analysis_overview", "project_path": str(self.project), "sample_ids": [sample["id"]]},
                          repo_root=ROOT)["result"]
        self.assertEqual(overview["records"], 18466)  # web/example.js
        self.assertEqual(overview["invalid"], 0)

    def test_missing_example_files(self):
        with self.assertRaisesRegex(ValueError, "not bundled with this runtime"):
            handle({"operation": "add_example_data", "path": str(self.project)}, repo_root=Path(self.tmp.name))


if __name__ == "__main__":
    unittest.main()
