package views

import (
	"fmt"
	"slices"
	"strings"
	"testing"

	"github.com/egoist/mygo/ui"
	"hyb2desktop/core"
	"hyb2desktop/model"
)

func TestStructurePickerEvidence(t *testing.T) {
	a, f := openCS(t)
	r := model.Reference{ID: "ref", Label: "Transcriptome", Sequences: []model.Sequence{{Name: "Alpha", Length: 100}, {Name: "Beta", Length: 200}, {Name: "Gamma", Length: 300}}}
	a.Project.References = []model.Reference{r}
	a.Project.Samples = []model.Sample{{ID: "one", ReferenceID: r.ID, Ready: true}, {ID: "two", ReferenceID: r.ID, Ready: true}}
	a.Project.Conditions = nil
	a.Selected = Selection{ReferenceID: r.ID, Gene: "Alpha", Key: "s:one"}
	f.ops["list_structures"] = core.Obj{"structures": []any{}}
	f.ops["list_samples"] = core.Obj{"samples": a.Project.Samples, "references": a.Project.References}
	matching := func(name string) core.Obj {
		return core.Obj{"references": []any{core.Obj{"reference_id": r.ID, "rnas": []any{core.Obj{"name": name, "match": name}}}}}
	}
	f.queries["analysis_reference_matching"] = matching("Alpha")
	tt := ui.NewTester(a.View, 1280, 1150)
	a.Navigate("structure", nil)
	csSettle(a, tt)
	p := a.PageFor("structure").(*structurePage)
	if pl := p.plan(); len(pl.problems) != 0 || !slices.Equal(pl.req.SampleIDs, []string{"one"}) {
		t.Fatalf("guided: %+v", pl)
	}
	mustClick(t, tt, "RNA to fold")
	mustHave(t, tt, "Alpha · 100 nt · HYB", "Beta · 200 nt · Reference only", "Gamma · 300 nt · Reference only")
	snapshot(t, tt, "structure-picker-evidence")
	mustClick(t, tt, "Beta · 200 nt · Reference only")
	tt.Frame()
	if pl := p.plan(); !strings.Contains(strings.Join(pl.problems, " "), "No HYB evidence") {
		t.Fatalf("reference-only guided: %+v", pl)
	}
	mustClick(t, tt, "Sequence only")
	tt.Frame()
	if pl := p.plan(); len(pl.problems) != 0 || *pl.req.GeneID != "Beta" || *pl.req.Engine != engineVienna {
		t.Fatalf("sequence only: %+v", pl)
	}
	f.queries["analysis_reference_matching"] = matching("Beta")
	p.pinSamples([]string{"two"})
	csSettle(a, tt)
	mustClick(t, tt, "RNA to fold")
	mustHave(t, tt, "Alpha · 100 nt · Reference only", "Beta · 200 nt · HYB")
	tt.Key(0, ui.KeyEscape)
	p.setSteps(true, true)
	p.region1, p.region2 = "1-25", "26-50"
	tt.Frame()
	mustClick(t, tt, "Region 2 RNA")
	mustClick(t, tt, "Alpha · 100 nt · Reference only")
	tt.Frame()
	if pl := p.plan(); !strings.Contains(strings.Join(pl.problems, " "), "No HYB evidence for Region 2") {
		t.Fatalf("reference-only second RNA: %+v", pl)
	}
	mustClick(t, tt, "Sequence only")
	tt.Frame()
	if pl := p.plan(); len(pl.problems) != 0 || len(pl.req.Regions) != 2 || pl.req.Regions[1].GeneID != "Alpha" || *pl.req.Engine != engineVienna {
		t.Fatalf("sequence-only cofold: %+v", pl)
	}
}

func TestStructurePickerLiteralFASTA(t *testing.T) {
	a, base := openCS(t)
	r := model.Reference{ID: "ref", Sequences: []model.Sequence{{Name: "A", Length: 40}, {Name: "B", Length: 60}},
		RNASequences: []model.Sequence{{Name: "A", Length: 60}}, Matches: map[string]string{"A": "B", "B": ""}}
	a.Project.References = []model.Reference{r}
	a.Project.Samples, a.Project.Conditions = nil, nil
	a.Selected = Selection{ReferenceID: r.ID, Gene: "A"}
	base.ops["list_structures"] = core.Obj{"structures": []any{}}
	base.ops["list_samples"] = core.Obj{"samples": []any{}, "references": a.Project.References}
	a.B = &stIdentityFake{csFake: base, sequences: map[string]map[string]string{r.ID: {
		stFASTAPrefix + "A": strings.Repeat("G", 40), stFASTAPrefix + "B": strings.Repeat("C", 60),
	}}}
	tt := ui.NewTester(a.View, 1280, 1300)
	a.Navigate("structure", nil)
	csSettle(a, tt)
	p := a.PageFor("structure").(*structurePage)
	mustClick(t, tt, "Sequence only")
	tt.Frame()
	if pl := p.plan(); pl.gene != "B" || pl.length != 60 {
		t.Fatalf("mapped alias: %+v", pl)
	}
	mustClick(t, tt, "RNA to fold")
	mustHave(t, tt, "A · 60 nt → B · Reference only", "A · 40 nt · FASTA · Reference only", "B · 60 nt · Reference only")
	snapshot(t, tt, "structure-picker-fasta-identity")
	mustClick(t, tt, "A · 40 nt · FASTA · Reference only")
	p.setSteps(false, true)
	p.region1, p.region2, p.setup.previewOpen = "1-20", "41-60", true
	tt.Frame()
	mustClick(t, tt, "Region 2 RNA")
	mustClick(t, tt, "B · 60 nt · Reference only")
	csSettle(a, tt)
	pl := p.plan()
	parts, _, loading, problem := p.prepared(pl, true)
	if len(pl.problems) != 0 || *pl.req.GeneID != "A" || pl.length != 40 || pl.req.Regions[0].GeneID != "A" || pl.req.Regions[1].GeneID != "B" ||
		loading || problem != "" || len(parts) != 1 || parts[0].seq != strings.Repeat("G", 20)+strings.Repeat("C", 20) {
		t.Fatalf("literal FASTA fold: %+v, preview %v, loading %t, error %q", pl, parts, loading, problem)
	}
}

func TestStructurePickerWithoutSamples(t *testing.T) {
	a, f := openCS(t)
	seqs := make([]model.Sequence, 50000)
	for i := range seqs {
		seqs[i] = model.Sequence{Name: fmt.Sprintf("RNA_%05d", i), Length: 100}
	}
	r := model.Reference{ID: "ref", Label: "Transcriptome", Sequences: seqs}
	a.Project.References = []model.Reference{r}
	a.Project.Samples, a.Project.Conditions = nil, nil
	a.Selected = Selection{ReferenceID: r.ID, Gene: seqs[0].Name}
	f.ops["list_structures"] = core.Obj{"structures": []any{}}
	f.ops["list_samples"] = core.Obj{"samples": []any{}, "references": a.Project.References}
	tt := ui.NewTester(a.View, 1280, 1150)
	a.Navigate("structure", nil)
	csSettle(a, tt)
	p := a.PageFor("structure").(*structurePage)
	mustClick(t, tt, "Sequence only")
	tt.Frame()
	mustClick(t, tt, "RNA to fold")
	mustHave(t, tt, "49,800 more. Type part of a name to find it.")
	tt.Type("49999")
	mustHave(t, tt, "RNA_49999 · 100 nt · Reference only")
	snapshot(t, tt, "structure-picker-50000")
	tt.Key(0, ui.KeyEnter)
	tt.Frame()
	if pl := p.plan(); len(pl.problems) != 0 || pl.gene != "RNA_49999" || pl.evidence != "" || len(pl.ids) != 0 {
		t.Fatalf("without samples: %+v", pl)
	}
	snapshot(t, tt, "structure-picker-no-samples")
	mustClick(t, tt, "Run fold")
	csSettle(a, tt)
	got := f.startedKinds()
	if len(got) != 1 || *got[0].GeneID != "RNA_49999" || len(got[0].SampleIDs) != 0 || got[0].Parameters.(map[string]any)["reference_id"] != r.ID {
		t.Fatalf("task: %+v", got)
	}
}
