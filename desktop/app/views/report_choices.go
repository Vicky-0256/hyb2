package views

// ⑥ Report, the researcher's choices (as web/report-page.js): the purpose
// of the analysis, which steps a selected-results report keeps, and which
// files the result package leaves out; plus "Save PDF…" (the exported
// HTML printed by a hidden web page).

import (
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/ui"
)

// reportStepRow is one step of the whole project's record, for the list.
type reportStepRow struct {
	ID, Key, Title, Status, Detail string
}

// reportPackageFile is one file of a package, for the list.
type reportPackageFile struct {
	Path, Description string
	Bytes             int
}

// reportChoiceState is the page's choices; the pointers back its checkboxes.
type reportChoiceState struct {
	purpose string
	keep    map[string]*bool // step key -> in the report
	include map[string]*bool // path -> in the package
	// the package list for the choices of key
	files     []reportPackageFile
	filesKey  string
	filesBusy bool
}

func (s *reportChoiceState) reset() { *s = reportChoiceState{} }

// choices copies the current choices (safe to use off the main thread).
func (s *reportChoiceState) choices() reportChoices {
	ch := reportChoices{Purpose: s.purpose, Omit: map[string]bool{}, Exclude: map[string]bool{}}
	for key, kept := range s.keep {
		if !*kept {
			ch.Omit[key] = true
		}
	}
	for path, kept := range s.include {
		if !*kept {
			ch.Exclude[path] = true
		}
	}
	return ch
}

func (s *reportChoiceState) keepBox(key string) *bool {
	if s.keep == nil {
		s.keep = map[string]*bool{}
	}
	if s.keep[key] == nil {
		kept := true
		s.keep[key] = &kept
	}
	return s.keep[key]
}

func (s *reportChoiceState) includeBox(path string) *bool {
	if s.include == nil {
		s.include = map[string]*bool{}
	}
	if s.include[path] == nil {
		kept := true
		s.include[path] = &kept
	}
	return s.include[path]
}

// reportStepRows lists the steps of the whole project's record.
func reportStepRows(d *reportData) []reportStepRow {
	r := buildResultRecord(d, time.Now())
	rows := make([]reportStepRow, len(r.Steps))
	labels := map[string]string{"ok": "Completed", "no_result": "No result", "not_run": "Not run", "running": "Running", "failed": "Failed or stopped", "stale": "Out of date", "pending": "Pending"}
	for i, st := range r.Steps {
		rows[i] = reportStepRow{ID: st.ID, Key: st.Key, Title: st.Title, Status: nameOr(labels[st.Status], st.StatusText), Detail: deref(st.Detail, "")}
	}
	return rows
}

const reportDifferentialTitle = "Compare: differential test"

// choicesView is the "Steps, scope and purpose" card.
func (p *reportPage) choicesView(c *ui.Context) {
	t := c.Theme()
	s := &p.choice
	Field(c, "Purpose of this analysis (optional, included in exports)", func() {
		ui.TextArea(c.Key("report-purpose"), &s.purpose).Label("Purpose of this analysis").
			Placeholder("e.g. Which ZIKV genome contacts differ between the African and Asian lineages?").Height(64)
	})
	if n := len([]rune(s.purpose)); n > rpPurposeMax {
		ui.Text(c, fmt.Sprintf("%d characters: the exports keep the first %d.", n, rpPurposeMax)).FontSize(FontSmall).TextColor(t.Warning)
	}
	ui.Text(c, "Untick a step to exclude it from the report and all exports. A dash (—) means no result, not zero.").
		FontSize(12).TextColor(t.TextMuted)
	ch := s.choices()
	if len(ch.Omit) > 0 {
		var ids []string
		for _, row := range p.steps {
			if ch.omitted(row.Key) {
				ids = append(ids, row.ID)
			}
		}
		ui.Row(c).Gap(Space3).AlignItems(ui.Center).Padding(6, 10).Radius(RadiusSmall).Background(t.Warning.Alpha(0.12)).Children(func() {
			ui.Text(c, "Selected results report: "+strings.Join(ids, ", ")+" left out.").FontSize(FontSmall).Grow(1)
			if ui.Button(c, "Include every step").Clicked() {
				for _, kept := range s.keep {
					*kept = true
				}
			}
		})
	}
	ui.Column(c).Gap(2).Children(func() {
		for _, row := range p.steps {
			if row.Key == "differential_test" && ch.omitted(row.Key) {
				row.Title = reportDifferentialTitle
			}
			ui.Column(c.Key("step-"+row.Key)).Gap(2).Padding(Space2, 0).BorderWidth(0, 0, 1, 0).BorderColor(t.Border).Children(func() {
				ui.Row(c).Gap(Space2).AlignItems(ui.Center).Children(func() {
					ui.Checkbox(c.Key("keep"), s.keepBox(row.Key), row.ID+" "+row.Title).Disabled(row.Key == "parse").
						Label("Include " + row.ID + " " + row.Title + " in the report").Grow(1).Shrink(1).MinWidth(0)
					if !*s.keepBox(row.Key) {
						ui.Text(c, "left out").FontSize(FontSmall).Italic().TextColor(t.Warning)
					}
					ui.Text(c, row.Status).FontSize(FontSmall).Bold().Shrink(0)
				})
				if row.Detail != "" && !ch.omitted(row.Key) {
					ui.Text(c, row.Detail).Padding(0, 0, 0, Space6).FontSize(FontSmall).TextColor(t.TextMuted)
				}
			})
		}
	})
}

// packageView is the result package's card: its files, each of which can
// be left out, and Save ZIP.
func (p *reportPage) packageView(c *ui.Context, d *reportData) {
	t := c.Theme()
	s := &p.choice
	ch := s.choices()
	scope := p.scope()
	key := fmt.Sprintf("%p|%s|%v|%q", d, ch.purposeText(), sortedKeys(ch.Omit), scope)
	if key != s.filesKey && !s.filesBusy {
		s.filesBusy = true
		a := p.a
		snapshot := *d
		snapshot.scope = scope
		a.Go(func() func() {
			r := recordFor(&snapshot, ch, time.Now())
			var files []reportPackageFile
			for _, f := range r.files() {
				files = append(files, reportPackageFile{Path: f.Path, Description: f.Description, Bytes: len(f.Text)})
			}
			files = append(files, reportPackageFile{Path: "manifest.json", Description: "File list with sizes and SHA-256."})
			return func() { s.files, s.filesKey, s.filesBusy = files, key, false }
		})
	}
	ui.Row(c).Gap(Space3).AlignItems(ui.Center).Wrap().Children(func() {
		ui.Text(c, "Choose files for the ZIP. Tables include all rows, not just the preview.").
			FontSize(FontSmall).TextColor(t.TextMuted).Grow(1).Shrink(1).MinWidth(0)
		if ui.PrimaryButton(c, "Save ZIP…").Clicked() {
			p.exportPackage()
		}
	})
	if s.filesKey != key {
		ui.Text(c, "Listing the files…").FontSize(FontSmall).TextColor(t.TextMuted)
	}
	left := 0
	ui.Column(c).Gap(2).Children(func() {
		for _, f := range s.files {
			box := s.includeBox(f.Path)
			if !*box && !rpRequiredFiles[f.Path] {
				left++
			}
			ui.Row(c.Key(f.Path)).Gap(Space3).AlignItems(ui.Center).Padding(2, 0).Children(func() {
				ui.Checkbox(c.Key("include"), box, f.Path).Disabled(rpRequiredFiles[f.Path]).Label("Include " + f.Path)
				if f.Bytes > 0 {
					ui.Text(c, dataFormatBytes(int64(f.Bytes))).FontSize(FontSmall).TextColor(t.TextMuted)
				}
				ui.Text(c, f.Description).FontSize(FontSmall).TextColor(t.TextMuted).Grow(1).Shrink(1).MinWidth(0).SingleLine()
			})
		}
	})
	if left > 0 {
		ui.Text(c, "README.md and manifest.json always list excluded files. The data dictionary covers only included tables.").
			FontSize(12).TextColor(t.TextMuted)
	}
	ui.Text(c, "The ZIP lists file names and available SHA-256 hashes, not input files or local paths. Nothing is uploaded.").
		FontSize(12).TextColor(t.TextMuted)
}

// exportPDF saves the report (with the choices) as a PDF.
func (p *reportPage) exportPDF() {
	d := p.data
	if d == nil {
		return
	}
	read, ch := p.exportReader(), p.choice.choices()
	saveExport(p.a, "Save the report as PDF", exportName("-report.pdf", d.Name), func() ([]byte, error) {
		html, err := renderReportHTML(read().withChoices(ch))
		if err != nil {
			return nil, err
		}
		return reportPDF(html)
	})
}

// reportPDF prints the exported HTML report to an A4 PDF in a hidden web
// page (the report's print styles apply). Tests replace it.
var reportPDF = func(html []byte) ([]byte, error) {
	win := mygo.NewWindow(mygo.WindowOptions{Title: "HYB2 report", Hidden: true, Width: 1000, Height: 1400})
	defer win.Destroy()
	page := win.Page()
	if page == nil {
		return nil, errors.New("no web page is available to print the report")
	}
	page.LoadHTML(string(html), "")
	// The report is loaded once its generator tag is in a complete document.
	ready := `return document.readyState === "complete" && !!document.querySelector('meta[name="generator"][content="HYB2 Desktop"]')`
	deadline := time.Now().Add(30 * time.Second)
	for {
		if v, err := page.Eval(ready); err == nil && v == true {
			break
		}
		if time.Now().After(deadline) {
			return nil, errors.New("the report did not load for printing; export the HTML report and print it from a browser")
		}
		time.Sleep(100 * time.Millisecond)
	}
	return page.PrintToPDF(mygo.PDFOptions{PageSize: mygo.PageA4, Background: true})
}
