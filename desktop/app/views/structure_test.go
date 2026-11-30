package views

import (
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"

	"github.com/egoist/mygo/ui"

	"hyb2desktop/core"
	"hyb2desktop/model"
	"hyb2desktop/seqmap"
	"hyb2desktop/widgets"
)

const (
	structA    = "structure-1791990427292"
	structB    = "structure-b"
	africaGene = "ZIKV_African_KX377335-1_virusRNA"
)

// structureB derives a second result from the real one: every third pair
// opened (so A has 1055 pairs, B fewer, all of them shared), with BRA as
// its evidence.
func stFixtureB(t *testing.T) (core.Obj, core.Obj, int) {
	read := fixture(t, "structure_read.json")
	records := read["records"].([]any)
	record := records[0].(map[string]any)
	dbn := []byte(record["dbn"].(string))
	pairs := stParseDBN(string(dbn), 1)
	removed := 0
	for i, pr := range pairs {
		if i%3 == 0 {
			dbn[pr.I-1], dbn[pr.J-1] = '.', '.'
			removed++
		}
	}
	record["dbn"] = string(dbn)
	record["pairs"] = []any{}
	entry := read["structure"].(map[string]any)
	entry["id"], entry["task_id"] = structB, structB
	entry["sample_ids"] = []any{"ZBRA_REP1", "ZBRA_REP2"}
	entry["created_at"] = "2026-10-14T16:00:00Z"
	list := fixture(t, "structure_list.json")
	items := list["structures"].([]any)
	raw, _ := json.Marshal(entry)
	var copied map[string]any
	_ = json.Unmarshal(raw, &copied)
	list["structures"] = append([]any{copied}, items...)
	return read, list, removed
}

func TestStructureViewerAndCompare(t *testing.T) {
	a, f := openCS(t)
	readB, listAB, removed := stFixtureB(t)
	f.structures[structB] = readB
	f.ops["list_structures"] = listAB
	tt := ui.NewTester(a.View, 1100, 2400) // tall: the viewer's tables under its drawing
	// The tasks drawer's "View structure".
	a.Navigate("structure", map[string]any{"structureId": structA})
	csSettle(a, tt)
	p := a.PageFor("structure").(*structurePage)
	if p.viewA != structA || a.NavOptions != nil {
		t.Fatalf("viewA %q", p.viewA)
	}
	// one strand opens folded, as the web; the arcs are a choice away
	if p.view != "Folded" || !tt.HasText("Folded RNA structure") {
		t.Fatalf("view %q", p.view)
	}
	p.view = "Arc"
	tt.Frame()
	for _, text := range []string{"Setup", "Results", "1 window · 3,060 nt (3,170–6,229)", "1,055 base pairs · -452.0 kcal/mol", "Evidence: AFR_REP1 + AFR_REP2 · " + FormatTime("2026-10-14T15:07:24Z"),
		"Viewer", "Predicted structure · above", "phase 1", "Base pairs", "1,055", "Unpaired bases", "of 3,060 nt", "-452.02", "Sequence / dot-bracket", "Base-pair list (1,055)"} {
		if !tt.HasText(text) {
			t.Fatalf("structure page lacks %q: %q", text, tt.Texts())
		}
	}
	if len(p.arcs.A) != 1055 || p.arcs.Start != 3170 || p.arcs.End != 6229 || p.arcs.Length != 10807 {
		t.Fatalf("arcs %d pairs, %v-%v of %d", len(p.arcs.A), p.arcs.Start, p.arcs.End, p.arcs.Length)
	}
	// The setup, folded away for the result asked for, estimates the
	// whole-RNA fold (built-in rate, no history).
	mustClick(t, tt, "Edit setup")
	csSettle(a, tt)
	for _, text := range []string{"the whole RNA, 10,807 nt, without pseudoknots", "about 54 s (rough; the first fold after installing also prepares the folding engine, about 2–4 min more)",
		"about 16.7 GB of the 24.0 GB tasks may use"} {
		if !tt.HasText(text) {
			t.Fatalf("no fold check %q: %q", text, tt.Texts())
		}
	}
	// Windows change it.
	p.mode, p.windows = "windows", "1-3000\n3001-6000"
	waitFlush(a)
	tt.Frame()
	waitFlush(a)
	tt.Frame()
	found := false
	for _, text := range tt.Texts() {
		found = found || text == "about 8 s (rough; the first fold after installing also prepares the folding engine, about 2–4 min more)"
	}
	if !found {
		t.Fatalf("no windows estimate: %q", tt.Texts())
	}
	p.mode, p.windows = "genome", ""
	tt.Frame()
	waitFlush(a)
	tt.Frame()
	mustClick(t, tt, "Hide setup")
	snapshot(t, tt, "structure")
	// Copy the dot-bracket: the web's "Copy dot-bracket" copies the structure alone
	if err := tt.Click("Copy dot-bracket"); err != nil {
		t.Fatal(err)
	}
	if got := tt.Clipboard(); got != p.cache[structA].Records[0].DBN {
		t.Fatalf("clipboard %.80q", got)
	}
	// the .dbn file keeps the header and the energy, two decimals
	if !strings.HasPrefix(p.dbnText, ">ZIKV_African_KX377335-1_virusRNA:3170-6229\n") || !strings.Contains(p.dbnText, " (-452.02)\n") {
		t.Fatalf("dbn text %.80q", p.dbnText)
	}
	// Compare as B: shared pairs and pairs only in A / B.
	if err := tt.Click("Compare as B"); err != nil {
		t.Fatal(err)
	}
	csSettle(a, tt)
	if p.viewB != structB {
		t.Fatalf("viewB %q", p.viewB)
	}
	s := p.stats
	if s.PairsA != 1055 || s.PairsB != 1055-removed || s.Shared != 1055-removed || s.OnlyA != removed || s.OnlyB != 0 {
		t.Fatalf("stats %+v (removed %d)", s, removed)
	}
	for _, text := range []string{"Shared pairs", "Only in this structure", "Pair agreement (Jaccard)", "B · ZBRA_REP1 + ZBRA_REP2",
		FormatNumber(int64(1055 - removed)), FormatNumber(int64(removed)), "Clear B"} {
		if !tt.HasText(text) {
			t.Fatalf("lacks %q: %q", text, tt.Texts())
		}
	}
	if p.arcs.Shared() != 1055-removed {
		t.Fatalf("arcs shared %d", p.arcs.Shared())
	}
	snapshot(t, tt, "structure-ab")
	tt.SetDark(true)
	tt.Frame()
	snapshot(t, tt, "structure-ab-dark")
	tt.SetDark(false)
	if err := tt.Click("Clear B"); err != nil {
		t.Fatal(err)
	}
	tt.Frame()
	if p.viewB != "" {
		t.Fatal("B not cleared")
	}
}

func TestStructureFormPrefillAndRun(t *testing.T) {
	a, f := openCS(t)
	tt := ui.NewTester(a.View, 1100, 900)
	a.Navigate("structure", nil)
	csSettle(a, tt)
	p := a.PageFor("structure").(*structurePage)
	if p.mode != "genome" || p.gene != africaGene || p.evidence != "c:SUB" || p.workers != 10 {
		t.Fatalf("form %q %q %q workers %v", p.mode, p.gene, p.evidence, p.workers)
	}
	if !tt.HasText("Choose a result to display; add a second one with “Compare as B”.") {
		t.Fatalf("texts %q", tt.Texts())
	}
	// Whole RNA.
	if err := tt.Click("Run fold"); err != nil {
		t.Fatal(err)
	}
	csSettle(a, tt)
	started := f.startedKinds()
	if len(started) != 1 || *started[0].Mode != "genome" || *started[0].GeneID != africaGene ||
		strings.Join(started[0].SampleIDs, ",") != "SUB_REP1,SUB_REP2" || *started[0].Workers != 10 || len(started[0].Windows) != 0 {
		t.Fatalf("started %+v", started)
	}
	params := started[0].Parameters.(map[string]any)
	// the web RNA Structure page's CPLfold defaults
	if params["allow_pseudoknot"] != false || params["alpha"] != 0.5 || params["beam"] != 200 || params["max_phase1"] != 1 ||
		params["energy_delta"] != 5.0 || params["beta"] != 0.0 || params["energy_model"] != "DP09" {
		t.Fatalf("params %+v", params)
	}
	// The fold's status stays on the page, with Cancel; Run waits for it.
	for _, text := range []string{"Folding…", "Cancel", "Fold running…", "Fold progress"} {
		if !tt.HasText(text) {
			t.Fatalf("lacks %q: %q", text, tt.Texts())
		}
	}
	id := p.lastTask
	a.storeTask(model.Task{TaskID: id, Kind: "structure", Status: "succeeded"})
	csSettle(a, tt)
	if !tt.HasText("Fold finished") || !tt.HasText("Run fold") {
		t.Fatalf("after success %q", tt.Texts())
	}

	// Prefill from Explore's "Fold this region".
	a.Navigate("structure", map[string]any{"prefill": map[string]any{"gene": africaGene,
		"windows": []map[string]any{{"start": 3000, "end": 3400}}, "selectionKey": "c:BRA", "source": "the contact map"}})
	csSettle(a, tt)
	// pseudoknots stay off, the web's default topology
	if p.mode != "windows" || p.pseudoknot || p.windows != "3000-3400" || p.evidence != "c:BRA" {
		t.Fatalf("prefill %q %v %q %q", p.mode, p.pseudoknot, p.windows, p.evidence)
	}
	if !tt.HasText("Prefilled from the contact map. Check the window, then press Run fold below.") || !tt.HasText("Allow pseudoknots: run Phase 2 to search for crossing base pairs") {
		t.Fatalf("texts %q", tt.Texts())
	}
	snapshot(t, tt, "structure-prefill")

	// Evidence mapped to another reference than the RNA's: the check says
	// why and Run fold stays disabled.
	mismatch := "BRA · 2 datasets merged is mapped to ZBRA, not to ZAFR (the reference of this RNA). Choose evidence mapped to ZAFR."
	if !tt.HasText("Cannot run yet:") || !tt.HasText("• "+mismatch) {
		t.Fatalf("no mismatch notice: %q", tt.Texts())
	}
	_ = tt.Click("Run fold")
	csSettle(a, tt)
	if len(f.startedKinds()) != 1 {
		t.Fatalf("started %d", len(f.startedKinds()))
	}
	p.gene = "ZIKV_Brazilian_MF073357-1_virusRNA"
	tt.Frame()
	if msg := p.evidenceMismatch(); msg != "" {
		t.Fatalf("mismatch for matching evidence: %q", msg)
	}

	// Validation of the window list.
	for text, want := range map[string]string{
		"abc":     "• Not a window: abc (use start-end).",
		"1-20000": "• 1-20000 is outside 1-10807.",
		"  \n  ":  "• Add at least one window, one per line as start-end within 1-10,807.",
		// the runtime refuses a repeated window (one result per window)
		"1-500\n600-700\n1-500": "• Window 1-500 is listed more than once; give each window once.",
	} {
		p.windows = text
		tt.Frame()
		if !tt.HasText(want) {
			t.Fatalf("%q: %q", text, tt.Texts())
		}
	}
	p.windows = "3000-3400\n5000 – 5600"
	tt.Frame()
	if !tt.HasText("2 windows: 401 + 601 nt") {
		t.Fatalf("window summary %q", tt.Texts())
	}
	// Keyboard: focus the window list, then Cmd+Enter runs the fold.
	const windowField = "Windows: start-end, one per line (1-based, inclusive; at least 10 nt)"
	r, ok := tt.Find(windowField)
	if !ok {
		t.Fatal("no window field")
	}
	// The page scrolls above the pinned Run fold: bring the window list into view.
	if run, ok := tt.Find("Run fold"); ok && r.Y+r.H+40 > run.Y {
		// scroll over the page, above the pinned Run fold
		tt.Scroll(r.X+20, min(r.Y, run.Y-40), 0, r.Y+r.H+40-run.Y+60)
		tt.Frame()
		if r, ok = tt.Find(windowField); !ok || r.Y+r.H+40 > run.Y {
			t.Fatalf("window list still hidden: %+v below %+v", r, run)
		}
	}
	tt.ClickAt(r.X+20, r.Y+r.H+20)
	tt.Frame()
	tt.TypeKey(ui.Cmd, ui.KeyEnter, "")
	csSettle(a, tt)
	started = f.startedKinds()
	if len(started) != 2 {
		t.Fatalf("started %d: problems %q running %v texts %q", len(started), p.plan().problems, p.running(), tt.Texts())
	}
	req := started[1]
	params = req.Parameters.(map[string]any)
	if *req.Mode != "windows" || strings.Join(req.SampleIDs, ",") != "ZBRA_REP1,ZBRA_REP2" || params["allow_pseudoknot"] != false ||
		len(req.Windows) != 2 || req.Windows[1] != (core.Window{Start: 5000, End: 5600}) {
		t.Fatalf("request %+v params %+v", req, params)
	}
	if a.TaskLabel(a.Tasks["structure-2"]) != "Structure · BRA · 2 datasets merged · 2 windows" || p.prefillNote != "" {
		t.Fatalf("label %q note %q", a.TaskLabel(a.Tasks["structure-2"]), p.prefillNote)
	}
	// No evidence.
	a.storeTask(model.Task{TaskID: p.lastTask, Kind: "structure", Status: "succeeded"})
	p.evidence = "s:nobody"
	tt.Frame()
	if !tt.HasText("• Choose the samples whose chimeric reads guide the fold.") {
		t.Fatalf("no evidence: %q", tt.Texts())
	}
}

func TestStructureReferenceWindowForm(t *testing.T) {
	for _, tc := range []struct {
		minimum        int
		input, problem string
	}{
		{10, "1-9", "1-9 is shorter than 10 nt."},
		{10, "1-10", ""},
		{10, "30–1", "30–1: start must not exceed end."},
		{12, "1-10", "1-10 is shorter than 12 nt."},
		{12, "1-12", ""},
	} {
		t.Run(fmt.Sprintf("min%d/%s", tc.minimum, tc.input), func(t *testing.T) {
			if tc.minimum != 10 {
				previous := stKernels
				t.Cleanup(func() { stKernels = previous })
				var catalog map[string]any
				if err := json.Unmarshal(supportKernelsJSON, &catalog); err != nil {
					t.Fatal(err)
				}
				catalog["foldText"].(map[string]any)["minWindowNt"] = tc.minimum
				changed, err := json.Marshal(catalog)
				if err != nil {
					t.Fatal(err)
				}
				stKernels = parseSupportKernels(changed)
			}
			a, f, tt, _ := stSetupPage(t, 1800)
			mustClick(t, tt, "Regions (windows)")
			mustClick(t, tt, "Windows")
			tt.Type(tc.input)
			tt.Frame()
			if !tt.HasText(fmt.Sprintf("1-based, inclusive; at least %d nt", tc.minimum)) {
				t.Errorf("window field does not show the %d nt minimum", tc.minimum)
			}
			if tc.problem != "" && !tt.HasText("• "+tc.problem) {
				t.Errorf("precheck does not show %q", tc.problem)
			}
			mustClick(t, tt, "Run fold")
			csSettle(a, tt)
			started := f.startedKinds()
			if tc.problem != "" {
				if len(started) != 0 {
					t.Fatalf("invalid input submitted: %+v", started[0].Windows)
				}
			} else if len(started) != 1 || started[0].Mode == nil || *started[0].Mode != "windows" ||
				!slices.Equal(started[0].Windows, []core.Window{{Start: 1, End: uint64(tc.minimum)}}) {
				t.Fatalf("expected the inclusive window %s, got requests %+v", tc.input, started)
			}
		})
	}
}

func TestStructureOneRegionPresetKeepsWindowOrder(t *testing.T) {
	a, f, tt, p := stSetupPage(t, 1800)
	mustClick(t, tt, "Regions (windows)")
	mustClick(t, tt, "Windows")
	tt.Type("30-1")
	mustClick(t, tt, "Custom")
	mustClick(t, tt, "Intramolecular · one region")
	tt.Frame()
	if p.windows != "30-1" || !tt.HasText("• 30-1: start must not exceed end.") {
		t.Fatalf("one-region preset changed the input or cleared its precheck: %q, %v", p.windows, p.plan().problems)
	}
	mustClick(t, tt, "Run fold")
	csSettle(a, tt)
	if len(f.startedKinds()) != 0 {
		t.Fatal("one-region preset submitted reversed coordinates")
	}
}

func TestStructureTwoRegionInputForm(t *testing.T) {
	for _, minimum := range []int{1, 3} {
		for _, engine := range []string{engineCPLcofold, engineComrades} {
			for _, tc := range []struct {
				name, first, second, problem string
				positions                    [4]uint64
			}{
				{"reverse-A", "30-1", "41-70", "Region 1: 30-1: start must not exceed end.", [4]uint64{}},
				{"reverse-B", "1-30", "70-41", "Region 2: 70-41: start must not exceed end.", [4]uint64{}},
				{"reverse-both", "30-1", "70-41", "Region 2: 70-41: start must not exceed end.", [4]uint64{}},
				{"empty-A", "", "41-70", "Region 1: enter it as start-end", [4]uint64{}},
				{"empty-B", "1-30", "", "Region 2: enter it as start-end", [4]uint64{}},
				{"zero-start", "0-30", "41-70", "Region 1: 0-30 is outside", [4]uint64{}},
				{"ordered-fragments", "51-80", "1-30", "", [4]uint64{51, 80, 1, 30}},
				{"four-plus-four", "3-6", "8-11", "", [4]uint64{3, 6, 8, 11}},
				{"singleton-A", "7-7", "41-70", "", [4]uint64{7, 7, 41, 70}},
				{"singleton-B", "1-30", "19-19", "", [4]uint64{1, 30, 19, 19}},
				{"singletons", "7-7", "19-19", "", [4]uint64{7, 7, 19, 19}},
				{"three-plus-three", "3-5", "8-10", "", [4]uint64{3, 5, 8, 10}},
			} {
				t.Run(fmt.Sprintf("min%d/%s/%s", minimum, engine, tc.name), func(t *testing.T) {
					if minimum != 1 {
						stInjectFoldTextMinimums(t, 12, 8, minimum)
					}
					a, f, tt, p := stSetupPage(t, 2200)
					if engine == engineCPLcofold {
						stPick(t, tt, engineCPLcofold, true)
					} else {
						stPick(t, tt, engineComrades, true)
					}
					mustClick(t, tt, "Region 1")
					tt.Type(tc.first)
					mustClick(t, tt, "Region 2")
					tt.Type(tc.second)
					tt.Frame()
					problem := tc.problem
					if problem == "" {
						for i := 0; i < 2; i++ {
							if tc.positions[2*i+1]-tc.positions[2*i]+1 < uint64(minimum) {
								problem = fmt.Sprintf("Region %d: at least %d nt.", i+1, minimum)
								break
							}
						}
					}
					if problem != "" && !tt.HasText(problem) {
						t.Errorf("missing precheck %q; got %v", problem, p.plan().problems)
					}
					mustClick(t, tt, "Run fold")
					csSettle(a, tt)
					started := f.startedKinds()
					t.Logf("engine=%s; input=%q/%q; StartTask calls=%d; problems=%q", engine, p.region1, p.region2, len(started), p.plan().problems)
					if p.region1 != tc.first || p.region2 != tc.second {
						t.Fatal("validation rewrote an input field")
					}
					if problem != "" {
						if len(started) != 0 {
							t.Fatalf("invalid regions submitted: %+v", started[0].Regions)
						}
						return
					}
					want := []core.Region{{GeneID: africaGene, Start: tc.positions[0], End: tc.positions[1]},
						{GeneID: africaGene, Start: tc.positions[2], End: tc.positions[3]}}
					mode := map[string]string{engineCPLcofold: "cofold", engineComrades: "paired"}[engine]
					if len(started) != 1 || started[0].Engine == nil || *started[0].Engine != engine ||
						started[0].Mode == nil || *started[0].Mode != mode || !slices.Equal(started[0].Regions, want) {
						t.Fatalf("expected unaltered regions %+v; tasks=%+v", want, started)
					}
					t.Logf("submitted regions=%+v, mode=%s", started[0].Regions, *started[0].Mode)
				})
			}
		}
	}
}

func TestStructureTwoRegionPresetKeepsOrder(t *testing.T) {
	for _, preset := range []string{stWorkflowLong, stWorkflowInter, stWorkflowHomodimer, stWorkflowShort} {
		t.Run(preset, func(t *testing.T) {
			a, f, tt, p := stSetupPage(t, 2200)
			if preset == stWorkflowInter {
				ref := p.geneReference()
				ref.RNASequences = append(slices.Clone(ref.RNAs()), model.Sequence{Name: "partner", Length: 100})
				tt.Frame()
			}
			mustClick(t, tt, "Regions (windows)")
			mustClick(t, tt, "Windows")
			tt.Type("30-1")
			mustClick(t, tt, "Custom")
			longLabel := stWorkflowLabels[slices.Index(stWorkflows, stWorkflowLong)]
			mustClick(t, tt, longLabel)
			mustClick(t, tt, "Region 2")
			tt.Type("41-70")
			if preset != stWorkflowLong {
				mustClick(t, tt, longLabel)
				mustClick(t, tt, stWorkflowLabels[slices.Index(stWorkflows, preset)])
			}
			tt.Frame()
			if p.region1 != "30-1" || !tt.HasText("30-1: start must not exceed end.") ||
				(preset == stWorkflowHomodimer && p.region2 != "30-1") || (preset == stWorkflowShort && p.windows != "30-1") {
				t.Errorf("preset changed or accepted reversed coordinates: first=%q second=%q windows=%q problems=%v", p.region1, p.region2, p.windows, p.plan().problems)
			}
			mustClick(t, tt, "Run fold")
			csSettle(a, tt)
			if started := f.startedKinds(); len(started) != 0 {
				t.Fatalf("preset submitted invalid coordinates: regions=%+v windows=%+v", started[0].Regions, started[0].Windows)
			}
			t.Logf("preset=%s; region1=%q region2=%q windows=%q; StartTask calls=0", preset, p.region1, p.region2, p.windows)

			// Correcting the field must unblock this same form and preserve the coordinates.
			field := "Region 1"
			if preset == stWorkflowShort {
				field = "Windows"
			}
			mustClick(t, tt, field)
			tt.TypeKey(ui.Cmd, ui.KeyA, "")
			tt.Type("5-34")
			mustClick(t, tt, "Run fold")
			csSettle(a, tt)
			started := f.startedKinds()
			if len(started) != 1 {
				t.Fatalf("corrected preset did not submit: %v", p.plan().problems)
			}
			if preset == stWorkflowShort {
				if !slices.Equal(started[0].Windows, []core.Window{{Start: 5, End: 34}}) || len(started[0].Regions) != 0 {
					t.Fatalf("single-region preset changed the corrected window: %+v", started[0])
				}
			} else {
				second := core.Region{GeneID: africaGene, Start: 41, End: 70}
				if preset == stWorkflowInter {
					second.GeneID = "partner"
				} else if preset == stWorkflowHomodimer {
					second.Start, second.End = 5, 34 // CPLcofold's homodimer mirrors region 1
				}
				if !slices.Equal(started[0].Regions, []core.Region{{GeneID: africaGene, Start: 5, End: 34}, second}) ||
					*started[0].Engine != engineCPLcofold {
					t.Fatalf("two-region preset changed the corrected regions: %+v", started[0].Regions)
				}
			}
			t.Logf("corrected preset=%s; submitted regions=%+v, windows=%+v", preset, started[0].Regions, started[0].Windows)
		})
	}
}

func TestStructureWholeReferenceMinimumForm(t *testing.T) {
	for _, minimum := range []int{1, 3} {
		for _, engine := range []string{engineCPLfold, engineVienna, engineComrades} {
			for _, length := range []int{0, 1, 2, 3} {
				t.Run(fmt.Sprintf("min%d/%s/%dnt", minimum, engine, length), func(t *testing.T) {
					if minimum != 1 {
						stInjectFoldTextMinimums(t, 12, 8, minimum)
					}
					a, f := openCS(t)
					a.Project.References = []model.Reference{{ID: "ref", Sequences: []model.Sequence{{Name: "short", Length: length}}}}
					a.Project.Samples = []model.Sample{{ID: "reads", ReferenceID: "ref", Ready: true}}
					a.Project.Conditions = nil
					a.Selected = Selection{ReferenceID: "ref", Gene: "short", Key: "s:reads"}
					f.ops["list_samples"] = core.Obj{"samples": a.Project.Samples, "references": a.Project.References}
					f.ops["list_structures"] = core.Obj{"structures": []any{}}
					tt := ui.NewTester(a.View, 1100, 2200)
					a.Navigate("structure", nil)
					csSettle(a, tt)
					p := a.PageFor("structure").(*structurePage)
					if engine == engineVienna {
						stPick(t, tt, engineVienna, false)
					} else if engine == engineComrades {
						stPick(t, tt, engineComrades, false)
					}
					mustClick(t, tt, "Run fold")
					csSettle(a, tt)
					started := f.startedKinds()
					t.Logf("whole reference=%d nt, minimum=%d, engine=%s; StartTask calls=%d; problems=%q", length, minimum, engine, len(started), p.plan().problems)
					if length < minimum {
						if len(started) != 0 {
							t.Fatal("short whole reference submitted a task")
						}
						if length > 0 && !tt.HasText(fmt.Sprintf("at least %d nt", minimum)) {
							t.Fatal("whole reference did not show the catalog minimum")
						}
					} else if len(started) != 1 || started[0].GeneID == nil || *started[0].GeneID != "short" ||
						started[0].Mode == nil || *started[0].Mode != "genome" || len(started[0].Windows) != 0 {
						t.Fatalf("whole reference must use minSequenceNt, not window/paste minimums: %+v", started)
					}
				})
			}
		}
	}
}

func TestStructureTwoRegionReferenceLengths(t *testing.T) {
	for _, engine := range []string{engineCPLcofold, engineComrades} {
		for _, lengths := range [][2]int{{0, 30}, {30, 0}, {1, 1}} {
			t.Run(fmt.Sprintf("%s/%d+%d", engine, lengths[0], lengths[1]), func(t *testing.T) {
				a, f, tt, p := stSetupPage(t, 2200)
				ref := p.geneReference()
				ref.RNASequences = slices.Clone(ref.RNAs())
				for i := range ref.RNASequences {
					if ref.RNASequences[i].Name == p.gene {
						ref.RNASequences[i].Length = lengths[0]
					}
				}
				ref.RNASequences = append(ref.RNASequences, model.Sequence{Name: "short-partner", Length: lengths[1]})
				tt.Frame()
				if engine == engineCPLcofold {
					stPick(t, tt, engineCPLcofold, true)
				} else {
					stPick(t, tt, engineComrades, true)
				}
				mustClick(t, tt, "Region 1")
				tt.Type(fmt.Sprintf("1-%d", max(lengths[0], 30)))
				mustClick(t, tt, "Region 2 RNA")
				mustClick(t, tt, fmt.Sprintf("short-partner · %d nt", lengths[1]))
				mustClick(t, tt, "Region 2")
				tt.Type(fmt.Sprintf("1-%d", max(lengths[1], 30)))
				if lengths == [2]int{1, 1} {
					// Replace both inputs through the controls, not by calling a parser.
					for _, field := range []string{"Region 1", "Region 2"} {
						mustClick(t, tt, field)
						tt.TypeKey(ui.Cmd, ui.KeyA, "")
						tt.Type("1-1")
					}
				}
				mustClick(t, tt, "Run fold")
				csSettle(a, tt)
				started := f.startedKinds()
				t.Logf("reference lengths=%v engine=%s; StartTask calls=%d; problems=%q", lengths, engine, len(started), p.plan().problems)
				if lengths[0] == 0 || lengths[1] == 0 {
					if len(started) != 0 {
						t.Fatalf("empty reference submitted regions %+v", started[0].Regions)
					}
				} else if len(started) != 1 || !slices.Equal(started[0].Regions, []core.Region{
					{GeneID: africaGene, Start: 1, End: 1}, {GeneID: "short-partner", Start: 1, End: 1},
				}) {
					t.Fatalf("single-base references must submit their exact fragments: %+v", started)
				}
			})
		}
	}
}

func TestStructurePairFromCompare(t *testing.T) {
	a, f := openCS(t)
	readB, listAB, _ := stFixtureB(t)
	f.structures[structB] = readB
	tt := ui.NewTester(a.View, 1100, 900)
	// Only A is listed when the Structure page opens.
	a.Navigate("structure", map[string]any{"pair": []string{structA, structB}, "pairLabels": []string{"AFR (2 merged)", "BRA (2 merged)"}})
	csSettle(a, tt)
	p := a.PageFor("structure").(*structurePage)
	if p.viewA != structA || p.viewB != "" || len(p.pendingPair) != 2 {
		t.Fatalf("view %q %q pending %v", p.viewA, p.viewB, p.pendingPair)
	}
	if !tt.HasText("Folding AFR (2 merged) (A) and BRA (2 merged) (B); they show here as the folds finish.") {
		t.Fatalf("texts %q", tt.Texts())
	}
	// B finishes: the list reloads and B shows below A.
	f.ops["list_structures"] = listAB
	a.Tasks[structB] = model.Task{TaskID: structB, Kind: "structure", Status: "running"}
	a.storeTask(model.Task{TaskID: structB, Kind: "structure", Status: "succeeded"})
	csSettle(a, tt)
	if p.viewA != structA || p.viewB != structB || p.pendingPair != nil {
		t.Fatalf("view %q %q pending %v", p.viewA, p.viewB, p.pendingPair)
	}
	if !tt.HasText("Shared pairs") {
		t.Fatalf("texts %q", tt.Texts())
	}
}

func TestParseWindowsAndCoverage(t *testing.T) {
	windows, errs := stParseWindows("1-10, 2300:2700; 50 90\n1-9; 30–1; 0-10", 2700)
	if !slices.Equal(windows, []core.Window{{Start: 1, End: 10}, {Start: 2300, End: 2700}, {Start: 50, End: 90}}) ||
		!slices.Equal(errs, []string{"1-9 is shorter than 10 nt.", "30–1: start must not exceed end.", "0-10 is outside 1-2700."}) {
		t.Fatalf("windows %+v errs %v", windows, errs)
	}
	// A window fold against a whole-RNA fold: pairs count inside the window only.
	whole := structureRecord{WindowStart: 1, WindowEnd: 40, Sequence: strings.Repeat("A", 40), DBN: "((((....))))" + strings.Repeat(".", 8) + "((((....))))" + strings.Repeat(".", 8)}
	window := structureRecord{WindowStart: 21, WindowEnd: 40, Sequence: strings.Repeat("A", 20), DBN: "((((....))))[[..]].."}
	_, _, s := stCompare([]structureRecord{whole}, []structureRecord{window}, true)
	if !s.DifferentCover || s.PairsA != 4 || s.PairsB != 6 || s.Shared != 4 || s.OnlyB != 2 || s.KnottedB != 2 || s.Jaccard != "0.667" {
		t.Fatalf("stats %+v", s)
	}
}

func TestStructureShadeByChimeraSupport(t *testing.T) {
	a, f := openFixture(t)
	f.ops["list_structures"] = fixture(t, "structure_list.json")
	p := a.PageFor("structure").(*structurePage)
	tt := ui.NewTester(a.View, 1280, 900)
	a.Navigate("structure", nil)
	waitFlush(a)
	tt.Frame()
	var result structureResult
	if err := model.Decode(fixture(t, "structure_read.json"), &result); err != nil {
		t.Fatal(err)
	}
	if len(result.Records) == 0 || len(result.Records[0].Bonus) != len(result.Records[0].Pairs) {
		t.Fatalf("fixture lacks bonus values")
	}
	id := result.Structure.ID
	p.cache[id] = &result
	p.show(id)
	tt.Frame()
	mustClick(t, tt, "Hide setup") // the viewer under the setup comes into view
	if len(p.arcs.WeightA) != len(p.arcs.A) || len(p.arcs.A) == 0 {
		t.Fatalf("weights %d for %d arcs", len(p.arcs.WeightA), len(p.arcs.A))
	}
	positive := 0
	for _, w := range p.arcs.WeightA {
		if w > 0 {
			positive++
		}
	}
	if positive == 0 {
		t.Fatal("no chimera-supported pair")
	}
	// A alone is in the web's pair styles, already shaded by HYB bonus:
	// as the web, no switch
	if _, ok := tt.Find("Shade by chimera support"); ok {
		t.Fatal("shade switch shown for A alone")
	}
	// in one colour the arcs lose those styles: the switch shades them
	p.view, p.layers.mono = "Arc", true
	tt.Frame()
	if err := tt.Click("Shade by chimera support"); err != nil {
		t.Fatal(err)
	}
	tt.Frame()
	if !p.shade || !p.arcs.Shade {
		t.Fatal("shading not on")
	}
	snapshot(t, tt, "structure-shaded")
}

func TestStructureMemoryClaim(t *testing.T) {
	genome := core.TaskStartRequest{Kind: "structure"}
	if got := StructureMemClaim(genome, 10807, false); got != core.CPLfoldMemoryMB(10807, false) {
		t.Fatalf("genome claim %d MiB", got)
	}
	workers := uint32(2)
	windows := core.TaskStartRequest{Kind: "structure", Workers: &workers,
		Windows: []core.Window{{Start: 1, End: 4000}, {Start: 3001, End: 7000}, {Start: 6001, End: 10000}}}
	// three 4000-nt pseudoknot windows, two at a time (above the 4096 MiB floor)
	if got := StructureMemClaim(windows, 10807, true); got != 2*core.CPLfoldMemoryMB(4000, true) {
		t.Fatalf("windows claim %d MiB", got)
	}
	msg := StructureStartError(errors.New("task mem_mb must be between 1 and the budget (8192)"), 16231)
	if !strings.Contains(msg, "15.9 GB") || !strings.Contains(msg, "Preferences") {
		t.Fatalf("message %q", msg)
	}
}

// The web's ViennaRNA mode: an engine choice with its settings and hard pairs.
func TestStructureViennaForm(t *testing.T) {
	a, f := openCS(t)
	tt := ui.NewTester(a.View, 1100, 1300)
	a.Navigate("structure", nil)
	csSettle(a, tt)
	p := a.PageFor("structure").(*structurePage)
	if p.engine != engineCPLfold || p.temperature != 37 || p.minLoop != 3 {
		t.Fatalf("defaults %q %v %v", p.engine, p.temperature, p.minLoop)
	}
	stPick(t, tt, engineVienna, false)
	tt.Frame()
	for _, text := range []string{"ViennaRNA settings", "37 °C · minimum loop 3 · defaults", "Algorithm", "ViennaRNA MFE, 37 °C, minimum loop 3",
		"• ViennaRNA MFE folds the sequence alone: the chimeric reads are not used, the samples only give the reference."} {
		if !tt.HasText(text) {
			t.Fatalf("lacks %q: %q", text, tt.Texts())
		}
	}
	if tt.HasText("Advanced settings") || tt.HasText("Evidence weight (alpha)") {
		t.Fatal("CPLfold settings shown for ViennaRNA")
	}
	// whole RNA, about 5 minutes by the cubic rule
	if pl := p.plan(); pl.memMB != 730 || viennaSeconds(pl.lengths) < 280 || viennaSeconds(pl.lengths) > 290 {
		t.Fatalf("memory %d MB, %g s", pl.memMB, viennaSeconds(pl.lengths))
	}
	snapshot(t, tt, "structure-vienna")
	p.hardPairs = "120-188\n5-4\nabc"
	tt.Frame()
	for _, text := range []string{"• Hard pair line 2 must have i < j.", "• Hard pair line 3 must be one pair as i-j, for example 4-18."} {
		if !tt.HasText(text) {
			t.Fatalf("lacks %q: %q", text, tt.Texts())
		}
	}
	p.mode, p.windows, p.hardPairs, p.temperature = "windows", "100-400", "120-188\n500-560", 25
	tt.Frame()
	if !tt.HasText("• Hard pair 500-560 is not inside a folded window.") {
		t.Fatalf("texts %q", tt.Texts())
	}
	p.hardPairs = "120 - 188"
	tt.Frame()
	if err := tt.Click("Run fold"); err != nil {
		t.Fatal(err)
	}
	csSettle(a, tt)
	started := f.startedKinds()
	if len(started) != 1 || started[0].Engine == nil || *started[0].Engine != "viennarna" || *started[0].Workers != 1 {
		t.Fatalf("started %+v", started)
	}
	params := started[0].Parameters.(map[string]any)
	if params["temperature"] != 25.0 || params["min_loop"] != 3 || fmt.Sprint(params["hard_pairs"]) != "[[120 188]]" {
		t.Fatalf("params %+v", params)
	}
}

// The web's COMRADES(ViennaRNA) mode: evidence settings and its window limit.
func TestStructureComradesForm(t *testing.T) {
	a, f := openCS(t)
	tt := ui.NewTester(a.View, 1100, 1400)
	a.Navigate("structure", nil)
	csSettle(a, tt)
	p := a.PageFor("structure").(*structurePage)
	stPick(t, tt, engineComrades, false)
	p.advancedOpen = true
	tt.Frame()
	for _, text := range []string{"Ranked stem constraints", "Strongest RNAduplex stems tried as hard pairs, 1 to 75. Default 75.", "Randomised folds", "Seed", "Evidence", "SUB · 2 datasets merged",
		"75 stems · 0 randomised folds · seed HYB2-Web", "• COMRADES(ViennaRNA) folds at most 3,000 nt at a time, as the web: fold windows of that size."} {
		if !strings.Contains(strings.Join(tt.Texts(), "\n"), text) {
			t.Fatalf("lacks %q: %q", text, tt.Texts())
		}
	}
	if tt.HasText("Hard base pairs (optional): i-j, one per line, RNA positions") {
		t.Fatal("hard pairs shown for COMRADES")
	}
	snapshot(t, tt, "structure-comrades")
	// more than 100 randomised folds wait for the large-ensemble consent
	p.mode, p.windows, p.randomFolds = "windows", "2800-3300", 150
	tt.Frame()
	if !tt.HasText("• Confirm the large ensemble under COMRADES settings (more than 100 randomised folds) to run it.") ||
		!tt.HasText("I understand that up to 1,000 serial folds may take a long time; Cancel stops them.") {
		t.Fatalf("no large-ensemble consent: %q", tt.Texts())
	}
	p.allowLargeEnsemble = true
	tt.Frame()
	if tt.HasText("• Confirm the large ensemble under COMRADES settings (more than 100 randomised folds) to run it.") {
		t.Fatal("the consent did not lift the block")
	}
	p.mode, p.windows, p.randomFolds, p.seed, p.homodimerOnly = "windows", "2800-3300", 5, " run1 ", true
	tt.Frame()
	if err := tt.Click("Run fold"); err != nil {
		t.Fatal(err)
	}
	csSettle(a, tt)
	started := f.startedKinds()
	if len(started) != 1 || *started[0].Engine != "comrades" {
		t.Fatalf("started %+v", started)
	}
	params := started[0].Parameters.(map[string]any)
	if params["random_folds"] != 5 || params["seed"] != "run1" || params["constraint_limit"] != 75 || params["homodimer_only"] != true {
		t.Fatalf("params %+v", params)
	}
}

// The ViennaRNA estimate is near measured folds at short lengths too.
func TestViennaEstimateNearMeasured(t *testing.T) {
	for _, m := range []struct {
		nt      int
		seconds float64
	}{{1000, 0.81}, {3000, 10.9}, {10_807, 285}} {
		if got := viennaSeconds([]int{m.nt}); got < m.seconds*0.8 || got > m.seconds*1.25 {
			t.Errorf("%d nt: %.2f s, measured %.2f s", m.nt, got, m.seconds)
		}
	}
}

// CPLcofold: two regions as two strands, from Explore's contact map or the
// form, with the chimeras or the sequence alone.
func TestStructureCofoldForm(t *testing.T) {
	a, f := openCS(t)
	tt := ui.NewTester(a.View, 1100, 1400)
	a.Navigate("structure", map[string]any{"prefill": map[string]any{
		"regions":      []core.Region{{GeneID: africaGene, Start: 1, End: 45}, {GeneID: africaGene, Start: 1086, End: 1134}},
		"selectionKey": "c:SUB", "source": "the contact map"}})
	csSettle(a, tt)
	p := a.PageFor("structure").(*structurePage)
	if p.engine != engineCPLcofold || p.region1 != "1-45" || p.region2 != "1086-1134" || p.gene2 != africaGene {
		t.Fatalf("prefill %q %q %q %q", p.engine, p.region1, p.region2, p.gene2)
	}
	for _, text := range []string{"Regions", "CPLcofold · Hyb2", "COMRADES · for comparison", "Region 1 (strand A)", "Region 2 (strand B)",
		"2 regions as two strands, 45 + 49 nt",
		"• Chimeras with one arm in each region join the strands; chimeras with both arms in one region are evidence within it."} {
		if !tt.HasText(text) {
			t.Fatalf("lacks %q: %q", text, tt.Texts())
		}
	}
	snapshot(t, tt, "structure-cofold")
	if err := tt.Click("Run fold"); err != nil {
		t.Fatal(err)
	}
	csSettle(a, tt)
	started := f.startedKinds()
	if len(started) != 1 {
		t.Fatalf("started %d: %q", len(started), p.plan().problems)
	}
	req := started[0]
	params := req.Parameters.(map[string]any)
	if *req.Engine != "cplcofold" || *req.Mode != "cofold" || len(req.Windows) != 0 || len(req.Regions) != 2 ||
		req.Regions[1] != (core.Region{GeneID: africaGene, Start: 1086, End: 1134}) || params["evidence"] != nil ||
		params["allow_pseudoknot"] != false || *req.Workers != 1 {
		t.Fatalf("request %+v params %+v", req, params)
	}
	// sequence only: RNAcofold of the same two regions, ViennaRNA's settings
	mustClick(t, tt, "Sequence only")
	tt.Frame()
	if pl := p.plan(); p.engine != engineRNAcofold || *pl.req.Engine != "viennarna" || *pl.req.Mode != "cofold" ||
		pl.req.Regions[1] != req.Regions[1] || len(pl.problems) != 0 || !tt.HasText("RNAcofold") || tt.HasText("CPLcofold · Hyb2") {
		t.Fatalf("RNAcofold %+v %+v %q", pl.req, pl.req.Parameters, pl.problems)
	}
	if got, _ := json.Marshal(p.plan().req.Parameters); string(got) != `{"min_loop":3,"temperature":37}` {
		t.Fatalf("RNAcofold parameters %s", got)
	}
	// guided again: CPLcofold, the energy model and beam it supports
	mustClick(t, tt, "Guided by HYB chimeras")
	tt.Frame()
	if p.engine != engineCPLcofold {
		t.Fatalf("guided two regions: %q", p.engine)
	}
	p.model, p.beam = "CC06", 500
	if pl := p.plan(); len(pl.problems) != 2 {
		t.Fatalf("model and beam problems %q", pl.problems)
	}
	p.model, p.beam = "DP09", 20
	for text, want := range map[string]string{"": "Region 2: enter it as start-end, for example 1-45.",
		"1090-1086": "Region 2: 1090-1086: start must not exceed end.", "1-20000": "Region 2: 1-20000 is outside 1-10,807."} {
		p.region2 = text
		if pl := p.plan(); !slices.Contains(pl.problems, want) {
			t.Fatalf("%q: %q", text, pl.problems)
		}
	}
	p.region2 = "1086-1090"
	if pl := p.plan(); len(pl.problems) != 0 || pl.req.Regions[1] != (core.Region{GeneID: africaGene, Start: 1086, End: 1090}) {
		t.Fatalf("a five-base independent fragment is valid: %+v %q", pl.req.Regions, pl.problems)
	}
	// COMRADES(ViennaRNA) of the same two regions joined by the web's spacer
	p.region2 = "1086-1134"
	tt.Frame()
	mustClick(t, tt, "COMRADES · for comparison")
	tt.Frame()
	if p.engine != engineComrades || p.mode != "paired" {
		t.Fatalf("COMRADES of two regions: %q %q", p.engine, p.mode)
	}
	for _, text := range []string{"Region 2 (strand B)", "• Only chimeras with one arm in each region are evidence; RNAduplex predicts their intermolecular pairs."} {
		if !tt.HasText(text) {
			t.Fatalf("lacks %q: %q", text, tt.Texts())
		}
	}
	snapshot(t, tt, "structure-comrades-paired")
	pl := p.plan()
	if len(pl.problems) != 0 || *pl.req.Mode != "paired" || *pl.req.Engine != "comrades" || len(pl.req.Regions) != 2 ||
		len(pl.req.Windows) != 0 || pl.span() != "45 + 49 nt" {
		t.Fatalf("paired plan %+v %q", pl.req, pl.problems)
	}
	p.region1, p.region2 = "1-1500", "2000-3500"
	if pl := p.plan(); !slices.Contains(pl.problems, "Both regions and the 100-nt spacer are 3,101 nt; COMRADES(ViennaRNA) folds at most 3,000 nt, as the web.") {
		t.Fatalf("too long %q", pl.problems)
	}
	// a large ensemble needs the confirmation in this layout too
	p.region1, p.region2, p.randomFolds = "1-45", "1086-1134", 500
	if pl := p.plan(); !slices.Contains(pl.problems, "Confirm the large ensemble under COMRADES settings (more than 100 randomised folds) to run it.") {
		t.Fatalf("large ensemble %q", pl.problems)
	}
	p.randomFolds = 0
	// two joined regions are a COMRADES layout only: sequence only keeps
	// the two regions, as RNAcofold's two strands
	p.setSteps(false, true)
	if pl := p.plan(); p.engine != engineRNAcofold || p.mode != "genome" || *pl.req.Mode != "cofold" || len(pl.req.Regions) != 2 {
		t.Fatalf("sequence only %q %q", p.engine, p.mode)
	}
	// COMRADES kept for one region: the whole RNA again
	p.engine, p.mode = engineComrades, "paired"
	tt.Frame()
	mustClick(t, tt, "One region")
	tt.Frame()
	if pl := p.plan(); p.engine != engineComrades || p.mode != "genome" || *pl.req.Mode != "genome" {
		t.Fatalf("COMRADES of one region: %q %q", p.engine, p.mode)
	}
	// a window prefill goes back to CPLfold
	p.engine = engineCPLcofold
	a.Navigate("structure", map[string]any{"prefill": map[string]any{"gene": africaGene,
		"windows": []map[string]any{{"start": 3000, "end": 3400}}}})
	csSettle(a, tt)
	if p.engine != engineCPLfold || p.mode != "windows" {
		t.Fatalf("window prefill %q %q", p.engine, p.mode)
	}
}

// A CPLcofold record is drawn on its RNA positions, written with '&' at
// the strand break and counted only inside its two regions.
func TestStructureCofoldRecord(t *testing.T) {
	r := structureRecord{WindowStart: 1, WindowEnd: 14, Sequence: "GGGAAACCCUUUCC", DBN: "(((....)))..()",
		Positions: []int{1, 2, 3, 4, 5, 6, 101, 102, 103, 104, 105, 106, 107, 108}, Cutpoint: 6,
		Segments: []core.Region{{GeneID: "G", Start: 1, End: 6}, {GeneID: "G", Start: 101, End: 108}}}
	pairs := stRecordPairs(r)
	want := []stPair{{I: 3, J: 102}, {I: 2, J: 103}, {I: 1, J: 104}, {I: 107, J: 108}}
	if !slices.Equal(pairs, want) {
		t.Fatalf("pairs %+v", pairs)
	}
	if s, e := r.span(); s != 1 || e != 108 {
		t.Fatalf("span %d-%d", s, e)
	}
	if got := r.ranges(); !slices.Equal(got, [][2]int{{1, 6}, {101, 108}}) {
		t.Fatalf("ranges %v", got)
	}
	if r.localOf(102) != 8 || r.positionOf(8) != 102 || r.localOf(50) != 0 {
		t.Fatal("position mapping")
	}
	if got := stDBNText("G", []structureRecord{r}); got != ">G:1-6 + G:101-108\nGGGAAA&CCCUUUCC\n(((...&.)))..()\n" {
		t.Fatalf("dbn %q", got)
	}
	ct := strings.Split(stCTText("G", []structureRecord{r}), "\n")
	if ct[0] != "14 ENERGY = NA G:1-6 + G:101-108" || ct[6] != "6\tA\t5\t0\t0\t6" || ct[7] != "7\tC\t0\t8\t0\t7" ||
		ct[8] != "8\tC\t7\t9\t3\t8" {
		t.Fatalf("ct %q", ct[:9])
	}
	// a whole-RNA fold is compared only inside the two regions
	whole := structureRecord{WindowStart: 1, WindowEnd: 200, Sequence: strings.Repeat("A", 200), Pairs: [][2]int{{1, 104}, {50, 60}}}
	_, _, stats := stCompare([]structureRecord{r}, []structureRecord{whole}, true)
	if stats.PairsB != 1 || stats.Shared != 1 {
		t.Fatalf("stats %+v", stats)
	}
	// the other views draw A+B indices; the folded layout drops the linker
	res := &structureResult{Records: []structureRecord{r}}
	vp, _, start, length, seq := stViewData(res, "all")
	if start != 1 || length != 14 || seq != r.Sequence || len(vp) != 4 || vp[2] != (widgets.LayeredPair{I: 1, J: 10}) {
		t.Fatalf("view %+v %d %d", vp, start, length)
	}
	// two RNAs: drawn on A+B indices; the .ct numbers A+B as the web
	two := r
	two.Positions = []int{1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14}
	two.Segments = []core.Region{{GeneID: "G", Start: 1, End: 6}, {GeneID: "H", Start: 40, End: 47}}
	if ct := strings.Split(stCTText("G", []structureRecord{two}), "\n"); ct[7] != "7\tC\t0\t8\t0\t7" {
		t.Fatalf("two-RNA ct %q", ct[7])
	}
	// the pairs TSV: the web's A+B positions and strand columns, then each end's RNA position
	table := stPairsTable([]structureRecord{r}, "CPLcofold", nil, false)
	if got := strings.Join(table[0][13:], ","); got != "cutpoint,left_strand,left_strand_position,right_strand,right_strand_position,left_rna,left_rna_position,right_rna,right_rna_position" {
		t.Fatalf("pairs header %q", got)
	}
	if got := strings.Join(table[1], ","); got != "1,G,10,U,G–U,no,,,none,0,primary,,CPLcofold,6,A,1,B,4,G,1,G,104" {
		t.Fatalf("pairs row %q", got)
	}
	if got := strings.Join(stPairsTable([]structureRecord{two}, "CPLcofold", nil, false)[4], ","); !strings.HasSuffix(got, ",6,B,7,B,8,H,46,H,47") {
		t.Fatalf("two-RNA pairs row %q", got)
	}
	// BPSEQ has no break: the comment names the strands, positions are local
	if bp := strings.Split(stBPSEQText("G", []structureRecord{two}), "\n"); !strings.HasPrefix(bp[0], "# G:1-6 + H:40-47; two strands: A is 1-6, B 7-14;") {
		t.Fatalf("two-RNA bpseq %q", bp[0])
	}
	// a two-strand B shown on another reference is plain pairs there
	ref := strings.Repeat("ACGUUGCA", 25)
	m, err := seqmap.Align(ref, ref)
	if err != nil {
		t.Fatal(err)
	}
	mapped, _ := stMapRecords([]structureRecord{r}, m)
	if mapped[0].Cutpoint != 0 || mapped[0].Positions != nil || len(stRecordPairs(mapped[0])) != 4 {
		t.Fatalf("mapped %+v", mapped[0])
	}
	if vp, _, _, _, _ := stViewData(&structureResult{Records: mapped}, "all"); len(vp) != 4 {
		t.Fatalf("mapped view %+v", vp)
	}
	coords := make([][2]float64, 17)
	if got := stDropLinker(coords, 6); len(got) != 14 {
		t.Fatalf("linker %d", len(got))
	}
}

// A CPLcofold result in the viewer: arcs on the RNA, the folded view of two
// strands, the dot-bracket with '&' and a two-strand CT.
func TestStructureCofoldViewer(t *testing.T) {
	a, f := openCS(t)
	f.ops["read_structure"] = fixture(t, "structure_read_cofold.json")
	f.ops["structure_layout"] = fixture(t, "structure_layout_cofold.json")
	tt := ui.NewTester(a.View, 1100, 1400)
	a.Navigate("structure", map[string]any{"structureId": "structure-cofold1"})
	csSettle(a, tt)
	p := a.PageFor("structure").(*structurePage)
	r := p.cache["structure-cofold1"].Records[0]
	if r.Cutpoint != 81 || len(r.Positions) != 201 || r.Positions[81] != 1052 {
		t.Fatalf("record cut %d positions %d", r.Cutpoint, len(r.Positions))
	}
	meta := p.metaLine(p.cache["structure-cofold1"])
	if !strings.Contains(meta, "Engine CPLcofold") || !strings.Contains(meta, "48 pairs between them") {
		t.Fatalf("meta %q", meta)
	}
	// the web's chain-break note and pseudoknot-off note; the experimental
	// pseudoknot energy warning only for a "heuristic" energy
	texts := strings.Join(tt.Texts(), "\n")
	for _, want := range []string{"CPLcofold · two RNA molecules · A 81 nt + B 120 nt. Chain break after position 81; coordinates exclude &. Arc view shows the separate backbones.",
		"phase-1 secondary-structure candidate", "No crossing Phase 2 layer was generated. Only Phase 1 secondary structures are ranked; beta is ignored."} {
		if !strings.Contains(texts, want) {
			t.Fatalf("lacks %q: %q", want, tt.Texts())
		}
	}
	const warning = "Experimental pseudoknot energy (Turner/DP09). This ranking score is not a validated binding free energy."
	if tt.HasText(warning) {
		t.Fatal("warning without energy metadata")
	}
	p.cache["structure-cofold1"].Meta.EnergyMetadata = map[string]any{"energy_kind": "heuristic", "energy_model": "Turner/DP09"}
	tt.Frame()
	if !tt.HasText(warning) || !tt.HasText("kcal/mol · Turner/DP09") {
		t.Fatalf("no warning %q", tt.Texts())
	}
	p.cache["structure-cofold1"].Meta.EnergyMetadata = nil
	tt.Frame()
	if !strings.Contains(p.dbnText, "&") || !strings.HasPrefix(p.dbnText, ">ZIKV_FrenchPolynesian_KJ776791-2_virusRNA:1-81 + ") {
		t.Fatalf("dbn %q", p.dbnText)
	}
	if p.arcs.Start != 1 || p.arcs.End != 1171 {
		t.Fatalf("arcs %v-%v", p.arcs.Start, p.arcs.End)
	}
	// as the web's A+B arcs: the positions between the regions take no
	// room, the backbone breaks at "A | B"
	if p.arcs.Gap != (widgets.Gap{From: 81, To: 1052}) || p.arcs.Gap.Axis(1052) != 82 || p.arcs.Gap.Position(82) != 1052 {
		t.Fatalf("gap %+v", p.arcs.Gap)
	}
	for _, tick := range p.arcs.Gap.Ticks(1, 1171, 8) {
		if tick > 81 && tick < 1052 {
			t.Fatalf("tick %v inside the gap", tick)
		}
	}
	if svg, _ := func() (string, int) { spec, _ := p.arcSpec(p.cache["structure-cofold1"]); return spec.SVG() }(); !strings.Contains(svg, `data-chain-break="81">A | B<`) ||
		!strings.Contains(svg, `data-strand="B"`) {
		t.Fatalf("svg lacks the chain break")
	}
	snapshot(t, tt, "structure-cofold-arcs")
	// two strands: Arc (the default) and Matrix only, as the web
	if p.view != "Arc" || !slices.Equal(stViewChoices(p.cache["structure-cofold1"]), []string{"Arc", "Matrix"}) {
		t.Fatalf("view %q of %q", p.view, stViewChoices(p.cache["structure-cofold1"]))
	}
	p.view = "Folded"
	csSettle(a, tt)
	if p.view != "Arc" {
		t.Fatalf("view %q offered for two strands", p.view)
	}
	p.view = "Matrix"
	csSettle(a, tt)
	if !tt.HasText("Base-pair matrix") || !tt.HasText("Matrix view of the base pairs") {
		t.Fatalf("matrix %q", tt.Texts())
	}
	// the matrix draws the strands on their A+B indices; a click there
	// inspects the RNA position the arcs show
	v, _ := p.stStructView(nil, p.cache["structure-cofold1"], widgets.ModeMatrix, ui.LightTheme(), false)
	if v.Start != 1 || v.Length != 201 || stArcPosition(p.shownA, 82) != 1052 || stViewPosition(p.shownA, 1052) != 82 {
		t.Fatalf("matrix %d+%d", v.Start, v.Length)
	}
	snapshot(t, tt, "structure-cofold-matrix")
	ct := strings.Split(stCTText("G", []structureRecord{r}), "\n")
	if ct[81] != "81\tU\t80\t0\t"+strings.Split(ct[81], "\t")[4]+"\t81" || !strings.HasPrefix(ct[82], "82\t") ||
		strings.Split(ct[82], "\t")[2] != "0" || strings.Split(ct[82], "\t")[5] != "82" {
		t.Fatalf("ct break %q %q", ct[81], ct[82])
	}
}

// The web's "Structure topology" for the whole RNA and windows: the choice
// reaches the fold request, and the memory claim follows the pseudoknot model.
func TestStructureTopologyWholeRNA(t *testing.T) {
	a, _ := openCS(t)
	tt := ui.NewTester(a.View, 1100, 2400)
	a.Navigate("structure", nil)
	csSettle(a, tt)
	p := a.PageFor("structure").(*structurePage)
	free := p.plan()
	if free.req.Parameters.(map[string]any)["allow_pseudoknot"] != false || p.mode != "genome" {
		t.Fatalf("default %v %q", free.req.Parameters.(map[string]any)["allow_pseudoknot"], p.mode)
	}
	if err := tt.Click("Allow pseudoknots: run Phase 2 to search for crossing base pairs"); err != nil {
		t.Fatal(err)
	}
	tt.Frame()
	tt.Frame()
	knotted := p.plan()
	if !p.pseudoknot || knotted.req.Parameters.(map[string]any)["allow_pseudoknot"] != true || knotted.memMB <= free.memMB {
		t.Fatalf("pseudoknot %v, params %v, memory %d vs %d", p.pseudoknot, knotted.req.Parameters.(map[string]any)["allow_pseudoknot"], knotted.memMB, free.memMB)
	}
	if !tt.HasText("the whole RNA, 10,807 nt, pseudoknots allowed") {
		t.Fatalf("plan text %q", tt.Texts())
	}
	if err := tt.Click("Secondary structure only: Phase 1 candidates, no pseudoknot search"); err != nil {
		t.Fatal(err)
	}
	tt.Frame()
	tt.Frame()
	if p.pseudoknot {
		t.Fatal("still pseudoknotted")
	}
}
