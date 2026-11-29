package views

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/egoist/mygo/ui"

	"hyb2desktop/model"
)

// Finishing a background fold must update the visible report and its
// exports without another Show or a manual Refresh after completion.
func TestReportTaskCompletionRefreshesVisibleResults(t *testing.T) {
	for _, tc := range []struct {
		name     string
		inFlight bool
	}{{"loaded", false}, {"read in flight", true}} {
		t.Run(tc.name, func(t *testing.T) {
			a, f := openReport(t)
			initial := fixture(t, "structure_list.json")
			second := fixture(t, "structure_list.json")["structures"].([]any)[0].(map[string]any)
			second["id"], second["task_id"] = "structure-before-task", "structure-before-task"
			initial["structures"] = append(initial["structures"].([]any), second)
			f.ops["list_structures"] = initial
			tt := ui.NewTester(a.View, 1100, 6000)
			a.Navigate("report", nil)
			csSettle(a, tt)
			p := a.PageFor("report").(*reportPage)
			if p.data == nil || len(p.data.Structures) != 2 || p.loading {
				t.Fatal("the report did not load the two existing structures")
			}
			p.choice.purpose = "Check the background fold"
			*p.choice.keepBox("differential_test") = false
			*p.choice.includeBox("ai", "tables/samples.tsv") = false
			csSettle(a, tt)

			const id = "structure-background-task"
			const created = "2026-10-16T15:07:24Z"
			a.storeTask(model.Task{TaskID: id, Kind: "structure", Status: "running"})
			if tc.inFlight {
				if err := tt.Click("Refresh"); err != nil {
					t.Fatal(err)
				}
				// The old read has finished, but its reply is still queued.
				// Completion must request another read, not lose the change.
				waitPosted(t, a, 1)
			}
			updated := fixture(t, "structure_list.json")
			added := updated["structures"].([]any)[0].(map[string]any)
			added["id"], added["task_id"], added["created_at"] = id, id, created
			updated["structures"] = append(initial["structures"].([]any), added)
			f.ops["list_structures"] = updated
			a.storeTask(model.Task{TaskID: id, Kind: "structure", Status: "succeeded"})
			tt.Frame()

			// Export before applying any refresh reply: both the idle and
			// in-flight cases must export the newly registered result.
			asked := pickSaveInto(t, t.TempDir())
			before := lastToast(a)
			if err := tt.Click("Export report…"); err != nil {
				t.Fatal(err)
			}
			waitToast(a, before)
			html := readExport(t, asked)
			for _, want := range []string{"<dt>Structures</dt><dd>3</dd>", id,
				"Purpose:</strong> Check the background fold", "Selected results report: S08"} {
				if !strings.Contains(html, want) {
					t.Errorf("HTML after task completion lacks %q", want)
				}
			}
			tt.Frame()
			before = lastToast(a)
			if err := tt.Click("For AI (ZIP)…"); err != nil {
				t.Fatal(err)
			}
			waitToast(a, before)
			readExport(t, asked)
			if len(*asked) != 2 || !strings.HasSuffix((*asked)[1], ".zip") {
				t.Fatalf("AI export did not save a ZIP: %q", *asked)
			}
			files := unzipExport(t, (*asked)[len(*asked)-1])
			if table := files["tables/structures.tsv"]; !strings.Contains(table, id) ||
				len(strings.Split(strings.TrimSpace(table), "\n")) != 4 {
				t.Errorf("AI package did not include all three structures: %s", table)
			}
			if !strings.Contains(files["summary.json"], id) || !strings.Contains(files["report.md"], "Check the background fold") {
				t.Error("AI summary lost the new result or the researcher's purpose")
			}
			for _, omitted := range []string{"tables/samples.tsv", "tables/differential_tests.tsv"} {
				if _, ok := files[omitted]; ok {
					t.Errorf("task completion reset the choice to omit %s", omitted)
				}
			}
			csSettle(a, tt)
			if a.Page != "report" || tt.HasText("Loading") {
				t.Fatalf("report did not settle after completion: page %q", a.Page)
			}
			for _, want := range []string{FormatTime(created), "Purpose: Check the background fold", "Selected results report: S08 left out."} {
				if !tt.HasText(want) {
					t.Errorf("visible report after task completion lacks %q", want)
				}
			}
		})
	}
}

func TestReportSampleCompletionRefreshesVisibleResults(t *testing.T) {
	for _, tc := range []struct {
		name     string
		inFlight bool
	}{{"loaded", false}, {"read in flight", true}} {
		t.Run(tc.name, func(t *testing.T) {
			a, f := openReport(t)
			initial := fixture(t, "list_samples.json")
			pending := initial["samples"].([]any)[5].(map[string]any)
			pending["ready"], pending["stage_summary"] = false, "index: running"
			pending["outputs"].(map[string]any)["index"] = ""
			pending["stages"].(map[string]any)["index"].(map[string]any)["status"] = "running"
			f.ops["list_samples"] = initial
			applySamples(a.Project, initial)
			tt := ui.NewTester(a.View, 1100, 3000)
			a.Navigate("report", nil)
			csSettle(a, tt)
			if !tt.HasText("6 (5 analysed)") {
				t.Fatal("the initial report must leave out the sample being indexed")
			}

			const id = "sample-pipeline-background-task"
			a.storeTask(model.Task{TaskID: id, Kind: "sample_pipeline", Status: "running"})
			if tc.inFlight {
				if err := tt.Click("Refresh"); err != nil {
					t.Fatal(err)
				}
				waitPosted(t, a, 1)
			}
			f.ops["list_samples"] = fixture(t, "list_samples.json")
			a.storeTask(model.Task{TaskID: id, Kind: "sample_pipeline", Status: "succeeded"})
			tt.Frame()

			// The first export runs before applying the project-refresh reply;
			// the second uses the settled report without a manual Refresh.
			for _, when := range []string{"during refresh", "after refresh"} {
				if when == "after refresh" {
					csSettle(a, tt)
					if tt.HasText("Loading") || !tt.HasText("6 (6 analysed)") {
						t.Error("visible report did not include the completed sample")
					}
				}
				asked := pickSaveInto(t, t.TempDir())
				before := lastToast(a)
				if err := tt.Click("Export report…"); err != nil {
					t.Fatal(err)
				}
				waitToast(a, before)
				html := readExport(t, asked)
				if !strings.Contains(html, "<dt>Samples</dt><dd>6 (6 analysed)</dd>") {
					t.Errorf("HTML %s did not include the completed sample", when)
				}
				for _, stale := range []string{"index: running", "Only one analysed replicate in BRA"} {
					if strings.Contains(html, stale) {
						t.Errorf("HTML %s retained stale sample data: %q", when, stale)
					}
				}
			}
		})
	}
}

func TestReportExportsDuringRefresh(t *testing.T) {
	for _, tc := range []struct{ name, button, want string }{
		{"HTML", "Export report…", "<dt>Structures</dt><dd>2</dd>"},
		{"PDF", "Save PDF…", "<dt>Structures</dt><dd>2</dd>"},
		{"AI ZIP", "For AI (ZIP)…", "structure-after-refresh"},
		{"Analysis ZIP", "For analysis (ZIP)…", "structure-after-refresh"},
		{"AI summary", "Copy AI summary (report.md)", "structure-after-refresh"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			a, f := openReport(t)
			tt := ui.NewTester(a.View, 1100, 6000)
			a.Navigate("report", nil)
			csSettle(a, tt)
			asked := pickSaveInto(t, t.TempDir())
			var printed string
			previous := reportPDF
			reportPDF = func(html []byte) ([]byte, error) { printed = string(html); return []byte("%PDF-1.7 test"), nil }
			t.Cleanup(func() { reportPDF = previous })

			// A new result was saved after the displayed report loaded.
			updated := fixture(t, "structure_list.json")
			added := fixture(t, "structure_list.json")["structures"].([]any)[0].(map[string]any)
			added["id"], added["task_id"] = "structure-after-refresh", "structure-after-refresh"
			added["created_at"] = "2026-10-15T15:07:24Z"
			updated["structures"] = append(updated["structures"].([]any), added)
			f.ops["list_structures"] = updated
			if err := tt.Click("Refresh"); err != nil {
				t.Fatal(err)
			}
			// Hold the refresh reply until after the export click, so it
			// cannot silently turn this into a completed-refresh test.
			waitPosted(t, a, 1)
			if !tt.HasText("Loading") {
				t.Fatal("report is not refreshing")
			}
			before := lastToast(a)
			if err := tt.Click(tc.button); err != nil {
				t.Fatal(err)
			}
			// An empty callback queue does not mean the export has finished.
			waitToast(a, before)
			tt.Frame()

			var text string
			switch tc.name {
			case "AI summary":
				text = tt.Clipboard()
			case "AI ZIP", "Analysis ZIP":
				readExport(t, asked)
				text = unzipExport(t, (*asked)[0])["tables/structures.tsv"]
			case "PDF":
				if got := readExport(t, asked); got != "%PDF-1.7 test" {
					t.Fatalf("PDF was not saved: %q", got)
				}
				text = printed
			default:
				text = readExport(t, asked)
			}
			if !strings.Contains(text, tc.want) {
				t.Fatalf("export during refresh lacks the saved result %q", tc.want)
			}
		})
	}
}

// openChosenReport opens the report with a purpose, S12 left out and
// tables/samples.tsv left out of the AI package.
func openChosenReport(t *testing.T) (*App, *reportPage, *ui.Tester) {
	t.Helper()
	a, f := openReport(t)
	f.queries["analysis_overview"] = fixture(t, "qc_analysis_overview.json")["result"]
	tt := ui.NewTester(a.View, 1100, 6000) // tall enough for the package list
	a.Navigate("report", nil)
	csSettle(a, tt)
	p := a.PageFor("report").(*reportPage)
	if len(p.steps) != 13 {
		t.Fatalf("%d steps", len(p.steps))
	}
	for _, text := range []string{"Steps, scope and purpose", "S12 RNA structure prediction", "Result packages", "Save PDF…", "Copy AI summary (report.md)"} {
		if !tt.HasText(text) {
			t.Fatalf("report lacks %q: %q", text, tt.Texts())
		}
	}
	p.choice.purpose = "  Which ZIKV contacts differ between lineages?  "
	*p.choice.keepBox("structure") = false
	*p.choice.includeBox("ai", "tables/samples.tsv") = false
	csSettle(a, tt)
	for _, text := range []string{"Selected results report: S12 left out.", "Include every step", "left out", reportLeftNote,
		"Purpose: Which ZIKV contacts differ between lineages?", "tables/samples.tsv"} {
		if !tt.HasText(text) {
			t.Fatalf("chosen report lacks %q: %q", text, tt.Texts())
		}
	}
	snapshot(t, tt, "report-choices")
	return a, p, tt
}

func TestReportSelectedResultsPackage(t *testing.T) {
	a, _, tt := openChosenReport(t)
	asked := pickSaveInto(t, t.TempDir())
	before := lastToast(a)
	if err := tt.Click("For AI (ZIP)…"); err != nil {
		t.Fatal(err)
	}
	waitToast(a, before)
	files := unzipExport(t, (*asked)[0])
	var summary struct {
		Scope struct {
			Kind, Label   string
			OmittedSteps  []string `json:"omittedSteps"`
			SelectedSteps []string `json:"selectedSteps"`
			Purpose       struct{ Text, Source string }
		} `json:"scope"`
		Steps   []struct{ ID string }   `json:"steps"`
		Results []struct{ Step string } `json:"results"`
	}
	if err := json.Unmarshal([]byte(files["summary.json"]), &summary); err != nil {
		t.Fatal(err)
	}
	sc := summary.Scope
	if sc.Kind != "selected_results" || sc.Label != "Selected results report" || strings.Join(sc.OmittedSteps, ",") != "S12" ||
		len(sc.SelectedSteps) != 12 || sc.Purpose.Text != "Which ZIKV contacts differ between lineages?" || sc.Purpose.Source != "researcher" {
		t.Fatalf("scope %+v", sc)
	}
	if len(summary.Steps) != 12 {
		t.Fatalf("%d steps", len(summary.Steps))
	}
	for _, r := range summary.Results {
		if r.Step == "S12" {
			t.Fatal("a result of the left-out step")
		}
	}
	for _, path := range []string{"results/structure_prediction.dbn", "results/structure_prediction.json", "tables/structures.tsv", "tables/samples.tsv"} {
		if _, ok := files[path]; ok {
			t.Fatalf("package has %s", path)
		}
	}
	if !strings.Contains(files["report.md"], "- Purpose: Which ZIKV contacts differ between lineages? (written by the researcher)") {
		t.Fatalf("report.md %.600s", files["report.md"])
	}
	readme := files["README.md"]
	if !strings.Contains(readme, "**This is a selected-results package, not the whole project.**") ||
		!strings.Contains(readme, "## Left out by the researcher\n\n- `tables/samples.tsv`") {
		t.Fatalf("README %s", readme)
	}
	if strings.Contains(files["data_dictionary.json"], "tables/samples.tsv") {
		t.Fatal("the dictionary describes a left-out table")
	}
	var manifest struct {
		Left  []string                `json:"leftOutByResearcher"`
		Files []struct{ Path string } `json:"files"`
	}
	if err := json.Unmarshal([]byte(files["manifest.json"]), &manifest); err != nil {
		t.Fatal(err)
	}
	if strings.Join(manifest.Left, ",") != "tables/samples.tsv" || len(manifest.Files) != len(files)-1 {
		t.Fatalf("manifest left %v, %d of %d files", manifest.Left, len(manifest.Files), len(files)-1)
	}
	// the analysis package keeps its own (here untouched) file list
	before = lastToast(a)
	if err := tt.Click("For analysis (ZIP)…"); err != nil {
		t.Fatal(err)
	}
	waitToast(a, before)
	analysis := unzipExport(t, (*asked)[1])
	if _, ok := analysis["tables/samples.tsv"]; !ok {
		t.Fatal("the analysis package lost tables/samples.tsv")
	}

	// Copy AI summary: report.md with the same choices
	before = lastToast(a)
	if err := tt.Click("Copy AI summary (report.md)"); err != nil {
		t.Fatal(err)
	}
	// the record (which reads significant.tsv) is built off the UI thread
	if clip := tt.Clipboard(); clip != "" {
		t.Fatalf("copied on the UI thread: %.80s", clip)
	}
	waitToast(a, before)
	tt.Frame()
	if clip := tt.Clipboard(); !strings.HasPrefix(clip, "# HYB2 analysis report") || !strings.Contains(clip, "Selected results report") ||
		strings.Contains(clip, "| S12 |") {
		t.Fatalf("clipboard %.400s", clip)
	}

	// Include every step: back to the whole project
	if err := tt.Click("Include every step"); err != nil {
		t.Fatal(err)
	}
	tt.Frame()
	if tt.HasText("Selected results report: S12 left out.") || tt.HasText(reportLeftNote) {
		t.Fatalf("still selected: %q", tt.Texts())
	}
}

func TestReportHTMLAndPDFWithChoices(t *testing.T) {
	a, _, tt := openChosenReport(t)
	asked := pickSaveInto(t, t.TempDir())
	before := lastToast(a)
	if err := tt.Click("Export report…"); err != nil {
		t.Fatal(err)
	}
	waitToast(a, before)
	html := readExport(t, asked)
	for _, want := range []string{`<p class="purpose"><strong>Purpose:</strong> Which ZIKV contacts differ between lineages?`,
		"Selected results report: S12 RNA structure prediction left out.", reportLeftNote, "AFR (2 merged) vs BRA (2 merged)"} {
		if !strings.Contains(html, want) {
			t.Fatalf("HTML lacks %q", want)
		}
	}
	if strings.Contains(html, "Arc diagram of 1,055 base pairs") {
		t.Fatal("the left-out structure is in the HTML")
	}

	// Save PDF prints that HTML
	var printed string
	previous := reportPDF
	reportPDF = func(html []byte) ([]byte, error) { printed = string(html); return []byte("%PDF-1.7 test"), nil }
	t.Cleanup(func() { reportPDF = previous })
	before = lastToast(a)
	if err := tt.Click("Save PDF…"); err != nil {
		t.Fatal(err)
	}
	waitToast(a, before)
	if got := readExport(t, asked); got != "%PDF-1.7 test" || !strings.HasSuffix((*asked)[1], "-report.pdf") {
		t.Fatalf("saved %q as %q", got, *asked)
	}
	if !strings.Contains(printed, "@media print") || !strings.Contains(printed, reportLeftNote) {
		t.Fatal("the PDF was not printed from the chosen HTML report")
	}
}
