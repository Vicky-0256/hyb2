package views

import (
	"errors"
	"fmt"
	"math"
	"strings"
	"testing"

	"github.com/egoist/mygo/ui"

	"hyb2desktop/core"
	"hyb2desktop/model"
)

// csFake gives every started task its own id and answers read_structure by
// structure_id (the plain fake answers one fixture per operation).
type csFake struct {
	*fakeBackend
	n          int
	structures map[string]core.Obj
}

func (f *csFake) StartTask(req core.TaskStartRequest) (core.Obj, error) {
	snapshot, err := f.fakeBackend.StartTask(req)
	if err != nil {
		return nil, err
	}
	f.mu.Lock()
	f.n++
	snapshot["task_id"] = fmt.Sprintf("%s-%d", req.Kind, f.n)
	snapshot["progress"] = core.Obj{"stage": "fold", "detail": "1/1 windows", "bytes_done": 0.0, "bytes_total": 1.0}
	f.mu.Unlock()
	return snapshot, nil
}

func (f *csFake) ProjectOp(path, operation string, payload core.Obj) (core.Obj, error) {
	if operation == "read_structure" {
		if r, ok := f.structures[fmt.Sprint(payload["structure_id"])]; ok {
			f.record("op:" + operation)
			return r, nil
		}
	}
	return f.fakeBackend.ProjectOp(path, operation, payload)
}

// csRecordPage stands in for a page another file builds; it keeps the
// navigate options it was shown with.
type csRecordPage struct {
	a       *App
	options map[string]any
}

func (r *csRecordPage) Show()              { r.options = r.a.NavOptions }
func (r *csRecordPage) View(c *ui.Context) { ui.Text(c, "recorded page") }

func openCS(t *testing.T) (*App, *csFake) {
	t.Helper()
	f := &csFake{fakeBackend: newFake(t), structures: map[string]core.Obj{}}
	f.ops["list_comparisons"] = fixture(t, "compare_list.json")
	f.ops["read_comparison"] = fixture(t, "compare_read.json")
	f.queries["compare_bins"] = map[string]any(fixture(t, "compare_bins.json"))
	f.ops["list_structures"] = fixture(t, "structure_list.json")
	f.ops["read_structure"] = fixture(t, "structure_read.json")
	f.ops["read_annotation"] = core.Obj{"annotation": nil, "features": []any{}, "seqid": "", "sequence": nil}
	a := New(f, nil, "")
	a.Open("/projects/zikv.hyb2proj")
	waitFlush(a)
	if a.Project == nil {
		t.Fatalf("project did not open: %q", a.start.status)
	}
	return a, f
}

func (f *csFake) startedKinds() []core.TaskStartRequest {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]core.TaskStartRequest(nil), f.started...)
}

func csCountCalls(f *csFake, name string) int {
	f.mu.Lock()
	defer f.mu.Unlock()
	n := 0
	for _, c := range f.calls {
		if c == name {
			n++
		}
	}
	return n
}

func csSettle(a *App, tt *ui.Tester) {
	for i := 0; i < 3; i++ {
		waitFlush(a)
		tt.Frame()
	}
}

func TestCompareResultsAndActions(t *testing.T) {
	a, f := openCS(t)
	explore := &csRecordPage{a: a}
	a.RegisterPage("explore", explore)
	tt := ui.NewTester(a.View, 1100, 2400)
	a.Navigate("compare", nil)
	csSettle(a, tt)
	p := a.PageFor("compare").(*comparePage)
	// The newest result (AFR vs BRA) is selected and read.
	if p.selectedID != "compare-1791998444625" {
		t.Fatalf("selected %q", p.selectedID)
	}
	for _, text := range []string{"Differential tests", "AFR (2 merged) vs BRA (2 merged)", "SUB (2 merged) vs AFR (2 merged)",
		"82,132", "Cells tested", "1,023,236 of 1,121,855 (the rest have a total count of 2 or less)", "Significant (padj < 0.05)", "82,132 cells",
		"2,289 interactions", "742 interactions", "25,276 cells", "1,547 interactions", "56,856 cells", "1.0846 · 1.6905 · 1.1376 · 0.5441", "Run time", "23.3 s",
		"Merged interactions (300)", "The map shows the 1,500 strongest of 82,132 significant cells.",
		// the web card's controls, colour bar and table
		"Zoom in", "Zoom out", "Reset zoom", "Scroll to zoom · drag to pan · double-click to reset", "−log10 padj (opacity); colour: direction",
		"Use in arc map", "Higher in", "Arm 1 (x, nt)", "log2 AFR (2 merged)/BRA (2 merged)", "Mean count (normalised)",
		"5.39e-15", "686.6", "-7.51"} {
		if !tt.HasText(text) {
			t.Fatalf("compare page lacks %q: %q", text, tt.Texts())
		}
	}
	if n := len(p.heat.Cells()); n != 1500 {
		t.Fatalf("heatmap cells %d", n)
	}
	snapshotThemes(t, a, tt, "compare")

	// Direction filter.
	p.direction = 1
	tt.Frame()
	tt.Frame()
	for _, row := range p.shown {
		if row.Direction != "up" {
			t.Fatalf("filtered row %+v", row)
		}
	}
	p.direction = 0
	tt.Frame()
	tt.Frame()

	// Zoom in, out and back.
	full := p.heat.View()
	if err := tt.Click("Zoom in"); err != nil {
		t.Fatal(err)
	}
	tt.Frame()
	if v := p.heat.View(); v.X1-v.X0 != (full.X1-full.X0)/2 {
		t.Fatalf("zoomed %+v from %+v", v, full)
	}
	_ = tt.Click("Zoom out")
	tt.Frame()
	if p.heat.View() != full {
		t.Fatalf("zoomed out %+v", p.heat.View())
	}
	_ = tt.Click("Zoom in")
	_ = tt.Click("Reset zoom")
	tt.Frame()
	if p.heat.Zoomed() {
		t.Fatal("reset kept the zoom")
	}

	// A row click highlights the cmpInteraction on the map (padded by the merge range).
	if err := tt.Click("5,720–5,729"); err != nil {
		t.Fatal(err)
	}
	tt.Frame()
	if p.row != 0 {
		t.Fatalf("row %d", p.row)
	}
	if h := p.heat.Highlight; h.X != 5620 || h.Y != 3790 || h.W != 210 {
		t.Fatalf("highlight %+v", h)
	}
	if !tt.HasText("5720–5729 × 3890–3899") {
		t.Fatalf("texts %q", tt.Texts())
	}
	snapshot(t, tt, "compare-picked")

	// Locate: Explore on B's group (higher in B), contact map at the cell.
	if err := tt.Click("Locate"); err != nil {
		t.Fatal(err)
	}
	waitFlush(a)
	if a.Page != "explore" || explore.options["view"] != "contact-map" || explore.options["selectionKey"] != "c:BRA" ||
		explore.options["gene"] != "ZIKV_Brazilian_MF073357-1_virusRNA" || explore.options["x"] != 5720 || explore.options["y"] != 3890 ||
		explore.options["binSize"] != 10 || explore.options["yEnd"] != 3899 {
		t.Fatalf("page %q options %+v", a.Page, explore.options)
	}
	if a.Selected.Key != "c:BRA" || a.Selected.ReferenceID != "ZBRA" || a.Selected.Gene != "ZIKV_Brazilian_MF073357-1_virusRNA" {
		t.Fatalf("selection %+v", a.Selected)
	}
	a.Navigate("compare", nil)
	csSettle(a, tt)
	if p.row != 0 {
		t.Fatalf("row lost: %d", p.row)
	}
	if err := tt.Click("Region explorer"); err != nil {
		t.Fatal(err)
	}
	if explore.options["view"] != "region" {
		t.Fatalf("options %+v", explore.options)
	}
	a.Navigate("compare", nil)
	csSettle(a, tt)

	// Fold A & B: confirm, then two window folds padded by the merge range.
	if err := tt.Click("Fold A & B"); err != nil {
		t.Fatal(err)
	}
	tt.Frame()
	if !tt.HasText("Fold ZIKV_African_KX377335-1_virusRNA:3790–5829") {
		t.Fatalf("texts %q", tt.Texts())
	}
	snapshot(t, tt, "compare-fold")
	if err := tt.Click("Start both"); err != nil {
		t.Fatal(err)
	}
	csSettle(a, tt)
	started := f.startedKinds()
	if len(started) != 2 {
		t.Fatalf("started %+v", started)
	}
	for i, want := range []struct {
		gene string
		ids  []string
	}{{"ZIKV_African_KX377335-1_virusRNA", []string{"AFR_REP1", "AFR_REP2"}}, {"ZIKV_Brazilian_MF073357-1_virusRNA", []string{"ZBRA_REP1", "ZBRA_REP2"}}} {
		req := started[i]
		params, _ := req.Parameters.(map[string]any)
		if req.Kind != "structure" || *req.GeneID != want.gene || *req.Mode != "windows" || strings.Join(req.SampleIDs, ",") != strings.Join(want.ids, ",") ||
			len(req.Windows) != 1 || req.Windows[0] != (core.Window{Start: 3790, End: 5829}) || params["allow_pseudoknot"] != false {
			t.Fatalf("fold %d: %+v params %+v", i, req, params)
		}
	}
	if a.Page != "structure" {
		t.Fatalf("page %q", a.Page)
	}
	sp := a.PageFor("structure").(*structurePage)
	if strings.Join(sp.pendingPair, ",") != "structure-1,structure-2" {
		t.Fatalf("pending pair %v", sp.pendingPair)
	}
	if a.TaskLabel(a.Tasks["structure-1"]) != "Structure · AFR (2 merged) · 3790-5829" {
		t.Fatalf("label %q", a.TaskLabel(a.Tasks["structure-1"]))
	}

	// Use in arc map: the Structure page draws the test as its differential arcs.
	a.Navigate("compare", nil)
	csSettle(a, tt)
	if err := tt.Click("Use in arc map"); err != nil {
		t.Fatal(err)
	}
	csSettle(a, tt)
	if !tt.HasText("The arc map now draws the 2,289 merged interactions (its own padj filter, 0.01, applies).") {
		t.Fatalf("no toast: %q", tt.Texts())
	}
	if a.Page != "structure" || sp.layers.overlayID != "compare-1791998444625" || !sp.layers.mono {
		t.Fatalf("page %q overlay %q", a.Page, sp.layers.overlayID)
	}
	// Sent again, the structures go back to one colour, as the web's.
	sp.layers.mono = false
	a.Navigate("compare", nil)
	csSettle(a, tt)
	if !tt.HasText(cmpArcMapNote) || tt.HasText(cmpStaleNotice) {
		t.Fatalf("no arc map note: %q", tt.Texts())
	}
	_ = tt.Click("Use in arc map")
	csSettle(a, tt)
	if !sp.layers.mono {
		t.Fatal("Use in arc map kept the structures in colour")
	}
	// Changed settings for the same groups: the result is stale, its
	// arc map note and local maps ZIP gone.
	a.Navigate("compare", nil)
	p.keyA, p.keyB = "c:AFR", "c:BRA"
	p.padj = 0.01
	csSettle(a, tt)
	if !tt.HasText(cmpStaleNotice) || tt.HasText(cmpArcMapNote) {
		t.Fatalf("not stale: %q", tt.Texts())
	}
	if p.inputsCurrent(p.entry(p.selectedID)) {
		t.Fatal("the stale test is current")
	}
	p.padj = 0.05

	// The drawer's "View results" selects a comparison.
	a.Navigate("compare", map[string]any{"comparisonId": "compare-1791998358218"})
	csSettle(a, tt)
	if p.selectedID != "compare-1791998358218" || a.NavOptions != nil {
		t.Fatalf("selected %q", p.selectedID)
	}
}

func TestCompareRunTestAndValidation(t *testing.T) {
	a, f := openCS(t)
	tt := ui.NewTester(a.View, 1100, 1400)
	a.Navigate("compare", nil)
	csSettle(a, tt)
	p := a.PageFor("compare").(*comparePage)
	if p.keyA != "c:SUB" || p.keyB != "c:AFR" {
		t.Fatalf("defaults %q %q", p.keyA, p.keyB)
	}
	// Validation as the JS page.
	p.keyB = "c:SUB"
	if err := tt.Click("Run differential test"); err != nil {
		t.Fatal(err)
	}
	tt.Frame()
	if !tt.HasText("A and B share samples; choose two different groups.") {
		t.Fatalf("texts %q", tt.Texts())
	}
	p.keyA, p.keyB = "s:AFR_REP1", "s:ZBRA_REP1"
	_ = tt.Click("Run differential test")
	tt.Frame()
	if !tt.HasText("The test needs at least three samples (two replicates in one condition).") {
		t.Fatalf("texts %q", tt.Texts())
	}
	a.Project.Sample("ZBRA_REP2").Reads.Format = "fastq"
	p.keyA, p.keyB = "c:AFR", "c:BRA"
	_ = tt.Click("Run differential test")
	tt.Frame()
	if !tt.HasText("Run these samples first: ZBRA_REP2") || len(f.startedKinds()) != 0 {
		t.Fatalf("texts %q", tt.Texts())
	}
	a.Project.Sample("ZBRA_REP2").Reads.Format = "hyb"
	p.minCount, p.mergeRange, p.padj = 3, 50, 0.01
	_ = tt.Click("Run differential test")
	csSettle(a, tt)
	started := f.startedKinds()
	if len(started) != 1 {
		t.Fatalf("started %+v", started)
	}
	req := started[0]
	params := req.Parameters.(map[string]any)
	if req.Kind != "compare" || strings.Join(req.SamplesOne, ",") != "AFR_REP1,AFR_REP2" || strings.Join(req.SamplesTwo, ",") != "ZBRA_REP1,ZBRA_REP2" ||
		params["min_count"] != 3 || params["range"] != 50 || params["padj_cutoff"] != 0.01 || params["similarity_min"] != 1 ||
		params["label_one"] != "AFR · 2 samples merged" || params["label_two"] != "BRA · 2 samples merged" || req.ProjectPath != "/projects/zikv.hyb2proj" {
		t.Fatalf("request %+v params %+v", req, params)
	}
	for _, text := range []string{"Differential test · AFR · 2 samples merged vs BRA · 2 samples merged", "The test is running; results appear here when it finishes.", "Cancel"} {
		if !tt.HasText(text) {
			t.Fatalf("lacks %q: %q", text, tt.Texts())
		}
	}
	snapshot(t, tt, "compare-running")
	// The list reloads when the task finishes.
	before := csCountCalls(f, "op:list_comparisons")
	a.storeTask(model.Task{TaskID: "compare-1", Kind: "compare", Status: "succeeded", StartedAt: "2026-10-14T10:00:00Z"})
	csSettle(a, tt)
	if csCountCalls(f, "op:list_comparisons") != before+1 {
		t.Fatalf("list not reloaded: %v", f.calls)
	}
}

// TestCompareSimilarityHeatmap: a result with similarity.tsv shows HYB2's
// similarity heatmap under the test; an older result asks for a re-run.
func TestCompareSimilarityHeatmap(t *testing.T) {
	a, f := openCS(t)
	tt := ui.NewTester(a.View, 1100, 2200)
	a.Navigate("compare", nil)
	csSettle(a, tt)
	if !tt.HasText("This test was run before the similarity heatmap existed; run it again to get one.") {
		t.Fatalf("old result: %q", tt.Texts())
	}

	read := fixture(t, "compare_read.json")
	summary := read["summary"].(map[string]any)
	summary["similarity_cells"] = 3.0
	summary["similarity_cap"] = 40.0
	list := fixture(t, "compare_list.json")
	for _, item := range list["comparisons"].([]any) {
		if entry := item.(map[string]any); entry["id"] == "compare-1791998444625" {
			entry["parameters"].(map[string]any)["similarity_min"] = 10.0
		}
	}
	f.ops["list_comparisons"] = list
	// strongest first, as read_comparison returns them
	read["similarity"] = map[string]any{"x": []any{100.0, 5000.0, 20.0}, "y": []any{200.0, 9000.0, 30.0},
		"count": []any{80.0, 40.0, 10.0}}
	f.ops["read_comparison"] = read
	p := a.PageFor("compare").(*comparePage)
	p.reset()
	a.Navigate("compare", nil)
	csSettle(a, tt)
	for _, text := range []string{"Similarity heatmap", "Similar cells", "40",
		"(count ≥ 10 in each); teal = the smaller of the two summed counts, capped at the 95% quantile (40)."} {
		if !tt.HasText(text) && !strings.Contains(strings.Join(tt.Texts(), "\n"), text) {
			t.Fatalf("lacks %q: %q", text, tt.Texts())
		}
	}
	cells := p.simHeat.Cells()
	if len(cells) != 3 {
		t.Fatalf("similarity cells %d", len(cells))
	}
	// weakest first (white at floor); capped at the 95% quantile, so 80 and 40 are equally strong (cmpTeal)
	if cells[0].X != 20 || cells[0].Color != ui.RGB(255, 255, 255) || cells[1].Color != cells[2].Color {
		t.Fatalf("cells %+v", cells)
	}
	if cells[2].Color != cmpTeal {
		t.Fatalf("colour %+v, want %+v", cells[2].Color, cmpTeal)
	}
	// Truncated top-N view (as in Report): all returned counts are at/above cap,
	// so the full-data floor (or similarity_min fallback) keeps them at cmpTeal.
	truncated := &comparisonResult{
		Summary: comparisonSummary{SimilarityCells: 500, SimilarityCap: 40, SimilarityFloor: 10},
		Similarity: &struct {
			X     []int `json:"x"`
			Y     []int `json:"y"`
			Count []int `json:"count"`
		}{X: []int{100, 200}, Y: []int{300, 400}, Count: []int{80, 40}},
	}
	for _, cell := range cmpSimilarityCells(truncated, 10) {
		if cell.Color != cmpTeal {
			t.Fatalf("truncated cell %+v, want %+v", cell, cmpTeal)
		}
	}
	truncated.Summary.SimilarityFloor = 0 // legacy summary without similarity_floor
	for _, cell := range cmpSimilarityCells(truncated, 10) {
		if cell.Color != cmpTeal {
			t.Fatalf("legacy truncated cell %+v, want %+v", cell, cmpTeal)
		}
	}
	snapshot(t, tt, "compare-similarity")
}

func TestCompareMappedRNA(t *testing.T) {
	_, cs := openCS(t)
	f := &ceFake{csFake: cs}
	a := New(f, nil, "")
	t.Cleanup(a.Stop)
	a.Open("/projects/multi.hyb2proj")
	waitFlush(a)
	for i, names := range [][]string{{"shared", "left", "leftPartner"}, {"shared", "right", "rightPartner"}} {
		ref := &a.Project.References[i]
		for _, name := range names {
			ref.RNASequences = append(ref.RNASequences, model.Sequence{Name: name})
		}
	}
	tt := ui.NewTester(a.View, 1240, 920)
	a.Navigate("compare", nil)
	p := a.PageFor("compare").(*comparePage)
	p.keyA, p.keyB = "c:AFR", "c:BRA"
	p.runTest()
	if !strings.Contains(p.runMsg, "ambiguous") || len(f.startedKinds()) != 0 {
		t.Fatalf("unresolved targets started a test or gave no reason: %q", p.runMsg)
	}
	p.geneX, p.geneY, p.geneBX, p.geneBY = "left", "leftPartner", "right", "rightPartner"
	p.runTest()
	csSettle(a, tt)
	started := f.startedKinds()
	if len(started) != 1 {
		t.Fatalf("started %d tests: %s", len(started), p.runMsg)
	}
	p.runQuick()
	csSettle(a, tt)
	f.qmu.Lock()
	payload := f.payloads[len(f.payloads)-1]
	f.qmu.Unlock()
	task, err := core.TaskPayload(started[0], a.Project.Path, "compare-test", "runs/compare-test", core.Budget{})
	if err != nil {
		t.Fatal(err)
	}
	for _, raw := range []any{task["parameters"].(map[string]any)["rna_by_sample"], payload["rna_by_sample"]} {
		var pairs map[string]cmpRNA
		if err := model.Decode(raw, &pairs); err != nil || len(pairs) != 4 {
			t.Fatalf("bad plan %v: %v", raw, err)
		}
		for _, id := range started[0].SamplesOne {
			if pairs[id] != (cmpRNA{"left", "leftPartner"}) {
				t.Fatalf("wrong A target %v", pairs)
			}
		}
		for _, id := range started[0].SamplesTwo {
			if pairs[id] != (cmpRNA{"right", "rightPartner"}) {
				t.Fatalf("wrong B target %v", pairs)
			}
		}
		saved := comparisonEntry{SamplesOne: started[0].SamplesOne, SamplesTwo: started[0].SamplesTwo,
			Parameters: comparisonParams{RNABySample: pairs}}
		if got := cmpAxisLabel(&saved); got != "x: left / right · y: leftPartner / rightPartner" {
			t.Fatalf("wrong exported axes %q", got)
		}
		if ctx := p.context(&saved); ctx.GeneA != "left" || ctx.PartnerB != "rightPartner" {
			t.Fatalf("wrong saved targets %+v", ctx)
		}
	}
	snapshot(t, tt, "compare-mapped-rnas")
	p.geneBX = "shared"
	if ctx := p.quickContext(); ctx.GeneB != "right" || ctx.PartnerB != "rightPartner" {
		t.Fatalf("quick view lost its mapped target: %+v", ctx)
	}
}

func TestCompareQuickView(t *testing.T) {
	a, _ := openCS(t)
	tt := ui.NewTester(a.View, 1100, 1400)
	a.Navigate("compare", nil)
	csSettle(a, tt)
	p := a.PageFor("compare").(*comparePage)
	if err := tt.Click("Quick view"); err != nil {
		t.Fatal(err)
	}
	csSettle(a, tt)
	if !tt.HasText("Quick view · SUB · 2 samples merged vs AFR · 2 samples merged") ||
		!strings.Contains(strings.Join(tt.Texts(), " "), "Log₂ ratio of mean counts (A/B) adds a pseudocount of 1 to each mean") {
		t.Fatalf("texts %q", tt.Texts())
	}
	rows := p.quickRows()
	if len(rows) == 0 || len(p.quick.heat.Cells()) == 0 {
		t.Fatalf("rows %d", len(rows))
	}
	// the web Compare page's effect: log2((A + 1) / (B + 1)) on per-million condition means
	for _, r := range rows[:min(len(rows), 50)] {
		want := math.Log2((r.A + 1) / (r.B + 1))
		if r.Ratio == nil || math.Abs(*r.Ratio-want) > 1e-5 {
			t.Fatalf("effect of %+v, want %g", r, want)
		}
	}
	if p.quick.bin != "10 nt" || p.quick.data.Pseudocount != 1 {
		t.Fatalf("bin %q, pseudocount %g", p.quick.bin, p.quick.data.Pseudocount)
	}
	snapshot(t, tt, "compare-quick")
	if err := tt.Click("Back to tests"); err != nil {
		t.Fatal(err)
	}
	tt.Frame()
	if p.mode != cmpModeTest {
		t.Fatal("still in quick view")
	}
}

// The quick view's rows are built and sorted off the UI goroutine, and an
// answer to an earlier request that arrives last is dropped.
func TestCompareQuickDropsAStaleAnswer(t *testing.T) {
	a, f := openCS(t)
	tt := ui.NewTester(a.View, 1100, 1400)
	a.Navigate("compare", nil)
	csSettle(a, tt)
	p := a.PageFor("compare").(*comparePage)
	posted := func(n int) {
		for range 400 {
			a.mu.Lock()
			got := len(a.pending)
			a.mu.Unlock()
			if got >= n {
				return
			}
			sleepMS(5)
		}
		t.Fatalf("%d answers not posted", n)
	}
	f.queryErr = errors.New("stale failure")
	p.runQuick()
	posted(1)
	f.queryErr = nil
	p.runQuick()
	posted(2)
	// The second answer lands first, the first one after it.
	a.mu.Lock()
	a.pending[0], a.pending[1] = a.pending[1], a.pending[0]
	a.mu.Unlock()
	csSettle(a, tt)
	q := &p.quick
	if q.err != "" || q.data == nil || len(q.rows) == 0 {
		t.Fatalf("err %q, data %v, rows %d", q.err, q.data != nil, len(q.rows))
	}
	for i := 1; i < len(q.rows); i++ {
		if math.Abs(*q.rows[i].Ratio) > math.Abs(*q.rows[i-1].Ratio) {
			t.Fatalf("rows not by effect at %d", i)
		}
	}
	if q.cap != quickEffectCap(q.rows) || len(q.heat.Cells()) == 0 {
		t.Fatalf("cap %g, cells %d", q.cap, len(q.heat.Cells()))
	}
}
