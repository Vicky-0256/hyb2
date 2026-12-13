package views

import (
	"fmt"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/egoist/mygo/ui"
	"hyb2desktop/core"
	"hyb2desktop/model"
)

// stSetupPage opens the Structure page of the test project.
func stSetupPage(t *testing.T, height int) (*App, *csFake, *ui.Tester, *structurePage) {
	t.Helper()
	a, f := openCS(t)
	tt := ui.NewTester(a.View, 1100, height)
	a.Navigate("structure", nil)
	csSettle(a, tt)
	return a, f, tt, a.PageFor("structure").(*structurePage)
}

// stPick chooses an algorithm as a user does: the Evidence and Regions
// steps it needs, then the algorithm. COMRADES folds two regions only when
// two is set.
func stPick(t *testing.T, tt *ui.Tester, engine string, two bool) {
	t.Helper()
	two = two || engine == engineCPLcofold || engine == engineRNAcofold
	for _, label := range []string{
		map[bool]string{true: "Guided by chimeric reads", false: "Sequence only"}[stGuidedEngine(engine)],
		map[bool]string{true: "Two regions", false: "One region"}[two],
		stAlgorithmLabels[engine],
	} {
		mustClick(t, tt, label)
		tt.Frame()
	}
}

// Unlike a gene-only fixture, this backend returns different bases for the
// same selectable HYB alias on different references. Physical FASTA names
// are deliberately absent: the runtime, not the form, maps those names.
type stIdentityFake struct {
	*csFake
	sequences map[string]map[string]string
	reads     []core.Obj
}

func (f *stIdentityFake) ProjectOp(path, operation string, payload core.Obj) (core.Obj, error) {
	if operation != "read_reference_sequence" {
		return f.csFake.ProjectOp(path, operation, payload)
	}
	ref, _ := payload["reference_id"].(string)
	name, _ := payload["name"].(string)
	f.mu.Lock()
	f.reads = append(f.reads, core.Obj{"reference_id": ref, "name": name})
	seq := f.sequences[ref][name]
	f.mu.Unlock()
	if seq == "" {
		return nil, fmt.Errorf("no mapped RNA %q on reference %q", name, ref)
	}
	return core.Obj{"name": name, "sequence_name": "physical-" + ref + "-" + name, "sequence": seq}, nil
}

func stIdentityPage(t *testing.T, firstNT int, reversed bool) (*App, *stIdentityFake, *ui.Tester, *structurePage) {
	t.Helper()
	a, base := openCS(t)
	a.Project.References = []model.Reference{
		{ID: "R1", Label: "R1", Path: "inputs/r1.fa", Sequences: []model.Sequence{{Name: "physical-R1-shared", Length: firstNT}},
			RNASequences: []model.Sequence{{Name: "shared", Length: firstNT}, {Name: "partner", Length: firstNT}}},
		{ID: "R2", Label: "R2", Path: "inputs/r2.fa", Sequences: []model.Sequence{{Name: "physical-R2-shared", Length: 40}},
			RNASequences: []model.Sequence{{Name: "shared", Length: 40}, {Name: "partner", Length: 60}}},
	}
	if reversed {
		slices.Reverse(a.Project.References)
	}
	a.Project.Samples = []model.Sample{
		{ID: "reads-R1", Name: "R1 reads", ReferenceID: "R1"},
		{ID: "reads-R2", Name: "R2 reads", ReferenceID: "R2", Ready: true},
	}
	a.Project.Conditions = nil
	a.Selected = Selection{ReferenceID: "R1", Gene: "shared", Key: "s:reads-R2"}
	f := &stIdentityFake{csFake: base, sequences: map[string]map[string]string{
		"R1": {"shared": strings.Repeat("A", firstNT), "partner": strings.Repeat("C", firstNT)},
		"R2": {"shared": strings.Repeat("G", 40), "partner": strings.Repeat("U", 60)},
	}}
	a.B = f
	f.ops["list_samples"] = core.Obj{"samples": a.Project.Samples, "references": a.Project.References}
	f.ops["list_structures"] = core.Obj{"structures": []any{}}
	tt := ui.NewTester(a.View, 1100, 1500)
	a.Navigate("structure", nil)
	csSettle(a, tt)
	p := a.PageFor("structure").(*structurePage)
	p.mode, p.windows, p.setup.previewOpen = "windows", "21-40", true
	csSettle(a, tt)
	return a, f, tt, p
}

// Structure-only disambiguation must not disable existing readers that
// still pass a bare RNA name through the shared public lookup.
func TestStructureReferenceLookupCompatibility(t *testing.T) {
	a, f, _, _ := stIdentityPage(t, 20, false)
	a.Project.Sample("reads-R1").Ready = true
	a.Selected = Selection{ReferenceID: "R1", Gene: "shared", Key: "s:reads-R1"}
	f.mu.Lock()
	f.reads = nil
	f.mu.Unlock()

	// As Structure's background readers: the reference resolved first.
	seq, err := readGeneSequence(a.B, stReferenceOf(a.Project, "shared"), a.Project.Path, "shared")
	want := strings.Repeat("A", 20)
	t.Logf("readGeneSequence: selected reference=%s, sequence=%q, error=%v", a.Selected.ReferenceID, seq, err)
	if err != nil || seq != want {
		t.Errorf("legacy sequence reader lost the previously usable R1 sequence: %q, %v", seq, err)
	}

	// Exercise Explore's real asynchronous region reader, including its
	// GeneLength-based range clamp, without replacing either view helper.
	explore := newExplorePage(a)
	d := regionData{gene: "shared", f: regionFilters{start: 1, end: 40}}
	explore.loadRegionSequence(&d)
	waitFlush(a)
	start, end := explore.regionSequenceRange(&d)
	t.Logf("Explore region: range=%d-%d, sequence=%q, error=%q", start, end, explore.rg.seq, explore.rg.seqErr)
	if start != 1 || end != 20 || explore.rg.seq != want || explore.rg.seqErr != "" || explore.rg.seqLoad.busy() {
		t.Errorf("legacy Explore region reader lost R1: range=%d-%d, sequence=%q, error=%q", start, end, explore.rg.seq, explore.rg.seqErr)
	}

	f.mu.Lock()
	reads := append([]core.Obj(nil), f.reads...)
	f.mu.Unlock()
	t.Logf("sequence backend reads: %v", reads)
	if len(reads) != 2 {
		t.Fatalf("both existing readers must reach the sequence backend: %v", reads)
	}
	for _, read := range reads {
		if read["reference_id"] != "R1" || read["name"] != "shared" {
			t.Fatalf("legacy sequence read changed the first reference or mapped alias: %v", read)
		}
	}
}

func TestStructureMultiReferenceIdentity(t *testing.T) {
	for _, firstNT := range []int{20, 40} {
		for _, reversed := range []bool{false, true} {
			name := fmt.Sprintf("first-%d-reversed-%t", firstNT, reversed)
			t.Run(name, func(t *testing.T) {
				a, f, tt, p := stIdentityPage(t, firstNT, reversed)
				pl := p.plan()
				parts, _, loading, problem := p.prepared(pl, true)
				snapshot(t, tt, "structure-reference-"+name)
				ref := p.geneReference()
				t.Logf("selected sample=reads-R2; resolved reference=%v; length=%d; problems=%q; preview=%v; loading=%t; error=%q",
					ref, pl.length, pl.problems, parts, loading, problem)
				if ref == nil || ref.ID != "R2" || pl.length != 40 || len(pl.problems) != 0 || loading || problem != "" ||
					len(parts) != 1 || parts[0].seq != strings.Repeat("G", 20) {
					t.Fatal("the selected R2 sample must determine both the 21–40 window and its bases")
				}
				// the RNA picker shows R2's RNA: a click selects its text
				mustClick(t, tt, "RNA to fold")
				tt.Key(ui.Cmd, ui.KeyC)
				tt.Key(0, ui.KeyEscape)
				if got := tt.Clipboard(); got != "shared · 40 nt · R2" {
					t.Fatalf("RNA to fold shows %q", got)
				}
				mustClick(t, tt, "Run fold")
				csSettle(a, tt)
				started := f.startedKinds()
				if len(started) != 1 || !slices.Equal(started[0].SampleIDs, []string{"reads-R2"}) ||
					started[0].GeneID == nil || *started[0].GeneID != "shared" ||
					!slices.Equal(started[0].Windows, []core.Window{{Start: 21, End: 40}}) {
					t.Fatalf("request lost the reference-defining sample or HYB alias: %+v", started)
				}
				f.mu.Lock()
				reads := append([]core.Obj(nil), f.reads...)
				f.mu.Unlock()
				if len(reads) == 0 {
					t.Fatal("the preview did not read the reference")
				}
				for _, read := range reads {
					if read["reference_id"] != "R2" || read["name"] != "shared" {
						t.Fatalf("preview changed reference identity or remapped the HYB alias: %v", read)
					}
				}
				t.Logf("preview reads=%v; request sample_ids=%v, gene_id=%s, windows=%v", reads,
					started[0].SampleIDs, *started[0].GeneID, started[0].Windows)
			})
		}
	}
}

func TestStructureQualifiedReferenceSelection(t *testing.T) {
	a, f, tt, p := stIdentityPage(t, 40, false)
	a.Project.Sample("reads-R1").Ready = true
	p.evidence = AllSelection
	csSettle(a, tt)
	if pl := p.plan(); pl.referenceID != "" || !slices.Contains(pl.problems, "Choose the RNA and its reference to fold.") {
		t.Fatalf("mixed-reference aliases must require a qualified choice: %+v", pl)
	}
	mustClick(t, tt, "Run fold")
	if len(f.startedKinds()) != 0 {
		t.Fatal("ambiguous reference submitted a task")
	}
	snapshot(t, tt, "structure-reference-ambiguous")
	mustClick(t, tt, "RNA to fold")
	mustHave(t, tt, "shared · 40 nt · R1", "shared · 40 nt · R2")
	snapshot(t, tt, "structure-reference-picker-equal-length")
	mustClick(t, tt, "shared · 40 nt · R2")
	csSettle(a, tt)
	if pl := p.plan(); p.referenceID != "R2" || pl.referenceID != "R2" || len(pl.problems) != 0 ||
		!slices.Equal(pl.req.SampleIDs, []string{"reads-R2"}) {
		t.Fatalf("qualified R2 selection did not select its evidence: %+v", pl)
	}
	slices.Reverse(a.Project.References)
	tt.Frame()
	if pl := p.plan(); pl.referenceID != "R2" || len(pl.problems) != 0 {
		t.Fatalf("reference reordering changed the explicit choice: %+v", pl)
	}

	// Changing evidence must not silently reinterpret the explicit RNA choice.
	mustClick(t, tt, "Samples for this fold")
	mustClick(t, tt, "R1 reads")
	csSettle(a, tt)
	pl := p.plan()
	if pl.referenceID != "R2" || !strings.Contains(strings.Join(pl.problems, " "), "not to R2") {
		t.Fatalf("incompatible evidence replaced the selected reference: %+v", pl)
	}
	mustClick(t, tt, "Run fold")
	if len(f.startedKinds()) != 0 {
		t.Fatal("mismatched explicit reference submitted a task")
	}
	snapshot(t, tt, "structure-reference-explicit-mismatch")

	mustClick(t, tt, "RNA to fold")
	mustClick(t, tt, "shared · 40 nt · R1")
	csSettle(a, tt)
	pl = p.plan()
	parts, _, loading, problem := p.prepared(pl, true)
	if p.referenceID != "R1" || pl.referenceID != "R1" || len(pl.problems) != 0 || loading || problem != "" ||
		len(parts) != 1 || parts[0].seq != strings.Repeat("A", 20) {
		t.Fatalf("explicit R1 preview reused R2's cache: %+v, %v, %t, %q", pl, parts, loading, problem)
	}
	mustClick(t, tt, "Run fold")
	csSettle(a, tt)
	started := f.startedKinds()
	if len(started) != 1 || !slices.Equal(started[0].SampleIDs, []string{"reads-R1"}) || *started[0].GeneID != "shared" {
		t.Fatalf("explicit reference did not reach the task through its samples: %+v", started)
	}
	t.Logf("explicit R1 request: sample_ids=%v, gene_id=%s; preview=%s", started[0].SampleIDs, *started[0].GeneID, parts[0].seq)

	// The header's reference can change without changing the alias. A prefill
	// subsequently resolves its own pinned samples, not a stale picker choice.
	a.Selected.ReferenceID = "R2"
	tt.Frame()
	if p.referenceID != "R2" {
		t.Fatal("a same-name header reference change was ignored")
	}
	a.Navigate("structure", map[string]any{"prefill": map[string]any{"gene": "shared", "sampleIds": []string{"reads-R2"},
		"windows": []core.Window{{Start: 21, End: 40}}}})
	csSettle(a, tt)
	if pl := p.plan(); pl.referenceID != "R2" || len(pl.problems) != 0 || !slices.Equal(pl.req.SampleIDs, []string{"reads-R2"}) {
		t.Fatalf("prefill did not resolve its pinned sample's reference: %+v", pl)
	}
	p.pinSamples([]string{"reads-R1", "reads-R2"})
	if pl := p.plan(); len(pl.problems) == 0 || len(pl.req.SampleIDs) != 2 {
		t.Fatalf("mixed pinned samples were silently filtered: %+v", pl)
	}
}

func TestStructureMultiReferenceLayouts(t *testing.T) {
	for _, reversed := range []bool{false, true} {
		for _, engine := range []string{engineCPLcofold, engineComrades} {
			t.Run(fmt.Sprintf("%s/reversed-%t", engine, reversed), func(t *testing.T) {
				a, f, tt, p := stIdentityPage(t, 20, reversed)
				p.engine, p.mode, p.region1, p.region2 = engine, "paired", "21-30", "31-40"
				for _, second := range []string{"shared", "partner"} {
					if second == "partner" {
						mustClick(t, tt, "Region 2 RNA")
						mustClick(t, tt, "partner · 60 nt · R2")
						p.region2 = "41-50"
					}
					csSettle(a, tt)
					pl := p.plan()
					parts, _, loading, problem := p.prepared(pl, true)
					want := strings.Repeat("G", 10)
					if engine == engineComrades {
						want += stSpacer
					}
					want += strings.Repeat(map[string]string{"shared": "G", "partner": "U"}[second], 10)
					if pl.referenceID != "R2" || pl.referenceID2 != "R2" || len(pl.problems) != 0 || loading || problem != "" ||
						len(parts) != 1 || parts[0].seq != want || !slices.Equal(pl.lengths, []int{10, 10}) || pl.req.Regions[1].GeneID != second {
						t.Fatalf("two-region identity: %+v, parts=%v, loading=%t, error=%q", pl, parts, loading, problem)
					}
					mustClick(t, tt, "Run fold")
					csSettle(a, tt)
					started := f.startedKinds()
					if len(started) == 0 {
						t.Fatal("Run fold did not submit the valid two-region plan")
					}
					req := started[len(started)-1]
					if !slices.Equal(req.SampleIDs, []string{"reads-R2"}) || !slices.Equal(req.Regions, pl.req.Regions) || *req.GeneID != "shared" {
						t.Fatalf("two-region request changed identity: %+v", req)
					}
					a.storeTask(model.Task{TaskID: p.lastTask, Kind: "structure", Status: "succeeded"})
					csSettle(a, tt)
					t.Logf("engine=%s, region refs=%s/%s, sample_ids=%v, regions=%v, prepared=%s", engine,
						pl.referenceID, pl.referenceID2, req.SampleIDs, req.Regions, parts[0].seq)
				}
				if len(f.startedKinds()) != 2 {
					t.Fatal("both layouts must submit exactly once")
				}
				snapshot(t, tt, fmt.Sprintf("structure-reference-%s-two-rnas-reversed-%t", engine, reversed))
				mustClick(t, tt, "Region 2 RNA")
				mustClick(t, tt, "shared · 20 nt · R1")
				p.region2 = "1-10"
				tt.Frame()
				pl := p.plan()
				if pl.referenceID2 != "R1" || !slices.Contains(pl.problems, "Both regions must be on RNAs of one reference, the reference of the samples.") {
					t.Fatalf("explicit arm B reference was ignored: %+v", pl)
				}
				mustClick(t, tt, "Run fold")
				if len(f.startedKinds()) != 2 {
					t.Fatal("different-reference arms submitted a task")
				}
			})
		}
	}
}

// As the web, CPLcofold of two regions of one RNA offers the homodimer
// filter; another algorithm for the regions keeps it, a step change or a
// fold request drops it.
func TestStructureCofoldHomodimerFilter(t *testing.T) {
	a, _, tt, p := stSetupPage(t, 1400)
	const filter = "Homodimer proxies only (both arms on one RNA, overlap ≥ 5)"
	param := func() any {
		params, _ := p.plan().req.Parameters.(map[string]any)
		return params["homodimer_only"]
	}
	stPick(t, tt, engineCPLcofold, true)
	p.gene, p.gene2, p.region1, p.region2 = africaGene, "", "1-45", "1086-1134"
	tt.Frame()
	if !tt.HasText(filter) || param() != nil {
		t.Fatalf("one RNA: filter shown %v, parameter %v", tt.HasText(filter), param())
	}
	mustClick(t, tt, filter)
	tt.Frame()
	if pl := p.plan(); !p.homodimerOnly || param() != true || len(pl.problems) != 0 {
		t.Fatalf("filter ticked: %v, parameter %v, problems %q", p.homodimerOnly, param(), pl.problems)
	}
	snapshot(t, tt, "structure-cofold-homodimer")
	// region 2 on another RNA: not offered, and not sent while it stays ticked
	ref := p.geneReference()
	ref.RNASequences = append(slices.Clone(ref.RNAs()), model.Sequence{Name: "partner", Length: 2000})
	p.gene2 = "partner"
	tt.Frame()
	if tt.HasText(filter) || param() != nil {
		t.Fatalf("two RNAs: filter shown %v, parameter %v", tt.HasText(filter), param())
	}
	// COMRADES of the same regions keeps it, and so does CPLcofold again
	p.gene2 = africaGene
	tt.Frame()
	for _, engine := range []string{engineComrades, engineCPLcofold} {
		mustClick(t, tt, stAlgorithmLabels[engine])
		tt.Frame()
		if p.engine != engine || !p.homodimerOnly || param() != true {
			t.Fatalf("%s: %q, filter %v, parameter %v", engine, p.engine, p.homodimerOnly, param())
		}
	}
	// a step change drops it
	mustClick(t, tt, "One region")
	tt.Frame()
	mustClick(t, tt, "Two regions")
	tt.Frame()
	if p.engine != engineCPLcofold || p.homodimerOnly || param() != nil {
		t.Fatalf("after a step change: %q, filter %v, parameter %v", p.engine, p.homodimerOnly, param())
	}
	// so does a fold request from Explore, here of two regions of one RNA
	mustClick(t, tt, filter)
	tt.Frame()
	want := []core.Region{{GeneID: africaGene, Start: 1, End: 45}, {GeneID: africaGene, Start: 100, End: 150}}
	a.Navigate("structure", map[string]any{"prefill": map[string]any{"regions": want}})
	csSettle(a, tt)
	if pl := p.plan(); p.homodimerOnly || param() != nil || !slices.Equal(pl.req.Regions, want) {
		t.Fatalf("fold request: filter %v, parameter %v, regions %v", p.homodimerOnly, param(), pl.req.Regions)
	}
}

// A mapped RNA keeps its HYB identity when its FASTA has a different name,
// length, and a non-ASCII base outside the selected two-strand windows.
func TestStructureMappedReferencePreview(t *testing.T) {
	a, f, tt, p := stSetupPage(t, 1600)
	r, _ := a.Project.GeneReference(africaGene)
	r.Sequences = []model.Sequence{{Name: "A", Length: 5}, {Name: "B", Length: 26}}
	r.RNASequences = []model.Sequence{{Name: "A", Length: 26}}
	p.engine, p.gene, p.gene2, p.region1, p.region2 = engineCPLcofold, "A", "A", "3-12", "17-26"
	p.setup.previewOpen = true
	f.ops["read_reference_sequence"] = map[string]any{"sequence": "🧬acgtcatgcaagNNNttggggaacc"}
	csSettle(a, tt)
	pl := p.plan()
	parts, _, loading, problem := p.prepared(pl, true)
	if len(pl.problems) != 0 || pl.length != 26 || pl.req.Regions[0].GeneID != "A" || pl.req.Regions[1].GeneID != "A" ||
		loading || problem != "" || len(parts) != 1 || parts[0].seq != "CGUCAUGCAAUUGGGGAACC" {
		t.Fatalf("mapped fold: %v, %v, %s, %v", pl, parts, problem, loading)
	}
	p.gene2 = "B" // explicitly unmatched, though the FASTA contains B
	if len(p.plan().problems) == 0 {
		t.Fatal("unmatched second RNA was accepted")
	}
	p.engine, p.mode, p.windows = engineVienna, "windows", "3-22"
	if _, _, _, problem := p.prepared(p.plan(), true); !strings.Contains(problem, "🧬") {
		t.Fatal("ordinary fold ignored the invalid flank:", problem)
	}
	qcFor(a).match.invalidate()
	f.ops["read_reference_sequence"] = map[string]any{"sequence": strings.Repeat("G", 26)}
	csSettle(a, tt)
	parts, _, _, problem = p.prepared(p.plan(), true)
	if len(parts) != 1 || parts[0].seq != strings.Repeat("G", 20) {
		t.Fatalf("old mapping still previewed: %v %s", parts, problem)
	}
}

// "Preview sequence": the prepared layout, the sequence and its FASTA, as
// the web.
func TestStructurePreviewSequence(t *testing.T) {
	a, f, tt, p := stSetupPage(t, 1800)
	seq := strings.Repeat("ACGT", 10807/4) + "ACG"
	f.ops["read_reference_sequence"] = map[string]any{"ok": true, "sequence": strings.ToLower(seq)}
	rna := strings.ReplaceAll(seq, "T", "U")
	p.gene, p.mode, p.windows = africaGene, "windows", "1-60"
	csSettle(a, tt)
	if !tt.HasText("Preview sequence · " + africaGene + ":1–60") {
		t.Fatalf("no preview summary: %q", tt.Texts())
	}
	p.setup.previewOpen = true
	csSettle(a, tt)
	for _, text := range []string{"Prepared reference layout", africaGene + " 1–60 → prepared 1–60",
		" 1  ACGUACGUAC GUACGUACGU ACGUACGUAC GUACGUACGU", "41  ACGUACGUAC GUACGUACGU", "Copy sequence", "Download FASTA"} {
		if !tt.HasText(text) {
			t.Fatalf("lacks %q: %q", text, tt.Texts())
		}
	}
	snapshot(t, tt, "structure-preview")
	if err := tt.Click("Copy sequence"); err != nil {
		t.Fatal(err)
	}
	if tt.Clipboard() != rna[:60] {
		t.Fatalf("clipboard %q", tt.Clipboard())
	}
	dir := t.TempDir()
	asked := pickSaveInto(t, dir)
	before := lastToast(a)
	if err := tt.Click("Download FASTA"); err != nil {
		t.Fatal(err)
	}
	waitToast(a, before)
	if got := readExport(t, asked); got != ">HYB2_Web_prepared_sequence\n"+rna[:60]+"\n" || filepath.Base((*asked)[0]) != "structure-input.fasta" {
		t.Fatalf("FASTA %q", got)
	}
	// two windows: one record each
	p.windows = "1-60\n101-160"
	csSettle(a, tt)
	parts, _, _, _ := p.prepared(p.plan(), true)
	if len(parts) != 2 || !strings.HasPrefix(stFASTA(parts), ">HYB2_Web_prepared_sequence_1 "+africaGene+":1-60\n") || !tt.HasText(africaGene+":101–160") {
		t.Fatalf("windows %q", stFASTA(parts))
	}
	// CPLcofold: two strands, chain break after A
	p.engine, p.region1, p.region2, p.gene2 = engineCPLcofold, "1-45", "1086-1134", africaGene
	p.pseudoknot = true
	csSettle(a, tt)
	for _, text := range []string{"RNA A: 1–45 · RNA B: 46–94 · chain break after A (coordinates exclude &).",
		africaGene + " 1–45 → prepared 1–45", africaGene + " 1,086–1,134 → prepared 46–94", "41  ACGUA&CGUAC GUACGUACGU ACGUACGUAC GUACGUACGU"} {
		if !tt.HasText(text) {
			t.Fatalf("cofold lacks %q: %q", text, tt.Texts())
		}
	}
	snapshot(t, tt, "structure-preview-cofold")
	parts, _, _, _ = p.prepared(p.plan(), true)
	if want := ">HYB2_Web_RNA_A\n" + rna[:45] + "\n>HYB2_Web_RNA_B\n" + rna[1085:1134] + "\n"; stFASTA(parts) != want {
		t.Fatalf("cofold FASTA %q", stFASTA(parts))
	}
	// COMRADES of two regions: joined by the 100-nt A/U spacer
	p.engine, p.mode = engineComrades, "paired"
	csSettle(a, tt)
	if !tt.HasText("100 nt A/U spacer") || !tt.HasText(africaGene+" 1,086–1,134 → prepared 146–194") {
		t.Fatalf("paired: %q", tt.Texts())
	}
	parts, _, _, _ = p.prepared(p.plan(), true)
	if len(parts) != 1 || parts[0].seq != rna[:45]+strings.Repeat("A", 50)+strings.Repeat("U", 50)+rna[1085:1134] {
		t.Fatalf("paired sequence %+v", parts)
	}
	// a pasted sequence; nothing to fold yet waits
	p.engine, p.mode = engineCPLfold, "genome"
	p.setSource(stSourcePaste)
	csSettle(a, tt)
	if !tt.HasText("Waiting for a sequence") {
		t.Fatalf("no waiting state: %q", tt.Texts())
	}
	p.src.pasted = "acgtacgtacgtacgt"
	csSettle(a, tt)
	if !tt.HasText("Preview sequence · Pasted sequence") || !tt.HasText(" 1  ACGUACGUAC GUACGU") {
		t.Fatalf("pasted: %q", tt.Texts())
	}
}

// The preview's sequence lines: groups of 10 after the chain break, the
// web's 50 a line.
func TestStructureSequenceLines(t *testing.T) {
	if got := stSequenceLines("ACGUACGUACG", 4, 50); !slices.Equal(got, []string{" 1  ACGU&ACGUAC G"}) {
		t.Fatalf("lines %q", got)
	}
	// the web's 50 a line
	if got := stSequenceLines(strings.Repeat("A", 120), 0, 50); len(got) != 3 || got[1] != " 51  "+strings.TrimSpace(strings.Repeat("AAAAAAAAAA ", 5)) {
		t.Fatalf("50 a line %q", got)
	}
}

// A guided result names the samples its evidence came from, and warns when
// the evidence the form would use now is another.
func TestStructureResultProvenance(t *testing.T) {
	a, _ := openCS(t)
	tt := ui.NewTester(a.View, 1100, 1600)
	a.Navigate("structure", map[string]any{"structureId": structA})
	csSettle(a, tt)
	p := a.PageFor("structure").(*structurePage)
	// the result's samples, shown as the web's provenance
	if !tt.HasText("Chimeric reads from AFR_REP1 + AFR_REP2.") && !slices.ContainsFunc(tt.Texts(), func(s string) bool { return strings.HasPrefix(s, "Chimeric reads from ") }) {
		t.Fatalf("no provenance: %q", tt.Texts())
	}
	// the evidence chosen now is not the result's: the web's warning
	var other string
	for _, o := range a.SelectionOptions() {
		if ids := a.SelectionIDs(o.Key); len(ids) > 0 && !slices.Contains(ids, "AFR_REP1") {
			other = o.Key
			break
		}
	}
	if other == "" {
		t.Fatal("no other evidence")
	}
	p.evidence = other
	tt.Frame()
	if !slices.ContainsFunc(tt.Texts(), func(s string) bool {
		return strings.HasPrefix(s, "The chimeric reads have changed since this fold: they would now come from ") &&
			strings.HasSuffix(s, ". Run again to update the structure.")
	}) {
		t.Fatalf("no evidence warning: %q", tt.Texts())
	}
	snapshot(t, tt, "structure-result-provenance")
	// sequence only in the form: nothing to compare
	p.setSteps(false, false)
	tt.Frame()
	if slices.ContainsFunc(tt.Texts(), func(s string) bool { return strings.HasPrefix(s, "The chimeric reads have changed") }) {
		t.Fatal("warning for a sequence-only form")
	}
}

// The form follows the top bar's RNA and Samples when they change; a choice
// made on the form afterwards stays until the top bar changes again.
func TestStructureFollowsTopBar(t *testing.T) {
	a, _ := openCS(t)
	tt := ui.NewTester(a.View, 1100, 1400)
	a.Navigate("structure", nil)
	csSettle(a, tt)
	p := a.PageFor("structure").(*structurePage)
	if p.gene != a.Selected.Gene || p.evidence != a.Selected.Key {
		t.Fatalf("form %q %q, top bar %q %q", p.gene, p.evidence, a.Selected.Gene, a.Selected.Key)
	}
	var keys []string
	for _, o := range a.SelectionOptions() {
		if o.Key != a.Selected.Key && len(a.SelectionIDs(o.Key)) > 0 {
			keys = append(keys, o.Key)
		}
	}
	if len(keys) < 2 {
		t.Fatalf("selections %q", keys)
	}
	// the top bar changes while the page is shown
	a.Selected.Key = keys[0]
	tt.Frame()
	if p.evidence != keys[0] {
		t.Fatalf("not followed: %q", p.evidence)
	}
	// the form's own choice stays, also after leaving the page
	p.evidence = keys[1]
	tt.Frame()
	a.Navigate("explore", nil)
	a.Navigate("structure", nil)
	csSettle(a, tt)
	if p.evidence != keys[1] {
		t.Fatalf("form choice lost: %q", p.evidence)
	}
	// the RNA too (one RNA in this project: as if another was followed last)
	p.topGene, p.gene = "another RNA", ""
	tt.Frame()
	if p.gene != a.Selected.Gene || p.topGene != a.Selected.Gene {
		t.Fatalf("gene %q", p.gene)
	}
}
