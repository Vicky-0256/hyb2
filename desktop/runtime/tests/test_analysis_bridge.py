import gzip
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

from desktop.runtime.bridge import _dumps_line, handle
from desktop.runtime.project import new_project

ROOT = Path(__file__).resolve().parents[3]
HYB = ROOT / "pipeline/tests/golden/testData.hyb"


class AnalysisBridgeTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        sys.path.insert(0, str(ROOT / "pipeline"))
        from hyb2analysis import index

        cls.tmp = tempfile.TemporaryDirectory()
        cls.project = Path(cls.tmp.name) / "p.hyb2proj"
        new_project(cls.project, "Analysis")
        for sample in ("S1", "S2"):
            (cls.project / "samples" / sample).mkdir(parents=True)
            index.build(HYB, cls.project / "samples" / sample / "testData.hyb2idx")
        cls.outside = Path(cls.tmp.name) / "linked.hyb2idx"
        shutil.copy(cls.project / "samples/S1/testData.hyb2idx", cls.outside)
        manifest = json.loads((cls.project / "project.json").read_text())
        manifest["samples"] = [
            {"id": "S1", "outputs": {"index": "samples/S1/testData.hyb2idx"}},
            {"id": "S2", "outputs": {"index": "samples/S2/testData.hyb2idx"}},
            {"id": "LINKED", "outputs": {"index": str(cls.outside)}},
            {"id": "PENDING", "outputs": {"index": None}},
            {"id": "ESCAPE", "outputs": {"index": "../linked.hyb2idx"}},
        ]
        (cls.project / "project.json").write_text(json.dumps(manifest))

    @classmethod
    def tearDownClass(cls):
        from hyb2analysis import query

        query.close_all()
        cls.tmp.cleanup()

    def call(self, **request):
        request.setdefault("project_path", str(self.project))
        response = handle(request, repo_root=ROOT)
        json.loads(_dumps_line(response))  # the sidecar must be able to serialise it
        return response

    def test_summary_merges_samples(self):
        one = self.call(operation="analysis_summary", sample_ids=["S1"])
        both = self.call(operation="analysis_summary", sample_ids=["S1", "S2"])
        self.assertTrue(one["ok"])
        self.assertEqual(one["result"]["merged"]["records"], 10411)
        self.assertEqual(both["result"]["merged"]["records"], 2 * 10411)
        self.assertEqual(both["sample_ids"], ["S1", "S2"])
        linked = self.call(operation="analysis_summary", sample_ids=["LINKED"])
        self.assertEqual(linked["indexes"], [str(self.outside.resolve())])

    def test_summary_without_pairs(self):
        # the pickers and QC need genes, types and counts; pairs[] is the bulk of a large sample
        full = self.call(operation="analysis_summary", sample_ids=["S1", "S2"])["result"]
        lean = self.call(operation="analysis_summary", sample_ids=["S1", "S2"], pairs=False)["result"]
        self.assertTrue(full["merged"]["pairs"])
        self.assertNotIn("pairs", lean["merged"])
        self.assertFalse(any("pairs" in part for part in lean["indexes"]))
        for part in [full["merged"]] + full["indexes"]:
            del part["pairs"]
        self.assertEqual(lean, full)
        with self.assertRaises(ValueError):
            self.call(operation="analysis_summary", sample_ids=["S1"], pairs="no")
        # the Binding energies page's run-time estimate: records by combined arm length
        lengths = self.call(operation="analysis_summary", sample_ids=["S1", "S2"], pairs=False, arm_lengths=True)["result"]
        self.assertEqual(sum(n for _, n in lengths["merged"]["arm_lengths"]), 2 * 10411)
        self.assertEqual(lengths["merged"]["arm_lengths"], [[length, 2 * n] for length, n in lengths["indexes"][0]["arm_lengths"]])
        self.assertNotIn("arm_lengths", lean["merged"])
        with self.assertRaises(ValueError):
            self.call(operation="analysis_summary", sample_ids=["S1"], arm_lengths="yes")

    def test_explore_counts_hybrids_once_and_combines_both_arm_orders(self):
        request = dict(operation="analysis_summary", sample_ids=["S1", "S2"])
        full = self.call(**request)["result"]
        result = self.call(**request, pairs=False, explore=True)["result"]
        self.assertNotIn("indexes", result)
        merged = result["merged"]
        self.assertNotIn("pairs", merged)
        pairs, genes = {}, {}
        for part in full["indexes"]:
            for row in part["pairs"]:
                key = tuple(sorted((row["gene1"], row["gene2"])))
                pairs[key] = pairs.get(key, 0) + row["records"]
                for name in set(key):
                    genes[name] = genes.get(name, 0) + row["records"]
        x, y = min(pairs, key=lambda pair: (-pairs[pair], pair))
        self.assertEqual(merged["top_pair"], {"gene1": x, "gene2": y, "records": pairs[x, y]})
        self.assertEqual([(row["name"], row["records"]) for row in merged["genes"]],
                         sorted(genes.items(), key=lambda item: (-item[1], item[0])))

    def test_contact_bins(self):
        single = self.call(operation="analysis_contact_bins", sample_ids=["S1"], gene="18S_rRNA", bin_size=10)["result"]
        merged = self.call(operation="analysis_contact_bins", sample_ids=["S1", "S2"], gene="18S_rRNA", bin_size=10)["result"]
        self.assertEqual(merged["count"], [2 * c for c in single["count"]])
        self.assertEqual(set(single) >= {"bin_size", "length", "x", "y", "count"}, True)
        region = self.call(operation="analysis_contact_bins", sample_ids=["S1"], gene="Zika_virusRNA", bin_size=5,
                           region={"x": [100, 600], "y": [100, 900]}, types=["Type_1"])["result"]
        self.assertTrue(all(100 // 5 * 5 <= x <= 600 for x in region["x"]))

    def test_hybrids_and_explicit_index_paths(self):
        result = self.call(operation="analysis_hybrids", index_paths=[str(self.outside)],
                           filters={"gene1": "Zika_virusRNA", "gene2": "18S_rRNA"}, limit=3, order="reads")["result"]
        self.assertEqual(result["total"], 947)
        self.assertEqual(len(result["rows"]), 3)
        self.assertTrue(result["rows"][0]["name"])
        # totals (a contact map region's counts) reach the query, summed over the samples (S2 is S1's copy)
        pair = {"gene1": "Zika_virusRNA", "gene2": "18S_rRNA"}
        one = self.call(operation="analysis_hybrids", sample_ids=["S1"], filters=pair, limit=0, totals=True)["result"]
        both = self.call(operation="analysis_hybrids", sample_ids=["S1", "S2"], filters=pair, limit=0, totals=True)["result"]
        self.assertGreater(one["reads_total"], one["total"])
        self.assertEqual([both[k] for k in ("total", "support_total", "reads_total")],
                         [2 * one[k] for k in ("total", "support_total", "reads_total")])

    def test_region_from_contact_map_keeps_arm_order_and_homodimer_filter(self):
        request = dict(operation="analysis_region", sample_ids=["S1"], gene="Zika_virusRNA",
                       start=1, end=10807, partner="18S_rRNA", limit=0)
        self.assertEqual(self.call(**request)["result"]["records"], 947 + 607)
        self.assertEqual(self.call(**request, orientation="oriented")["result"]["records"], 947)
        self.assertEqual(self.call(**request, homodimer="only")["result"]["records"], 0)

    def test_explicit_index_paths_need_a_trusted_link(self):
        from unittest import mock

        from desktop.runtime import trust

        inside = self.project / "samples/S1/testData.hyb2idx"
        with tempfile.TemporaryDirectory() as tmp, mock.patch.dict("os.environ", {trust.ENV: str(Path(tmp) / "links.json")}):
            with self.assertRaises(trust.UntrustedLink):
                self.call(operation="analysis_summary", index_paths=[str(self.outside)])
            with self.assertRaises(trust.UntrustedLink):  # a sample's own index does not open another file
                self.call(operation="analysis_summary", sample_ids=["S1"], index_paths=[str(self.outside)])
            self.assertTrue(self.call(operation="analysis_summary", index_paths=[str(inside)])["ok"])
            trust.trust([self.outside])
            self.assertTrue(self.call(operation="analysis_summary", index_paths=[str(self.outside)])["ok"])

    def test_hybrids_evalue_filter_raw_lines_and_partners(self):
        # the web's maximum e-value: no arm e-value (.hyb columns 9 and 15) above it
        lines = HYB.read_text().splitlines()

        def passes(line, cap):
            values = []
            for value in (line.split("\t")[8], line.split("\t")[14]):
                try:
                    values.append(float(value))
                except ValueError:
                    pass
            return all(v <= cap for v in values)

        for cap in (1e-10, 1e-20):
            got = self.call(operation="analysis_hybrids", sample_ids=["S1"], filters={"max_evalue": cap}, limit=0)["result"]
            self.assertEqual(got["total"], sum(passes(line, cap) for line in lines))
        both = self.call(operation="analysis_hybrids", sample_ids=["S1", "S2"],
                         filters={"max_evalue": 1e-10, "gene": "18S_rRNA"}, limit=5, with_raw=True)["result"]
        for row in both["rows"]:
            self.assertIn(row["raw"], lines)
            self.assertTrue(passes(row["raw"], 1e-10))
            self.assertEqual(row["evalue1"], float(row["raw"].split("\t")[8]))
        plain = self.call(operation="analysis_hybrids", sample_ids=["S1"], limit=1)["result"]["rows"][0]
        self.assertNotIn("raw", plain)
        self.assertIsInstance(plain["evalue2"], float)
        # the partner panel: the other arm's RNA of the rows, by support or records
        by_support = self.call(operation="analysis_hybrids", sample_ids=["S1", "S2"], filters={"gene": "Zika_virusRNA"},
                               limit=0, partners=True)["result"]
        self.assertEqual(sum(p["records"] for p in by_support["partners"]), by_support["total"])
        supports = [p["support"] for p in by_support["partners"]]
        self.assertEqual(supports, sorted(supports, reverse=True))
        by_records = self.call(operation="analysis_hybrids", sample_ids=["S1"], filters={"gene": "Zika_virusRNA"},
                               limit=0, partners=True, count_mode="records")["result"]["partners"]
        records = [p["records"] for p in by_records]
        self.assertEqual(records, sorted(records, reverse=True))
        self.assertEqual({p["name"]: p["records"] * 2 for p in by_records},
                         {p["name"]: p["records"] for p in by_support["partners"]})
        oriented = self.call(operation="analysis_hybrids", sample_ids=["S1"], filters={"gene1": "Zika_virusRNA"},
                             limit=0, partners=True)["result"]
        self.assertNotIn("partners", oriented)
        # anchor: the rows the region query counts, for its records export
        for region in ({"gene": "Zika_virusRNA", "start": 2000, "end": 2600},
                       {"gene": "Zika_virusRNA", "start": 2000, "end": 2600, "overlap": "contained"},
                       {"gene": "Zika_virusRNA", "start": 3000, "end": 3600, "partner": "18S_rRNA"},
                       {"gene": "Zika_virusRNA", "start": 100, "end": 4000, "partner": "Zika_virusRNA",
                        "partner_start": 5000, "partner_end": 9000}):
            counted = self.call(operation="analysis_region", sample_ids=["S1", "S2"], limit=0, **region)["result"]
            listed = self.call(operation="analysis_hybrids", sample_ids=["S1", "S2"], filters={"anchor": region}, limit=0)["result"]
            self.assertGreater(counted["records"], 0, region)
            self.assertEqual(listed["total"], counted["records"], region)
        # the record drawer's line, by the row's id; both arm orders of a cell
        first = self.call(operation="analysis_hybrids", sample_ids=["S1"], limit=1, offset=4)["result"]["rows"][0]
        line = self.call(operation="analysis_hybrids", sample_ids=["S1"], filters={"id": first["id"]}, limit=1,
                         with_line=True)["result"]["rows"][0]
        self.assertEqual((line["id"], line["line"], line["type_source"]), (first["id"], 5, first["type_source"]))
        self.assertIn("read_start1", first)
        cell = [{"gene1": "Zika_virusRNA", "gene2": "18S_rRNA"}, {"gene1": "18S_rRNA", "gene2": "Zika_virusRNA"}]
        either = self.call(operation="analysis_hybrids", sample_ids=["S1"], filters={"either": cell}, limit=0)["result"]
        self.assertEqual(either["total"], sum(self.call(operation="analysis_hybrids", sample_ids=["S1"], filters=side,
                                                        limit=0)["result"]["total"] for side in cell))
        missing = self.call(operation="analysis_hybrids", sample_ids=["S1"], limit=0,
                            filters={"anchor": {"gene": "nope", "start": 1, "end": 9}})["result"]
        self.assertEqual(missing["total"], 0)
        for bad in ({"filters": {"max_evalue": "1e-5"}}, {"count_mode": "reads"}, {"with_raw": "yes"},
                    {"filters": {"anchor": {"gene": "Zika_virusRNA", "start": 9, "end": 1}}},
                    {"filters": {"anchor": {"gene": "Zika_virusRNA", "start": 1, "end": 9, "partner_start": 1, "partner_end": 5}}}):
            with self.assertRaises(ValueError, msg=bad):
                self.call(operation="analysis_hybrids", sample_ids=["S1"], **bad)

    def test_viewpoint_and_region(self):
        single = self.call(operation="analysis_viewpoint", sample_ids=["S1"], gene="Zika_virusRNA", start=2000, end=2600,
                           bin_size=10)["result"]
        merged = self.call(operation="analysis_viewpoint", sample_ids=["S1", "S2"], gene="Zika_virusRNA", start=2000, end=2600,
                           bin_size=10, measure="reads", types=["Type_1"])["result"]
        self.assertEqual((single["start"], single["end"], single["bin_size"]), (2000, 2600, 10))
        self.assertEqual(len(single["bins"]["value"]), 61)
        # the web's "Full mapped reference" needs a reference length (this
        # project has none): no bins, rather than the observed range
        full = self.call(operation="analysis_viewpoint", sample_ids=["S1"], gene="Zika_virusRNA", start=2000, end=2600,
                         full_reference=True)["result"]
        observed = self.call(operation="analysis_viewpoint", sample_ids=["S1"], gene="Zika_virusRNA")["result"]
        self.assertEqual((full["start"], full["end"], full["bins"]["value"]), (1, None, []))
        self.assertEqual(observed["end"], observed["length"])  # the observed end
        self.assertGreater(single["records"], 0)
        self.assertEqual(merged["measure"], "reads")
        self.assertLess(merged["records"], 2 * single["records"])
        region = self.call(operation="analysis_region", sample_ids=["S1", "S2"], gene="Zika_virusRNA", start=3000, end=3200,
                           partner="Zika_virusRNA", partner_start=1, partner_end=10807, overlap="any", limit=5)["result"]
        alone = self.call(operation="analysis_region", sample_ids=["S1"], gene="Zika_virusRNA", start=3000, end=3200,
                          partner="Zika_virusRNA")["result"]
        self.assertEqual(region["records"], 2 * alone["records"])
        self.assertEqual(len(region["rows"]), 5)
        self.assertEqual(region["rows"][0]["records"] % 2, 0)
        self.assertEqual(set(region["profile"]), {"bin_size", "adjusted", "start", "end", "value"})
        overview = self.call(operation="analysis_overview", sample_ids=["S1", "S2"], limit=1)["result"]
        alone = self.call(operation="analysis_overview", sample_ids=["S1"])["result"]
        self.assertEqual(overview["records"], 2 * alone["records"])
        self.assertEqual(len(overview["rnas"]), 1)
        self.assertEqual(overview["unique_rnas"], alone["unique_rnas"])
        for request in ({"operation": "analysis_viewpoint", "sample_ids": ["S1"]},
                        {"operation": "analysis_viewpoint", "sample_ids": ["S1"], "gene": "Zika_virusRNA", "start": "1"},
                        {"operation": "analysis_region", "sample_ids": ["S1"], "gene": "Zika_virusRNA", "start": 1},
                        {"operation": "analysis_overview", "sample_ids": ["S1"], "limit": -1},
                        {"operation": "analysis_region", "sample_ids": ["S1"], "gene": "Zika_virusRNA", "start": 1, "end": 9,
                         "overlap": "inside"}):
            with self.assertRaises(ValueError, msg=request):
                self.call(**request)

    def test_errors(self):
        for request in (
            {"operation": "analysis_summary", "sample_ids": ["NOPE"]},
            {"operation": "analysis_summary", "sample_ids": ["PENDING"]},
            {"operation": "analysis_summary", "sample_ids": ["ESCAPE"]},
            {"operation": "analysis_summary", "sample_ids": "S1"},
            {"operation": "analysis_summary"},
            {"operation": "analysis_summary", "index_paths": [str(Path(self.tmp.name) / "missing")]},
            {"operation": "analysis_contact_bins", "sample_ids": ["S1"]},
            {"operation": "analysis_contact_bins", "sample_ids": ["S1"], "gene": "18S_rRNA", "bin_size": "10"},
            {"operation": "analysis_hybrids", "sample_ids": ["S1"], "filters": []},
            {"operation": "analysis_hybrids", "sample_ids": ["S1"], "limit": True},
        ):
            with self.assertRaises(ValueError, msg=request):
                self.call(**request)

    def test_hyb_sample_task_builds_contact_and_index(self):
        project = Path(self.tmp.name) / "build.hyb2proj"
        new_project(project, "Index build")
        source = Path(self.tmp.name) / "given.hyb"
        shutil.copyfile(HYB, source)
        reference = ROOT / "data" / "Zika_18S_formatted.fasta"
        for mode in ("copied", "linked"):
            added = handle({"operation": "add_sample", "path": str(project), "source": str(source), "reference": str(reference),
                            "gene_id": "18S_rRNA", "mode": mode, "name": "given_" + mode}, repo_root=ROOT)
            self.assertTrue(added["ok"], added)
            sample_id = added["sample"]["id"]
            run_dir = project / "runs" / ("index-" + mode)
            run_dir.mkdir(parents=True)
            result = handle({"operation": "sample_pipeline_run", "project_path": str(project), "sample_id": sample_id,
                             "task_id": "index-" + mode, "run_dir": str(run_dir)}, repo_root=ROOT)
            self.assertTrue(result["ok"], result)
            self.assertEqual(json.loads((run_dir / "result.json").read_text())["status"], "succeeded")
            self.assertEqual(json.loads((run_dir / "progress.json").read_text())["stage"], "done")
            stored = next(s for s in json.loads((project / "project.json").read_text())["samples"] if s["id"] == sample_id)
            self.assertEqual(stored["stages"]["index"]["status"], "succeeded")
            self.assertEqual(stored["outputs"]["index"], "samples/%s/given_%s.index.sqlite" % (sample_id, mode))
            contact = project / stored["outputs"]["contact"]
            self.assertEqual(contact.name, "given_%s.18S_rRNA.contact.txt" % mode)
            self.assertEqual(contact.read_bytes(), (ROOT / "pipeline/tests/golden/testData.18S_rRNA.contact.txt").read_bytes())
            summary = handle({"operation": "analysis_summary", "project_path": str(project), "sample_ids": [sample_id]},
                             repo_root=ROOT)
            self.assertEqual(summary["result"]["merged"]["records"], 10411)
        with self.assertRaises(ValueError):
            handle({"operation": "sample_pipeline_run", "project_path": str(project), "sample_id": "nope"}, repo_root=ROOT)

    def test_missing_backend(self):
        with self.assertRaisesRegex(ValueError, "not bundled"):
            handle({"operation": "analysis_summary", "project_path": str(self.project), "sample_ids": ["S1"]},
                   repo_root=Path(self.tmp.name))


@unittest.skipUnless(shutil.which("node"), "Node is required for Web contact parity")
class ContactParityTest(unittest.TestCase):
    def test_cli_web_desktop_accept_the_same_records(self):
        sys.path.insert(0, str(ROOT / "pipeline"))
        from hyb2analysis import coverage, index, query
        from desktop.runtime.compare import write_pair_contact

        def row(name, one, start, end, two, start2, end2, support=1, reads=7):
            identifier = f"{name}_{reads}" if reads is not None else name
            return f"{identifier}\tACGU\t.\t{one}\t1\t2\t{start}\t{end}\t1\t{two}\t3\t4\t{start2}\t{end2}\t1\tcount_total={support}\n"

        def cells(path):
            return {(int(x), int(y)): int(n) for x, y, n in
                    (line.split() for line in path.read_text().splitlines() if line[:1].isdigit())}

        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            project = base / "p.hyb2proj"
            new_project(project, "Contact parity")
            # Valid records straddle the old arm-length cut-off and bin edges.
            # Like tom/gk-dev plot_hybrids_3: each row adds one per covered cell,
            # and inter-RNA reverse rows are transposed, not discarded.
            # Missing/zero reads occur before and after positive reads, both
            # in shared cells and in cells with no reads at all.
            valid = [("A", 61, 69, "A", 71, 79, 4, None),
                     ("A", 20, 21, "A", 31, 39, 2, None),
                     ("A", 1, 10000, "A", 31, 39, 1, 7),
                     ("A", 1, 10001, "A", 41, 49, 3, 2),
                     ("A", 20, 21, "A", 31, 39, 1, 0),
                     ("B", 51, 59, "A", 2, 10002, 2, 5)]
            hyb = base / "edge.hyb"
            text = "".join(row(str(i), *record) for i, record in enumerate(valid))
            for partner in ("A", "B"):
                text += row("#comment", "A", 11, 19, partner, 31, 39)
                for start, end in ((0, 1), (-1, 3), ("1.5", 5), (19, 11)):
                    text += row("invalid", "A", start, end, partner, 31, 39)
                text += row("bad_metadata", "A", 11, 19, partner, 31, 39, 0)
                for value in ("1e309", "-1e309"):
                    text += row("overflow", "A", 11, 19, partner, 31, 39).replace("count_total=1", value)
            hyb.write_text("\ufeff" + text, encoding="utf-8")
            packed = base / "edge.hyb.gz"
            packed.write_bytes(gzip.compress(hyb.read_bytes()))
            idx = project / "edge.sqlite"
            index.build(hyb, idx)
            manifest = json.loads((project / "project.json").read_text())
            manifest["samples"] = [{"id": "sample", "outputs": {"index": "edge.sqlite"}}]
            (project / "project.json").write_text(json.dumps(manifest))
            queries = [{"rnaX": "A", "rnaY": partner, "binSize": size, "measure": measure, "orientation": "normalised"}
                       for partner in ("A", "B") for size in (10, 20) for measure in ("records", "support", "reads")]
            queries += [{"rnaX": "A", "rnaY": "A", "binSize": 10, "measure": measure,
                         "region": region, "orientation": "normalised"}
                        for measure in ("records", "support", "reads")
                        for region in ({"x": [15, 19], "y": [35, 39]}, {"x": [11000, 11009], "y": [31, 39]},
                                       {"x": [15, 19]}, {"y": [35, 39]})]
            request = base / "request.json"
            request.write_text(json.dumps({"path": str(hyb), "contactQueries": queries}))
            web = json.loads(subprocess.check_output([shutil.which("node"),
                str(Path(__file__).with_name("web_compare_reference.js")), str(request)], cwd=ROOT, encoding="utf-8"))
            self.assertEqual(len(web), len(queries))
            try:
                for number, (q, result) in enumerate(zip(queries, web)):
                    with self.subTest(query=q):
                        expected = {}
                        expected_records, expected_support = {}, {}
                        records_used = total_support = 0
                        expected_total = 0
                        b = q["binSize"]
                        for one, start, end, two, start2, end2, support, reads in valid:
                            if one == "A" and two == q["rnaY"]:
                                pass
                            elif one == q["rnaY"] and two == "A":
                                start, end, start2, end2 = start2, end2, start, end
                            else:
                                continue
                            weight = {"records": 1, "support": support, "reads": reads or 0}[q["measure"]]
                            contributed = False
                            for x in range(start // b * b, end + 1, b):
                                for y in range(start2 // b * b, end2 + 1, b):
                                    region = q.get("region")
                                    if region and any(not region[axis][0] // b <= value // b <= region[axis][1] // b
                                                      for axis, value in (("x", x), ("y", y)) if axis in region):
                                        continue
                                    if weight:
                                        expected[x, y] = expected.get((x, y), 0) + weight
                                    expected_records[x, y] = expected_records.get((x, y), 0) + 1
                                    expected_support[x, y] = expected_support.get((x, y), 0) + support
                                    contributed = True
                            if contributed:
                                expected_total += weight
                                records_used += 1
                                total_support += support
                        self.assertEqual({(x, y): n for x, y, n in result["explore"]}, expected)
                        self.assertEqual(result["measure"], q["measure"])
                        self.assertEqual(result["total"], expected_total)
                        self.assertEqual((result["recordsUsed"], result["totalSupport"]), (records_used, total_support))
                        self.assertEqual(result["records"], [expected_records[x, y] for x, y, _ in result["explore"]])
                        self.assertEqual(result["support"], [expected_support[x, y] for x, y, _ in result["explore"]])
                        desktop = handle({"operation": "analysis_contact_bins", "project_path": str(project),
                            "sample_ids": ["sample"], "gene": "A", "gene2": q["rnaY"], "bin_size": b,
                            "measure": q["measure"], "orientation": "both", "fixed_bin": True,
                            "region": q.get("region")}, repo_root=ROOT)["result"]
                        self.assertEqual(dict(zip(zip(desktop["x"], desktop["y"]), desktop["count"])), expected)
                        self.assertEqual(desktop["total"], expected_total)
                        if q.get("region"):
                            continue  # CLI coverage exports whole maps, not region windows.
                        for source in (hyb, packed, idx):
                            out = base / f"cli-{number}.tsv"
                            done = subprocess.run([sys.executable, "-B", "-m", "hyb2analysis", "coverage",
                                "-i", str(source), "-a", "A", "-b", q["rnaY"], "--bin-size", str(b),
                                "--measure", q["measure"], "-o", str(out)], cwd=ROOT, text=True, capture_output=True,
                                env={**os.environ, "PYTHONPATH": str(ROOT / "pipeline")})
                            self.assertEqual(done.returncode, 0, done.stderr)
                            self.assertEqual(cells(out), expected, str(source))
                            self.assertIn(f"cell contributions ({q['measure']}): {sum(expected.values())}",
                                          (base / "contact_map.svg").read_text())
                        if q["measure"] == "records":
                            self.assertEqual({(x, y): n for x, y, n in result["compare"]}, expected)
                            if b == 10:
                                out = base / "desktop-contact.txt"
                                if q["rnaY"] == "A":
                                    coverage.write_contact(hyb, "A", out)
                                    sparse = {(int(x), int(y)): int(n) for x, y, n in
                                              (line.split() for line in coverage.contact_lines(hyb, "A", exact_fallback_only=True))}
                                    self.assertEqual(sparse, expected)
                                else:
                                    write_pair_contact(hyb, "A", "B", out)
                                self.assertEqual(cells(out), expected)
            finally:
                query.close_all()

    def test_optional_numbers_and_homodimer_subsets(self):
        from desktop.runtime.samples import add_sample
        sys.path.insert(0, str(ROOT / "pipeline"))
        from hyb2analysis import hybfile, query

        # Expected values are the HYB decimal grammar, not Python float() or
        # JavaScript Number(). A 400-digit overlap used to crash the 18-column
        # index path while the same 17-column record imported successfully.
        numbers = [("", None), (".", None), ("0x10", None), ("0b1010", None), ("0o12", None),
                   ("1_0", None), ("1e309", None), ("-1e309", None), ("9" * 400, None),
                   ("NaN", None), ("Infinity", None), (" 4.999 ", 4.999), ("5.", 5),
                   (".5e1", 5), ("+1.25E+1", 12.5), ("-6.25", -6.25),
                   ("9007199254740991", 9007199254740991), ("1e308", 1e308)]
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            for layout in (17, 18):
                with self.subTest(layout=layout):
                    hyb = base / f"numbers-{layout}.hyb"
                    rows = []
                    for i, (text, _) in enumerate(numbers):
                        columns = [f"n{i}_7", "ACGU", text, "A", text, text, "3", "12", text,
                                   "A", text, text, "23", "32", text]
                        columns += ([""] if layout == 18 else []) + [text, "Type_1"]
                        rows.append("\t".join(columns) + "\n")
                    hyb.write_text("".join(rows), encoding="utf-8")
                    project = base / f"numbers-{layout}.hyb2proj"
                    new_project(project, "Optional numbers")
                    sample = add_sample(project, hyb, name="sample", mode="copied", gene_id="A")
                    imported = handle({"operation": "sample_pipeline_run", "project_path": str(project),
                        "sample_id": sample["id"], "task_id": "index"}, repo_root=ROOT)
                    self.assertTrue(imported["ok"], imported)
                    manifest = json.loads((project / "project.json").read_text())
                    idx = project / manifest["samples"][0]["outputs"]["index"]
                    native_args = {"project_path": str(project), "sample_ids": [sample["id"]]}
                    queries = [{"rnaX": "A", "rnaY": "A", "binSize": 10, "homodimer": subset}
                               for subset in ("all", "only", "exclude")]
                    request = base / "numbers.json"
                    request.write_text(json.dumps({"path": str(hyb), "contactQueries": queries, "hybridQueries": [
                        {"selection": "sample", "query": {}},
                        {"selection": "sample", "query": {"filters": {"maxEvalue": "5"}}}]}))
                    web = json.loads(subprocess.check_output([shutil.which("node"),
                        str(Path(__file__).with_name("web_compare_reference.js")), str(request)], cwd=ROOT, encoding="utf-8"))
                    try:
                        native = handle({"operation": "analysis_hybrids", **native_args}, repo_root=ROOT)["result"]
                        self.assertEqual(native["total"], len(numbers))
                        self.assertEqual(web[3]["total"], len(numbers))
                        for (text, expected), raw, n, w in zip(numbers, rows, native["rows"], web[3]["rows"]):
                            with self.subTest(layout=layout, number=text):
                                parsed = hybfile.parse(raw.encode())
                                self.assertEqual((parsed.dg, parsed.overlap), (expected, expected))
                                for native_key, web_key in (("dg", "dg"), ("overlap", "overlapScore"),
                                        ("evalue1", "rnaOneEvalue"), ("evalue2", "rnaTwoEvalue"),
                                        ("read_start1", "rnaOneReadStart"), ("read_end1", "rnaOneReadEnd"),
                                        ("read_start2", "rnaTwoReadStart"), ("read_end2", "rnaTwoReadEnd")):
                                    self.assertEqual(n[native_key], expected, native_key)
                                    self.assertEqual(w[web_key], expected, web_key)
                        filtered = handle({"operation": "analysis_hybrids", **native_args,
                                           "filters": {"max_evalue": 5}}, repo_root=ROOT)["result"]
                        expected_names = [f"n{i}_7" for i, (_, value) in enumerate(numbers) if value is None or value <= 5]
                        self.assertEqual([r["name"] for r in filtered["rows"]], expected_names)
                        self.assertEqual([r["id"] for r in web[4]["rows"]], expected_names)
                        packed = base / f"numbers-{layout}.hyb.gz"
                        packed.write_bytes(gzip.compress(hyb.read_bytes()))
                        for q, w in zip(queries, web):
                            with self.subTest(layout=layout, subset=q["homodimer"]):
                                selected = sum(q["homodimer"] == "all" or
                                    (value is not None and value >= 5) == (q["homodimer"] == "only")
                                    for _, value in numbers)
                                expected = {(0, 20): selected, (0, 30): selected,
                                            (10, 20): selected, (10, 30): selected}
                                n = handle({"operation": "analysis_contact_bins", **native_args, "gene": "A",
                                    "homodimer": None if q["homodimer"] == "all" else q["homodimer"]}, repo_root=ROOT)["result"]
                                self.assertEqual(n["total"], selected)
                                self.assertEqual(w["total"], selected)
                                self.assertEqual(dict(zip(zip(n["x"], n["y"]), n["count"])), expected)
                                self.assertEqual({(x, y): count for x, y, count in w["explore"]}, expected)
                                for source in (hyb, packed, idx):
                                    out = base / "numbers.tsv"
                                    done = subprocess.run([sys.executable, "-B", "-m", "hyb2analysis", "coverage",
                                        "-i", str(source), "-a", "A", "--homodimer", q["homodimer"], "-o", str(out)],
                                        cwd=ROOT, text=True, capture_output=True,
                                        env={**os.environ, "PYTHONPATH": str(ROOT / "pipeline")})
                                    self.assertEqual(done.returncode, 0, done.stderr)
                                    self.assertEqual({(int(x), int(y)): int(n) for x, y, n in
                                        (line.split() for line in out.read_text().splitlines() if line[:1].isdigit())}, expected)
                    finally:
                        query.close_all()

    def test_sequence_ranges_are_one_based_but_contact_bins_include_zero(self):
        from desktop.runtime.samples import add_sample
        sys.path.insert(0, str(ROOT / "pipeline"))
        from hyb2analysis import query

        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            hyb, ref, project = base / "range.hyb", base / "ref.fa", base / "range.hyb2proj"
            hyb.write_text("r_7\tACGU\t.\tA\t1\t2\t3\t12\t1\tA\t3\t4\t23\t32\t1\t\t0\tType_1\n")
            ref.write_text(">A\n" + "A" * 40 + "\n")
            new_project(project, "Sequence ranges")
            sample = add_sample(project, hyb, name="sample", mode="copied", reference=ref, gene_id="A")
            imported = handle({"operation": "sample_pipeline_run", "project_path": str(project),
                "sample_id": sample["id"], "task_id": "index"}, repo_root=ROOT)
            self.assertTrue(imported["ok"], imported)
            manifest = json.loads((project / "project.json").read_text())
            idx = project / manifest["samples"][0]["outputs"]["index"]
            native_args = {"project_path": str(project), "sample_ids": [sample["id"]], "gene": "A"}
            windows = [(0, 32, None), (0, 0, None), (1, 0, None), (-1, 32, None), (1, 1, 0), (1, 32, 1)]
            regions = [({"start": start, "end": end}, count) for start, end, count in windows]
            regions += [({"start": 3, "end": 12, "partner_start": start, "partner_end": end}, count)
                        for start, end, count in ((0, 32, None), (0, 0, None), (23, 32, 1))]
            region_queries = [{"selection": "sample", "query": {"region": {"rna": "A", "partner": "A",
                **{ {"partner_start": "partnerStart", "partner_end": "partnerEnd"}.get(k, k): v for k, v in bounds.items()}}}}
                for bounds, _ in regions]
            viewpoints = [{"rna": "A", "measure": "records", "start": start, "end": end} for start, end, _ in windows]
            viewpoints += [{"rna": "A", "measure": "records"},
                           {"rna": "A", "measure": "records", "rangeMode": "reference", "start": 0, "end": 0}]
            request = base / "ranges.json"
            contact_region = {"x": [0, 9], "y": [20, 29]}
            request.write_text(json.dumps({"path": str(hyb), "referenceLength": 40,
                "contactQueries": [{"rnaX": "A", "rnaY": "A", "binSize": 10, "region": contact_region}],
                "hybridQueries": region_queries, "viewpointQueries": viewpoints}))
            web = json.loads(subprocess.check_output([shutil.which("node"),
                str(Path(__file__).with_name("web_compare_reference.js")), str(request)], cwd=ROOT, encoding="utf-8"))
            try:
                contact = handle({"operation": "analysis_contact_bins", **native_args,
                                  "region": contact_region}, repo_root=ROOT)["result"]
                self.assertEqual(list(zip(contact["x"], contact["y"], contact["count"])), [(0, 20, 1)])
                self.assertEqual(web[0]["explore"], [[0, 20, 1]])
                for (bounds, count), w in zip(regions, web[1:]):
                    with self.subTest(region=bounds):
                        region = {"operation": "analysis_region", **native_args, "partner": "A", **bounds}
                        anchor = {"operation": "analysis_hybrids", **native_args,
                                  "filters": {"anchor": {"gene": "A", "partner": "A", **bounds}}}
                        if count is None:
                            self.assertEqual(w["total"], 0)
                            for args in (region, anchor):
                                with self.assertRaises(ValueError):
                                    handle(args, repo_root=ROOT)
                        else:
                            self.assertEqual(handle(region, repo_root=ROOT)["result"]["records"], count)
                            self.assertEqual(handle(anchor, repo_root=ROOT)["result"]["total"], count)
                            self.assertEqual(w["total"], count)
                for (start, end, count), w in zip(windows, web[1 + len(regions):]):
                    with self.subTest(viewpoint=(start, end)):
                        args = {"operation": "analysis_viewpoint", **native_args, "start": start, "end": end}
                        self.assertEqual(w["ready"], count is not None)
                        for source in (hyb, idx):
                            out = base / "range.gplot"
                            done = subprocess.run([sys.executable, "-B", "-m", "hyb2analysis", "viewpoint",
                                "-i", str(source), "-a", "A", "--start", str(start), "--end", str(end), "-o", str(out)],
                                cwd=ROOT, text=True, capture_output=True,
                                env={**os.environ, "PYTHONPATH": str(ROOT / "pipeline")})
                            self.assertEqual(done.returncode, 2 if count is None else 0, done.stderr)
                            if count is not None:
                                expected = [float(3 <= p <= 12 or 23 <= p <= 32) for p in range(start, end + 1)]
                                self.assertEqual([float(line.split()[1]) for line in out.read_text().splitlines()[1:]], expected)
                        if count is None:
                            with self.assertRaises(ValueError):
                                handle(args, repo_root=ROOT)
                        else:
                            native = handle(args, repo_root=ROOT)["result"]
                            self.assertEqual(native["records"], count)
                            self.assertEqual(native["bins"]["value"], expected)
                            self.assertEqual([b["value"] for b in w["bins"]], expected)
                # Omitted bounds retain the observed extent. Full-reference
                # mode ignores typed bounds, including zero, on both hosts.
                for full, w, span in ((False, web[-2], (3, 32)), (True, web[-1], (1, 40))):
                    args = {"full_reference": True, "start": 0, "end": 0} if full else {}
                    native = handle({"operation": "analysis_viewpoint", **native_args, **args}, repo_root=ROOT)["result"]
                    self.assertEqual((native["start"], native["end"]), span)
                    self.assertEqual((w["start"], w["end"]), span)
                    self.assertEqual(native["bins"]["value"], [b["value"] for b in w["bins"]])
            finally:
                query.close_all()

    def test_reference_bounds_match_cli_and_web_pages(self):
        from desktop.runtime.samples import add_reference, add_sample
        sys.path.insert(0, str(ROOT / "pipeline"))
        from hyb2analysis import query

        for length in (40, 30, None):
            with self.subTest(reference_length=length), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                hyb, ref, project = base / "range.hyb", base / "ref.fa", base / "range.hyb2proj"
                hyb.write_text("r_7\tACGU\t.\tA\t1\t2\t3\t12\t1\tA\t3\t4\t23\t32\t1\n"
                               "s_5\tACGU\t.\tB\t1\t2\t5\t10\t1\tA\t3\t4\t15\t19\t1\n")
                if length is not None:
                    ref.write_text(">A\n" + "A" * length + "\n>B\n" + "C" * 20 + "\n")
                new_project(project, "Reference bounds")
                older = base / "unselected.fa"
                older.write_text(">A\nAAAAAAAA\n>B\nCCCCCCCC\n")
                add_reference(project, older, mode="copied")
                sample = add_sample(project, hyb, name="sample", mode="copied",
                                    reference=ref if length is not None else None, gene_id="A")
                built = handle({"operation": "sample_pipeline_run", "project_path": str(project),
                                "sample_id": sample["id"], "task_id": "index"}, repo_root=ROOT)
                self.assertTrue(built["ok"], built)
                manifest = json.loads((project / "project.json").read_text())
                idx = project / manifest["samples"][0]["outputs"]["index"]
                packed = base / "range.hyb.gz"
                packed.write_bytes(gzip.compress(hyb.read_bytes()))
                # The observed end (32) remains valid even with a shorter
                # reference, including when a partner filter hides that arm.
                windows = [(1, 32, 2), (33, 40, None if length == 30 else 0),
                           (1, 41, 2 if length is None else None), (41, 45, 0 if length is None else None)]
                cases = [(kind, {"rna": "A", "start": start, "end": end}, count)
                         for kind in ("viewpoint", "region") for start, end, count in windows]
                cases += [("viewpoint", {"rna": "A", "start": 1, "end": 32, "partner": "B"}, 1)]
                cases += [("region", {"rna": "A", "start": 1, "end": 32, "partner": "B",
                                      "partnerStart": 1, "partnerEnd": end}, count)
                          for end, count in ((20, 1), (21, 1 if length is None else None))]
                request = base / "request.json"
                request.write_text(json.dumps({"path": str(hyb), "reference": str(ref) if length is not None else None,
                    "pageQueries": [{"kind": kind, "query": q} for kind, q, _ in cases]}))
                web = json.loads(subprocess.check_output([shutil.which("node"),
                    str(Path(__file__).with_name("web_compare_reference.js")), str(request)], cwd=ROOT, encoding="utf-8"))
                self.assertEqual(len(web), len(cases))
                try:
                    for (kind, q, count), browser in zip(cases, web):
                        with self.subTest(kind=kind, query=q):
                            self.assertEqual(browser.get("ready", not browser.get("invalid", False)), count is not None)
                            args = {{"rna": "gene", "partnerStart": "partner_start", "partnerEnd": "partner_end"}.get(k, k): v
                                    for k, v in q.items()}
                            if count is None:
                                with self.assertRaisesRegex(ValueError, "last position|exceed"):
                                    handle({"operation": "analysis_" + kind, "project_path": str(project),
                                            "sample_ids": [sample["id"]], **args}, repo_root=ROOT)
                            else:
                                native = handle({"operation": "analysis_" + kind, "project_path": str(project),
                                                 "sample_ids": [sample["id"]], **args}, repo_root=ROOT)["result"]
                                self.assertEqual(native["records"], count)
                                self.assertEqual(len(browser["records"]), count)
                            if kind != "viewpoint":
                                continue  # CLI has no Region Explorer command.
                            expected = [float(sum(s <= pos <= e for s, e in
                                ([(15, 19)] if q.get("partner") else [(3, 12), (23, 32), (15, 19)])))
                                for pos in range(q["start"], q["end"] + 1)]
                            for source in (hyb, packed, idx):
                                out = base / "range.gplot"
                                out.write_text("previous export\n")
                                options = ["-d", str(ref)] if length is not None else []
                                if q.get("partner"):
                                    options += ["-b", q["partner"]]
                                done = subprocess.run([sys.executable, "-B", "-m", "hyb2analysis", "viewpoint",
                                    "-i", str(source), "-a", "A", "--start", str(q["start"]), "--end", str(q["end"]),
                                    "-o", str(out), *options], cwd=ROOT, text=True, capture_output=True,
                                    env={**os.environ, "PYTHONPATH": str(ROOT / "pipeline")})
                                self.assertEqual(done.returncode, 2 if count is None else 0, done.stderr)
                                if count is None:
                                    self.assertEqual(out.read_text(), "previous export\n")
                                else:
                                    self.assertEqual([float(line.split()[1]) for line in out.read_text().splitlines()[1:]], expected)
                finally:
                    query.close_all()

    def test_unicode_fields_match_cli_web_and_desktop(self):
        sys.path.insert(0, str(ROOT / "pipeline"))
        from hyb2analysis import index, query

        def row(name, gene="A", start="11", tail="\t0\tType_1", dg="."):
            return f"{name}\t\u2003ACGU\ufeff\t{dg}\t{gene}\t1\t2\t{start}\t13\t\u00a01e-9\u00a0\t{gene}\t3\t4\t21\t23\t1e-9\t{tail}\n"

        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            hyb, packed, project = base / "space.hyb", base / "space.hyb.gz", base / "p.hyb2proj"
            hyb.write_text("\u00a0# comment\n\u2003\n" + row("control_3")
                + row("name_5", gene="\u00a0A\u00a0")
                + row("coord_11", start="\u00a011\u00a0", tail="\u00a0\t0\t\u2003Type_1\ufeff")
                + row("identifier_7\u00a0") + row("overlap_13", tail="\t\u00a05\u00a0\tType_1", dg="\ufeff-3\u2003")
                + row("metadata_2", gene="B", tail="count_total\u00a0=\u20034")
                + row("legacy_3", gene="B", tail="\ufeff3\u00a0")
                # Python str.strip accepts these; JavaScript trim does not.
                + row("invalid_17", start="\u008511\u0085") + row("invalid_19", start="\x1c11\x1c"), encoding="utf-8")
            packed.write_bytes(gzip.compress(hyb.read_bytes()))
            new_project(project, "Unicode HYB fields")
            idx = project / "space.sqlite"
            meta = index.build(hyb, idx)
            manifest = json.loads((project / "project.json").read_text())
            manifest["samples"] = [{"id": "sample", "outputs": {"index": idx.name}}]
            (project / "project.json").write_text(json.dumps(manifest))
            cases = [(gene, measure, total) for gene, totals in
                     (("A", (5, 39, 5)), ("B", (2, 5, 7)))
                     for measure, total in zip(("records", "reads", "support"), totals)]
            request = base / "request.json"
            request.write_text(json.dumps({"path": str(hyb), "contactQueries": [
                {"rnaX": gene, "rnaY": gene, "binSize": 10, "measure": measure}
                for gene, measure, _ in cases], "hybridQueries": [{"selection": "sample", "query": {}}]}))
            web = json.loads(subprocess.check_output([shutil.which("node"),
                str(Path(__file__).with_name("web_compare_reference.js")), str(request)], cwd=ROOT, encoding="utf-8"))
            try:
                for (gene, measure, total), browser in zip(cases, web):
                    with self.subTest(gene=gene, measure=measure):
                        self.assertEqual(browser["explore"], [[10, 20, total]])
                        self.assertEqual(browser["total"], total)
                        native = handle({"operation": "analysis_contact_bins", "project_path": str(project),
                            "sample_ids": ["sample"], "gene": gene, "bin_size": 10,
                            "measure": measure, "fixed_bin": True}, repo_root=ROOT)["result"]
                        self.assertEqual(list(zip(native["x"], native["y"], native["count"])), [(10, 20, total)])
                        self.assertEqual(native["total"], total)
                        for source in (hyb, packed, idx):
                            with self.subTest(source=source.name):
                                out = base / "contact.tsv"
                                done = subprocess.run([sys.executable, "-B", "-m", "hyb2analysis", "coverage",
                                    "-i", str(source), "-a", gene, "--measure", measure, "-o", str(out)],
                                    cwd=ROOT, text=True, capture_output=True,
                                    env={**os.environ, "PYTHONPATH": str(ROOT / "pipeline")})
                                self.assertEqual(done.returncode, 0, done.stderr)
                                self.assertEqual([line for line in out.read_text().splitlines() if line[:1].isdigit()],
                                                 [f"10\t20\t{total}"])
                self.assertEqual((meta["records"], meta["invalid"], meta["skipped_comment"], meta["skipped_blank"],
                                  meta["canonical_records"], meta["legacy_column16"]), (7, 2, 1, 1, 5, 1))
                rows = handle({"operation": "analysis_hybrids", "project_path": str(project),
                    "sample_ids": ["sample"], "with_raw": True}, repo_root=ROOT)["result"]["rows"]
                self.assertEqual([r["reads"] for r in rows], [3, 5, 11, 7, 13, 2, 3])
                self.assertEqual(rows[4]["overlap"], 5)
                self.assertEqual(rows[4]["dg"], -3)
                self.assertEqual(len(rows), len(web[-1]["rows"]))
                for native, browser in zip(rows, web[-1]["rows"]):
                    for n, w in (("name", "id"), ("gene1", "rnaOne"), ("sequence", "sequence"), ("type", "chimeraType"),
                                 ("type_source", "chimeraTypeSource"), ("evalue1", "rnaOneEvalue"), ("raw", "raw")):
                        self.assertEqual(native[n], browser[w], (native["name"], n))
            finally:
                query.close_all()

    def test_fasta_validation_matches_cli_web_and_desktop(self):
        from desktop.runtime.samples import read_fasta_sequences
        sys.path.insert(0, str(ROOT / "pipeline"))
        from hyb2analysis import index, query

        cases = [("valid", ">A\n" + "A" * 40 + "\n>B\n" + "C" * 100 + "\n", "A", 40),
                 ("duplicate", ">A\n" + "A" * 40 + "\n>A\n" + "C" * 100 + "\n", "A", None),
                 ("late-duplicate", ">A\n" + "A" * 40 + "\n>B\nACGU\n>B\nCC\n", "A", None),
                 ("pipe", ">A|genome\n" + "A" * 40 + "\n", "A_genome", 40),
                 ("pipe-bom", "\ufeff>A|genome\n" + "C" * 100 + "\n", "A_genome", 100)]
        for label, text, gene, length in cases:
            with self.subTest(fasta=label), tempfile.TemporaryDirectory() as tmp:
                base = Path(tmp)
                ref, packed_ref, hyb, idx = base / "ref.fa", base / "ref.fa.GZ", base / "data.hyb", base / "data.sqlite"
                ref.write_text(text, encoding="utf-8")
                packed_ref.write_bytes(gzip.compress(ref.read_bytes()))
                hyb.write_text(f"r_7\tACGU\t.\t{gene}\t1\t2\t11\t13\t1\t{gene}\t3\t4\t21\t23\t1\n")
                index.build(hyb, idx)
                request = base / "request.json"
                request.write_text(json.dumps({"path": str(hyb), "reference": str(ref), "pageQueries": [
                    {"kind": "viewpoint", "query": {"rna": gene, "rangeMode": "reference"}}]}))
                web = subprocess.run([shutil.which("node"), str(Path(__file__).with_name("web_compare_reference.js")),
                                      str(request)], cwd=ROOT, encoding="utf-8", capture_output=True)
                self.assertEqual(web.returncode, 1 if length is None else 0, web.stderr)
                if length is None:
                    self.assertIn("Duplicate FASTA ID", web.stderr)
                    with self.assertRaisesRegex(ValueError, "duplicate FASTA ID"):
                        read_fasta_sequences(ref)
                else:
                    browser, = json.loads(web.stdout)
                    self.assertTrue(browser["ready"])
                    self.assertEqual(browser["end"], length)
                    self.assertEqual({s["name"]: s["length"] for s in read_fasta_sequences(ref)}[gene], length)
                try:
                    for source in (hyb, idx):
                        for reference in (ref, packed_ref):
                            with self.subTest(source=source.name, reference=reference.name):
                                out = base / "view.gplot"
                                out.write_text("previous export\n")
                                done = subprocess.run([sys.executable, "-B", "-m", "hyb2analysis", "viewpoint", "-i", str(source),
                                    "-a", gene, "-d", str(reference), "-o", str(out)], cwd=ROOT, text=True, capture_output=True,
                                    env={**os.environ, "PYTHONPATH": str(ROOT / "pipeline")})
                                self.assertEqual(done.returncode, 2 if length is None else 0, done.stderr)
                                if length is None:
                                    self.assertIn("duplicate FASTA ID", done.stderr)
                                    self.assertEqual(out.read_text(), "previous export\n")
                                else:
                                    self.assertEqual(len(out.read_text().splitlines()) - 1, length)
                finally:
                    query.close_all()

    def test_viewpoint_exports_preserve_small_nonzero_values(self):
        from desktop.runtime.samples import add_sample
        sys.path.insert(0, str(ROOT / "pipeline"))
        from hyb2analysis import query

        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            hyb, packed, ref, project = base / "small.hyb", base / "small.hyb.gz", base / "ref.fa", base / "p.hyb2proj"
            hyb.write_text("r_7\tACGU\t.\tA\t1\t2\t11\t11\t1\tA\t3\t4\t21\t21\t1\n")
            packed.write_bytes(gzip.compress(hyb.read_bytes()))
            ref.write_text(">A\n" + "A" * 100_000 + "\n")
            new_project(project, "Viewpoint precision")
            sample = add_sample(project, hyb, name="sample", mode="copied", reference=ref, gene_id="A")
            self.assertTrue(handle({"operation": "sample_pipeline_run", "project_path": str(project),
                "sample_id": sample["id"], "task_id": "index"}, repo_root=ROOT)["ok"])
            manifest = json.loads((project / "project.json").read_text())
            idx = project / manifest["samples"][0]["outputs"]["index"]
            sizes = (10_000, 30_000, 100_000)
            request = base / "request.json"
            request.write_text(json.dumps({"path": str(hyb), "reference": str(ref), "pageQueries": [
                {"kind": "viewpoint", "query": {"rna": "A", "start": 1, "end": 100_000, "binSize": size}}
                for size in sizes]}))
            web = json.loads(subprocess.check_output([shutil.which("node"),
                str(Path(__file__).with_name("web_compare_reference.js")), str(request)], cwd=ROOT, encoding="utf-8"))
            try:
                for size, browser in zip(sizes, web):
                    with self.subTest(bin_size=size):
                        # Two one-nucleotide arms in the first bin; the others are empty.
                        expected = [2 / size] + [0.0] * (-(-100_000 // size) - 1)
                        self.assertTrue(browser["ready"])
                        self.assertEqual([float(row.split("\t")[2]) for row in browser["tsv"].splitlines()[1:]], expected)
                        native = handle({"operation": "analysis_viewpoint", "project_path": str(project),
                            "sample_ids": [sample["id"]], "gene": "A", "start": 1, "end": 100_000,
                            "bin_size": size}, repo_root=ROOT)["result"]
                        self.assertEqual(native["bins"]["value"], expected)
                        for source in (hyb, packed, idx):
                            out = base / "view.gplot"
                            done = subprocess.run([sys.executable, "-B", "-m", "hyb2analysis", "viewpoint", "-i", str(source),
                                "-a", "A", "-d", str(ref), "--bin-size", str(size), "-o", str(out)],
                                cwd=ROOT, text=True, capture_output=True,
                                env={**os.environ, "PYTHONPATH": str(ROOT / "pipeline")})
                            self.assertEqual(done.returncode, 0, done.stderr)
                            self.assertEqual([float(row.split("\t")[1]) for row in out.read_text().splitlines()[1:]], expected,
                                             str(source))
            finally:
                query.close_all()

    def test_contact_type_filters_and_region_budgets(self):
        sys.path.insert(0, str(ROOT / "pipeline"))
        from hyb2analysis import index, query

        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            project = base / "p.hyb2proj"
            new_project(project, "Contact query parity")
            for case in ("types", "region"):
                # Canonical rows carry explicit types (support = 1); legacy
                # clustered rows carry unequal support. The reverse inter-RNA
                # row must be transposed before clipping.
                arms = (1, 6000, 1, 6000) if case == "region" else (11, 29, 31, 39)
                annotations = (["\t0\tType_1", "\t0\tType_2", "\t0\tType_3"] if case == "types" else
                               ["count_total=3", "count_total=5", "count_total=11"])
                rows = [
                    f"long_7\tACGU\t.\tA\t1\t2\t{arms[0]}\t{arms[1]}\t1\tB\t3\t4\t{arms[2]}\t{arms[3]}\t1\t{annotations[0]}\n",
                    f"reverse_2\tACGU\t.\tB\t1\t2\t31\t39\t1\tA\t3\t4\t11\t19\t1\t{annotations[1]}\n",
                    (f"excluded_13\tACGU\t.\tA\t1\t2\t101\t109\t1\tB\t3\t4\t111\t119\t1\t{annotations[2]}\n"
                     if case == "region" else
                     f"excluded_13\tACGU\t.\tA\t1\t2\t11\t19\t1\tB\t3\t4\t31\t39\t1\t{annotations[2]}\n"),
                ]
                hyb = base / f"{case}.hyb"
                hyb.write_text("".join(rows), encoding="utf-8")
                idx = project / f"{case}.sqlite"
                index.build(hyb, idx)
                manifest = json.loads((project / "project.json").read_text())
                manifest["samples"] = [{"id": "sample", "outputs": {"index": idx.name}}]
                (project / "project.json").write_text(json.dumps(manifest))
                filters = {"types": ["Type_1", "Type_2"]} if case == "types" else {"region": {"x": [15, 19], "y": [35, 39]}}
                queries = [{"rnaX": "A", "rnaY": "B", "binSize": 10, "measure": m,
                            "orientation": "normalised", "maxCells": 2 if case == "types" else 1, **filters}
                           for m in ("records", "support", "reads")]
                request = base / "request.json"
                request.write_text(json.dumps({"path": str(hyb), "contactQueries": queries,
                                               "contactBudget": {"maximumCells": 64, "maximumBinContributions": 128}}))
                web = json.loads(subprocess.check_output([shutil.which("node"),
                    str(Path(__file__).with_name("web_compare_reference.js")), str(request)], cwd=ROOT, encoding="utf-8"))
                self.assertEqual(len(web), len(queries))
                # CLI coverage has no type or region flags. Give it the known
                # selected rows for the type case; compare the requested cells
                # of its whole-map export for the region case. No invented flags.
                cli_hyb = base / "cli.hyb"
                cli_hyb.write_text("".join(rows[:2] if case == "types" else rows), encoding="utf-8")
                try:
                    weights = ((2, 1), (2, 1) if case == "types" else (8, 3), (9, 7))
                    for q, w, (total, first) in zip(queries, web, weights):
                        with self.subTest(case=case, measure=q["measure"]):
                            expected = {(10, 30): total}
                            if case == "types":
                                expected[20, 30] = first
                            native = handle({"operation": "analysis_contact_bins", "project_path": str(project),
                                "sample_ids": ["sample"], "gene": "A", "gene2": "B", "bin_size": 10,
                                "measure": q["measure"], "orientation": "both", "max_cells": q["maxCells"],
                                **filters}, repo_root=ROOT)["result"]
                            self.assertEqual(native["bin_size"], 10)
                            self.assertEqual(native["total"], total)
                            self.assertEqual(dict(zip(zip(native["x"], native["y"]), native["count"])), expected)
                            out = base / "cli.tsv"
                            done = subprocess.run([sys.executable, "-B", "-m", "hyb2analysis", "coverage",
                                "-i", str(cli_hyb), "-a", "A", "-b", "B", "--measure", q["measure"], "-o", str(out)],
                                cwd=ROOT, text=True, capture_output=True,
                                env={**os.environ, "PYTHONPATH": str(ROOT / "pipeline")})
                            self.assertEqual(done.returncode, 0, done.stderr)
                            cli_cells = {(int(x), int(y)): int(n) for x, y, n in
                                         (line.split() for line in out.read_text().splitlines() if line[:1].isdigit())
                                         if case == "types" or (int(x), int(y)) == (10, 30)}
                            self.assertEqual(cli_cells, expected)
                            self.assertTrue(w["ready"], w["reason"])
                            self.assertEqual(w["binSize"], 10)
                            self.assertEqual(w["total"], total)
                            self.assertEqual({(x, y): n for x, y, n in w["explore"]}, expected)
                finally:
                    query.close_all()


@unittest.skipUnless(shutil.which("node"), "Node is required for Web interaction parity")
class HybridParityTest(unittest.TestCase):
    def test_interaction_order_search_and_paging(self):
        sys.path.insert(0, str(ROOT / "pipeline"))
        from hyb2analysis import index, query

        def row(name, one, start, end, two, start2, end2, tail, dg=".", sequence="ACGU", evalue="1"):
            return f"{name}\t{sequence}\t{dg}\t{one}\t1\t2\t{start}\t{end}\t{evalue}\t{two}\t3\t4\t{start2}\t{end2}\t{evalue}\t{tail}\n"

        samples = {
            "one": [row("z_5", "A", 11, 19, "A", 31, 39, "count_total=2", "-4"),
                    row("a_80", "A", 11, 19, "A", 31, 39, "count_total=1"),
                    row("m_20", "B", 5, 7, "A", 61, 65, "count_total=2", "-6"),
                    row("missing", "A", 11, 19, "A", 31, 39, "count_total=3", "-4")],
            "two": [row("tie_80", "B", 11, 19, "A", 31, 39, "count_total=2"),
                    row("q_5", "A", 11, 19, "A", 31, 39, "count_total=2", "-4")],
            "patterns": [row(f"p{n}", "A", 11, 19, "A", 31, 39, f"0\tType_{n}") for n in range(1, 14)] + [
                row("inter", "A", 11, 19, "B", 31, 39, "0\tIntermolecular"),
                row("spaced", "A", 11, 19, "A", 31, 39, "0\tType 3"),
                row("lower", "A", 11, 19, "A", 31, 39, "0\ttype3"),
                row("custom", "A", 11, 19, "A", 31, 39, "0\tcustom-label")],
            "text": ["\ufeff# comment\r\n\r\n",
                row("sample_lane_7", "A", 11, 19, "A", 31, 39, "\t1e-7\tType_1"),
                row("sample_12_3", "A", 11, 19, "A", 31, 39, "\t1e-6\tType_1"),
                "invalid\tline\n",
                row("legacy_4_lane7", "A", 11, 19, "A", 31, 39, "count_total=4"),
                row(" padded_name_5 ", "A", 11, 19, "A", 31, 39, "\t1e21\tType_1", sequence=" \u00a0ACGU\ufeff ", evalue="."),
                row("", "A", 11, 19, "A", 31, 39, "\t1e20\tType_1", evalue="."),
                row("\ufeff ", "A", 11, 19, "A", 31, 39, "\t-1e-7\tType_1", evalue="."),
                row("rounded_2", "A", 11, 19, "A", 31, 39, "\t1000000000000000100\tType_1")],
        }
        # Independently specified order, including ties across two datasets,
        # missing dG/reads and RNA names that disagree with coordinate order.
        orders = [(["one", "two"], {
            "file": ["z_5", "a_80", "m_20", "missing", "tie_80", "q_5"],
            "reads": ["a_80", "tie_80", "m_20", "z_5", "q_5", "missing"],
            "support": ["missing", "z_5", "m_20", "tie_80", "q_5", "a_80"],
            "position": ["m_20", "z_5", "a_80", "missing", "tie_80", "q_5"],
            "dg": ["m_20", "z_5", "missing", "q_5", "a_80", "tie_80"],
        }), (["two", "one"], {
            "file": ["tie_80", "q_5", "z_5", "a_80", "m_20", "missing"],
            "reads": ["tie_80", "a_80", "m_20", "q_5", "z_5", "missing"],
            "support": ["missing", "tie_80", "q_5", "z_5", "m_20", "a_80"],
            "position": ["m_20", "tie_80", "q_5", "z_5", "a_80", "missing"],
            "dg": ["m_20", "q_5", "z_5", "missing", "tie_80", "a_80"],
        })]
        cases = []
        for selection, by_order in orders:
            for order, expected in by_order.items():
                for offset, limit in ((0, 0), (0, 2), (2, 2), (4, 2), (1, 4), (0, 10), (9, 2)):
                    cases.append((selection, {"order": order, "offset": offset, "limit": limit},
                                  len(expected), expected[offset:offset + limit]))
        for text, expected in [
            ("Type_1", ["z_5", "a_80", "missing"]), ("Type 1", ["z_5", "a_80", "missing"]),
            (" SePaRaTeD ", ["z_5", "a_80", "missing"]), ("Different RNAs", ["m_20"]), ("not-present", []),
        ]:
            cases.append((["one"], {"filters": {"search": text}}, len(expected), expected))
        for text, expected in [
            ("Separated", ["p1", "p2"]), ("Overlap", ["p3", "p7", "spaced", "lower"]),
            ("Overlap · 5′ arm starts first", ["p3", "spaced", "lower"]),
            ("Shared end", ["p4", "p9"]), ("Shared start", ["p6", "p10"]),
            ("arm contains", ["p5", "p11"]), ("Identical intervals", ["p8"]),
            ("Touching", ["p12", "p13"]), ("Different RNAs", ["inter"]),
            ("Type 1", ["p1", "p10", "p11", "p12", "p13"]),  # substring search, not an exact type filter
            ("TYPE 3", ["p3", "spaced", "lower"]), ("custom-label", ["custom"]),
        ]:
            cases.append((["patterns"], {"filters": {"search": text}}, len(expected), expected))
        text_names = ["sample_lane_7", "sample_12_3", "legacy_4_lane7", "padded_name_5", "line_8", "line_9", "rounded_2"]
        cases.append((["text"], {}, 7, text_names))
        for text, expected in [("line_8", ["line_8"]), ("line_9", ["line_9"]),
                               ("1e-7", ["sample_lane_7", "line_9"]), ("-1e-7", ["line_9"]), ("1e-07", []),
                               ("0.000001", ["sample_12_3"]), ("1e-06", []), ("1e+21", ["padded_name_5"]),
                               ("100000000000000000000", ["line_8"]), ("1000000000000000100", ["rounded_2"])]:
            cases.append((["text"], {"filters": {"search": text}}, len(expected), expected))
        for cap, expected in ((-1, []), (0, ["padded_name_5", "line_8", "line_9"]), (1, text_names)):
            cases.append((["text"], {"filters": {"maxEvalue": cap}}, len(expected), expected))

        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            project = base / "p.hyb2proj"
            new_project(project, "Interaction parity")
            manifest = json.loads((project / "project.json").read_text())
            manifest["samples"] = []
            sources = []
            for sample, rows in samples.items():
                hyb, idx = base / f"{sample}.hyb", project / f"{sample}.sqlite"
                hyb.write_text("".join(rows), encoding="utf-8")
                index.build(hyb, idx)
                manifest["samples"].append({"id": sample, "outputs": {"index": idx.name}})
                sources.append({"id": sample, "path": str(hyb)})
            (project / "project.json").write_text(json.dumps(manifest))
            request = base / "request.json"
            request.write_text(json.dumps({"samples": sources, "hybridQueries": [
                {"selection": selection, "query": q} for selection, q, _, _ in cases]}))
            try:
                web = json.loads(subprocess.check_output([shutil.which("node"),
                    str(Path(__file__).with_name("web_compare_reference.js")), str(request)], cwd=ROOT, encoding="utf-8"))
                self.assertEqual(len(web), len(cases))
                listed = handle({"operation": "analysis_hybrids", "project_path": str(project),
                                 "sample_ids": ["text"]}, repo_root=ROOT)["result"]["rows"]
                self.assertEqual([(r["name"], r["sequence"], r["reads"]) for r in listed],
                                 list(zip(text_names, ["ACGU"] * 7, [7, 3, 4, 5, 0, 0, 2])))
                for (selection, q, total, names), browser in zip(cases, web):
                    with self.subTest(selection=selection, query=q):
                        filters = {"max_evalue" if k == "maxEvalue" else k: v for k, v in q.get("filters", {}).items()}
                        native = handle({"operation": "analysis_hybrids", "project_path": str(project),
                            "sample_ids": selection, **q, "filters": filters, "with_raw": True, "with_line": True}, repo_root=ROOT)["result"]
                        self.assertEqual(native["total"], total)
                        self.assertEqual([r["name"] for r in native["rows"]], names)
                        self.assertEqual(browser["total"], total)
                        self.assertEqual([r["id"] for r in browser["rows"]], names)
                        self.assertEqual(browser["order"], native["order"])
                        for n, w in zip(native["rows"], browser["rows"]):
                            self.assertEqual(n["sequence"], w["sequence"])
                            self.assertEqual(n["reads"], w["rawReadCount"] or 0)
                            self.assertEqual(n["line"], w["lineNumber"])
                            self.assertEqual(n["raw"], w["raw"])
                # CLI has no interaction search; its read-weighted coverage
                # must still count these same source identifiers (21 reads).
                hyb, idx = base / "text.hyb", project / "text.sqlite"
                packed = base / "text.hyb.gz"
                packed.write_bytes(gzip.compress(hyb.read_bytes()))
                for source in (hyb, packed, idx):
                    out = base / "reads.tsv"
                    done = subprocess.run([sys.executable, "-B", "-m", "hyb2analysis", "coverage",
                        "-i", str(source), "-a", "A", "--measure", "reads", "-o", str(out)],
                        cwd=ROOT, text=True, capture_output=True, env={**os.environ, "PYTHONPATH": str(ROOT / "pipeline")})
                    self.assertEqual(done.returncode, 0, done.stderr)
                    self.assertEqual([line for line in out.read_text().splitlines() if line[:1].isdigit()], ["10\t30\t21"])
            finally:
                query.close_all()


if __name__ == "__main__":
    unittest.main()
