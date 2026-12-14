package views

import (
	"slices"
	"testing"

	"github.com/egoist/mygo/ui"

	"hyb2desktop/core"
	"hyb2desktop/model"
)

func TestQCConditionDefaults(t *testing.T) {
	a := New(newFake(t), nil, "")
	t.Cleanup(a.Stop)
	p := &model.Project{Path: "ordinary.hyb2proj", Samples: []model.Sample{
		{ID: "one", Ready: true, Condition: "control"},
		{ID: "two", Ready: true, Condition: "control"},
		{ID: "three", Ready: true, Condition: "control"},
	}}
	a.Project = p
	p.Conditions = model.DeriveConditions(p.Samples)
	a.normalizeSelection()
	if a.Selected.Key != AllSelection || len(a.SelectionIDs(a.Selected.Key)) != 3 {
		t.Fatalf("one condition: %+v", a.Selected)
	}
	p.Samples = append(p.Samples, model.Sample{ID: "free", Ready: true})
	a.normalizeSelection()
	if a.Selected.Key != AllSelection || len(a.SelectionIDs(a.Selected.Key)) != 4 {
		t.Fatal("unassigned sample excluded")
	}
	p.Samples[2].Condition = "treated"
	p.Conditions = model.DeriveConditions(p.Samples)
	a.normalizeSelection()
	if a.Selected.Key != "c:control" || !slices.Equal(a.SelectionIDs(a.Selected.Key), []string{"one", "two"}) {
		t.Fatalf("two conditions: %+v", a.Selected)
	}
	for _, key := range []string{"c:treated", "s:free", AllSelection} {
		a.selectKey(key)
		a.Selected = Selection{}
		a.restoreUIState()
		a.normalizeSelection()
		if a.Selected.Key != key || a.autoKey != "" {
			t.Fatalf("restoring %s: %+v", key, a.Selected)
		}
	}
}

func TestQCConditionSwitchAndTopRNA(t *testing.T) {
	f := newFake(t)
	a := New(f, nil, "")
	t.Cleanup(a.Stop)
	a.Project = &model.Project{Path: "ordinary.hyb2proj", Samples: []model.Sample{
		{ID: "one", Ready: true, Condition: "control"},
		{ID: "two", Condition: "control"},
		{ID: "three", Ready: true, Condition: "treated", ReferenceID: "second"},
		{ID: "free", Name: "unassigned", Ready: true},
		{ID: "waiting", Condition: "later"},
	}, References: []model.Reference{
		{ID: "first", Sequences: []model.Sequence{{Name: "shared"}}},
		{ID: "second", Sequences: []model.Sequence{{Name: "initial"}, {Name: "shared"}}},
	}}
	a.Project.Conditions = model.DeriveConditions(a.Project.Samples)
	a.normalizeSelection()
	q := qcFor(a)
	q.stats["one"], q.stats["three"] = qcStats{Records: 51}, qcStats{Records: 72}
	tt := ui.NewTester(func(c *ui.Context) { ui.Column(c).Fill().Children(func() { q.overview(c) }) }, 1200, 800)
	const treated = "treated · 1 dataset · 72 records"
	dataExpect(t, tt, "control · 1 of 2 analysed · 51 records", treated, "later · no analysed samples")
	mustClick(t, tt, "Choose a sample")
	mustClick(t, tt, "unassigned")
	if a.Selected.Key != "s:free" {
		t.Fatalf("unassigned sample: %+v", a.Selected)
	}
	mustClick(t, tt, "All 3 samples merged")
	if a.Selected.Key != AllSelection {
		t.Fatalf("all: %+v", a.Selected)
	}
	mustClick(t, tt, treated)
	if a.Selected.Key != "c:treated" || a.Selected.Gene != "initial" {
		t.Fatalf("treated: %+v", a.Selected)
	}
	// A high-support self pair ranks below an RNA with more distinct rows.
	f.queries["analysis_overview"] = core.Obj{"records": 72, "unique_pairs": 2, "pairs": []ovCount{
		{Gene1: "initial", Gene2: "initial", Records: 25, Support: 144},
		{Gene1: "shared", Gene2: "shared", Records: 47, Support: 47},
	}}
	q.ensureOverview()
	waitFlush(a)
	tt.Frame()
	if q.ov.data == nil || !slices.Equal(q.ov.data.topRNAs, []qcCount{{"shared", 47}, {"initial", 25}}) {
		t.Fatalf("ranking: %+v", q.ov.data)
	}
	mustClick(t, tt, "shared")
	p := a.PageFor("explore").(*explorePage)
	if a.Page != "explore" || p.tab != tabContact || a.Selected.ReferenceID != "second" || a.Selected.Gene != "shared" || a.autoGene != "" || !slices.Equal(p.ids, []string{"three"}) {
		t.Fatalf("RNA navigation: %s %+v %v", a.Page, a.Selected, p.ids)
	}
}

func TestQCTruncatedPairsUseExploreRanking(t *testing.T) {
	f := newFake(t)
	a := New(f, nil, "")
	t.Cleanup(a.Stop)
	f.queries["analysis_overview"] = core.Obj{"unique_pairs": 11, "pairs": []ovCount{{Gene1: "A", Gene2: "A", Records: 9}}}
	genes := []qcCount{{"Z", 19}, {"A", 9}, {"B", 8}, {"C", 7}, {"D", 6}, {"E", 5}}
	f.queries["analysis_summary"] = core.Obj{"merged": core.Obj{"genes": genes}}
	d, err := ovQuery(a, "ordinary.hyb2proj", []string{"one"}, 1)
	if err != nil || !slices.Equal(d.topRNAs, genes[:5]) {
		t.Fatalf("truncated overview: %+v, %v", d, err)
	}
}
