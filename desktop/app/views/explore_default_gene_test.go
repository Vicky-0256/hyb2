package views

import (
	"testing"

	"hyb2desktop/model"
)

// The top bar's default RNA is the reference's first sequence; when that is
// one without hybrids (a decoy), Explore shows the RNA with the most
// hybrids instead. An RNA the user picked stays, even with no hybrid.
func TestExploreDefaultGeneHasHybrids(t *testing.T) {
	a, _, p, tt := openExplore(t)
	const decoy = "AAA_decoy_RNA"
	ref := &a.Project.References[0]
	ref.Sequences = append([]model.Sequence{{Name: decoy, Length: 500}}, ref.Sequences...)
	a.Selected.Gene = ""
	a.normalizeSelection()
	if a.Selected.Gene != decoy || a.autoGene != decoy {
		t.Fatalf("default %q auto %q", a.Selected.Gene, a.autoGene)
	}
	p.track()
	settle(a, tt)
	if a.Selected.Gene != zikvGene || a.autoGene != zikvGene {
		t.Fatalf("gene %q, want %q", a.Selected.Gene, zikvGene)
	}

	// picked by the user: kept
	if !p.selectGene(decoy) {
		t.Fatal("decoy not selectable")
	}
	settle(a, tt)
	if a.Selected.Gene != decoy {
		t.Fatalf("user's RNA replaced by %q", a.Selected.Gene)
	}
}

// Whose choice the RNA was is saved with it: after a restart a decoy the
// app chose still gives way to the RNA with the most hybrids, and one the
// user picked still stays.
func TestExploreDefaultGeneAfterRestart(t *testing.T) {
	a, f, p, tt := openExplore(t)
	const decoy = "AAA_decoy_RNA"
	ref := &a.Project.References[0]
	ref.Sequences = append([]model.Sequence{{Name: decoy, Length: 500}}, ref.Sequences...)
	restart := func() {
		a.saveUIState() // as every page change does
		// a new process knows only what was saved
		a.Selected, a.autoGene, a.autoKey = Selection{}, "", ""
		a.restoreUIState()
		a.normalizeSelection()
		settle(a, tt)
	}
	// chosen by the app, before Explore was opened
	a.Selected.Gene = ""
	a.normalizeSelection()
	restart()
	if a.Selected.Gene != zikvGene || f.mapQuery()["gene"] != zikvGene {
		t.Fatalf("restored %q, map of %v", a.Selected.Gene, f.mapQuery()["gene"])
	}
	if !p.selectGene(decoy) {
		t.Fatal("decoy not selectable")
	}
	settle(a, tt)
	restart()
	if a.Selected.Gene != decoy {
		t.Fatalf("user's RNA replaced by %q after a restart", a.Selected.Gene)
	}
}
