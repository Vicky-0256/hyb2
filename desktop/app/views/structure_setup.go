package views

// ⑤ Structure, the setup side of the web RNA Structure page: "Preview
// sequence" with its copy and FASTA, and the warning when the evidence
// chosen in the form is not the evidence of the result shown. The web's
// "Download local inputs" (bin/cplfold beyond the browser's length limit)
// is not here: the desktop folds those lengths itself.

import (
	"fmt"
	"slices"
	"strconv"
	"strings"

	"github.com/egoist/mygo/ui"
)

// stSetup is the state of the setup parts in this file: the "Preview
// sequence" fold and the reference sequences it read.
type stSetup struct {
	choices     stRNAChoices
	previewOpen bool
	seqs        map[string]stFoldReference
	seqErr      map[string]string
	reading     map[string]bool
}

type stFoldReference struct {
	referenceBases
	invalid string
}

// ---- Preview sequence

// stSegment is one region of a prepared sequence: RNA positions from-to
// placed at prepared positions prepFrom-prepTo.
type stSegment struct {
	rna                        string
	from, to, prepFrom, prepTo int
}

// stPrepared is a sequence as it will be folded: a window, the whole RNA,
// two strands (cutpoint after strand A) or two regions joined by the
// spacer (linker).
type stPrepared struct {
	title    string // the window, when there are several
	seq      string
	cutpoint int
	segments []stSegment
	linker   bool
}

// stSpacer is the spacer between two COMRADES regions (pipeline/hyb2analysis/comrades.py LINKER).
var stSpacer = strings.Repeat("A", stSpacerNT/2) + strings.Repeat("U", stSpacerNT/2)

// stRange is "a–b" with thousands separators.
func stRange(from, to int) string {
	return FormatNumber(int64(from)) + "–" + FormatNumber(int64(to))
}

// prepared are the sequences the plan folds and their label; with read
// false only the label (no reference sequence is read). loading while a
// reference sequence is read; err when it cannot be.
func (p *structurePage) prepared(pl foldPlan, read bool) (parts []stPrepared, label string, loading bool, err string) {
	if len(pl.lengths) == 0 {
		return nil, "", false, ""
	}
	if p.src.kind != stSourceReference {
		label = "Pasted sequence"
		if r := p.src.record; p.src.kind == stSourceRecord && r != nil {
			label = stRecordName(*r) + " · HYB record sequence"
		}
		if pl.req.Sequence == nil {
			return nil, label, false, ""
		}
		part := stPrepared{seq: *pl.req.Sequence}
		if pl.req.SequenceTwo != nil {
			part.seq, part.cutpoint = part.seq+*pl.req.SequenceTwo, len(part.seq)
		}
		return []stPrepared{part}, label, false, ""
	}
	regions := pl.req.Regions
	two := len(regions) == 2 && len(pl.lengths) == 2
	switch {
	case two:
		label = fmt.Sprintf("%s:%s + %s:%s", regions[0].GeneID, stRange(int(regions[0].Start), int(regions[0].End)),
			regions[1].GeneID, stRange(int(regions[1].Start), int(regions[1].End)))
	case len(pl.windows) == 1:
		label = fmt.Sprintf("%s:%s", pl.gene, stRange(int(pl.windows[0].Start), int(pl.windows[0].End)))
	case len(pl.windows) > 1:
		label = fmt.Sprintf("%s · %d windows", pl.gene, len(pl.windows))
	default:
		label = fmt.Sprintf("%s:%s", pl.gene, stRange(1, pl.length))
	}
	if !read {
		return nil, label, false, ""
	}
	cut := func(ref, gene string, from, to int) (string, bool) {
		name := gene
		if !stGuidedEngine(p.engine) && len(pl.ids) == 0 {
			name = stFASTAPrefix + gene
		}
		seq, ok, e := p.referenceSequence(ref, name)
		switch {
		case e != "":
			err = e
		case !ok:
			loading = true
		case from < 1 || to > seq.length() || from > to:
			err = fmt.Sprintf("%s:%d-%d is outside its %s nt.", gene, from, to, FormatNumber(int64(seq.length())))
		default:
			window := seq.window(from, to)
			bad := seq.invalid
			if bad != "" && (p.engine == engineCPLcofold || p.engine == engineRNAcofold) { // two strands: only the regions
				bad = strings.Join(stInvalidBases(window), ", ")
			}
			if bad == "" {
				return window, true
			}
			err = fmt.Sprintf("%s: unsupported reference symbols: %s.", gene, bad)
		}
		return "", false
	}
	switch {
	case two:
		r1, r2 := regions[0], regions[1]
		s1, ok1 := cut(pl.referenceID, r1.GeneID, int(r1.Start), int(r1.End))
		s2, ok2 := cut(pl.referenceID2, r2.GeneID, int(r2.Start), int(r2.End))
		if !ok1 || !ok2 {
			return nil, label, loading, err
		}
		gap := 0
		part := stPrepared{seq: s1 + s2, cutpoint: len(s1)}
		if p.engine == engineComrades { // joined by the spacer
			gap = len(stSpacer)
			part = stPrepared{seq: s1 + stSpacer + s2, linker: true}
		}
		part.segments = []stSegment{{r1.GeneID, int(r1.Start), int(r1.End), 1, len(s1)},
			{r2.GeneID, int(r2.Start), int(r2.End), len(s1) + gap + 1, len(s1) + gap + len(s2)}}
		return []stPrepared{part}, label, false, ""
	case len(pl.windows) > 0:
		for _, w := range pl.windows {
			seq, ok := cut(pl.referenceID, pl.gene, int(w.Start), int(w.End))
			if !ok {
				return nil, label, loading, err
			}
			parts = append(parts, stPrepared{title: fmt.Sprintf("%s:%s", pl.gene, stRange(int(w.Start), int(w.End))), seq: seq,
				segments: []stSegment{{pl.gene, int(w.Start), int(w.End), 1, len(seq)}}})
		}
		return parts, label, false, ""
	default:
		seq, ok := cut(pl.referenceID, pl.gene, 1, pl.length)
		if !ok {
			return nil, label, loading, err
		}
		return []stPrepared{{seq: seq, segments: []stSegment{{pl.gene, 1, pl.length, 1, pl.length}}}}, label, false, ""
	}
}

// referenceSequence is an RNA's reference sequence as folded (upper case,
// T read as U), read once off the UI thread.
func (p *structurePage) referenceSequence(ref, gene string) (stFoldReference, bool, string) {
	if ref == "" {
		return stFoldReference{}, false, "Choose an RNA and its reference to preview the sequence."
	}
	s := &p.setup
	a, pr := p.a, p.a.Project
	key := ref + "\x00" + regionRefStamp(a, ref) + "\x00" + gene
	if seq, ok := s.seqs[key]; ok {
		return seq, true, ""
	}
	if e := s.seqErr[key]; e != "" {
		return stFoldReference{}, false, e
	}
	if s.reading == nil {
		s.seqs, s.seqErr, s.reading = map[string]stFoldReference{}, map[string]string{}, map[string]bool{}
	}
	if !s.reading[key] {
		s.reading[key] = true
		path := pr.Path
		a.Go(func() func() {
			seq, err := readGeneSequence(a.B, ref, path, gene)
			seq, _ = stCleanSequence(seq, false)
			result := stFoldReference{indexReference(seq), strings.Join(stInvalidBases(seq), ", ")}
			return func() {
				if a.Project == nil || a.Project.Path != path || s.reading == nil {
					return
				}
				delete(s.reading, key)
				if err != nil {
					s.seqErr[key] = err.Error()
					return
				}
				s.seqs[key] = result
			}
		})
	}
	return stFoldReference{}, false, ""
}

// stSequenceLines is the web's aligned sequence: perLine nt a line (the
// web's 50 where the form is wide enough) in groups of 10, each line led by
// its prepared position, "&" after strand A.
func stSequenceLines(seq string, cutpoint, perLine int) []string {
	width := len(strconv.Itoa(max(len(seq), 1)))
	var lines []string
	for at := 0; at < len(seq); at += perLine {
		var b strings.Builder
		fmt.Fprintf(&b, "%*d  ", width, at+1)
		for k := at; k < min(at+perLine, len(seq)); k++ {
			if k > at && (k-at)%10 == 0 {
				b.WriteByte(' ')
			}
			b.WriteByte(seq[k])
			if cutpoint > 0 && k+1 == cutpoint && cutpoint < len(seq) {
				b.WriteByte('&')
			}
		}
		lines = append(lines, b.String())
	}
	return lines
}

// stFASTA is the web's prepared FASTA: one record, or RNA A and RNA B of
// two strands; several windows are one record each.
func stFASTA(parts []stPrepared) string {
	var b strings.Builder
	for i, part := range parts {
		switch {
		case part.cutpoint > 0:
			fmt.Fprintf(&b, ">HYB2_Web_RNA_A\n%s\n>HYB2_Web_RNA_B\n%s\n", part.seq[:part.cutpoint], part.seq[part.cutpoint:])
		case len(parts) > 1:
			fmt.Fprintf(&b, ">HYB2_Web_prepared_sequence_%d %s\n%s\n", i+1, strings.ReplaceAll(part.title, "–", "-"), part.seq)
		default:
			fmt.Fprintf(&b, ">HYB2_Web_prepared_sequence\n%s\n", part.seq)
		}
	}
	return b.String()
}

// stShort cuts s to n characters (not bytes), as the web's truncate.
func stShort(s string, n int) string {
	if r := []rune(s); len(r) > n {
		return string(r[:n]) + "…"
	}
	return s
}

// previewPanel is the web's "Preview sequence": the prepared layout, the
// sequence, Copy sequence and Download FASTA.
func (p *structurePage) previewPanel(c *ui.Context, pl foldPlan) {
	t := c.Theme()
	s := &p.setup
	_, label, _, _ := p.prepared(pl, false)
	title := "Preview sequence"
	if label != "" {
		title += " · " + stShort(label, 48)
	}
	ui.Collapsible(c.Key("st-preview"), title, &s.previewOpen, func() {
		ui.Column(c).Gap(Space2).Padding(6, 0, 0, 0).Children(func() {
			if len(pl.lengths) == 0 {
				ui.Text(c, "Waiting for a sequence").FontSize(FontSmall).Bold()
				if p.src.kind == stSourceReference {
					ui.Text(c, "Choose a region from a mapped FASTA.").FontSize(12).TextColor(t.TextMuted)
				}
				return
			}
			parts, _, loading, err := p.prepared(pl, true)
			switch {
			case err != "":
				ui.Text(c, "Could not read the reference sequence: "+err).FontSize(FontSmall).TextColor(t.Danger)
				return
			case loading || len(parts) == 0:
				ui.Spinner(c).Label("Loading the reference sequence…")
				return
			}
			for i, part := range parts {
				p.previewPart(c.Key(fmt.Sprint("st-prep-", i)), part, len(parts) > 1)
			}
			ui.Row(c).Gap(Space2).Wrap().Children(func() {
				if ui.Button(c, "Copy sequence").Clicked() {
					texts := make([]string, len(parts))
					for i, part := range parts {
						texts[i] = stWithBreak(part.seq, part.cutpoint)
					}
					c.WriteClipboard(strings.Join(texts, "\n"))
					p.a.Toast("Prepared RNA sequence copied to the clipboard.")
				}
				if ui.Button(c, "Download FASTA").Clicked() {
					text := stFASTA(parts)
					saveExport(p.a, "Save the structure input FASTA", "structure-input.fasta", func() ([]byte, error) {
						return []byte(text), nil
					})
				}
			})
		})
	})
}

// previewPerLine is how many nucleotides a line of the preview holds: the
// web's 50 when the setup's column is wide enough, else 40 or 30, in whole
// groups of 10.
func (p *structurePage) previewPerLine(length int) int {
	w, _ := p.a.ContentSize()
	// the block's padding; 11 px monospace is ~6.7 px a character
	chars := int((stSetupColumn(w) - 48) / 6.7)
	digits := len(strconv.Itoa(max(length, 1)))
	for _, n := range []int{50, 40, 30, 20} {
		if digits+2+n+n/10 <= chars {
			return n
		}
	}
	return 10
}

// previewPart is one prepared sequence: its layout and aligned sequence.
func (p *structurePage) previewPart(c *ui.Context, part stPrepared, titled bool) {
	t := c.Theme()
	ui.Column(c).Gap(Space1).Children(func() {
		if titled {
			ui.Text(c, part.title).FontSize(FontSmall).Bold()
		}
		if len(part.segments) > 0 {
			ui.Text(c, "Prepared reference layout").FontSize(11).Bold().TextColor(t.TextMuted)
			// one segment a line in the narrow form, the spacer between
			for i, sg := range part.segments {
				if i > 0 && part.linker {
					ui.Text(c, "100 nt A/U spacer").FontSize(FontSmall).TextColor(t.TextMuted)
				}
				ui.Text(c, sg.rna+" "+stRange(sg.from, sg.to)+" → prepared "+stRange(sg.prepFrom, sg.prepTo)).FontSize(FontSmall)
			}
		}
		if n := part.cutpoint; n > 0 {
			ui.Text(c, fmt.Sprintf("RNA A: 1–%s · RNA B: %s–%s · chain break after A (coordinates exclude &).",
				FormatNumber(int64(n)), FormatNumber(int64(n+1)), FormatNumber(int64(len(part.seq))))).FontSize(FontSmall).TextColor(t.TextMuted)
		}
		ui.Column(c).Padding(Space2, Space3).Radius(RadiusSmall).Background(t.Surface).Children(func() {
			ui.Scroll(c.Key("seq")).MaxHeight(220).Children(func() {
				for i, line := range stSequenceLines(part.seq, part.cutpoint, p.previewPerLine(len(part.seq))) {
					ui.Text(c.Key(fmt.Sprint(i)), line).Font("monospace").FontSize(11).SingleLine()
				}
			})
		})
	})
}

// ---- Evidence provenance

// evidenceProvenance is the web's "HYB evidence from A + B." under a
// guided result, and its warning when the evidence the form would use now
// is another.
func (p *structurePage) evidenceProvenance(c *ui.Context, a *structureResult) {
	t := c.Theme()
	e := p.entry(p.viewA)
	if e == nil || !stUsesHYB(a) {
		return
	}
	used := slices.Clone(e.SampleIDs)
	if len(used) == 0 {
		used = slices.Clone(e.Samples)
	}
	if len(used) == 0 {
		return
	}
	ui.Text(c, "Chimeric reads from "+p.evidenceNames(e)+".").FontSize(FontSmall).TextColor(t.TextMuted)
	// as the web's, against the evidence the form would fold with now:
	// none for a form set to fold without chimeras
	current := p.evidenceIDs()
	if !stGuidedEngine(p.engine) {
		current = nil
	}
	now := slices.Clone(current)
	slices.Sort(used)
	slices.Sort(now)
	if len(now) == 0 || slices.Equal(used, now) {
		return
	}
	Notice(c, "The chimeric reads have changed since this fold: they would now come from "+p.sampleNames(current)+
		". Run again to update the structure.", t.Warning)
}

// stUsesHYB: the result was folded with the samples' chimeras (CPLfold
// or CPLcofold with HYB evidence, COMRADES, IRIS), from its own engine and
// evidence rather than the form's.
func stUsesHYB(a *structureResult) bool {
	return stGuided(a) || stEngine(a) == "IRIS"
}
