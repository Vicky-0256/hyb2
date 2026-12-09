package core

// RNAcentral's REST API (desktop/spec/EVIDENCE.md): the requests Related
// research sends and how their answers become card statuses. GET only, to
// https://rnacentral.org/api/v1/ and nowhere else.

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"hyb2desktop/model"
)

// rnacentralAPI is the root of every request.
const rnacentralAPI = "https://rnacentral.org/api/v1/"

const (
	// evidenceRequestGap keeps at most two requests a second.
	evidenceRequestGap = 500 * time.Millisecond
	// maxXrefPages bounds the cross-reference pages one check reads.
	maxXrefPages = 5
	// summaryCacheTTL bounds how long a summary answer is reused.
	summaryCacheTTL = 7 * 24 * time.Hour
)

var (
	errOffSite  = errors.New("RNAcentral redirected the request away from its API")
	errTooLarge = fmt.Errorf("the answer is larger than %d KiB", maxRawText>>10)

	ursPattern   = regexp.MustCompile(`^URS[0-9A-F]{10}$`)
	ursIDPattern = regexp.MustCompile(`^(URS[0-9A-F]{10})(?:_([0-9]{1,10}))?$`)
	pmcPattern   = regexp.MustCompile(`\bPMC\d{3,10}\b`)
	pmidPattern  = regexp.MustCompile(`\bPMID:?\s*(\d{1,9})\b`)
	doiPattern   = regexp.MustCompile(`\b(10\.\d{4,9}/[^\s"'<>\]\[(){},;]+)`)
)

// mappingPriority is the order in which a check picks the canonical id
// (rnacentral-mcp-server 0.1.1, mapping.py).
var mappingPriority = []string{"HGNC", "miRBase", "Ensembl", "Rfam", "NCBI Gene", "GtRNAdb", "NONCODE"}

// rnacAnswer is the outcome of one lookup: the card's status and text, and
// RNAcentral's raw answer with the time it arrived ("" when none did).
type rnacAnswer struct {
	status, detail string
	text, url      string
	raw, retrieved string
}

// rnacXref is the part of a cross-reference that a check uses.
type rnacXref struct {
	Database  string `json:"database"`
	Accession struct {
		ID         string `json:"id"`
		ExternalID string `json:"external_id"`
		OptionalID string `json:"optional_id"`
	} `json:"accession"`
}

// newRNAcentralClient is the lookups' HTTP client: the proxy settings of
// the environment, the system's certificates, no cookies, and redirects
// only within base (at most 3).
func newRNAcentralClient(base string) *http.Client {
	return &http.Client{
		Transport: http.DefaultTransport.(*http.Transport).Clone(),
		CheckRedirect: func(req *http.Request, via []*http.Request) error {
			if len(via) > 3 || !strings.HasPrefix(req.URL.String(), base) {
				return errOffSite
			}
			return nil
		},
	}
}

// pace keeps evidenceRequestGap between the starts of two requests. Only
// lookups call it, one at a time (callMu).
func (e *EvidenceService) pace(ctx context.Context) error {
	if wait := e.gap - time.Since(e.last); !e.last.IsZero() && wait > 0 {
		timer := time.NewTimer(wait)
		defer timer.Stop()
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-timer.C:
		}
	}
	e.last = time.Now()
	return nil
}

// get sends one GET with no body and reads at most maxRawText bytes of
// the answer.
func (e *EvidenceService) get(ctx context.Context, target string) (int, string, error) {
	if err := e.pace(ctx); err != nil {
		return 0, "", err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return 0, "", err
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "HYB2-Desktop/"+AppVersion)
	resp, err := e.client.Do(req)
	if err != nil {
		return 0, "", err
	}
	defer resp.Body.Close()
	body, err := io.ReadAll(io.LimitReader(resp.Body, maxRawText+1))
	if err != nil {
		return 0, "", err
	}
	if len(body) > maxRawText {
		return 0, "", errTooLarge
	}
	return resp.StatusCode, string(body), nil
}

// failure is the status and detail of a request that got no answer.
func (e *EvidenceService) failure(ctx context.Context, err error) (string, string) {
	switch {
	case errors.Is(ctx.Err(), context.DeadlineExceeded):
		return model.EvidenceTimeout, fmt.Sprintf("no answer within %g s", e.timeout.Seconds())
	case errors.Is(ctx.Err(), context.Canceled):
		return model.EvidenceCancelled, "cancelled by the user"
	case errors.Is(err, errOffSite):
		return model.EvidenceUnexpectedResponse, errOffSite.Error()
	case errors.Is(err, errTooLarge):
		return model.EvidenceUnexpectedResponse, errTooLarge.Error()
	}
	var urlErr *url.Error
	if errors.As(err, &urlErr) {
		err = urlErr.Err
	}
	return model.EvidenceUpstreamError, clipText("RNAcentral could not be reached: "+err.Error(), 200)
}

// fetchSummary asks litsumm/<rnaID> for RNAcentral's AI literature
// summary. The identifier alone is sent; the taxon never is.
func (e *EvidenceService) fetchSummary(ctx context.Context, rnaID string) rnacAnswer {
	code, body, err := e.get(ctx, e.base+"litsumm/"+url.PathEscape(rnaID))
	if err != nil {
		var a rnacAnswer
		a.status, a.detail = e.failure(ctx, err)
		return a
	}
	a := summaryAnswer(rnaID, code, body)
	a.retrieved = e.now().Format(time.RFC3339)
	return a
}

// summaryAnswer classifies RNAcentral's answer to litsumm/<rnaID>: a
// summary is success and an object without one summary_unavailable; 404,
// which an unknown identifier and one without a summary both get, is
// not_found_or_no_summary; any other HTTP status upstream_error; anything
// but a JSON object unexpected_response. A missing summary is never
// reported as "not studied".
func summaryAnswer(rnaID string, code int, body string) rnacAnswer {
	a := rnacAnswer{raw: body, url: rnacentralPage(rnaID)}
	switch {
	case code == http.StatusNotFound:
		a.status, a.detail = model.EvidenceNotFoundOrNoSummary, "HTTP 404 Not Found"
		return a
	case code != http.StatusOK:
		a.status, a.detail = model.EvidenceUpstreamError, httpStatusText(code)
		return a
	}
	var reply struct {
		Summary   *string `json:"summary"`
		PrimaryID *string `json:"primary_id"`
	}
	if !jsonObject(body) || json.Unmarshal([]byte(body), &reply) != nil {
		a.status, a.detail = model.EvidenceUnexpectedResponse, "the answer is not the expected JSON object"
		return a
	}
	if reply.PrimaryID != nil {
		if page := rnacentralPage(*reply.PrimaryID); page != "" {
			a.url = page
		}
	}
	if reply.Summary == nil || strings.TrimSpace(*reply.Summary) == "" {
		a.status = model.EvidenceSummaryUnavailable
		return a
	}
	a.status, a.text = model.EvidenceSuccess, clipText(*reply.Summary, maxDisplayText)
	return a
}

// mappingRun is one identifier check's requests and the answers so far.
type mappingRun struct {
	e      *EvidenceService
	ctx    context.Context
	bodies []string
}

// answer is the check's outcome with every answer read so far as its raw text.
func (m *mappingRun) answer(status, detail string) rnacAnswer {
	a := rnacAnswer{status: status, detail: detail, raw: strings.Join(m.bodies, "\n")}
	if len(m.bodies) > 0 {
		a.retrieved = m.e.now().Format(time.RFC3339)
	}
	return a
}

// get reads target into v, a JSON object, and returns its HTTP status.
// failed is the check's outcome when there is no usable answer; a request
// that got no answer at all ends the check without one (as a summary's).
func (m *mappingRun) get(target string, v any) (code int, failed *rnacAnswer) {
	code, body, err := m.e.get(m.ctx, target)
	if err != nil {
		var a rnacAnswer
		a.status, a.detail = m.e.failure(m.ctx, err)
		return 0, &a
	}
	m.bodies = append(m.bodies, body)
	if code == http.StatusOK && (!jsonObject(body) || json.Unmarshal([]byte(body), v) != nil) {
		a := m.answer(model.EvidenceUnexpectedResponse, "the answer is not the expected JSON object")
		return code, &a
	}
	return code, nil
}

// fetchMapping asks how RNAcentral maps identifier within taxon, as
// rnacentral-mcp-server 0.1.1's map_rna_id did: the URS of an external
// identifier (rna/?external_id=, whose first match counts), then that
// URS's cross-references in the taxon (rna/<URS>/xrefs/<taxon>/, at most
// maxXrefPages pages). A page that fails fails the check.
func (e *EvidenceService) fetchMapping(ctx context.Context, identifier, taxon string) rnacAnswer {
	m := &mappingRun{e: e, ctx: ctx}
	urs := ""
	if match := ursIDPattern.FindStringSubmatch(identifier); match != nil {
		urs = match[1]
	} else {
		var found struct {
			Results []struct {
				RNAcentralID string `json:"rnacentral_id"`
			} `json:"results"`
		}
		code, failed := m.get(e.base+"rna/?external_id="+url.QueryEscape(identifier), &found)
		switch {
		case failed != nil:
			return *failed
		case code != http.StatusOK:
			return m.answer(model.EvidenceUpstreamError, fmt.Sprintf("Error looking up external ID %s: %s", identifier, httpStatusText(code)))
		case len(found.Results) == 0:
			return m.answer(model.EvidenceNotFoundOrNoSummary, "No RNAcentral entry found for external ID: "+identifier)
		}
		urs = found.Results[0].RNAcentralID
		if !ursPattern.MatchString(urs) {
			return m.answer(model.EvidenceUnexpectedResponse, "the answer names no RNAcentral id")
		}
	}
	first := e.base + "rna/" + urs + "/xrefs/" + taxon + "/"
	var xrefs []rnacXref
	for page, next := 0, first; page < maxXrefPages && next != ""; page++ {
		var reply struct {
			Next    *string    `json:"next"`
			Results []rnacXref `json:"results"`
		}
		code, failed := m.get(next, &reply)
		if failed != nil {
			return *failed
		}
		if code != http.StatusOK {
			return m.answer(model.EvidenceUpstreamError, fmt.Sprintf("RNAcentral answered %s for the cross-references of %s", httpStatusText(code), urs))
		}
		xrefs = append(xrefs, reply.Results...)
		next = ""
		// Only further pages of the same list are followed.
		if reply.Next != nil && strings.HasPrefix(*reply.Next, first+"?") {
			next = *reply.Next
		}
	}
	if len(xrefs) == 0 {
		a := m.answer(model.EvidenceNotFoundOrNoSummary, fmt.Sprintf("No cross-references found for %s in taxon %s", urs, taxon))
		a.url = rnacentralPage(urs)
		return a
	}
	a := m.answer(model.EvidenceSuccess, "")
	a.text, a.url = mappingText(identifier, urs, taxon, xrefs), rnacentralPage(urs+"_"+taxon)
	return a
}

// mappingText is map_rna_id's answer in rnacentral-mcp-server 0.1.1
// (mapping.py), so a check reads as it did: the primary id and taxon, the
// canonical id (the first of mappingPriority's databases that has one) and
// every other identifier, sorted.
func mappingText(identifier, urs, taxon string, xrefs []rnacXref) string {
	canonical := ""
	for _, db := range mappingPriority {
		for _, x := range xrefs {
			if strings.ToLower(x.Database) != strings.ToLower(db) {
				continue
			}
			if id := cmp.Or(x.Accession.OptionalID, x.Accession.ID); id != "" {
				canonical = db + ": " + id
				break
			}
		}
		if canonical != "" {
			break
		}
	}
	ids := map[string]bool{}
	for _, x := range xrefs {
		for _, id := range []string{x.Accession.ID, x.Accession.ExternalID, x.Accession.OptionalID} {
			if id == "" {
				continue
			}
			// "MIRBASE:MIMAT0000076" of miRBase is "MIMAT0000076".
			if strings.Contains(id, ":") && strings.HasPrefix(strings.ToLower(id), strings.ToLower(x.Database)) {
				_, rest, _ := strings.Cut(id, ":")
				id = strings.TrimSpace(rest)
			}
			ids[x.Database+": "+id] = true
		}
	}
	if canonical != "" {
		delete(ids, canonical)
		parts := strings.Split(canonical, ": ")
		last := ": " + parts[len(parts)-1]
		for id := range ids {
			if strings.HasSuffix(id, last) {
				delete(ids, id)
			}
		}
	}
	lines := []string{"# ID Mapping for " + identifier, "", "**Primary ID**: `" + urs + "_" + taxon + "`",
		"**NCBI Taxon ID**: `" + taxon + "`"}
	if canonical != "" {
		lines = append(lines, "**Canonical ID**: `"+canonical+"`")
	}
	if len(ids) > 0 {
		lines = append(lines, "\n**Secondary Identifiers**:")
		for _, id := range slices.Sorted(maps.Keys(ids)) {
			lines = append(lines, "- "+id)
		}
	}
	return strings.Join(lines, "\n")
}

// sourceIdentifiers are the PMC, PMID and DOI tokens that literally occur
// in text, in order (citations are not verified).
func sourceIdentifiers(text string) []string {
	type token struct {
		at   int
		text string
	}
	var found []token
	for _, m := range pmcPattern.FindAllStringIndex(text, -1) {
		found = append(found, token{m[0], text[m[0]:m[1]]})
	}
	for _, m := range pmidPattern.FindAllStringSubmatchIndex(text, -1) {
		found = append(found, token{m[0], "PMID:" + text[m[2]:m[3]]})
	}
	for _, m := range doiPattern.FindAllStringSubmatchIndex(text, -1) {
		found = append(found, token{m[0], strings.TrimRight(text[m[2]:m[3]], ".:")})
	}
	sort.Slice(found, func(i, j int) bool {
		if found[i].at != found[j].at {
			return found[i].at < found[j].at
		}
		return found[i].text < found[j].text
	})
	ids := []string{}
	for _, t := range found {
		if !slices.Contains(ids, t.text) {
			ids = append(ids, t.text)
		}
	}
	return ids
}

// rnacentralPage is RNAcentral's page of a URS id with an optional
// "_<taxon>", or "" when id is not one.
func rnacentralPage(id string) string {
	m := ursIDPattern.FindStringSubmatch(id)
	switch {
	case m == nil:
		return ""
	case m[2] == "":
		return "https://rnacentral.org/rna/" + m[1]
	}
	return "https://rnacentral.org/rna/" + m[1] + "/" + m[2]
}

// httpStatusText is "HTTP 503 Service Unavailable".
func httpStatusText(code int) string {
	return strings.TrimSpace(fmt.Sprintf("HTTP %d %s", code, http.StatusText(code)))
}

// jsonObject reports whether body is a JSON object, not null, a list or a
// scalar (json.Unmarshal into a struct accepts null).
func jsonObject(body string) bool {
	return strings.HasPrefix(strings.TrimLeft(body, " \t\r\n"), "{")
}

// clipText cuts s to at most n bytes without splitting a character.
func clipText(s string, n int) string {
	if len(s) <= n {
		return s
	}
	for n > 0 && !utf8.RuneStart(s[n]) {
		n--
	}
	return s[:n]
}
