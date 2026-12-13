package views

// Compare page panels of the selected test, for a lineage comparison
// figure:
//
//   - Enriched regions: for each direction, the most significant merged
//     interaction (padj below a cutoff) that the enriched lineage's own
//     whole-RNA fold forms, its two windows cut from both lineages' folds
//     and drawn as 2D diagrams (project operation structure_regions,
//     desktop/runtime/regions.py; another candidate can be chosen).
//   - Folding energy: RNAduplex dG of 2 x L nt around the arms of every
//     interaction with padj below a cutoff, in both lineages' sequences,
//     violins per direction with a paired t-test (an `energy` task,
//     desktop/runtime/energy.py; read back with read_energy).

import (
	"fmt"
	"strconv"
	"strings"

	"github.com/egoist/mygo/ui"

	"hyb2desktop/core"
	"hyb2desktop/model"
)

func init() {
	OnTaskFinished(func(a *App, t model.Task) {
		p, ok := a.pages["compare"].(*comparePage)
		if !ok || a.Project == nil {
			return
		}
		switch t.Kind {
		case "energy":
			p.panels.clearEnergy()
			p.loadEnergy(p.selectedID)
		case "structure":
			// a new whole-RNA fold: list the folds again when the card shows
			p.panels.foldsLoaded = false
		}
	})
}

// cmpPanels is the panels' state (part of comparePage).
type cmpPanels struct {
	// whole-RNA folds of the project (list_structures, genome mode)
	folds        []structureEntry
	foldsLoading bool
	foldsLoaded  bool
	foldA, foldB string
	foldsFor     string // the test the default folds were picked for

	padj, reach, flank float64
	choice             map[string]int // direction -> chosen rank
	regions            *regionsResult
	regionsFor         string // comparison id of regions
	regionsBusy        bool
	regionsErr         string

	energyLen, energyPadj float64
	energyPick            string // "40 nt" when several lengths exist
	energy                map[string]*energyResult
	energyBusy            map[string]bool
	energyErr             map[string]string
	// energySeq is each id's read_energy in flight; an answer whose number
	// is no longer there (cleared, or read again) is dropped. energyNext
	// only grows, also across reset.
	energySeq  map[string]int
	energyNext int
	energyMsg  string
	violins    map[string][2]violinStats // id/length/side -> statistics (computed once)

	// regionsOpen and energyOpen are the user's Show/Hide choice for the
	// two cards; nil follows whether the card has something to show.
	regionsOpen, energyOpen *bool
}

// cmpCardOpen: a panel card shows its body when the user chose to, or,
// until they choose, when it is not empty (empty says why it is).
func cmpCardOpen(choice *bool, empty string) bool {
	if choice != nil {
		return *choice
	}
	return empty == ""
}

// cmpCardFold ends a panel card's title row: folded, why the card is empty
// (if it is); open, the card's buttons; then the Show/Hide button that
// records the user's choice.
func cmpCardFold(c *ui.Context, key string, choice **bool, open bool, empty string, buttons func()) {
	if !open && empty != "" {
		ui.Text(c, empty).FontSize(FontSmall).TextColor(c.Theme().TextMuted).SingleLine().Grow(1).Shrink(1).MinWidth(0).Tooltip(empty)
	} else {
		ui.Spacer(c)
	}
	if open {
		buttons()
	}
	if ui.Button(c.Key(key), map[bool]string{true: "Hide", false: "Show"}[open]).Expanded(open).Clicked() {
		show := !open
		*choice = &show
	}
}

func (s *cmpPanels) reset() {
	next := s.energyNext
	*s = cmpPanels{padj: 0.01, reach: 50, flank: 15, choice: map[string]int{}, energyLen: 40, energyPadj: 0.01}
	s.energyNext = next
	s.clearEnergy()
}

// clearEnergy forgets every read energy result, error and read in flight.
func (s *cmpPanels) clearEnergy() {
	s.energy, s.energyBusy, s.energyErr = map[string]*energyResult{}, map[string]bool{}, map[string]string{}
	s.energySeq = map[string]int{}
}

// clearEnergyOf forgets one test's energy result, error and read in flight.
func (s *cmpPanels) clearEnergyOf(id string) {
	delete(s.energy, id)
	delete(s.energyBusy, id)
	delete(s.energyErr, id)
	delete(s.energySeq, id)
}

// ---- loading

func (p *comparePage) loadFolds() {
	a, s := p.a, &p.panels
	if a.Project == nil || s.foldsLoading {
		return
	}
	s.foldsLoading = true
	path := a.Project.Path
	a.Go(func() func() {
		listed, err := a.B.ProjectOp(path, "list_structures", nil)
		var entries []structureEntry
		if err == nil {
			err = model.Decode(listed["structures"], &entries)
		}
		return func() {
			if a.Project == nil || a.Project.Path != path {
				return
			}
			s.foldsLoading, s.foldsLoaded = false, true
			s.folds = nil
			if err != nil {
				s.regionsErr = "Could not list the structures: " + err.Error()
				return
			}
			listed := map[string]bool{}
			for _, e := range entries {
				if e.Mode == "genome" && (e.Available == nil || *e.Available) {
					s.folds = append(s.folds, e)
					listed[e.ID] = true
				}
			}
			if !listed[s.foldA] || !listed[s.foldB] {
				s.foldsFor = "" // pick again; the user's choices stay while they exist
			}
		}
	})
}

// defaultFolds picks, for each condition of the test, a whole-RNA fold on
// its gene, preferring one folded with that condition's own samples.
func (p *comparePage) defaultFolds(e *comparisonEntry, ctx cmpContext) {
	s := &p.panels
	if s.foldsFor == e.ID {
		return
	}
	s.foldsFor = e.ID
	pick := func(gene string, ids []string, avoid string) string {
		best, score := "", -1
		for _, f := range s.folds {
			if f.ID == avoid {
				continue
			}
			sc := 0
			if f.GeneID == gene {
				sc += 2
			}
			if len(f.SampleIDs) > 0 && cmpSameSet(ids, f.SampleIDs) {
				sc++
			}
			if sc > score {
				best, score = f.ID, sc
			}
		}
		return best
	}
	s.foldA = pick(ctx.GeneA, ctx.IDsA, "")
	s.foldB = pick(ctx.GeneB, ctx.IDsB, s.foldA)
}

func (p *comparePage) runRegions(e *comparisonEntry) {
	a, s := p.a, &p.panels
	if a.Project == nil || s.regionsBusy {
		return
	}
	if s.foldA == "" || s.foldB == "" {
		s.regionsErr = "Choose a whole-RNA fold for each lineage."
		return
	}
	if s.regionsFor != e.ID {
		s.choice = map[string]int{}
	}
	payload := core.Obj{"comparison_id": e.ID, "structure_one": s.foldA, "structure_two": s.foldB,
		"padj": s.padj, "reach": int(s.reach), "flank": int(s.flank)}
	choice := core.Obj{}
	for k, v := range s.choice {
		choice[k] = v
	}
	payload["choice"] = choice
	s.regionsBusy, s.regionsErr = true, ""
	path, id := a.Project.Path, e.ID
	a.Go(func() func() {
		raw, err := a.B.ProjectOp(path, "structure_regions", payload)
		var res regionsResult
		if err == nil {
			err = model.Decode(raw, &res)
		}
		return func() {
			if a.Project == nil || a.Project.Path != path {
				return
			}
			s.regionsBusy = false
			if err != nil {
				s.regionsErr = err.Error()
				return
			}
			s.regions, s.regionsFor = &res, id
			for _, r := range res.Regions {
				if r.Chosen != nil {
					s.choice[r.Direction] = *r.Chosen
				}
			}
		}
	})
}

func (p *comparePage) loadEnergy(id string) {
	a, s := p.a, &p.panels
	if a.Project == nil || id == "" || s.energyBusy[id] || s.energy[id] != nil || s.energyErr[id] != "" {
		return
	}
	length := 0
	if s.energyPick != "" {
		length, _ = strconv.Atoi(strings.TrimSuffix(s.energyPick, " nt"))
	}
	s.energyBusy[id] = true
	s.energyNext++
	seq := s.energyNext
	s.energySeq[id] = seq
	path := a.Project.Path
	a.Go(func() func() {
		payload := core.Obj{"comparison_id": id}
		if length > 0 {
			payload["length"] = length
		}
		raw, err := a.B.ProjectOp(path, "read_energy", payload)
		var res energyResult
		if err == nil {
			err = model.Decode(raw, &res)
		}
		return func() {
			if a.Project == nil || a.Project.Path != path || s.energySeq[id] != seq {
				return
			}
			delete(s.energyBusy, id)
			delete(s.energySeq, id)
			if err != nil {
				s.energyErr[id] = err.Error()
				return
			}
			s.energy[id] = &res
			s.violins = nil
		}
	})
}

func (p *comparePage) runEnergy(e *comparisonEntry, ctx cmpContext) {
	a, s := p.a, &p.panels
	s.energyMsg = ""
	id := e.ID
	length, padj := int(s.energyLen), s.energyPadj
	req := core.TaskStartRequest{Kind: "energy", ComparisonID: &id, Parameters: map[string]any{"length": length, "padj": padj}}
	a.StartTask(req, fmt.Sprintf("Folding energy · %s vs %s · %d nt", ctx.LabelA, ctx.LabelB, length), func(t model.Task, err error) {
		if err != nil {
			s.energyMsg = "Could not start: " + err.Error()
			return
		}
		s.energyPick = fmt.Sprintf("%d nt", length)
	})
}

// ---- view

// panelLabels are the two conditions' names.
func (p *comparePage) panelLabels(ctx cmpContext) [2]string {
	return [2]string{ctx.LabelA, ctx.LabelB}
}

func (p *comparePage) foldTitle(f *structureEntry) string {
	names := make([]string, 0, len(f.SampleIDs))
	for _, id := range f.SampleIDs {
		names = append(names, p.sampleName(id))
	}
	evidence := strings.Join(names, " + ")
	if evidence == "" {
		evidence = "no evidence"
	}
	gene := shortName(f.GeneID)
	if r := p.a.Project.Reference(stReferenceOf(p.a.Project, f.GeneID)); r != nil {
		gene = nameOr(r.Label, gene)
	}
	return gene + " · " + evidence + " · " + FormatTime(f.CreatedAt)
}

func (p *comparePage) foldPicker(c *ui.Context, label string, color ui.Color, value *string) {
	s := &p.panels
	options := make([]string, 0, len(s.folds))
	current := ""
	for i := range s.folds {
		title := p.foldTitle(&s.folds[i])
		options = append(options, title)
		if s.folds[i].ID == *value {
			current = title
		}
	}
	ui.Column(c).Gap(Space1).Children(func() {
		ui.Text(c, label).FontSize(FontSmall).Bold().TextColor(color)
		ui.Select(c.Key("fold"), &current, options).FillWidth().Label(label).OnChange(func() {
			for i, o := range options {
				if o == current {
					*value = s.folds[i].ID
				}
			}
		})
	})
}

func (p *comparePage) regionsCard(c *ui.Context, e *comparisonEntry, ctx cmpContext) {
	t := c.Theme()
	s := &p.panels
	labels := p.panelLabels(ctx)
	if !s.foldsLoaded && !s.foldsLoading {
		p.loadFolds()
	}
	if s.foldsLoaded {
		p.defaultFolds(e, ctx)
	}
	empty := ""
	switch {
	case !s.foldsLoaded:
		empty = "Looking for whole-RNA folds…"
	case len(s.folds) < 2:
		empty = "Needs a whole-RNA fold of each lineage (Structure page)."
	}
	open := cmpCardOpen(s.regionsOpen, empty)
	Card(c, "", func() {
		ui.Row(c).Gap(Space2).AlignItems(ui.Center).Children(func() {
			ui.Text(c, "Enriched regions").FontSize(FontTitle).Bold()
			cmpCardFold(c, "cmp-regions-fold", &s.regionsOpen, open, empty, func() {
				if s.regions != nil && s.regionsFor == e.ID {
					if ui.Button(c, "Export SVG…").Tooltip("Save both regions' diagrams").Clicked() {
						p.exportRegionsSVG(ctx)
					}
					if ui.Button(c, "Export TSV…").Tooltip("Save the bases of every diagram (layout, partners)").Clicked() {
						p.exportRegionsTSV(ctx)
					}
				}
			})
		})
		if !open {
			return
		}
		ui.Text(c, fmt.Sprintf("For each direction, the most significant interaction that the enriched lineage's own whole-RNA fold forms (a predicted pair within reach of both arms), cut from both lineages' folds; windows are those pairs ± flank, joined by a %d-nt linker for the layout only.", 3)).
			FontSize(FontSmall).TextColor(t.TextMuted)
		if s.foldsLoaded && len(s.folds) < 2 {
			ui.Text(c, "Fold the whole RNA of each lineage on the Structure page (Setup → The whole RNA) to draw the regions.").TextColor(t.TextMuted)
			return
		}
		filterGrid(c, p.cardWidth(), 5, 1, func() {
			p.foldPicker(c.Key("cmp-fold-a"), "Fold of "+labels[0], cmpRed, &s.foldA)
			p.foldPicker(c.Key("cmp-fold-b"), "Fold of "+labels[1], cmpBlue, &s.foldB)
			Field(c, "padj <", func() {
				ui.NumberInput(c.Key("cmp-reg-padj"), &s.padj, 1e-12, 1, 0.001).FillWidth().Label("Regions padj cutoff")
			})
			Field(c, "Reach (nt)", func() {
				ui.NumberInput(c.Key("cmp-reg-reach"), &s.reach, 0, 1000, 10).FillWidth().Label("Reach")
			})
			Field(c, "Flank (nt)", func() {
				ui.NumberInput(c.Key("cmp-reg-flank"), &s.flank, 0, 200, 5).FillWidth().Label("Flank")
			})
		}, func() {
			label := "Show regions"
			if s.regionsBusy {
				label = "Cutting…"
			}
			if ui.PrimaryButton(c, label).Disabled(s.regionsBusy || !s.foldsLoaded).Clicked() {
				s.choice = map[string]int{}
				p.runRegions(e)
			}
		})
		if s.regionsErr != "" {
			ui.Text(c, ShortError(s.regionsErr)).TextColor(t.Danger)
		}
		res := s.regions
		if res == nil || s.regionsFor != e.ID {
			return
		}
		for k := range res.Regions {
			p.regionBlock(c.Key(fmt.Sprintf("cmp-region-%d", k)), e, k, &res.Regions[k], labels)
		}
		var notes []string
		seen := map[string]bool{}
		for _, m := range res.Alignment {
			if seen[m.To+">"+m.From] {
				continue // the reverse map of one already named
			}
			seen[m.From+">"+m.To] = true
			notes = append(notes, fmt.Sprintf("%s → %s by alignment: %.1f%% identity, %d gap columns", shortName(m.From), shortName(m.To), 100*m.Identity, m.Gaps))
		}
		if len(notes) > 0 {
			ui.Text(c, strings.Join(notes, " · ")+". Windows and interactions are on "+labels[0]+"'s coordinates; each panel shows its fold's own.").
				FontSize(FontSmall).TextColor(t.TextMuted)
		}
	})
}

func (p *comparePage) regionBlock(c *ui.Context, e *comparisonEntry, k int, r *regionResult, labels [2]string) {
	t := c.Theme()
	s := &p.panels
	color := regionColor(r.Enriched)
	ui.Column(c).Gap(Space2).Padding(Space3, 0, 0, 0).Children(func() {
		ui.Row(c).Gap(Space3).AlignItems(ui.Center).Wrap().Children(func() {
			ui.Text(c, regionName(k)+" · higher in "+labels[r.Enriched]).FontSize(FontTitle).Bold().TextColor(color)
			if len(r.Candidates) == 0 {
				ui.Text(c, fmt.Sprintf("none of the %s interactions with padj < %g is formed by %s's fold", FormatNumber(int64(r.Tested)), s.padj, labels[r.Enriched])).
					TextColor(t.TextMuted)
				return
			}
			options := make([]string, len(r.Candidates))
			current := ""
			for i := range r.Candidates {
				options[i] = candidateText(&r.Candidates[i])
				if r.Chosen != nil && r.Candidates[i].Rank == *r.Chosen {
					current = options[i]
				}
			}
			ui.Select(c.Key("candidate"), &current, options).Grow(1).Basis(320).Label(regionName(k) + " interaction").OnChange(func() {
				for i, o := range options {
					if o == current {
						s.choice[r.Direction] = r.Candidates[i].Rank
						p.runRegions(e)
					}
				}
			})
			ui.Text(c, fmt.Sprintf("of %s with padj < %g", FormatNumber(int64(r.Tested)), s.padj)).FontSize(FontSmall).TextColor(t.TextMuted)
		})
		chosen := r.chosen()
		if chosen == nil || len(r.Panels) == 0 {
			return
		}
		ui.Text(c, fmt.Sprintf("Windows %s on %s's coordinates · %d pairs of %s's fold within ±%d nt of both arms (%d of %s's)",
			windowsText(r.Windows), labels[0], chosen.PairsOwn, labels[r.Enriched], int(s.reach), chosen.PairsOther, labels[1-r.Enriched])).
			FontSize(FontSmall).TextColor(t.TextMuted)
		ui.Row(c).Gap(Space4).Wrap().AlignItems(ui.Start).Children(func() {
			for i := range r.Panels {
				pn := &r.Panels[i]
				ui.Column(c.Key(fmt.Sprintf("panel-%d", i))).Gap(Space1).Width(340).Children(func() {
					fig := regionFigure(pn, color, figPaletteOf(t), 340)
					title := labels[pn.Structure] + " fold"
					ui.Box(c).Size(340, 340).Radius(RadiusSmall).Border(1, t.Border).Role(ui.RoleImage).
						Label(fmt.Sprintf("%s, %s: %s, %s", regionName(k), title, panelPairsText(pn), panelOutsideText(pn))).
						Draw(func(pt *ui.Painter, rect ui.Rect) { fig.paint(pt, rect) })
					ui.Text(c, title+" · "+windowsText(pn.Windows)).Bold().FontSize(FontSmall)
					ui.Text(c, panelPairsText(pn)).FontSize(FontSmall).TextColor(t.TextMuted)
					ui.Text(c, panelOutsideText(pn)).FontSize(FontSmall).TextColor(t.TextMuted)
					if pn.NotDrawn > 0 {
						ui.Text(c, fmt.Sprintf("%d crossing pairs left out of the layout", pn.NotDrawn)).FontSize(FontSmall).TextColor(t.Warning)
					}
				})
			}
		})
	})
}

func (p *comparePage) energyCard(c *ui.Context, e *comparisonEntry, ctx cmpContext) {
	t := c.Theme()
	s := &p.panels
	labels := p.panelLabels(ctx)
	p.loadEnergy(e.ID)
	res := s.energy[e.ID]
	empty := ""
	switch {
	case s.energyErr[e.ID] != "" || s.energyMsg != "" || p.energyRunning():
	case res == nil:
		empty = "Loading…"
	case res.Summary == nil:
		empty = "Not computed for this test yet."
	}
	open := cmpCardOpen(s.energyOpen, empty)
	Card(c, "", func() {
		ui.Row(c).Gap(Space2).AlignItems(ui.Center).Children(func() {
			ui.Text(c, "Folding energy").FontSize(FontTitle).Bold()
			cmpCardFold(c, "cmp-energy-fold", &s.energyOpen, open, empty, func() {
				if res != nil && res.Summary != nil {
					if ui.Button(c, "Export SVG…").Tooltip("Save both violin plots").Clicked() {
						p.exportEnergySVG(ctx)
					}
					if ui.Button(c, "Export TSV…").Tooltip("Save every interaction's dG in both lineages").Clicked() {
						p.exportEnergyTSV(ctx)
					}
				}
			})
		})
		if !open {
			return
		}
		ui.Text(c, fmt.Sprintf("New calculations use RNAduplex (ViennaRNA defaults, 37 °C) on a fragment centred on each arm (bin start + 5, %s's reference) of each interaction with padj below the cutoff, once with %s's sequence and once with %s's at aligned positions. Violin plots with a paired t-test per direction; pairs with a missing dG are left out of both lineages' plots and tests.",
			labels[0], labels[0], labels[1])).FontSize(FontSmall).TextColor(t.TextMuted)
		if res != nil && res.Summary != nil {
			ui.Text(c, fmt.Sprintf("Displayed result: %s · %d interactions excluded (missing dG)", res.Summary.model(), res.Summary.ExcludedMissing)).FontSize(FontSmall).TextColor(t.TextMuted)
		}
		running := cmpTaskRows(c, p.a, "energy")
		lengths := res != nil && len(res.Lengths) > 1
		fields := 2
		if lengths {
			fields = 3
		}
		filterGrid(c, p.cardWidth(), fields, 1, func() {
			Field(c, "Fragment (nt)", func() {
				ui.NumberInput(c.Key("cmp-en-len"), &s.energyLen, 4, 400, 10).FillWidth().Label("Fragment length")
			})
			Field(c, "padj <", func() {
				ui.NumberInput(c.Key("cmp-en-padj"), &s.energyPadj, 1e-12, 1, 0.001).FillWidth().Label("Energy padj cutoff")
			})
			if lengths {
				options := make([]string, len(res.Lengths))
				for i, l := range res.Lengths {
					options[i] = fmt.Sprintf("%d nt", l)
				}
				current := fmt.Sprintf("%d nt", res.Length)
				Field(c, "Show", func() {
					ui.Select(c.Key("cmp-en-show"), &current, options).FillWidth().Label("Fragment length shown").OnChange(func() {
						s.energyPick = current
						s.clearEnergyOf(e.ID)
						p.loadEnergy(e.ID)
					})
				})
			}
		}, func() {
			label := "Compute"
			if res != nil && res.Summary != nil {
				label = "Compute again"
			}
			if ui.PrimaryButton(c, label).Tooltip("Runs as a task (2 RNAduplex runs per interaction)").Disabled(running > 0).Clicked() {
				p.runEnergy(e, ctx)
			}
		})
		if s.energyMsg != "" {
			ui.Text(c, s.energyMsg).TextColor(t.Danger)
		}
		if err := s.energyErr[e.ID]; err != "" {
			ui.Text(c, "Could not read the energies: "+ShortError(err)).TextColor(t.Danger)
			return
		}
		if res == nil {
			ui.Text(c, "Loading…").TextColor(t.TextMuted)
			return
		}
		if res.Summary == nil {
			if running == 0 {
				ui.Text(c, "Not computed for this test yet.").TextColor(t.TextMuted)
			}
			return
		}
		sum := res.Summary
		ui.Row(c).Gap(Space4).Wrap().AlignItems(ui.Start).Children(func() {
			for side := range 2 {
				stats := p.violinStats(e.ID, res, side)
				title, subtitle := energySideTitle(res, side, labels)
				st := sum.Sides[energySides[side]]
				ui.Column(c.Key(fmt.Sprintf("cmp-violin-%d", side))).Gap(Space1).Width(400).Children(func() {
					fig := energyFigure(stats, labels, title, subtitle, figPaletteOf(t), 400, 340)
					ui.Box(c).Size(400, 340).Radius(RadiusSmall).Border(1, t.Border).Role(ui.RoleImage).Label(title + "; " + subtitle).
						Draw(func(pt *ui.Painter, rect ui.Rect) { fig.paint(pt, rect) })
					ui.Text(c, fmt.Sprintf("mean dG %s %s · %s %s kcal/mol · t = %s", labels[0], formatFloat(st.MeanOne, "%.2f"),
						labels[1], formatFloat(st.MeanTwo, "%.2f"), formatFloat(st.T, "%.2f"))).FontSize(FontSmall).TextColor(t.TextMuted)
				})
			}
		})
		note := fmt.Sprintf("%s of %s interactions with padj < %g folded (%d ran off an end) · %d nt fragments · ViennaRNA %s",
			FormatNumber(int64(sum.Folded)), FormatNumber(int64(sum.Interactions)), sum.Parameters.Padj, sum.Skipped, sum.Parameters.Length, nameOr(sum.ViennaVersion, "?"))
		if sum.Alignment != nil {
			note += fmt.Sprintf(" · %s positions by alignment (%.1f%% identity)", labels[1], 100*sum.Alignment.Identity)
		}
		if f := sum.Files["tsv"]; f != "" {
			note += " · " + f
		}
		ui.Text(c, note).FontSize(FontSmall).TextColor(t.TextMuted)
	})
}

// energyRunning: an energy task is computing (its progress shows in the card).
func (p *comparePage) energyRunning() bool {
	for _, task := range p.a.TaskList() {
		if task.Kind == "energy" && task.Active() {
			return true
		}
	}
	return false
}

// violinStats are a side's violins, computed once per result.
func (p *comparePage) violinStats(id string, res *energyResult, side int) [2]violinStats {
	s := &p.panels
	key := fmt.Sprintf("%s/%d/%d", id, res.Length, side)
	if v, ok := s.violins[key]; ok {
		return v
	}
	if s.violins == nil {
		s.violins = map[string][2]violinStats{}
	}
	v := res.violins(side)
	s.violins[key] = v
	return v
}

// ---- exports

func (p *comparePage) exportRegionsSVG(ctx cmpContext) {
	s := &p.panels
	res := s.regions
	if res == nil {
		return
	}
	labels := p.panelLabels(ctx)
	title := labels[0] + " vs " + labels[1] + " · enriched regions"
	saveExport(p.a, "Export the enriched regions", exportName(".svg", labels[0], "vs", labels[1], "regions"), func() ([]byte, error) {
		return svgFile(regionsSVG(res, labels, title)), nil
	})
}

func (p *comparePage) exportRegionsTSV(ctx cmpContext) {
	res := p.panels.regions
	if res == nil {
		return
	}
	labels := p.panelLabels(ctx)
	comments := []string{"HYB2 enriched regions · " + labels[0] + " vs " + labels[1] + " · test " + res.Comparison.ID,
		fmt.Sprintf("padj < %g · reach %d nt · flank %d nt · linker %d nt (layout only); x, y: RNAplot layout; partner: position paired inside the windows; outside: partner outside the windows",
			res.Parameters.Padj, res.Parameters.Reach, res.Parameters.Flank, res.Parameters.Linker)}
	render := func() ([]byte, error) {
		var rows [][]string
		for k, r := range res.Regions {
			c := r.chosen()
			for _, pn := range r.Panels {
				for i, pos := range pn.Pos {
					partner := ""
					if q := pn.Partner[i]; q >= 0 && q < len(pn.Pos) {
						partner = strconv.Itoa(pn.Pos[q])
					}
					outside := ""
					if pn.Outside[i] > 0 {
						outside = strconv.Itoa(pn.Outside[i])
					}
					rows = append(rows, []string{regionName(k), labels[r.Enriched], strconv.Itoa(c.Rank), labels[pn.Structure], pn.StructureID,
						string(rune('X' + pn.Window[i])), strconv.Itoa(pos), string(pn.Base[i]),
						strconv.FormatFloat(pn.X[i], 'f', 2, 64), strconv.FormatFloat(pn.Y[i], 'f', 2, 64), partner, outside})
				}
			}
		}
		header := []string{"region", "enriched_in", "rank", "fold", "structure_id", "window", "pos", "base", "x", "y", "partner", "outside"}
		return tsvTable{Comments: comments, Header: header, Rows: rows}.Bytes()
	}
	saveExport(p.a, "Export the enriched regions", exportName(".tsv", labels[0], "vs", labels[1], "regions"), render)
}

func (p *comparePage) exportEnergySVG(ctx cmpContext) {
	res := p.panels.energy[p.selectedID]
	if res == nil || res.Summary == nil {
		return
	}
	labels := p.panelLabels(ctx)
	title := fmt.Sprintf("%s vs %s · folding energy of enriched interactions (2 × %d nt)", labels[0], labels[1], res.Summary.Parameters.Length)
	saveExport(p.a, "Export the folding energies", exportName(".svg", labels[0], "vs", labels[1], fmt.Sprintf("energy_L%d", res.Length)), func() ([]byte, error) {
		return svgFile(energySVG(res, labels, title)), nil
	})
}

func (p *comparePage) exportEnergyTSV(ctx cmpContext) {
	res := p.panels.energy[p.selectedID]
	if res == nil || res.Summary == nil || res.Rows == nil {
		return
	}
	labels := p.panelLabels(ctx)
	sum := res.Summary
	comments := []string{fmt.Sprintf("HYB2 folding energy · %s (one) vs %s (two) · test %s", labels[0], labels[1], sum.ComparisonID),
		fmt.Sprintf("%s (ViennaRNA %s) of 2 x %d nt centred on bin start + 5; padj < %g; dG in kcal/mol; %d interactions excluded from paired statistics (missing dG)", sum.model(), nameOr(sum.ViennaVersion, "?"), sum.Parameters.Length, sum.Parameters.Padj, sum.ExcludedMissing)}
	for side := range 2 {
		st := sum.Sides[energySides[side]]
		comments = append(comments, fmt.Sprintf("%s: n = %d, mean dG_one %s, mean dG_two %s, paired t = %s, p = %s", energySides[side], st.N,
			formatFloat(st.MeanOne, "%.4f"), formatFloat(st.MeanTwo, "%.4f"), formatFloat(st.T, "%.6g"), formatFloat(st.P, "%.6g")))
	}
	rows := res.Rows
	render := func() ([]byte, error) {
		out := make([][]string, len(rows.Side))
		for k := range rows.Side {
			out[k] = []string{strconv.Itoa(res.Length), rows.Side[k], strconv.Itoa(rows.X[k]), strconv.Itoa(rows.Y[k]),
				tsvFloat(rows.LFC[k]), tsvFloat(rows.Padj[k]), tsvFloat(rows.DGOne[k]), tsvFloat(rows.DGTwo[k])}
		}
		return tsvTable{Comments: comments, Header: []string{"length", "side", "x", "y", "log2FoldChange", "padj", "dG_one", "dG_two"}, Rows: out}.Bytes()
	}
	saveExport(p.a, "Export the folding energies", exportName(".tsv", labels[0], "vs", labels[1], fmt.Sprintf("energy_L%d", res.Length)), render)
}
