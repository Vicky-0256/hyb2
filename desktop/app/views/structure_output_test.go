package views

import (
	"testing"

	"github.com/egoist/mygo/ui"
)

// The structure's output, as the web's: one button copies each window's
// header (dG, Cij sum, COMRADES score), sequence and dot-bracket; the
// base-pair list gives each pair's Cij, 0 for a pair no chimera supports,
// and copies or saves as TSV. A result without counts says so.
func TestStructureOutput(t *testing.T) {
	a, f := openCS(t)
	// a 9-nt window at start: (((...))) on GGGAAACCC, each pair's bonus given
	window := func(start int, bonus ...any) map[string]any {
		return map[string]any{"window_start": start, "window_end": start + 8, "sequence": "GGGAAACCC", "dbn": "(((...)))", "energy": -1.5,
			"pairs": []any{[]any{start, start + 8}, []any{start + 1, start + 7}, []any{start + 2, start + 6}}, "bonus": bonus}
	}
	// a CPLfold window whose candidate holds its pairs' raw counts
	scored := func(start, score int, counts ...any) map[string]any {
		r := window(start, 0.9, 0.0, 0.4)
		r["selected_candidate"], r["candidates"] = 0, []any{map[string]any{"rank": 0, "type": "phase1", "topology": "nested", "energy": -1.5,
			"structure": "(((...)))", "pairs": 3, "support_kernel": "duplex", "comradesScore": score, "comradesPairCounts": counts}}
		return r
	}
	cpl := fixture(t, "structure_read.json")
	cpl["records"] = []any{scored(101, 10, 3, 0, 2), scored(201, 6, 1, 1, 1)}
	evidence := cpl["meta"].(map[string]any)["records"].([]any)[0].(map[string]any)["evidence"].(map[string]any)
	evidence["supportKernel"], evidence["cij"] = "duplex", map[string]any{"supportedPairs": 2, "observations": 5, "maximumCount": 3,
		"preview": []any{map[string]any{"one": 1, "two": 9, "count": 3}, map[string]any{"one": 3, "two": 7, "count": 2}}}
	f.structures[structA] = cpl
	tt := ui.NewTester(a.View, 1100, 3000)
	a.Navigate("structure", map[string]any{"structureId": structA})
	csSettle(a, tt)
	const gene = ">ZIKV_African_KX377335-1_virusRNA:"

	// One window: its header over the alignment, each pair's Cij in the list.
	mustClick(t, tt, "Base-pair list (6)")
	mustClick(t, tt, "All windows")
	mustClick(t, tt, "Window 101-109")
	csSettle(a, tt)
	mustHave(t, tt, gene+"101-109  dG -1.50 kcal/mol  Cij sum 5  COMRADES score 10", "Cij is the number of chimeras supporting a base pair; Cij sum counts it once per pair",
		"Each pair's i, j and Cij, tab-separated.", "109 C | primary · Cij 3 · HYB bonus 0.9000", "108 C | primary · Cij 0 · HYB bonus 0.0000")
	tt.SetSize(1100, 1100)
	tt.Scroll(700, 500, 0, 4000)
	tt.Frame()
	snapshot(t, tt, "structure-output")
	tt.SetSize(1100, 3000)
	tt.Scroll(700, 500, 0, -4000)
	tt.Frame()
	mustClick(t, tt, "Copy pair list")
	if got := tt.Clipboard(); got != "i\tj\tCij\n101\t109\t3\n102\t108\t0\n103\t107\t2\n" {
		t.Fatalf("pair list %q", got)
	}

	// All windows: a block per window; the pair list leads with the window.
	mustClick(t, tt, "Window 101-109")
	mustClick(t, tt, "All windows")
	csSettle(a, tt)
	mustClick(t, tt, "Copy sequence and dot-bracket")
	if got := tt.Clipboard(); got != gene+"101-109  dG -1.50 kcal/mol  Cij sum 5  COMRADES score 10\nGGGAAACCC\n(((...)))\n"+
		gene+"201-209  dG -1.50 kcal/mol  Cij sum 3  COMRADES score 6\nGGGAAACCC\n(((...)))\n" {
		t.Fatalf("output %q", got)
	}
	name, text := exportClick(t, a, tt, "Pair list TSV…")
	if name != "rna-secondary-structure-pair-cij.tsv" || text != "window\ti\tj\tCij\n"+
		"101-109\t101\t109\t3\n101-109\t102\t108\t0\n101-109\t103\t107\t2\n201-209\t201\t209\t1\n201-209\t202\t208\t1\n201-209\t203\t207\t1\n" {
		t.Fatalf("pair list %s: %q", name, text)
	}

	// A COMRADES fold: each pair's evidence count is its Cij.
	cm := fixture(t, "structure_read.json")
	cm["records"] = []any{window(101, 3.0, 0.0, 2.0)}
	meta := cm["meta"].(map[string]any)
	meta["engine"], meta["records"] = "COMRADES(ViennaRNA)", []any{map[string]any{"comrades": map[string]any{
		"evidence": map[string]any{"comradesScore": 10, "matchedEvidencePairs": 2}}}}
	f.structures[structB] = cm
	a.Navigate("structure", map[string]any{"structureId": structB})
	csSettle(a, tt)
	mustHave(t, tt, gene+"101-109  dG -1.50 kcal/mol  Cij sum 5  COMRADES score 10", "109 C | MFE pair · Cij 3", "108 C | MFE pair · Cij 0")

	// A CPLfold result from before the counts were recorded.
	old := fixture(t, "structure_read.json")
	old["records"] = []any{window(101, 0.9, 0.0, 0.4)}
	f.structures["structure-old"] = old
	a.Navigate("structure", map[string]any{"structureId": "structure-old"})
	csSettle(a, tt)
	mustHave(t, tt, gene+"101-109  dG -1.50 kcal/mol", "Cij was not recorded for this prediction. Run it again to see each pair's Cij.",
		"Each pair's i and j, tab-separated.")
	if tt.HasText("Cij sum") {
		t.Fatalf("a Cij sum without counts: %q", tt.Texts())
	}
	mustClick(t, tt, "Copy pair list")
	if got := tt.Clipboard(); got != "i\tj\n101\t109\n102\t108\n103\t107\n" {
		t.Fatalf("pair list without counts %q", got)
	}
}
