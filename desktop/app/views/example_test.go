package views

import (
	"strings"
	"testing"

	"github.com/egoist/mygo/ui"

	"hyb2desktop/model"
)

func exampleApp(t *testing.T) *App {
	t.Helper()
	a := New(newFake(t), nil, "")
	t.Cleanup(a.Stop)
	p := &model.Project{Path: "example.hyb2proj"}
	for _, name := range []string{"ZAFR_REP1", "ZAFR_REP2", "ZASI_REP2", "ZASI_REP3"} {
		cond := name[:4]
		gene := cond + "_virusRNA"
		if p.Reference(cond) == nil {
			p.References = append(p.References, model.Reference{ID: cond, Sequences: []model.Sequence{{Name: gene}}})
		}
		p.Samples = append(p.Samples, model.Sample{ID: name, Name: name, Condition: cond, Ready: true,
			ReferenceID: cond, GeneID: gene, Metadata: map[string]any{"bundled_example": "zikv-virion"}})
	}
	p.Conditions = model.DeriveConditions(p.Samples)
	a.Project = p
	return a
}

func TestExampleDefaultsAndRestore(t *testing.T) {
	a := exampleApp(t)
	// ZASI can finish indexing before ZAFR.
	a.Project.Samples[0].Ready, a.Project.Samples[1].Ready = false, false
	a.normalizeSelection()
	cmp := a.PageFor("compare").(*comparePage)
	cmp.defaultGroups()
	a.Project.Samples[0].Ready, a.Project.Samples[1].Ready = true, true
	a.normalizeSelection()
	opts := a.SelectionOptions()
	if len(opts) != 7 || opts[0].Key != AllSelection || opts[1].Key != "c:ZAFR" || opts[2].Key != "c:ZASI" ||
		a.Selected.Key != "c:ZAFR" || a.Selected.ReferenceID != "ZAFR" || len(a.SelectionIDs(a.Selected.Key)) != 2 {
		t.Fatalf("default %+v, options %+v", a.Selected, opts)
	}
	if cmp.keyA != "c:ZAFR" || cmp.keyB != "c:ZASI" || len(a.SelectionIDs(cmp.keyB)) != 2 {
		t.Fatalf("comparison %q vs %q", cmp.keyA, cmp.keyB)
	}
	for _, key := range []string{"c:ZASI", AllSelection, "s:ZASI_REP3"} {
		a.selectKey(key)
		want := a.Selected
		a.Selected = Selection{}
		a.restoreUIState()
		a.normalizeSelection()
		if a.Selected != want || a.Selected.ReferenceID != "ZASI" {
			t.Fatalf("restored %+v, want %+v", a.Selected, want)
		}
	}
	for i := range a.Project.Samples {
		a.Project.Samples[i].Metadata = nil
	}
	a.Selected = Selection{}
	a.normalizeSelection()
	if a.Selected.Key != "c:ZAFR" {
		t.Fatal("ordinary import did not default to the first condition")
	}
	a.selectKey("c:ZASI")
	if a.Selected.ReferenceID != "ZASI" || a.Selected.Gene != "ZASI_virusRNA" {
		t.Fatal("ordinary import did not follow the selected condition's reference")
	}
}

func TestExampleOverviewAndContactSwitch(t *testing.T) {
	a := exampleApp(t)
	a.normalizeSelection()
	p := newExplorePage(a)
	p.track()
	qc := qcFor(a)
	for i, records := range []int64{22416, 34939, 57636, 18466} {
		qc.stats[a.Project.Samples[i].ID] = qcStats{Records: records}
	}
	tt := ui.NewTester(func(c *ui.Context) { ui.Column(c).Fill().Children(func() { qc.overview(c) }) }, 1200, 800)
	const asian = "ZASI · 2 samples merged · 76,102 records"
	dataExpect(t, tt, "ZAFR · 2 samples merged · 57,355 records", asian)
	mustClick(t, tt, asian)
	p.track()
	if strings.Join(p.contactDatasetIDs(), ",") != "ZASI_REP2,ZASI_REP3" || p.gene != "ZASI_virusRNA" || p.contactGene2() != p.gene ||
		p.contactRNA(p.gene) != "ZASI · ZASI_virusRNA" {
		t.Fatalf("ZASI map %+v, %v", a.Selected, p.contactDatasetIDs())
	}
	a.selectKey(AllSelection)
	p.track()
	p.cm.gene2 = "ZAFR_virusRNA"
	a.selectKey("c:ZASI")
	p.track()
	if p.contactGene2() != p.gene {
		t.Fatal("mixed RNA axes survived a switch to one lineage")
	}
	tt = ui.NewTester(p.contactControls, 1200, 800)
	p.cm.data = &contactData{gene: p.gene}
	mustClick(t, tt, "ZASI · 2 samples merged")
	mustClick(t, tt, "ZAFR · 2 samples merged")
	p.track()
	if p.cm.data != nil {
		t.Fatal("previous map still shown while the new lineage loads")
	}
	if strings.Join(p.contactDatasetIDs(), ",") != "ZAFR_REP1,ZAFR_REP2" || p.gene != "ZAFR_virusRNA" || p.contactGene2() != p.gene {
		t.Fatalf("ZAFR map %+v, %v", a.Selected, p.contactDatasetIDs())
	}
}
