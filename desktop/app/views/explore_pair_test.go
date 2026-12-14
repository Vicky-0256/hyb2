package views

import (
	"fmt"
	"testing"

	"github.com/egoist/mygo/ui"

	"hyb2desktop/core"
	"hyb2desktop/model"
)

func TestExploreContactAutomaticPairAndManualAxes(t *testing.T) {
	a, f, p, tt := openExplore(t)
	const partner = "alpha_RNA"
	ref := a.Project.Reference(a.Selected.ReferenceID)
	ref.RNASequences = []model.Sequence{{Name: zikvGene}, {Name: partner}}
	a.autoGene = a.Selected.Gene
	f.setAnswer(func(op string, payload core.Obj) (any, bool) {
		if op != "analysis_summary" || payload["explore"] != true {
			return nil, false
		}
		x, y := partner, zikvGene
		if len(payload["sample_ids"].([]any)) == 1 {
			x = zikvGene
		}
		return core.Obj{"merged": core.Obj{"records": 13, "genes": []core.Obj{
			{"name": zikvGene, "records": 13}, {"name": partner, "records": 9}},
			"top_pair": core.Obj{"gene1": x, "gene2": y, "records": 9}}}, true
	})
	check := func(key, x, y string) {
		t.Helper()
		a.selectKey(key)
		p.track()
		if p.cm.data != nil || p.summary.records != 0 {
			t.Fatal("previous data visible during scope change")
		}
		settle(a, tt)
		if q := f.mapQuery(); q["gene"] != x || q["gene2"] != y || fmt.Sprint(q["sample_ids"]) != fmt.Sprint(a.SelectionIDs(key)) {
			t.Fatalf("map for %s: %v, want %s × %s", key, q, x, y)
		}
	}
	check(AllSelection, partner, zikvGene)
	check("s:SUB_REP1", zikvGene, zikvGene)
	check("c:SUB", partner, zikvGene)
	p.recordContact(hybridRow{Gene1: zikvGene, Gene2: partner, Start1: 5, Start2: 12})
	check("s:SUB_REP2", zikvGene, partner)
}

func TestRNAPickerRanksSubstringByRecords(t *testing.T) {
	names := make([]string, 50000)
	counts := make(map[string]int64, len(names))
	for i := range names {
		names[i] = fmt.Sprintf("id_RNA_%05d", i)
		counts[names[i]] = int64(i)
	}
	names[0] = "RNA"
	st := rnaPickerState{text: "rnA"}
	got, total := st.matches(names, counts, true)
	if total != len(names) || len(got) != rnaPickerShown || got[0] != "id_RNA_49999" || names[0] != "RNA" {
		t.Fatalf("got %d of %d, first %q", len(got), total, got[0])
	}
	selected := names[0]
	tt := ui.NewTester(func(c *ui.Context) {
		rnaPickerWithCounts(c.Key("test"), &selected, names, counts, "Find RNA", nil).Width(360)
	}, 600, 600)
	mustClick(t, tt, "Find RNA")
	tt.Type("rna_4999")
	mustClick(t, tt, "id_RNA_49999 · 49,999 records")
	if selected != "id_RNA_49999" {
		t.Fatalf("selected %q", selected)
	}
}
