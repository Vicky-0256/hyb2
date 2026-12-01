package views

import (
	"encoding/csv"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/egoist/mygo/ui"

	"hyb2desktop/core"
	"hyb2desktop/widgets"
)

// exportClick clicks a page's export button and returns the file written;
// with HYB2_SNAPSHOT_DIR set the file is copied there for review.
func exportClick(t *testing.T, a *App, tt *ui.Tester, button string) (string, string) {
	t.Helper()
	return exportWith(t, a, tt, func() {
		if err := tt.Click(button); err != nil {
			t.Fatal(err)
		}
	})
}

// lastToast is the newest toast's text ("" for none).
func lastToast(a *App) string {
	if len(a.toasts) == 0 {
		return ""
	}
	return a.toasts[len(a.toasts)-1].Text
}

// waitToast flushes until a new toast shows (an export reports its end in
// one); before is lastToast before the action.
func waitToast(a *App, before string) {
	// The click can render and consume the previous queued toast. Its
	// disappearance is not completion; a new export can also save the same path.
	if lastToast(a) == "" {
		before = ""
	}
	for range 1000 {
		waitFlush(a)
		if text := lastToast(a); text != "" && text != before {
			return
		}
		sleepMS(10)
	}
}

// exportMenuClick chooses item from the page's Export menu and returns the
// file written.
func exportMenuClick(t *testing.T, a *App, tt *ui.Tester, item string) (string, string) {
	t.Helper()
	return exportWith(t, a, tt, func() { chooseExport(t, tt, item) })
}

// chooseExport opens the page's Export menu and chooses item.
func chooseExport(t *testing.T, tt *ui.Tester, item string) {
	t.Helper()
	r, ok := tt.Find("Export")
	if !ok {
		t.Fatalf("no Export menu: %q", tt.Texts())
	}
	tt.Press(r.X+r.W/2, r.Y+r.H/2)
	tt.Release(r.X+r.W/2, r.Y+r.H/2)
	if err := tt.ChooseMenuItem(item); err != nil {
		t.Fatalf("%v (menu %q)", err, tt.Menu())
	}
	tt.Frame()
}

func exportWith(t *testing.T, a *App, tt *ui.Tester, click func()) (string, string) {
	t.Helper()
	asked := pickSaveInto(t, t.TempDir())
	before := lastToast(a)
	click()
	waitToast(a, before)
	text := readExport(t, asked)
	path := (*asked)[0]
	if ext := filepath.Ext(path); (ext == ".csv" || ext == ".tsv") && text != "" {
		if !strings.HasSuffix(text, "\n") || strings.HasSuffix(text, "\n\n") {
			t.Fatalf("%s must end with exactly one newline", filepath.Base(path))
		}
	}
	if want := "Saved " + path; len(a.toasts) == 0 || a.toasts[len(a.toasts)-1].Text != want {
		t.Fatalf("toasts %q, want %q", a.toasts, want)
	}
	tt.Frame()
	if dir := os.Getenv("HYB2_SNAPSHOT_DIR"); dir != "" {
		_ = os.WriteFile(filepath.Join(dir, "export-"+filepath.Base(path)), []byte(text), 0o644)
	}
	return filepath.Base(path), text
}

// tsvRecords parses an exported TSV (comments skipped).
func tsvRecords(t *testing.T, text string) [][]string {
	t.Helper()
	r := csv.NewReader(strings.NewReader(text))
	r.Comma, r.Comment, r.FieldsPerRecord = '\t', '#', -1
	records, err := r.ReadAll()
	if err != nil {
		t.Fatal(err)
	}
	return records
}

func TestExploreInteractionsExportTSV(t *testing.T) {
	a, _, p, tt := openExplore(t)
	if err := tt.Click("Interactions"); err != nil {
		t.Fatal(err)
	}
	settle(a, tt)
	name, text := exportMenuClick(t, a, tt, "Loaded rows · TSV…")
	if name != "SUB_interactions.tsv" {
		t.Fatalf("name %q", name)
	}
	if !strings.Contains(text, "# HYB2 interactions · selection SUB · 2 datasets merged\n") || !strings.Contains(text, "# 40 of 1724 rows") {
		t.Fatalf("comments %.300q", text)
	}
	records := tsvRecords(t, text)
	if len(records) != 41 || strings.Join(records[0], ",") != "id,gene1,start1,end1,gene2,start2,end2,reads,type,dG,support,name,sequence,sample" {
		t.Fatalf("%d records, header %q", len(records), records[0])
	}
	first := p.ix.rows[0]
	if records[1][1] != first.Gene1 || records[1][10] != "1" || records[1][11] != first.Name || records[1][12] != first.Sequence ||
		records[1][13] != p.ids[first.Index] {
		t.Fatalf("first row %q", records[1])
	}
}

func TestExploreContactExportSVGAndTSV(t *testing.T) {
	a, f, p, tt := openExplore(t)
	d := p.cm.data
	if d == nil {
		t.Fatal("no map")
	}
	name, svg := exportMenuClick(t, a, tt, "Map · SVG (vector)…")
	if !strings.HasSuffix(name, ".svg") || !strings.HasPrefix(name, "SUB_ZIKV") {
		t.Fatalf("name %q", name)
	}
	xmlWellFormed(t, svg)
	if n := strings.Count(svg, "<rect") - 4; n != len(d.count) {
		t.Fatalf("%d cells drawn of %d", n, len(d.count))
	}
	// Zoomed in or not, the TSV has every cell, as the web's contact-map.tsv:
	// the hybrids and the cluster support of each, whatever the measure.
	p.cm.cmap.SetView(&widgets.BinView{XStart: 0, XEnd: 2000, YStart: 0, YEnd: 2000})
	tt.Frame()
	before := f.count("analysis_contact_bins")
	_, text := exportMenuClick(t, a, tt, "Contact cells · TSV…")
	lines := strings.Split(text, "\n")
	if len(lines) != len(d.count)+2 || lines[0] != "x_start\tx_end\ty_start\ty_end\trecords\tsupport_count" || lines[len(lines)-1] != "" {
		t.Fatalf("%d lines for %d cells: %.200q", len(lines), len(d.count), text)
	}
	if want := fmt.Sprintf("%d\t%d\t", d.x[0], d.x[0]+d.bin-1); !strings.HasPrefix(lines[1], want) {
		t.Fatalf("first row %q, want %q…", lines[1], want)
	}
	// the map is of records: one more query, for the support on its bins
	sent := f.last("analysis_contact_bins")
	if f.count("analysis_contact_bins") != before+1 || sent["measure"] != "support" || sent["fixed_bin"] != true || sent["bin_size"] != float64(d.bin) {
		t.Fatalf("%d queries, last %v", f.count("analysis_contact_bins")-before, sent)
	}
}

// The web's contactToTsv on the same cells (HYB2 Web Lite, Node).
func TestContactTSVMatchesWeb(t *testing.T) {
	records := contactMeasure{total: 4, x: []int{25, 0, 0}, y: []int{50, 25, 0}, count: []int{1, 2, 3}}
	support := contactMeasure{total: 9, x: []int{0, 0, 25}, y: []int{0, 25, 50}, count: []int{5, 3, 1}}
	const prefix = "x_start\tx_end\ty_start\ty_end\trecords\tsupport_count\n0\t24\t0\t24\t3\t5\n0\t24\t25\t49\t2\t3\n"
	for _, tc := range []struct {
		name             string
		lengthX, lengthY int
		last             string
	}{
		{"unknown lengths", 0, 0, "25\t49\t50\t74\t1\t1"},
		{"different RNA ends", 31, 62, "25\t31\t50\t62\t1\t1"},
		{"only X known", 31, 0, "25\t31\t50\t74\t1\t1"},
		{"only Y known", 0, 62, "25\t49\t50\t62\t1\t1"},
		{"ends at bin boundaries", 50, 75, "25\t49\t50\t74\t1\t1"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := string(contactTSV(25, tc.lengthX, tc.lengthY, records, support)); got != prefix+tc.last+"\n" {
				t.Fatalf("got %q", got)
			}
		})
	}
}

func TestCompareExportTSVAndSVG(t *testing.T) {
	a, _ := openCS(t)
	tt := ui.NewTester(a.View, 1100, 1800)
	a.Navigate("compare", nil)
	csSettle(a, tt)
	name, text := exportClick(t, a, tt, "Export interactions TSV…")
	if name != "hyb2-differential-interactions.tsv" {
		t.Fatalf("name %q", name)
	}
	// the web's interactions.tsv: no comments, rows in the result's order,
	// numbers as JavaScript's String(number)
	lines := strings.Split(strings.TrimSuffix(text, "\n"), "\n")
	cp := a.PageFor("compare").(*comparePage)
	result := cp.cache[cp.selectedID]
	if len(lines) != 301 || lines[0] != "direction\tx\ty\tlog2FoldChange\tpadj\tbaseMean" {
		t.Fatalf("%d lines, header %q", len(lines), lines[0])
	}
	up := 0
	for i, r := range result.Interactions {
		if r.Direction == "up" {
			up++
		}
		want := strings.Join([]string{r.Direction, strconv.Itoa(r.X), strconv.Itoa(r.Y), jsNumber(*r.LFC), jsNumber(*r.Padj), jsNumber(*r.BaseMean)}, "\t")
		if lines[i+1] != want {
			t.Fatalf("line %d %q, want %q", i+1, lines[i+1], want)
		}
	}
	if up == 0 || up == len(result.Interactions) {
		t.Fatalf("%d up of %d", up, len(result.Interactions))
	}
	name, svg := exportClick(t, a, tt, "Download map SVG…")
	xmlWellFormed(t, svg)
	if n := strings.Count(svg, `fill-opacity=`); name != "hyb2-differential-map.svg" || n != 1500 ||
		!strings.Contains(svg, "Differential coverage map · AFR (2 merged) vs BRA (2 merged)") || !strings.Contains(svg, "−log10 padj (opacity); colour: direction") {
		t.Fatalf("%s: %d cells", name, n)
	}
}

func TestStructureExportArcsSVG(t *testing.T) {
	a, f := openCS(t)
	readB, listAB, _ := stFixtureB(t)
	f.structures[structB] = readB
	f.ops["list_structures"] = listAB
	tt := ui.NewTester(a.View, 1100, 2400) // tall: Results sits under the longer form
	a.Navigate("structure", map[string]any{"structureId": structA})
	csSettle(a, tt)
	p := a.PageFor("structure").(*structurePage)
	if p.view != "Folded" {
		t.Fatalf("one strand opens in the folded view, not %q", p.view)
	}
	p.view = "Arc"
	tt.Frame()
	name, svg := exportClick(t, a, tt, "Export SVG…")
	if name != "rna-secondary-structure-arcs.svg" {
		t.Fatalf("name %q", name)
	}
	xmlWellFormed(t, svg)
	if strings.Count(svg, "<path") != 1 || strings.Count(svg, "M") < 1055 || !strings.Contains(svg, "A · AFR_REP1 + AFR_REP2") {
		t.Fatalf("svg %.500s", svg)
	}
	// With B: arcs above and below, shared in grey.
	if err := tt.Click("Compare as B"); err != nil {
		t.Fatal(err)
	}
	csSettle(a, tt)
	name, svg = exportClick(t, a, tt, "Export SVG…")
	xmlWellFormed(t, svg)
	if !strings.Contains(name, "_vs_") || strings.Count(svg, "<path") != 3 || !strings.Contains(svg, "B · ZBRA_REP1 + ZBRA_REP2") {
		t.Fatalf("%s: %.600s", name, svg)
	}
}

func TestExploreViewpointAndRegionExports(t *testing.T) {
	a, f, p, tt := openExplore(t)
	tt.SetSize(1100, 1400)
	if err := tt.Click("Viewpoint"); err != nil {
		t.Fatal(err)
	}
	settle(a, tt)
	name, text := exportMenuClick(t, a, tt, "Coverage bins · TSV…")
	rows := tsvRecords(t, text)
	if !strings.HasSuffix(name, "_viewpoint.tsv") || !strings.HasPrefix(text, "start\tend\tmean_interaction_coverage\n") ||
		len(rows) != p.vp.profile.Len()+1 {
		t.Fatalf("%s: %d rows, first %q", name, len(rows), rows[0])
	}
	// Exported coverage is numeric data, not the rounded chart readout.
	values := []float64{0.00002, 2.0 / 30000, 0}
	p.vp.profile.Set([]int{1, 100001, 200001}, []int{100000, 200000, 300000}, values)
	_, text = exportMenuClick(t, a, tt, "Coverage bins · TSV…")
	rows = tsvRecords(t, text)
	if len(rows) != len(values)+1 {
		t.Fatalf("coverage rows: %q", rows)
	}
	for i, want := range values {
		if got, err := strconv.ParseFloat(rows[i+1][2], 64); err != nil || got != want {
			t.Errorf("coverage bin %d = %q, want %g", i, rows[i+1][2], want)
		}
	}

	p.exploreRegion(3000, 3600)
	settle(a, tt)
	name, text = exportMenuClick(t, a, tt, "Profile · TSV…")
	if rows = tsvRecords(t, text); !strings.HasSuffix(name, "_profile.tsv") || rows[0][2] != "cluster_support" || len(rows) != p.rg.profile.Len()+1 {
		t.Fatalf("%s: %q", name, rows[:1])
	}
	name, text = exportMenuClick(t, a, tt, "Strongest interactions · TSV…")
	if rows = tsvRecords(t, text); !strings.HasSuffix(name, "_interactions.tsv") || len(rows) != 26 || rows[0][7] != "hybrids" {
		t.Fatalf("%s: %d rows %q", name, len(rows), rows[:1])
	}
	// The reference holds the RNA: FASTA as the web writes it.
	seq := strings.Repeat("ACGU", 3000)
	f.ops["read_reference_sequence"] = map[string]any{"ok": true, "sequence": seq}
	name, text = exportMenuClick(t, a, tt, "Sequence · FASTA…")
	want := ">" + zikvGene + ":3000-3600\n" + seq[2999:3600] + "\n"
	if name != exportName(".fasta", zikvGene+"_3000-3600") || text != want {
		t.Fatalf("%s:\n%q", name, text[:min(len(text), 120)])
	}
}

func TestCompareQuickViewExportTSV(t *testing.T) {
	a, _ := openCS(t)
	tt := ui.NewTester(a.View, 1100, 1400)
	a.Navigate("compare", nil)
	csSettle(a, tt)
	if err := tt.Click("Quick view"); err != nil {
		t.Fatal(err)
	}
	csSettle(a, tt)
	p := a.PageFor("compare").(*comparePage)
	name, text := exportClick(t, a, tt, "Export TSV…")
	rows := tsvRecords(t, text)
	if !strings.HasSuffix(name, "_quick.tsv") || len(rows) != len(p.quickRows())+1 || rows[0][6] != "log2_effect" {
		t.Fatalf("%s: %d rows %q", name, len(rows), rows[:1])
	}
	// arm order, bins of the quick view's size
	for i := 2; i < len(rows); i++ {
		x0, _ := strconv.Atoi(rows[i-1][0])
		x1, _ := strconv.Atoi(rows[i][0])
		end, _ := strconv.Atoi(rows[i][1])
		if x1 < x0 || end != x1+p.quick.data.BinSize-1 {
			t.Fatalf("row %d: %q after %q", i, rows[i], rows[i-1])
		}
	}
}

func TestStructureExportCTPairsAndReport(t *testing.T) {
	a, _ := openCS(t)
	tt := ui.NewTester(a.View, 1100, 1400)
	a.Navigate("structure", map[string]any{"structureId": structA})
	csSettle(a, tt)
	p := a.PageFor("structure").(*structurePage)
	res := p.cache[structA]
	r := res.Records[0]
	pairs := stRecordPairs(r)

	name, ct := exportClick(t, a, tt, "Save .ct")
	lines := strings.Split(strings.TrimSuffix(ct, "\n"), "\n")
	if name != "rna-secondary-structure.ct" || len(lines) != len(r.Sequence)+1 || !strings.HasPrefix(lines[0], strconv.Itoa(len(r.Sequence))+" ENERGY = ") {
		t.Fatalf("%s: %d lines, header %q", name, len(lines), lines[0])
	}
	// every pair is listed from both ends; the last column is the position
	// in the window, as the web's
	partners := 0
	for _, line := range lines[1:] {
		f := strings.Split(line, "\t")
		pos, _ := strconv.Atoi(f[0])
		partner, _ := strconv.Atoi(f[4])
		natural, _ := strconv.Atoi(f[5])
		if natural != pos || f[1] != string(r.Sequence[pos-1]) {
			t.Fatalf("row %q", line)
		}
		if partner > 0 {
			partners++
		}
	}
	if partners != 2*len(pairs) {
		t.Fatalf("%d partner entries for %d pairs", partners, len(pairs))
	}

	name, text := exportClick(t, a, tt, "Pairs TSV…")
	rows := tsvRecords(t, text)
	if name != "rna-secondary-structure-pairs.tsv" || len(rows) != len(pairs)+1 || strings.Join(rows[0], ",") != strings.Join(stPairsHeader, ",") ||
		strings.HasPrefix(text, "#") {
		t.Fatalf("%s: %d rows for %d pairs, header %q", name, len(rows), len(pairs), rows[0])
	}
	last := 0
	for _, row := range rows[1:] {
		left, _ := strconv.Atoi(row[0])
		if row[4] != row[1]+"–"+row[3] || row[5] != "no" || row[6] != "" || row[7] != "" || row[8] != "log1p_hyb_bonus" ||
			(row[10] != "primary" && !strings.HasPrefix(row[10], "pseudoknot-")) || row[12] != "CPLfold" || left < last {
			t.Fatalf("row %q", row)
		}
		last = left
	}

	name, text = exportClick(t, a, tt, "Report JSON…")
	var report map[string]any
	if err := json.Unmarshal([]byte(text), &report); err != nil {
		t.Fatal(err)
	}
	windows := report["windows"].([]any)
	if name != "rna-secondary-structure-report.json" || report["structure_id"] != structA || len(windows) != len(res.Records) ||
		windows[0].(map[string]any)["base_pairs"] != float64(len(pairs)) {
		t.Fatalf("%s: %.400s", name, text)
	}
	// the web's sections: the pair list, the selected candidate, the inputs, the view
	prediction, _ := report["prediction"].(map[string]any)
	visualization, _ := report["visualization"].(map[string]any)
	if list, _ := prediction["pairs"].([]any); len(list) != len(pairs) || prediction["selectedCandidateIndex"] != 0.0 ||
		visualization["viewMode"] != strings.ToLower(p.view) || report["sourceHyb"] == nil {
		t.Fatalf("web sections: %v %v %v", prediction["selectedCandidateIndex"], visualization, report["sourceHyb"])
	}
}

func TestStructureOtherViews(t *testing.T) {
	a, f := openCS(t)
	tt := ui.NewTester(a.View, 1100, 1600)
	a.Navigate("structure", map[string]any{"structureId": structA})
	csSettle(a, tt)
	p := a.PageFor("structure").(*structurePage)
	res := p.cache[structA]
	pairs, _, start, length, _ := stViewData(res, p.record)
	if len(pairs) == 0 || start < 1 || length < 1 {
		t.Fatalf("view data: %d pairs from %d over %d", len(pairs), start, length)
	}
	for _, view := range []string{"Circular", "Radial", "Matrix"} {
		p.view = view
		tt.Frame()
		if _, ok := tt.Find(view + " view of the base pairs"); !ok {
			t.Fatalf("%s: %q", view, tt.Texts())
		}
		snapshot(t, tt, "structure-"+strings.ToLower(view))
		name, svg := exportClick(t, a, tt, "Export SVG…")
		xmlWellFormed(t, svg)
		if name != "rna-secondary-structure-"+strings.ToLower(view)+".svg" || !strings.Contains(svg, strings.ToLower(view)+" view") {
			t.Fatalf("%s: %.300s", name, svg)
		}
		want := map[string]string{"Circular": "<line", "Radial": "<path", "Matrix": "<circle"}[view]
		if strings.Count(svg, want) < len(pairs) {
			t.Fatalf("%s: %d %s for %d pairs", view, strings.Count(svg, want), want, len(pairs))
		}
	}
	// Folded: one window, laid out by structure_layout
	p.view = "Folded"
	if len(res.Records) > 1 {
		tt.Frame()
		if !tt.HasText("The folded view draws one window: choose it above.") {
			t.Fatalf("texts %q", tt.Texts())
		}
		r := res.Records[0]
		p.record = fmt.Sprintf("%d-%d", r.WindowStart, r.WindowEnd)
		_, _, _, length, _ = stViewData(res, p.record)
	}
	xs, ys := make([]any, length), make([]any, length)
	for i := range xs {
		angle := 2 * math.Pi * float64(i) / float64(length)
		xs[i], ys[i] = 1000*math.Cos(angle), 1000*math.Sin(angle)
	}
	f.ops["structure_layout"] = core.Obj{"ok": true, "x": xs, "y": ys}
	p.layouts = map[string]stLayout{} // asked before the fake could answer
	tt.Frame()
	waitFlush(a)
	tt.Frame()
	if _, ok := tt.Find("Folded view of the base pairs"); !ok {
		t.Fatalf("folded: %q", tt.Texts())
	}
	snapshot(t, tt, "structure-folded")
	_, svg := exportClick(t, a, tt, "Export SVG…")
	xmlWellFormed(t, svg)
	if strings.Count(svg, "<line") < length-1 {
		t.Fatalf("folded svg has %d lines for %d nt", strings.Count(svg, "<line"), length)
	}
	// B shows the arc comparison only
	p.view = "Arc"
	tt.Frame()
}

func TestNestedDBN(t *testing.T) {
	pairs := []widgets.LayeredPair{{I: 11, J: 20, Layer: 0}, {I: 12, J: 19, Layer: 0}, {I: 14, J: 25, Layer: 1}}
	if got := stNestedDBN(pairs, 10, 16); got != ".((......))....." {
		t.Fatalf("dbn %q", got)
	}
}

// The web's basePairTsv, dotBracketFile, ctFile (structure-ui.js) and
// plotVarna (structure-editor.js), run in Node, on the same structures.
func TestStructureExportsMatchWeb(t *testing.T) {
	f := func(v float64) *float64 { return &v }
	seq := "GGGAAACCCAGCAAGCU"
	zero := math.Copysign(0, -1)
	cpl := structureRecord{WindowStart: 1, WindowEnd: 17, Sequence: seq, DBN: "(((...)))[[..]]..", Energy: &zero,
		Pairs: [][2]int{{3, 7}, {2, 8}, {1, 9}, {11, 14}, {10, 15}},
		Bonus: []*float64{f(1.0986122886681098), f(0), f(0.6931471805599453), f(0), f(2.5e-7)}}
	recs := []structureRecord{cpl}
	if got := string(webTSV(append([][]string{stPairsHeader}, stPairsRows(recs, "CPLfold", nil, true)...))); got != "left_position\tleft_base\tright_position\tright_base\tpair_type\thard_constraint\trna_cofold_evidence\tmfe_kcal_per_mol\tevidence_kind\tevidence_support\tpair_layer\tselected_energy_kcal_per_mol\tengine\n1\tG\t9\tC\tG–C\tno\t\t\tlog1p_hyb_bonus\t0.6931471805599453\tprimary\t0.00\tCPLfold\n2\tG\t8\tC\tG–C\tno\t\t\tlog1p_hyb_bonus\t0\tprimary\t0.00\tCPLfold\n3\tG\t7\tC\tG–C\tno\t\t\tlog1p_hyb_bonus\t1.0986122886681098\tprimary\t0.00\tCPLfold\n10\tA\t15\tG\tA–G\tno\t\t\tlog1p_hyb_bonus\t2.5e-7\tpseudoknot-1\t0.00\tCPLfold\n11\tG\t14\tA\tG–A\tno\t\t\tlog1p_hyb_bonus\t0\tpseudoknot-1\t0.00\tCPLfold\n" {
		t.Errorf("CPLfold pairs:\n%s", got)
	}
	if got := stDBNText("G", recs); got != ">G:1-17\nGGGAAACCCAGCAAGCU\n(((...)))[[..]].. (0.00)\n" {
		t.Errorf("CPLfold dbn %q", got)
	}
	if got := stCTText("G", recs); got != "17 ENERGY = 0.00 G:1-17\n1\tG\t0\t2\t9\t1\n2\tG\t1\t3\t8\t2\n3\tG\t2\t4\t7\t3\n4\tA\t3\t5\t0\t4\n5\tA\t4\t6\t0\t5\n6\tA\t5\t7\t0\t6\n7\tC\t6\t8\t3\t7\n8\tC\t7\t9\t2\t8\n9\tC\t8\t10\t1\t9\n10\tA\t9\t11\t15\t10\n11\tG\t10\t12\t14\t11\n12\tC\t11\t13\t0\t12\n13\tA\t12\t14\t0\t13\n14\tA\t13\t15\t11\t14\n15\tG\t14\t16\t10\t15\n16\tC\t15\t17\t0\t16\n17\tU\t16\t0\t0\t17\n" {
		t.Errorf("CPLfold ct %q", got)
	}
	if got := stBPSEQText("G", recs); got != "# G:1-17; energy 0.00\n1 G 9\n2 G 8\n3 G 7\n4 A 0\n5 A 0\n6 A 0\n7 C 3\n8 C 2\n9 C 1\n10 A 15\n11 G 14\n12 C 0\n13 A 0\n14 A 11\n15 G 10\n16 C 0\n17 U 0\n" {
		t.Errorf("CPLfold bpseq %q", got)
	}
	// the VARNA command (plotVarna, structure-editor.js): without chimera
	// counts, plot_VARNA on the CT alone
	var g structureResult
	g.Meta.GeneID = "G"
	if got := stVARNAText(&g, recs); !strings.Contains(got, "cat >hyb2-structure.ct <<'EOF'\n"+stCTText("G", recs)+"EOF\n") ||
		strings.Contains(got, "colorMap") || !strings.HasSuffix(got, "  -title 'G:1-17' -spaceBetweenBases 0.6 -o hyb2-structure.svg\n") {
		t.Errorf("CPLfold varna %q", got)
	}
	// with COMRADES counts 5 and 0 at the two pairs, the web's script for
	// the same structure (verify-structure-editor.cjs): log2 6 = 2.58
	var cm structureResult
	cm.Meta.Engine, cm.Meta.GeneID = "COMRADES(ViennaRNA)", "U2"
	u2 := structureRecord{WindowStart: 1, WindowEnd: 6, Sequence: "GGAACC", DBN: "((..))", Pairs: [][2]int{{1, 6}, {2, 5}}, Bonus: []*float64{f(5), f(0)}}
	web := "#!/bin/sh\n" +
		"# VARNA command from HYB2: the original hyb2's plot_VARNA. Run it in a folder with VARNA.jar\n" +
		"# (VARNA 3.9, GPL: github.com/yannponty/VARNA) or with VARNA_JAR set to its path; it needs Java 8\n" +
		"# or later. Each java line writes the SVG named by -o; without -o, VARNA opens its window instead.\n" +
		"# Bases are coloured by log2(C_ij + 1), C_ij the chimeras supporting the pair each forms.\n" +
		"set -e\ncat >hyb2-structure.ct <<'EOF'\n" +
		"6 ENERGY = NA U2:1-6\n1\tG\t0\t2\t6\t1\n2\tG\t1\t3\t5\t2\n3\tA\t2\t4\t0\t3\n4\tA\t3\t5\t0\t4\n5\tC\t4\t6\t2\t5\n6\tC\t5\t0\t1\t6\n" +
		"EOF\ncat >hyb2-structure.log2scores.txt <<'EOF'\n2.58\n0\n0\n0\n0\n2.58\nEOF\n" +
		"java -cp \"${VARNA_JAR:-VARNA.jar}\" fr.orsay.lri.varna.applications.VARNAcmd -i hyb2-structure.ct -bpStyle simple \\\n" +
		"  -colorMap hyb2-structure.log2scores.txt -colorMapMin 0 -colorMapMax 2.58 \\\n" +
		"  -colorMapStyle '0:#FFFFFF,0.52:#4747FF,1.42:#1CFF47,1.68:#FFFF47,2.32:#FF4747,2.58:#B64747' \\\n" +
		"  -title 'U2:1-6' -spaceBetweenBases 0.6 -o hyb2-structure.svg\n"
	if got := stVARNAText(&cm, []structureRecord{u2}); got != web {
		t.Errorf("COMRADES varna:\n%s", got)
	}
	// two windows shown: a block for each, numbered as VARNAcmd numbers its SVGs
	if got := stVARNAText(&cm, []structureRecord{u2, u2}); strings.Count(got, "set -e\n") != 1 ||
		!strings.Contains(got, "-o hyb2-structure-1.svg\ncat >hyb2-structure-2.ct <<'EOF'\n") || !strings.HasSuffix(got, "-o hyb2-structure-2.svg\n") {
		t.Errorf("two windows %q", got)
	}
	// plain ViennaRNA MFE: no HYB evidence, even when a stored bonus is 0
	energy := -1.005
	vienna := structureRecord{WindowStart: 1, WindowEnd: 17, Sequence: seq, DBN: "(((...)))........", Energy: &energy,
		Pairs: [][2]int{{3, 7}, {2, 8}, {1, 9}}, Bonus: []*float64{f(0), f(0), f(0)}}
	recs = []structureRecord{vienna}
	if got := string(webTSV(append([][]string{stPairsHeader}, stPairsRows(recs, "ViennaRNA", nil, false)...))); got != "left_position\tleft_base\tright_position\tright_base\tpair_type\thard_constraint\trna_cofold_evidence\tmfe_kcal_per_mol\tevidence_kind\tevidence_support\tpair_layer\tselected_energy_kcal_per_mol\tengine\n1\tG\t9\tC\tG–C\tno\t0\t-1.00\tnone\t0\tnested\t-1.00\tViennaRNA\n2\tG\t8\tC\tG–C\tno\t0\t-1.00\tnone\t0\tnested\t-1.00\tViennaRNA\n3\tG\t7\tC\tG–C\tno\t0\t-1.00\tnone\t0\tnested\t-1.00\tViennaRNA\n" {
		t.Errorf("ViennaRNA pairs:\n%s", got)
	}
	if got := stDBNText("G", recs); got != ">G:1-17\nGGGAAACCCAGCAAGCU\n(((...)))........ (-1.00)\n" {
		t.Errorf("ViennaRNA dbn %q", got)
	}
}

// The web's region FASTA (parseFasta + extractReference, Node) for a region
// that ends past the sequence: the FASTA id, capitals, no whitespace, the
// end clamped, DNA T exported as RNA U.
func TestRegionFASTAMatchesWeb(t *testing.T) {
	got, err := regionFASTA("ZIKV", "KX377335.1 Zika virus strain", "acgt acguACGtAC", 5, 40)
	if err != nil || got != ">KX377335.1:5-14\nACGUACGUAC\n" {
		t.Fatalf("%q %v", got, err)
	}
	if got, _ := regionFASTA("ZIKV", "", "ACGU", 1, 2); got != ">ZIKV:1-2\nAC\n" {
		t.Fatalf("no header: %q", got)
	}
	if _, err := regionFASTA("ZIKV", "", "ACGU", 5, 9); err == nil {
		t.Fatal("a region past the sequence's end has no sequence")
	}
}
