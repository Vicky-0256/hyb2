//go:build e2e

package main

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"hyb2desktop/core"
	"hyb2desktop/model"
)

// TestEvidenceLive goes Go service -> RNAcentral's REST API at
// rnacentral.org with public ids only (GET requests, EVIDENCE.md).
//
//	HYB2_EVIDENCE_LIVE=1 CGO_ENABLED=0 go test -tags e2e -run TestEvidenceLive -v .
func TestEvidenceLive(t *testing.T) {
	if os.Getenv("HYB2_EVIDENCE_LIVE") == "" {
		t.Skip("HYB2_EVIDENCE_LIVE is not set (makes real requests to rnacentral.org)")
	}
	prefs := filepath.Join(t.TempDir(), "preferences.json")
	service := core.NewService(nil, core.ServiceOptions{PreferencesPath: prefs})
	defer service.Shutdown()

	if _, err := service.DescribeRNA("", "hsa-mir-21", "9606", true, false); err == nil {
		t.Fatal("a lookup ran with external_lookup off")
	}
	if _, err := service.SetPreferences(core.Obj{"external_lookup": true}); err != nil {
		t.Fatal(err)
	}
	status, err := service.EvidenceStatus(true)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("status %+v", status)
	if !status.Connected {
		t.Fatalf("status %+v", status)
	}

	// Evidence needs only the project's manifest, not the Python runtime.
	project := filepath.Join(t.TempDir(), "p.hyb2proj")
	if err := os.MkdirAll(project, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(project, "project.json"), []byte(`{"project_id":"live"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	card, err := service.DescribeRNA(project, "hsa-mir-21", "9606", true, false)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("hsa-mir-21: %s %s, %d chars, ids %v, %s", card.Status, card.ContentKind, len(deref(card.DisplayText)),
		card.SourceIdentifiers, deref(card.SourceURL))
	if card.Status != "success" || card.ContentKind != "external_ai_summary" || len(card.SourceIdentifiers) == 0 ||
		!strings.HasPrefix(deref(card.SourceURL), "https://rnacentral.org/rna/URS") {
		t.Fatalf("card %+v", card)
	}
	missing, err := service.DescribeRNA(project, "KX377335", "", true, false)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("KX377335: %s (%v)", missing.Status, deref(missing.StatusDetail))
	if missing.Status != "not_found_or_no_summary" || missing.DisplayText != nil {
		t.Fatalf("card %+v", missing)
	}
	unconfirmed, _ := service.DescribeRNA(project, "hsa-mir-21", "9606", false, false)
	if unconfirmed.Status != "identity_unconfirmed" {
		t.Fatalf("unconfirmed %+v", unconfirmed)
	}
	mapped, err := service.MapRNAID("MIMAT0000076", "9606")
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("MIMAT0000076 in 9606: %s %s, %s", mapped.Status, mapped.ContentKind, deref(mapped.SourceURL))
	if mapped.Status != "success" || mapped.ContentKind != "database_metadata" ||
		!strings.HasPrefix(deref(mapped.SourceURL), "https://rnacentral.org/rna/URS") {
		t.Fatalf("mapped %+v", mapped)
	}
	saved, err := service.AttachEvidence(project, card, model.EvidenceBinding{StructureID: "s1", Record: "all",
		ResultDigest: model.EvidenceDigest("((..))"), IncludeInReport: true})
	if err != nil {
		t.Fatal(err)
	}
	listed, err := service.ListEvidence(project)
	if err != nil || len(listed) != 1 || listed[0].EvidenceID != saved.EvidenceID {
		t.Fatalf("listed %v %v", listed, err)
	}
	if _, err := os.Stat(filepath.Join(project, "evidence", saved.EvidenceID+".raw.txt")); err != nil {
		t.Fatalf("raw text not saved: %v", err)
	}
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}
