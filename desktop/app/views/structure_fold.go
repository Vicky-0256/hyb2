package views

// ⑤ Structure, the Setup: what to fold (input), how (advanced
// settings, folded away but always summarised), a check of the fold before
// it runs (what, evidence, time, memory and its limits, with every reason
// it cannot run yet), its status in place (queued, running, done, failed
// with an explanation and a next step, cancelled, interrupted), and the
// results with their numbers and units. The viewer is in structure.go.

import (
	"fmt"
	"math"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/egoist/mygo/ui"

	"hyb2desktop/core"
	"hyb2desktop/model"
)

// Both forms start with explicit guided CPLfold settings, including the evidence weight.
var (
	stDefaultAlpha  = cplSettings(false).Defaults.Alpha
	stDefaultBeam   = cplSettings(false).Defaults.BeamSize
	stDefaultPhase1 = cplSettings(false).Defaults.MaxPhase1
	stDefaultDelta  = cplSettings(false).Defaults.EnergyDelta
	stDefaultBeta   = cplSettings(false).Defaults.Beta
)

func cplSettings(cofold bool) foldEngine {
	if cofold {
		return engineSettings(engineCPLcofold)
	}
	return engineSettings(engineCPLfold)
}

// stReadSupport is the read support of every CPLfold and CPLcofold fold,
// stKernels.DefaultKernel, as the web states it.
const stReadSupport = "Read support (B_ij): RNAduplex pairs between the two arms of each chimera, with no arm-internal pairing. " +
	"The raw counts C give candidate scores and colours, and 3.6 C / (C + q) kcal/mol the folding bonus."

// stKernelLabel is a kernel's short name in summaries. New folds always use
// stKernels.DefaultKernel; saved results can name the others.
func stKernelLabel(kernel string) string {
	switch kernel {
	case "gaussian":
		return "Gaussian"
	case "block":
		return "full arm block"
	case "block-normalized":
		return "normalised full arm block"
	case "rnacofold": // saved results only
		return "RNAcofold pair"
	case "duplex":
		return "RNAduplex pair (saturating)"
	case "comrades":
		return "COMRADES RNAcofold pair (saturating)"
	}
	return nameOr(stKernels.option(kernel).ResultLabel, kernel)
}

// toolPrefixes are where external tools (mfold) are usually installed,
// searched after PATH: an app started from the Finder or the Dock has a
// short system PATH without conda or Homebrew.
var toolPrefixes = []string{"~/miniforge3", "~/mambaforge", "~/miniconda3", "~/anaconda3", "~/opt/miniconda3",
	"~/opt/anaconda3", "/opt/conda", "/opt/homebrew", "/opt/homebrew/Caskroom/miniforge/base", "/usr/local"}

// goos is runtime.GOOS (a variable, so tests can be Windows).
var goos = runtime.GOOS

// executableFile: path is a file this OS (goos) would run.
func executableFile(path string) bool {
	info, err := os.Stat(path)
	if err != nil || !info.Mode().IsRegular() {
		return false
	}
	if goos == "windows" {
		// Windows has no execute bits: a file with an executable extension
		// (PATHEXT, as exec.LookPath on Windows) runs.
		pathext := os.Getenv("PATHEXT")
		if pathext == "" {
			pathext = ".com;.exe;.bat;.cmd"
		}
		ext := strings.ToLower(filepath.Ext(path))
		return ext != "" && slices.Contains(strings.Split(strings.ToLower(pathext), ";"), ext)
	}
	return info.Mode().Perm()&0o111 != 0
}

func expandHome(path string) string {
	if path == "~" || strings.HasPrefix(path, "~/") {
		if home, err := os.UserHomeDir(); err == nil {
			return filepath.Join(home, strings.TrimPrefix(path, "~"))
		}
	}
	return path
}

// toolAnswer is a cached tool search answer (mfoldCache): the path found,
// or the reason there is none.
type toolAnswer struct {
	path, problem string
	at            time.Time
}

// toolTTL is how long an answer is reused (a variable for tests);
// toolCacheMax bounds the entries (typing a path asks for each prefix of
// it).
var toolTTL = time.Second

const toolCacheMax = 16

func (p *structurePage) resetFoldSettings() {
	p.alpha, p.beam, p.phase1, p.delta, p.beta, p.model =
		stDefaultAlpha, stDefaultBeam, stDefaultPhase1, stDefaultDelta, stDefaultBeta, cplSettings(p.engine == engineCPLcofold).DefaultModel
	if p.engine == "" {
		p.engine = engineCPLfold
		p.resetViennaSettings()
	}
}

func (p *structurePage) foldSettingsChanged() bool {
	return p.alpha != stDefaultAlpha || p.beam != stDefaultBeam || p.phase1 != stDefaultPhase1 ||
		p.delta != stDefaultDelta || p.beta != stDefaultBeta || p.model != cplSettings(p.engine == engineCPLcofold).DefaultModel
}

// foldPlan is the fold the form describes, checked.
type foldPlan struct {
	gene   string
	length int
	// Resolved identities used by validation and preview. The task contract
	// obtains this same reference from the checked SampleIDs, not gene_id.
	referenceID, referenceID2 string
	evidence                  string // its label
	ids                       []string
	windows                   []core.Window
	lengths                   []int
	pk                        bool
	// problems are why it cannot run yet, each with what to do.
	problems []string
	// limits are what the result will and will not show.
	limits []string
	req    core.TaskStartRequest
	memMB  uint64
	// maxNT is the longest CPLfold fold the memory tasks may use holds
	// (checkBudget refuses a longer one); 0 while that is unknown.
	maxNT int
	what  string // "whole RNA" | "2 windows"
	// source names a pasted or HYB record sequence for the task title,
	// "pasted sequence, 90 nt"; "" for a reference region.
	source string
}

// plan checks the form. Memory is checked against the task budget once it
// is known (askWorkers reads it with the CPU budget).
func (p *structurePage) plan() foldPlan {
	a := p.a
	if p.src.kind != stSourceReference {
		return p.sequencePlan()
	}
	ref, length := p.rnaReference(false)
	pl := foldPlan{gene: p.gene, length: length, ids: p.evidenceIDs(),
		evidence: p.evidenceLabel(), what: "whole RNA"}
	if ref != nil {
		pl.referenceID = ref.ID
	}
	switch {
	case pl.gene == "":
		pl.problems = append(pl.problems, "Choose the RNA to fold.")
	case pl.referenceID == "" || pl.length == 0:
		pl.problems = append(pl.problems, "Choose the RNA and its reference to fold.")
	case len(a.SelectionOptions()) == 0:
		pl.problems = append(pl.problems, "No sample has been analysed yet: run the pipeline on the Data page first, then come back.")
	case len(pl.ids) == 0 && stGuidedEngine(p.engine):
		pl.problems = append(pl.problems, "Choose the samples whose chimeric reads guide the fold.")
	case len(pl.ids) == 0:
		pl.problems = append(pl.problems, "Choose the samples whose reference to fold.")
	default:
		if msg := p.evidenceMismatch(); msg != "" {
			pl.problems = append(pl.problems, msg)
		}
	}
	if p.engine == engineCPLcofold || p.engine == engineRNAcofold {
		p.cofoldPlan(&pl)
		p.checkBudget(&pl)
		return pl
	}
	params := map[string]any{}
	if p.engine == engineCPLfold {
		params = p.cplParameters(&pl, false)
	}
	mode := p.mode
	pl.req = core.TaskStartRequest{Kind: "structure", SampleIDs: pl.ids, GeneID: &pl.gene, Mode: &mode, Parameters: params}
	workers := uint32(max(int(p.workers), 1))
	pl.req.Workers = &workers
	if p.mode == "windows" {
		windows, errs := stParseWindows(p.windows, pl.length)
		pl.problems = append(pl.problems, errs...)
		// one result per window: the runtime refuses a repeated window
		seen := map[core.Window]int{}
		for _, w := range windows {
			if seen[w]++; seen[w] == 2 {
				pl.problems = append(pl.problems, fmt.Sprintf("Window %d-%d is listed more than once; give each window once.", w.Start, w.End))
			}
		}
		if len(errs) == 0 && len(windows) == 0 && pl.length > 0 {
			pl.problems = append(pl.problems, fmt.Sprintf("Add at least one window, one per line as start-end within 1-%s.", FormatNumber(int64(pl.length))))
		}
		pl.windows, pl.pk = windows, p.pseudoknot
		pl.req.Windows = windows
		params["allow_pseudoknot"] = p.pseudoknot
		for _, w := range windows {
			pl.lengths = append(pl.lengths, int(w.End-w.Start+1))
		}
		pl.what = fmt.Sprintf("%d window%s", len(windows), plural(len(windows)))
		pl.limits = append(pl.limits, "Each window is folded on its own: no pair joins two windows or leaves a window.")
		if !p.pseudoknot {
			pl.limits = append(pl.limits, "Pseudoknots are off: crossing pairs are not predicted.")
		}
	} else if pl.length > 0 {
		if minNT := stKernels.FoldText.MinSequenceNT; p.mode != "paired" && pl.length < minNT {
			pl.problems = append(pl.problems, fmt.Sprintf("The reference sequence: at least %d nt.", minNT))
		}
		// the web's "Structure topology" applies to the whole RNA too; its
		// memory then follows the pseudoknot model (CPLfoldMemoryMB)
		pl.lengths, pl.pk = []int{pl.length}, p.pseudoknot
		params["allow_pseudoknot"] = p.pseudoknot
		if !p.pseudoknot {
			pl.limits = append(pl.limits, "Pseudoknots are off: crossing pairs are not predicted.")
		}
	}
	pl.limits = append(pl.limits, "Only chimeras with both arms inside the folded region are used as evidence.")
	if p.engine != engineCPLfold {
		p.viennaPlan(&pl)
	} else {
		pl.limits = append(pl.limits, stReadSupport)
		if len(pl.lengths) > 0 {
			pl.memMB = StructureMemClaim(pl.req, pl.length, pl.pk)
			pl.req.MemMB = &pl.memMB
		}
		pl.maxNT = core.StructureMaxNT(p.budgetMB, p.pseudoknot, structureParallel(pl.req))
	}
	p.checkBudget(&pl)
	return pl
}

// limitText: the longest fold the memory tasks may use holds, said before
// a longer one is refused; "" while it is unknown.
func (p *structurePage) limitText(pl foldPlan) string {
	if pl.maxNT == 0 {
		return ""
	}
	unit := "fold"
	if p.mode == "windows" {
		unit = "window"
	}
	text := "Fits in memory: up to " + FormatNumber(int64(pl.maxNT)) + " nt per " + unit
	if p.pseudoknot {
		text += " with pseudoknots"
	}
	if n := structureParallel(pl.req); n > 1 {
		text += fmt.Sprintf(", %d windows at once", n)
	}
	return text
}

// checkBudget: the fold must fit the memory tasks may use.
func (p *structurePage) checkBudget(pl *foldPlan) {
	if len(pl.lengths) > 0 && p.budgetMB > 0 && pl.memMB > p.budgetMB {
		pl.problems = append(pl.problems, fmt.Sprintf("This fold needs about %.1f GB of memory but tasks may use %.1f GB. "+
			"Fold shorter windows, fewer windows at once (Advanced), or raise Memory in Preferences.",
			float64(pl.memMB)/1024, float64(p.budgetMB)/1024))
	}
}

// stParseRegion reads one excised fragment, not a single-reference folding window.
func stParseRegion(text string, length int, label string) (core.Region, string) {
	text = strings.TrimSpace(text)
	if text == "" {
		return core.Region{}, label + ": enter it as start-end, for example 1-45."
	}
	m := stWindowLine.FindStringSubmatch(text)
	if m == nil {
		return core.Region{}, label + ": " + text + " is not start-end, for example 1-45."
	}
	start, _ := strconv.Atoi(m[1])
	end, _ := strconv.Atoi(m[2])
	if start > end {
		return core.Region{}, label + ": " + text + ": start must not exceed end."
	}
	switch {
	case start < 1 || (length > 0 && end > length):
		return core.Region{}, fmt.Sprintf("%s: %d-%d is outside 1-%s.", label, start, end, FormatNumber(int64(length)))
	case end-start+1 < stKernels.FoldText.MinSequenceNT:
		return core.Region{}, fmt.Sprintf("%s: at least %d nt.", label, stKernels.FoldText.MinSequenceNT)
	}
	return core.Region{Start: uint64(start), End: uint64(end)}, ""
}

// twoRegions reads the form's two regions (region 2 on gene2, else on the
// RNA of region 1); ok when both are valid. Their problems go to the plan.
func (p *structurePage) twoRegions(pl *foldPlan) (r1, r2 core.Region, ok bool) {
	gene2 := nameOr(p.gene2, p.gene)
	ref2, length2 := p.rnaReference(true)
	if ref2 != nil {
		pl.referenceID2 = ref2.ID
	}
	r1, err1 := stParseRegion(p.region1, pl.length, "Region 1")
	r2, err2 := stParseRegion(p.region2, length2, "Region 2")
	for _, e := range []string{err1, err2} {
		if e != "" && pl.length > 0 {
			pl.problems = append(pl.problems, e)
		}
	}
	if pl.referenceID != "" && (pl.referenceID2 == "" || length2 <= 0) {
		pl.problems = append(pl.problems, "Choose a mapped RNA and its reference for Region 2.")
	} else if pl.referenceID != "" && pl.referenceID != pl.referenceID2 {
		pl.problems = append(pl.problems, "Both regions must be on RNAs of one reference, the reference of the samples.")
	}
	r1.GeneID, r2.GeneID = p.gene, gene2
	return r1, r2, err1 == "" && err2 == "" && pl.length > 0 && length2 > 0 && pl.referenceID != "" && pl.referenceID == pl.referenceID2
}

// cofoldPlan: two regions folded as two strands (one RNA or two RNAs of one
// reference), with CPLcofold and the chimeras (the web's two-region CPLfold
// layout) or with RNAcofold from their sequences alone.
func (p *structurePage) cofoldPlan(pl *foldPlan) {
	r1, r2, ok := p.twoRegions(pl)
	mode, one := "cofold", uint32(1)
	pl.req = core.TaskStartRequest{Kind: "structure", SampleIDs: pl.ids, GeneID: &pl.gene, Mode: &mode,
		Regions: []core.Region{r1, r2}, Workers: &one}
	pl.what, pl.windows, pl.lengths = "2 regions as two strands", nil, nil
	if ok {
		pl.lengths = []int{int(r1.End - r1.Start + 1), int(r2.End - r2.Start + 1)}
	}
	pl.limits = []string{"Region 1 is strand A and region 2 strand B, each 5′→3′; the sequence between them is not folded."}
	if p.engine == engineRNAcofold {
		p.rnacofoldPlan(pl)
		return
	}
	engine := engineCPLcofold
	pl.req.Engine, pl.req.Parameters, pl.pk = &engine, p.cplParameters(pl, p.pseudoknot), p.pseudoknot
	if ok {
		pl.memMB = core.StructureClaimMB(pl.lengths[0]+pl.lengths[1], p.pseudoknot, 1)
		pl.req.MemMB = &pl.memMB
	}
	pl.limits = append(pl.limits, "Chimeras with one arm in each region join the strands; chimeras with both arms in one region are evidence within it.",
		stReadSupport)
	if p.cplcofoldHomodimerChoice() && p.homodimerOnly {
		pl.limits = append(pl.limits, "Homodimer filter active: only HYB rows marked as homodimers (overlap score ≥ 5) contribute.")
	}
	if !p.pseudoknot {
		pl.limits = append(pl.limits, "Pseudoknots are off: crossing pairs are not predicted.")
	}
}

func (p *structurePage) cplParameters(pl *foldPlan, pk bool) map[string]any {
	e := engineSettings(p.engine)
	if !e.hasModel(p.model) {
		var names []string
		for _, m := range e.Models {
			names = append(names, m.Value)
		}
		slices.Sort(names)
		name := "CPLfold"
		if p.engine == engineCPLcofold {
			name = "CPLcofold"
		}
		pl.problems = append(pl.problems, name+" uses the "+strings.Join(names, " or ")+" energy model: choose one under Advanced settings.")
	}
	e.Ranges["beamSize"].check(pl, "Beam size", p.beam, true)
	e.Ranges["maxPhase1"].check(pl, "Phase-1 candidates", p.phase1, true)
	e.Ranges["energyDelta"].check(pl, "Energy window", p.delta, false)
	e.Ranges["alpha"].check(pl, "Evidence weight", p.alpha, false)
	e.Ranges["beta"].check(pl, "Pseudoknot beta", p.beta, false)
	params := map[string]any{"alpha": p.alpha, "beam": int(p.beam), "max_phase1": int(p.phase1),
		"energy_delta": p.delta, "beta": p.beta, "energy_model": p.model, "allow_pseudoknot": pk,
		"support_kernel": stKernels.DefaultKernel}
	if p.cplcofoldHomodimerChoice() && p.homodimerOnly {
		params["homodimer_only"] = true
	}
	return params
}

// cplcofoldHomodimerChoice: CPLcofold of two regions of one RNA offers the
// homodimer filter, as the web's cplcofoldHomodimerChoice (COMRADES offers
// it under its settings).
func (p *structurePage) cplcofoldHomodimerChoice() bool {
	return p.engine == engineCPLcofold && p.src.kind == stSourceReference && p.gene != "" && nameOr(p.gene2, p.gene) == p.gene
}

// ---- the sequence source

// Sequence sources, as the web's RNA Structure page.
const (
	stSourceReference = "" // a region of a reference RNA (the default)
	stSourceRecord    = "record"
	stSourcePaste     = "paste"
	// stRecordChoices is how many HYB records the source offers, as the web.
	stRecordChoices = 500
	// stViennaMaxNT is ViennaRNA MFE's longest sequence (pipeline/hyb2analysis/vienna.py MAX_VIENNA_NT).
	stViennaMaxNT = 30_000
)

var (
	stSourceLabels = []string{"Reference region", "HYB record sequence", "Paste sequence"}
	stSourceKinds  = []string{stSourceReference, stSourceRecord, stSourcePaste}
)

// stSource is what a fold reads its sequence from: a region of a reference
// RNA (the form's RNA, windows or regions), the sequence of one HYB record
// of the samples, or pasted sequences (RNA A and RNA B for CPLcofold).
type stSource struct {
	kind              string // one of stSourceKinds
	pasted, pastedTwo string
	// record is the chosen HYB record; records are the ones offered, read
	// for recordsKey (the samples).
	record  *hybridRow
	records []hybridRow
	// pending is a record sent by Explore: chosen once the records are read,
	// and offered first when it is not among them.
	pending    *hybridRow
	recordsKey string
	recordsErr string
	loading    bool
}

// Strip formatting before interpreting strand breaks: a FASTA title may contain '&'.
func stCleanSequence(text string, pasted bool) (string, int) {
	rules := stKernels.FoldText
	var b strings.Builder
	headers := 0
	for _, line := range strings.Split(strings.ReplaceAll(text, "\r", "\n"), "\n") {
		if pasted && strings.HasPrefix(strings.TrimLeft(line, rules.Space), rules.Header) {
			headers++
			continue
		}
		for _, r := range line {
			if strings.ContainsRune(rules.Space, r) || (pasted && strings.ContainsRune(rules.Numbers, r)) {
				continue
			}
			if r >= 'a' && r <= 'z' {
				r -= 'a' - 'A'
			}
			if alias, ok := rules.Aliases[string(r)]; ok {
				b.WriteString(alias)
			} else {
				b.WriteRune(r)
			}
		}
	}
	return b.String(), headers
}

func stInvalidBases(seq string) []string {
	var bad []string
	for _, r := range seq {
		if !strings.ContainsRune(stKernels.FoldText.Alphabet, r) && !slices.Contains(bad, string(r)) {
			bad = append(bad, string(r))
		}
	}
	return bad
}

// stStrand checks a normalized sequence against its source/layout's minimum.
// name identifies the input in a problem; it does not select the length rule.
func stStrand(seq, name string, minNT int, pl *foldPlan) string {
	bad := stInvalidBases(seq)
	switch {
	case len(bad) > 0:
		pl.problems = append(pl.problems, fmt.Sprintf("%s: only A, C, G and U are accepted (T is read as U); remove %s.",
			name, strings.Join(bad, ", ")))
	case len(seq) < minNT:
		pl.problems = append(pl.problems, fmt.Sprintf("%s: at least %d nt.", name, minNT))
	default:
		return seq
	}
	return ""
}

// stRecordName is how a HYB record is named: its read name (column 1 of
// the .hyb line), else its row.
func stRecordName(r hybridRow) string {
	if name := strings.Join(strings.Fields(r.Name), "_"); name != "" {
		return name
	}
	return fmt.Sprintf("#%d", r.ID)
}

// stHybridLabel is a record in the choice list, as the web's
// "id · RNA one–RNA two", with its arms and reads.
func stHybridLabel(r hybridRow) string {
	return fmt.Sprintf("%s · %s %d–%d / %s %d–%d · %s read%s", stRecordName(r), r.Gene1, r.Start1, r.End1,
		r.Gene2, r.Start2, r.End2, FormatNumber(int64(r.Reads)), plural(r.Reads))
}

// setSource switches the sequence source. A pasted or record sequence is
// folded whole, so "What to fold" goes back to the whole RNA.
func (p *structurePage) setSource(kind string) {
	p.src.kind = kind
	if kind != stSourceReference {
		p.mode = "genome"
	}
}

// loadRecords reads the HYB records offered for the samples (most
// supported first), with their sequences, from the analysis index.
func (p *structurePage) loadRecords() {
	a := p.a
	ids := p.evidenceIDs()
	key := a.Project.Path + "\x00" + strings.Join(ids, "\x00")
	if len(ids) == 0 || key == p.src.recordsKey {
		return
	}
	// other samples, other records: the chosen one is chosen again
	p.src.recordsKey, p.src.records, p.src.recordsErr, p.src.loading, p.src.record = key, nil, "", true, nil
	path := a.Project.Path
	a.Go(func() func() {
		raw, err := a.B.Query(path, "analysis_hybrids", core.Obj{"sample_ids": ids, "filters": core.Obj{},
			"limit": stRecordChoices, "offset": 0, "order": "support", "with_sequence": true})
		var rows []hybridRow
		if err == nil {
			got, _ := raw.(map[string]any)
			err = model.Decode(got["rows"], &rows)
		}
		return func() {
			if p.src.recordsKey != key {
				return
			}
			p.src.loading = false
			if err != nil {
				p.src.recordsErr = err.Error()
				return
			}
			p.src.records = rows
			if r := p.src.pending; r != nil {
				p.src.pending = nil
				found := false
				for i := range rows {
					if rows[i].ID == r.ID && rows[i].Name == r.Name {
						p.src.record, found = &rows[i], true
						break
					}
				}
				if !found {
					p.src.records = append([]hybridRow{*r}, rows...)
					p.src.record = &p.src.records[0]
				}
			}
		}
	})
}

// sequencePlan: a pasted or HYB record sequence folded whole with ViennaRNA
// MFE, or two pasted strands with RNAcofold, from the sequence alone: as
// the web, the chimeras guide only the fold of a reference region.
func (p *structurePage) sequencePlan() foldPlan {
	a := p.a
	pl := foldPlan{ids: p.evidenceIDs(), evidence: p.evidenceLabel()}
	switch {
	case len(a.SelectionOptions()) == 0:
		pl.problems = append(pl.problems, "No sample has been analysed yet: run the pipeline on the Data page first, then come back.")
	case len(pl.ids) == 0:
		pl.problems = append(pl.problems, "Choose the samples the fold is filed with; their chimeric reads are not used.")
	case a.Project.Reference(p.selectedReferenceID()) == nil:
		pl.problems = append(pl.problems, "The selected samples must share one reference. Choose samples mapped to the same reference.")
	}
	cofold, record := p.engine == engineRNAcofold, p.src.kind == stSourceRecord
	var strands []string
	switch {
	case record && cofold:
		pl.problems = append(pl.problems, "A HYB record is one chimeric read, not two strands: paste RNA A and RNA B for RNAcofold, or choose One region.")
	case record:
		r := p.src.record
		switch {
		case r == nil:
			pl.problems = append(pl.problems, "Choose the HYB record whose sequence to fold.")
		case r.Sequence == "":
			pl.problems = append(pl.problems, "This record's sequence cannot be read: its .hyb file changed after the index was built. "+
				"Rebuild the index on the Data page, or paste the sequence.")
		default:
			seq, _ := stCleanSequence(r.Sequence, false)
			if s := stStrand(seq, "The record's sequence", stKernels.FoldText.MinSequenceNT, &pl); s != "" {
				strands = []string{s}
			}
			pl.gene, pl.source = "record_"+stRecordName(*r), "HYB record "+stRecordName(*r)
		}
	case cofold:
		one, h1 := stCleanSequence(p.src.pasted, true)
		two, h2 := stCleanSequence(p.src.pastedTwo, true)
		minNT := stKernels.FoldText.MinSequenceNT
		if h1 > 1 || h2 > 1 {
			pl.problems = append(pl.problems, "Paste only one FASTA record per sequence box.")
			break
		}
		if strings.Contains(one, "&") && strings.TrimSpace(two) == "" {
			one, two, _ = strings.Cut(one, "&") // A&B in the RNA A box
		}
		if strings.TrimSpace(one) == "" || strings.TrimSpace(two) == "" {
			pl.problems = append(pl.problems, "Paste RNA A and RNA B, or A&B in the RNA A box.")
		} else if s1, s2 := stStrand(one, "RNA A", minNT, &pl), stStrand(two, "RNA B", minNT, &pl); s1 != "" && s2 != "" {
			strands = []string{s1, s2}
		}
		pl.gene, pl.source = "pasted", "pasted RNA A + RNA B"
	default:
		seq, headers := stCleanSequence(p.src.pasted, true)
		if headers > 1 {
			pl.problems = append(pl.problems, "Paste only one FASTA record per sequence box.")
		} else if seq == "" {
			pl.problems = append(pl.problems, "Paste the RNA sequence to fold (A, C, G, U; T is read as U).")
		} else if s := stStrand(seq, "The pasted sequence", stKernels.FoldText.MinPastedNT, &pl); s != "" {
			strands = []string{s}
		}
		pl.gene, pl.source = "pasted_sequence", "pasted sequence"
	}
	for _, s := range strands {
		pl.lengths = append(pl.lengths, len(s))
		pl.length += len(s)
	}
	if pl.length > 0 {
		pl.source += ", " + pl.span()
	}
	source, mode, one := nameOr(p.src.kind, stSourcePaste), "genome", uint32(1)
	pl.req = core.TaskStartRequest{Kind: "structure", SampleIDs: pl.ids, GeneID: &pl.gene, Mode: &mode, Source: &source, Workers: &one}
	if len(strands) > 0 {
		pl.req.Sequence = &strands[0]
	}
	if len(strands) == 2 {
		pl.req.SequenceTwo = &strands[1]
	}
	pl.what = "the pasted sequence"
	if record {
		pl.what = "the record's sequence"
	}
	if cofold {
		pl.what, pl.limits = "2 pasted strands", []string{"RNA A is strand A and RNA B strand B, each 5′→3′."}
		p.rnacofoldPlan(&pl)
	} else {
		p.viennaPlan(&pl)
		pl.limits = []string{"ViennaRNA MFE folds the sequence alone; hard pairs are positions on it.",
			"No pseudoknots: ViennaRNA returns a nested structure."}
		if pl.length > stViennaMaxNT {
			pl.problems = append(pl.problems, fmt.Sprintf("ViennaRNA MFE folds at most %s nt; paste a shorter sequence.",
				FormatNumber(stViennaMaxNT)))
		}
	}
	if record {
		pl.limits = append(pl.limits, "A HYB record's sequence is one chimeric read, both arms joined: not necessarily a whole RNA or a region of it.")
	}
	p.checkBudget(&pl)
	return pl
}

// sourceField: where a sequence-only fold's sequence comes from, and the
// record or pasted sequences when it is not a reference region.
func (p *structurePage) sourceField(c *ui.Context, pl foldPlan) {
	t := c.Theme()
	cofold := p.engine == engineRNAcofold
	labels, kinds := stSourceLabels, stSourceKinds
	if cofold {
		// a record is one chimeric read, not two strands
		labels, kinds = []string{labels[0], labels[2]}, []string{kinds[0], kinds[2]}
	}
	current := labels[0]
	for i, k := range kinds {
		if k == p.src.kind {
			current = labels[i]
		}
	}
	Field(c, "Sequence source", func() {
		if ui.Select(c.Key("st-source"), &current, labels).FillWidth().Label("Sequence source").Changed() {
			for i, l := range labels {
				if l == current {
					p.setSource(kinds[i])
				}
			}
		}
		switch p.src.kind {
		case stSourceRecord:
			p.recordChoice(c)
		case stSourcePaste:
			first := "Paste RNA sequence"
			if cofold {
				first = "RNA A sequence (strand A)"
			}
			ui.TextArea(c.Key("st-paste"), &p.src.pasted).Lines(3, 8).Font("monospace").Placeholder("ACGU…").Label(first)
			if cofold {
				ui.TextArea(c.Key("st-paste2"), &p.src.pastedTwo).Lines(2, 6).Font("monospace").Placeholder("ACGU…").
					Label("RNA B sequence (strand B)")
				ui.Text(c, "The first box is RNA A. Alternatively paste A&B there and leave RNA B empty.").
					FontSize(12).TextColor(t.TextMuted)
			} else {
				ui.Text(c, "A, C, G and U; T is read as U, spaces and a FASTA header line are ignored.").
					FontSize(12).TextColor(t.TextMuted)
			}
		}
		if p.src.kind != stSourceReference && len(pl.lengths) > 0 {
			ui.Text(c, pl.span()).FontSize(FontSmall).TextColor(t.TextMuted)
		}
	})
}

// recordChoice: the HYB records of the samples, most supported first.
func (p *structurePage) recordChoice(c *ui.Context) {
	t := c.Theme()
	p.loadRecords()
	switch {
	case p.src.loading:
		ui.Spinner(c).Label("Loading the HYB records…")
		return
	case p.src.recordsErr != "":
		ui.Text(c, "Could not read the HYB records: "+p.src.recordsErr+". Check that the samples' index is built (Data page).").
			FontSize(12).TextColor(t.Danger)
		return
	case len(p.src.records) == 0:
		ui.Text(c, "No HYB records for these samples. Choose other samples, or paste the sequence.").
			FontSize(12).TextColor(t.TextMuted)
		return
	}
	labels := []string{"Choose a record"}
	rows := map[string]int{}
	current := labels[0]
	for i, r := range p.src.records {
		label := stHybridLabel(r)
		if _, seen := rows[label]; seen {
			label += fmt.Sprintf(" (row %d)", r.Index+1)
		}
		labels = append(labels, label)
		rows[label] = i
		if p.src.record != nil && p.src.record.Index == r.Index {
			current = label
		}
	}
	if ui.Select(c.Key("st-record"), &current, labels).FillWidth().Label("HYB record").Tooltip(current).Changed() {
		p.src.record = nil
		if i, ok := rows[current]; ok {
			r := p.src.records[i]
			p.src.record = &r
		}
	}
	Notice(c, "Hybrid-read sequence: the chimeric sequence stored in the record, not necessarily a complete reference RNA or region.", t.Warning)
}

// span of the folded region: "10,807 nt" or "3,000 + 400 nt".
func (pl foldPlan) span() string {
	parts := make([]string, len(pl.lengths))
	total := 0
	for i, n := range pl.lengths {
		parts[i] = FormatNumber(int64(n))
		total += n
	}
	if len(parts) > 4 {
		return FormatNumber(int64(total)) + " nt in all"
	}
	return strings.Join(parts, " + ") + " nt"
}

// ---- the setup

// setupCard is the Setup card, as the web's Setup panel: the form, then
// across the card the check; Run fold is pinned below the page while the
// card is open (runBar). While a result is shown it can fold to the setup
// in one line, as it does when a fold started here arrives.
func (p *structurePage) setupCard(c *ui.Context) {
	t := c.Theme()
	foldable, open := p.viewA != "", p.setupOpen()
	card := Card(c, "", func() {
		ui.Row(c).Gap(Space3).AlignItems(ui.Center).Children(func() {
			ui.Text(c, "Setup").FontSize(FontTitle).Bold()
			if open {
				ui.Spacer(c)
			} else {
				line := p.setupLine(p.plan())
				ui.Text(c, line).FontSize(FontSmall).TextColor(t.TextMuted).SingleLine().
					Grow(1).Shrink(1).MinWidth(0).Tooltip(line)
			}
			if foldable {
				label := map[bool]string{true: "Hide setup", false: "Edit setup"}[open]
				if ui.Button(c.Key("st-setup-toggle"), label).Expanded(open).Clicked() {
					p.setupHidden = open
				}
			}
		})
		if !open {
			// the fold started here stays in view until it succeeds
			if task, ok := p.a.Tasks[p.lastTask]; p.starting || p.startErr != "" || ok && task.Status != "succeeded" {
				p.status(c)
			}
			return
		}
		p.form(c)
		ui.Divider(c)
		p.check(c, p.plan()) // after the form, whose controls may have changed it
	})
	// Cmd+Enter (Ctrl+Enter) runs the fold from anywhere in the setup.
	card.OnShortcut(ui.Cmd, ui.KeyEnter, func() {
		if len(p.plan().problems) == 0 {
			p.runFold()
		}
	})
}

// form is the setup's form: in a wide window Sequence, with Options under
// it, beside Method; in a narrow one the three in the web's order,
// Sequence, Method, Options.
func (p *structurePage) form(c *ui.Context) {
	t := c.Theme()
	pl := p.plan()
	w, _ := p.a.ContentSize()
	ui.Column(c).Gap(Space3).Children(func() {
		intro := "Predict the secondary structure of one RNA"
		if p.twoRegionsForm() {
			intro = "Fold two regions, of one RNA or of two RNAs"
		}
		if stGuidedEngine(p.engine) {
			intro += ", guided by the chimeric reads of your samples."
		} else {
			intro += ", from the sequence alone."
		}
		ui.Text(c, intro).FontSize(FontSmall).TextColor(t.TextMuted)
		if p.prefillNote != "" {
			Notice(c, p.prefillNote, t.Accent)
		}
		sequence := func() {
			stColumnTitle(c, "Sequence")
			p.regionsField(c)
			p.inputs(c, pl)
			p.previewPanel(c, pl)
		}
		method := func() {
			stColumnTitle(c, "Method")
			p.stepFields(c)
			p.samplesField(c, pl)
		}
		options := func() {
			stColumnTitle(c, "Options")
			p.topologyField(c)
			switch {
			case p.engine == engineIRIS:
				p.irisAdvanced(c)
			case stCPL(p.engine):
				p.advanced(c)
			default:
				p.viennaAdvanced(c)
			}
		}
		if w < stWideMin {
			sequence()
			ui.Divider(c)
			method()
			ui.Divider(c)
			options()
			return
		}
		ui.Row(c).Gap(Space6).AlignItems(ui.Start).Children(func() {
			ui.Column(c).Grow(1).Basis(0).MinWidth(0).Gap(Space3).Children(func() {
				sequence()
				ui.Divider(c)
				options()
			})
			ui.Divider(c)
			ui.Column(c).Grow(1).Basis(0).MinWidth(0).Gap(Space3).Children(method)
		})
	})
}

// setupOpen: the setup shows its form, as it does until a result is
// shown and again after Edit setup.
func (p *structurePage) setupOpen() bool { return p.viewA == "" || !p.setupHidden }

// stColumnTitle heads a column of the setup, as the web's SEQUENCE, METHOD
// and OPTIONS.
func stColumnTitle(c *ui.Context, title string) {
	ui.Text(c, strings.ToUpper(title)).FontSize(11).Bold().TextColor(c.Theme().TextMuted)
}

// setupLine is the setup in one line, for the folded card, as the web's
// structureSetupSummary: the algorithm, what it folds and the evidence.
func (p *structurePage) setupLine(pl foldPlan) string {
	algorithm, _, _ := strings.Cut(stAlgorithmLabels[p.engine], " · ")
	parts := []string{algorithm}
	if p.src.kind == stSourceReference && pl.gene != "" {
		parts = append(parts, pl.gene)
	}
	if len(pl.lengths) > 0 {
		parts = append(parts, pl.what+", "+pl.span())
	}
	switch {
	case !stGuidedEngine(p.engine):
		parts = append(parts, "sequence only")
	case pl.evidence != "":
		parts = append(parts, "evidence "+pl.evidence)
	}
	if stCPL(p.engine) {
		parts = append(parts, map[bool]string{true: "pseudoknots allowed", false: "secondary only"}[p.pseudoknot])
	}
	return strings.Join(parts, " · ")
}

// inputs: the sequence source (sequence only), the RNA or two regions and
// what to fold.
func (p *structurePage) inputs(c *ui.Context, pl foldPlan) {
	a := p.a
	t := c.Theme()
	var geneLabels []string
	type rnaChoice struct{ name, reference string }
	names := map[string]rnaChoice{}
	counts := map[string]int{}
	for _, r := range a.Project.References {
		for _, s := range r.RNAs() {
			counts[s.Name]++
		}
	}
	firstRef, _ := p.rnaReference(false)
	secondRef, _ := p.rnaReference(true)
	current, second := "", ""
	for _, r := range a.Project.References {
		for _, s := range r.RNAs() {
			label := s.Name + " · " + FormatNumber(int64(s.Length)) + " nt"
			if counts[s.Name] > 1 {
				label += " · " + stReferenceName(&r)
				if r.Label != "" && r.Label != r.ID {
					label += " (" + r.ID + ")"
				}
			}
			geneLabels = append(geneLabels, label)
			names[label] = rnaChoice{s.Name, r.ID}
			if s.Name == p.gene && firstRef != nil && r.ID == firstRef.ID {
				current = label
			}
			if s.Name == nameOr(p.gene2, p.gene) && secondRef != nil && r.ID == secondRef.ID {
				second = label
			}
		}
	}
	guided, twoRegions := stGuidedEngine(p.engine), p.twoRegionsForm()
	first := "RNA" // as the web
	if twoRegions {
		first = "Region 1 (strand A)"
	}
	if !guided {
		p.sourceField(c, pl) // the chimeras guide only the fold of a reference region
	}
	if p.src.kind != stSourceReference {
		return // a pasted or record sequence is folded whole
	}
	width, _ := a.ContentSize()
	column := stSetupColumn(width)
	Field(c, first, func() {
		rnaPicker(c.Key("st-gene"), &current, geneLabels, "RNA to fold",
			func() { p.gene, p.referenceID = names[current].name, names[current].reference }).FillWidth().Tooltip(current)
		stFullName(c, current, column)
		if twoRegions {
			ui.TextInput(c.Key("st-region1"), &p.region1).Placeholder("start-end, e.g. 1-45").Label("Region 1")
		}
	})
	region2 := func(label string) {
		Field(c, label, func() {
			rnaPicker(c.Key("st-gene2"), &second, geneLabels, "Region 2 RNA",
				func() { p.gene2, p.referenceID2 = names[second].name, names[second].reference }).FillWidth().Tooltip(second)
			stFullName(c, second, column)
			ui.TextInput(c.Key("st-region2"), &p.region2).Placeholder("start-end, e.g. 1086-1134").Label("Region 2")
			if p.cplcofoldHomodimerChoice() {
				ui.Checkbox(c.Key("st-cofold-homodimer"), &p.homodimerOnly, "Homodimer proxies only (both arms on one RNA, overlap ≥ 5)")
			}
			note := "The same RNA as region 1: an intramolecular interaction. Another RNA: an intermolecular one."
			switch p.engine {
			case engineComrades:
				note += " The same region twice, with homodimer proxies only (COMRADES settings): a homodimer."
			case engineCPLcofold:
				note += " The same region twice, with homodimer proxies only: a homodimer."
			}
			if len(pl.lengths) == 2 {
				note = pl.span() + " · " + note
			}
			ui.Text(c, note).FontSize(FontSmall).TextColor(t.TextMuted)
		})
	}
	if twoRegions {
		region2("Region 2 (strand B)")
	} else {
		p.whatToFold(c, pl)
	}
}

// stFullName shows label in full under its picker, width w, when the
// picker cuts it.
func stFullName(c *ui.Context, label string, w float32) {
	t := c.Theme()
	// the picker's padding, gap and arrow (rnaPicker)
	chrome := 2*t.Space(2.5) + t.Space(1.5) + t.Space(2.5) + 2
	if tw, _ := c.MeasureText(0, ui.Span{Text: label, Size: t.FontSize}); label != "" && tw+chrome > w {
		ui.Text(c, label).FontSize(FontSmall).TextColor(t.TextMuted)
	}
}

// samplesField: the samples whose chimeric reads guide the fold, or whose
// reference a sequence-only fold reads.
func (p *structurePage) samplesField(c *ui.Context, pl foldPlan) {
	t := c.Theme()
	options := p.a.SelectionOptions()
	// unique labels: two samples of one label and condition stay apart
	evLabels := SelectionLabels(options)
	keys := map[string]string{}
	currentEv := ""
	for i, o := range options {
		keys[evLabels[i]] = o.Key
		if o.Key == p.evidence {
			currentEv = evLabels[i]
		}
	}
	evidenceLabel := "Samples: their chimeric reads guide the fold"
	switch {
	case !stGuidedEngine(p.engine) && p.src.kind != stSourceReference:
		evidenceLabel = "Samples (their chimeric reads are not used)"
	case !stGuidedEngine(p.engine):
		evidenceLabel = "Samples (their reference is folded)"
	}
	Field(c, evidenceLabel, func() {
		if len(evLabels) == 0 {
			ui.Text(c, "No analysed samples yet. Run the pipeline on the Data page; analysed samples and conditions appear here.").
				FontSize(12).TextColor(t.TextMuted)
			return
		}
		ui.Select(c.Key("st-evidence"), &currentEv, evLabels).FillWidth().Label("Samples for this fold").
			OnChange(func() { p.evidence, p.pinned = keys[currentEv], nil })
		switch {
		case p.pinned != nil:
			ui.Row(c).Gap(Space2).AlignItems(ui.Center).Wrap().Children(func() {
				ui.Text(c, "Samples sent with the fold request: "+p.sampleNames(pl.ids)).FontSize(FontSmall).TextColor(t.TextMuted).Grow(1)
				if ui.Button(c, "Use the selection").Tooltip("Take the evidence chosen above instead").Clicked() {
					p.pinned = nil
				}
			})
		case len(pl.ids) > 0:
			ui.Text(c, "Samples: "+p.sampleNames(pl.ids)).FontSize(FontSmall).TextColor(t.TextMuted)
		}
	})
}

// whatToFold: the whole RNA or windows of one region.
func (p *structurePage) whatToFold(c *ui.Context, pl foldPlan) {
	t := c.Theme()
	Field(c, "What to fold", func() {
		ui.RadioGroup(c.Key("st-mode"), func() {
			ui.Radio(c, &p.mode, "genome", "The whole RNA")
			ui.Radio(c, &p.mode, "windows", "Windows of the RNA")
		}).Label("What to fold")
		if text := p.limitText(pl); text != "" {
			ui.Text(c, text).FontSize(FontSmall).TextColor(t.TextMuted)
		}
	})
	if p.mode == "windows" {
		label := fmt.Sprintf("Windows: start-end, one per line (1-based, inclusive; at least %d nt)", stKernels.FoldText.MinWindowNT)
		Field(c, label, func() {
			ui.TextArea(c.Key("st-windows"), &p.windows).Lines(3, 8).Font("monospace").
				Placeholder("e.g.\n1-400\n2300-2700").Label("Windows")
			if len(pl.lengths) > 0 {
				ui.Text(c, pl.what+": "+pl.span()).FontSize(FontSmall).TextColor(t.TextMuted)
			}
		})
	}
}

// topologyField: CPLfold's and CPLcofold's choice of pseudoknots, under
// Options as on the web.
func (p *structurePage) topologyField(c *ui.Context) {
	if !stCPL(p.engine) {
		return
	}
	Field(c, "Structure topology", func() {
		// p.topology follows p.pseudoknot when something else set it
		if p.topology == "" || p.pseudoknot != p.lastPK {
			p.topology = map[bool]string{true: "pseudoknot", false: "secondary"}[p.pseudoknot]
		}
		ui.RadioGroup(c.Key("st-topology"), func() {
			ui.Radio(c, &p.topology, "pseudoknot", "Allow pseudoknots: run Phase 2 to search for crossing base pairs")
			ui.Radio(c, &p.topology, "secondary", "Secondary structure only: Phase 1 candidates, no pseudoknot search")
		}).Label("Structure topology")
		p.pseudoknot = p.topology == "pseudoknot"
		p.lastPK = p.pseudoknot
		note := "CPLfold can search crossing pairs. ViennaRNA remains pseudoknot-free."
		if p.engine == engineCPLcofold {
			note = "CPLcofold can search crossing pairs. RNAcofold remains pseudoknot-free."
		}
		ui.Text(c, note).FontSize(FontSmall).TextColor(c.Theme().TextMuted)
	})
}

// ---- the setup steps

// The setup's three steps, as the web's (web/analysis-data.js
// structureSteps): Evidence (guided by the samples' chimeras, or the
// sequence only), Regions (one, or two) and the Algorithm they offer.
// p.engine is the algorithm; COMRADES of two regions is p.mode "paired".

// stAlgorithms are the algorithms an Evidence and Regions step offer,
// default first: Hyb2's own, then those for comparison; without the
// chimeras, ViennaRNA's MFE.
func stAlgorithms(guided, two bool) []string {
	switch {
	case guided && two:
		return []string{engineCPLcofold, engineComrades}
	case guided:
		return []string{engineCPLfold, engineComrades, engineIRIS}
	case two:
		return []string{engineRNAcofold}
	}
	return []string{engineVienna}
}

// stAlgorithmLabels name the algorithms in the Algorithm step, as the web.
var stAlgorithmLabels = map[string]string{
	engineCPLfold:   "CPLfold · Hyb2",
	engineCPLcofold: "CPLcofold · Hyb2",
	engineComrades:  "COMRADES · for comparison",
	engineIRIS:      "IRIS · for comparison",
	engineVienna:    "ViennaRNA MFE",
	engineRNAcofold: "RNAcofold",
}

// stAlgorithmNotes say what each algorithm does.
var stAlgorithmNotes = map[string]string{
	engineCPLfold:   "Hyb2's fold: the chimeras become a bonus matrix that guides a beam search of Turner energies; pseudoknots are optional.",
	engineCPLcofold: "Hyb2's fold of two strands: chimeras with one arm in each region join them.",
	engineComrades:  "HYB2 COMRADES variant: RNAduplex arm-pair stems, fitted as hard pairs with ViennaRNA, or with mfold on macOS and Linux (COMRADES settings); two regions are joined by the original 100-nt spacer.",
	engineIRIS:      "A weighted ensemble of one to three structures built from the stems the chimeras support.",
	engineVienna:    "The minimum-free-energy structure of the sequence alone, with optional hard pairs.",
	engineRNAcofold: "The minimum-free-energy structure of the two strands, from their sequences alone.",
}

// stGuidedEngine: the algorithm folds with the samples' chimeras.
func stGuidedEngine(engine string) bool { return engine != engineVienna && engine != engineRNAcofold }

// stCPL: CPLfold or CPLcofold, the web's "CPLfold" engine.
func stCPL(engine string) bool { return engine == engineCPLfold || engine == engineCPLcofold }

// twoRegionsForm: the form folds two regions (or two pasted strands).
func (p *structurePage) twoRegionsForm() bool {
	return p.engine == engineCPLcofold || p.engine == engineRNAcofold || (p.engine == engineComrades && p.mode == "paired")
}

// setSteps sets the Evidence and Regions steps. As the web's
// setStructureSteps, the algorithm is kept while they still offer it, else
// it becomes their default.
func (p *structurePage) setSteps(guided, two bool) {
	if offered := stAlgorithms(guided, two); !slices.Contains(offered, p.engine) {
		p.engine = offered[0]
	}
	switch {
	case p.engine == engineComrades && two:
		p.mode = "paired"
	case p.mode == "paired" && !two:
		p.mode = "genome"
	}
	p.engineChanged()
}

// stepFields draws the Method column's steps: 1 Evidence, then 3 the
// Algorithm that it and the Regions step offer.
func (p *structurePage) stepFields(c *ui.Context) {
	t := c.Theme()
	guided, two := stGuidedEngine(p.engine), p.twoRegionsForm()
	evidence := map[bool]string{true: "guided", false: "sequence"}[guided]
	Field(c, "Evidence", func() {
		ui.RadioGroup(c.Key("st-step-evidence"), func() {
			ui.Radio(c, &evidence, "guided", "Guided by HYB chimeras").OnChange(p.changeSteps(true, two))
			ui.Radio(c, &evidence, "sequence", "Sequence only").OnChange(p.changeSteps(false, two))
		}).Label("Evidence")
	})
	Field(c, "Algorithm", func() {
		ui.RadioGroup(c.Key("st-engine"), func() {
			for _, engine := range stAlgorithms(guided, two) {
				ui.Radio(c, &p.engine, engine, stAlgorithmLabels[engine]).OnChange(func() { p.setSteps(guided, two) })
			}
		}).Label("Algorithm")
		ui.Text(c, stAlgorithmNotes[p.engine]).FontSize(FontSmall).TextColor(t.TextMuted)
	})
}

// regionsField draws step 2, Regions: one region or two. It heads the
// Sequence column, above the region inputs it decides, so Method beside
// them does not ask for the regions again.
func (p *structurePage) regionsField(c *ui.Context) {
	guided, two := stGuidedEngine(p.engine), p.twoRegionsForm()
	regions := map[bool]string{true: "two", false: "one"}[two]
	Field(c, "Regions", func() {
		ui.RadioGroup(c.Key("st-step-regions"), func() {
			ui.Radio(c, &regions, "one", "One region").OnChange(p.changeSteps(guided, false))
			ui.Radio(c, &regions, "two", "Two regions").OnChange(p.changeSteps(guided, true))
		}).Label("Regions")
		ui.Text(c, "One region: the whole RNA or windows of it. Two regions: of one RNA or of two RNAs.").
			FontSize(FontSmall).TextColor(c.Theme().TextMuted)
	})
}

// changeSteps sets new Evidence and Regions steps. As the web, the
// homodimer filter belongs to them: a step change drops it, another
// algorithm for them keeps it (COMRADES then compares on the same rows).
func (p *structurePage) changeSteps(guided, two bool) func() {
	return func() {
		p.homodimerOnly = false
		p.setSteps(guided, two)
	}
}

// engineChanged keeps the form valid for the algorithm: two regions joined
// by the spacer are a COMRADES layout only, and as the web, a guided fold
// reads a reference region and RNAcofold pasted strands, not a HYB record.
func (p *structurePage) engineChanged() {
	if stCPL(p.engine) {
		p.ensureEngineModel()
	}
	if p.mode == "paired" && p.engine != engineComrades {
		p.mode = "genome"
	}
	switch {
	case stGuidedEngine(p.engine):
		p.setSource(stSourceReference)
	case p.engine == engineRNAcofold && p.src.kind == stSourceRecord:
		p.setSource(stSourcePaste)
	}
}

func (p *structurePage) ensureEngineModel() {
	e := engineSettings(p.engine)
	if !e.hasModel(p.model) {
		p.model = e.DefaultModel
	}
}

// advanced: the CPLfold settings and parallel windows, folded away. Their
// values stay visible in the summary line, flagged when changed.
func (p *structurePage) advanced(c *ui.Context) {
	t := c.Theme()
	changed := p.foldSettingsChanged()
	summary := fmt.Sprintf("Evidence weight %.2f · beam %d · phase 1 %d · energy window %g · %s · beta %.2f",
		p.alpha, int(p.beam), int(p.phase1), p.delta, p.model, p.beta)
	if p.mode == "windows" {
		summary += fmt.Sprintf(" · %d window%s at once", int(p.workers), plural(int(p.workers)))
	}
	if changed {
		summary += " · changed from the defaults"
	} else {
		summary += " · defaults"
	}
	ui.Collapsible(c.Key("st-advanced"), "Advanced settings", &p.advancedOpen, func() {
		ui.Column(c).Gap(Space3).Padding(6, 0, 0, 0).Children(func() {
			e := engineSettings(p.engine)
			r := e.Ranges
			foldNumberRow(c, "st-alpha", "Evidence weight (alpha)", &p.alpha, r["alpha"], 0.05,
				fmt.Sprintf("How strongly chimeric reads pull bases together, %s. 0 ignores them (energy only). Default %g.", r["alpha"], stDefaultAlpha))
			foldNumberRow(c, "st-beam", "Beam size", &p.beam, r["beamSize"], 10,
				fmt.Sprintf("How many partial structures CPLfold keeps per position. Larger is slower. Default %g, as on the web.", stDefaultBeam))
			foldNumberRow(c, "st-phase1", "Phase-1 candidates", &p.phase1, r["maxPhase1"], 1,
				fmt.Sprintf("Candidate structures carried from the first phase into the second. Default %g.", stDefaultPhase1))
			foldNumberRow(c, "st-delta", "Energy window", &p.delta, r["energyDelta"], 0.5,
				fmt.Sprintf("kcal/mol above the best structure within which candidates are kept. Default %g.", stDefaultDelta))
			foldNumberRow(c, "st-beta", "Pseudoknot beta", &p.beta, r["beta"], 0.05,
				fmt.Sprintf("Weight of the pseudoknot energy term, %s. Default %g.", r["beta"], stDefaultBeta))
			ui.Column(c).Gap(2).Children(func() {
				ui.Row(c).Gap(Space2).AlignItems(ui.Center).Children(func() {
					ui.Text(c, "Energy model").FontSize(FontSmall).Bold().Width(150)
					labels := make([]string, len(e.Models))
					label := "Choose energy model"
					for i, m := range e.Models {
						labels[i] = m.Label
						if m.Value == p.model {
							label = m.Label
						}
					}
					if ui.Select(c.Key("st-model"), &label, labels).Grow(1).Label("Energy model").Changed() {
						if i := slices.Index(labels, label); i >= 0 {
							p.model = e.Models[i].Value
						}
					}
				})
				ui.Text(c, "Energy model that ranks candidates when pseudoknots are on. Default "+e.DefaultModel+". Pseudoknot-free folds rank with Turner 2004.").FontSize(FontSmall).TextColor(t.TextMuted)
			})
			if p.mode == "windows" {
				foldNumberRow(c, "st-workers", "Windows at once", &p.workers, foldRange{1, 256}, 1,
					"Windows folded in parallel; each needs its own memory. Default: your CPU budget.")
			}
			if ui.Button(c, "Reset to defaults").Disabled(!changed).Clicked() {
				p.resetFoldSettings()
			}
		})
	})
	// The values in use, also while the settings are folded away.
	color := t.TextMuted
	if changed {
		color = t.Warning
	}
	ui.Text(c, summary).FontSize(FontSmall).TextColor(color)
}

// check: the fold to run, its cost and limits, and every reason it cannot
// run yet. Run fold is in the run bar pinned below the page (runBar).
func (p *structurePage) check(c *ui.Context, pl foldPlan) {
	t := c.Theme()
	p.estimate(pl)
	ui.Column(c.Key("st-check")).Gap(Space2).Children(func() {
		ui.Text(c, "Check before running").FontSize(FontTitle).Bold()
		for _, l := range p.checkLines(pl) {
			ui.Row(c).Gap(Space2).Children(func() {
				ui.Text(c, l[0]).FontSize(FontSmall).TextColor(t.TextMuted).Width(70)
				ui.Text(c, l[1]).FontSize(FontSmall).Grow(1).Shrink(1).MinWidth(0)
			})
		}
		for _, l := range pl.limits {
			ui.Text(c, "• "+l).FontSize(FontSmall).TextColor(t.TextMuted)
		}
		p.comradesLong(c, pl)
		if len(pl.problems) > 0 {
			ui.Text(c, "Cannot run yet:").FontSize(FontSmall).Bold().TextColor(t.Danger)
			for _, msg := range pl.problems {
				ui.Text(c, "• "+msg).FontSize(FontSmall).TextColor(t.Danger)
			}
		}
		p.irisRecovery(c, pl)
	})
}

// checkLines are the check's lines, label and value: the fold, its
// evidence, algorithm, time and memory.
func (p *structurePage) checkLines(pl foldPlan) [][2]string {
	var lines [][2]string
	line := func(label, value string) { lines = append(lines, [2]string{label, value}) }
	if pl.length > 0 && len(pl.lengths) > 0 {
		what := pl.what + ", " + pl.span()
		if pl.what == "whole RNA" {
			what = "the whole RNA, " + pl.span() + ", without pseudoknots"
			if pl.pk {
				what = "the whole RNA, " + pl.span() + ", pseudoknots allowed"
			}
		} else if pl.pk {
			what += ", pseudoknots allowed"
		}
		line("Fold", what)
	}
	if len(pl.ids) > 0 {
		evidence := pl.evidence
		if !stGuidedEngine(p.engine) {
			evidence = "none: sequence only"
		}
		line("Evidence", evidence)
	}
	mfeTime := func(lengths []int) {
		line("Time", "about "+FormatDuration(viennaSeconds(lengths))+" (rough: MFE time grows with about the 2.5th power of the length)")
	}
	if p.engine == engineVienna && len(pl.lengths) > 0 {
		line("Algorithm", fmt.Sprintf("ViennaRNA MFE, %g °C, minimum loop %d", p.temperature, int(p.minLoop)))
		mfeTime(pl.lengths)
	}
	if p.engine == engineRNAcofold && len(pl.lengths) == 2 {
		line("Algorithm", fmt.Sprintf("RNAcofold, %g °C, minimum loop %d", p.temperature, int(p.minLoop)))
		mfeTime([]int{pl.lengths[0] + pl.lengths[1]}) // folded joined
	}
	if p.engine == engineComrades && len(pl.lengths) > 0 {
		line("Algorithm", fmt.Sprintf("%s, %g °C, minimum loop %d", p.comradesName(), p.temperature, int(p.minLoop)))
		line("Time", "up to about "+FormatDuration(p.comradesSeconds(p.comradesLengths(pl)))+" (one "+p.comradesProgramName()+" fold per stem tried, per order)")
	}
	if p.engine == engineIRIS && len(pl.lengths) > 0 {
		p.irisCheckLines(line, pl)
	}
	if p.est != nil && (p.engine == engineCPLfold || p.engine == engineCPLcofold) {
		time := "about " + FormatDuration(p.est.Seconds) + " (measured on this computer)"
		if !p.est.Measured {
			time = "about " + FormatDuration(p.est.Seconds) + " (rough; the first fold after installing also " +
				"prepares the folding engine, about 2–4 min more)"
		}
		line("Time", time)
	}
	if pl.memMB > 0 {
		mem := fmt.Sprintf("about %.1f GB", float64(pl.memMB)/1024)
		if p.budgetMB > 0 {
			mem += fmt.Sprintf(" of the %.1f GB tasks may use", float64(p.budgetMB)/1024)
		}
		line("Memory", mem)
	}
	return lines
}

// runBar is Run fold, pinned below the page while the setup is open, with
// the check in one line and the status of the fold started here. It takes
// at most about two fifths of the page height h: a longer status (a
// failure explained) scrolls inside.
func (p *structurePage) runBar(c *ui.Context, h float32) {
	t := c.Theme()
	pl := p.plan()
	ui.Scroll(c.Key("st-run")).MaxHeight(clampF(h*0.4, 120, 360)).Margin(0, stScrollGutter, 0, 0).Radius(RadiusLarge).
		Background(t.Background).Border(1, t.Border).Children(func() {
		ui.Column(c).Gap(Space3).Padding(Space3, Space4).Children(func() {
			// Run fold at the left, clear of the toasts in the bottom right corner
			ui.Row(c).Gap(Space3).AlignItems(ui.Center).Children(func() {
				busy := p.running()
				label := "Run fold"
				if p.engine == engineIRIS {
					label = "Predict IRIS ensemble"
				}
				if busy {
					label = "Fold running…"
				}
				if ui.PrimaryButton(c, label).Disabled(len(pl.problems) > 0 || busy).Clicked() {
					p.runFold()
				}
				color := t.TextMuted
				if len(pl.problems) > 0 {
					color = t.Danger
				}
				line := p.runLine(pl)
				ui.Text(c, line).FontSize(FontSmall).TextColor(color).SingleLine().Grow(1).Shrink(1).MinWidth(0).Tooltip(line)
				ui.Text(c, "Shortcut: "+cmdName()+"+Enter").FontSize(FontSmall).TextColor(t.TextMuted)
			})
			p.status(c)
		})
	})
}

// runLine is the check in one line: why the fold cannot run yet, or what
// it folds, its time and memory.
func (p *structurePage) runLine(pl foldPlan) string {
	if n := len(pl.problems); n > 0 {
		line := "Cannot run yet: " + pl.problems[0]
		if n > 1 {
			line += fmt.Sprintf(" (and %d more under Check before running)", n-1)
		}
		return line
	}
	var parts []string
	for _, l := range p.checkLines(pl) {
		if l[0] == "Fold" || l[0] == "Time" || l[0] == "Memory" {
			value, _, _ := strings.Cut(l[1], " (") // without the explanation
			parts = append(parts, value)
		}
	}
	return strings.Join(parts, " · ")
}

func cmdName() string {
	if ui.Cmd == ui.Super {
		return "⌘"
	}
	return "Ctrl"
}

// estimate keeps p.est for the plan's lengths (computed off the UI thread).
func (p *structurePage) estimate(pl foldPlan) {
	if len(pl.lengths) == 0 {
		p.estKey, p.est = "", nil
		return
	}
	a := p.a
	workers := max(int(p.workers), 1)
	if p.mode != "windows" {
		workers = 1
	}
	lengths := pl.lengths
	if p.engine == engineCPLcofold {
		// two strands fold as one A+B sequence
		lengths, workers = []int{pl.lengths[0] + pl.lengths[1]}, 1
	}
	// the bonus matrix is part of CPLfold's time
	job := core.FoldJob{Lengths: lengths, Beam: int(p.beam), Candidates: int(p.phase1), Workers: workers, Pseudoknot: pl.pk, Guided: true}
	key := fmt.Sprint(job)
	if key == p.estKey {
		return
	}
	p.estKey, p.est = key, nil
	a.Go(func() func() {
		e := a.B.EstimateFold(job)
		return func() {
			if p.estKey == key {
				p.est = &e
			}
		}
	})
}

func (p *structurePage) runFold() {
	a := p.a
	pl := p.plan()
	if len(pl.problems) > 0 || p.running() {
		return
	}
	p.starting, p.startErr, p.lastTask = true, "", ""
	mem := pl.memMB
	title := "Structure · " + pl.evidence + " · " + pl.what
	switch p.engine {
	case engineVienna:
		title = "Structure (ViennaRNA) · " + pl.what
	case engineRNAcofold:
		title = "Structure (RNAcofold) · " + stRegionsLabel(pl.req.Regions)
	case engineComrades:
		title = "Structure (COMRADES) · " + pl.evidence + " · " + pl.what
	case engineIRIS:
		title = "Structure (IRIS) · " + pl.evidence + " · " + pl.what
	case engineCPLcofold:
		title = "Structure (CPLcofold) · " + pl.evidence + " · " + stRegionsLabel(pl.req.Regions)
	}
	if pl.source != "" {
		title = stSourceTitle(p.engine, pl.source)
	}
	a.StartTask(pl.req, title, func(t model.Task, err error) {
		p.starting = false
		if err != nil {
			p.startErr = StructureStartError(err, mem)
			return
		}
		p.prefillNote = ""
		p.lastTask = t.TaskID
		p.pendingShow = t.TaskID
	})
}

// stSourceTitle is the task title of a pasted or HYB record sequence,
// folded from the sequence alone: "Structure (ViennaRNA) · pasted
// sequence, 90 nt".
func stSourceTitle(engine, source string) string {
	title := map[string]string{engineVienna: "Structure (ViennaRNA)", engineRNAcofold: "Structure (RNAcofold)"}[engine]
	return nameOr(title, "Structure") + " · " + source
}

// running: this page's fold is starting, queued or running.
func (p *structurePage) running() bool {
	if p.starting {
		return true
	}
	t, ok := p.a.Tasks[p.lastTask]
	return ok && t.Active()
}

// ---- status of the fold started here

func (p *structurePage) status(c *ui.Context) {
	a := p.a
	t := c.Theme()
	box := func(color ui.Color, body func()) {
		ui.Column(c.Key("st-status")).Gap(Space2).Padding(Space2, Space3).Radius(RadiusSmall).Border(1, color).Children(body)
	}
	switch {
	case p.starting:
		box(t.Border, func() { ui.Spinner(c).Label("Starting the fold…") })
		return
	case p.startErr != "":
		box(t.Danger, func() {
			ui.Text(c, "The fold did not start").Bold().TextColor(t.Danger)
			ui.Text(c, p.startErr).FontSize(FontSmall)
		})
		return
	case p.lastTask == "":
		return
	}
	task, ok := a.Tasks[p.lastTask]
	if !ok {
		return
	}
	switch task.Status {
	case "queued":
		box(t.Accent, func() {
			ui.Row(c).Gap(Space2).AlignItems(ui.Center).Children(func() {
				ui.Text(c, "Waiting to start").Bold().Grow(1)
				if ui.Button(c, "Cancel").Clicked() {
					a.CancelTask(task.TaskID)
				}
			})
			ui.Text(c, "Other tasks are using the CPU or memory tasks may use (Preferences); this fold starts when they finish.").
				FontSize(12).TextColor(t.TextMuted)
		})
	case "running":
		box(t.Accent, func() {
			ui.Row(c).Gap(Space2).AlignItems(ui.Center).Children(func() {
				ui.Text(c, stStageText(task)).Bold().Grow(1).Shrink(1).MinWidth(0)
				if ui.Button(c, "Cancel").Tooltip("Stop the fold; nothing is saved").Clicked() {
					a.CancelTask(task.TaskID)
				}
			})
			ui.Progress(c, task.Progress.Fraction()).Label("Fold progress")
			ui.Text(c, stTimeLine(task)).FontSize(FontSmall).TextColor(t.TextMuted)
		})
	case "succeeded":
		box(t.Success, func() {
			ui.Text(c, "Fold finished").Bold().TextColor(t.Success)
			done := "Computation finished, but result registration is pending or unavailable. Refresh Results to check again."
			if e := p.entryForTask(task.TaskID); e != nil {
				done = "It is shown in the viewer and listed under Results."
				if s := stSummaryText(e); s != "" {
					done = s + ". " + done
				}
			}
			ui.Text(c, done).FontSize(FontSmall)
		})
	case "failed":
		what, next := stExplain(task.ErrorText())
		box(t.Danger, func() {
			ui.Text(c, "The fold failed").Bold().TextColor(t.Danger)
			ui.Text(c, what).FontSize(FontSmall)
			ui.Text(c, "Next: "+next).FontSize(FontSmall)
			ui.Collapsible(c.Key("st-error"), "Technical details", &p.errorOpen, func() {
				ui.Text(c, truncate(task.ErrorText(), 600)+" (log: runs/"+task.TaskID+"/stderr.log)").FontSize(FontSmall).
					TextColor(t.TextMuted).Selectable()
			})
		})
	case "cancelling":
		box(t.Border, func() {
			ui.Text(c, "Cancelling the fold…").Bold()
		})
	case "cancelled":
		box(t.Border, func() {
			ui.Text(c, "Fold cancelled").Bold()
			ui.Text(c, "Nothing was saved, including windows that had already been folded. Change the form if needed, then run it again.").
				FontSize(12).TextColor(t.TextMuted)
		})
	case "interrupted":
		box(t.Warning, func() {
			ui.Row(c).Gap(Space2).AlignItems(ui.Center).Children(func() {
				ui.Text(c, "Fold stopped").Bold().Grow(1)
				if ui.Button(c, "Run it again").Clicked() {
					a.ResumeTaskThen(task.TaskID, a.TaskLabel(task), func(nt model.Task, err error) {
						if err == nil {
							p.lastTask, p.pendingShow = nt.TaskID, nt.TaskID
						}
					})
				}
			})
			ui.Text(c, "HYB2 Desktop closed while it ran. Nothing was saved; it starts from the beginning.").
				FontSize(12).TextColor(t.TextMuted)
		})
	}
}

// stStageText says what a running fold does.
func stStageText(task model.Task) string {
	pr := task.Progress
	if pr == nil {
		return "Folding…"
	}
	switch pr.Stage {
	case "evidence":
		return "Reading the chimeric reads…"
	case "fold":
		if pr.BytesTotal != nil && *pr.BytesTotal > 1 && pr.BytesDone != nil {
			return fmt.Sprintf("Folding: %.0f of %.0f windows done", math.Floor(*pr.BytesDone), *pr.BytesTotal) // a window counts once finished
		}
		// COMRADES reports each stem tried ("folding: constrained folds 31/75")
		var done, total int64
		if _, n, ok := strings.Cut(pr.Detail, "constrained folds "); ok {
			if _, err := fmt.Sscanf(n, "%d/%d", &done, &total); err == nil {
				return fmt.Sprintf("Folding: %s of %s constrained folds done", FormatNumber(done), FormatNumber(total))
			}
		}
		return "Folding…"
	case "write":
		return "Saving the results…"
	case "iris":
		return nameOr(pr.Detail, "Predicting the IRIS ensemble…") // the web's IRIS stages
	}
	return "Folding…"
}

// stTimeLine: elapsed and, when known, the time left.
func stTimeLine(task model.Task) string {
	parts := []string{}
	if at, err := time.Parse(time.RFC3339, task.LaunchedAt); err == nil {
		parts = append(parts, "running for "+FormatDuration(time.Since(at).Seconds()))
	}
	if task.SecondsLeft != nil {
		parts = append(parts, "about "+FormatDuration(*task.SecondsLeft)+" left")
	} else {
		parts = append(parts, "time left unknown")
	}
	return strings.Join(parts, " · ") + ". You can keep working; the fold continues in the background."
}

// stExplain turns a fold's error into what happened and what to do.
func stExplain(err string) (what, next string) {
	if what, next, ok := stIrisExplain(err); ok {
		return what, next
	}
	low := strings.ToLower(err)
	switch {
	case strings.Contains(low, "exceeds the cplfold limit"):
		return "The region is longer than CPLfold can fold with the memory tasks may use.",
			"fold shorter windows, or raise Memory in Preferences."
	case strings.Contains(low, "no intramolecular") || strings.Contains(low, "chimeras fall inside") ||
		strings.Contains(low, "chimeras have both arms inside"):
		return "No chimeric read of these samples has both arms inside the folded region, so there is no evidence to guide the fold.",
			"choose a wider window or other samples, or check the region on Explore › Contact map."
	case strings.Contains(low, "memory") || strings.Contains(low, "killed") || strings.Contains(low, "signal"):
		return "The fold ran out of memory or was stopped by the system.",
			"fold shorter windows or fewer at once (Advanced), or close other programs and run it again."
	case strings.Contains(low, "not bundled") || strings.Contains(low, "unavailable") || strings.Contains(low, "no module"):
		return "The folding engine is missing from this installation.",
			"reinstall HYB2 Desktop."
	case strings.Contains(low, "missing") || strings.Contains(low, "no such file") || strings.Contains(low, "not found"):
		return "A file the fold reads (a sample's .hyb or the reference) is missing or moved.",
			"use Check inputs on the Data page and relink the file, then run the fold again."
	}
	return "The fold stopped with an error.", "run it again; if it fails again, send the technical details below to the HYB2 team."
}

// ---- results

// stSummary is a listed structure's summary (from its task).
type stSummary struct {
	Pairs           int      `json:"pairs"`
	PseudoknotPairs int      `json:"pseudoknot_pairs"`
	Energy          *float64 `json:"energy"`
	Length          int      `json:"length"`
	Records         int      `json:"records"`
}

func (p *structurePage) entryForTask(id string) *structureEntry {
	for i := range p.structures {
		if p.structures[i].TaskID == id || p.structures[i].ID == id {
			return &p.structures[i]
		}
	}
	return nil
}

// stSummaryText: "1,055 base pairs (0 pseudoknotted) · −452.0 kcal/mol".
func stSummaryText(e *structureEntry) string {
	var s stSummary
	if e.Summary == nil || model.Decode(e.Summary, &s) != nil || s.Pairs == 0 && s.Length == 0 {
		return ""
	}
	text := FormatNumber(int64(s.Pairs)) + " base pairs"
	if s.PseudoknotPairs > 0 {
		text += fmt.Sprintf(" (%s pseudoknotted)", FormatNumber(int64(s.PseudoknotPairs)))
	}
	if s.Energy != nil {
		text += fmt.Sprintf(" · %.1f kcal/mol", *s.Energy)
	}
	return text
}

// stWhat: "whole RNA · 10,807 nt" or "2 windows · 3,060 nt".
func stWhat(e *structureEntry) string {
	if source := stEntrySource(e); source != "" {
		return source
	}
	switch e.Mode {
	case "cofold":
		return "2 regions as two strands · " + stRegionsLabel(e.Regions)
	case "paired":
		return "2 regions joined by the spacer · " + stRegionsLabel(e.Regions)
	}
	if e.Mode == "genome" {
		var s stSummary
		if e.Summary != nil && model.Decode(e.Summary, &s) == nil && s.Length > 0 {
			return "whole RNA · " + FormatNumber(int64(s.Length)) + " nt"
		}
		return "whole RNA"
	}
	total := 0
	spans := make([]string, 0, len(e.Windows))
	for _, w := range e.Windows {
		total += int(w.End - w.Start + 1)
		spans = append(spans, FormatNumber(int64(w.Start))+"–"+FormatNumber(int64(w.End)))
	}
	text := fmt.Sprintf("%d window%s · %s nt", len(e.Windows), plural(len(e.Windows)), FormatNumber(int64(total)))
	if len(spans) <= 2 {
		text += " (" + strings.Join(spans, ", ") + ")"
	}
	return text
}

// stEntrySource names a fold of a pasted or HYB record sequence, "pasted
// sequence · 90 nt" or "pasted sequence, found at RNA:40-200 · 161 nt";
// "" for a reference region.
func stEntrySource(e *structureEntry) string {
	kind, _ := e.Parameters["sequence_source"].(string)
	if kind == "" {
		return ""
	}
	what := "pasted sequence"
	switch {
	case e.Mode == "cofold":
		what = "pasted RNA A + RNA B"
	case kind == "record":
		what = "HYB record sequence"
		if label, _ := e.Parameters["sequence_label"].(string); label != "" {
			what = "HYB record " + strings.TrimPrefix(label, "record_")
		}
	}
	var mapped []string
	if model.Decode(e.Parameters["sequence_mapped_to"], &mapped) == nil && len(mapped) > 0 {
		what += ", found at " + strings.Join(mapped, " + ")
	}
	var s stSummary
	if e.Summary != nil && model.Decode(e.Summary, &s) == nil && s.Length > 0 {
		what += " · " + FormatNumber(int64(s.Length)) + " nt"
	}
	return what
}

// list is the project's Results, newest first. A long list scrolls inside
// the card, which stays within about the height h of the page.
func (p *structurePage) list(c *ui.Context, h float32) {
	t := c.Theme()
	Card(c, "", func() {
		ui.Row(c).AlignItems(ui.Center).Children(func() {
			title := "Results"
			if n := len(p.structures); n > 0 {
				title = fmt.Sprintf("Results (%d)", n)
			}
			ui.Text(c, title).FontSize(FontTitle).Bold().Grow(1)
			if ui.Button(c, "Refresh").Tooltip("Read the project's structures again").Clicked() {
				p.loadList()
			}
		})
		ui.Text(c, "Newest first. Show puts a result in the viewer as A; Compare as B overlays a second one.").
			FontSize(12).TextColor(t.TextMuted)
		others := p.otherTasks(c)
		if p.listErr != "" {
			ui.Text(c, "Could not read the project's structures: "+p.listErr+". Press Refresh to try again.").
				FontSize(12).TextColor(t.Danger)
		}
		if len(p.structures) == 0 {
			switch {
			case p.loading:
				ui.Spinner(c).Label("Loading results…")
			case others == 0 && p.listErr == "":
				ui.Text(c, "No structures yet. Choose an RNA and its evidence above and press Run fold; "+
					"results appear here and in the Report.").FontSize(FontSmall).TextColor(t.TextMuted)
			}
			return
		}
		// a long list scrolls in the card, which stays within the page
		ui.Scroll(c.Key("st-results")).MaxHeight(clampF(h*0.6, 280, 720)).Gap(Space3).Children(func() {
			for i := range p.structures {
				e := &p.structures[i]
				isA, isB := p.viewA == e.ID, p.viewB == e.ID
				item := ui.Column(c.Key("st-"+e.ID)).Gap(3).Padding(Space2, Space3).Radius(RadiusSmall).Border(1, t.Border)
				if isA || isB {
					item.Background(t.Accent.Alpha(0.10)).BorderColor(t.Accent)
				}
				item.Children(func() {
					// The whole RNA name, on up to two lines.
					ui.Text(c, e.GeneID).Bold().MaxLines(2).Tooltip(e.GeneID)
					ui.Text(c, stWhat(e)).FontSize(FontSmall)
					if s := stSummaryText(e); s != "" {
						ui.Text(c, s).FontSize(FontSmall)
					}
					meta := "Evidence: " + nameOr(p.evidenceNames(e), "—") + " · " + FormatTime(e.CreatedAt)
					alone := e.Parameters["engine"] == "ViennaRNA" || e.Parameters["engine"] == "RNAcofold"
					switch {
					case stEntrySource(e) != "" && (alone || e.Parameters["evidence"] == "none"):
						// a pasted or record sequence folded alone: the samples gave nothing
						engine, _ := e.Parameters["engine"].(string)
						meta = nameOr(engine, "CPLfold") + " · sequence only · " + FormatTime(e.CreatedAt)
					case e.Parameters["engine"] == "ViennaRNA":
						meta = "ViennaRNA MFE · reference of " + nameOr(p.evidenceNames(e), "—") + " · " + FormatTime(e.CreatedAt)
					case e.Parameters["engine"] == "RNAcofold":
						meta = "RNAcofold · reference of " + nameOr(p.evidenceNames(e), "—") + " · " + FormatTime(e.CreatedAt)
					case e.Parameters["evidence"] == "none": // an earlier sequence-only CPLfold or CPLcofold
						engine, _ := e.Parameters["engine"].(string)
						meta = nameOr(engine, "CPLfold") + " · sequence only · reference of " +
							nameOr(p.evidenceNames(e), "—") + " · " + FormatTime(e.CreatedAt)
					case e.Parameters["engine"] == "IRIS":
						meta = "IRIS ensemble · evidence: " + nameOr(p.evidenceNames(e), "—") + " · " + FormatTime(e.CreatedAt)
					case e.Parameters["engine"] == "CPLcofold":
						meta = "CPLcofold · evidence: " + nameOr(p.evidenceNames(e), "—") + " · " + FormatTime(e.CreatedAt)
					}
					ui.Text(c, meta).FontSize(FontSmall).TextColor(t.TextMuted)
					if e.Available != nil && !*e.Available {
						ui.Text(c, "Its files are missing from the project folder; it cannot be shown. Run the fold again to recreate it.").
							FontSize(12).TextColor(t.Danger)
						return
					}
					ui.Row(c).Gap(Space2).Children(func() {
						if isA {
							ui.Badge(c, "A · shown").Background(cmpRed.Alpha(0.15)).TextColor(cmpRed)
						} else if ui.Button(c, "Show").Clicked() {
							p.show(e.ID)
						}
						if isB {
							ui.Badge(c, "B · compared").Background(cmpBlue.Alpha(0.15)).TextColor(cmpBlue)
						} else if p.viewA != "" && !isA {
							// A+B indices line up only with a fold of the same two regions
							why, tip := p.compareAsBBlock(e), "Overlay this result below A and compare their pairs"
							if why != "" {
								tip = "Not comparable with A: " + why
							}
							if ui.Button(c, "Compare as B").Disabled(why != "").Tooltip(tip).Clicked() {
								p.viewB = e.ID
								p.ensureRead(e.ID)
							}
						}
					})
				})
			}
		})
	})
}

// otherTasks lists structure folds started elsewhere (Explore, Compare) or
// earlier: running ones with Cancel, recent failures explained. Returns how
// many it showed.
func (p *structurePage) otherTasks(c *ui.Context) int {
	a := p.a
	t := c.Theme()
	shown, failed := 0, 0
	for _, task := range a.TaskList() {
		if task.Kind != "structure" || task.TaskID == p.lastTask {
			continue
		}
		switch {
		case task.Active():
			shown++
			ui.Column(c.Key("task-"+task.TaskID)).Gap(Space1).Padding(Space2, Space3).Radius(RadiusSmall).Border(1, t.Accent.Alpha(0.5)).Children(func() {
				ui.Row(c).Gap(Space2).AlignItems(ui.Center).Children(func() {
					ui.Text(c, a.TaskLabel(task)).Bold().Grow(1).Shrink(1).MinWidth(0)
					if ui.Button(c, "Cancel").Clicked() {
						a.CancelTask(task.TaskID)
					}
				})
				if task.Status == "queued" {
					ui.Text(c, "Waiting to start").FontSize(FontSmall).TextColor(t.TextMuted)
				} else {
					ui.Text(c, stStageText(task)).FontSize(FontSmall)
					ui.Progress(c, task.Progress.Fraction()).Label("Fold progress")
				}
			})
		case failed < 3 && (task.Status == "interrupted" || (task.Status == "failed" && task.FinishedAt >= a.SessionStart)):
			failed++
			shown++
			ui.Column(c.Key("task-"+task.TaskID)).Gap(Space1).Padding(Space2, Space3).Radius(RadiusSmall).Border(1, t.Border).Children(func() {
				ui.Row(c).Gap(Space2).AlignItems(ui.Center).Children(func() {
					ui.Text(c, a.TaskLabel(task)).Bold().Grow(1).Shrink(1).MinWidth(0)
					StatusChip(c, task.Status)
					if ui.Button(c, "Run it again").Clicked() {
						a.ResumeTask(task.TaskID)
					}
				})
				if task.Status == "interrupted" {
					ui.Text(c, "Stopped when HYB2 Desktop closed; nothing was saved.").FontSize(FontSmall).TextColor(t.TextMuted)
				} else {
					what, next := stExplain(task.ErrorText())
					ui.Text(c, what+" Next: "+next).FontSize(FontSmall).TextColor(t.Danger)
				}
			})
		}
	}
	return shown
}

// sampleNames: "SUB_REP1 + SUB_REP2".
func (p *structurePage) sampleNames(ids []string) string {
	names := make([]string, len(ids))
	for i, id := range ids {
		names[i] = id
		if s := p.a.Project.Sample(id); s != nil {
			names[i] = s.Label()
		}
	}
	return strings.Join(names, " + ")
}
