package views

import (
	"fmt"
	"slices"
	"strconv"
	"strings"

	"github.com/egoist/mygo/ui"

	"hyb2desktop/core"
	"hyb2desktop/model"
)

// ③ Explore: the selected samples' hybrids as an interactions table, a
// contact map, a viewpoint (coverage along the gene) and a region view.
// Everything is computed by the backend's analysis queries over the
// samples' indexes (replicates merged by summing); this page only shows it.
//
// Queries: analysis_summary (genes and chimera types for the pickers),
// analysis_contact_bins, analysis_hybrids, analysis_viewpoint and
// analysis_region, each with sample_ids from the top bar's selection.
//
// Navigate("explore", {"tab": "interactions" | "contact" | "viewpoint" |
// "region" | "energies"}) opens a sub-page; "energies" is the HYB binding
// energies batch tool (batch_energy.go).
//
// "Fold this region" goes to ⑤ Structure with
//
//	{"prefill": {"gene": string, "windows": []map[string]int{{"start": s, "end": e}},
//	             "selectionKey": "all" | "c:<condition>" | "s:<sample>", "source": "the contact map" | "region",
//	             "sampleIds": []string (only while Explore shows pinned samples, see pinned)}}
//
// and, for two regions folded as two strands (a contact map cell's arms
// apart, Region's "Send both regions to CPLcofold"), with "regions":
// []core.Region in place of "gene" and "windows".
func init() {
	RegisterPageFactory("explore", func(a *App) Page { return newExplorePage(a) })
}

const (
	tabInteractions = iota
	tabContact
	tabViewpoint
	tabRegion
	tabEnergies
)

var exploreTabs = []string{"Interactions", "Contact map", "Viewpoint", "Region explorer", "Binding energies"}
var exploreTabIDs = []string{"interactions", "contact", "viewpoint", "region", "energies"}

const (
	allTypes    = "All types"
	allPartners = "All partners"
	anyGene     = "All RNAs"
)

type explorePage struct {
	a   *App
	tab int

	// opened is the project opening (App.opened) the page's choices belong
	// to: a project opened since, another or the same again, starts the
	// page over (forProject).
	opened int
	// key is the top bar's selection as of the last track: a new one
	// clears the dataset chosen on the contact map, which follows it.
	key string

	// sel identifies what the data shown comes from (project, samples and
	// their index stamps, gene); a change resets the sub-pages' choices
	// that depend on it. Each sub-page's loader key includes it.
	sel  string
	ids  []string
	gene string
	// pinned are the samples Compare asked for ("sampleIds"), or the
	// contact map's dataset for its drill-downs, when they are not what the
	// top bar's selection (pinnedKey) holds, e.g. a tested group that is not
	// one condition; they are used while that selection stays chosen.
	// pinnedFrom says where they came from ("Compare", "the contact map").
	pinned     []string
	pinnedKey  string
	pinnedFrom string

	summary exploreSummary
	scope   string // samples and indexes, independent of the current X axis
	sumLoad loader

	ix interactionsState
	cm contactState
	vp viewpointState
	rg regionState
	be batchEnergyState // batch_energy.go
}

// exploreSummary is what the pickers need from analysis_summary.
type exploreSummary struct {
	genes      []string
	topX, topY string
	// geneRecords: the hybrids of each gene in the samples queried
	geneRecords map[string]int64
	types       []string
	records     int64
	reads       int64
	// extents: the observed arm range of each gene {smallest start, largest end}
	extents map[string][2]int
}

func newExplorePage(a *App) *explorePage {
	p := &explorePage{}
	p.init(a)
	return p
}

func (p *explorePage) init(a *App) {
	*p = explorePage{a: a, tab: tabContact, opened: a.opened}
	p.cm.init()
	p.ix.init()
	p.vp.init()
	p.rg.init()
}

// forProject starts the page over, but for its tab, when a project was
// opened since its choices were made: pinned samples, filters, a dataset
// or a partner chosen for one project do not apply to the next.
func (p *explorePage) forProject() {
	if p.opened != p.a.opened {
		tab := p.tab
		p.init(p.a)
		p.tab = tab
	}
}

// Show applies navigation options; data loads as the view needs it.
//
// Options: {"tab": "interactions" | "contact" | "viewpoint" | "region" |
// "energies"},
// or Compare's {"view": "contact-map" | "region", "binSize": n, "x", "y",
// "xEnd", "yEnd", "gene2"} (the caller sets a.Selected first): the contact
// map, its Data controls back to their defaults as the test counted (Reset
// map), picks the cell (x, y) at full extent; the region opens arm 1 x..xEnd
// against arm 2 y..yEnd, on gene2 for an inter-RNA result, else on the same
// gene (without "yEnd", any partner range is cleared). "sampleIds" are the
// samples asked for (Compare's tested group, exploreSample's sample): when
// the selection does not hold exactly those, Explore queries them instead
// (pinSamples), and the contact map draws them, not a dataset chosen on it
// before. With "sampleIds", or "clearFilters": true (QC's View
// interactions), the Interactions filters start over; "tab" alone (the
// keys, the palette) keeps them.
func (p *explorePage) Show() {
	opts := p.a.NavOptions
	if opts == nil {
		return
	}
	p.a.NavOptions = nil
	p.forProject()
	raw, samples := opts["sampleIds"]
	if samples {
		p.pinSamples(sampleIDList(raw), "Compare")
		p.cm.dataset = ""
	}
	if reset, _ := opts["clearFilters"].(bool); samples || reset {
		// an RNA or a contact cell filtered on before is not what another
		// page asks to see
		p.ix.clear()
	}
	p.track()
	tab, _ := opts["tab"].(string)
	switch view, _ := opts["view"].(string); view {
	case "contact-map":
		tab = "contact"
	case "region":
		tab = "region"
	}
	for i, id := range exploreTabIDs {
		if id == tab {
			p.tab = i
		}
	}
	_, hasX := opts["x"]
	x, y := int(num(opts["x"])), int(num(opts["y"]))
	xEnd, yEnd := int(num(opts["xEnd"])), int(num(opts["yEnd"]))
	if bin := int(num(opts["binSize"])); bin > 0 && xEnd == 0 {
		xEnd, yEnd = x+bin-1, y+bin-1
	}
	if !hasX {
		return
	}
	gene2, _ := opts["gene2"].(string) // y is on RNA Y
	if gene2 == "" {
		gene2 = p.gene
	}
	switch p.tab {
	case tabContact:
		// a chimera pattern, subset, measure or orientation chosen before
		// could leave the cell empty
		p.cm.resetMap()
		if bin := int(num(opts["binSize"])); bin > 0 {
			p.cm.bin = binDefault
			for _, option := range binOptions {
				if option == fmt.Sprintf("%d nt", bin) {
					p.cm.bin = option
				}
			}
		}
		p.cm.gene2, p.cm.explicitY = gene2, true
		p.cm.focus = &[2]int{x, y}
		p.cm.load.reset()
	case tabRegion:
		s := &p.rg
		s.applyRange(max(1, x), max(xEnd, x))
		if yEnd > 0 {
			s.setPartner(gene2, max(1, y), yEnd)
		} else {
			// no partner range: none is left from before (an inter-RNA
			// result keeps its RNA Y as the partner)
			partner, _ := opts["gene2"].(string)
			s.setPartner(partner, 0, 0)
		}
	}
}

// ---- loading

// loader tracks one query: the key of the data shown and of the one in
// flight. A result whose key is no longer the one wanted is dropped, so a
// slow answer for an old selection never replaces a newer one.
type loader struct {
	shown   string
	pending string
	err     string
}

func (l *loader) busy() bool { return l.pending != "" }

// reset makes the next ensure load again.
func (l *loader) reset() { l.shown, l.pending, l.err = "", "", "" }

// ensure starts work for key unless it is shown or in flight. work runs off
// the main thread and returns the function applying its result.
func (p *explorePage) ensure(l *loader, key string, work func() (func(), error)) {
	if key == l.pending || (l.pending == "" && key == l.shown) {
		return
	}
	l.pending = key
	path := p.a.Project.Path
	p.a.Go(func() func() {
		apply, err := work()
		return func() {
			if l.pending != key || p.a.Project == nil || p.a.Project.Path != path {
				return // superseded
			}
			l.pending, l.shown = "", key
			if err != nil {
				l.err = err.Error()
				return
			}
			l.err = ""
			if apply != nil {
				apply()
			}
		}
	})
}

// query runs an analysis query for the current samples (call it from work).
func (p *explorePage) query(path, operation string, ids []string, payload core.Obj) (core.Obj, error) {
	payload["sample_ids"] = append([]string(nil), ids...)
	raw, err := p.a.B.Query(path, operation, payload)
	if err != nil {
		return nil, err
	}
	out, ok := raw.(map[string]any)
	if !ok {
		return nil, fmt.Errorf("%s returned no result", operation)
	}
	return out, nil
}

// track follows the top bar: a new selection, gene or rebuilt index resets
// what depends on it.
func (p *explorePage) track() {
	a := p.a
	p.forProject()
	if a.Selected.Key != p.key {
		// the contact map draws the new selection: a dataset chosen on it
		// was one of the selection before
		p.key, p.cm.dataset = a.Selected.Key, ""
	}
	ids := a.SelectionIDs(a.Selected.Key)
	if p.pinned != nil {
		if a.Selected.Key == p.pinnedKey {
			ids = p.pinned
		} else {
			p.pinned = nil // the selection changed in the top bar
		}
	}
	stamp := []string{a.Project.Path}
	for _, id := range ids {
		updated := ""
		if s := a.Project.Sample(id); s != nil {
			updated = s.Stages["index"].UpdatedAt + s.Outputs.Index + "|" + s.ReferenceID + "|" + regionRefStamp(a, s.ReferenceID)
		}
		stamp = append(stamp, id+"@"+updated)
	}
	scope := strings.Join(stamp, "|")
	sel := scope + "\x00" + a.Selected.Gene
	if sel == p.sel {
		return
	}
	geneChanged := a.Selected.Gene != p.gene
	if scope != p.scope {
		p.scope, p.summary = scope, exploreSummary{}
		p.sumLoad.reset()
		if !p.cm.explicitY && a.Selected.Gene == a.autoGene {
			p.cm.gene2 = a.Selected.Gene
		}
	}
	if geneChanged && a.Selected.Gene == a.autoGene {
		p.cm.choosePair = true
	}
	p.sel, p.ids, p.gene = sel, ids, a.Selected.Gene
	// a change of samples the contact map does not draw keeps it
	if stamp := p.contactStamp(); geneChanged || stamp != p.cm.stamp {
		p.cm.stamp = stamp
		p.cm.selectionChanged(p.gene, geneChanged)
	}
	p.ix.selectionChanged()
	p.vp.selectionChanged(geneChanged)
	p.rg.selectionChanged(geneChanged, p.geneLength(p.gene))
}

// pinSamples uses ids (their analysed samples, from source) instead of
// the selection's when the selection does not hold exactly them; selection
// keys are every sample ("all"), a condition or one sample, so a group of
// samples cannot be one.
func (p *explorePage) pinSamples(ids []string, source string) {
	a := p.a
	var ready []string
	for _, id := range ids {
		if s := a.Project.Sample(id); s != nil && s.IsReady() && !slices.Contains(ready, id) {
			ready = append(ready, id)
		}
	}
	selected := a.SelectionIDs(a.Selected.Key)
	if len(ready) == 0 || (len(ready) == len(selected) && cmpSameSet(ready, selected)) {
		p.pinned, p.pinnedKey, p.pinnedFrom = nil, "", ""
		return
	}
	p.pinned, p.pinnedKey, p.pinnedFrom = ready, a.Selected.Key, source
}

// exploreSample is Data's and QC's Explore: the sample becomes the
// selection and every view shows it. An RNA the app chose that the sample
// has no hybrid on gives way to its RNA with the most (preferPopulatedGene);
// one the user picked, or the RNA of a reference they picked, stays, and
// Explore says where the sample's reads were mapped (missingGeneNote).
func (a *App) exploreSample(id string) {
	a.selectKey("s:" + id)
	a.Navigate("explore", map[string]any{"sampleIds": []string{id}})
}

// sampleIDList reads a "sampleIds" option ([]string, or []any from JSON).
func sampleIDList(raw any) []string {
	switch v := raw.(type) {
	case []string:
		return v
	case []any:
		var out []string
		for _, x := range v {
			if s, ok := x.(string); ok {
				out = append(out, s)
			}
		}
		return out
	}
	return nil
}

// samplesLabel names the samples queried: the selection's label, or the
// pinned samples' names.
func (p *explorePage) samplesLabel() string {
	if p.pinned == nil {
		return p.a.SelectionLabel(p.a.Selected.Key)
	}
	names := make([]string, len(p.pinned))
	for i, id := range p.pinned {
		names[i] = id
		if s := p.a.Project.Sample(id); s != nil {
			names[i] = s.Label()
		}
	}
	return strings.Join(names, ", ")
}

func (p *explorePage) loadSummary() {
	path, ids, key := p.a.Project.Path, p.ids, p.scope
	p.ensure(&p.sumLoad, key, func() (func(), error) {
		got, err := p.query(path, "analysis_summary", ids, core.Obj{"pairs": false, "explore": true})
		if err != nil {
			return nil, err
		}
		merged, _ := got["merged"].(map[string]any)
		var s exploreSummary
		if pair, ok := merged["top_pair"].(map[string]any); ok {
			s.topX, s.topY = str(pair["gene1"]), str(pair["gene2"])
		}
		var genes []struct {
			Name    string  `json:"name"`
			Records float64 `json:"records"`
		}
		var types []struct {
			Name string `json:"name"`
		}
		_ = model.Decode(merged["genes"], &genes)
		_ = model.Decode(merged["types"], &types)
		s.geneRecords = map[string]int64{}
		for _, g := range genes {
			s.genes = append(s.genes, g.Name)
			s.geneRecords[g.Name] += int64(g.Records)
		}
		for _, t := range types {
			s.types = append(s.types, t.Name)
		}
		s.records, s.reads = int64(num(merged["records"])), int64(num(merged["reads"]))
		s.extents = map[string][2]int{}
		if extents, ok := merged["extents"].(map[string]any); ok {
			for name, v := range extents {
				if e, ok := v.(map[string]any); ok && e["min"] != nil {
					s.extents[name] = [2]int{int(num(e["min"])), int(num(e["max"]))}
				}
			}
		}
		return func() {
			p.summary = s
			p.dropAbsentRNAs()
			p.cm.choosePair = true
			if p.tab != tabContact {
				p.preferPopulatedGene()
			}
		}, nil
	})
}

// dropAbsentRNAs clears the RNA filters naming an RNA the samples shown
// have no hybrid on, e.g. after another selection in the top bar, as the
// web's carryScopeSettings does: Interactions' RNA and partner, Viewpoint's
// and Region's partner.
func (p *explorePage) dropAbsentRNAs() {
	absent := func(gene string) bool {
		_, found := p.summary.geneRecords[gene]
		return gene != "" && gene != allPartners && !found
	}
	if f := p.ix.applied; absent(f.gene1) || absent(f.gene2) {
		if absent(f.gene1) {
			f.gene1 = ""
		}
		if absent(f.gene2) {
			f.gene2 = ""
		}
		p.ix.apply(f)
	}
	if absent(p.vp.partner) {
		p.vp.partner = allPartners
	}
	if absent(p.rg.applied.partner) {
		p.rg.setPartner("", 0, 0)
	}
}

// preferPopulatedGene: when the app chose the RNA itself (the reference's
// first sequence, e.g. a decoy) and the samples have no hybrid on it, the
// RNA with the most hybrids (of the project's references) is shown
// instead, as the web lists only RNAs present in the data. An RNA the user
// picked, or the RNA of a reference they picked, is kept (missingGeneNote).
func (p *explorePage) preferPopulatedGene() {
	a := p.a
	gene := a.Selected.Gene
	if a.Project == nil || gene == "" || gene != a.autoGene || p.summary.geneRecords[gene] > 0 {
		return
	}
	if best := p.populatedGene(); best != "" && p.selectGene(best) {
		a.autoGene = a.Selected.Gene
		a.saveUIState() // as the app's choice
	}
}

// populatedGene is the RNA with the most hybrids in the samples queried
// that a reference of the project holds, or "".
func (p *explorePage) populatedGene() string {
	best, most := "", int64(0)
	// Scan each selected reference once, even if none of its RNA names
	// match a large imported HYB file.
	selected := map[string]bool{}
	for _, id := range p.ids {
		if sample := p.a.Project.Sample(id); sample != nil {
			selected[sample.ReferenceID] = true
		}
	}
	for _, ref := range p.a.Project.References {
		if !selected[ref.ID] {
			continue
		}
		for _, gene := range ref.RNAs() {
			if n := p.summary.geneRecords[gene.Name]; n > most || n == most && gene.Name < best {
				best, most = gene.Name, n
			}
		}
	}
	return best
}

// missingGeneNote says when the samples queried have no hybrid on the top
// bar's RNA (the user chose it, e.g. with another reference), where their
// reads were mapped, and offers the RNA with the most hybrids.
func (p *explorePage) missingGeneNote(c *ui.Context) {
	a := p.a
	if p.sumLoad.shown != p.scope || p.sumLoad.err != "" || p.summary.records == 0 || p.summary.geneRecords[p.gene] > 0 {
		return
	}
	note := p.samplesLabel() + " has no records on " + p.gene
	var refs []string
	mapped := false // to the selected reference
	for _, id := range p.ids {
		if s := a.Project.Sample(id); s != nil && s.ReferenceID != "" {
			mapped = mapped || s.ReferenceID == a.Selected.ReferenceID
			if r := a.Project.Reference(s.ReferenceID); r != nil && !slices.Contains(refs, nameOr(r.Label, r.ID)) {
				refs = append(refs, nameOr(r.Label, r.ID))
			}
		}
	}
	if !mapped && len(refs) > 0 {
		whose := "its"
		if len(p.ids) > 1 {
			whose = "their"
		}
		note += ": " + whose + " reads were mapped to " + strings.Join(refs, ", ")
	}
	ui.Row(c).Gap(Space2).AlignItems(ui.Center).Wrap().Children(func() {
		ui.Text(c, note+".").TextColor(c.Theme().TextMuted).Shrink(1).MinWidth(0)
		if best := p.populatedGene(); best != "" && ui.Button(c, "Show "+best).Tooltip("Show the RNA with the most records in these samples").Clicked() {
			p.selectGene(best)
		}
	})
}

// referenceFor follows the bridge's _reference_lengths: the first selected
// sample with a mapped RNA, in project sample order. Pinned samples replace
// the top-bar selection; unselected references never supply a sequence or cap.
func (p *explorePage) referenceFor(gene string) (string, int) {
	a := p.a
	if a.Project == nil {
		return "", 0
	}
	ids := a.SelectionIDs(a.Selected.Key)
	if p.pinned != nil && p.pinnedKey == a.Selected.Key {
		ids = p.pinned
	}
	for _, sample := range a.Project.Samples {
		if !slices.Contains(ids, sample.ID) {
			continue
		}
		if ref, length := a.Project.GeneReference(gene, sample.ReferenceID); ref != nil {
			return ref.ID, length
		}
	}
	return "", 0
}

// geneLength is the selected samples' reference length (0 when unknown).
func (p *explorePage) geneLength(gene string) int {
	_, length := p.referenceFor(gene)
	return length
}

// coordinateLimitIssue follows the web's reference bound, retaining
// observed coordinates past a shorter reference. No reference means no cap.
func (p *explorePage) coordinateLimitIssue(gene string, start, end int) string {
	length := p.geneLength(gene)
	if length <= 0 {
		return ""
	}
	limit := max(length, p.summary.extents[gene][1])
	if max(start, end) > limit {
		return fmt.Sprintf("Coordinates for %s must not exceed %s.", gene, FormatNumber(int64(limit)))
	}
	return ""
}

// genes for the pickers: the summary's, else the reference's.
func (p *explorePage) genes() []string {
	if len(p.summary.genes) > 0 {
		return p.summary.genes
	}
	var out []string
	for _, g := range p.a.Genes() {
		out = append(out, g.Name)
	}
	return out
}

// ---- view

func (p *explorePage) View(c *ui.Context) {
	a := p.a
	t := c.Theme()
	p.track()
	if p.tab == tabContact && p.cm.choosePair {
		p.cm.choosePair = false
		if !p.cm.explicitY && p.gene == a.autoGene {
			if p.summary.topX == "" {
				p.preferPopulatedGene()
			} else {
				p.useTopPair()
			}
		}
	}
	PageRoot(c).Children(func() {
		ui.Column(c).Gap(2).Children(func() {
			ui.Row(c).AlignItems(ui.Center).Children(func() {
				ui.Text(c, "Explore").FontSize(FontPage).Bold().Grow(1)
				if len(p.ids) == 0 || p.gene == "" {
					return
				}
				// Keep the current tab's export accessible while scrolling results.
				switch p.tab {
				case tabInteractions:
					exportMenu(c.Key("ix-export"), p.interactionsExports()...)
				case tabContact:
					exportMenu(c.Key("cm-export"), p.contactExports()...).KeepFocus()
				case tabViewpoint:
					if p.vp.data != nil {
						exportMenu(c.Key("vp-export"), p.viewpointExports()...)
					}
				case tabRegion:
					if d := p.rg.data; d != nil {
						exportMenu(c.Key("rg-export"), p.regionExports(d)...)
					}
				}
			})
			what, change := "Selection: "+a.SelectionLabel(a.Selected.Key), " · change it in the top bar."
			if p.pinned != nil {
				what, change = "Samples from "+nameOr(p.pinnedFrom, "Compare")+": "+p.samplesLabel(), ""
			}
			note := what + change
			if p.summary.records > 0 {
				note = fmt.Sprintf("%s · %s records, %s reads%s", what, FormatNumber(p.summary.records), FormatNumber(p.summary.reads), change)
			}
			ui.Row(c).Gap(Space2).AlignItems(ui.Center).Children(func() {
				ui.Text(c, note).TextColor(t.TextMuted).SingleLine().Shrink(1).MinWidth(0)
				if p.pinned != nil && ui.Button(c, "Use the selection").
					Tooltip("Show "+a.SelectionLabel(a.Selected.Key)+", the top bar's selection, instead").Clicked() {
					p.pinned, p.pinnedKey, p.pinnedFrom = nil, "", ""
					p.track()
				}
			})
		})
		// The views are the page's sub-pages: large tabs on a bar across the
		// page, framed as the cards are, the chosen one filled with the
		// accent, so they read as its navigation (a segmented switch beside
		// the title was easy to miss).
		tabs := ui.TabsBase(c.Key("explore-tabs"), &p.tab, len(exploreTabs))
		tabs.List.Label("Explore views").Wrap().Gap(Space1).Padding(Space1).Radius(RadiusLarge).Background(t.Background).Border(1, t.Border).Children(func() {
			for i, label := range exploreTabs {
				tab := tabs.Tab(i).Padding(Space2, Space4).Radius(RadiusSmall).FontSize(FontTitle)
				switch {
				case i == p.tab:
					tab.Background(t.Accent).TextColor(t.AccentText).FontWeight(600)
				case tab.Hovered():
					tab.Background(t.SurfaceHover)
				}
				tab.Children(func() { ui.Text(c, label).SingleLine() })
			}
		})
		// the binding energies need a sample, not an RNA
		if len(p.ids) == 0 || (p.gene == "" && p.tab != tabEnergies) {
			p.emptyState(c)
			return
		}
		p.loadSummary()
		if p.sumLoad.err != "" {
			errorLine(c, "Could not read the samples' analysis summary: "+p.sumLoad.err)
		}
		if p.tab != tabEnergies {
			p.missingGeneNote(c)
		}
		switch p.tab {
		case tabInteractions:
			p.interactionsView(c.Key("tab-interactions"))
		case tabContact:
			p.contactView(c.Key("tab-contact"))
		case tabViewpoint:
			p.viewpointView(c.Key("tab-viewpoint"))
		case tabRegion:
			p.regionView(c.Key("tab-region"))
		case tabEnergies:
			p.batchEnergyView(c.Key("tab-energies"))
		}
	})
}

// emptyState says what is missing: an analysed sample in the project, one
// in the selection, or an RNA.
func (p *explorePage) emptyState(c *ui.Context) {
	Card(c, "", func() {
		muted := c.Theme().TextMuted
		switch {
		case len(p.a.SelectionIDs(AllSelection)) == 0:
			ui.Text(c, "No analysed samples yet. Run a sample on the Data page.").TextColor(muted)
			if ui.PrimaryButton(c, "Go to Data").Clicked() {
				p.a.Navigate("data", nil)
			}
		case len(p.ids) == 0:
			ui.Text(c, "The selection has no analysed sample. Choose another selection in the top bar.").TextColor(muted)
		default:
			ui.Text(c, "Choose an RNA in the top bar to explore it.").TextColor(muted)
		}
	})
}

// ---- shared bits

// loadingLine shows a spinner while l is busy, or its error.
func loadingLine(c *ui.Context, l *loader, what string) {
	if l.busy() {
		ui.Row(c).Gap(Space2).AlignItems(ui.Center).Children(func() {
			ui.Spinner(c).Label("Loading")
			ui.Text(c, "Loading "+what+"…").TextColor(c.Theme().TextMuted)
		})
	} else if l.err != "" {
		errorLine(c, "Could not load "+what+": "+l.err)
	}
}

func errorLine(c *ui.Context, text string) {
	ui.Text(c, text).TextColor(c.Theme().Danger)
}

// notice is a muted one-line remark, e.g. a truncation or adjusted bin.
func notice(c *ui.Context, text string) {
	Notice(c, text, c.Theme().Warning)
}

// stat is a label over a number.
func stat(c *ui.Context, label, value string) {
	ui.Column(c).Gap(2).Children(func() {
		ui.Text(c, label).FontSize(FontSmall).TextColor(c.Theme().TextMuted)
		ui.Text(c, value).FontSize(FontTitle).Bold()
	})
}

// picker is a labelled select over options, width wide, or filling its
// cell (of a filterGrid) for a width of 0.
func picker(c *ui.Context, key, label string, value *string, options []string, width float32) ui.Element {
	var el ui.Element
	Field(c, label, func() {
		el = ui.Select(c.Key(key), value, options).Label(label)
		if width > 0 {
			el.Width(width)
		} else {
			el.FillWidth()
		}
	})
	return el
}

// rnaField is picker for a list of RNAs, which may be long: a labelled
// rnaPicker filling its cell; onChange, unless nil, follows a choice.
func (p *explorePage) rnaField(c *ui.Context, key, label string, value *string, names []string, onChange func()) {
	Field(c, label, func() {
		rnaPickerWithCounts(c.Key(key), value, names, p.summary.geneRecords, label, onChange).FillWidth().Tooltip(*value)
	})
}

// coordInput is a labelled text field for a coordinate (empty = unset),
// filling its cell of a filterGrid.
func coordInput(c *ui.Context, key, label string, value *string, placeholder string) ui.Element {
	var el ui.Element
	Field(c, label, func() {
		el = ui.TextInput(c.Key(key), value).Placeholder(placeholder).Label(label).FillWidth()
	})
	return el
}

// fieldColumns is how many columns of controls a FieldGrid width wide has.
func fieldColumns(width float32) int {
	return max(1, min(int(width/(FieldMinWidth+Space3)), 6))
}

// pageWidth is the width of the page's content, inside its padding.
func (p *explorePage) pageWidth() float32 {
	w, _ := p.a.ContentSize()
	return w - 2*Space6
}

// filterGrid is a filter bar: the fields (n of them, each filling its cell)
// in the equal columns of a FieldGrid width wide, then the action buttons,
// right-aligned on the rest of the last row when need cells are free there,
// else on a row of their own, so every row lines up and ends at the same
// edge.
func filterGrid(c *ui.Context, width float32, n, need int, fields, actions func()) ui.Element {
	// Use the full width for complete rows of fields and actions instead
	// of leaving a sparse final row at wide window sizes.
	cols := min(fieldColumns(width), (n+need+1)/2)
	span := cols - n%cols
	if span < need {
		span = cols
	}
	return ui.Grid(c).Columns(cols).Gap(Space2).Children(func() {
		fields()
		ui.Row(c).ColumnSpan(span).Gap(Space2).Wrap().AlignContent(ui.End).AlignItems(ui.End).Justify(ui.End).Children(actions)
	})
}

// parseCoord reads a 1-based position: (0, true) only when empty.
func parseCoord(s string) (int, bool) {
	n, ok := parseCount(s)
	return n, ok && (n > 0 || strings.TrimSpace(s) == "")
}

// parseCount reads a nonnegative count, defaulting to zero when empty.
func parseCount(s string) (int, bool) {
	s = strings.TrimSpace(strings.ReplaceAll(s, ",", ""))
	if s == "" {
		return 0, true
	}
	n, err := strconv.Atoi(s)
	if err != nil || n < 0 {
		return 0, false
	}
	return n, true
}

func coordText(n int) string {
	if n <= 0 {
		return ""
	}
	return strconv.Itoa(n)
}

// span formats an inclusive range: 1,230–1,239.
func span(start, end int) string {
	return FormatNumber(int64(start)) + "–" + FormatNumber(int64(end))
}

// num reads a JSON number.
func num(v any) float64 {
	switch n := v.(type) {
	case float64:
		return n
	case int:
		return float64(n)
	case int64:
		return float64(n)
	}
	return 0
}

func ints(v any) []int {
	list, _ := v.([]any)
	out := make([]int, len(list))
	for i, x := range list {
		out[i] = int(num(x))
	}
	return out
}

func floats(v any) []float64 {
	list, _ := v.([]any)
	out := make([]float64, len(list))
	for i, x := range list {
		out[i] = num(x)
	}
	return out
}

func withAll(all string, names []string) []string {
	return append([]string{all}, names...)
}

// typesPayload: nil for all types, else the one chosen.
func typesPayload(choice string) []string {
	if choice == "" || choice == allTypes || choice == allPattern {
		return nil
	}
	return []string{choice}
}

// shortGene keeps long reference names readable in headings.
func shortGene(name string) string {
	if len(name) > 28 {
		return name[:26] + "…"
	}
	return name
}

// foldPrefill navigates to ⑤ Structure with a window to fold.
func (p *explorePage) foldPrefill(gene string, windows [][2]int, source string) {
	list := make([]map[string]int, 0, len(windows))
	for _, w := range windows {
		list = append(list, map[string]int{"start": w[0], "end": w[1]})
	}
	p.toStructure(map[string]any{"gene": gene, "windows": list, "source": source})
}

// toStructure navigates to ⑤ Structure with prefill, plus the selection
// key and, while Explore shows pinned samples, their ids ("sampleIds").
func (p *explorePage) toStructure(prefill map[string]any) {
	prefill["selectionKey"] = p.a.Selected.Key
	if p.pinned != nil {
		prefill["sampleIds"] = append([]string(nil), p.pinned...)
	}
	p.a.Navigate("structure", map[string]any{"prefill": prefill})
}

// profileColor is the bar color of coverage plots.
func profileColor(t *ui.Theme) ui.Color { return t.Accent }

// webFormat is the web Explore's format(): at most two decimals (rounded
// half away from zero), thousands grouped, as Intl.NumberFormat("en-US",
// {maximumFractionDigits: 2}); "—" for none.
func webFormat(v *float64) string {
	if v == nil {
		return "—"
	}
	text := jsFixed(*v, 2)
	if strings.ContainsAny(text, "eIN") { // past 1e21, or not a number
		return text
	}
	text = strings.TrimRight(strings.TrimRight(text, "0"), ".")
	sign := ""
	if rest, ok := strings.CutPrefix(text, "-"); ok {
		sign, text = "-", rest
	}
	whole, fraction, _ := strings.Cut(text, ".")
	n, _ := strconv.ParseInt(whole, 10, 64)
	out := FormatNumber(n)
	if fraction != "" {
		out += "." + fraction
	}
	if out == "0" {
		sign = ""
	}
	return sign + out
}

// webFormatValue is webFormat of a value.
func webFormatValue(v float64) string { return webFormat(&v) }
