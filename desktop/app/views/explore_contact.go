package views

import (
	"fmt"
	"math"
	"sort"
	"strconv"
	"strings"

	"github.com/egoist/mygo/ui"

	"hyb2desktop/core"
	"hyb2desktop/widgets"
)

// Contact map: analysis_contact_bins drawn with widgets.ContactMap, laid out
// and worded as the web page's (web/analysis-pages.js renderContactMap):
// the Data controls, the map with its Display bar, the selected region, the
// data table and the method note.
//
// As the web's, the map draws the selection's datasets merged when it has
// several, or one dataset chosen in the Sample picker (contactDatasetIDs);
// its exports, Open in Interactions, Explore region and the folds use those
// datasets too. Unlike the web's, a dataset chosen gives way to the next
// selection made in the top bar (track).

const (
	// contactMaxCells is the web page's limit (web/page-data.js): the backend
	// doubles the chosen bin until the map has at most this many non-empty
	// cells (shown as adjusted).
	contactMaxCells = 250_000
	binDefault      = "10 nt"

	orientBoth     = "Normalised pairs"
	orientOriented = "Original arms (no swap)"
	// The contact map's measures: the web's two and the raw read counts in
	// the read ids (desktop only).
	cmRecords = "Record count"
	cmSupport = "Cluster support"
	cmReads   = "Read count"
	// The measures of the other Explore views (Viewpoint, Region).
	measureSupport = "Support"
	measureReads   = "Reads"
	scaleLinear    = "Linear"
	scaleLog       = "Log1p"
	// capCustom is the web's custom cap: a value on the displayed scale
	// (log(1 + count) on the Log1p scale), the maximum when not positive.
	capCustom  = "Custom"
	capMaximum = "Maximum"
	allPattern = "All chimera patterns"
	// contactTableRows is the web data table's length: the strongest cells.
	contactTableRows = 100
)

var (
	binOptions   = []string{"5 nt", "10 nt", "25 nt", "50 nt", "100 nt"}
	capOptions   = []string{"90th percentile", "95th percentile", "99th percentile", capMaximum, capCustom}
	capFractions = []float64{0.90, 0.95, 0.99, 1}
	// homodimerOptions are the Viewpoint's subsets of the homodimer proxy
	// (both arms on one RNA, overlap score >= 5), cmHomodimerOptions the
	// contact map's; both worded as the web's.
	homodimerOptions   = []string{"All records", "Overlap score ≥ 5", "Exclude homodimer proxy"}
	cmHomodimerOptions = []string{"All records", "Overlap score ≥ 5", "Exclude homodimer proxy"}
	cmMeasures         = []string{cmRecords, cmSupport, cmReads}
	orientations       = []string{orientBoth, orientOriented}
	scaleOptions       = []string{scaleLinear, scaleLog}
	paperWhite         = ui.RGB(255, 255, 255)
)

// contactPalettes are the colour styles' labels, in the web's order.
func contactPalettes() []string {
	out := make([]string, len(contactStyles))
	for i, s := range contactStyles {
		out[i] = s.label
	}
	return out
}

type contactState struct {
	// dataset is the sample chosen in the Sample picker ("" = the
	// default, see contactDatasetIDs), until the top bar's selection
	// changes; stamp is the datasets drawn and their index (contactStamp),
	// so a change of the other samples (pinned ones) keeps the map.
	dataset     string
	stamp       string
	gene2       string // partner gene on Y (the selected gene by default)
	explicitY   bool
	choosePair  bool // apply a new summary once, on entering the map
	bin         string
	measure     string
	orientation string
	typ         string
	homodimer   string
	colorCap    string
	// capChosen: the colour cap was chosen; until then it follows the
	// scale (95th percentile for Linear, the maximum for Log1p), as the
	// web's.
	capChosen bool
	customCap string
	scale     string
	palette   string // a label of contactStyles
	dark      bool   // the theme the cells were coloured for
	showTable bool

	load loader
	data *contactData
	cmap *widgets.ContactMap
	// hover describes the cell under the pointer ("" for none).
	hover string
	// focus, when set, is a gene position {x, y} whose cell is selected,
	// on the full extent, once the map loads (from Compare or Interactions).
	focus *[2]int
	// counts are the dragged region's totals (regionCounts).
	counts     contactCounts
	countsLoad loader
}

// contactCounts are a dragged region's totals for key: the records,
// cluster support and reads of the records Open in Interactions lists for it.
type contactCounts struct {
	key                     string
	records, support, reads int
}

// contactData is one analysis_contact_bins answer, ready to draw, with the
// records and the cluster support of every cell whatever the measure.
type contactData struct {
	gene, gene2      string
	bin, requested   int
	adjusted         bool
	lengthX, lengthY int
	total, max       int
	measure          string
	orientation      string
	typ              string
	homodimer        string
	x, y, count      []int
	records, support []int // per cell
	sorted           []int // counts, ascending (for the colour cap)
	at               map[[2]int]int
	base             widgets.BinView
	// recordsTotal is the hybrids in the map (the web's "Records in map"),
	// supportTotal their cluster support.
	recordsTotal, supportTotal int
	// what the map was queried with (for the export's other measures)
	path string
	ids  []string
}

func (s *contactState) init() {
	s.bin, s.measure, s.orientation, s.typ, s.homodimer = binDefault, cmRecords, orientBoth, allPattern, cmHomodimerOptions[0]
	s.colorCap, s.capChosen, s.customCap, s.scale, s.palette = capOptions[1], false, "", scaleLinear, contactStyleOf(contactDefaultStyle).label
	s.cmap = widgets.NewContactMap()
}

// resetMap is the web's Reset map: the Data controls back to their defaults
// (the partner, the colour style and the display settings stay).
func (s *contactState) resetMap() {
	s.bin, s.measure, s.orientation, s.typ, s.homodimer = binDefault, cmRecords, orientBoth, allPattern, cmHomodimerOptions[0]
	s.cmap.Reset()
	s.load.reset()
}

func (s *contactState) selectionChanged(gene string, geneChanged bool) {
	if geneChanged && !s.explicitY || s.gene2 == "" {
		s.gene2 = gene
	}
	s.data, s.focus = nil, nil
	s.load.reset()
	s.cmap.Reset()
	s.hover = ""
}

func (p *explorePage) useTopPair() {
	x, y := p.summary.topX, p.summary.topY
	if x == "" || y == "" {
		return
	}
	// Either order gives the same contacts. Prefer a mapped RNA on X
	// so the top bar and the downstream sequence tools can follow it.
	if ref, _ := p.referenceFor(x); ref == "" {
		if ref, _ := p.referenceFor(y); ref != "" {
			x, y = y, x
		}
	}
	if p.selectGene(x) {
		p.cm.gene2, p.cm.explicitY = y, false
		p.a.autoGene = x
		p.a.saveUIState()
	}
}

func (p *explorePage) contactGene2() string {
	if p.cm.gene2 == "" {
		return p.gene
	}
	return p.cm.gene2
}

func (p *explorePage) contactKey() string {
	s := &p.cm
	return strings.Join([]string{p.contactStamp(), p.contactGene2(), s.bin, s.measure, s.orientation, s.typ, s.homodimer}, "\x00")
}

// contactDatasets are the datasets the Sample picker offers: every
// analysed sample of the project (the web's loaded datasets).
func (p *explorePage) contactDatasets() []string {
	if p.a.Project == nil {
		return nil
	}
	return p.a.SelectionIDs(AllSelection)
}

// contactMergedLabel is the Sample picker's option for the selection's
// datasets merged, worded as the web's.
func contactMergedLabel(n int) string {
	return fmt.Sprintf("%d samples merged", n)
}

// contactMerged: the map draws the selection's samples merged, as the web's
// contactDataset by default when its scope has several datasets.
func (p *explorePage) contactMerged() bool {
	if p.cm.dataset != "" && slicesIndex(p.contactDatasets(), p.cm.dataset) >= 0 {
		return false
	}
	return len(p.ids) > 1
}

// contactDatasetIDs are the samples the map draws: the one chosen in the
// Sample picker, else the selection's (merged when it has several).
func (p *explorePage) contactDatasetIDs() []string {
	if p.cm.dataset != "" && slicesIndex(p.contactDatasets(), p.cm.dataset) >= 0 {
		return []string{p.cm.dataset}
	}
	return append([]string(nil), p.ids...)
}

// contactStamp identifies the map's data: the project, the gene and the
// dataset with its index and reference.
func (p *explorePage) contactStamp() string {
	a := p.a
	if a.Project == nil {
		return ""
	}
	parts := []string{a.Project.Path, a.Selected.Gene}
	for _, id := range p.contactDatasetIDs() {
		updated := ""
		if s := a.Project.Sample(id); s != nil {
			updated = s.Stages["index"].UpdatedAt + s.Outputs.Index + "|" + s.ReferenceID + "|" + regionRefStamp(a, s.ReferenceID)
		}
		parts = append(parts, id+"@"+updated)
	}
	return strings.Join(parts, "|")
}

// sampleLabels are the samples' names for a picker and the sample of each.
func (p *explorePage) sampleLabels(ids []string) ([]string, map[string]string) {
	options := make([]SelectionOption, 0, len(ids))
	for _, id := range ids {
		label := id
		if s := p.a.Project.Sample(id); s != nil {
			label = s.Label()
		}
		options = append(options, SelectionOption{Key: id, Label: label})
	}
	labels := SelectionLabels(options)
	byLabel := make(map[string]string, len(labels))
	for i, label := range labels {
		byLabel[label] = options[i].Key
	}
	return labels, byLabel
}

// pinContactDataset makes the map's dataset the samples Explore shows (for
// a drill-down into Interactions or Region), unless the selection is it.
func (p *explorePage) pinContactDataset(d *contactData) {
	if len(d.ids) == 0 {
		return
	}
	p.pinSamples(d.ids, "the contact map")
	p.track()
}

// style is the colour style chosen.
func (s *contactState) style() contactStyle { return contactStyleOf(s.palette) }

// capChoice is the colour cap for colorCap: an option, or "Custom:<value>".
func (s *contactState) capChoice() string {
	if s.colorCap == capCustom {
		return capCustom + ":" + strings.TrimSpace(s.customCap)
	}
	return s.colorCap
}

// scaleChanged keeps the cap with the scale until one is chosen: most bins
// hold one or two records, so a percentile cap saturates the map at a few
// records and log1p barely changes it.
func (s *contactState) scaleChanged() {
	if s.capChosen {
		return
	}
	s.colorCap = capOptions[1]
	if s.scale == scaleLog {
		s.colorCap = capMaximum
	}
}

func homodimerPayload(option string) string {
	switch option {
	case homodimerOptions[1], cmHomodimerOptions[1]:
		return "only"
	case homodimerOptions[2], cmHomodimerOptions[2]:
		return "exclude"
	}
	return ""
}

func (p *explorePage) loadContact() {
	s := &p.cm
	ids := p.contactDatasetIDs()
	if len(ids) == 0 {
		return
	}
	s.stamp = p.contactStamp() // a dataset chosen here is the one drawn
	path, gene, gene2 := p.a.Project.Path, p.gene, p.contactGene2()
	bin, measure, orientation, typ, homodimer := s.bin, s.measure, s.orientation, patternCode(s.typ, p.summary.types), s.homodimer
	key := p.contactKey()
	if s.load.shown != key {
		s.data = nil
	}
	p.ensure(&s.load, key, func() (func(), error) {
		var size int
		fmt.Sscanf(bin, "%d", &size)
		payload := contactPayload(gene, gene2, measure, orientation, typ, homodimer)
		payload["bin_size"], payload["max_cells"] = size, contactMaxCells
		got, err := p.query(path, "analysis_contact_bins", ids, payload)
		if err != nil {
			return nil, err
		}
		d := decodeContact(got, measure, orientation, typ)
		d.path, d.ids, d.homodimer = path, append([]string(nil), ids...), homodimer
		// every cell's records and cluster support, whatever the measure
		records, err := p.contactCells(d, cmRecords)
		if err != nil {
			return nil, err
		}
		support, err := p.contactCells(d, cmSupport)
		if err != nil {
			return nil, err
		}
		d.setCounts(records, support)
		return func() {
			s.data = d
			p.recolor()
			s.cmap.Reset()
			if f := s.focus; f != nil {
				s.focus = nil
				p.focusCell(f[0], f[1])
			}
		}, nil
	})
}

// setCounts fills each cell's records and cluster support.
func (d *contactData) setCounts(records, support contactMeasure) {
	d.records, d.support = make([]int, len(d.x)), make([]int, len(d.x))
	for i := range records.x {
		if k, ok := d.at[[2]int{records.x[i], records.y[i]}]; ok {
			d.records[k] = records.count[i]
		}
	}
	for i := range support.x {
		if k, ok := d.at[[2]int{support.x[i], support.y[i]}]; ok {
			d.support[k] = support.count[i]
		}
	}
	d.recordsTotal, d.supportTotal = records.total, support.total
}

// contactPayload is the analysis_contact_bins request for a map's filters.
func contactPayload(gene, gene2, measure, orientation, typ, homodimer string) core.Obj {
	payload := core.Obj{"gene": gene, "gene2": gene2, "measure": measurePayload(measure), "orientation": "both"}
	if orientation == orientOriented {
		payload["orientation"] = "oriented"
	}
	if types := typesPayload(typ); types != nil {
		payload["types"] = types
	}
	if h := homodimerPayload(homodimer); h != "" {
		payload["homodimer"] = h
	}
	return payload
}

// contactMeasure is a map's non-empty cells under one measure.
type contactMeasure struct {
	total       int
	x, y, count []int
}

// contactCells is d's map under measure, on d's bins: d itself for its own
// measure, else queried again with the bin fixed. Safe off the main thread.
func (p *explorePage) contactCells(d *contactData, measure string) (contactMeasure, error) {
	if measure == d.measure {
		return contactMeasure{total: d.total, x: d.x, y: d.y, count: d.count}, nil
	}
	payload := contactPayload(d.gene, d.gene2, measure, d.orientation, d.typ, d.homodimer)
	payload["bin_size"], payload["fixed_bin"] = d.bin, true
	got, err := p.query(d.path, "analysis_contact_bins", d.ids, payload)
	if err != nil {
		return contactMeasure{}, err
	}
	m := contactMeasure{total: int(num(got["total"])), x: ints(got["x"]), y: ints(got["y"]), count: ints(got["count"])}
	n := min(len(m.x), len(m.y), len(m.count))
	m.x, m.y, m.count = m.x[:n], m.y[:n], m.count[:n]
	return m, nil
}

func decodeContact(got map[string]any, measure, orientation, typ string) *contactData {
	d := &contactData{
		gene: str(got["gene"]), gene2: str(got["gene2"]),
		bin: int(num(got["bin_size"])), requested: int(num(got["requested_bin_size"])),
		adjusted: got["adjusted"] == true, total: int(num(got["total"])), max: int(num(got["max"])),
		measure: measure, orientation: orientation, typ: typ,
		x: ints(got["x"]), y: ints(got["y"]), count: ints(got["count"]),
	}
	if d.bin <= 0 {
		d.bin = 10
	}
	n := min(len(d.x), len(d.y), len(d.count))
	d.x, d.y, d.count = d.x[:n], d.y[:n], d.count[:n]
	// The bridge resolves lengths for the drawn datasets, which may differ
	// from the top-bar selection. Do not mix another reference into them.
	d.lengthX = int(num(got["length"]))
	d.lengthY = int(num(got["length2"]))
	d.at = make(map[[2]int]int, n)
	for i := range n {
		d.at[[2]int{d.x[i], d.y[i]}] = i
		// The plot covers whole bins; RNA lengths retain their actual ends.
		if i == 0 {
			d.base = widgets.BinView{XStart: d.x[0], XEnd: d.x[0], YStart: d.y[0], YEnd: d.y[0]}
		}
		d.base.XStart, d.base.XEnd = min(d.base.XStart, d.x[i]), max(d.base.XEnd, d.x[i])
		d.base.YStart, d.base.YEnd = min(d.base.YStart, d.y[i]), max(d.base.YEnd, d.y[i])
	}
	d.sorted = append([]int(nil), d.count...)
	sort.Ints(d.sorted)
	return d
}

func str(v any) string { s, _ := v.(string); return s }

// measurePayload is the bridge's name for a measure label.
func measurePayload(measure string) string {
	switch measure {
	case measureSupport, cmSupport:
		return "support"
	case measureReads, cmReads:
		return "reads"
	}
	return "records"
}

// display is a count as the colour scale sees it: log1p for the Log1p scale.
func display(n int, scale string) float64 {
	if scale == scaleLog {
		return math.Log1p(float64(n))
	}
	return float64(n)
}

// colorCap is the displayed value at which colours saturate: the chosen
// quantile of the displayed values, or a custom value, as the web's
// resolveContactCap.
func (d *contactData) colorCap(choice, scale string) float64 {
	if len(d.sorted) == 0 {
		return 0
	}
	if custom, ok := strings.CutPrefix(choice, capCustom+":"); ok {
		if v, err := strconv.ParseFloat(custom, 64); err == nil && v > 0 && !math.IsInf(v, 0) {
			return v
		}
		return display(d.sorted[len(d.sorted)-1], scale)
	}
	fraction := 0.95
	for i, label := range capOptions {
		if label == choice {
			fraction = capFractions[i]
		}
	}
	values := make([]float64, len(d.sorted))
	for i, n := range d.sorted {
		values[i] = display(n, scale)
	}
	return quantile(values, fraction)
}

// cells colours every cell by its displayed value over the cap, in a colour
// style (the theme's for the theme-following one).
func (d *contactData) cells(choice, scale string, dark bool, style string) []widgets.Cell {
	limit := d.colorCap(choice, scale)
	out := make([]widgets.Cell, len(d.count))
	for i, n := range d.count {
		ratio := 1.0
		if limit > 0 {
			ratio = display(n, scale) / limit
		}
		out[i] = widgets.Cell{X: float64(d.x[i]), Y: float64(d.y[i]), W: float64(d.bin), H: float64(d.bin), Color: contactStyleColor(ratio, dark, style)}
	}
	return out
}

// legend is the colour bar over the plot (contactLegendOptions): 0 to the
// cap in the measure's units; on Log1p linear in log1p(value) with ticks
// at 1, 2, 5 x 10^n labelled by count; a cap below the maximum is "≥".
func (d *contactData) legend(choice, scale string, dark bool, style string, plotWidth float32) widgets.Legend {
	limit := d.colorCap(choice, scale)
	log := scale == scaleLog
	clipped := display(d.max, scale) > limit*(1+1e-9)
	raw := func(v float64) float64 {
		if log {
			return math.Expm1(v)
		}
		return v
	}
	label := func(v float64) string {
		prefix := ""
		if clipped && math.Abs(v-limit) < 1e-9 {
			prefix = "≥ "
		}
		return prefix + widgets.FormatTick(raw(v))
	}
	width := float64(widgets.LegendWidth(plotWidth))
	var ticks []float64
	if log && limit > 0 {
		top := math.Expm1(limit)
		ticks = []float64{0}
		for magnitude := 1.0; magnitude < top; magnitude *= 10 {
			for _, multiple := range []float64{1, 2, 5} {
				position := math.Log1p(multiple*magnitude) / limit
				if multiple*magnitude < top && position-ticks[len(ticks)-1]/limit >= 0.16 && 1-position >= 0.12 {
					ticks = append(ticks, math.Log1p(multiple*magnitude))
				}
			}
		}
		ticks = append(ticks, limit)
	} else {
		ticks = widgets.SpacedTicks(widgets.NiceTicks(0, limit, 4), 0, limit, width, label)
	}
	title := map[string]string{cmRecords: "Record count", cmSupport: "Cluster support", cmReads: "Read count"}[d.measure]
	how := "linear"
	if log {
		how = "log1p"
	}
	return widgets.Legend{Title: title + " (" + how + ")", Max: limit, Ticks: ticks, Format: label,
		ColorAt: func(t float64) ui.Color { return contactStyleColor(t, dark, style) }}
}

// cellRange is the inclusive gene range of a bin starting at x.
func cellRange(x, bin int) (int, int) { return max(1, x), x + bin - 1 }

// contactPanelWidth is the side column's least width beside the map card.
const contactPanelWidth float32 = 300

// contactCardInset is what the map card adds around the map: its padding
// and border.
const contactCardInset = 2*Space4 + 2

// contactBeside: the side column fits beside the smallest map.
func (p *explorePage) contactBeside() bool {
	return p.pageWidth() >= 420+contactCardInset+Space4+contactPanelWidth
}

// contactSide is the map's side: square, as wide as the page allows next
// to the side column and no taller than the window under the controls (the
// web's min(100%, max(420px, 100vh - header - 190px))).
func (p *explorePage) contactSide() float32 {
	w, h := p.a.ContentSize()
	if w <= 0 || h <= 0 {
		return 560
	}
	room := p.pageWidth() - contactCardInset
	if p.contactBeside() {
		room -= Space4 + contactPanelWidth
	}
	return clampF(min(room, h-190), 420, 1400)
}

func (p *explorePage) contactView(c *ui.Context) {
	s := &p.cm
	t := c.Theme()
	if s.dark != t.Dark {
		s.dark = t.Dark
		p.recolor()
	}
	ui.Scroll(c).Grow(1).Children(func() {
		ui.Column(c).Gap(Space4).Children(func() {
			ui.Text(c, "Each cell shows contacts between two RNA regions.").FontSize(FontSmall).TextColor(t.TextMuted)
			p.contactControls(c)
			if p.sumLoad.busy() || p.cm.choosePair {
				loadingLine(c, &p.sumLoad, "the sample summary")
				return
			}
			if p.sumLoad.err == "" && p.summary.records == 0 && len(p.summary.genes) == 0 {
				ui.Text(c, "No HYB records in these samples. Choose another sample or check the import.").TextColor(t.TextMuted)
				return
			}
			p.loadContact()
			loadingLine(c, &s.load, "the contact map")
			d := s.data
			if d == nil {
				return
			}
			if d.adjusted {
				notice(c, fmt.Sprintf("Requested %s nt bins; the map uses %s nt so it stays within the cell budget.",
					FormatNumber(int64(d.requested)), FormatNumber(int64(d.bin))))
			}
			if len(d.count) == 0 {
				note := "No records between these RNAs with these settings."
				if y := p.contactGene2(); y != p.gene && p.summary.records > 0 && p.summary.geneRecords[y] == 0 {
					note = p.samplesLabel() + " has no records on RNA Y (" + y + ")."
				}
				ui.Text(c, note).TextColor(t.TextMuted)
				if p.summary.topX != "" && ui.Button(c, "Show pair with most HYB records").Clicked() {
					s.resetMap()
					p.useTopPair()
				}
				return
			}
			// the map card hugs the map; the side column takes the rest of
			// the row (at least contactPanelWidth), so the row ends where
			// the Data card above does
			grid := ui.Grid(c).Gap(Space4).AlignItems(ui.Start)
			if p.contactBeside() {
				grid.ColumnTracks(ui.Fixed(p.contactSide()+contactCardInset), ui.Fr(1))
			} else {
				grid.Columns(1)
			}
			grid.Children(func() {
				p.contactStage(c, d)
				ui.Column(c).Gap(Space3).Children(func() {
					p.contactSelection(c, d)
					p.contactInfoCard(c, d)
				})
			})
			if s.showTable {
				Card(c, "", func() { contactTable(c, d) })
			}
			methodNote(c, "Bin start = floor(position / bin size) × bin size. Bin 0 spans positions 1 to bin size − 1. Exports stop at the RNA end.")
		})
	})
}

// contactControls is the Data card: what the map counts.
func (p *explorePage) contactControls(c *ui.Context) {
	s := &p.cm
	t := c.Theme()
	genes := p.genes()
	Card(c, "Data", func() {
		FieldGrid(c, p.pageWidth()-contactCardInset, func() {
			options, key := p.a.SelectionOptions(), p.key
			if p.pinned != nil {
				options = append(options, SelectionOption{Label: p.samplesLabel()})
				key = ""
			}
			labels := SelectionLabels(options)
			chosen := ""
			for i, option := range options {
				if option.Key == key {
					chosen = labels[i]
				}
			}
			picker(c, "cm-dataset", "Sample", &chosen, labels, 0).OnChange(func() {
				if i := slicesIndex(labels, chosen); i >= 0 && options[i].Key != "" {
					p.pinned, p.pinnedKey, p.pinnedFrom = nil, "", ""
					p.a.selectKey(options[i].Key)
					p.track()
				}
			})
			if len(genes) > 0 {
				gene := p.gene
				p.contactRNAField(c, "cm-gene1", "RNA X", &gene, genes, func() { p.selectGene(gene) })
				p.contactRNAField(c, "cm-gene2", "RNA Y", &s.gene2, genes, func() { s.explicitY = true })
			}
			bins := binOptions
			if d := s.data; d != nil && d.adjusted && !s.load.busy() {
				bins = make([]string, len(binOptions))
				for i, option := range binOptions {
					bins[i] = option
					if option == s.bin {
						bins[i] = fmt.Sprintf("%s · using %d nt", option, d.bin)
					}
				}
			}
			bin := s.bin
			if i := slicesIndex(binOptions, s.bin); i >= 0 {
				bin = bins[i]
			}
			picker(c, "cm-bin", "Bin size", &bin, bins, 0).OnChange(func() {
				if i := slicesIndex(bins, bin); i >= 0 {
					s.bin = binOptions[i]
				}
			})
			picker(c, "cm-measure", "Measure", &s.measure, cmMeasures, 0)
			picker(c, "cm-orientation", "Orientation", &s.orientation, orientations, 0)
			patterns := make([]string, len(p.summary.types))
			for i, code := range p.summary.types {
				patterns[i] = patternName(code)
			}
			picker(c, "cm-type", "Chimera pattern", &s.typ, withAll(allPattern, patterns), 0)
			picker(c, "cm-homodimer", "Homodimer subset", &s.homodimer, cmHomodimerOptions, 0)
		})
		ui.Row(c).Gap(Space3).AlignItems(ui.Center).Children(func() {
			if ui.Button(c, "Reset map").Clicked() {
				s.resetMap()
			}
			ui.Text(c, "Double-click the map or use Reset zoom to see the full map.").
				FontSize(FontSmall).TextColor(t.TextMuted).Grow(1)
		})
		if note := p.contactScopeNote(); note != "" {
			ui.Text(c, note).FontSize(FontSmall).TextColor(t.TextMuted)
		}
	})
}

// Display the lineage alongside the original RNA. Queries always use the RNA name.
func (p *explorePage) contactRNA(gene string) string {
	if p.a.zikvExample() {
		for _, s := range p.a.Project.Samples {
			if s.GeneID == gene {
				return s.Condition + " · " + gene
			}
		}
	}
	return gene
}

func (p *explorePage) contactRNAField(c *ui.Context, key, label string, gene *string, genes []string, changed func()) {
	if !p.a.zikvExample() {
		p.rnaField(c, key, label, gene, genes, changed)
		return
	}
	names := make([]string, len(genes))
	counts := make(map[string]int64, len(genes))
	for i, name := range genes {
		names[i] = p.contactRNA(name)
		counts[names[i]] = p.summary.geneRecords[name]
	}
	current := p.contactRNA(*gene)
	Field(c, label, func() {
		rnaPickerWithCounts(c.Key(key), &current, names, counts, label, func() {
			if i := slicesIndex(names, current); i >= 0 {
				*gene = genes[i]
				if changed != nil {
					changed()
				}
			}
		}).FillWidth().Tooltip(current)
	})
}

// contactScopeNote is the web's "Map data:" line under the Data controls:
// the merged datasets, or the one drawn ("" with one dataset to choose).
func (p *explorePage) contactScopeNote() string {
	if len(p.contactDatasets()) < 2 {
		return ""
	}
	ids := p.contactDatasetIDs()
	if len(ids) == 0 {
		return ""
	}
	labels, _ := p.sampleLabels(ids)
	if p.contactMerged() {
		return "Map data: " + contactMergedLabel(len(ids)) + " (" + strings.Join(labels, ", ") + ")"
	}
	return "Map data: " + labels[0] + " only"
}

// contactStage is the map card: its extent, the Display bar, the map and
// the hover line.
func (p *explorePage) contactStage(c *ui.Context, d *contactData) {
	s := &p.cm
	t := c.Theme()
	side := p.contactSide()
	Card(c, "", func() {
		ui.Row(c).Gap(Space3).AlignItems(ui.Start).Width(side).Children(func() {
			ui.Column(c).Gap(2).Grow(1).Shrink(1).MinWidth(0).Children(func() {
				ui.Text(c, "CONTACT MAP").FontSize(FontSmall).Bold().TextColor(t.TextMuted)
				heading := "Full extent"
				if s.cmap.Zoomed() {
					heading = "Zoomed extent"
				}
				ui.Text(c, heading).FontSize(FontTitle).Bold()
				rangeText := "Waiting for selection"
				if b, ok := s.picked(); ok {
					rangeText = d.binsName(b)
				}
				ui.Text(c, rangeText).FontSize(FontSmall).TextColor(t.TextMuted)
			})
			// the buttons beside the map leave the keyboard focus on it
			if ui.Button(c, "Reset zoom").KeepFocus().Clicked() {
				s.cmap.Reset()
			}
		})
		p.contactDisplay(c)
		const instruction = "Drag to select and zoom in. Click a cell to inspect it."
		ui.Text(c, instruction).FontSize(FontSmall).TextColor(t.TextMuted)
		ev := s.cmap.Show(c, side, side, "Contact map of "+p.contactRNA(d.gene)+" × "+p.contactRNA(d.gene2)+". "+instruction)
		s.hover = ""
		if ev.Hover {
			s.hover = d.readout(ev.X, ev.Y)
		}
		hint := "Hover a cell for coordinates and counts."
		if s.hover != "" {
			hint = s.hover
		}
		ui.Text(c, hint).FontSize(FontSmall).TextColor(t.TextMuted).SingleLine().MaxWidth(side)
		if s.load.busy() {
			ui.Row(c).Gap(Space2).AlignItems(ui.Center).Children(func() {
				ui.Spinner(c).Label("Updating map")
				ui.Text(c, "Updating map…").FontSize(FontSmall).TextColor(t.TextMuted)
			})
		}
	})
}

// contactDisplay is the Display bar: how the map is drawn. Changes apply at
// once, keep the zoom and the selected cell, and recolour the bins without
// querying them again.
func (p *explorePage) contactDisplay(c *ui.Context) {
	s := &p.cm
	t := c.Theme()
	ui.Column(c).Gap(Space2).Padding(Space3).Radius(RadiusSmall).Background(t.Surface).Children(func() {
		ui.Text(c, "Display").FontSize(FontSmall).Bold()
		// as a FieldGrid, with no more columns than controls
		n := 3
		if s.colorCap == capCustom {
			n = 4
		}
		ui.Grid(c).Columns(min(fieldColumns(p.contactSide()-2*Space3), n)).Gap(Space3).Children(func() {
			// a choice here gives the keyboard focus back to the map, so the
			// arrow keys move the selection again
			picker(c, "cm-palette", "Colour style", &s.palette, contactPalettes(), 0).OnChange(func() {
				p.recolor()
				s.cmap.RequestFocus()
			})
			picker(c, "cm-scale", "Scale", &s.scale, scaleOptions, 0).OnChange(func() {
				s.scaleChanged()
				p.recolor()
				s.cmap.RequestFocus()
			})
			picker(c, "cm-cap", "Colour cap", &s.colorCap, capOptions, 0).OnChange(func() {
				s.capChosen = true
				p.recolor()
				if s.colorCap != capCustom { // the custom value is typed next
					s.cmap.RequestFocus()
				}
			})
			if s.colorCap == capCustom {
				Field(c, "Custom cap", func() {
					ui.TextInput(c.Key("cm-custom-cap"), &s.customCap).Label("Custom cap").Placeholder("Value").FillWidth().OnChange(p.recolor)
				})
			}
		})
		ui.Text(c, "Display changes preserve zoom. Exported images show the visible area.").FontSize(FontSmall).TextColor(t.TextMuted)
	})
}

// recolor draws the cells, the colour bar and the axes for the display
// settings, keeping the view and the selection.
func (p *explorePage) recolor() {
	s := &p.cm
	d := s.data
	if d == nil {
		return
	}
	style := s.style().value
	s.cmap.SetCells(d.cells(s.capChoice(), s.scale, s.dark, style), d.bin, d.base)
	s.cmap.Colors = contactPaper(style)
	side := p.contactSide()
	g := s.cmap.Geometry(side, side)
	s.cmap.Legend = d.legend(s.capChoice(), s.scale, s.dark, style, g.PlotWidth)
	s.cmap.XTitle, s.cmap.YTitle = p.contactRNA(d.gene)+" position (nt)", p.contactRNA(d.gene2)+" position (nt)"
}

// cellBins are the bins of the cell at (x, y).
func cellBins(x, y int) widgets.BinView {
	return widgets.BinView{XStart: x, XEnd: x, YStart: y, YEnd: y}
}

// picked is what the map has selected: the bins a drag covered, or the
// selected cell's; false for nothing.
func (s *contactState) picked() (widgets.BinView, bool) {
	if r := s.cmap.Region; r != nil {
		return *r, true
	}
	if sel := s.cmap.Selection; sel != nil {
		return cellBins(sel[0], sel[1]), true
	}
	return widgets.BinView{}, false
}

// ranges are the gene ranges of the bins b, inclusive (cellRange).
func (d *contactData) ranges(b widgets.BinView) (x0, x1, y0, y1 int) {
	x0, _ = cellRange(b.XStart, d.bin)
	_, x1 = cellRange(b.XEnd, d.bin)
	y0, _ = cellRange(b.YStart, d.bin)
	_, y1 = cellRange(b.YEnd, d.bin)
	if d.lengthX > 0 {
		x1 = min(x1, d.lengthX)
	}
	if d.lengthY > 0 {
		y1 = min(y1, d.lengthY)
	}
	return x0, x1, y0, y1
}

// binsName is "RNA X:a–b × RNA Y:c–d" for the bins b.
func (d *contactData) binsName(b widgets.BinView) string {
	x0, x1, y0, y1 := d.ranges(b)
	return d.gene + ":" + span(x0, x1) + " × " + d.gene2 + ":" + span(y0, y1)
}

// readout describes the bin under the pointer (updateContactStageTooltip).
func (d *contactData) readout(x, y int) string {
	prefix := d.binsName(cellBins(x, y))
	i, ok := d.at[[2]int{x, y}]
	if !ok {
		return prefix + " · no records"
	}
	text := prefix + " · " + FormatNumber(int64(d.records[i])) + " records · " + FormatNumber(int64(d.support[i])) + " cluster support"
	if d.measure == cmReads {
		text += " · " + FormatNumber(int64(d.count[i])) + " reads"
	}
	return text
}

// contactSelection is the Selected region card.
func (p *explorePage) contactSelection(c *ui.Context, d *contactData) {
	s := &p.cm
	t := c.Theme()
	Card(c, "", func() {
		ui.Text(c, "SELECTED REGION").FontSize(FontSmall).Bold().TextColor(t.TextMuted)
		b, ok := s.picked()
		if !ok {
			ui.Text(c, "Select a heatmap cell").FontSize(FontTitle).Bold()
			ui.Text(c, "View records and cluster support, then explore, fold or export the region.").
				FontSize(FontSmall).TextColor(t.TextMuted)
			ui.Row(c).Gap(Space4).Wrap().Children(func() {
				stat(c, "Records in map", FormatNumber(int64(d.recordsTotal)))
				stat(c, "Cluster support", FormatNumber(int64(d.supportTotal)))
			})
			return
		}
		x0, x1, y0, y1 := d.ranges(b)
		ui.Text(c, d.gene+":"+span(x0, x1)).FontSize(FontTitle).Bold()
		ui.Text(c, d.gene2+":"+span(y0, y1)).FontSize(FontTitle).Bold()
		records, support, reads := "0", "0", "0"
		if s.cmap.Region != nil {
			records, support, reads = p.regionCounts(d, b)
		} else if i, ok := d.at[[2]int{b.XStart, b.YStart}]; ok {
			records, support, reads = FormatNumber(int64(d.records[i])), FormatNumber(int64(d.support[i])), FormatNumber(int64(d.count[i]))
		}
		ui.Row(c).Gap(Space4).Wrap().Children(func() {
			stat(c, "Records", records)
			stat(c, "Cluster support", support)
			if d.measure == cmReads {
				stat(c, "Reads", reads)
			}
		})
		ui.Row(c).Gap(Space2).Wrap().Children(func() {
			if ui.PrimaryButton(c, "Explore region").Clicked() {
				p.exploreBins(d, b)
			}
			if ui.Button(c, "Fold this region").Tooltip("Open RNA structure with one window for overlapping ranges or two regions otherwise").Clicked() {
				p.foldBins(d, b)
			}
			if ui.Button(c, "Export records").KeepFocus().Clicked() {
				p.exportContactCellRecords()
			}
		})
		ui.Row(c).Gap(Space2).Wrap().Children(func() {
			if ui.Button(c, "Open in Interactions").Tooltip("Interactions filtered to this selection").Clicked() {
				p.showCellHybrids(d, x0, x1, y0, y1)
			}
		})
	})
}

// contactInfoCard says how the map is drawn and opens the data table.
func (p *explorePage) contactInfoCard(c *ui.Context, d *contactData) {
	s := &p.cm
	t := c.Theme()
	Card(c, "", func() {
		how := "linear display"
		if s.scale == scaleLog {
			how = "log1p display"
		}
		ui.Text(c, strings.ToUpper(s.style().kicker+" · "+how)).FontSize(FontSmall).Bold().TextColor(t.TextMuted)
		ui.Row(c).Gap(Space3).Wrap().Children(func() {
			ui.Text(c, p.contactRNA(d.gene)+" · X axis").FontSize(FontSmall)
			ui.Text(c, p.contactRNA(d.gene2)+" · Y axis").FontSize(FontSmall)
		})
		label := "Open data table"
		if s.showTable {
			label = "Hide data table"
		}
		if ui.Button(c, label).KeepFocus().Clicked() {
			s.showTable = !s.showTable
		}
	})
}

// contactTable is the web's data table: the strongest cells by the measure.
func contactTable(c *ui.Context, d *contactData) {
	t := c.Theme()
	order := make([]int, len(d.count))
	for i := range order {
		order[i] = i
	}
	sort.SliceStable(order, func(i, j int) bool { return d.count[order[i]] > d.count[order[j]] })
	if len(order) > contactTableRows {
		order = order[:contactTableRows]
	}
	columns := []string{"X position (nt)", "Y position (nt)", "Records", "Cluster support"}
	widths := []float32{160, 160, 100, 120}
	ui.Column(c).Gap(0).Children(func() {
		ui.Row(c).Gap(0).Padding(Space2).Children(func() {
			for i, name := range columns {
				ui.Text(c, name).FontSize(FontSmall).Bold().TextColor(t.TextMuted).Width(widths[i]).TextAlign(ui.End)
			}
		})
		for _, i := range order {
			x0, x1, y0, y1 := d.ranges(cellBins(d.x[i], d.y[i]))
			row := []string{span(x0, x1), span(y0, y1),
				FormatNumber(int64(d.records[i])), FormatNumber(int64(d.support[i]))}
			ui.Row(c.Key(fmt.Sprint(i))).Gap(0).Padding(Space1, Space2).Border(0, t.Border).Children(func() {
				for k, v := range row {
					ui.Text(c, v).FontSize(FontSmall).Width(widths[k]).TextAlign(ui.End)
				}
			})
		}
	})
}

// regionCounts are the totals of the dragged bins b, formatted: "…" while
// analysis_hybrids counts them, "—" when it could not. Summing the cells
// would count a hybrid once per bin pair its arms cover.
func (p *explorePage) regionCounts(d *contactData, b widgets.BinView) (records, support, reads string) {
	s := &p.cm
	key := p.contactKey() + fmt.Sprint(b)
	if n := s.counts; n.key == key {
		return FormatNumber(int64(n.records)), FormatNumber(int64(n.support)), FormatNumber(int64(n.reads))
	}
	x0, x1, y0, y1 := d.ranges(b)
	filters := contactHybridFilters(d, x0, x1, y0, y1).payload()
	path, ids := d.path, d.ids
	p.ensure(&s.countsLoad, key, func() (func(), error) {
		got, err := p.query(path, "analysis_hybrids", ids, core.Obj{"filters": filters, "limit": 0, "totals": true})
		if err != nil {
			return nil, err
		}
		n := contactCounts{key: key, records: int(num(got["total"])), support: int(num(got["support_total"])), reads: int(num(got["reads_total"]))}
		return func() { s.counts = n }, nil
	})
	if s.countsLoad.shown == key && s.countsLoad.err != "" {
		return "—", "—", "—"
	}
	return "…", "…", "…"
}

// contactHybridFilters are the Interactions filters of the hybrids with
// arms over the gene ranges x0-x1 and y0-y1, in both arm orders when the
// map counts them (normalised pairs of two RNAs, as contactBinFilters), so
// the list matches the map's count.
func contactHybridFilters(d *contactData, x0, x1, y0, y1 int) ixFilters {
	f := ixFilters{gene1: d.gene, gene2: d.gene2, typ: d.typ, x0: x0, x1: x1, y0: y0, y1: y1, minReads: 1, minSupport: 1,
		exactArms: true, bothOrders: d.orientation == orientBoth && d.gene != d.gene2}
	switch homodimerPayload(d.homodimer) {
	case "only":
		f.scope = scopeLabels[3]
	case "exclude":
		f.scope = scopeLabels[4]
	}
	return f
}

// showCellHybrids switches to Interactions filtered to the selection's
// ranges (contactHybridFilters).
func (p *explorePage) showCellHybrids(d *contactData, x0, x1, y0, y1 int) {
	p.pinContactDataset(d)
	p.ix.apply(contactHybridFilters(d, x0, x1, y0, y1))
	p.tab = tabInteractions
}

// exploreBins opens Region on the X range of the bins b with their Y range
// as the partner (the web's Explore region), on the map's dataset.
func (p *explorePage) exploreBins(d *contactData, b widgets.BinView) {
	p.pinContactDataset(d)
	s := &p.rg
	x0, x1, y0, y1 := d.ranges(b)
	s.applyRange(x0, x1)
	s.setPartner(d.gene2, y0, y1)
	s.overlap, s.typ = overlapRules[0], d.typ
	s.applied.overlap, s.applied.typ = s.overlap, s.typ
	s.applied.mapOrder, s.applied.homodimer = d.orientation, d.homodimer
	if d.gene == d.gene2 {
		s.applied.mapOrder = orientOriented // even normalised maps never mirror the same RNA
	}
	s.data = nil
	s.load.reset()
	p.tab = tabRegion
}

// foldBins opens ⑤ Structure with the two arm ranges of the bins b (a cell
// or a dragged region; binArms), guided by the map's datasets. Ranges on
// one RNA that overlap or meet are one stretch of it, folded as the one
// window spanning both; apart, they are Region 1 and Region 2, the two
// strands of a CPLcofold fold, as the web's Explore region and then "Send
// both regions to RNA Structure".
func (p *explorePage) foldBins(d *contactData, b widgets.BinView) {
	p.pinContactDataset(d)
	first, second := p.binArms(d, b)
	if d.gene == d.gene2 && first[0] <= second[1]+1 && second[0] <= first[1]+1 {
		p.foldPrefill(d.gene, [][2]int{{min(first[0], second[0]), max(first[1], second[1])}}, "the contact map")
		return
	}
	p.toStructure(map[string]any{
		"regions": []core.Region{{GeneID: d.gene, Start: uint64(first[0]), End: uint64(first[1])},
			{GeneID: d.gene2, Start: uint64(second[0]), End: uint64(second[1])}},
		"source": "the contact map",
	})
}

// binArms are the X and Y ranges of the bins b, each padded by max(50, 2
// bins) and clamped to its gene.
func (p *explorePage) binArms(d *contactData, b widgets.BinView) (first, second [2]int) {
	pad := max(50, 2*d.bin)
	clamp := func(start, end, length int) [2]int {
		start = max(1, start)
		if length > 0 {
			end = min(end, length)
		}
		return [2]int{start, end}
	}
	lengthX := p.geneLength(d.gene)
	if lengthX == 0 {
		lengthX = d.lengthX
	}
	lengthY := p.geneLength(d.gene2)
	if lengthY == 0 {
		lengthY = d.lengthY
	}
	return clamp(b.XStart-pad, b.XEnd+d.bin-1+pad, lengthX), clamp(b.YStart-pad, b.YEnd+d.bin-1+pad, lengthY)
}

// focusCell selects the bin holding (x, y), keeping the view.
func (p *explorePage) focusCell(x, y int) {
	s := &p.cm
	d := s.data
	if d == nil {
		return
	}
	sel := [2]int{x / d.bin * d.bin, y / d.bin * d.bin}
	s.cmap.Selection, s.cmap.Region = &sel, nil
}
