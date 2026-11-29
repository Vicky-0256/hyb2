package views

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"hyb2desktop/core"
)

func TestBatchEnergyStartsTaskAndSavesOutputs(t *testing.T) {
	a, f, p, tt := openExplore(t)
	a.Navigate("explore", map[string]any{"tab": "energies"})
	settle(a, tt)
	if p.tab != tabEnergies {
		t.Fatalf("tab %d", p.tab)
	}
	for _, text := range []string{"HYB binding energies", "Sample", "Engine", "Records", "RNAcofold (ViennaRNA), as the HYB2 pipeline", "Calculate binding energies"} {
		if !tt.HasText(text) {
			t.Fatalf("binding energies lack %q: %q", text, tt.Texts())
		}
	}
	snapshot(t, tt, "explore-energies")

	// The engine picker exposes only the two ViennaRNA models.
	before := len(tt.Texts())
	if err := tt.Click("RNAcofold (ViennaRNA), as the HYB2 pipeline"); err != nil {
		t.Fatal(err)
	}
	tt.Frame()
	if len(tt.Texts()) != before+2 || !tt.HasText("RNAduplex (ViennaRNA), intermolecular pairs only") || tt.HasText("CPLcofold") {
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
	f.mu.Lock()
	started := append([]core.TaskStartRequest(nil), f.started...)
	f.mu.Unlock()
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
	_ = os.WriteFile(hyb, []byte("1_1\tACGU\t-7.10\tA\n"), 0o644)
	_ = os.WriteFile(zipPath, []byte("PK"), 0o644)
	result, _ := json.Marshal(map[string]any{"message": "1 energies updated with ViennaRNA RNAduplex in 2 s; 0 valid rows unchanged.",
		"outputs": map[string]string{"hyb": hyb, "zip": zipPath}, "summary": map[string]any{"engine": "rnaduplex", "updated": 1}})
	_ = os.WriteFile(filepath.Join(dir, "result.json"), result, 0o644)
	f.mu.Lock()
	f.tasks[0]["status"], f.tasks[0]["output"], f.tasks[0]["finished_at"] = "succeeded", hyb, "2026-10-14T10:05:00Z"
	f.mu.Unlock()
	a.RefreshTasks()
	settle(a, tt)
	settle(a, tt)
	for _, text := range []string{"Save updated HYB…", "Save HYB + audit ZIP…", "1 energies updated with ViennaRNA RNAduplex"} {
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
}

// The run-time estimate's record count is kept per project, sample and
// index: a rebuilt index counts again.
func TestBatchEnergyCountsFollowTheIndex(t *testing.T) {
	a, _, p, tt := openExplore(t)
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

// RNAcofold, the pipeline's dG method, is the default engine: bundled, it
// starts with nothing installed (PATH empty).
func TestBatchEnergyRNAcofoldDefault(t *testing.T) {
	t.Setenv("PATH", t.TempDir())
	a, f, p, tt := openExplore(t)
	a.Navigate("explore", map[string]any{"tab": "energies"})
	settle(a, tt)
	if p.be.engine != batchEngines[0][1] || !tt.HasText("RNAcofold (ViennaRNA), as the HYB2 pipeline") {
		t.Fatalf("default %q: %q", p.be.engine, tt.Texts())
	}
	if err := tt.Click("Calculate binding energies"); err != nil {
		t.Fatal(err)
	}
	settle(a, tt)
	f.mu.Lock()
	defer f.mu.Unlock()
	params, _ := json.Marshal(f.started[0].Parameters)
	if len(f.started) != 1 || string(params) != `{"engine":"rnacofold","records":"all"}` {
		t.Fatalf("request %s", params)
	}
}
