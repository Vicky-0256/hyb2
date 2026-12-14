package views

import (
	"cmp"
	"reflect"
	"slices"
	"strings"
	"unicode/utf8"

	"github.com/egoist/mygo/ui"
)

// rnaPickerShown is the most names the RNA picker's popup lists: a
// reference can hold tens of thousands of RNAs, and the popup never builds
// them all.
const rnaPickerShown = 200

// rnaPicker is a field choosing *selected among names, a list of RNAs that
// may run to tens of thousands. Typing filters them by any part of the name,
// ignoring case, those starting with it first; a click or Down shows the
// first ones. The popup lists at most rnaPickerShown, with a line saying how
// many more match. Enter or a click chooses, and calls onChange (nil for
// none); Escape, or leaving the field, puts back the choice. label names it
// for assistive technology. It is ui.ComboboxBase with the look of
// ui.Combobox: give it a key with c.Key, and size what it returns.
func rnaPicker(c *ui.Context, selected *string, names []string, label string, onChange func()) ui.Element {
	return rnaPickerWithCounts(c, selected, names, nil, label, onChange)
}

// rnaPickerWithCounts ranks matching names by HYB records. Pass a new
// counts map for a new summary. Only the popup decorates the raw IDs.
func rnaPickerWithCounts(c *ui.Context, selected *string, names []string, counts map[string]int64, label string, onChange func()) ui.Element {
	t := c.Theme()
	// the field around the input and its arrow, as ui.Combobox's: the text
	// stops at the arrow
	box := ui.Row(c).AlignItems(ui.Center).Gap(t.Space(1.5)).Padding(t.Space(1.5), t.Space(2.5)).
		Radius(t.Radius).Background(t.Surface).Cursor(ui.CursorText)
	st := ui.Local(box, "rna-picker", func() rnaPickerState { return rnaPickerState{text: *selected} })
	if !box.FocusWithin() {
		// the field shows the choice, which may also change elsewhere
		st.text = *selected
	}
	box.Children(func() {
		cb := ui.ComboboxBase(c, &st.text)
		in := cb.Input
		if st.selectAll {
			// the choice is back in the field: typing replaces it
			st.selectAll = false
			in.SetTextSelection(0, utf8.RuneCountInString(st.text))
		}
		wasOpen := cb.Open()
		var shown []string
		total := 0
		if wasOpen {
			shown, total = st.matches(names, counts, cb.Filtering())
		} else {
			st.forget()
		}
		border := t.Border
		switch {
		case wasOpen && cb.Filtering() && total == 0:
			border = t.Danger
			in.Error("No RNA matches")
		case in.Focused():
			border = t.Accent
		case box.Hovered():
			border = t.Border.Mix(t.Text, 0.25)
		}
		box.Border(1, border)
		if box.Clicked() {
			in.Focus() // a click beside the text
		}
		in.Grow(1).MinWidth(0).Placeholder("Type part of a name").Label(label)
		arrow := ui.Box(c).Size(t.Space(2.5), t.Space(2.5)).Shrink(0).KeepFocus()
		arrow.Draw(func(p *ui.Painter, r ui.Rect) {
			var path ui.Path
			path.MoveTo(r.X+r.W*0.1, r.Y+r.H*0.3).LineTo(r.X+r.W*0.5, r.Y+r.H*0.7).LineTo(r.X+r.W*0.9, r.Y+r.H*0.3)
			p.StrokePath(&path, 1.5, t.TextMuted)
		})
		if arrow.Clicked() {
			cb.SetOpen(!cb.Open())
			in.Focus()
			if cb.Open() {
				in.SetTextSelection(0, utf8.RuneCountInString(st.text))
			}
		}
		cb.Popup(func(panel ui.Element) {
			// below the field, as wide: ComboboxBase puts it below the input
			panel.AttachTo(box, ui.AnchorBottomLeft, ui.AnchorTopLeft).MinWidth(box.Bounds().W)
			panel.Margin(t.Space(1), 0, 0, 0).Padding(t.Space(1)).Radius(t.Radius+2).Background(t.Background).Border(1, t.Border).
				Shadow(0, 6, 20, 0, ui.RGBA(0, 0, 0, 0.18))
			// the options scroll; the line under them stays
			ui.Scroll(c).MaxHeight(t.Space(70)).Role(ui.RoleNone).Children(func() {
				for _, name := range shown {
					item := cb.Item(name).Padding(t.Space(1.5), t.Space(2.5)).Radius(t.Radius)
					switch {
					case item.Highlighted():
						item.Background(t.Accent).TextColor(t.AccentText)
					case name == *selected:
						item.Background(t.Surface)
					}
					item.Children(func() {
						text := name
						if n, ok := counts[name]; ok {
							text += " · " + FormatNumber(n) + " records"
						}
						ui.Text(c, text).SingleLine()
					})
				}
			})
			if more := total - len(shown); more > 0 {
				note := FormatNumber(int64(more)) + " more match. Type more of the name."
				if !cb.Filtering() {
					note = FormatNumber(int64(more)) + " more. Type part of a name to find it."
				}
				ui.Text(c, note).FontSize(FontSmall).TextColor(t.TextMuted).Padding(t.Space(1.5), t.Space(2.5))
			}
		})
		if v, ok := cb.Chosen(); ok {
			st.text, st.selectAll = v, true
			if *selected != v {
				*selected = v
				if onChange != nil {
					onChange()
				}
			}
		} else if wasOpen && !cb.Open() && in.Focused() {
			// closed without a choice, by Escape: what was typed goes
			st.text, st.selectAll = *selected, true
		}
		if in.Clicked() && !wasOpen && cb.Open() && !cb.Filtering() {
			// as a choice leaves it, a click showing the options selects
			// the text, so that typing replaces it and filters
			in.SetTextSelection(0, utf8.RuneCountInString(st.text))
		}
	})
	return box
}

// rnaPickerState is what an RNA picker keeps from frame to frame: the text
// of its field and, while its popup shows, the names it matched and what
// they matched, so that it matches again only when either changes.
type rnaPickerState struct {
	text      string
	selectAll bool
	names     []string
	counts    map[string]int64
	ranked    []string
	lower     []string // names in lower case, once the text filters them
	query     string
	shown     []string
	total     int
	matched   bool
}

// matches returns at most rnaPickerShown of names and how many there are:
// while filtering, those containing the field's text, ignoring case, the
// highest counts first. Without counts, prefer exact and prefix matches.
func (st *rnaPickerState) matches(names []string, counts map[string]int64, filtering bool) ([]string, int) {
	if reflect.ValueOf(st.counts) != reflect.ValueOf(counts) || !slices.Equal(st.names, names) {
		st.names, st.lower, st.matched = names, nil, false
		st.counts, st.ranked = counts, names
		if counts != nil {
			// Keep the filter's "All" option ahead of real RNAs.
			first := 0
			if len(names) > 0 && (names[0] == anyGene || names[0] == allPartners) {
				first++
			}
			order := func(a, b string) int {
				if n := cmp.Compare(counts[b], counts[a]); n != 0 {
					return n
				}
				return strings.Compare(a, b)
			}
			if !slices.IsSortedFunc(names[first:], order) {
				st.ranked = slices.Clone(names)
				slices.SortFunc(st.ranked[first:], order)
			}
		}
	}
	names = st.ranked
	if !filtering {
		return names[:min(len(names), rnaPickerShown)], len(names)
	}
	q := strings.ToLower(strings.TrimSpace(st.text))
	if st.matched && st.query == q {
		return st.shown, st.total
	}
	if st.lower == nil {
		st.lower = make([]string, len(names))
		for i, name := range names {
			st.lower[i] = strings.ToLower(name)
		}
	}
	var exact, starts, contains []string
	total := 0
	for i, l := range st.lower {
		switch {
		case counts == nil && l == q:
			exact = append(exact, names[i])
		case counts == nil && strings.HasPrefix(l, q):
			if len(starts) < rnaPickerShown {
				starts = append(starts, names[i])
			}
		case strings.Contains(l, q):
			if len(contains) < rnaPickerShown {
				contains = append(contains, names[i])
			}
		default:
			continue
		}
		total++
	}
	shown := append(append(exact, starts...), contains...)
	st.query, st.shown, st.total, st.matched = q, shown[:min(len(shown), rnaPickerShown)], total, true
	return st.shown, st.total
}

// forget drops what the popup matched once it closes.
func (st *rnaPickerState) forget() {
	st.counts, st.ranked = nil, nil
	st.names, st.lower, st.shown, st.matched = nil, nil, nil, false
}
