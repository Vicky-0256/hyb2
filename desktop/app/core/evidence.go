package core

// External evidence (desktop/spec/EVIDENCE.md): the EvidenceService asks
// RNAcentral's REST API itself (evidence_rnacentral.go) and keeps the cards
// saved in <project>/evidence/. It decides everything that concerns the
// user's data: the external_lookup preference gate, identifier validation,
// identity confirmation, timeouts and cancellation. Only the public query
// fields leave the computer (the identifier; the taxon too when checking
// an identifier); project paths, ids and structures never do.

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"hyb2desktop/model"
)

// EvidenceTimeout bounds one lookup, all its requests included.
const EvidenceTimeout = 45 * time.Second

// A card's source_tool: what the lookup asks, named after the RNAcentral
// MCP tools that answered before 2.0 so saved cards keep their meaning.
const (
	ToolDescribe = "get_rna_description"
	ToolMap      = "map_rna_id"
)

// EvidenceTools are the only lookups a card may come from.
var EvidenceTools = []string{ToolDescribe, ToolMap}

// evidenceAdapter is the version of the code that makes the cards (1.0
// was the MCP worker).
const evidenceAdapter = "hyb2-evidence 2.0"

// ErrExternalLookupOff is returned by every lookup while the
// external_lookup preference is off.
var ErrExternalLookupOff = errors.New("External public-data lookups are off. Turn them on in Preferences to look up RNAcentral.")

const (
	maxDisplayText = 64 << 10
	maxRawText     = 1 << 20
	maxReviewNote  = 2000
)

var (
	rnaIDPattern     = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9_.:|-]{0,99}$`)
	taxonIDPattern   = regexp.MustCompile(`^[0-9]{1,10}$`)
	taxonNamePattern = regexp.MustCompile(`^[A-Za-z][A-Za-z .-]{0,63}$`)
	evidenceIDRe     = regexp.MustCompile(`^ev-[0-9a-f]{8,64}$`)
	digestPattern    = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)
	recordPattern    = regexp.MustCompile(`^(all|[0-9]{1,9}-[0-9]{1,9})$`)
)

// ValidateRNAID checks a public RNA identifier: 1-100 letters, digits and
// - _ . : |, starting with a letter or digit.
func ValidateRNAID(id string) error {
	if !rnaIDPattern.MatchString(id) {
		return errors.New("The identifier must be 1-100 letters, digits or - _ . : | (for example hsa-mir-21 or URS000075D341_9606).")
	}
	return nil
}

// ValidateTaxon checks a taxon: an NCBI taxonomy id (digits) or a short
// species name (letters, spaces, dots and hyphens, at most 64).
func ValidateTaxon(taxon string) error {
	if !taxonIDPattern.MatchString(taxon) && !taxonNamePattern.MatchString(taxon) {
		return errors.New("The species must be an NCBI taxonomy id such as 9606 or a short name such as Homo sapiens.")
	}
	return nil
}

// IsTaxonID reports whether taxon is an NCBI taxonomy id, which checking
// an identifier needs (a name is only checked against a miRBase name).
func IsTaxonID(taxon string) bool { return taxonIDPattern.MatchString(taxon) }

// ValidateEvidenceID checks a card id (ev-<hex>).
func ValidateEvidenceID(id string) error {
	if !evidenceIDRe.MatchString(id) {
		return errors.New("invalid evidence id")
	}
	return nil
}

// summaryEntry is a summary answer kept in memory and when it arrived.
type summaryEntry struct {
	answer rnacAnswer
	at     time.Time
}

// EvidenceService asks RNAcentral and keeps the project cards. It is safe
// for concurrent use; lookups run one at a time.
type EvidenceService struct {
	mu sync.Mutex
	// callMu serializes lookups, so a lookup waiting for its turn checks
	// the external_lookup preference only then: turning lookups off stops
	// lookups that were already waiting, not only the running one.
	callMu sync.Mutex
	closed bool
	// cancel ends the running lookup (nil when none runs).
	cancel context.CancelFunc
	// enabled reads the external_lookup preference.
	enabled func() bool
	client  *http.Client
	// base is RNAcentral's API root (tests use a local server).
	base    string
	timeout time.Duration
	// gap and last pace the requests (callMu).
	gap  time.Duration
	last time.Time
	// cache keeps summary answers by identifier, in memory only (mu).
	cache map[string]summaryEntry
	// sealKeyPath is this computer's card seal key ("" seals nothing).
	sealKeyPath string
	now         func() time.Time
}

func newEvidenceService(enabled func() bool) *EvidenceService {
	return &EvidenceService{enabled: enabled, client: newRNAcentralClient(rnacentralAPI), base: rnacentralAPI,
		timeout: EvidenceTimeout, gap: evidenceRequestGap, cache: map[string]summaryEntry{},
		now: func() time.Time { return time.Now().UTC() }}
}

// begin waits for the lookup's turn and gives it a context that the
// timeout, Cancel and Shutdown end; end must be called when it is done.
func (e *EvidenceService) begin() (ctx context.Context, end func(), err error) {
	e.callMu.Lock()
	e.mu.Lock()
	if e.closed {
		e.mu.Unlock()
		e.callMu.Unlock()
		return nil, nil, errors.New("desktop runtime is shutting down")
	}
	ctx, cancel := context.WithTimeout(context.Background(), e.timeout)
	e.cancel = cancel
	e.mu.Unlock()
	end = func() {
		e.mu.Lock()
		e.cancel = nil
		e.mu.Unlock()
		cancel()
		e.callMu.Unlock()
	}
	// Checked once Cancel can reach the lookup: SetPreferences stores the
	// preference and then cancels, so a lookup turned off meanwhile stops
	// here or is cancelled in flight.
	if !e.enabled() {
		end()
		return nil, nil, ErrExternalLookupOff
	}
	return ctx, end, nil
}

// turnedOff reports whether a lookup was cancelled because lookups were
// turned off (SetPreferences), which is not the user's Cancel.
func (e *EvidenceService) turnedOff(status string) bool {
	return status == model.EvidenceCancelled && !e.enabled()
}

// Cancel ends the running lookup; the next one starts afresh.
func (e *EvidenceService) Cancel() {
	e.mu.Lock()
	cancel := e.cancel
	e.mu.Unlock()
	if cancel != nil {
		cancel()
	}
}

// Shutdown cancels the running lookup and refuses later ones
// (application exit).
func (e *EvidenceService) Shutdown() {
	e.mu.Lock()
	e.closed = true
	cancel := e.cancel
	e.mu.Unlock()
	if cancel != nil {
		cancel()
	}
	e.client.CloseIdleConnections()
}

func newEvidenceID() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	return "ev-" + hex.EncodeToString(b[:])
}

func strPtr(s string) *string { return &s }

// localCard is a card without an answer from RNAcentral (identity not
// confirmed, timeout, cancelled), which answer adds to.
func (e *EvidenceService) localCard(tool, identifier, taxon, status, detail string, requested time.Time) model.EvidenceCard {
	card := model.EvidenceCard{
		SchemaVersion: "1.0", EvidenceID: newEvidenceID(), SourceProvider: "RNAcentral", SourceTool: tool,
		AdapterVersion: evidenceAdapter, QueryIdentifier: identifier, IdentityConfirmation: "unconfirmed",
		RequestedAt: requested.Format(time.RFC3339), Status: status, ContentKind: "external_ai_summary",
		SourceIdentifiers: []string{}, CitationVerification: "not_checked", RelationToStructure: "background_only",
		Review: model.EvidenceReview{State: model.ReviewUnreviewed},
	}
	if tool == ToolMap {
		card.ContentKind = "database_metadata"
	}
	if taxon != "" {
		card.Taxon = strPtr(taxon)
	}
	if detail != "" {
		card.StatusDetail = strPtr(detail)
	}
	return card
}

// sourceURL keeps only RNAcentral https links.
func sourceURL(u *string) *string {
	if u == nil || !strings.HasPrefix(*u, "https://rnacentral.org/") || strings.ContainsAny(*u, " \t\r\n\"'<>\\") {
		return nil
	}
	return u
}

// answer is the card of a lookup's outcome: RNAcentral's raw answer is
// kept for the raw file (RawText) and its digest.
func (e *EvidenceService) answer(tool, identifier, taxon string, requested time.Time, a rnacAnswer) model.EvidenceCard {
	card := e.localCard(tool, identifier, taxon, a.status, a.detail, requested)
	if a.retrieved != "" {
		card.RetrievedAt = strPtr(a.retrieved)
		card.RawResponseDigest = model.EvidenceDigest(a.raw)
		card.RawText = a.raw
	}
	if a.status == model.EvidenceSuccess {
		card.DisplayText = strPtr(a.text)
		card.SourceIdentifiers = sourceIdentifiers(a.text)
	}
	card.SourceURL = sourceURL(&a.url)
	return card
}

// Status is whether lookups are on and, with connect, whether RNAcentral's
// API answers: a request for its index, which carries no identifier.
func (e *EvidenceService) Status(connect bool) (model.EvidenceStatus, error) {
	if !connect {
		if !e.enabled() {
			return model.EvidenceStatus{}, ErrExternalLookupOff
		}
		return model.EvidenceStatus{Enabled: true, AdapterVersion: evidenceAdapter}, nil
	}
	ctx, end, err := e.begin()
	if err != nil {
		return model.EvidenceStatus{}, err
	}
	code, _, err := e.get(ctx, e.base)
	if err != nil {
		status, detail := e.failure(ctx, err)
		end()
		if e.turnedOff(status) {
			return model.EvidenceStatus{}, ErrExternalLookupOff
		}
		return model.EvidenceStatus{}, errors.New(detail)
	}
	end()
	if code != http.StatusOK {
		return model.EvidenceStatus{}, errors.New("RNAcentral answered " + httpStatusText(code))
	}
	return model.EvidenceStatus{Enabled: true, Connected: true, AdapterVersion: evidenceAdapter, Detail: httpStatusText(code)}, nil
}

// cachedSummary is the summary answer kept for rnaID, if it is younger
// than summaryCacheTTL.
func (e *EvidenceService) cachedSummary(rnaID string) (rnacAnswer, bool) {
	e.mu.Lock()
	defer e.mu.Unlock()
	entry, ok := e.cache[rnaID]
	if !ok || e.now().Sub(entry.at) >= summaryCacheTTL {
		return rnacAnswer{}, false
	}
	return entry.answer, true
}

// Describe is RNAcentral's literature summary for a confirmed identifier
// (litsumm/<rnaID>; the taxon is checked by the name, never sent). An
// answer is kept in memory and reused unless force.
func (e *EvidenceService) Describe(rnaID, taxon string, confirmed, force bool) (model.EvidenceCard, error) {
	rnaID, taxon = strings.TrimSpace(rnaID), strings.TrimSpace(taxon)
	if err := ValidateRNAID(rnaID); err != nil {
		return model.EvidenceCard{}, err
	}
	if taxon != "" {
		if err := ValidateTaxon(taxon); err != nil {
			return model.EvidenceCard{}, err
		}
	}
	if !e.enabled() {
		return model.EvidenceCard{}, ErrExternalLookupOff
	}
	taxon, check, err := checkTaxonByName(rnaID, taxon)
	if err != nil {
		return model.EvidenceCard{}, err
	}
	requested := e.now()
	if !confirmed {
		return e.localCard(ToolDescribe, rnaID, taxon, model.EvidenceIdentityUnconfirmed,
			"confirm that the identifier and species refer to the RNA you study", requested), nil
	}
	a, ok := e.cachedSummary(rnaID)
	if force || !ok {
		ctx, end, err := e.begin()
		if err != nil {
			return model.EvidenceCard{}, err
		}
		a = e.fetchSummary(ctx, rnaID)
		end()
		if e.turnedOff(a.status) {
			return model.EvidenceCard{}, ErrExternalLookupOff
		}
		switch a.status {
		case model.EvidenceSuccess, model.EvidenceSummaryUnavailable, model.EvidenceNotFoundOrNoSummary:
			e.mu.Lock()
			e.cache[rnaID] = summaryEntry{answer: a, at: e.now()}
			e.mu.Unlock()
		}
	}
	card := e.answer(ToolDescribe, rnaID, taxon, requested, a)
	card.IdentityConfirmation, card.TaxonCheck = "user_confirmed", check
	return card, nil
}

// Map asks how RNAcentral maps an identifier within a taxon, an NCBI
// taxonomy id (advisory: it never decides identity).
func (e *EvidenceService) Map(identifier, taxon string) (model.EvidenceCard, error) {
	identifier, taxon = strings.TrimSpace(identifier), strings.TrimSpace(taxon)
	if err := ValidateRNAID(identifier); err != nil {
		return model.EvidenceCard{}, err
	}
	if taxon == "" {
		return model.EvidenceCard{}, errors.New("Checking an identifier needs the species (taxon).")
	}
	if !IsTaxonID(taxon) {
		return model.EvidenceCard{}, errors.New("Checking an identifier needs the species as an NCBI taxonomy id such as 9606.")
	}
	requested := e.now()
	ctx, end, err := e.begin()
	if err != nil {
		return model.EvidenceCard{}, err
	}
	a := e.fetchMapping(ctx, identifier, taxon)
	end()
	if e.turnedOff(a.status) {
		return model.EvidenceCard{}, ErrExternalLookupOff
	}
	return e.answer(ToolMap, identifier, taxon, requested, a), nil
}

// ClearCache forgets the summary answers kept in memory.
func (e *EvidenceService) ClearCache() error {
	e.mu.Lock()
	e.cache = map[string]summaryEntry{}
	e.mu.Unlock()
	return nil
}

// ---- project cards

// evidenceDir is the canonical <project>/evidence (not created) and the
// project's id; it refuses a directory that is not a project or an
// evidence entry that is not a plain directory.
func evidenceDir(projectPath string) (string, string, error) {
	if strings.TrimSpace(projectPath) == "" {
		return "", "", errors.New("project path is required")
	}
	root, err := canonicalPath(projectPath)
	if err != nil {
		return "", "", fmt.Errorf("project path is invalid: %w", err)
	}
	manifest, err := readProjectFile(filepath.Join(root, "project.json"))
	if err != nil {
		return "", "", errors.New("not a HYB2 project: project.json is missing")
	}
	var project struct {
		ProjectID string `json:"project_id"`
	}
	_ = json.Unmarshal(manifest, &project)
	dir := filepath.Join(root, "evidence")
	if info, err := os.Lstat(dir); err == nil && (!info.IsDir() || info.Mode()&os.ModeSymlink != 0) {
		return "", "", errors.New("project evidence directory is not a plain directory")
	}
	return dir, project.ProjectID, nil
}

func cardPath(dir, id string) (string, error) {
	if err := ValidateEvidenceID(id); err != nil {
		return "", err
	}
	return filepath.Join(dir, id+".json"), nil
}

func readCard(path string) (model.EvidenceCard, error) {
	var card model.EvidenceCard
	data, err := readProjectFile(path)
	if err != nil {
		return card, err
	}
	if err := json.Unmarshal(data, &card); err != nil {
		return card, err
	}
	// The card file is project data (it may have been edited or come with
	// a copied project): this version never verifies citations nor relates
	// a card to a structure beyond background, whatever the file says.
	card.CitationVerification = "not_checked"
	card.RelationToStructure = "background_only"
	return card, nil
}

func writeCard(path string, card model.EvidenceCard) error {
	data, err := json.MarshalIndent(card, "", "  ")
	if err != nil {
		return err
	}
	if err := writeFileAtomic(path, append(data, '\n')); err != nil {
		return fmt.Errorf("could not save the evidence card: %w", err)
	}
	return nil
}

func validateBinding(b model.EvidenceBinding) error {
	if err := ValidateID(b.StructureID); err != nil {
		return errors.New("binding structure_id is invalid")
	}
	if !recordPattern.MatchString(b.Record) {
		return errors.New(`binding record must be "all" or "start-end"`)
	}
	if !digestPattern.MatchString(b.ResultDigest) {
		return errors.New("binding result_digest must be sha256:<hex>")
	}
	return nil
}

// Attach saves a card returned by Describe or Map to the project, bound to
// one structure result; the raw tool text goes next to it when known.
func (e *EvidenceService) Attach(projectPath string, card model.EvidenceCard, binding model.EvidenceBinding) (model.EvidenceCard, error) {
	if !e.enabled() {
		return model.EvidenceCard{}, ErrExternalLookupOff
	}
	dir, projectID, err := evidenceDir(projectPath)
	if err != nil {
		return model.EvidenceCard{}, err
	}
	path, err := cardPath(dir, card.EvidenceID)
	if err != nil {
		return model.EvidenceCard{}, err
	}
	if !slices.Contains(EvidenceTools, card.SourceTool) || ValidateRNAID(card.QueryIdentifier) != nil {
		return model.EvidenceCard{}, errors.New("not an evidence card from RNAcentral")
	}
	if !card.Saveable() {
		return model.EvidenceCard{}, errors.New("only answers from RNAcentral can be saved, not local failures")
	}
	if err := validateBinding(binding); err != nil {
		return model.EvidenceCard{}, err
	}
	if _, err := os.Lstat(path); err == nil {
		return model.EvidenceCard{}, errors.New("this card is already saved in the project")
	}
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return model.EvidenceCard{}, fmt.Errorf("could not create the evidence directory: %w", err)
	}
	binding.ProjectID = projectID
	binding.AttachedAt = e.now().Format(time.RFC3339)
	card.Binding = &binding
	card.SourceURL = sourceURL(card.SourceURL)
	card.CitationVerification = "not_checked"
	card.RelationToStructure = "background_only"
	card.Review = model.EvidenceReview{State: model.ReviewUnreviewed}
	card.RawResponseLocalRef = nil
	if raw := card.RawText; raw != "" && len(raw) <= maxRawText && model.EvidenceDigest(raw) == card.RawResponseDigest {
		name := card.EvidenceID + ".raw.txt"
		if err := writeFileAtomic(filepath.Join(dir, name), []byte(raw)); err != nil {
			return model.EvidenceCard{}, fmt.Errorf("could not save the raw response: %w", err)
		}
		card.RawResponseLocalRef = strPtr("evidence/" + name)
	}
	card.RawText = ""
	if err := e.seal(&card); err != nil {
		return model.EvidenceCard{}, err
	}
	if err := writeCard(path, card); err != nil {
		return model.EvidenceCard{}, err
	}
	return card, nil
}

// List reads the project's saved cards, newest first; unreadable files
// and files whose name does not match their card are skipped.
func (e *EvidenceService) List(projectPath string) ([]model.EvidenceCard, error) {
	dir, _, err := evidenceDir(projectPath)
	if err != nil {
		return nil, err
	}
	entries, err := os.ReadDir(dir)
	if errors.Is(err, os.ErrNotExist) {
		return []model.EvidenceCard{}, nil
	}
	if err != nil {
		return nil, err
	}
	cards := []model.EvidenceCard{}
	for _, entry := range entries {
		id, ok := strings.CutSuffix(entry.Name(), ".json")
		if !ok || !entry.Type().IsRegular() || ValidateEvidenceID(id) != nil {
			continue
		}
		card, err := readCard(filepath.Join(dir, entry.Name()))
		if err != nil || card.EvidenceID != id {
			continue
		}
		e.verify(&card)
		cards = append(cards, card)
	}
	sort.SliceStable(cards, func(i, j int) bool {
		ai, aj := "", ""
		if cards[i].Binding != nil {
			ai = cards[i].Binding.AttachedAt
		}
		if cards[j].Binding != nil {
			aj = cards[j].Binding.AttachedAt
		}
		if ai != aj {
			return ai > aj
		}
		return cards[i].EvidenceID < cards[j].EvidenceID
	})
	return cards, nil
}

// Update changes whether a saved card is in the report and, when asked,
// its review (an explicit user action).
func (e *EvidenceService) Update(projectPath, id string, update model.EvidenceUpdate) (model.EvidenceCard, error) {
	dir, _, err := evidenceDir(projectPath)
	if err != nil {
		return model.EvidenceCard{}, err
	}
	path, err := cardPath(dir, id)
	if err != nil {
		return model.EvidenceCard{}, err
	}
	card, err := readCard(path)
	if err != nil || card.EvidenceID != id {
		return model.EvidenceCard{}, errors.New("this evidence card is not saved in the project")
	}
	if card.Binding == nil {
		return model.EvidenceCard{}, errors.New("this evidence card is not bound to a result")
	}
	e.verify(&card)
	card.Binding.IncludeInReport = update.IncludeInReport
	if r := update.Review; r != nil {
		if !slices.Contains(model.ReviewStates, r.State) {
			return model.EvidenceCard{}, fmt.Errorf("review state must be one of %s", strings.Join(model.ReviewStates, ", "))
		}
		note := strings.TrimSpace(r.Note)
		if len(note) > maxReviewNote {
			return model.EvidenceCard{}, fmt.Errorf("the note must be at most %d characters", maxReviewNote)
		}
		review := model.EvidenceReview{State: r.State}
		if r.State != model.ReviewUnreviewed {
			review.Reviewer = strPtr("researcher")
			review.At = strPtr(e.now().Format(time.RFC3339))
		}
		if note != "" {
			review.Note = strPtr(note)
		}
		card.Review = review
	}
	// Only a card made here is sealed again: sealing an edited or imported
	// one would vouch for content this computer did not retrieve.
	if card.LocalOrigin {
		if err := e.seal(&card); err != nil {
			return model.EvidenceCard{}, err
		}
	} else {
		card.LocalSeal = ""
	}
	if err := writeCard(path, card); err != nil {
		return model.EvidenceCard{}, err
	}
	return card, nil
}

// Delete removes a saved card and its raw text.
func (e *EvidenceService) Delete(projectPath, id string) error {
	dir, _, err := evidenceDir(projectPath)
	if err != nil {
		return err
	}
	path, err := cardPath(dir, id)
	if err != nil {
		return err
	}
	if err := os.Remove(path); err != nil {
		if errors.Is(err, os.ErrNotExist) {
			return errors.New("this evidence card is not saved in the project")
		}
		return err
	}
	if err := os.Remove(filepath.Join(dir, id+".raw.txt")); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	return nil
}
