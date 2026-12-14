package views

import (
	"fmt"
	"slices"
	"strings"

	"hyb2desktop/model"
)

// The fold's evidence: the samples whose chimeras guide it. As the web's
// RNA structure, which takes its chimeric reads from its own choice
// rather than the header's merge, the top bar's selection is followed only
// as far as it fits the RNA to fold: of "All samples merged" (or a
// followed selection that mixes references) only the samples mapped to
// that RNA's reference are used. A prefill's "sampleIds" are used exactly.

func (p *structurePage) selectedSampleIDs() []string {
	if p.pinned != nil {
		return p.pinned
	}
	return p.a.SelectionIDs(p.evidence)
}

type stRNAKey struct{ name, reference string }

// The preview bridge takes one name. Tag literal FASTA lookups with a
// control character that cannot occur in a task's gene ID. The picker also
// uses this key when a manual alias shadows a physical ID of the same name.
const stFASTAPrefix = "\x00fasta:"

// Both arms share the formatted list. Projects replace reference slices on
// refresh. The matching query has its own lifetime and selection key.
type stRNAChoices struct {
	refs    []model.Reference
	matches *refMatchData
	labels  []string
	byLabel map[string]stRNAKey
	byRNA   map[stRNAKey]string
	hyb     map[stRNAKey]bool
	length  map[stRNAKey]int
	raw     map[stRNAKey]bool
}

func stSameSequences(a, b []model.Sequence) bool {
	return len(a) == len(b) && (len(a) == 0 || &a[0] == &b[0])
}

func (p *structurePage) rnaChoices() *stRNAChoices {
	refs := p.a.Project.References
	ids := p.selectedSampleIDs()
	var matches *refMatchData
	if len(ids) == 0 {
		matches = &stNoSamples
	} else if q := qcFor(p.a); q != nil {
		// Never show stale evidence while reloading a changed mapping.
		matches = q.match.data[refMatchKey(p.a, ids)]
	}
	c := &p.setup.choices
	if c.matches == matches && slices.EqualFunc(c.refs, refs, func(a, b model.Reference) bool {
		return a.ID == b.ID && a.Label == b.Label && stSameSequences(a.Sequences, b.Sequences) && stSameSequences(a.RNAs(), b.RNAs())
	}) {
		return c
	}
	*c = stRNAChoices{refs: slices.Clone(refs), matches: matches, byLabel: map[string]stRNAKey{}, byRNA: map[stRNAKey]string{}, hyb: map[stRNAKey]bool{},
		length: map[stRNAKey]int{}, raw: map[stRNAKey]bool{}}
	if matches != nil {
		for _, ref := range matches.References {
			for _, row := range ref.RNAs {
				if row.Match != nil && *row.Match != "" {
					c.hyb[stRNAKey{row.Name, ref.ReferenceID}] = true
				}
			}
		}
	}
	counts := map[string]int{}
	sequences := make([][]model.Sequence, len(refs))
	for i, r := range refs {
		sequences[i] = r.RNAs()
		for _, s := range r.RNAs() {
			c.length[stRNAKey{s.Name, r.ID}] = s.Length
			counts[s.Name]++
		}
		// A manual exclusion applies to HYB matching, not to the FASTA inventory.
		if r.RNASequences != nil {
			sequences[i] = slices.Clip(sequences[i])
			for _, s := range r.Sequences {
				if target := r.Matches[s.Name]; target != "" && target != s.Name {
					s.Name = stFASTAPrefix + s.Name
				}
				key := stRNAKey{s.Name, r.ID}
				if _, ok := c.length[key]; !ok {
					sequences[i] = append(sequences[i], s)
					c.length[key], c.raw[key] = s.Length, true
					counts[s.Name]++
				}
			}
		}
	}
	for i, r := range refs {
		for _, s := range sequences[i] {
			key := stRNAKey{s.Name, r.ID}
			label := strings.TrimPrefix(s.Name, stFASTAPrefix) + " · " + FormatNumber(int64(s.Length)) + " nt"
			if strings.HasPrefix(s.Name, stFASTAPrefix) {
				label += " · FASTA"
			} else if target := r.Matches[s.Name]; target != "" && target != s.Name {
				label += " → " + target
			}
			if counts[s.Name] > 1 {
				label += " · " + stReferenceName(&r)
				if r.Label != "" && r.Label != r.ID {
					label += " (" + r.ID + ")"
				}
			}
			switch {
			case c.hyb[key]:
				label += " · HYB"
			case matches != nil || c.raw[key]:
				label += " · Reference only"
			}
			c.labels = append(c.labels, label)
			c.byLabel[label], c.byRNA[key] = key, label
		}
	}
	return c
}

var stNoSamples refMatchData

func (c *stRNAChoices) referenceOnly(name, ref string) bool {
	key := stRNAKey{name, ref}
	return c.raw[key] || (c.matches != nil && !c.hyb[key])
}

// Resolve aliases once when submitting a sample-free task. A literal ID
// stays literal even when it is also a manually remapped HYB name.
func (p *structurePage) fastaID(name, ref string) string {
	if r := p.a.Project.Reference(ref); r != nil && r.Matches[name] != "" {
		return r.Matches[name]
	}
	return strings.TrimPrefix(name, stFASTAPrefix)
}

// selectedReferenceID is the common reference of the unfiltered evidence.
// Do not use evidenceIDs here: filtering already depends on the chosen RNA.
func (p *structurePage) selectedReferenceID() string {
	ids := p.selectedSampleIDs()
	ref := ""
	for _, id := range ids {
		s := p.a.Project.Sample(id)
		if s == nil || s.ReferenceID == "" || (ref != "" && ref != s.ReferenceID) {
			return ""
		}
		ref = s.ReferenceID
	}
	return ref
}

// rnaReference resolves a form arm without discarding its reference. An
// explicit picker choice is authoritative. Otherwise the selected samples
// disambiguate the name, or a globally unique RNA can supply the reference.
// An implicit arm B follows arm A's reference when that RNA is present.
func (p *structurePage) rnaReference(second bool) (*model.Reference, int) {
	pr := p.a.Project
	if pr == nil {
		return nil, 0
	}
	choices := p.rnaChoices()
	lookup := func(name, ref string) (*model.Reference, int) {
		if n, ok := choices.length[stRNAKey{name, ref}]; ok {
			return pr.Reference(ref), n
		}
		return nil, 0
	}
	gene, ref := p.gene, p.referenceID
	if second && p.gene2 != "" {
		gene, ref = p.gene2, p.referenceID2
		if ref == "" {
			if first, _ := p.rnaReference(false); first != nil {
				if r, n := lookup(gene, first.ID); r != nil {
					return r, n
				}
			}
		}
	}
	if ref != "" {
		return lookup(gene, ref)
	}
	if ref = p.selectedReferenceID(); ref != "" {
		if r, n := lookup(gene, ref); r != nil {
			return r, n
		}
	}
	// The public bare-name lookup keeps first-match behavior for older
	// readers. Only this form's fallback requires uniqueness across references.
	var found *model.Reference
	length := 0
	for i := range pr.References {
		r := &pr.References[i]
		if n, ok := choices.length[stRNAKey{gene, r.ID}]; ok {
			if found != nil {
				return nil, 0
			}
			found, length = r, n
		}
	}
	return found, length
}

// geneReference is the resolved reference of arm A, nil if missing or
// ambiguous. In particular it never uses project reference order.
func (p *structurePage) geneReference() *model.Reference {
	ref, _ := p.rnaReference(false)
	return ref
}

func stReferenceName(r *model.Reference) string {
	if r.Label != "" {
		return r.Label
	}
	return r.ID
}

// stFitsReference: sample id is mapped to want (or its reference is not
// known).
func (p *structurePage) stFitsReference(id string, want *model.Reference) bool {
	s := p.a.Project.Sample(id)
	return want == nil || s == nil || s.ReferenceID == "" || s.ReferenceID == want.ID
}

// evidenceFilter: the evidence selection is the top bar's (followed) or
// all datasets, so its samples on other references are left out rather
// than blocking the fold (a reference region only).
func (p *structurePage) evidenceFilter() bool {
	return p.pinned == nil && p.src.kind == stSourceReference && (p.evidence == AllSelection || p.evidence == p.topKey)
}

// evidenceIDs are the samples whose chimeras guide the fold: the pinned
// samples, else the evidence selection's, of a followed selection only
// those mapped to the RNA's reference when some are (evidenceMismatch
// says why none is).
func (p *structurePage) evidenceIDs() []string {
	if p.pinned != nil {
		return p.pinned
	}
	ids := p.a.SelectionIDs(p.evidence)
	if !p.evidenceFilter() {
		return ids
	}
	want := p.geneReference()
	var fit []string
	for _, id := range ids {
		if p.stFitsReference(id, want) {
			fit = append(fit, id)
		}
	}
	if len(fit) == 0 {
		return ids
	}
	return fit
}

// evidenceLabel names the evidence: the selection's label, the pinned
// samples' names, or how many of the selection's samples are used.
func (p *structurePage) evidenceLabel() string {
	a := p.a
	if p.pinned != nil {
		return p.sampleNames(p.pinned)
	}
	label := a.SelectionLabel(p.evidence)
	if ids := p.evidenceIDs(); len(ids) < len(a.SelectionIDs(p.evidence)) {
		if want := p.geneReference(); want != nil {
			return fmt.Sprintf("%s, the %d mapped to %s", label, len(ids), stReferenceName(want))
		}
	}
	return label
}

// evidenceMismatch says why the evidence cannot be used for the chosen RNA:
// its samples are mapped to another reference (their chimeras name other
// sequences). "" when they match or the RNA's reference is unknown.
func (p *structurePage) evidenceMismatch() string {
	a := p.a
	want := p.geneReference()
	if want == nil {
		return ""
	}
	for _, id := range p.evidenceIDs() {
		s := a.Project.Sample(id)
		if s == nil || s.ReferenceID == "" {
			return "The selected samples need a mapped reference before folding a reference region."
		}
		if p.stFitsReference(id, want) {
			continue
		}
		other := s.ReferenceID
		if r := a.Project.Reference(other); r != nil {
			other = stReferenceName(r)
		}
		return fmt.Sprintf("%s is mapped to %s, not to %s (the reference of this RNA). Choose evidence mapped to %s.",
			p.evidenceLabel(), other, stReferenceName(want), stReferenceName(want))
	}
	return ""
}

// pinSamples makes a prefill's "sampleIds" the evidence: its analysed
// samples, in its order; none (or no list) leaves the selection's.
func (p *structurePage) pinSamples(ids []string) {
	p.pinned = nil
	if p.a.Project == nil {
		return
	}
	var ready []string
	for _, id := range ids {
		if s := p.a.Project.Sample(strings.TrimSpace(id)); s != nil && s.IsReady() {
			ready = append(ready, s.ID)
		}
	}
	if len(ready) > 0 {
		p.pinned = ready
	}
}
