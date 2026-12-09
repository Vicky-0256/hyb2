package views

import (
	"fmt"
	"strings"
	"testing"

	"github.com/egoist/mygo/ui"

	"hyb2desktop/model"
)

// The contact map draws the selection's datasets merged by default, as the
// web's, or one dataset from the Dataset picker; its drill-downs use them.
func TestContactMapDatasets(t *testing.T) {
	a, f, p, tt := openExplore(t)
	tt.SetSize(1400, 1400)
	settle(a, tt)
	if got := fmt.Sprint(f.mapQuery()["sample_ids"]); got != "[SUB_REP1 SUB_REP2]" || !p.contactMerged() {
		t.Fatalf("default datasets %s", got)
	}
	for _, text := range []string{"Dataset", "All 2 datasets in scope merged", "Map data: All 2 datasets in scope merged (SUB_REP1, SUB_REP2)"} {
		if !tt.HasText(text) {
			t.Fatalf("no %q: %q", text, tt.Texts())
		}
	}
	p.cm.dataset = "AFR_REP1" // another analysed sample, outside the selection
	settle(a, tt)
	if got := fmt.Sprint(f.mapQuery()["sample_ids"]); got != "[AFR_REP1]" || p.contactMerged() || !tt.HasText("Map data: AFR_REP1 only") {
		t.Fatalf("chosen dataset %s", got)
	}
	d := p.cm.data
	if fmt.Sprint(d.ids) != "[AFR_REP1]" {
		t.Fatalf("map of %v", d.ids)
	}
	// the folds of a cell are guided by the map's dataset
	sel := [2]int{d.x[0], d.y[0]}
	for name, fold := range map[string]func(*contactData, [2]int){"Fold this region": p.foldCell, "Fold both arms": p.cofoldCell} {
		p.pinned = nil
		fold(d, sel)
		if got := fmt.Sprint(structureOptions(a)["prefill"].(map[string]any)["sampleIds"]); got != "[AFR_REP1]" {
			t.Fatalf("%s guided by %s", name, got)
		}
	}
	a.Navigate("explore", nil)
	settle(a, tt)
	// the other samples of the selection do not matter to the map
	n := f.count("analysis_contact_bins")
	p.cm.cmap.Selection = &sel
	p.exploreCellRegion(d, sel)
	settle(a, tt)
	if got := fmt.Sprint(f.last("analysis_region")["sample_ids"]); got != "[AFR_REP1]" || fmt.Sprint(p.pinned) != "[AFR_REP1]" {
		t.Fatalf("region of %s, pinned %v", got, p.pinned)
	}
	if f.count("analysis_contact_bins") != n || p.cm.cmap.Selection == nil {
		t.Fatal("pinning the map's dataset reloaded the map")
	}
	// another selection in the top bar: the map follows it, not the dataset
	// chosen on it; one sample selected has no merged option
	p.tab = tabContact
	a.selectKey("s:SUB_REP2")
	settle(a, tt)
	if got := fmt.Sprint(f.mapQuery()["sample_ids"]); got != "[SUB_REP2]" || tt.HasText("All 2 datasets in scope merged") || !tt.HasText("Map data: SUB_REP2 only") {
		t.Fatalf("one-sample selection: %s %q", got, tt.Texts())
	}
}

// Data's Explore shows the sample on the contact map: a dataset chosen on
// the map before gives way, and so does an RNA the app chose that the
// sample has no hybrid on (one the user picked stays,
// TestExplorePickedReferenceStays).
func TestDataExploreShowsTheSample(t *testing.T) {
	a, f, p, tt := openExplore(t)
	const decoy = "AAA_decoy_RNA"
	ref := &a.Project.References[0]
	ref.Sequences = append([]model.Sequence{{Name: decoy, Length: 500}}, ref.Sequences...)
	p.cm.dataset = "AFR_REP1"
	settle(a, tt)
	a.Navigate("data", nil)
	a.Selected.Gene = ""
	a.normalizeSelection() // the reference's first RNA, the decoy, as the app's choice
	if a.Selected.Gene != decoy || a.autoGene != decoy {
		t.Fatalf("default %q auto %q", a.Selected.Gene, a.autoGene)
	}
	tt.Frame()
	if err := tt.Click("Explore"); err != nil { // the first sample's, SUB_REP1
		t.Fatal(err)
	}
	settle(a, tt)
	sent := f.mapQuery()
	if a.Selected.Key != "s:SUB_REP1" || fmt.Sprint(sent["sample_ids"]) != "[SUB_REP1]" || sent["gene"] != zikvGene ||
		!tt.HasText("Map data: SUB_REP1 only") {
		t.Fatalf("selection %q, map of %v on %v: %q", a.Selected.Key, sent["sample_ids"], sent["gene"], tt.Texts())
	}
}

// Another page asking for samples or for the list starts what was filtered
// on before over: QC's View interactions lists every hybrid, not a contact
// cell's; Data's Explore drops an RNA filter; Compare's cell is drawn as its
// test counted it, whatever chimera pattern the map had.
func TestExploreNavigationStartsFiltersOver(t *testing.T) {
	a, f, p, tt := openExplore(t)
	tt.SetSize(1400, 1400)
	settle(a, tt)
	d := p.cm.data
	p.showCellHybrids(d, d.x[0], d.x[0]+d.bin-1, d.y[0], d.y[0]+d.bin-1)
	settle(a, tt)
	f.queries["analysis_overview"] = fixture(t, "qc_analysis_overview.json")["result"]
	a.Navigate("qc", nil)
	settle(a, tt)
	if err := tt.Click("View interactions"); err != nil {
		t.Fatal(err)
	}
	settle(a, tt)
	if filters := f.last("analysis_hybrids")["filters"].(map[string]any); p.tab != tabInteractions || filters["region"] != nil || filters["gene1"] != nil {
		t.Fatalf("View interactions kept the cell's filters %v", filters)
	}

	p.ix.apply(ixFilters{gene1: zikvGene, minReads: 1, minSupport: 1, typ: allTypes})
	a.Navigate("data", nil)
	tt.Frame()
	if err := tt.Click("Explore"); err != nil { // SUB_REP1's
		t.Fatal(err)
	}
	p.tab = tabInteractions
	settle(a, tt)
	if sent := f.last("analysis_hybrids"); fmt.Sprint(sent["sample_ids"]) != "[SUB_REP1]" || sent["filters"].(map[string]any)["gene"] != nil {
		t.Fatalf("Data's Explore sent %v", sent)
	}

	p.cm.typ = "Different RNAs" // chosen on the map before
	a.Navigate("explore", map[string]any{"view": "contact-map", "sampleIds": []string{"SUB_REP1", "SUB_REP2"}, "binSize": 10, "x": 100, "y": 200})
	settle(a, tt)
	if sent := f.mapQuery(); sent["types"] != nil || p.cm.cmap.Selection == nil {
		t.Fatalf("Compare's cell drawn with %v", sent)
	}
}

// The keys and the palette go to Explore's tabs as its tab bar does: the
// Interactions filters stay.
func TestExploreTabKeysKeepFilters(t *testing.T) {
	a, f, p, tt := openInteractions(t)
	p.ix.minReads = "5"
	if err := tt.Click("Apply"); err != nil {
		t.Fatal(err)
	}
	settle(a, tt)
	palette := func(title string) func() {
		for _, cmd := range a.commands() {
			if cmd.title == title {
				return cmd.run
			}
		}
		t.Fatalf("no command %q", title)
		return nil
	}
	for _, step := range []struct {
		name string
		keys []ui.Key
		run  func()
	}{
		{"g c, g i", []ui.Key{ui.KeyG, ui.KeyC, ui.KeyG, ui.KeyI}, nil},
		{"], [", []ui.Key{ui.KeyBracketRight, ui.KeyBracketLeft}, nil},
		{"palette", nil, func() { a.Navigate("qc", nil); palette("Explore \u203a Interactions")() }},
	} {
		for _, key := range step.keys {
			tt.Key(0, key)
			tt.Frame()
		}
		if step.run != nil {
			step.run()
		}
		settle(a, tt)
		sent := f.last("analysis_hybrids")["filters"].(map[string]any)
		if a.Page != "explore" || p.tab != tabInteractions || p.ix.minReads != "5" || fmt.Sprint(sent["min_reads"]) != "5" {
			t.Fatalf("%s: page %q tab %d minimum reads %q, sent %v", step.name, a.Page, p.tab, p.ix.minReads, sent)
		}
	}
}

// Another selection in the top bar drops the filters naming an RNA its
// samples have no hybrid on (the web's carryScopeSettings); others stay.
func TestExploreDropsFiltersOfAbsentRNAs(t *testing.T) {
	a, _, p, tt := openExplore(t)
	const other = "RNA_OF_OTHER_SAMPLES"
	p.ix.apply(ixFilters{gene1: zikvGene, gene2: other, minReads: 1, minSupport: 1, typ: allTypes})
	p.vp.partner = other
	p.rg.setPartner(other, 0, 0)
	a.selectKey("s:SUB_REP2")
	settle(a, tt)
	if f := p.ix.applied; f.gene1 != zikvGene || f.gene2 != "" || p.vp.partner != allPartners || p.rg.applied.partner != "" {
		t.Fatalf("filters %+v, viewpoint partner %q, region partner %q", f, p.vp.partner, p.rg.applied.partner)
	}
}

// A project opened, here the same one again, starts Explore over: samples
// pinned, filters and the map's dataset are the project's before.
func TestExploreStartsOverForAnotherProject(t *testing.T) {
	a, f, p, tt := openExplore(t)
	a.Navigate("explore", map[string]any{"sampleIds": []string{"AFR_REP1"}}) // as Compare's group
	p.ix.apply(ixFilters{gene1: zikvGene, minReads: 1, minSupport: 1, typ: allTypes})
	p.cm.dataset = "SUB_REP2"
	settle(a, tt)
	key := a.Selected.Key
	a.Close()
	a.Open("/projects/zikv.hyb2proj")
	waitFlush(a)
	a.Navigate("explore", nil)
	settle(a, tt)
	if a.Selected.Key != key || p.pinned != nil || p.ix.applied.gene1 != "" || p.cm.dataset != "" {
		t.Fatalf("selection %q (was %q): pinned %v, RNA filter %q, map dataset %q", a.Selected.Key, key, p.pinned, p.ix.applied.gene1, p.cm.dataset)
	}
	if got, want := fmt.Sprint(f.mapQuery()["sample_ids"]), fmt.Sprint(a.SelectionIDs(key)); got != want {
		t.Fatalf("map of %s, want the selection's %s", got, want)
	}
}

// Viewpoint's Explore region takes the bin as it is, the viewpoint's
// partner and no partner range; Compare's region without yEnd clears it.
func TestRegionNavigationClearsThePartnerRange(t *testing.T) {
	a, _, p, tt := openExplore(t)
	s := &p.rg
	s.setPartner("OTHER", 5000, 5100)
	p.vp.partner = zikvGene
	p.exploreRegion(101, 105)
	if f := s.applied; f.start != 101 || f.end != 105 || f.partner != zikvGene || f.partnerStart != 0 || f.pEnd != 0 ||
		s.partner != zikvGene || s.partnerStart != "" || s.partnerEnd != "" || p.tab != tabRegion {
		t.Fatalf("region %+v inputs %q %q %q", f, s.partner, s.partnerStart, s.partnerEnd)
	}
	p.vp.partner = allPartners
	p.exploreRegion(101, 105)
	if s.applied.partner != "" || s.partner != allPartners {
		t.Fatalf("partner %q", s.applied.partner)
	}
	s.setPartner(zikvGene, 5000, 5100)
	a.Navigate("explore", map[string]any{"view": "region", "x": 3000, "xEnd": 3100})
	settle(a, tt)
	if f := s.applied; f.start != 3000 || f.end != 3100 || f.partner != "" || f.partnerStart != 0 || f.pEnd != 0 {
		t.Fatalf("Compare region %+v", f)
	}
}

// Region's "Show 100 records" is for one region: a new one starts short.
func TestRegionRecordsShortAgainForANewRegion(t *testing.T) {
	a, _, p, tt := openExplore(t)
	tt.SetSize(1100, 2200)
	p.exploreRegion(3000, 3600)
	settle(a, tt)
	p.rg.showAll = true
	p.exploreRegion(4000, 4600)
	p.rg.applied.overlap = overlapRules[1] // the fixture answers every range with its own
	settle(a, tt)
	if p.rg.showAll {
		t.Fatal("the long list stayed for a new region")
	}
}

// Binding energies need a sample, not an RNA; the empty state says what
// is missing.
func TestBindingEnergiesWithoutAnRNA(t *testing.T) {
	a, _, p, tt := openExplore(t)
	importedHyb(a)
	a.Selected.Gene = ""
	p.tab = tabEnergies
	settle(a, tt)
	if !tt.HasText("Calculate binding energies") {
		t.Fatalf("energies blocked: %q", tt.Texts())
	}
	p.tab = tabContact
	tt.Frame()
	if !tt.HasText("Choose an RNA in the top bar to explore it.") || tt.HasText("No analysed sample yet. Run a sample on the Data page; it appears here when its analysis index is built.") {
		t.Fatalf("empty state %q", tt.Texts())
	}
}

// Both ViennaRNA run-time estimates and the missing-reference state.
func TestBindingEnergiesEstimateAndReference(t *testing.T) {
	a, _, p, tt := openExplore(t)
	importedHyb(a)
	a.Navigate("explore", map[string]any{"tab": "energies"})
	settle(a, tt)
	p.be.engine = batchEngines[1][1] // RNAcofold
	tt.Frame()
	// 1,724 records at the web's 15 ms on the budget's 10 CPUs
	note := batchEngines[1][2] + " All 1,724 records: about 3 s with 10 parallel workers here."
	if !tt.HasText(note) {
		t.Fatalf("no estimate %q: %q", note, tt.Texts())
	}
	p.be.engine = batchEngines[0][1] // RNAduplex
	tt.Frame()
	// 1,724 records at 3 ms across four 500-record jobs (as the batch runtime).
	if !tt.HasText(batchEngines[0][2] + " All 1,724 records: about 1 s with 4 parallel workers here.") {
		t.Fatalf("no RNAduplex estimate: %q", tt.Texts())
	}
	for _, c := range []struct {
		engine  string
		records int64
		cpus    int
		want    string
	}{{"rnacofold", 10, 8, " All 10 records: about 1 s with 1 worker here."},
		{"rnaduplex", 120_000, 4, " All 120,000 records: about 2 min with 4 parallel workers here."},
		{"rnacofold", 0, 4, ""}} {
		if got := batchEstimate(c.engine, c.records, c.cpus); got != c.want {
			t.Fatalf("%v: %q", c, got)
		}
	}
	if !tt.HasText("Unmapped, antisense, ambiguous, over-limit or unselected rows retain their original energy and are listed in the audit.") {
		t.Fatalf("no audit note: %q", tt.Texts())
	}
	for i := range a.Project.Samples {
		if a.Project.Samples[i].ID == p.ids[0] {
			a.Project.Samples[i].ReferenceID = ""
		}
	}
	tt.Frame()
	if !tt.HasText(batchNoReference) {
		t.Fatalf("no reference note: %q", tt.Texts())
	}
	if err := tt.Click("Calculate binding energies"); err == nil && len(a.TaskList()) > 0 {
		t.Fatal("Calculate ran without a reference")
	}
}

// The Sample column names the dataset, not its id.
func TestInteractionsSampleColumnShowsTheLabel(t *testing.T) {
	a, _, p, tt := openExplore(t)
	for i := range a.Project.Samples {
		if a.Project.Samples[i].ID == "SUB_REP1" {
			a.Project.Samples[i].Name = "Subgenomic one"
		}
	}
	p.tab = tabInteractions
	settle(a, tt)
	texts := "|" + strings.Join(tt.Texts(), "|") + "|"
	if !strings.Contains(texts, "|Subgenomic one|") || strings.Contains(texts, "|SUB_REP1|") {
		t.Fatalf("sample column %q", tt.Texts())
	}
}

// With samples pinned from Compare, Structure gets them with the window.
func TestFoldPrefillCarriesPinnedSamples(t *testing.T) {
	a, _, p, tt := openExplore(t)
	a.Navigate("explore", map[string]any{"view": "region", "selectionKey": "c:SUB", "sampleIds": []string{"SUB_REP1", "AFR_REP1"},
		"x": 3000, "xEnd": 3100})
	settle(a, tt)
	p.foldPrefill(zikvGene, [][2]int{{3000, 3100}}, "region")
	prefill := structureOptions(a)["prefill"].(map[string]any)
	if fmt.Sprint(prefill["sampleIds"]) != "[SUB_REP1 AFR_REP1]" || prefill["selectionKey"] != "c:SUB" {
		t.Fatalf("prefill %v", prefill)
	}
	// nothing pinned: no sampleIds
	a.Navigate("explore", nil)
	p.pinned = nil
	p.track()
	p.foldPrefill(zikvGene, [][2]int{{3000, 3100}}, "region")
	if prefill := structureOptions(a)["prefill"].(map[string]any); prefill["sampleIds"] != nil {
		t.Fatalf("prefill %v", prefill)
	}
}
