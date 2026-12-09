package views

import (
	"testing"

	"hyb2desktop/core"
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

// A reference picked in the top bar stays, with its RNA, when the samples
// shown have no hybrid on it, also after Data's Explore on a sample:
// Explore says where their reads were mapped and offers the RNA with
// hybrids. Explore used to go back to that RNA by itself, so picking
// another reference seemed to change nothing.
func TestExplorePickedReferenceStays(t *testing.T) {
	a, f, _, tt := openExplore(t)
	const brazil = "ZIKV_Brazilian_MF073357-1_virusRNA"
	f.setAnswer(func(operation string, payload core.Obj) (any, bool) {
		if operation != "analysis_contact_bins" || payload["gene"] != brazil {
			return nil, false
		}
		return core.Obj{"gene": brazil, "gene2": brazil, "bin_size": 100, "requested_bin_size": 100, "measure": payload["measure"],
			"orientation": "both", "fixed_bin": payload["fixed_bin"], "length": 10807, "length2": 10807, "cells": 0, "total": 0,
			"max": 0, "x": []any{}, "y": []any{}, "count": []any{}}, true
	})
	pickBrazil := func() {
		t.Helper()
		if err := tt.Click("ZAFR"); err != nil { // the top bar's reference
			t.Fatal(err)
		}
		tt.Frame()
		if err := tt.Click("ZBRA"); err != nil {
			t.Fatalf("%v: %q", err, tt.Texts())
		}
		settle(a, tt)
	}
	pickBrazil()
	if a.Selected.ReferenceID != "ZBRA" || a.Selected.Gene != brazil {
		t.Fatalf("picked ZBRA, shows %q %q", a.Selected.ReferenceID, a.Selected.Gene)
	}
	note := "SUB · 2 datasets merged has no hybrids on " + brazil + ": their reads were mapped to ZAFR."
	if !tt.HasText(note) {
		t.Fatalf("no note: %q", tt.Texts())
	}
	snapshot(t, tt, "explore-picked-reference")
	if err := tt.Click("Show " + zikvGene); err != nil {
		t.Fatal(err)
	}
	settle(a, tt)
	if a.Selected.ReferenceID != "ZAFR" || a.Selected.Gene != zikvGene || tt.HasText(note) {
		t.Fatalf("shows %q %q: %q", a.Selected.ReferenceID, a.Selected.Gene, tt.Texts())
	}

	// Data's Explore on a sample mapped to ZAFR keeps the ZBRA picked
	pickBrazil()
	a.Navigate("data", nil)
	tt.Frame()
	if err := tt.Click("Explore"); err != nil { // the first sample's, SUB_REP1
		t.Fatal(err)
	}
	settle(a, tt)
	if a.Selected.Key != "s:SUB_REP1" || a.Selected.ReferenceID != "ZBRA" || a.Selected.Gene != brazil ||
		!tt.HasText("SUB_REP1 has no hybrids on "+brazil+": its reads were mapped to ZAFR.") {
		t.Fatalf("explored %q on %q %q: %q", a.Selected.Key, a.Selected.ReferenceID, a.Selected.Gene, tt.Texts())
	}
	snapshot(t, tt, "explore-picked-reference-data")
}
