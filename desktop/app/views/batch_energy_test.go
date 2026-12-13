package views

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"testing"

	"hyb2desktop/core"
)

func TestBatchEnergyStartsTaskAndSavesOutputs(t *testing.T) {
	a, f, p, tt := openExplore(t)
	tt.SetFocused(true)
	a.Navigate("explore", map[string]any{"tab": "energies"})
	settle(a, tt)
	if p.tab != tabEnergies {
		t.Fatalf("tab %d", p.tab)
	}
	// only imported .hyb samples are offered; the fixture's were run through the pipeline
	if !tt.HasText(batchNoImports) || tt.HasText("Calculate binding energies") {
		t.Fatalf("pipeline samples offered: %q", tt.Texts())
	}
	snapshot(t, tt, "explore-energies-no-imports")
	importedHyb(a)
	tt.Frame()
	for _, text := range []string{"HYB binding energies", "Sample", "Engine", "Records", "RNAduplex (ViennaRNA), intermolecular pairs only", "Calculate binding energies"} {
		if !tt.HasText(text) {
			t.Fatalf("binding energies lack %q: %q", text, tt.Texts())
		}
	}
	snapshot(t, tt, "explore-energies")

	// The engine picker exposes only the two ViennaRNA models.
	before := len(tt.Texts())
	if err := tt.Click("RNAduplex (ViennaRNA), intermolecular pairs only"); err != nil {
		t.Fatal(err)
	}
	tt.Frame()
	if len(tt.Texts()) != before+2 || !tt.HasText("RNAcofold (ViennaRNA), including arm-internal pairs") || tt.HasText("CPLcofold") {
		t.Fatalf("engine choices: %q", tt.Texts())
	}
	snapshot(t, tt, "explore-energies-engines")
	if err := tt.Click("RNAduplex (ViennaRNA), intermolecular pairs only"); err != nil {
		t.Fatal(err)
	}
	// RNAduplex on the rows matching the Interactions filters.
	p.be.records = batchRecordLabels[1]
	p.ix.applied.minReads = 3
	tt.Frame()
	if !tt.HasText("Records: ≥ 3 reads.") {
		t.Fatalf("filters not described: %q", tt.Texts())
	}
	snapshot(t, tt, "explore-energies-rnaduplex")
	if err := tt.Click("Calculate binding energies"); err != nil {
		t.Fatal(err)
	}
	settle(a, tt)
	f.fakeBackend.mu.Lock()
	started := append([]core.TaskStartRequest(nil), f.started...)
	f.fakeBackend.mu.Unlock()
	if len(started) != 1 {
		t.Fatalf("started %d tasks", len(started))
	}
	req := started[0]
	params, _ := json.Marshal(req.Parameters)
	if req.Kind != "batch_energy" || req.SampleID == nil || *req.SampleID != p.ids[0] ||
		string(params) != `{"engine":"rnaduplex","filters":{"min_reads":3},"records":"filtered"}` {
		t.Fatalf("request %+v %s", req, params)
	}
	// the running task shows with Cancel, and a second run waits for it
	if !tt.HasText("Cancel") || a.TaskLabel(a.TaskList()[0]) != "Binding energies · "+a.Project.Sample(p.ids[0]).Label()+" · rnaduplex" {
		t.Fatalf("running task: %q", tt.Texts())
	}

	// a finished task offers its files
	dir := t.TempDir()
	hyb := filepath.Join(dir, "energies.hyb")
	zipPath := filepath.Join(dir, "hyb2-energies-rnaduplex.zip")
	cijPath := filepath.Join(dir, "cij.tsv")
	cijText := "reference_i\tposition_i\treference_j\tposition_j\tCij\nA\t9\tB\t27\t2\n"
	_ = os.WriteFile(hyb, []byte("1_1\tACGU\t-7.10\tA\n"), 0o644)
	_ = os.WriteFile(zipPath, []byte("PK"), 0o644)
	_ = os.WriteFile(cijPath, []byte(cijText), 0o644)
	data := map[string]any{"message": "1 energies updated with ViennaRNA RNAduplex in 2 s; 0 valid rows unchanged.",
		"outputs": map[string]string{"hyb": hyb, "zip": zipPath, "cij": cijPath},
		"summary": map[string]any{"engine": "rnaduplex", "engine_name": "ViennaRNA RNAduplex", "records": "filtered", "updated": 1},
		"cij": map[string]any{"evaluatedRecords": 2, "recordsWithPairs": 2, "supportedPairs": 1, "observations": 2, "maximumCount": 2,
			"preview": []map[string]any{{"referenceI": "A", "positionI": 9, "referenceJ": "B", "positionJ": 27, "count": 2}}}}
	result, _ := json.Marshal(data)
	_ = os.WriteFile(filepath.Join(dir, "result.json"), result, 0o644)
	f.fakeBackend.mu.Lock()
	f.tasks[0] = core.Obj{"task_id": f.tasks[0]["task_id"], "kind": "batch_energy", "status": "succeeded",
		"started_at": "2026-10-14T10:00:00Z", "finished_at": "2026-10-14T10:05:00Z", "output": hyb}
	f.fakeBackend.mu.Unlock()
	a.RefreshTasks()
	for n := 0; n < 30 && !tt.HasText("Save Cij TSV…"); n++ {
		settle(a, tt)
	}
	for _, text := range []string{"Save updated HYB…", "Save HYB + audit ZIP…", "1 energies updated with ViennaRNA RNAduplex",
		"Cij pair support", "Save Cij TSV…", "1 supported pairs", "maximum Cij 2", "Reference i", "Position j", "27"} {
		if !tt.HasText(text) {
			t.Fatalf("result lacks %q: %q", text, tt.Texts())
		}
	}
	name, text := exportClick(t, a, tt, "Save updated HYB…")
	if text != "1_1\tACGU\t-7.10\tA\n" || name != "hyb2-energies-rnaduplex.hyb" {
		t.Fatalf("saved %q as %q", text, name)
	}
	name, text = exportClick(t, a, tt, "Save HYB + audit ZIP…")
	if text != "PK" || name != "hyb2-energies-rnaduplex.zip" {
		t.Fatalf("saved %q as %q", text, name)
	}
	// The pair support card is below the energy result at the normal window height.
	tt.Move(210, 350)
	tt.Scroll(210, 350, 0, 500)
	// Let the toasts expire before clicking Cij, with or without snapshots.
	sleepMS(4200)
	tt.Frame()
	snapshot(t, tt, "explore-energies-cij")
	name, text = exportClick(t, a, tt, "Save Cij TSV…")
	if text != cijText || name != "hyb2-energies-rnaduplex-cij.tsv" {
		t.Fatalf("saved %q as %q", text, name)
	}
	tt.Move(210, 350)
	if os.Getenv("HYB2_SNAPSHOT_DIR") != "" {
		sleepMS(4200)
	}
	for i, test := range []struct {
		name, want string
		cij        map[string]any
	}{
		{"zero", "Cij is 0 for all pairs", map[string]any{"evaluatedRecords": 2}},
		{"uncomputed", "No eligible records were calculated", map[string]any{"evaluatedRecords": 0}},
		{"legacy", "Cij was not recorded for this run", nil},
	} {
		t.Run(test.name, func(t *testing.T) {
			data["cij"] = test.cij
			result, _ := json.Marshal(data)
			_ = os.WriteFile(filepath.Join(dir, "result.json"), result, 0o644)
			f.fakeBackend.mu.Lock()
			// Each result is a newer run, not a second task tied on StartedAt.
			f.tasks[0] = core.Obj{"task_id": "energy-" + test.name, "kind": "batch_energy", "status": "succeeded",
				"started_at": fmt.Sprintf("2026-10-14T10:%02d:00Z", 10+i), "output": hyb}
			f.fakeBackend.mu.Unlock()
			a.RefreshTasks()
			for n := 0; n < 30 && !tt.HasText(test.want); n++ {
				settle(a, tt)
			}
			tt.Move(210, 350)
			tt.Scroll(210, 350, 0, 500)
			tt.Frame()
			if !tt.HasText(test.want) || tt.HasText("maximum Cij 2") {
				t.Fatalf("Cij state: %q", tt.Texts())
			}
			snapshot(t, tt, "explore-energies-cij-"+test.name)
		})
	}
}

// The run-time estimate's record count is kept per project, sample and
// index: a rebuilt index counts again.
func TestBatchEnergyCountsFollowTheIndex(t *testing.T) {
	a, _, p, tt := openExplore(t)
	importedHyb(a)
	a.Navigate("explore", map[string]any{"tab": "energies"})
	settle(a, tt)
	old := p.batchCountKey(p.ids[0])
	if _, ok := p.be.counts[old]; !ok || len(p.be.counts) != 1 {
		t.Fatalf("counts %v", p.be.counts)
	}
	s := a.Project.Sample(p.ids[0])
	stage := s.Stages["index"]
	stage.UpdatedAt += "-rebuilt"
	s.Stages["index"] = stage
	settle(a, tt)
	if _, ok := p.be.counts[p.batchCountKey(p.ids[0])]; !ok || len(p.be.counts) != 2 {
		t.Fatalf("a rebuilt index was not counted again: %v", p.be.counts)
	}
	p.be.countsFor = "/projects/other.hyb2proj"
	p.loadBatchInputs(p.ids[0])
	if len(p.be.counts) != 0 {
		t.Fatalf("another project's counts kept: %v", p.be.counts)
	}
}

// RNAduplex, the pipeline's dG method, is the default engine: bundled, it
// starts with nothing installed (PATH empty).
func TestBatchEnergyRNAduplexDefault(t *testing.T) {
	t.Setenv("PATH", t.TempDir())
	a, f, p, tt := openExplore(t)
	importedHyb(a)
	a.Navigate("explore", map[string]any{"tab": "energies"})
	settle(a, tt)
	if p.be.engine != batchEngines[0][1] || !tt.HasText("RNAduplex (ViennaRNA), intermolecular pairs only") {
		t.Fatalf("default %q: %q", p.be.engine, tt.Texts())
	}
	if err := tt.Click("Calculate binding energies"); err != nil {
		t.Fatal(err)
	}
	settle(a, tt)
	f.fakeBackend.mu.Lock()
	defer f.fakeBackend.mu.Unlock()
	params, _ := json.Marshal(f.started[0].Parameters)
	if len(f.started) != 1 || string(params) != `{"engine":"rnaduplex","records":"all"}` {
		t.Fatalf("request %s", params)
	}
}

// importedHyb marks the project's samples as imported .hyb files, the ones
// Binding energies is for (the fixture's were run through the pipeline).
func importedHyb(a *App) {
	for i := range a.Project.Samples {
		a.Project.Samples[i].Reads.Format = "hyb"
	}
}
