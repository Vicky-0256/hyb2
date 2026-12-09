package core

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"hyb2desktop/model"
)

// rnacRequest is one request the stand-in for RNAcentral received.
type rnacRequest struct {
	Method, URI, Body string
	Header            http.Header
}

// rnacServer stands in for https://rnacentral.org/api/v1/. It answers
// from testdata/rnacentral (RNAcentral's answers of 2026-12-05, the xrefs
// pages cut to a few entries) and with made-up failures, and it logs every
// request.
type rnacServer struct {
	*httptest.Server
	base string
	mu   sync.Mutex
	log  []rnacRequest
}

func newRNACServer(t *testing.T) *rnacServer {
	t.Helper()
	r := &rnacServer{}
	r.Server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) { r.serve(t, w, req) }))
	r.base = r.URL + "/api/v1/"
	t.Cleanup(r.Close)
	return r
}

// requests is every request received so far.
func (r *rnacServer) requests() []rnacRequest {
	r.mu.Lock()
	defer r.mu.Unlock()
	return slices.Clone(r.log)
}

// uris are the received requests' paths and queries.
func (r *rnacServer) uris() []string {
	var uris []string
	for _, req := range r.requests() {
		uris = append(uris, req.URI)
	}
	return uris
}

// waitFor waits until n requests for uri have arrived.
func (r *rnacServer) waitFor(t *testing.T, uri string, n int) {
	t.Helper()
	for deadline := time.Now().Add(5 * time.Second); ; time.Sleep(5 * time.Millisecond) {
		if got := slices.DeleteFunc(r.uris(), func(u string) bool { return u != uri }); len(got) >= n {
			return
		}
		if time.Now().After(deadline) {
			t.Fatalf("not %d requests for %s: %v", n, uri, r.uris())
		}
	}
}

func (r *rnacServer) serve(t *testing.T, w http.ResponseWriter, req *http.Request) {
	body, _ := io.ReadAll(req.Body)
	r.mu.Lock()
	r.log = append(r.log, rnacRequest{Method: req.Method, URI: req.URL.RequestURI(), Body: string(body), Header: req.Header.Clone()})
	r.mu.Unlock()
	// The client keeps no cookies: none comes back (RequestsCarryOnlyThePublicQuery).
	http.SetCookie(w, &http.Cookie{Name: "csrftoken", Value: "tracked", Path: "/"})
	answer := func(code int, text string) {
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(code)
		_, _ = io.WriteString(w, text)
	}
	recorded := func(name string) string {
		data, err := os.ReadFile(filepath.Join("testdata", "rnacentral", name))
		if err != nil {
			t.Error(err)
		}
		return strings.ReplaceAll(string(data), "{{base}}", r.base)
	}
	xref := func(db, id string) string {
		return `{"database":"` + db + `","accession":{"id":"` + id + `","external_id":"","optional_id":null}}`
	}
	path := strings.TrimPrefix(req.URL.Path, "/api/v1/")
	page := req.URL.Query().Get("page")
	switch path {
	case "":
		answer(http.StatusOK, `{"rna":"`+r.base+`rna"}`)
	case "litsumm/hsa-mir-21":
		answer(http.StatusOK, recorded("litsumm_hsa-mir-21.json"))
	case "litsumm/no-summary":
		answer(http.StatusOK, `{"rna_id":"no-summary","summary":"  ","primary_id":"URS0000000003_9606"}`)
	case "litsumm/evil-url":
		answer(http.StatusOK, `{"rna_id":"evil-url","summary":"A summary.","primary_id":"javascript:alert(1)"}`)
	case "litsumm/weird":
		answer(http.StatusOK, `["a summary in a list"]`)
	case "litsumm/html":
		w.Header().Set("Content-Type", "text/html")
		_, _ = io.WriteString(w, "<html>Sign in to this network</html>")
	case "litsumm/big":
		answer(http.StatusOK, `{"summary":"`+strings.Repeat("a", maxRawText)+`"}`)
	case "litsumm/broken":
		answer(http.StatusServiceUnavailable, `{"detail":"down for maintenance"}`)
	case "litsumm/moved":
		http.Redirect(w, req, r.base+"litsumm/hsa-mir-21", http.StatusMovedPermanently)
	case "litsumm/elsewhere":
		http.Redirect(w, req, "http://elsewhere.example/api/v1/litsumm/hsa-mir-21", http.StatusFound)
	case "litsumm/slow":
		select {
		case <-req.Context().Done():
		case <-time.After(10 * time.Second):
		}
	case "rna/":
		if req.URL.Query().Get("external_id") == "MIMAT0000076" {
			answer(http.StatusOK, recorded("external_id_MIMAT0000076.json"))
			return
		}
		answer(http.StatusOK, `{"next":null,"previous":null,"results":[]}`)
	case "rna/URS000039ED8D/xrefs/9606/":
		if page == "2" {
			answer(http.StatusOK, recorded("xrefs_URS000039ED8D_9606_page2.json"))
			return
		}
		answer(http.StatusOK, recorded("xrefs_URS000039ED8D_9606.json"))
	case "rna/URS000039ED8D/xrefs/10090/":
		answer(http.StatusOK, `{"count":0,"next":null,"previous":null,"results":[]}`)
	case "rna/URS000039ED8D/xrefs/7955/":
		answer(http.StatusInternalServerError, `{"detail":"error"}`)
	case "rna/URS0000000001/xrefs/9606/":
		// next is on another host
		answer(http.StatusOK, `{"next":"http://elsewhere.example/api/v1/rna/URS0000000001/xrefs/9606/?page=2","results":[`+xref("ENA", "A1")+`]}`)
	case "rna/URS0000000002/xrefs/9606/":
		// next is another list
		answer(http.StatusOK, `{"next":"`+r.base+`rna/URS0000000009/xrefs/9606/?page=2","results":[`+xref("ENA", "B1")+`]}`)
	case "rna/URS0000000003/xrefs/9606/":
		// pages without end
		n, _ := strconv.Atoi(page)
		n = max(n, 1)
		answer(http.StatusOK, fmt.Sprintf(`{"next":"%srna/URS0000000003/xrefs/9606/?page=%d","results":[%s]}`, r.base, n+1,
			xref("ENA", fmt.Sprint("C", n))))
	default:
		answer(http.StatusNotFound, `{"detail":"Not found."}`)
	}
}

type evidenceFixture struct {
	s       *Service
	prefs   string
	project string
	rnac    *rnacServer
}

// evidenceService is a Service whose lookups go to a local stand-in for
// RNAcentral (rnacServer), with the given timeout and no pause between
// requests.
func evidenceService(t *testing.T, timeout time.Duration, enabled bool) *evidenceFixture {
	t.Helper()
	prefs := filepath.Join(t.TempDir(), "config", PrefsFileName)
	rnac := newRNACServer(t)
	s := NewService(nil, ServiceOptions{PreferencesPath: prefs})
	s.evidence.base, s.evidence.client = rnac.base, newRNAcentralClient(rnac.base)
	s.evidence.timeout, s.evidence.gap = timeout, 0
	t.Cleanup(s.Shutdown)
	if enabled {
		if _, err := s.SetPreferences(Obj{"external_lookup": true}); err != nil {
			t.Fatal(err)
		}
	}
	project := tempProject(t)
	if err := os.WriteFile(filepath.Join(project, "project.json"), []byte(`{"project_id":"proj-123"}`), 0o644); err != nil {
		t.Fatal(err)
	}
	return &evidenceFixture{s: s, prefs: prefs, project: project, rnac: rnac}
}

func TestExternalLookupPreference(t *testing.T) {
	path := filepath.Join(t.TempDir(), PrefsFileName)
	if LoadExternalLookup(path) || DescribePreferences(path)["external_lookup"] != false {
		t.Fatal("external_lookup must default to false")
	}
	defaults, _ := DescribePreferences(path)["defaults"].(map[string]any)
	if defaults["external_lookup"] != false {
		t.Fatalf("defaults %v", defaults)
	}
	if _, err := ApplyPreferences(path, Obj{"external_lookup": true}); err != nil || !LoadExternalLookup(path) {
		t.Fatalf("enable: %v", err)
	}
	if DescribePreferences(path)["external_lookup"] != true {
		t.Fatal("described value not updated")
	}
	for _, bad := range []any{"yes", 1.0, Obj{}} {
		if _, err := ApplyPreferences(path, Obj{"external_lookup": bad}); err == nil {
			t.Fatalf("accepted %v", bad)
		}
	}
	if !LoadExternalLookup(path) {
		t.Fatal("rejected patch changed the file")
	}
	if _, err := ApplyPreferences(path, Obj{"external_lookup": nil}); err != nil || LoadExternalLookup(path) {
		t.Fatalf("null must reset to false: %v", err)
	}
}

func TestEvidenceRefusedWhileLookupOff(t *testing.T) {
	f := evidenceService(t, 10*time.Second, false)
	s := f.s
	if _, err := s.EvidenceStatus(true); !errors.Is(err, ErrExternalLookupOff) {
		t.Fatalf("status: %v", err)
	}
	if _, err := s.DescribeRNA(f.project, "hsa-mir-21", "9606", true, false); !errors.Is(err, ErrExternalLookupOff) {
		t.Fatalf("describe: %v", err)
	}
	if _, err := s.DescribeRNA(f.project, "hsa-mir-21", "9606", false, false); !errors.Is(err, ErrExternalLookupOff) {
		t.Fatalf("unconfirmed describe: %v", err)
	}
	if _, err := s.MapRNAID("hsa-mir-21", "9606"); !errors.Is(err, ErrExternalLookupOff) {
		t.Fatalf("map: %v", err)
	}
	card := model.EvidenceCard{EvidenceID: "ev-0123456789abcdef", SourceTool: ToolDescribe, QueryIdentifier: "x", Status: model.EvidenceSuccess}
	if _, err := s.AttachEvidence(f.project, card, model.EvidenceBinding{}); !errors.Is(err, ErrExternalLookupOff) {
		t.Fatalf("attach: %v", err)
	}
	if got := f.rnac.uris(); len(got) != 0 {
		t.Fatalf("RNAcentral was asked while lookups are off: %v", got)
	}
	// Local cards stay manageable with lookups off.
	if cards, err := s.ListEvidence(f.project); err != nil || len(cards) != 0 {
		t.Fatalf("list: %v %v", cards, err)
	}
}

func TestEvidenceValidation(t *testing.T) {
	for _, ok := range []string{"hsa-mir-21", "URS000075D341_9606", "KX377335.1", "ENSG00000284190", "a:b|c"} {
		if err := ValidateRNAID(ok); err != nil {
			t.Fatalf("%q refused: %v", ok, err)
		}
	}
	for _, bad := range []string{"", " ", "-x", "a b", "x;rm", "a/b", "../etc", "é", strings.Repeat("a", 101), "a\nb"} {
		if ValidateRNAID(bad) == nil {
			t.Fatalf("%q accepted", bad)
		}
	}
	for _, ok := range []string{"9606", "10090", "Homo sapiens", "Mus musculus", "E. coli"} {
		if err := ValidateTaxon(ok); err != nil {
			t.Fatalf("taxon %q refused: %v", ok, err)
		}
	}
	for _, bad := range []string{"", "96 06x;", "12345678901", "<script>", strings.Repeat("a", 65), "9606\n"} {
		if ValidateTaxon(bad) == nil {
			t.Fatalf("taxon %q accepted", bad)
		}
	}
	f := evidenceService(t, 10*time.Second, true)
	if _, err := f.s.DescribeRNA(f.project, "a b", "9606", true, false); err == nil {
		t.Fatal("bad identifier accepted")
	}
	if _, err := f.s.DescribeRNA(f.project, "hsa-mir-21", "9606;", true, false); err == nil {
		t.Fatal("bad taxon accepted")
	}
	if _, err := f.s.MapRNAID("hsa-mir-21", ""); err == nil {
		t.Fatal("map without taxon accepted")
	}
	// A summary takes a species name; a check needs the taxonomy id.
	if _, err := f.s.MapRNAID("MIMAT0000076", "Homo sapiens"); err == nil || !strings.Contains(err.Error(), "NCBI taxonomy id") {
		t.Fatalf("map with a species name: %v", err)
	}
	if got := f.rnac.uris(); len(got) != 0 {
		t.Fatalf("RNAcentral was asked for a refused lookup: %v", got)
	}
}

func TestEvidenceUnconfirmedNeedsNoNetwork(t *testing.T) {
	f := evidenceService(t, 10*time.Second, true)
	card, err := f.s.DescribeRNA(f.project, "hsa-mir-21", "9606", false, false)
	if err != nil {
		t.Fatal(err)
	}
	if card.Status != model.EvidenceIdentityUnconfirmed || card.Text() != "" || ValidateEvidenceID(card.EvidenceID) != nil ||
		card.QueryIdentifier != "hsa-mir-21" || card.TaxonText() != "9606" || card.IdentityConfirmation != "unconfirmed" {
		t.Fatalf("card %+v", card)
	}
	if got := f.rnac.uris(); len(got) != 0 {
		t.Fatalf("an unconfirmed identity reached RNAcentral: %v", got)
	}
}

// TestEvidenceTimeoutAndCancel: a lookup ends at its timeout or at once
// on Cancel, as a card that says so and cannot be saved; the next lookup
// is not held up.
func TestEvidenceTimeoutAndCancel(t *testing.T) {
	f := evidenceService(t, 300*time.Millisecond, true)
	s := f.s
	card, err := s.DescribeRNA(f.project, "slow", "9606", true, false)
	if err != nil || card.Status != model.EvidenceTimeout || card.Text() != "" || card.RetrievedAt != nil || card.Saveable() ||
		card.StatusDetail == nil || *card.StatusDetail != "no answer within 0.3 s" {
		t.Fatalf("timeout: %v %+v", err, card)
	}
	if c, err := s.DescribeRNA(f.project, "hsa-mir-21", "9606", true, false); err != nil || c.Status != model.EvidenceSuccess {
		t.Fatalf("after the timeout: %v %+v", err, c)
	}

	s.evidence.timeout = 20 * time.Second
	done := make(chan model.EvidenceCard, 1)
	go func() {
		c, _ := s.DescribeRNA(f.project, "slow", "9606", true, false)
		done <- c
	}()
	f.rnac.waitFor(t, "/api/v1/litsumm/slow", 2)
	start := time.Now()
	s.CancelEvidence()
	select {
	case c := <-done:
		if c.Status != model.EvidenceCancelled || c.Text() != "" || c.Saveable() {
			t.Fatalf("cancel: %+v", c)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("cancel did not end the lookup")
	}
	if time.Since(start) > 2*time.Second {
		t.Fatal("cancel was slow")
	}
	if c, err := s.DescribeRNA(f.project, "hsa-mir-21", "9606", true, true); err != nil || c.Status != model.EvidenceSuccess {
		t.Fatalf("after cancel: %v %+v", err, c)
	}
	// Cancel with nothing running is harmless.
	s.CancelEvidence()
	// Nothing is asked once the app is quitting.
	s.Shutdown()
	if _, err := s.DescribeRNA(f.project, "hsa-mir-155", "9606", true, false); err == nil {
		t.Fatal("a lookup ran after Shutdown")
	}
	if slices.Contains(f.rnac.uris(), "/api/v1/litsumm/hsa-mir-155") {
		t.Fatal("RNAcentral was asked after Shutdown")
	}
}

// Turning lookups off also stops a lookup that was waiting for its turn
// behind the running one: it must not ask RNAcentral afterwards.
func TestEvidenceLookupOffStopsWaitingCall(t *testing.T) {
	f := evidenceService(t, 30*time.Second, true)
	s := f.s
	slow := make(chan error, 1)
	go func() {
		_, err := s.DescribeRNA(f.project, "slow", "9606", true, false)
		slow <- err
	}()
	f.rnac.waitFor(t, "/api/v1/litsumm/slow", 1)
	waiting := make(chan error, 1)
	go func() {
		_, err := s.DescribeRNA(f.project, "hsa-mir-21", "9606", true, false)
		waiting <- err
	}()
	time.Sleep(300 * time.Millisecond)
	if _, err := s.SetPreferences(Obj{"external_lookup": false}); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-slow:
		// cancelled in flight by the preference: lookups are off, not
		// "cancelled by the user"
		if !errors.Is(err, ErrExternalLookupOff) {
			t.Fatalf("running lookup: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("turning lookups off did not end the running lookup")
	}
	select {
	case err := <-waiting:
		if !errors.Is(err, ErrExternalLookupOff) {
			t.Fatalf("waiting lookup: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("the waiting lookup did not end")
	}
	if slices.Contains(f.rnac.uris(), "/api/v1/litsumm/hsa-mir-21") {
		t.Fatal("RNAcentral was asked after lookups were turned off")
	}
}

// TestEvidenceCacheAndForce: a summary answer (found, missing or not
// found) is kept in memory for summaryCacheTTL and reused unless force or
// Clear cache; a failure is not kept.
func TestEvidenceCacheAndForce(t *testing.T) {
	f := evidenceService(t, 20*time.Second, true)
	s := f.s
	asked := func(uri string) int {
		n := 0
		for _, got := range f.rnac.uris() {
			if got == uri {
				n++
			}
		}
		return n
	}
	const summary = "/api/v1/litsumm/hsa-mir-21"
	first, err := s.DescribeRNA(f.project, "hsa-mir-21", "9606", true, false)
	if err != nil {
		t.Fatal(err)
	}
	again, err := s.DescribeRNA(f.project, "hsa-mir-21", "", true, false)
	if err != nil || asked(summary) != 1 {
		t.Fatalf("asked %d times: %v", asked(summary), err)
	}
	// A kept answer is a new card with the answer's retrieval time.
	if again.EvidenceID == first.EvidenceID || again.Text() != first.Text() || again.RawText != first.RawText ||
		again.RetrievedAt == nil || *again.RetrievedAt != *first.RetrievedAt || again.Status != model.EvidenceSuccess {
		t.Fatalf("kept answer: %+v", again)
	}
	for id, times := range map[string]int{"KX377335": 1, "no-summary": 1, "broken": 2} {
		for range 2 {
			if _, err := s.DescribeRNA(f.project, id, "", true, false); err != nil {
				t.Fatal(err)
			}
		}
		if got := asked("/api/v1/litsumm/" + id); got != times {
			t.Fatalf("%s asked %d times, want %d", id, got, times)
		}
	}
	if _, err := s.DescribeRNA(f.project, "hsa-mir-21", "9606", true, true); err != nil || asked(summary) != 2 {
		t.Fatalf("force asked %d times: %v", asked(summary), err)
	}
	if err := s.ClearEvidenceCache(); err != nil {
		t.Fatal(err)
	}
	if _, err := s.DescribeRNA(f.project, "hsa-mir-21", "9606", true, false); err != nil || asked(summary) != 3 {
		t.Fatalf("after Clear cache asked %d times: %v", asked(summary), err)
	}
	later := time.Now().UTC().Add(summaryCacheTTL + time.Hour)
	s.evidence.now = func() time.Time { return later }
	if _, err := s.DescribeRNA(f.project, "hsa-mir-21", "9606", true, false); err != nil || asked(summary) != 4 {
		t.Fatalf("an answer older than the cache's lifetime was reused: asked %d times, %v", asked(summary), err)
	}
}

func sha256Hex(text string) string {
	sum := sha256.Sum256([]byte(text))
	return hex.EncodeToString(sum[:])
}

func TestEvidenceAttachListUpdateDelete(t *testing.T) {
	f := evidenceService(t, 20*time.Second, true)
	s := f.s
	card, err := s.DescribeRNA(f.project, "hsa-mir-21", "9606", true, false)
	if err != nil {
		t.Fatal(err)
	}
	dbn := "((((....))))..((...))"
	binding := model.EvidenceBinding{StructureID: "structure-1", Record: "all", ResultDigest: model.EvidenceDigest(dbn),
		ProjectID: "forged", AttachedAt: "1999-01-01T00:00:00Z", IncludeInReport: false}
	saved, err := s.AttachEvidence(f.project, card, binding)
	if err != nil {
		t.Fatal(err)
	}
	b := saved.Binding
	if b == nil || b.ProjectID != "proj-123" || b.AttachedAt == "1999-01-01T00:00:00Z" || b.StructureID != "structure-1" {
		t.Fatalf("binding %+v", b)
	}
	if b.ResultDigest != "sha256:"+sha256Hex(dbn) {
		t.Fatalf("digest %s", b.ResultDigest)
	}
	dir := filepath.Join(f.project, "evidence")
	raw, err := os.ReadFile(filepath.Join(dir, card.EvidenceID+".raw.txt"))
	if err != nil || string(raw) != card.RawText || saved.RawResponseLocalRef == nil || *saved.RawResponseLocalRef != "evidence/"+card.EvidenceID+".raw.txt" {
		t.Fatalf("raw text: %v %q %v", err, raw, saved.RawResponseLocalRef)
	}
	stored, err := os.ReadFile(filepath.Join(dir, card.EvidenceID+".json"))
	if err != nil || strings.Contains(string(stored), "raw_text") || strings.Contains(string(stored), f.project) {
		t.Fatalf("stored card: %v %s", err, stored)
	}
	if _, err := s.AttachEvidence(f.project, card, binding); err == nil {
		t.Fatal("saved twice")
	}

	// A second card bound to another structure.
	other, _ := s.DescribeRNA(f.project, "KX377335", "", true, false)
	if _, err := s.AttachEvidence(f.project, other, model.EvidenceBinding{StructureID: "structure-2", Record: "3170-6229",
		ResultDigest: model.EvidenceDigest("..")}); err != nil {
		t.Fatal(err)
	}
	cards, err := s.ListEvidence(f.project)
	if err != nil || len(cards) != 2 {
		t.Fatalf("list: %v %d", err, len(cards))
	}
	relations := map[string]string{}
	for _, c := range cards {
		relations[c.QueryIdentifier] = model.EvidenceRelation(c, "structure-1", "all", model.EvidenceDigest(dbn))
	}
	if relations["hsa-mir-21"] != model.RelationCurrent || relations["KX377335"] != model.RelationOther {
		t.Fatalf("relations %v", relations)
	}
	// The same structure with a changed result is another result too.
	if model.EvidenceRelation(saved, "structure-1", "all", model.EvidenceDigest(dbn+".")) != model.RelationOther ||
		model.EvidenceRelation(saved, "structure-1", "3170-6229", model.EvidenceDigest(dbn)) != model.RelationOther ||
		model.EvidenceRelation(card, "structure-1", "all", "") != model.RelationUnbound {
		t.Fatal("changed result or record treated as current")
	}

	updated, err := s.UpdateEvidence(f.project, card.EvidenceID, model.EvidenceUpdate{IncludeInReport: true})
	if err != nil || !updated.InReport() || updated.Review.State != model.ReviewUnreviewed {
		t.Fatalf("include: %v %+v", err, updated)
	}
	updated, err = s.UpdateEvidence(f.project, card.EvidenceID, model.EvidenceUpdate{IncludeInReport: true,
		Review: &model.EvidenceReviewUpdate{State: model.ReviewReviewed, Note: " checked against PMC5549916 "}})
	if err != nil || updated.Review.State != model.ReviewReviewed || updated.Review.At == nil || updated.Review.Note == nil ||
		*updated.Review.Note != "checked against PMC5549916" {
		t.Fatalf("review: %v %+v", err, updated.Review)
	}
	if _, err := s.UpdateEvidence(f.project, card.EvidenceID, model.EvidenceUpdate{Review: &model.EvidenceReviewUpdate{State: "verified"}}); err == nil {
		t.Fatal("unknown review state accepted")
	}
	reread, _ := s.ListEvidence(f.project)
	for _, c := range reread {
		if c.EvidenceID == card.EvidenceID && (!c.InReport() || c.Review.State != model.ReviewReviewed) {
			t.Fatalf("update not stored: %+v", c)
		}
	}

	if err := s.DeleteEvidence(f.project, card.EvidenceID); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(dir, card.EvidenceID+".raw.txt")); !os.IsNotExist(err) {
		t.Fatal("raw text left behind")
	}
	if cards, _ := s.ListEvidence(f.project); len(cards) != 1 {
		t.Fatalf("after delete: %d", len(cards))
	}
	if err := s.DeleteEvidence(f.project, card.EvidenceID); err == nil {
		t.Fatal("deleted twice")
	}
}

func TestEvidenceStorageSafety(t *testing.T) {
	f := evidenceService(t, 20*time.Second, true)
	s := f.s
	card, err := s.DescribeRNA(f.project, "hsa-mir-21", "9606", true, false)
	if err != nil {
		t.Fatal(err)
	}
	good := model.EvidenceBinding{StructureID: "structure-1", Record: "all", ResultDigest: model.EvidenceDigest("()")}
	for _, b := range []model.EvidenceBinding{
		{StructureID: "../x", Record: "all", ResultDigest: good.ResultDigest},
		{StructureID: "structure-1", Record: "everything", ResultDigest: good.ResultDigest},
		{StructureID: "structure-1", Record: "all", ResultDigest: "md5:abc"},
	} {
		if _, err := s.AttachEvidence(f.project, card, b); err == nil {
			t.Fatalf("binding %+v accepted", b)
		}
	}
	forged := card
	forged.EvidenceID = "ev-../../escape"
	if _, err := s.AttachEvidence(f.project, forged, good); err == nil {
		t.Fatal("path-like evidence id accepted")
	}
	for _, status := range []string{model.EvidenceTimeout, model.EvidenceCancelled, model.EvidenceIdentityUnconfirmed, model.EvidenceUpstreamError} {
		failed := card
		failed.Status = status
		if _, err := s.AttachEvidence(f.project, failed, good); err == nil {
			t.Fatalf("%s card saved", status)
		}
	}
	if _, err := s.AttachEvidence(t.TempDir(), card, good); err == nil {
		t.Fatal("saved into a folder that is not a project")
	}
	for _, id := range []string{"../project", "ev-xyz", "ev-0123456789abcdef/../../x"} {
		if _, err := s.UpdateEvidence(f.project, id, model.EvidenceUpdate{}); err == nil {
			t.Fatalf("update %q accepted", id)
		}
		if err := s.DeleteEvidence(f.project, id); err == nil {
			t.Fatalf("delete %q accepted", id)
		}
	}
	// A symlinked evidence directory is refused.
	outside := t.TempDir()
	if err := os.Symlink(outside, filepath.Join(f.project, "evidence")); err != nil {
		t.Skip("symlinks unavailable:", err)
	}
	if _, err := s.AttachEvidence(f.project, card, good); err == nil {
		t.Fatal("saved through a symlinked evidence directory")
	}
	if _, err := s.ListEvidence(f.project); err == nil {
		t.Fatal("listed through a symlinked evidence directory")
	}
	if entries, _ := os.ReadDir(outside); len(entries) != 0 {
		t.Fatal("wrote outside the project")
	}
}

func TestEvidenceListSkipsForeignFiles(t *testing.T) {
	f := evidenceService(t, 20*time.Second, true)
	dir := filepath.Join(f.project, "evidence")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	_ = os.WriteFile(filepath.Join(dir, "notes.json"), []byte(`{}`), 0o644)
	_ = os.WriteFile(filepath.Join(dir, "ev-0123456789abcdef.json"), []byte(`{"evidence_id":"ev-fedcba9876543210"}`), 0o644)
	_ = os.WriteFile(filepath.Join(dir, "ev-00112233445566778899.json"), []byte(`not json`), 0o644)
	if cards, err := f.s.ListEvidence(f.project); err != nil || len(cards) != 0 {
		t.Fatalf("list %v %v", cards, err)
	}
}
