package views

import (
	"archive/zip"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/egoist/mygo/ui"

	"hyb2desktop/core"
	"hyb2desktop/model"
)

// reportFake answers read_comparison by comparison_id from
// testdata/report_read_comparison_*.json (captured from the ZIKV GUI
// project with limit 400 and the 30 strongest interactions).
type reportFake struct {
	*fakeBackend
	comparisons map[string]core.Obj
}

func (f *reportFake) ProjectOp(path, operation string, payload core.Obj) (core.Obj, error) {
	if operation == "read_comparison" {
		f.record("op:" + operation)
		if r, ok := f.comparisons[fmt.Sprint(payload["comparison_id"])]; ok {
			if payload["limit"] != reportMaxCells {
				return nil, fmt.Errorf("limit %v", payload["limit"])
			}
			return r, nil
		}
		return nil, fmt.Errorf("comparison does not exist")
	}
	return f.fakeBackend.ProjectOp(path, operation, payload)
}

func openReport(t *testing.T) (*App, *reportFake) {
	t.Helper()
	base := newFake(t)
	base.queries["analysis_summary"] = fixture(t, "qc_analysis_summary.json")["result"]
	base.ops["list_comparisons"] = fixture(t, "compare_list.json")
	base.ops["list_structures"] = fixture(t, "structure_list.json")
	base.ops["read_structure"] = fixture(t, "structure_read.json")
	f := &reportFake{fakeBackend: base, comparisons: map[string]core.Obj{
		"compare-1791998444625": fixture(t, "report_read_comparison_afr_bra.json"),
		"compare-1791998358218": fixture(t, "report_read_comparison_sub_afr.json"),
	}}
	previous := reportAppVersion
	reportAppVersion = func() string { return "0.1.0-test" }
	t.Cleanup(func() { reportAppVersion = previous })
	a := New(f, nil, "")
	a.SetRuntimeStatus("Runtime: darwin arm64 · Python 3.12.4", "")
	a.Open("/projects/zikv.hyb2proj")
	waitFlush(a)
	if a.Project == nil {
		t.Fatalf("project did not open: %q", a.start.status)
	}
	return a, f
}

func TestReportSourceReads(t *testing.T) {
	d := &reportData{Ready: []string{"missing", "partial", "zero"}, Samples: []reportSample{
		{ID: "missing", Counts: &qcStats{Records: 3}},
		{ID: "partial", Counts: &qcStats{Records: 4, Reads: 1234, ReadRecords: 2}},
		{ID: "zero", Counts: &qcStats{Records: 1, ReadRecords: 1}},
	}}
	rows := d.sampleTable().Rows
	for i, want := range []string{"—", "1,234\n2 known", "0"} {
		if rows[i][3] != want {
			t.Errorf("source reads: %q, want %q", rows[i][3], want)
		}
	}
	r := buildResultRecord(d, time.Time{})
	table := r.Tables[0]
	if table.File != "tables/samples.tsv" || table.Header[9] != "records_with_reads" {
		t.Fatal(table.File, table.Header)
	}
	for i, want := range []string{"NA/0", "1234/2", "0/1"} {
		if got := table.Rows[i][5] + "/" + table.Rows[i][9]; got != want {
			t.Errorf("reads/known: %s, want %s", got, want)
		}
	}
}

func TestReportSummaryFailureIsNotZero(t *testing.T) {
	a, f := openReport(t)
	delete(f.queries, "analysis_summary")
	d := gatherReport(f, reportInput{project: *a.Project})
	if !strings.Contains(strings.Join(d.Notes, "\n"), "Could not read the samples' counts") || d.conditionTable().Rows[0][3] != "—" {
		t.Fatal(d.Notes, d.Conditions)
	}
	r := buildResultRecord(d, time.Time{})
	if got := r.Results[0]; got.Key != "valid_records" || got.Status != "failed" || got.Value != nil {
		t.Fatal(got)
	}
	for _, table := range r.Tables {
		if table.File == "tables/samples.tsv" {
			t.Fatal("unexpected samples table after summary failure")
		}
	}
	d = &reportData{Ready: []string{"empty"}, Samples: []reportSample{{ID: "empty", Counts: &qcStats{}}}}
	if got := buildResultRecord(d, time.Time{}).Results[0]; got.Status != "no_result" || got.Value != int64(0) {
		t.Fatal(got)
	}
}

func TestReportSelectionAndIndependentInputs(t *testing.T) {
	a, _ := openReport(t)
	ref := a.Project.Reference(a.Project.Sample("AFR_REP1").ReferenceID)
	ref.Sequences = []model.Sequence{{Name: "alpha", Length: 80}, {Name: "beta", Length: 70}}
	a.Selected = Selection{Key: "c:AFR", Gene: "beta", ReferenceID: ref.ID}
	e := a.PageFor("explore").(*explorePage)
	e.track()
	e.cm.gene2, e.cm.dataset = "alpha", "AFR_REP2"
	tt := ui.NewTester(a.View, 1100, 900)
	a.Navigate("report", nil)
	csSettle(a, tt)
	p := a.PageFor("report").(*reportPage)
	read := p.exportReader()
	a.Selected.Key = "c:BRA"
	data := read()
	if len(data.Ready) != 6 || data.scope.samples != "AFR_REP1 (AFR), AFR_REP2 (AFR)" || strings.Contains(p.scope().samples, "AFR") {
		t.Fatalf("scope %+v, ready %v", data.scope, data.Ready)
	}
	html, err := renderReportHTML(data)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"All analysed project samples across all RNAs", "AFR_REP1 (AFR) — ZAFR (ZAFR.fasta)", "X “beta” · Y “alpha” · AFR_REP2 (AFR)", "Compare axes", "BRA_REP1 (BRA (2 merged))", "AFR_REP1 + AFR_REP2"} {
		if !tt.HasText(want) || !strings.Contains(string(html), strings.ReplaceAll(want, "+", "&#43;")) {
			t.Errorf("display or export lacks %q", want)
		}
	}
}

func TestReportSequenceOnlyFold(t *testing.T) {
	a, f := openReport(t)
	f.ops["read_structure"] = core.Obj{"meta": core.Obj{
		"engine": "CPLcofold", "parameters": core.Obj{"evidence": "none"},
		"reference": core.Obj{"path": "/private/fold.fa"},
	}}
	entry := reportStructureEntry{structureEntry: structureEntry{Mode: "cofold", SampleIDs: []string{"AFR_REP1"},
		Regions: []core.Region{{GeneID: "X", Start: 3, End: 10}, {GeneID: "Y", Start: 8, End: 20}}}}
	s := reportReadStructure(f, a.Project, entry, func(id string) string { return id })
	d := reportData{Structures: []reportStructure{s}}
	row := strings.Join(d.structureTable().Rows[0], " ")
	if s.Evidence != "" || !strings.Contains(row, "Sequence only") || !strings.Contains(row, "X:3-10 + Y:8-20") || !strings.Contains(row, "Fold reference · fold.fa") || strings.Contains(row, "private") {
		t.Fatal(row)
	}
}

func TestReportPageSections(t *testing.T) {
	a, _ := openReport(t)
	tt := ui.NewTester(a.View, 1100, 2600)
	a.Navigate("report", nil)
	csSettle(a, tt)
	p := a.PageFor("report").(*reportPage)
	if p.data == nil || p.loading {
		t.Fatalf("report not loaded (loading %v)", p.loading)
	}
	for _, text := range []string{
		"Report", "Project", "ZIKV GUI check", "/projects/zikv.hyb2proj", FormatTime("2026-10-14T15:03:55Z"), "HYB2 Desktop 0.1.0",
		"6 (6 analysed)",
		// References and samples (counts from the indexes).
		"References", "ZAFR", "ZIKV_African_KX377335-1_virusRNA", "10,807",
		"Samples", "SUB_REP1", "ZAFR_REP1_sub.fastq", "done", "224,154", "239,156", "100.0%", "Type 2 55.5%",
		// Conditions merged: AFR = 224,154 + 349,387.
		"Conditions", "AFR_REP1, AFR_REP2", "2 of 2", "573,541",
		// Differential tests with their strongest interactions.
		"Differential tests", "AFR (2 merged) vs BRA (2 merged)", "SUB (2 merged) vs AFR (2 merged)", "1,023,236", "82,132",
		"25,276 / 56,856", "742 / 1,547", "Interactions A / B", "Strongest merged interactions", "5,720", "3,890", "No significant interaction.",
		// The web report's facts of each test, and its method note.
		"Differential test (DESeq2 Wald test)", "Datasets", "Min count · merge range · padj", "2 · 100 nt · 0.05", "1,023,236 of 1,121,855",
		"82,132 (25,276 higher in AFR (2 merged), 56,856 higher in BRA (2 merged))", "742 higher in AFR (2 merged), 1,547 higher in BRA (2 merged)",
		"Current inputs", reportMethodNote,
		"DESeq2 · min count 2 · merge range 100 nt · padj < 0.05",
		// Structures and runtime.
		"Structures", "1 window · 3,170–6,229", "AFR_REP1 + AFR_REP2", "1,055", "-452.0 kcal/mol",
		"Runtime", "0.1.0-test", "darwin arm64 · Python 3.12.4",
		// Inputs with fingerprints, and how each sample was run (the
		// fixture project has no checkpoint files on disk).
		"Pipeline settings and input files", "ZAFR.fasta", "reference ZAFR", "sample SUB_REP1", "quick fingerprint",
		"0d9849d59772d0d7bf4ba7aa93ca1ea2733a121a18bff4ea9df85a4dfd1fbc11", "not recorded (no run checkpoint was found)",
		"imported .hyb file: hybrids were called outside HYB2 Desktop",
	} {
		if !tt.HasText(text) {
			t.Fatalf("report lacks %q: %q", text, tt.Texts())
		}
	}
	afr := p.data.Tests[0]
	if len(afr.Top) != reportTopInteractions || len(afr.Cells) != 400 || afr.CellsTotal != 82132 || afr.Length != 10810 {
		t.Fatalf("test: %d top, %d cells of %d, length %d", len(afr.Top), len(afr.Cells), afr.CellsTotal, afr.Length)
	}
	for i := 1; i < len(afr.Top); i++ {
		if cmpPadj(afr.Top[i].Padj) < cmpPadj(afr.Top[i-1].Padj) {
			t.Fatalf("top not sorted by padj at %d", i)
		}
	}
	if !strings.HasPrefix(afr.Datasets, "AFR_REP1 (AFR (2 merged)), AFR_REP2 (AFR (2 merged)), ") || afr.RNAX == "" {
		t.Fatalf("datasets %q, rna %q", afr.Datasets, afr.RNAX)
	}
	if got := afr.topTable().Rows[0]; len(got) != 5 || got[0] != "AFR (2 merged)" && got[0] != "BRA (2 merged)" {
		t.Fatalf("top row %q", got)
	}
	st := p.data.Structures[0]
	if len(st.Arcs) != 1055 || st.Start != 3170 || st.End != 6229 {
		t.Fatalf("structure arcs %d %d-%d", len(st.Arcs), st.Start, st.End)
	}
	snapshotThemes(t, a, tt, "report")

	// A narrower window: the wide tables scroll sideways, and come back
	// when the window grows again, to the default width.
	tt.SetSize(900, 2600)
	tt.Frame()
	tt.Frame()
	snapshot(t, tt, "report-narrow")
	if !tt.HasText(reportScrollHint) {
		t.Fatalf("narrow report has no scroll hint: %q", tt.Texts())
	}
	tt.SetSize(1280, 2600)
	tt.Frame()
	tt.Frame()
	if tt.HasText(reportScrollHint) {
		t.Fatalf("wide report still shows the scroll hint")
	}
	if !tt.HasText("Type 2 55.0%, Type 1 43.2%, Type 7 1.3%") {
		t.Fatalf("types: %q", tt.Texts())
	}
}

// The Samples and Conditions tables give chimeric reads out of the mapped
// ones (single + chimeric), samples[].read_counts: a condition adds up its
// analysed replicates' reads, not their shares, and shows "—" unless each
// has them; counts entered for an imported .hyb are marked.
func TestReportChimericMapped(t *testing.T) {
	a, f := openReport(t)
	listed := fixture(t, "list_samples.json")
	for _, s := range listed["samples"].([]any) {
		m := s.(map[string]any)
		counts := map[string][]int{"SUB_REP1": {875, 125}, "SUB_REP2": {2370, 630}, "AFR_REP1": {260, 140}}[m["name"].(string)]
		if counts != nil {
			m["read_counts"] = map[string]any{"mapped_reads": counts[0] + counts[1], "single_reads": counts[0], "chimeric_reads": counts[1]}
		}
		if m["name"] == "AFR_REP1" { // an imported .hyb; AFR_REP2 has none
			m["read_counts"].(map[string]any)["source"] = "entered"
		}
	}
	f.ops["list_samples"] = listed
	tt := ui.NewTester(a.View, 1280, 2600)
	a.Navigate("report", nil)
	csSettle(a, tt)
	d := a.PageFor("report").(*reportPage).data
	cell := func(table reportTableData, label string) string {
		t.Helper()
		col := slices.IndexFunc(table.Cols, func(c reportCol) bool { return c.Title == "Chimeric / mapped" })
		for _, row := range table.Rows {
			if strings.Split(row[0], "\n")[0] == label && col >= 0 {
				return row[col]
			}
		}
		t.Fatalf("no %s cell of Chimeric / mapped: %q", label, table.Rows)
		return ""
	}
	for label, want := range map[string]string{"SUB_REP1": "12.5%", "SUB_REP2": "21%", "AFR_REP1": "35%\nentered", "AFR_REP2": "—"} {
		if got := cell(d.sampleTable(), label); got != want {
			t.Errorf("%s: %q, want %q", label, got, want)
		}
	}
	// SUB: 755 of 4,000 (the shares' mean would be 16.8%)
	for name, want := range map[string]string{"SUB": "18.9%", "AFR": "—"} {
		if got := cell(d.conditionTable(), name); got != want {
			t.Errorf("%s: %q, want %q", name, got, want)
		}
	}
	snapshot(t, tt, "report-chimeric")
	html, err := renderReportHTML(d)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{`<th class="num">HYB records</th>`, `<th class="num">Source reads</th>`, `<th class="num">Chimeric / mapped</th>`, `35%<br><span class="sub">entered</span>`, "manual counts for imported HYB files"} {
		if !strings.Contains(string(html), want) {
			t.Errorf("HTML lacks %q", want)
		}
	}
}

func TestReportExportHTML(t *testing.T) {
	a, _ := openReport(t)
	a.Project.Name = `ZIKV <b>"GUI"</b> & co`
	tt := ui.NewTester(a.View, 1100, 900)
	a.Navigate("report", nil)
	csSettle(a, tt)
	asked := pickSaveInto(t, t.TempDir())
	before := lastToast(a)
	if err := tt.Click("Export report…"); err != nil {
		t.Fatal(err)
	}
	waitToast(a, before)
	if len(*asked) != 1 || !strings.HasSuffix((*asked)[0], "ZIKV__b__GUI___b____co-report.html") {
		t.Fatalf("asked %q", *asked)
	}
	text := readExport(t, asked)
	if dir := os.Getenv("HYB2_SNAPSHOT_DIR"); dir != "" {
		_ = os.WriteFile(filepath.Join(dir, "export-report.html"), []byte(text), 0o644)
	}
	if len(a.toasts) == 0 || a.toasts[len(a.toasts)-1].Text != "Saved "+(*asked)[0] {
		t.Fatalf("toasts %q", a.toasts)
	}
	if len(text) < 20_000 || len(text) > 2_000_000 {
		t.Fatalf("report size %d", len(text))
	}
	// What to check before reporting, in the export too.
	for _, want := range []string{"<h2>Before you report these results</h2>",
		"<li>Project counts cover the 6 analysed samples of this project.",
		"<li>Differential tests are DESeq2 on 10-nt contact maps;",
		"<li>Structures are computational predictions. Verify key helices independently,"} {
		if !strings.Contains(text, want) {
			t.Fatalf("export lacks %q", want)
		}
	}
	// The exported file is shared: it names the project folder, not where
	// it is on this computer (the path holds the user name).
	if strings.Contains(text, "/projects/zikv.hyb2proj") || !strings.Contains(text, "zikv.hyb2proj") {
		t.Fatal("the exported report gives the folder's absolute path")
	}
	for _, want := range []string{"<!DOCTYPE html>", `<section id="project">`, `<section id="references">`, `<section id="samples">`,
		`<section id="conditions">`, `<section id="pipeline">`, `<section id="differential-tests">`,
		"cfdf0a3a09b60d85c2900d07c983c2b2827591c7e4fc9c02e9475db6874a13d7", "Quick fingerprint: SHA-256 of the file size", `<section id="structures">`,
		"ZIKV &lt;b&gt;&#34;GUI&#34;&lt;/b&gt; &amp; co", "AFR (2 merged) vs BRA (2 merged)", "<h4>Strongest merged interactions</h4>",
		"<dt>Cells tested</dt><dd>1,023,236 of 1,121,855</dd>", "<dt>Current inputs</dt>", "<h4>Differential test (DESeq2 Wald test)</h4>",
		"A · Differential coverage map", "−log10 padj (opacity); colour: direction", "The differential test is HYB2 Desktop&#39;s numpy port",
		"5,720", "Showing the 400 most significant of 82,132 cells for printing", "Arc diagram of 1,055 base pairs, 3,170–6,229.",
		"-452.0 kcal/mol", "HYB2 Desktop: 0.1.0-test", "@media print"} {
		if !strings.Contains(text, want) {
			t.Fatalf("report lacks %q", want)
		}
	}
	if strings.Contains(text, `<b>"GUI"`) {
		t.Fatal("project name not escaped")
	}
	// Self-contained: no external resource.
	for _, bad := range []string{"<script", "<link", "src=", "http://", "https://"} {
		if strings.Contains(strings.ReplaceAll(text, `xmlns="http://www.w3.org/2000/svg"`, ""), bad) {
			t.Fatalf("report holds %q", bad)
		}
	}
	// One map (the other test has no significant cell) and one arc diagram,
	// each well-formed.
	svgs := regexp.MustCompile(`(?s)<svg .*?</svg>`).FindAllString(text, -1)
	if len(svgs) != 2 {
		t.Fatalf("%d figures", len(svgs))
	}
	for _, svg := range svgs {
		xmlWellFormed(t, svg)
	}
	if n := strings.Count(svgs[0], "<rect"); n < 400 {
		t.Fatalf("map has %d rects", n)
	}
	if !strings.Contains(svgs[1], "<path") || !strings.Contains(svgs[0], `id="hyb2-legend-test1"`) || !strings.Contains(svgs[1], `id="structure1-clip"`) {
		t.Fatal("figure ids or arcs missing")
	}
}

// The settings come from the sample's run checkpoint (the hyb2pipe
// format, as written by a real run), and a reads file that changed since
// that run is called out.
func TestReportRunSettings(t *testing.T) {
	project := t.TempDir()
	if err := os.MkdirAll(filepath.Join(project, "samples", "ok"), 0o755); err != nil {
		t.Fatal(err)
	}
	checkpoint := `{"version": 1, "input": {"path": "/data/ok_rep1.fastq", "size": 6089196, "mtime": 1792136794.1215298},
		"options": {"blast_threshold": 0.1, "max_overlap": 4, "max_hits": 10, "energy": false, "keep_sam": "none",
		"source": "fastq", "work": "/x/ok_rep1.work", "format": "2026-10-14"}, "stages": {}}`
	if err := os.WriteFile(filepath.Join(project, "samples", "ok", "ok_rep1.checkpoint.json"), []byte(checkpoint), 0o644); err != nil {
		t.Fatal(err)
	}
	s := model.Sample{Reads: model.Reads{Path: "/data/ok_rep1.fastq", Format: "fastq", SizeBytes: 6089196, Mtime: 1792136794.12153},
		Outputs: model.Outputs{Hyb: "samples/ok/ok_rep1.hyb"}}
	text, note := reportRunSettings(project, s)
	if want := "blast_threshold 0.1 · max_overlap 4 · max_hits 10 · energy off · pipeline format 2026-10-14"; text != want || note != "" {
		t.Fatalf("settings %q, note %q", text, note)
	}
	// newer runs: hyb2pipe keeps the dG setting in energy_key
	current := `{"version": 1, "input": {"path": "/data/ok_rep1.fastq", "size": 6089196, "mtime": 1792136794.1215298},
		"options": {"blast_threshold": 0.1, "max_overlap": 4, "max_hits": 10, "keep_sam": "none",
		"source": "fastq", "work": "/x/ok_rep1.work", "format": "2026-10-14"},
		"energy_key": {"energy": true, "engine": "rnaduplex"}, "stages": {}}`
	if err := os.WriteFile(filepath.Join(project, "samples", "ok", "ok_rep1.checkpoint.json"), []byte(current), 0o644); err != nil {
		t.Fatal(err)
	}
	text, _ = reportRunSettings(project, s)
	if want := "blast_threshold 0.1 · max_overlap 4 · max_hits 10 · energy on (rnaduplex) · pipeline format 2026-10-14"; text != want {
		t.Fatalf("settings with energy_key %q", text)
	}
	s.Reads.SizeBytes++
	if _, note := reportRunSettings(project, s); !strings.Contains(note, "now differs from the one this run used") {
		t.Fatalf("changed reads not noted: %q", note)
	}
	s.Outputs.Hyb = ""
	if text, _ := reportRunSettings(project, s); text != "Not run" {
		t.Fatalf("not run: %q", text)
	}
	// A failed run is not "not run".
	s.Stages = map[string]model.Stage{"map": {Status: "failed"}}
	if text, _ := reportRunSettings(project, s); text != "no hybrids: the last run failed at map" {
		t.Fatalf("failed run: %q", text)
	}
	if got := reportFingerprint("abc", "def"); got != "SHA-256\nabc" {
		t.Fatalf("fingerprint %q", got)
	}
}

func TestReportHTMLCapsAndEmpty(t *testing.T) {
	var cells []cmpCell
	for i := range 30_000 {
		cells = append(cells, cmpCell{X: i % 1000 * 10, Y: i / 1000 * 10, Up: true, Alpha: 1})
	}
	d := &reportData{Name: "Caps", Generated: "2026-10-14 12:00", Tests: []reportTest{{ID: "t", LabelA: "A<1>", LabelB: "B", Cells: cells,
		CellsTotal: 30_000, Length: 10_000, Summary: comparisonSummary{Significant: 30_000}}}}
	raw, err := renderReportHTML(d)
	if err != nil {
		t.Fatal(err)
	}
	text := string(raw)
	svgs := regexp.MustCompile(`(?s)<svg .*?</svg>`).FindAllString(text, -1)
	if len(svgs) != 1 {
		t.Fatalf("%d figures", len(svgs))
	}
	xmlWellFormed(t, svgs[0])
	if n := strings.Count(svgs[0], `fill-opacity="1.000"`); n != reportMaxCells {
		t.Fatalf("%d cells drawn", n)
	}
	for _, want := range []string{"Showing the 20,000 most significant of 30,000 cells for printing;", "A&lt;1&gt; vs B", "No significant interaction.",
		"No structure has been folded.", "No sample in this project.", "development build"} {
		if !strings.Contains(text, want) {
			t.Fatalf("lacks %q", want)
		}
	}
	empty, err := renderReportHTML(&reportData{Name: "Empty", Generated: time.Now().Format("2006-01-02")})
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(empty), "<svg") || !strings.Contains(string(empty), "No differential test has been run.") {
		t.Fatal("empty report")
	}
}

func TestReportReviewChecks(t *testing.T) {
	ready := func(label, cond string, ok bool) reportSample {
		return reportSample{Label: label, Condition: cond, Ready: ok}
	}
	d := &reportData{
		Samples:    []reportSample{ready("A1", "A", true), ready("A2", "A", true), ready("B1", "B", true), ready("B2", "B", false)},
		Conditions: []reportCondition{{Name: "A", Analysed: 2}, {Name: "B", Analysed: 1}},
		Settings:   []reportSettings{{Sample: "A1", Note: "changed"}},
	}
	got := strings.Join(d.reviewChecks(), "\n")
	for _, want := range []string{"Project counts cover the 3 analysed samples", "1 of 4 samples are not analysed",
		"Only one analysed replicate in B", "1 sample's input changed after it was analysed"} {
		if !strings.Contains(got, want) {
			t.Fatalf("checks lack %q:\n%s", want, got)
		}
	}
	for _, absent := range []string{"Differential tests", "Structures are", "External sources", "could not be read"} {
		if strings.Contains(got, absent) {
			t.Fatalf("check %q without its condition:\n%s", absent, got)
		}
	}
}

// unzipExport reads a saved ZIP into path -> text (without the folder).
func unzipExport(t *testing.T, path string) map[string]string {
	t.Helper()
	zr, err := zip.OpenReader(path)
	if err != nil {
		t.Fatal(err)
	}
	defer zr.Close()
	out := map[string]string{}
	for _, f := range zr.File {
		if !strings.HasPrefix(f.Name, "hyb2-result/") {
			t.Fatalf("file outside hyb2-result/: %s", f.Name)
		}
		r, err := f.Open()
		if err != nil {
			t.Fatal(err)
		}
		raw, _ := io.ReadAll(r)
		r.Close()
		out[strings.TrimPrefix(f.Name, "hyb2-result/")] = string(raw)
	}
	return out
}

// savePackage clicks the Result package card's Save ZIP….
func savePackage(t *testing.T, tt *ui.Tester) {
	t.Helper()
	if err := tt.Click("Save ZIP…"); err != nil {
		t.Fatal(err)
	}
}

// The web app's hyb2-result/1.0 package, built from the project.
func TestReportResultPackage(t *testing.T) {
	a, f := openReport(t)
	f.queries["analysis_overview"] = fixture(t, "qc_analysis_overview.json")["result"]
	a.Selected.Key = "c:AFR"
	a.followSelection()
	explore := a.PageFor("explore").(*explorePage)
	explore.track()
	explore.cm.dataset = "AFR_REP2"
	tt := ui.NewTester(a.View, 1100, 6000) // tall enough for the Result package card
	a.Navigate("report", nil)
	csSettle(a, tt)
	asked := pickSaveInto(t, t.TempDir())
	before := lastToast(a)
	savePackage(t, tt)
	// An empty UI queue does not mean the background ZIP writer finished.
	waitToast(a, before)
	if len(*asked) != 1 || !strings.HasSuffix((*asked)[0], "_hyb2-result.zip") {
		t.Fatalf("asked %q", *asked)
	}
	if want := "Saved " + (*asked)[0]; lastToast(a) != want {
		t.Fatalf("export completion %q, want %q", lastToast(a), want)
	}
	files := unzipExport(t, (*asked)[0])
	for _, path := range []string{"summary.json", "provenance.json", "manifest.json"} {
		var doc struct {
			Scope struct{ Selection map[string]string }
		}
		if err := json.Unmarshal([]byte(files[path]), &doc); err != nil {
			t.Fatal(err)
		}
		s := doc.Scope.Selection
		if s["samples"] != "AFR_REP1 (AFR), AFR_REP2 (AFR)" || s["contactSamples"] != "AFR_REP2 (AFR)" || s["rnaX"] != a.Selected.Gene || s["rnaY"] != a.Selected.Gene || !strings.Contains(s["reference"], "ZAFR.fasta") {
			t.Fatalf("%s selection %v", path, s)
		}
	}
	for _, text := range []string{"All RNAs in the 6 analysed samples", "Contact map setup", "AFR_REP2 (AFR)", "referenceFile = ZAFR.fasta", "samplesB = [ZBRA_REP1 ZBRA_REP2]"} {
		if !strings.Contains(files["report.md"], text) {
			t.Errorf("report.md lacks %q", text)
		}
	}
	if dir := os.Getenv("HYB2_SNAPSHOT_DIR"); dir != "" {
		raw, _ := os.ReadFile((*asked)[0])
		_ = os.WriteFile(filepath.Join(dir, "hyb2-result.zip"), raw, 0o644)
	}
	// every file is in the manifest with its digest, and the manifest lists nothing else
	var manifest struct {
		Run   map[string]string `json:"run"`
		Files []struct {
			Path   string `json:"path"`
			Bytes  int    `json:"bytes"`
			SHA256 string `json:"sha256"`
		} `json:"files"`
	}
	if err := json.Unmarshal([]byte(files["manifest.json"]), &manifest); err != nil {
		t.Fatal(err)
	}
	if len(manifest.Files) != len(files)-1 {
		t.Fatalf("manifest lists %d of %d files", len(manifest.Files), len(files)-1)
	}
	for _, entry := range manifest.Files {
		sum := sha256.Sum256([]byte(files[entry.Path]))
		if hex.EncodeToString(sum[:]) != entry.SHA256 || len(files[entry.Path]) != entry.Bytes {
			t.Fatalf("digest of %s", entry.Path)
		}
	}
	if !strings.HasPrefix(manifest.Run["id"], "run-") || len(manifest.Run["id"]) != 20 {
		t.Fatalf("run %v", manifest.Run)
	}
	// the one package has what the AI and the analysis packages had: the
	// template report and evidence, and the full tables, structures and figures
	for _, path := range []string{"README.md", "report.md", "summary.json", "data_dictionary.json", "provenance.json", "evidence.json",
		"schema/summary.schema.json", "schema/structure.schema.json", "schema/evidence.schema.json", "tables/samples.tsv", "tables/top_rnas.tsv",
		"tables/top_rna_pairs.tsv", "tables/rna_pairs.tsv", "tables/differential_tests.tsv", "tables/differential_interactions.tsv",
		"tables/differential_interactions_all_tests.tsv", "tables/structures.tsv",
		"results/structure_prediction.dbn", "results/structure_prediction.json", "figures/A_differential_map.svg"} {
		if _, ok := files[path]; !ok {
			t.Fatalf("package lacks %s: %v", path, keys(files))
		}
	}
	xmlWellFormed(t, files["figures/A_differential_map.svg"])
	if readme := files["README.md"]; !strings.Contains(readme, "Result package from ") || strings.Contains(readme, "analysis package") {
		t.Fatalf("README %.600s", readme)
	}

	var summary struct {
		Schema  string                             `json:"schema"`
		Steps   []struct{ ID, Key, Status string } `json:"steps"`
		Results []struct {
			ID, Status string
			Value      any
		} `json:"results"`
	}
	if err := json.Unmarshal([]byte(files["summary.json"]), &summary); err != nil {
		t.Fatal(err)
	}
	if summary.Schema != "hyb2-result/1.0" || len(summary.Steps) != 13 || len(summary.Results) != 41 {
		t.Fatalf("summary %s %d steps %d results", summary.Schema, len(summary.Steps), len(summary.Results))
	}
	status := map[string]string{}
	for _, s := range summary.Steps {
		status[s.ID] = s.Status
	}
	value := map[string]any{}
	for _, r := range summary.Results {
		value[r.ID] = r.Value
	}
	// counts of the fixtures: six analysed samples; the overview fixture
	if status["S01"] != "ok" || value["R01"] != float64(1724+224154+349387+266248+286509) || value["R03"] != float64(2) {
		t.Fatalf("S01 %s R01 %v R03 %v", status["S01"], value["R01"], value["R03"])
	}
	// interactive desktop views are not_run, with no values
	for _, id := range []string{"S03", "S04", "S05", "S06"} {
		if status[id] != "not_run" {
			t.Fatalf("%s %s", id, status[id])
		}
	}
	if value["R09"] != nil || value["R10"] != nil {
		t.Fatal("values for steps that did not run")
	}
	// the newest test and structure
	if status["S08"] != "ok" || value["R26"] == nil || status["S12"] != "ok" || value["R39"] != float64(1055) {
		t.Fatalf("S08 %s R26 %v S12 %s R39 %v", status["S08"], value["R26"], status["S12"], value["R39"])
	}
	if !strings.Contains(files["report.md"], "| R39 | S12 | Base pairs | 1,055 | pairs | `ok` | prediction |") {
		t.Fatalf("report.md %.2000s", files["report.md"])
	}
	// tables match their dictionary entries
	var dict struct {
		Tables []struct {
			File     string                  `json:"file"`
			RowCount int                     `json:"rowCount"`
			Columns  []struct{ Name string } `json:"columns"`
		} `json:"tables"`
	}
	if err := json.Unmarshal([]byte(files["data_dictionary.json"]), &dict); err != nil {
		t.Fatal(err)
	}
	for _, table := range dict.Tables {
		lines := strings.Split(strings.TrimSuffix(files[table.File], "\n"), "\n")
		if len(lines)-1 != table.RowCount || len(strings.Split(lines[0], "\t")) != len(table.Columns) {
			t.Fatalf("%s: %d rows vs %d, header %q", table.File, len(lines)-1, table.RowCount, lines[0])
		}
	}
	// the same project gives the same run id
	d := a.PageFor("report").(*reportPage).data
	if buildResultRecord(d, time.Now()).Run["id"] != buildResultRecord(d, time.Now().Add(time.Hour)).Run["id"] {
		t.Fatal("run id depends on the export time")
	}
}

func TestReportFoldingEnergyMatchesWeb(t *testing.T) {
	node, err := exec.LookPath("node")
	if err != nil {
		t.Skip("Node is required for the Web report exporter")
	}
	for _, length := range []int{40, 20} {
		t.Run(fmt.Sprintf("L%d", length), func(t *testing.T) {
			a, f := openReport(t)
			f.ops["read_energy"] = fixture(t, "compare_energy.json") // 1,616 real ZAFR/ZASI interactions
			// Reuse the captured values with a second length to check the export
			// follows the saved result's length, rather than the UI's default 40.
			f.ops["read_energy"]["length"] = length
			f.ops["read_energy"]["summary"].(map[string]any)["parameters"].(map[string]any)["length"] = length
			tt := ui.NewTester(a.View, 1100, 6000) // tall enough for the Result packages card
			a.Navigate("report", nil)
			csSettle(a, tt)
			selected := a.PageFor("report").(*reportPage).data.Tests[0]
			input, err := json.Marshal(core.Obj{"energy": f.ops["read_energy"], "labels": []string{selected.LabelA, selected.LabelB}})
			if err != nil {
				t.Fatal(err)
			}
			// Feed the same result through the actual Web report's table writers.
			cmd := exec.Command(node, "-e", `
const fs = require("node:fs"), path = require("node:path");
globalThis.window = globalThis;
for (const file of ["support-kernels.js", "folding-energy.js", "results.js"]) {
  require(path.resolve("../../../web", file));
}
const {energy, labels} = JSON.parse(fs.readFileSync(0, "utf8"));
const rows = energy.rows.side.map((side, i) => Object.fromEntries(
  Object.entries(energy.rows).map(([key, values]) => [key, values[i]])));
const record = Hyb2Results.build({
  arcMap: {labelOne: labels[0], labelTwo: labels[1]},
  foldingEnergy: {results: {length: energy.length, rows, cutoff: energy.summary.parameters.padj}}
});
process.stdout.write(JSON.stringify(Object.fromEntries(Hyb2Results.files(record)
  .filter(file => file.path.startsWith("tables/folding_energy") || file.path === "data_dictionary.json")
  .map(file => [file.path, file.text]))));
`)
			cmd.Stdin = strings.NewReader(string(input))
			output, err := cmd.CombinedOutput()
			if err != nil {
				t.Fatalf("Web report: %v\n%s", err, output)
			}
			var web map[string]string
			if err := json.Unmarshal(output, &web); err != nil {
				t.Fatal(err)
			}
			headers := map[string]string{
				"tables/folding_energy.tsv":       "length\tside\tx\ty\tlog2FoldChange\tpadj\tdG_one\tdG_two",
				"tables/folding_energy_tests.tsv": "comparison\tlength\tenriched_in\tn\tmean_dG_one\tmean_dG_two\tmean_diff_one_minus_two\tt\tp",
			}
			asked := pickSaveInto(t, t.TempDir())
			before := lastToast(a)
			savePackage(t, tt)
			waitToast(a, before)
			if len(*asked) != 1 || lastToast(a) != "Saved "+(*asked)[0] {
				t.Fatalf("export: %q, %q", *asked, lastToast(a))
			}
			files := unzipExport(t, (*asked)[0])
			for file, header := range headers {
				got, want := files[file], web[file]
				if !strings.HasSuffix(got, "\n") || !strings.HasSuffix(want, "\n") {
					t.Fatalf("%s: missing final newline", file)
				}
				gotLines, wantLines := strings.Split(strings.TrimSuffix(got, "\n"), "\n"), strings.Split(strings.TrimSuffix(want, "\n"), "\n")
				if gotLines[0] != header || wantLines[0] != header || len(gotLines) != len(wantLines) {
					t.Fatalf("%s: Desktop %q (%d rows), Web %q (%d rows)", file, gotLines[0], len(gotLines)-1, wantLines[0], len(wantLines)-1)
				}
				wantRows := 1616
				if file == "tables/folding_energy_tests.tsv" {
					wantRows = 2
				}
				if len(gotLines)-1 != wantRows {
					t.Fatalf("%s: %d rows, want %d", file, len(gotLines)-1, wantRows)
				}
				for i, line := range gotLines[1:] {
					gotCells, wantCells := strings.Split(line, "\t"), strings.Split(wantLines[i+1], "\t")
					if len(gotCells) != len(wantCells) {
						t.Fatalf("%s row %d: unequal column counts", file, i+1)
					}
					for j, cell := range gotCells {
						if cell == wantCells[j] {
							continue
						}
						x, errX := strconv.ParseFloat(cell, 64)
						y, errY := strconv.ParseFloat(wantCells[j], 64)
						// The captured Python summary stores six significant digits;
						// Web recomputes the statistics from the full set of rows.
						tolerance := 1e-12
						if file == "tables/folding_energy_tests.tsv" {
							tolerance = 5e-6
						}
						if errX != nil || errY != nil || !(math.Abs(x-y) <= tolerance*math.Abs(y)) {
							t.Fatalf("%s row %d column %d: Desktop %q, Web %q", file, i+1, j+1, cell, wantCells[j])
						}
					}
				}
			}
			var dictionary struct {
				Tables []struct {
					File    string
					Columns []struct{ Name string }
				}
			}
			if err := json.Unmarshal([]byte(files["data_dictionary.json"]), &dictionary); err != nil {
				t.Fatal(err)
			}
			for _, table := range dictionary.Tables {
				if header, ok := headers[table.File]; ok {
					var names []string
					for _, column := range table.Columns {
						names = append(names, column.Name)
					}
					if strings.Join(names, "\t") != header {
						t.Fatalf("%s: dictionary columns %v", table.File, names)
					}
				}
			}
		})
	}
}

func TestReportCrossingPairs(t *testing.T) {
	// Two crossing pairs, nested pairs in two bracket layers, and three
	// mutually crossing pairs. Bracket layers are not crossing-pair counts.
	dbns := []string{"(.[..).]....", "(.[..].)....", "(.[.{..).].}"}
	// Overlapping windows are independent predictions, not one pair set.
	starts := []int{101, 103, 201}
	crossings := []int{2, 0, 3}
	totals := []int{2, 2, 5}
	for n := 1; n <= len(dbns); n++ {
		t.Run(fmt.Sprintf("%d-windows", n), func(t *testing.T) {
			records := make([]structureRecord, n)
			for i := range records {
				records[i] = structureRecord{WindowStart: starts[i], WindowEnd: starts[i] + 11,
					Sequence: "GAGAGAAACACC", DBN: dbns[i],
					Candidates: []stCandidate{{Structure: dbns[i], PseudoknotPairs: i + 1}}}
			}
			encoded, err := json.Marshal(structureResult{Records: records})
			if err != nil {
				t.Fatal(err)
			}
			var raw core.Obj
			if err := json.Unmarshal(encoded, &raw); err != nil {
				t.Fatal(err)
			}
			backend := newFake(t)
			backend.ops["read_structure"] = raw
			entry := reportStructureEntry{structureEntry: structureEntry{ID: "toy", GeneID: "toy"}}
			entry.Summary.Length, entry.Summary.PseudoknotPairs = 12*n, n
			s := reportReadStructure(backend, &model.Project{}, entry, func(id string) string { return id })
			if s.Err != "" || s.Pseudoknots != totals[n-1] {
				t.Errorf("report: crossing pairs %d, error %q; want %d", s.Pseudoknots, s.Err, totals[n-1])
			}
			data := &reportData{Name: "Synthetic crossings", Structures: []reportStructure{s}}
			packed, err := buildResultRecord(data, time.Now()).zip(time.Now())
			if err != nil {
				t.Fatal(err)
			}
			path := filepath.Join(t.TempDir(), "hyb2-result.zip")
			if err := os.WriteFile(path, packed, 0o600); err != nil {
				t.Fatal(err)
			}
			files := unzipExport(t, path)
			type candidate struct {
				Crossing int `json:"crossingPairs"`
			}
			var prediction struct {
				Crossing   int                                `json:"crossingPairs"`
				Candidates []candidate                        `json:"candidates"`
				Windows    []struct{ Candidates []candidate } `json:"windows"`
			}
			if err := json.Unmarshal([]byte(files["results/structure_prediction.json"]), &prediction); err != nil {
				t.Fatal(err)
			}
			if prediction.Crossing != totals[n-1] {
				t.Errorf("prediction: %d crossing pairs, want %d", prediction.Crossing, totals[n-1])
			}
			candidates := prediction.Candidates
			for _, window := range prediction.Windows {
				candidates = append(candidates, window.Candidates...)
			}
			if len(candidates) != n {
				t.Fatalf("got %d candidates, want %d", len(candidates), n)
			}
			for i, c := range candidates {
				if c.Crossing != crossings[i] {
					t.Errorf("candidate %d: %d crossing pairs, want %d", i, c.Crossing, crossings[i])
				}
			}
			var summary struct{ Results []rpResult }
			if err := json.Unmarshal([]byte(files["summary.json"]), &summary); err != nil {
				t.Fatal(err)
			}
			var summaryCount any
			for _, result := range summary.Results {
				if result.ID == "R40" {
					summaryCount = result.Value
				}
			}
			if summaryCount != float64(totals[n-1]) {
				t.Errorf("summary R40: %v, want %d", summaryCount, totals[n-1])
			}
			row := strings.Split(strings.Split(files["tables/structures.tsv"], "\n")[1], "\t")
			if row[8] != fmt.Sprint(totals[n-1]) {
				t.Errorf("structures.tsv: %s crossing pairs, want %d", row[8], totals[n-1])
			}
		})
	}
}

func keys(m map[string]string) []string {
	var out []string
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}
