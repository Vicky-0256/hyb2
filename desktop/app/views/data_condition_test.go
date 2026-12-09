package views

import (
	"testing"

	"github.com/egoist/mygo/ui"

	"hyb2desktop/core"
)

// conditionTextCount counts the texts of the last frame that are exactly s.
func conditionTextCount(tt *ui.Tester, s string) int {
	n := 0
	for _, text := range tt.Texts() {
		if text == s {
			n++
		}
	}
	return n
}

// A file whose name gives no condition is marked in the folder review; its
// condition is picked among the project's and the other rows' conditions,
// or typed (Enter keeps a new name), Set for all fills the rows still
// without one, and Import sends what was chosen.
func TestDataFolderChooseCondition(t *testing.T) {
	a, f := dataOpen(t, "list_samples.json")
	scan := fixture(t, "data_folder_scan.json")
	for i, name := range []string{"mock", "control", "heat", "cold"} {
		row := scan["samples"].([]any)[i].(map[string]any)
		row["path"], row["name"], row["condition"], row["replicate"], row["notes"] =
			"/data/zika_files/"+name+".fastq.gz", name, nil, nil, []any{}
	}
	f.ops["scan_data_folder"] = scan
	f.ops["import_sample_rows"] = core.Obj{"ok": true, "samples": []any{1}, "skipped": []any{}}
	old := PickFolder
	PickFolder = func(string) string { return "/data/zika_files" }
	t.Cleanup(func() { PickFolder = old })
	tt := ui.NewTester(a.View, 1280, 820)
	dataClick(t, tt, a, "Import data folder…")
	dataExpect(t, tt, "4 samples have no condition: they join no replicate group until you set one.", "Set for all 4")
	if n := conditionTextCount(tt, "⚠ "+dataNoConditionNote); n != 4 {
		t.Fatalf("%d rows say they have no condition: %q", n, tt.Texts())
	}
	snapshot(t, tt, "data-folder-no-condition")

	// The picker offers the project's conditions and the other rows'.
	known := []string{"AFR", "BRA", "Livefire", "SUB", "ZAFR", "ZBRA", "ZILM", "ZSIN"}
	before := map[string]int{}
	for _, name := range known {
		before[name] = conditionTextCount(tt, name)
	}
	dataClick(t, tt, a, "Condition for mock.fastq.gz")
	for _, name := range known {
		if conditionTextCount(tt, name) != before[name]+1 {
			t.Fatalf("the picker does not offer %s: %q", name, tt.Texts())
		}
	}
	snapshot(t, tt, "data-folder-condition-picker")
	tt.SetDark(true)
	tt.Frame()
	snapshot(t, tt, "data-folder-condition-picker-dark")
	tt.SetDark(false)
	dataClick(t, tt, a, "ZSIN")
	d := &a.pages["data"].(*dataPage).folder
	if d.rows[0].condition != "ZSIN" || conditionTextCount(tt, "⚠ "+dataNoConditionNote) != 3 {
		t.Fatalf("picked %q: %q", d.rows[0].condition, tt.Texts())
	}
	// The caret is after the name picked: typing goes on from there.
	tt.Type(" late")
	tt.Key(0, ui.KeyEscape)
	if d.rows[0].condition != "ZSIN late" {
		t.Fatalf("typed after the pick: %q", d.rows[0].condition)
	}

	// Typed: Enter keeps the new name, not Livefire, which it starts.
	dataClick(t, tt, a, "Condition for control.fastq.gz")
	tt.Type("Live")
	dataExpect(t, tt, `New condition "Live"`, "Livefire")
	tt.Key(0, ui.KeyEnter)
	if d.rows[1].condition != "Live" || tt.HasText(`New condition "Live"`) {
		t.Fatalf("typed %q: %q", d.rows[1].condition, tt.Texts())
	}

	// Set for all: the rows still without a condition get the one given.
	dataExpect(t, tt, "2 samples have no condition: they join no replicate group until you set one.")
	dataClick(t, tt, a, "Condition for the samples without one")
	tt.Type("heat shock")
	dataClick(t, tt, a, "Set for all 2")
	if tt.HasText("no condition") {
		t.Fatalf("rows left without a condition: %q", tt.Texts())
	}
	dataClick(t, tt, a, "Import 14 samples")
	calls := f.callsOf("import_sample_rows")
	if len(calls) != 1 {
		t.Fatalf("import calls %v", calls)
	}
	rows := calls[0]["rows"].([]core.Obj)
	for i, want := range []string{"ZSIN late", "Live", "heat shock", "heat shock", "Livefire"} {
		if rows[i]["condition"] != want {
			t.Fatalf("row %d: %v, want condition %s", i, rows[i], want)
		}
	}
}

// A sample without a condition offers one in its row (the edit dialog,
// whose condition field lists the project's conditions); Set condition
// gives the samples without one, or the selected ones, one condition, an
// update_sample each, and a sample whose update fails stays listed.
func TestDataSetCondition(t *testing.T) {
	a, f := dataOpen(t, "list_samples.json")
	listed := f.ops["list_samples"]
	samples := listed["samples"].([]any)
	samples[0].(map[string]any)["condition"] = nil          // SUB_REP1
	samples[1].(map[string]any)["condition"] = nil          // SUB_REP2
	listed["conditions"] = listed["conditions"].([]any)[1:] // AFR, BRA
	a.RefreshProject()
	waitFlush(a)
	tt := ui.NewTester(a.View, 1100, 720)
	tt.Frame()
	if n := conditionTextCount(tt, "Set condition…"); n != 2 {
		t.Fatalf("%d Set condition links: %q", n, tt.Texts())
	}
	dataExpect(t, tt, "Set condition (2)…")
	snapshot(t, tt, "data-set-condition")

	// The link opens the edit dialog; Down in its condition field lists
	// the project's conditions, and Enter takes the first.
	dataClick(t, tt, a, "Set condition…")
	dataExpect(t, tt, "Sample SUB_REP1")
	afr, bra := conditionTextCount(tt, "AFR"), conditionTextCount(tt, "BRA")
	tt.Key(0, ui.KeyTab) // from the name to the condition
	tt.Key(0, ui.KeyDown)
	if conditionTextCount(tt, "AFR") != afr+1 || conditionTextCount(tt, "BRA") != bra+1 {
		t.Fatalf("the edit dialog's picker: %q", tt.Texts())
	}
	tt.Key(0, ui.KeyEnter)
	dataClick(t, tt, a, "Save")
	calls := f.callsOf("update_sample")
	if len(calls) != 1 || calls[0]["sample_id"] != "SUB_REP1" || calls[0]["changes"].(core.Obj)["condition"] != "AFR" {
		t.Fatalf("update_sample calls %v", calls)
	}

	// Set condition (2)… is for the two samples without one.
	dataClick(t, tt, a, "Set condition (2)…")
	dataExpect(t, tt, "Set the condition of 2 samples", "SUB_REP1, SUB_REP2")
	dataClick(t, tt, a, "Condition of the samples")
	snapshot(t, tt, "data-set-condition-dialog")
	tt.Type("mock")
	tt.Key(0, ui.KeyEnter)
	f.updateErrors["SUB_REP2"] = "manifest is locked"
	dataClick(t, tt, a, "Set condition")
	calls = f.callsOf("update_sample")[1:]
	if len(calls) != 2 {
		t.Fatalf("update_sample calls %v", calls)
	}
	for i, id := range []string{"SUB_REP1", "SUB_REP2"} {
		changes := calls[i]["changes"].(core.Obj)
		if calls[i]["sample_id"] != id || changes["condition"] != "mock" || len(changes) != 1 {
			t.Fatalf("call %d: %v", i, calls[i])
		}
	}
	dataExpect(t, tt, "Set the condition of SUB_REP1. Could not set it for SUB_REP2: manifest is locked",
		"Set the condition of 1 sample")

	// With samples selected, it is for them.
	a.pages["data"].(*dataPage).setCond.open = false
	tt.Frame()
	dataClick(t, tt, a, "Select AFR_REP1")
	dataExpect(t, tt, "Set condition (1)…")
	dataClick(t, tt, a, "Set condition (1)…")
	dataExpect(t, tt, "Set the condition of 1 sample", "AFR_REP1")
}
