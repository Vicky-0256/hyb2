package views

// Conditions: samples with the same condition are replicates of each other,
// merged in QC and Explore and compared in Compare. conditionField picks a
// known condition or takes a new name; Set condition gives several samples
// one condition (an update_sample each), as Set reference does a reference.

import (
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/egoist/mygo/ui"

	"hyb2desktop/core"
	"hyb2desktop/model"
)

// conditionField is a text input for a condition that offers the known
// ones below it: a click or Down lists them all, typing those containing
// the text (those starting with it first) after the text itself while it
// names a new condition, so that Enter keeps what was typed. Key c for it,
// and name it with Label.
func conditionField(c *ui.Context, value *string, known []string) ui.Element {
	t := c.Theme()
	cb := ui.ComboboxBase(c, value)
	in := cb.Input.Padding(t.Space(1.5), t.Space(2.5)).Radius(t.Radius).Background(t.Surface).Border(1, t.Border)
	switch {
	case in.Focused():
		in.BorderColor(t.Accent)
	case in.Hovered():
		in.BorderColor(t.Border.Mix(t.Text, 0.25))
	}
	// The caret goes after a condition chosen, once the input shows it (the
	// pass after the choice), so that typing goes on from there.
	caret := ui.Local(in, "chosen caret", func() int { return -1 })
	if *caret >= 0 {
		in.SetTextSelection(*caret, *caret)
		*caret = -1
	}
	options, fresh := known, ""
	if cb.Filtering() {
		options, fresh = conditionMatches(known, strings.TrimSpace(*value))
	}
	if len(options) == 0 {
		cb.SetOpen(false) // nothing to offer; a click or Down lists them all again
	}
	cb.Popup(func(panel ui.Element) {
		panel.Margin(t.Space(1), 0, 0, 0).Padding(t.Space(1)).Radius(t.Radius+2).Background(t.Background).Border(1, t.Border).
			Shadow(0, 6, 20, 0, ui.RGBA(0, 0, 0, 0.18))
		ui.Scroll(c).MaxHeight(240).Children(func() {
			for _, name := range options {
				label := name
				if name == fresh {
					label = "New condition \"" + name + "\""
				}
				item := cb.Item(name).Padding(t.Space(1.5), t.Space(2.5)).Radius(t.Radius)
				if item.Highlighted() {
					item.Background(t.Accent).TextColor(t.AccentText)
				}
				item.Children(func() { ui.Text(c, label).SingleLine() })
			}
		})
	})
	if v, ok := cb.Chosen(); ok {
		*value, *caret = v, utf8.RuneCountInString(v)
	}
	return in
}

// conditionMatches are the options for the text typed: the known
// conditions containing it, those starting with it first, after the text
// itself (fresh) while no known condition has that name in any case.
func conditionMatches(known []string, typed string) (options []string, fresh string) {
	if typed == "" {
		return nil, ""
	}
	q := strings.ToLower(typed)
	var starts, contains []string
	fresh = typed
	for _, name := range known {
		switch l := strings.ToLower(name); {
		case l == q:
			fresh = ""
			if name != typed {
				starts = append(starts, name) // the same name in another case
			}
		case strings.HasPrefix(l, q):
			starts = append(starts, name)
		case strings.Contains(l, q):
			contains = append(contains, name)
		}
	}
	options = append(starts, contains...)
	if fresh != "" {
		options = append([]string{fresh}, options...)
	}
	return options, fresh
}

// conditionNames are the names once each, sorted, without blanks.
func conditionNames(names []string) []string {
	seen := map[string]bool{}
	var out []string
	for _, name := range names {
		if name = strings.TrimSpace(name); name != "" && !seen[name] {
			seen[name] = true
			out = append(out, name)
		}
	}
	slices.SortFunc(out, func(x, y string) int {
		if order := strings.Compare(strings.ToLower(x), strings.ToLower(y)); order != 0 {
			return order
		}
		return strings.Compare(x, y)
	})
	return out
}

// knownConditions are the project's conditions.
func (p *dataPage) knownConditions() []string {
	var names []string
	for _, cond := range p.a.Project.Conditions {
		names = append(names, cond.Name)
	}
	return conditionNames(names)
}

// ---- set one condition for several samples

// dataSetConditionDialog sets one condition for several samples.
type dataSetConditionDialog struct {
	open      bool
	ids       []string
	condition string
	status    string
	busy      bool
}

// conditionTargets are the samples Set condition is for: the selected
// ones, or with none selected those without a condition.
func conditionTargets(samples, selected []model.Sample) []model.Sample {
	if len(selected) > 0 {
		return selected
	}
	var out []model.Sample
	for _, s := range samples {
		if s.Condition == "" {
			out = append(out, s)
		}
	}
	return out
}

func (p *dataPage) openSetCondition(samples []model.Sample) {
	d := dataSetConditionDialog{open: true}
	for _, s := range samples {
		d.ids = append(d.ids, s.ID)
	}
	p.setCond = d
}

func (p *dataPage) setConditionDialog(c *ui.Context) {
	a := p.a
	t := c.Theme()
	d := &p.setCond
	if !d.open {
		return
	}
	var names []string
	for _, id := range d.ids {
		if s := a.Project.Sample(id); s != nil {
			names = append(names, s.Label())
		}
	}
	ui.Modal(c, &d.open, func() {
		ui.Column(c).Width(460).Gap(Space3).Children(func() {
			ui.Text(c, "Set the condition of "+dataPlural(len(names), "sample", "samples")).FontSize(FontTitle).Bold()
			ui.Text(c, strings.Join(names, ", ")).FontSize(FontSmall).TextColor(t.TextMuted)
			Field(c, "Condition", func() {
				conditionField(c.Key("setcond-condition"), &d.condition, p.knownConditions()).Placeholder("e.g. AFR").
					Label("Condition of the samples")
			})
			ui.Text(c, "Samples with the same condition are replicates of each other: merged in QC and Explore, compared in Compare.").
				FontSize(FontSmall).TextColor(t.TextMuted)
			if d.status != "" {
				ui.Text(c, d.status).TextColor(t.Danger)
			}
			ui.Row(c).Gap(Space2).Justify(ui.End).Children(func() {
				if ui.Button(c, "Cancel").Disabled(d.busy).Clicked() {
					d.open = false
				}
				if ui.PrimaryButton(c, "Set condition").Disabled(d.busy || strings.TrimSpace(d.condition) == "" || len(names) == 0).Clicked() {
					p.saveSetCondition()
				}
			})
		})
	})
}

// saveSetCondition updates each sample; the ones that fail stay in the
// dialog with the reason, the others are done.
func (p *dataPage) saveSetCondition() {
	a := p.a
	d := &p.setCond
	condition := strings.TrimSpace(d.condition)
	if condition == "" {
		return
	}
	path, ids := a.Project.Path, append([]string(nil), d.ids...)
	labels := map[string]string{}
	for _, id := range ids {
		if s := a.Project.Sample(id); s != nil {
			labels[id] = s.Label()
		}
	}
	d.busy, d.status = true, ""
	a.Go(func() func() {
		var done, failed, reasons []string
		for _, id := range ids {
			_, err := a.B.ProjectOp(path, "update_sample", core.Obj{"sample_id": id, "changes": core.Obj{"condition": condition}})
			if err != nil {
				failed = append(failed, id)
				reasons = append(reasons, nameOr(labels[id], id)+": "+dataErrText(err))
			} else {
				done = append(done, nameOr(labels[id], id))
			}
		}
		return func() {
			d.busy = false
			if len(done) > 0 {
				a.RefreshProject()
			}
			if len(failed) == 0 {
				d.open = false
				a.Toast("Set the condition of %s to %s.", dataPlural(len(done), "sample", "samples"), condition)
				return
			}
			d.ids = failed
			d.status = "Could not set it for " + strings.Join(reasons, "; ")
			if len(done) > 0 {
				d.status = "Set the condition of " + strings.Join(done, ", ") + ". " + d.status
			}
		}
	})
}
