package views

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/egoist/mygo/ui"

	"hyb2desktop/core"
)

// qcFake holds analysis_summary until gate is closed (loading state).
type qcFake struct {
	*fakeBackend
	gate chan struct{}
}

func (f *qcFake) Query(path, operation string, payload core.Obj) (any, error) {
	if f.gate != nil {
		<-f.gate
	}
	return f.fakeBackend.Query(path, operation, payload)
}

// qcMatchingFixture is an analysis_reference_matching answer: of two RNA
// names, one matches a sequence of ZAFR; one FASTA record holds an N.
func qcMatchingFixture() map[string]any {
	virus := "ZIKV_African_KX377335-1_virusRNA"
	return map[string]any{
		"references": []any{map[string]any{
			"reference_id": "ZAFR", "label": "ZAFR", "sequences": 2, "sequence_names": []any{virus, "18S_ribosomal_RNA"},
			"sample_ids": []any{"SUB_REP1", "SUB_REP2"}, "matched": 1,
			"rnas": []any{
				map[string]any{"name": virus, "match": virus, "manual": false},
				map[string]any{"name": "RNA18S", "match": nil, "manual": false},
			},
			"unsupported_entries": 1, "unsupported_characters": []any{"N"},
		}},
		"rna_names": 2, "matched": 1, "sequences": 2, "unreferenced_sample_ids": []any{},
		"rna_name_list": []any{"RNA18S", virus},
	}
}

func qcOpen(t *testing.T, gate chan struct{}, withSummary bool) (*App, *qcFake) {
	t.Helper()
	f := newFake(t)
	f.queries["analysis_overview"] = fixture(t, "qc_analysis_overview.json")["result"]
	f.queries["analysis_reference_matching"] = qcMatchingFixture()
	if withSummary {
		f.queries["analysis_summary"] = fixture(t, "qc_analysis_summary.json")["result"]
	}
	qf := &qcFake{fakeBackend: f, gate: gate}
	a := New(qf, nil, "")
	a.Open("/projects/zikv.hyb2proj")
	waitFlush(a)
	if a.Project == nil {
		t.Fatalf("project did not open: %q", a.start.status)
	}
	return a, qf
}

func TestQCPageCounts(t *testing.T) {
	gate := make(chan struct{})
	a, _ := qcOpen(t, gate, true)
	a.Navigate("qc", nil)
	tt := ui.NewTester(a.View, 1100, 2000) // tall enough for the Overview and the table
	dataExpect(t, tt, "Quality control", "Loading counts…", "loading…")
	close(gate)
	waitFlush(a)
	tt.Frame()
	dataExpect(t, tt,
		// The web's per-dataset table: its columns first, then the desktop's.
		"Per-sample summary", "2 of 6 samples selected", "Sample", "Condition", "HYB records", "Source reads", "RNAs", "RNA pairs",
		"Selected", "Chimeric / mapped", "757", "224,154", "239,156", "349,387", "411,891", "Yes", "No", "rep 2",
		// Shares as the web's Intl percent: all intra-molecular, no ΔG; the four largest types as columns.
		"100%", "0%", "Type 2", "Type 1", "Type 7", "Type 13", "55.5%", "56%",
		// Conditions with more than one dataset, added up: AFR = 224,154 + 349,387; BRA = 266,248 + 286,509.
		"AFR · 2 merged", "573,541", "651,047", "552,757", "1,724")
	if tt.HasText("loading…") || tt.HasText("100.0%") || tt.HasText("Conditions (replicates merged)") {
		t.Fatalf("still loading or old labels: %q", tt.Texts())
	}
	// The web's Overview for the top bar's selection.
	dataExpect(t, tt, "Overview", "2 samples · 44,832 valid records", "of records include ΔG", "HYB records", "44,832", "One valid tab-delimited record per row", "Source reads", "46,005",
		"Recovered from 43,118 sequence IDs", "Unique RNAs", "RNA pairs", "A–B and B–A count as one pair",
		"Top interacting RNAs", "Select an RNA to view its interactions. Each record counts once per RNA.", "4,024", "Chimera patterns", "24,528 records · 54.7%",
		"Top RNA pairs", "Normalised pairs", "41,618", "Data quality", "Local validation", "2.9%", "613",
		"homodimer-proxy records (overlap ≥ 5)", "Summary JSON…", "RNA counts CSV…", "RNA pairs CSV…",
		// the reference callout (analysis_reference_matching)
		"Reference sequences loaded", "2 FASTA sequences · 1 of 2 HYB RNA names matched.", "Review mapping")
	// 40,808 same-RNA rows and 4,024 mixed rows count once each for the virus.
	if conditionTextCount(tt, "44,832") < 2 || tt.HasText("87,440") || tt.HasText("Cluster support, per arm") {
		t.Fatalf("expected distinct records in the RNA ranking: %q", tt.Texts())
	}
	if tt.HasText("Legacy column 16 detected.") {
		t.Fatal("no legacy column 16 rows in this selection")
	}
	snapshotThemes(t, a, tt, "qc")

	// The Data page shows the same counts, compactly.
	q := qcFor(a)
	if q.stats["AFR_REP2"].Records != 349387 || q.stats["SUB_REP1"].Reads != 757 {
		t.Fatalf("stats %+v", q.stats)
	}
	// A sample's name selects it and opens Explore.
	if err := tt.Click("Explore AFR_REP1"); err != nil {
		t.Fatal(err)
	}
	tt.Frame()
	if a.Page != "explore" || a.Selected.Key != "s:AFR_REP1" {
		t.Fatalf("page %q selection %q", a.Page, a.Selected.Key)
	}
}

func TestQCPageError(t *testing.T) {
	a, f := qcOpen(t, nil, false)
	a.Navigate("qc", nil)
	waitFlush(a)
	tt := ui.NewTester(a.View, 1100, 720)
	waitFlush(a)
	tt.Frame()
	dataExpect(t, tt, "Could not load the counts: no fixture for analysis_summary", "Retry")
	snapshot(t, tt, "qc-error")
	f.queries["analysis_summary"] = fixture(t, "qc_analysis_summary.json")["result"]
	if err := tt.Click("Retry"); err != nil {
		t.Fatal(err)
	}
	waitFlush(a)
	tt.Frame()
	dataExpect(t, tt, "224,154")
	if tt.HasText("Could not load") {
		t.Fatalf("error still shown: %q", tt.Texts())
	}
}

func TestQCPageEmpty(t *testing.T) {
	f := newFake(t)
	listed := fixture(t, "list_samples.json")
	for _, s := range listed["samples"].([]any) {
		sample := s.(map[string]any)
		sample["ready"] = false
		sample["outputs"].(map[string]any)["index"] = nil
	}
	f.ops["list_samples"] = listed
	a := New(f, nil, "")
	a.Open("/projects/zikv.hyb2proj")
	waitFlush(a)
	a.Navigate("qc", nil)
	tt := ui.NewTester(a.View, 1100, 720)
	dataExpect(t, tt, "No analysed samples yet.", "Go to Data")
	snapshot(t, tt, "qc-empty")
	if err := tt.Click("Go to Data"); err != nil {
		t.Fatal(err)
	}
	tt.Frame()
	if a.Page != "data" {
		t.Fatalf("page %q", a.Page)
	}
}

func TestOverviewCSV(t *testing.T) {
	rows := []ovCount{{Name: `a"b`, Records: 3, Support: 4, OverlapTotal: 2.5, OverlapRecords: 1}}
	want := `"rna","arm_occurrences","source_reads","source_read_count_arms","cluster_support","overlap_score_total","overlap_score_arms"` +
		"\n" + `"a""b","3","","0","4","2.5","1"` + "\n"
	if got := string(ovRNAsCSV(rows)); got != want {
		t.Fatalf("got\n%s\nwant\n%s", got, want)
	}
	pairs := []ovCount{{Gene1: "A", Gene2: "B", Records: 2, Support: 2, Reads: 5, ReadRecords: 2}}
	if got := string(ovPairsCSV(pairs)); !strings.HasSuffix(got, "\n"+`"A","B","2","5","2","2","","0"`+"\n") {
		t.Fatalf("pairs %q", got)
	}
	if got := string(ovRNAsCSV(nil)); !strings.HasSuffix(got, "\n") || strings.Count(got, "\n") != 1 {
		t.Fatalf("header-only CSV %q", got)
	}
	if got := quotedCSV(nil); len(got) != 0 {
		t.Fatalf("empty CSV %q", got)
	}
}

func TestQCExports(t *testing.T) {
	a, _ := qcOpen(t, nil, true)
	a.Navigate("qc", nil)
	tt := ui.NewTester(a.View, 1100, 2300)
	waitFlush(a)
	tt.Frame()
	waitFlush(a)
	tt.Frame()

	name, text := exportClick(t, a, tt, "RNA counts CSV…")
	if name != "SUB_rna_counts.csv" || !strings.HasPrefix(text, `"rna","arm_occurrences",`) ||
		!strings.Contains(text, "\n"+`"RNA18S","4024","3966","3716","4204","-8714152","3838"`) {
		t.Fatalf("%s:\n%s", name, text)
	}
	name, text = exportClick(t, a, tt, "RNA pairs CSV…")
	if name != "SUB_rna_pairs.csv" || !strings.Contains(text, `"RNA18S","ZIKV_African_KX377335-1_virusRNA","4024"`) {
		t.Fatalf("%s:\n%s", name, text)
	}
	// the web's hyb2-overview-summary.json: sourceFile and the parser's
	// camelCase summary
	name, text = exportClick(t, a, tt, "Summary JSON…")
	var summary struct {
		Analysis   string `json:"analysis"`
		SourceFile struct {
			Name     string           `json:"name"`
			Status   string           `json:"sha256Status"`
			Datasets []map[string]any `json:"datasets"`
		} `json:"sourceFile"`
		Summary map[string]any `json:"summary"`
	}
	if err := json.Unmarshal([]byte(text), &summary); err != nil {
		t.Fatal(err)
	}
	s := summary.Summary
	// rnaNames as the web parser's (from the name matching); a file not
	// fingerprinted yet is "pending"
	if names, _ := s["rnaNames"].([]any); len(names) != 2 || names[0] != "RNA18S" || summary.SourceFile.Datasets[0]["sha256Status"] != "pending" {
		t.Fatalf("rnaNames / sha256Status:\n%s", text)
	}
	if name != "SUB_hyb2-overview-summary.json" || summary.Analysis != "overview" || summary.SourceFile.Status != "per-dataset" ||
		len(summary.SourceFile.Datasets) != 2 || summary.SourceFile.Datasets[1]["validRecords"] != 24832.0 ||
		s["uniquePairs"] != 2.0 || s["validRecords"] != 44832.0 || s["rawReadCountRecords"] != 43118.0 ||
		s["skippedCommentLines"] != 1.0 || s["errorSampleTruncated"] != false || len(s["rnaCounts"].([]any)) != 2 {
		t.Fatalf("%s:\n%s", name, text)
	}
	name, text = exportClick(t, a, tt, "Export TSV…")
	rows := tsvRecords(t, text)
	if !strings.HasSuffix(name, "_qc.tsv") || len(rows) != 10 || rows[0][4] != "hybrids" || rows[0][8] != "analysed" ||
		rows[3][1] != "AFR_REP1" || rows[3][4] != "224154" || rows[3][6] != "1" || rows[3][8] != "No" || rows[1][8] != "Yes" ||
		rows[7][0] != "condition" || rows[8][4] != "573541" || rows[8][6] != "" {
		t.Fatalf("%s: %q", name, rows)
	}
}

// Chimeric / mapped is chimeric reads out of the mapped ones (single +
// chimeric) in a sample's last run, samples[].read_counts; a condition adds
// up its samples' once each has them. Without them a sample shows "—" and
// its tooltip tells why.
func TestQCChimericFraction(t *testing.T) {
	a, f := qcOpen(t, nil, true)
	listed := fixture(t, "list_samples.json")
	samples := listed["samples"].([]any)
	// counted lists the samples again, as after sample i ran.
	counted := func(i int, mapped, single, chimeric int) {
		samples[i].(map[string]any)["read_counts"] = map[string]any{"mapped_reads": mapped, "single_reads": single, "chimeric_reads": chimeric}
		f.ops["list_samples"] = listed
		a.RefreshProject()
		waitFlush(a)
	}
	// SUB_REP1 ran again; SUB_REP2 ran before reads were counted and the
	// AFR samples are imported .hyb files.
	counted(0, 1000, 875, 125)
	a.Navigate("qc", nil)
	tt := ui.NewTester(a.View, 1700, 2300) // wide enough for the whole table
	waitFlush(a)
	tt.Frame()
	cell, ok := tt.Find("12.5%")
	first, _ := tt.Find("Explore SUB_REP1")
	if !ok || !tt.HasText("Chimeric / mapped") {
		t.Fatalf("no chimeric share: %q", tt.Texts())
	}
	snapshot(t, tt, "qc-chimeric")
	// tip rests the pointer on a sample's cell of the column, as far below
	// SUB_REP1's as the sample's row, until the cell's tooltip shows (the
	// last one, above its cell, gone first).
	tip := func(sample, want string) {
		t.Helper()
		row, ok := tt.Find("Explore " + sample)
		if !ok {
			t.Fatalf("no %s row: %q", sample, tt.Texts())
		}
		tt.Move(0, 0)
		tt.Frame()
		tt.Move(cell.X+cell.W-2, cell.Y+cell.H/2+row.Y-first.Y)
		sleepMS(700) // tooltips show after 0.6 s
		tt.Frame()
		if !tt.HasText(want) {
			t.Fatalf("%s: no tooltip %q: %q", sample, want, tt.Texts())
		}
	}
	tip("SUB_REP1", "125 chimeric of 1,000 mapped reads (875 single)")
	tip("SUB_REP2", "Not counted: run this sample again to count its mapped reads")
	snapshot(t, tt, "qc-chimeric-tooltip")
	tip("AFR_REP1", "HYB files omit single reads. In Data, select the sample name and enter both read counts.")

	// Once SUB_REP2 is counted too, the SUB row adds both up: 755 of 4,000.
	counted(1, 3000, 2370, 630)
	tt.Move(0, 0)
	tt.Frame()
	for _, share := range []string{"12.5%", "21%", "18.9%"} {
		if _, ok := tt.Find(share); !ok {
			t.Fatalf("no %s: %q", share, tt.Texts())
		}
	}
	_, text := exportClick(t, a, tt, "Export TSV…")
	rows := tsvRecords(t, text)
	for i, want := range map[int]string{0: "mapped_reads,single_reads,chimeric_reads,chimeric_fraction",
		1: "1000,875,125,0.125", 2: "3000,2370,630,0.21", 3: ",,,", 7: "4000,3245,755,0.18875"} {
		if got := strings.Join(rows[i][9:13], ","); got != want || i == 7 && rows[i][2] != "SUB" {
			t.Fatalf("row %d %q: %q, want %q", i, rows[i][:3], got, want)
		}
	}

	// The counts entered for an imported .hyb are used, and its tooltip says so.
	for _, s := range samples {
		if m := s.(map[string]any); m["name"] == "AFR_REP1" {
			m["read_counts"] = map[string]any{"mapped_reads": 400, "single_reads": 260, "chimeric_reads": 140, "source": "entered"}
		}
	}
	f.ops["list_samples"] = listed
	a.RefreshProject()
	waitFlush(a)
	tt.Move(0, 0)
	tt.Frame()
	if _, ok := tt.Find("35%"); !ok {
		t.Fatalf("no share from the entered counts: %q", tt.Texts())
	}
	tip("AFR_REP1", "140 chimeric of 400 mapped reads (260 single), entered by hand")
}

// Shares are written as the web's Intl percent (at most one decimal).
func TestWebPercent(t *testing.T) {
	for fraction, want := range map[float64]string{0: "0%", 0.5: "50%", 0.547: "54.7%", 0.5474: "54.7%", 0.00049: "0%",
		0.0005: "0.1%", 1: "100%", 12.5: "1,250%", 0.9996: "100%"} {
		if got := webPercent(fraction); got != want {
			t.Errorf("%v: %q, want %q", fraction, got, want)
		}
	}
	if qcShare(1, 0) != "—" || qcShare(1, 3) != "33.3%" {
		t.Fatal(qcShare(1, 3))
	}
}

// Without a collapsed-read count in any ID, reads are "—", as the web's
// Source reads card; the TSV leaves them empty.
func TestQCReadsWithoutCounts(t *testing.T) {
	s := qcStats{Records: 10, Reads: 0}
	if qcCell(s, qcColReads, nil) != "—" {
		t.Fatalf("%q", qcCell(s, qcColReads, nil))
	}
	s.Reads, s.ReadRecords = 20, 8
	if qcCell(s, qcColReads, nil) != "20\n8 known" {
		t.Fatal(qcCell(s, qcColReads, nil))
	}
	if merged := qcMerge([]qcStats{s, {Records: 1, Reads: 99}}); merged.ReadRecords != 8 || merged.Reads != 20 || merged.UniqueRNAs != nil {
		t.Fatalf("%+v", merged)
	}
	if v, note := ovSourceReads(&ovData{Reads: 0}); v != "—" || note != "No HYB2 collapsed-read counts found in sequence IDs" {
		t.Fatal(v, note)
	}
	if qcAnalysed([]string{"a"}, []string{"a", "b"}) != "Partly" || qcAnalysed(nil, []string{"a"}) != "No" {
		t.Fatal("analysed")
	}
}

// A run that finishes while counts are loading drops that answer: the
// counts load again instead of keeping the stale ones.
func TestQCStaleLoadIsDropped(t *testing.T) {
	gate := make(chan struct{})
	a, f := qcOpen(t, gate, true)
	a.Navigate("qc", nil)
	tt := ui.NewTester(a.View, 1100, 900)
	tt.Frame()
	q := qcFor(a)
	if !q.loading {
		t.Fatal("not loading")
	}
	q.invalidate() // what a finished run does
	close(gate)
	waitFlush(a)
	if q.loadedKey != "" || len(q.stats) != 0 {
		t.Fatalf("stale answer kept: %q %d", q.loadedKey, len(q.stats))
	}
	tt.Frame()
	waitFlush(a)
	tt.Frame()
	if q.loadedKey == "" || q.stats["AFR_REP1"].Records != 224154 {
		t.Fatalf("not reloaded: %q", q.loadedKey)
	}
	f.mu.Lock()
	calls := strings.Join(f.calls, ",")
	f.mu.Unlock()
	if n := strings.Count(calls, "query:analysis_summary"); n != 2 {
		t.Fatalf("%d summary queries", n)
	}
}

// A failed overview query shows its error and a Retry, not a spinner.
func TestQCOverviewShowsLoadError(t *testing.T) {
	a, f := qcOpen(t, nil, true)
	delete(f.queries, "analysis_overview")
	a.Navigate("qc", nil)
	tt := ui.NewTester(a.View, 1100, 1500)
	for i := 0; i < 5 && !tt.HasText("Could not load the overview"); i++ {
		waitFlush(a)
		tt.Frame()
	}
	if !tt.HasText("Could not load the overview") || tt.HasText("Loading the overview…") {
		t.Fatalf("no overview error: %q", tt.Texts())
	}
	f.queries["analysis_overview"] = fixture(t, "qc_analysis_overview.json")["result"]
	if err := tt.Click("Retry"); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 5 && tt.HasText("Could not load the overview"); i++ {
		waitFlush(a)
		tt.Frame()
	}
	if tt.HasText("Could not load the overview") {
		t.Fatal("Retry did not reload the overview")
	}
}

// The Import check lists the invalid rows the indexes kept and exports
// the web's validation report.
func TestQCImportCheck(t *testing.T) {
	a, _ := qcOpen(t, nil, true)
	a.Navigate("qc", nil)
	// tall: the chimera patterns, with their diagrams, come before the check
	tt := ui.NewTester(a.View, 1100, 2800)
	waitFlush(a)
	tt.Frame()
	waitFlush(a)
	tt.Frame()
	dataExpect(t, tt, "Import check", "2 samples are ready (counts added up)", "Valid records", "Skipped comment lines", "Skipped blank lines", "Invalid records",
		"17- or 18-column records", "44,830", "Records with overlap score", "43,805", "IDs with collapsed-read count",
		"Homodimer-proxy records",
		// each file's own counts
		"File", "Valid records", "Invalid rows", "Homodimer-proxy", "20,000", "24,832", "313",
		"2 invalid rows were skipped. The files remain usable with their valid records.",
		"invalid RNA coordinates", "SUB_REP1", "AFR_REP1", "Download validation report…")
	if tt.HasText("additional invalid-row details were omitted") || tt.HasText("Skipped comment and blank lines") {
		t.Fatalf("no details were omitted: %q", tt.Texts())
	}
	snapshot(t, tt, "qc-import-check")
	name, text := exportClick(t, a, tt, "Download validation report…")
	want := `"line","error","content","sample"` + "\n" +
		`"12","expected at least 15 tab-separated columns, got 3","bad` + "\trow\there" + `","SUB_REP1"` + "\n" +
		`"40","invalid RNA coordinates","x_1` + "\tAC\t1\t2\tZIKV\t0\t0" + `","AFR_REP1"` + "\n"
	if name != "SUB_hyb2-validation-report.csv" || text != want {
		t.Fatalf("%s:\n%s", name, text)
	}

	// Details beyond the bounded sample: the web's error-sample wording.
	d := qcFor(a).ov.data
	d.OmittedErrors = 5
	// an index built before comment and blank lines were told apart; legacy
	// column-16 rows get the web's warnings
	d.SkippedComment, d.CanonicalRecords = nil, nil
	legacy := int64(3)
	d.LegacyColumn16 = &legacy
	tt.Frame()
	dataExpect(t, tt, "The download lists the first 2 invalid rows. The total includes 5 more.",
		"Download first invalid rows…", "Skipped comment and blank lines",
		"3 rows use a positive-integer legacy column 16. They are interpreted as legacy cluster counts; the input has no column 17 type for those rows.",
		"Legacy column 16 detected. 3 16-column rows contain a positive integer in column 16 without a chimera-type column. "+
			"They are treated as legacy cluster support, following the bundled HYB2 merge format. If these rows are instead truncated "+
			"standard 17-column records, add column 17 before analysis.")
	if tt.HasText("Skipped blank lines") || tt.HasText("17- or 18-column records") {
		t.Fatalf("split counts of an old index: %q", tt.Texts())
	}
	// rows of one sample: exactly the web's three columns
	if got := string(ovValidationCSV(nil, nil)); got != `"line","error","content"`+"\n" {
		t.Fatalf("empty report %q", got)
	}
	one := []ovError{{Line: 3, Error: "bad", Content: "x", SampleID: "SUB_REP1"}, {Line: 5, Error: "bad", Content: "y", SampleID: "SUB_REP1"}}
	if got := string(ovValidationCSV(one, []string{"SUB_REP1", "SUB_REP1"})); got != `"line","error","content"`+"\n"+`"3","bad","x"`+"\n"+`"5","bad","y"`+"\n" {
		t.Fatalf("one sample's report %q", got)
	}
}

// One sample selected: the web's single-file wording (its file name in
// the headings, "in this file").
func TestQCSingleFileWording(t *testing.T) {
	a, _ := qcOpen(t, nil, true)
	a.Selected.Key = "s:SUB_REP1"
	a.Navigate("qc", nil)
	tt := ui.NewTester(a.View, 1100, 2800)
	for i := 0; i < 5 && !tt.HasText("ZAFR_REP1_sub.fastq is ready"); i++ {
		waitFlush(a)
		tt.Frame()
	}
	dataExpect(t, tt, "Overview", "ZAFR_REP1_sub.fastq · 44,832 valid records", "ZAFR_REP1_sub.fastq is ready")
	qcFor(a).ov.data.WithDG = 0
	tt.Frame()
	dataExpect(t, tt, "Not provided", "ΔG values in this file")
	if got := ovHeading(a, []string{"SUB_REP1", "SUB_REP2"}, nil); got != "2 samples" {
		t.Fatal(got)
	}
	if got := ovReadyHeading(a, []string{"SUB_REP1", "SUB_REP2"}); got != "2 samples are ready (counts added up)" {
		t.Fatal(got)
	}
}

// The reference callout: samples without a reference in a project with
// references are told to set one; a failed matching shows its error and
// Retry.
func TestQCReferenceCallout(t *testing.T) {
	a, f := qcOpen(t, nil, true)
	f.queries["analysis_reference_matching"] = map[string]any{"references": []any{}, "rna_names": 2, "matched": 0, "sequences": 0,
		"unreferenced_sample_ids": []any{"SUB_REP1", "SUB_REP2"}, "rna_name_list": []any{}}
	a.Navigate("qc", nil)
	tt := ui.NewTester(a.View, 1100, 1500)
	for i := 0; i < 5 && !tt.HasText("Reference sequences are not set for these samples"); i++ {
		waitFlush(a)
		tt.Frame()
	}
	dataExpect(t, tt, "Reference sequences are not set for these samples", "Set reference on Data")
	if tt.HasText("Add reference FASTA") {
		t.Fatalf("offers a FASTA though the project has references: %q", tt.Texts())
	}

	q := qcFor(a)
	delete(f.queries, "analysis_reference_matching")
	q.match.invalidate()
	q.match.stale = nil
	for i := 0; i < 5 && !tt.HasText("Name matching unavailable: no fixture for analysis_reference_matching"); i++ {
		waitFlush(a)
		tt.Frame()
	}
	dataExpect(t, tt, "Name matching unavailable: no fixture for analysis_reference_matching", "Retry")
	f.queries["analysis_reference_matching"] = qcMatchingFixture()
	if err := tt.Click("Retry name matching"); err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 5 && !tt.HasText("Reference sequences loaded"); i++ {
		waitFlush(a)
		tt.Frame()
	}
	dataExpect(t, tt, "Reference sequences loaded")
}

// The summary table fills its scroller, whose width is only known a frame
// late and was forgotten when the rows above the card came and went: the
// columns must not sit at their minimum width for a frame, neither when
// the page is first shown nor when the counts and the Overview arrive.
func TestQCTableKeepsItsWidth(t *testing.T) {
	gate := make(chan struct{})
	a, _ := qcOpen(t, gate, true)
	a.Navigate("qc", nil)
	tt := ui.NewTester(a.View, 1900, 1500) // wider than the table's columns
	// still is where a fixed column is, the same for the frames that follow.
	still := func(what string) {
		t.Helper()
		at, ok := tt.Find("Chimeric / mapped")
		if !ok {
			t.Fatalf("%s: no table: %q", what, tt.Texts())
		}
		for i := 1; i <= 3; i++ {
			tt.Frame()
			if next, _ := tt.Find("Chimeric / mapped"); next.X != at.X {
				t.Fatalf("%s: the column moved from x=%v to x=%v in frame %d", what, at.X, next.X, i)
			}
		}
	}
	still("first shown")
	room := qcFor(a).tableRoom
	if room == 0 {
		t.Fatal("the table's room is not known after the first frames")
	}
	close(gate)
	waitFlush(a)
	tt.Frame()
	dataExpect(t, tt, "Type 2", "Top interacting RNAs") // the type columns and the Overview are in
	still("counts loaded")
	if got := qcFor(a).tableRoom; got != room {
		t.Fatalf("the table's room went from %v to %v", room, got)
	}
}
