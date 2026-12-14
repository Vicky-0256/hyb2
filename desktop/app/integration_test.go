package main

import (
	"bufio"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/csv"
	"encoding/json"
	"fmt"
	"image/png"
	"os"
	"os/exec"
	"path/filepath"
	goruntime "runtime"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/egoist/mygo/ui"

	"hyb2desktop/core"
	"hyb2desktop/views"
)

// TestRealStackHeadless drives the native views against the real Service
// and bridge: create a project, add a .hyb sample, index it as a task, and
// compare its exported contact map, viewpoints and region sequence with the
// Web import/provider/export path and public CLI on the same complete HYB.
func TestRealStackHeadless(t *testing.T) {
	root := repoRoot()
	python := filepath.Join(root, "desktop", "resources", "native", "python", "bin", "python3")
	if goruntime.GOOS == "windows" {
		python = filepath.Join(root, "desktop", "resources", "native", "python", "python.exe")
	}
	if _, err := os.Stat(python); err != nil {
		t.Skip("staged runtime not available")
	}
	rt, err := core.NewRuntime(core.Bridge{Root: root, Python: python}, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	service := core.NewService(rt, core.ServiceOptions{PreferencesPath: filepath.Join(t.TempDir(), "preferences.json")})
	t.Cleanup(service.Shutdown)

	project := filepath.Join(t.TempDir(), "study.hyb2proj")
	// No window: posted work queues and app.Flush applies it on this
	// goroutine, as the main thread would (the test drives the frames).
	app := views.New(service, nil, t.TempDir())
	t.Cleanup(app.Stop)
	tt := ui.NewTester(app.View, 1280, 1200)
	if _, err := service.CreateProject(project, "Headless", ""); err != nil {
		t.Fatal(err)
	}
	reference := filepath.Join(root, "web", "assets", "examples", "zikv-virion", "ZAFR.fasta")
	if _, err := service.ProjectOp(project, "add_reference", core.Obj{"source": reference, "mode": "linked"}); err != nil {
		t.Fatal(err)
	}
	hyb := filepath.Join(root, "web", "assets", "examples", "zikv-virion", "ZAFR_REP1_1in10.hyb.gz")
	const gene = "ZIKV_African_KX377335-1_virusRNA"
	added, err := service.ProjectOp(project, "add_sample", core.Obj{"source": hyb, "name": "T1", "condition": "test",
		"reference": reference, "gene_id": gene, "mode": "linked"})
	if err != nil {
		t.Fatal(err)
	}
	sample := added["sample"].(map[string]any)["id"].(string)

	app.Open(project)
	waitFor(t, app, tt, func() bool { return app.Project != nil })
	if !tt.HasText("Headless") {
		t.Fatalf("texts %q", tt.Texts())
	}
	app.StartTask(core.TaskStartRequest{Kind: "sample_pipeline", SampleID: &sample}, "Pipeline · T1", nil)
	waitFor(t, app, tt, func() bool { return len(app.Tasks) == 1 })
	// The app polls only with a window; poll by hand here.
	deadline := time.Now().Add(60 * time.Second)
	for time.Now().Before(deadline) {
		app.RefreshTasks()
		time.Sleep(50 * time.Millisecond)
		app.Flush()
		tt.Frame()
		done := false
		for _, task := range app.Tasks {
			done = !task.Active()
			if done && task.Status != "succeeded" {
				t.Fatalf("task %+v", task)
			}
		}
		if done {
			break
		}
		time.Sleep(200 * time.Millisecond)
	}
	app.RefreshProject()
	waitFor(t, app, tt, func() bool { s := app.Project.Sample(sample); return s != nil && s.IsReady() })
	// Keep both scopes available, with the single sample selected by default.
	keys := app.SelectionOptions()
	if len(keys) != 2 || keys[0].Key != "c:test" || keys[1].Key != "s:"+sample || app.Selected.Key != keys[1].Key {
		t.Fatalf("selection options %+v, selected %q", keys, app.Selected.Key)
	}
	if ids := app.SelectionIDs(keys[0].Key); len(ids) != 1 || ids[0] != sample {
		t.Fatalf("condition resolved to %v, want [%s]", ids, sample)
	}
	app.Navigate("explore", map[string]any{"tab": "contact"})
	waitFor(t, app, tt, func() bool { return tt.HasText("Records in map") && tt.HasText("22,416") })
	previous := views.PickSave
	t.Cleanup(func() { views.PickSave = previous })
	// exportFile saves the file of item, a button the page shows or an
	// item of its Export menu.
	exportFile := func(t *testing.T, item, name string) []byte {
		t.Helper()
		file := filepath.Join(t.TempDir(), name)
		views.PickSave = func(string, string) string { return file }
		if _, button := tt.Find(item); button {
			if err := tt.Click(item); err != nil {
				t.Fatal(err)
			}
		} else {
			if err := tt.Click("Export"); err != nil {
				t.Fatal(err)
			}
			if err := tt.ChooseMenuItem(item); err != nil {
				t.Fatal(err)
			}
		}
		waitFor(t, app, tt, func() bool { info, err := os.Stat(file); return err == nil && info.Size() > 0 })
		data, err := os.ReadFile(file)
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.HasSuffix(data, []byte("\n")) || bytes.HasSuffix(data, []byte("\n\n")) {
			t.Errorf("%s must end with exactly one LF", name)
		}
		if dir := os.Getenv("HYB2_SNAPSHOT_DIR"); dir != "" {
			if err := os.WriteFile(filepath.Join(dir, "real-"+name), data, 0o644); err != nil {
				t.Fatal(err)
			}
		}
		return data
	}
	actual := exportFile(t, "Contact cells · TSV…", "contact.tsv")
	reader := csv.NewReader(bytes.NewReader(actual))
	reader.Comma = '\t'
	rows, err := reader.ReadAll()
	if err != nil || len(rows) != 112305 {
		t.Fatalf("real ZAFR export: %d rows, %v", len(rows), err)
	}
	// Independent fixture facts: 22,416 hybrids, 112,304 occupied 20-nt
	// cells, 366,564 contributions, and 228 cells at the 10,807-nt boundary.
	total, terminal := 0, 0
	for _, row := range rows[1:] {
		x, _ := strconv.Atoi(row[0])
		y, _ := strconv.Atoi(row[2])
		if row[1] != strconv.Itoa(min(x+19, 10807)) || row[3] != strconv.Itoa(min(y+19, 10807)) {
			t.Fatalf("export exceeds the reference or changes an interior bin: %v", row)
		}
		if x == 10800 || y == 10800 {
			terminal++
		}
		count, err := strconv.Atoi(row[4])
		if err != nil || row[4] != row[5] {
			t.Fatalf("non-clustered sample has invalid records/support: %v", row)
		}
		total += count
	}
	if total != 366564 || terminal != 228 {
		t.Fatalf("contributions=%d terminal cells=%d", total, terminal)
	}
	t.Run("web-cli-export-parity", func(t *testing.T) {
		node, err := exec.LookPath("node")
		if err != nil {
			t.Skip("Node is required to compare the web exporter")
		}
		viewpoints := []struct {
			name, mode      string
			start, end      int
			effectiveStart  int
			effectiveEnd    int
			records, arms   int
			bins, lastStart int
			lastValue       float64
		}{
			{"local", "coordinates", 5501, 5703, 5501, 5703, 832, 886, 9, 5701, 98.33333333333333},
			// Keep the old local inputs while switching to the full reference.
			{"reference", "reference", 5501, 5703, 1, 10807, 22416, 44832, 433, 10801, 193},
			{"terminal", "coordinates", 10783, 10807, 10783, 10807, 222, 222, 1, 10783, 210.4},
		}
		queries := []core.Obj{{"kind": "contact", "query": core.Obj{"rnaX": gene, "rnaY": gene, "binSize": 10},
			"exportActions": []string{"contact-export-tsv"}, "parameters": "contactParameters"}}
		for _, v := range viewpoints {
			queries = append(queries, core.Obj{"kind": "viewpoint", "query": core.Obj{"rna": gene, "rangeMode": v.mode,
				"start": v.start, "end": v.end, "binSize": 25, "measure": "records"},
				"exportActions": []string{"viewpoint-export-tsv"}, "parameters": "viewpointParameters"})
		}
		queries = append(queries, core.Obj{"kind": "region", "query": core.Obj{"rna": gene, "start": 10783, "end": 10807},
			"exportActions": []string{"region-download-fasta"}})
		input, err := json.Marshal(core.Obj{"path": hyb, "reference": reference, "pageQueries": queries})
		if err != nil {
			t.Fatal(err)
		}
		request := filepath.Join(t.TempDir(), "web.json")
		if err := os.WriteFile(request, input, 0o644); err != nil {
			t.Fatal(err)
		}
		// The Web reads the original gzip with its own parser and provider;
		// it receives neither the desktop's bins nor its decoded records.
		cmd := exec.Command(node, filepath.Join(root, "desktop", "runtime", "tests", "web_compare_reference.js"), request)
		output, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("web exports: %v\n%s", err, output)
		}
		var web []map[string]string
		if err := json.Unmarshal(output, &web); err != nil || len(web) != len(queries) {
			t.Fatalf("web exports: %v, got %d cases", err, len(web))
		}
		fields := func(t *testing.T, raw []byte, group string) map[string]any {
			t.Helper()
			var object map[string]json.RawMessage
			if err := json.Unmarshal(raw, &object); err != nil {
				t.Fatal(err)
			}
			var values map[string]any
			if err := json.Unmarshal(object[group], &values); err != nil {
				t.Fatal(err)
			}
			return values
		}
		checkFields := func(t *testing.T, got map[string]any, want core.Obj) {
			t.Helper()
			for key, value := range want {
				a, _ := json.Marshal(got[key])
				b, _ := json.Marshal(value)
				if !bytes.Equal(a, b) {
					t.Errorf("%s = %s, want %s", key, a, b)
				}
			}
		}
		cliRows := func(t *testing.T, args ...string) [][]string {
			t.Helper()
			file := filepath.Join(t.TempDir(), "cli.tsv")
			argv := append([]string{"-B", "-m", "hyb2analysis"}, args...)
			argv = append(argv, "-i", hyb, "-a", gene, "-o", file)
			cmd := exec.Command(python, argv...)
			cmd.Env = append(os.Environ(), "PYTHONPATH="+filepath.Join(root, "pipeline")+string(os.PathListSeparator)+root, "PYTHONDONTWRITEBYTECODE=1")
			if out, err := cmd.CombinedOutput(); err != nil {
				t.Fatalf("CLI %v: %v\n%s", args, err, out)
			}
			data, err := os.ReadFile(file)
			if err != nil {
				t.Fatal(err)
			}
			r := csv.NewReader(bytes.NewReader(data))
			r.Comma, r.Comment = '\t', '#'
			rows, err := r.ReadAll()
			if err != nil {
				t.Fatal(err)
			}
			return rows
		}
		t.Run("contact", func(t *testing.T) {
			if string(actual) != web[0]["contact-map.tsv"] {
				t.Error("real contact TSV differs from the independent Web export")
			}
			// CLI bins are explicit: align with the GUI's effective 20 nt.
			cli := cliRows(t, "coverage", "--bin-size", "20")
			counts := make(map[string]string, len(cli)-1)
			for _, row := range cli[1:] {
				counts[row[0]+"\t"+row[1]] = row[2]
			}
			if len(counts) != len(rows)-1 {
				t.Fatalf("CLI has %d contact cells, desktop %d", len(counts), len(rows)-1)
			}
			for _, row := range rows[1:] {
				if counts[row[0]+"\t"+row[2]] != row[4] {
					t.Fatalf("CLI contact cell differs: %v", row)
				}
			}
			// the web report's record of the map's bins and view
			parameters := fields(t, []byte(web[0]["parameters.json"]), "parameters")
			checkFields(t, parameters, core.Obj{"binSize": 10, "requestedBinSize": 10, "effectiveBinSize": 20, "binSizeAdjusted": true})
			view, ok := parameters["exportedView"].(map[string]any)
			if !ok {
				t.Fatal("missing exportedView")
			}
			checkFields(t, view, core.Obj{"stage": "overview", "xStart": 1, "xEnd": 10807, "yStart": 1, "yEnd": 10807,
				"firstBinXStart": 0, "lastBinXEnd": 10819, "firstBinYStart": 0, "lastBinYEnd": 10819, "rnaXLength": 10807, "rnaYLength": 10807})
		})
		focus := func(t *testing.T, label string) {
			t.Helper()
			r, ok := tt.Find(label)
			if !ok {
				t.Fatalf("field %q missing: %q", label, tt.Texts())
			}
			tt.ClickAt(r.X+20, r.Y+r.H+14)
		}
		choose := func(t *testing.T, label string, index int) {
			t.Helper()
			focus(t, label)
			tt.Key(0, ui.KeyHome)
			for range index {
				tt.Key(0, ui.KeyDown)
			}
			tt.Key(0, ui.KeyEnter)
			tt.Frame()
		}
		app.Navigate("explore", core.Obj{"tab": "viewpoint"})
		waitFor(t, app, tt, func() bool { return tt.HasText("Coordinate range") })
		for i, v := range viewpoints {
			t.Run("viewpoint-"+v.name, func(t *testing.T) {
				mode := 0
				if v.mode == "reference" {
					mode = 1
				}
				choose(t, "Coordinate range", mode)
				for _, field := range []struct{ label, value string }{{"Start", strconv.Itoa(v.start)}, {"End", strconv.Itoa(v.end)}} {
					focus(t, field.label)
					tt.TypeKey(ui.Cmd, ui.KeyA, "")
					tt.Type(field.value)
					tt.Key(0, ui.KeyTab)
				}
				choose(t, "Resolution", 3) // 25 nt
				if err := tt.Click("Apply"); err != nil {
					t.Fatal(err)
				}
				waitFor(t, app, tt, func() bool {
					return strings.Contains(strings.Join(tt.Texts(), "\n"), views.FormatNumber(int64(v.records))+" matching records")
				})
				text := exportFile(t, "Coverage bins · TSV…", "viewpoint-"+v.name+".tsv")
				if string(text) != web[i+1]["viewpoint.tsv"] {
					t.Errorf("Viewpoint TSV differs from Web: desktop %.140q, web %.140q", text, web[i+1]["viewpoint.tsv"])
				}
				r := csv.NewReader(bytes.NewReader(text))
				r.Comma, r.Comment = '\t', '#'
				bins, err := r.ReadAll()
				if err != nil || len(bins) != v.bins+1 {
					t.Fatalf("coverage bins %d, want %d: %v", len(bins)-1, v.bins, err)
				}
				last := bins[len(bins)-1]
				if value, err := strconv.ParseFloat(last[2], 64); err != nil || value != v.lastValue || last[0] != strconv.Itoa(v.lastStart) || last[1] != strconv.Itoa(v.effectiveEnd) {
					t.Errorf("last bin %v, want %d–%d = %g", last, v.lastStart, v.effectiveEnd, v.lastValue)
				}
				args := []string{"viewpoint", "--bin-size", "25", "-d", reference}
				if v.mode == "coordinates" {
					args = append(args, "--start", strconv.Itoa(v.start), "--end", strconv.Itoa(v.end))
				}
				cli := cliRows(t, args...)
				if len(cli) != v.bins {
					t.Fatalf("CLI has %d bins, want %d", len(cli), v.bins)
				}
				for j, row := range cli {
					x, _ := strconv.ParseFloat(row[1], 64)
					y, _ := strconv.ParseFloat(bins[j+1][2], 64)
					if row[0] != bins[j+1][0] || x != y {
						t.Fatalf("CLI bin %v differs from desktop %v", row, bins[j+1])
					}
				}
				// the web report's record of this viewpoint
				document := []byte(web[i+1]["parameters.json"])
				checkFields(t, fields(t, document, "parameters"), core.Obj{"rangeMode": v.mode, "requestedStart": v.effectiveStart, "requestedEnd": v.effectiveEnd,
					"effectiveStart": v.effectiveStart, "effectiveEnd": v.effectiveEnd, "chimeraType": "all", "requestedBinSize": 25, "effectiveBinSize": 25})
				checkFields(t, fields(t, document, "result"), core.Obj{"matchingRecords": v.records, "armContributions": v.arms})
			})
		}
		t.Run("region-fasta", func(t *testing.T) {
			app.Navigate("explore", core.Obj{"tab": "region", "x": 10783, "xEnd": 10807})
			// the reference panel's Download FASTA, once it shows the bases
			waitFor(t, app, tt, func() bool {
				_, shown := tt.Find("Download FASTA")
				return shown && strings.Contains(strings.Join(tt.Texts(), "\n"), "222 matching records")
			})
			text := exportFile(t, "Download FASTA", "region.fasta")
			want := fmt.Sprintf(">%s:10783-10807\nCGGUGUGGGGAAAUCCAUGGUUUCU\n", gene)
			if string(text) != want || web[len(web)-1][gene+"_10783-10807.fasta"] != want {
				t.Errorf("RNA FASTA differs: desktop %q, web %v", text, web[len(web)-1])
			}
		})
	})
}

// A real Calculate button -> task -> table refresh, including cached rows,
// ordinary exports and reopening the project. Only the energy column of a
// small real-data fixture is cleared; the folding engine is not mocked.
func TestBatchEnergyRefreshRealStack(t *testing.T) {
	root := repoRoot()
	python := filepath.Join(root, "desktop", "resources", "native", "python", "bin", "python3")
	if goruntime.GOOS == "windows" {
		python = filepath.Join(root, "desktop", "resources", "native", "python", "python.exe")
	}
	if _, err := os.Stat(python); err != nil {
		t.Skip("staged runtime not available")
	}
	read := func(path string) []byte {
		t.Helper()
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		return data
	}
	example := filepath.Join(root, "web", "assets", "examples", "zikv-virion")
	gz, err := gzip.NewReader(bytes.NewReader(read(filepath.Join(example, "ZAFR_REP1_1in10.hyb.gz"))))
	if err != nil {
		t.Fatal(err)
	}
	defer gz.Close()
	scanner := bufio.NewScanner(gz)
	var records []string
	for scanner.Scan() && len(records) < 24 {
		cols := strings.Split(scanner.Text(), "\t")
		if len(cols) < 15 {
			continue
		}
		a, _ := strconv.Atoi(cols[6])
		b, _ := strconv.Atoi(cols[7])
		c, _ := strconv.Atoi(cols[12])
		d, _ := strconv.Atoi(cols[13])
		if a < 1 || b < a || c < 1 || d < c || b-a+d-c+2 > 250 {
			continue
		}
		cols[2] = "."
		records = append(records, strings.Join(cols, "\t"))
	}
	if scanner.Err() != nil || len(records) != 24 {
		t.Fatalf("fixture: %d records, %v", len(records), scanner.Err())
	}
	original := []byte("# ZIKV example: first 24 forward pairs up to 250 nt; energy column cleared\n" + strings.Join(records, "\n") + "\n")
	source := filepath.Join(t.TempDir(), "energy-refresh.hyb")
	if err := os.WriteFile(source, original, 0o644); err != nil {
		t.Fatal(err)
	}
	reference := filepath.Join(example, "ZAFR.fasta")
	refHash := sha256.Sum256(read(reference))
	rt, err := core.NewRuntime(core.Bridge{Root: root, Python: python}, t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	service := core.NewService(rt, core.ServiceOptions{PreferencesPath: filepath.Join(t.TempDir(), "preferences.json")})
	t.Cleanup(service.Shutdown)
	project := filepath.Join(t.TempDir(), "energy.hyb2proj")
	if _, err := service.CreateProject(project, "Energy refresh", ""); err != nil {
		t.Fatal(err)
	}
	added, err := service.ProjectOp(project, "add_sample", core.Obj{"source": source, "name": "ZIKV energy refresh",
		"reference": reference, "gene_id": "ZIKV_African_KX377335-1_virusRNA", "mode": "linked"})
	if err != nil {
		t.Fatal(err)
	}
	sample := added["sample"].(map[string]any)["id"].(string)
	app := views.New(service, nil, t.TempDir())
	t.Cleanup(app.Stop)
	tt := ui.NewTester(app.View, 1440, 1000)
	tt.SetFocused(true)
	waitTasks := func(count int) {
		t.Helper()
		waitFor(t, app, tt, func() bool {
			app.RefreshTasks() // Same poll as the window's timer.
			if len(app.Tasks) != count {
				return false
			}
			for _, task := range app.Tasks {
				if task.Active() {
					return false
				}
				if task.Status != "succeeded" {
					t.Fatalf("task %s: %s", task.Status, task.ErrorText())
				}
			}
			return true
		})
	}
	snapshot := func(name string) {
		t.Helper()
		if dir := os.Getenv("HYB2_SNAPSHOT_DIR"); dir != "" {
			if strings.HasSuffix(name, "-cij") {
				tt.Move(210, 350)
				time.Sleep(4200 * time.Millisecond) // Show the result after transient export toasts expire.
				tt.Frame()
			}
			f, err := os.Create(filepath.Join(dir, name+".png"))
			if err != nil {
				t.Fatal(err)
			}
			defer f.Close()
			if err := png.Encode(f, tt.Image()); err != nil {
				t.Fatal(err)
			}
		}
	}
	app.Open(project)
	waitFor(t, app, tt, func() bool { return app.Project != nil })
	app.StartTask(core.TaskStartRequest{Kind: "sample_pipeline", SampleID: &sample}, "Pipeline", nil)
	waitTasks(1)
	waitFor(t, app, tt, func() bool { return app.Project.Sample(sample).IsReady() })
	oldIndex := filepath.Join(project, app.Project.Sample(sample).Outputs.Index)
	oldIndexHash := sha256.Sum256(read(oldIndex))
	app.Navigate("explore", core.Obj{"tab": "interactions"})
	waitFor(t, app, tt, func() bool { return tt.HasText("Showing 24 of 24 records") })
	if tt.HasText("-28.1") || !tt.HasText("—") {
		t.Fatalf("fixture must start without energies: %q", tt.Texts())
	}
	snapshot("native-before-calculation")
	app.Navigate("explore", core.Obj{"tab": "energies"})
	waitFor(t, app, tt, func() bool { return tt.HasText("Calculate binding energies") })
	// Keep the independently derived RNAcofold control after the default changes.
	if err := tt.Click("RNAduplex (ViennaRNA), intermolecular pairs only"); err != nil {
		t.Fatal(err)
	}
	tt.Frame()
	if err := tt.Click("RNAcofold (ViennaRNA), including arm-internal pairs"); err != nil {
		t.Fatal(err)
	}
	if err := tt.Click("Calculate binding energies"); err != nil {
		t.Fatal(err)
	}
	app.Navigate("explore", core.Obj{"tab": "interactions"})
	waitTasks(2)
	// Do not manually refresh the project or table: completion must do it.
	waitFor(t, app, tt, func() bool { return tt.HasText("-28.1") && tt.HasText("-39.7") })
	snapshot("native-after-calculation")
	working := filepath.Join(project, app.Project.Sample(sample).Outputs.Hyb)
	output := read(working)
	var updated []string
	for _, line := range strings.Split(string(output), "\n") {
		if line != "" && !strings.HasPrefix(line, "#") {
			updated = append(updated, line)
		}
	}
	if len(updated) != len(records) {
		t.Fatalf("updated records: %d", len(updated))
	}
	for i, line := range updated {
		cols := strings.Split(line, "\t")
		energy, err := strconv.ParseFloat(cols[2], 64)
		if err != nil || energy >= 0 {
			t.Fatalf("missing/invalid energy at row %d: %q", i, cols[2])
		}
		cols[2] = "."
		if strings.Join(cols, "\t") != records[i] {
			t.Fatalf("non-energy data changed at row %d", i)
		}
	}
	if !bytes.Equal(read(source), original) || sha256.Sum256(read(reference)) != refHash || sha256.Sum256(read(oldIndex)) != oldIndexHash {
		t.Fatal("original HYB, FASTA or previous index changed")
	}
	previous := views.PickSave
	t.Cleanup(func() { views.PickSave = previous })
	exported := filepath.Join(t.TempDir(), "filtered.hyb")
	views.PickSave = func(string, string) string { return exported }
	if err := tt.Click("Export"); err != nil {
		t.Fatal(err)
	}
	if err := tt.ChooseMenuItem("Filtered records · HYB…"); err != nil {
		t.Fatal(err)
	}
	waitFor(t, app, tt, func() bool { info, err := os.Stat(exported); return err == nil && info.Size() > 0 })
	if string(read(exported)) != strings.Join(updated, "\n")+"\n" {
		t.Fatal("ordinary table export does not use the calculated energies")
	}
	if dir := os.Getenv("HYB2_SNAPSHOT_DIR"); dir != "" {
		if err := os.WriteFile(filepath.Join(dir, "native-updated.hyb"), output, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	app.Navigate("explore", core.Obj{"tab": "energies"})
	waitFor(t, app, tt, func() bool { return tt.HasText("Save updated HYB…") })
	snapshot("native-calculation-result")
	// Golden files were independently derived from ViennaRNA 2.7.2 folds,
	// parsing their dot-bracket structures, and checked against the existing raw
	// support kernels and the real browser/WASM exports on these same 24 rows.
	for _, test := range []struct {
		engine, cijHash, hybHash string
		pairs                    int
	}{
		{"rnacofold", "fc3578ffba5e8982156c9327db72833f1ebf9db2b9f899ae00d68400509b6606", "4a107d187ae94894117136875657084e9b26758c4c1e39e2c7b474a29b705a3a", 428},
		{"rnaduplex", "b1a89e124a1684236027a7f3b6d73d6aaacfd114ef44a25cd5a5240f568ab9a3", "a25b3be149257b2c9d769cc7efea3abf6ab0e63d9fa44f27cd0ca6225f51ccc1", 522},
	} {
		if test.engine == "rnaduplex" {
			tt.Move(210, 350)
			tt.Scroll(210, 350, 0, -10000)
			tt.Frame()
			if err := tt.Click("RNAcofold (ViennaRNA), including arm-internal pairs"); err != nil {
				t.Fatal(err)
			}
			tt.Frame()
			if err := tt.Click("RNAduplex (ViennaRNA), intermolecular pairs only"); err != nil {
				t.Fatal(err)
			}
			if err := tt.Click("Calculate binding energies"); err != nil {
				t.Fatal(err)
			}
			app.Navigate("explore", core.Obj{"tab": "interactions"})
			waitTasks(3)
			waitFor(t, app, tt, func() bool { return tt.HasText("-22") && tt.HasText("-19.9") })
			app.Navigate("explore", core.Obj{"tab": "energies"})
		}
		waitFor(t, app, tt, func() bool { return tt.HasText(fmt.Sprintf("%d supported pairs", test.pairs)) })
		if !tt.HasText("24 records with pairs") || !tt.HasText("maximum Cij 1") || !tt.HasText("Top 20 of") {
			t.Fatalf("%s pair support is missing: %q", test.engine, tt.Texts())
		}
		working = filepath.Join(project, app.Project.Sample(sample).Outputs.Hyb)
		run := filepath.Dir(working)
		cij := read(filepath.Join(run, "cij.tsv"))
		if got := fmt.Sprintf("%x", sha256.Sum256(cij)); got != test.cijHash {
			t.Fatalf("%s pair counts differ from the independent reference: %s", test.engine, got)
		}
		if got := fmt.Sprintf("%x", sha256.Sum256(read(working))); got != test.hybHash {
			t.Fatalf("%s energies differ from the independent reference: %s", test.engine, got)
		}
		tt.Move(210, 350)
		tt.Scroll(210, 350, 0, 500)
		tt.Frame()
		snapshot("native-" + test.engine + "-cij")
		header, ok := tt.Find("Position i")
		if !ok {
			t.Fatal("Cij preview table is missing")
		}
		tt.Move(header.X+5, header.Y+60)
		tt.Scroll(header.X+5, header.Y+60, 0, 1000)
		last := strings.Split(strings.Split(string(cij), "\n")[20], "\t")
		position, _ := strconv.ParseInt(last[3], 10, 64)
		if !tt.HasText(views.FormatNumber(position)) {
			t.Fatal("the final row of the 20-pair preview is not reachable by scrolling")
		}
		exported = filepath.Join(t.TempDir(), test.engine+"-cij.tsv")
		views.PickSave = func(string, string) string { return exported }
		if err := tt.Click("Save Cij TSV…"); err != nil {
			t.Fatal(err)
		}
		waitFor(t, app, tt, func() bool { data, err := os.ReadFile(exported); return err == nil && bytes.Equal(data, cij) })
		if dir := os.Getenv("HYB2_SNAPSHOT_DIR"); dir != "" {
			for name, data := range map[string][]byte{test.engine + ".hyb": read(working), test.engine + "-cij.tsv": cij,
				test.engine + ".zip": read(filepath.Join(run, "hyb2-energies-"+test.engine+".zip"))} {
				if err := os.WriteFile(filepath.Join(dir, name), data, 0o644); err != nil {
					t.Fatal(err)
				}
			}
		}
		if !bytes.Equal(read(source), original) || sha256.Sum256(read(reference)) != refHash || sha256.Sum256(read(oldIndex)) != oldIndexHash {
			t.Fatal("original HYB, FASTA or previous index changed")
		}
	}
	reopened := views.New(service, nil, t.TempDir())
	t.Cleanup(reopened.Stop)
	view := ui.NewTester(reopened.View, 1440, 1000)
	reopened.Open(project)
	waitFor(t, reopened, view, func() bool { return reopened.Project != nil })
	reopened.Navigate("explore", core.Obj{"tab": "interactions"})
	waitFor(t, reopened, view, func() bool { return view.HasText("-22") && view.HasText("-19.9") })
	reopened.Navigate("explore", core.Obj{"tab": "energies"})
	waitFor(t, reopened, view, func() bool { return view.HasText("522 supported pairs") && view.HasText("Save Cij TSV…") })
	t.Logf("24 real ZIKV records: both energy models and Cij refreshed, exported and persisted; source SHA256 %x and FASTA %x unchanged", sha256.Sum256(original), refHash)
}

func waitFor(t *testing.T, app *views.App, tt *ui.Tester, ok func() bool) {
	t.Helper()
	deadline := time.Now().Add(30 * time.Second)
	for time.Now().Before(deadline) {
		app.Flush()
		tt.Frame()
		if ok() {
			return
		}
		time.Sleep(50 * time.Millisecond)
	}
	t.Fatal("condition not reached")
}

// TestPackedRuntime unpacks the app's packed runtime (pack-runtime.py output
// in resources/<platform>) the way a packaged app does on first launch,
// imports the native packages with it and runs the bridge's detect.
// HYB2_PACKED_RUNTIME names the resources directory; CI sets it.
func TestPackedRuntime(t *testing.T) {
	resources := os.Getenv("HYB2_PACKED_RUNTIME")
	if resources == "" {
		t.Skip("HYB2_PACKED_RUNTIME is not set")
	}
	archive, digest, ok, err := core.PackedRuntime(resources)
	if err != nil || !ok {
		t.Fatalf("no packed runtime in %s: %v", resources, err)
	}
	cache := t.TempDir()
	started := time.Now()
	bridge, err := core.UnpackRuntime(archive, digest, cache)
	if err != nil {
		t.Fatal(err)
	}
	t.Logf("unpacked in %.1f s", time.Since(started).Seconds())
	cmd := exec.Command(bridge.Python, "-c", "import numpy, numba, RNA; numpy.linalg.inv(numpy.eye(3)); print(numpy.__version__, numba.__version__)")
	cmd.Env = append(os.Environ(), "PYTHONDONTWRITEBYTECODE=1")
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("imports failed: %v\n%s", err, out)
	}
	t.Logf("packages: %s", out)
	rt, err := core.NewRuntime(*bridge, cache)
	if err != nil {
		t.Fatal(err)
	}
	defer rt.Shutdown()
	detected, err := rt.Call(core.Control, map[string]any{"operation": "detect"})
	if err != nil || detected["ok"] != true {
		t.Fatalf("detect: %v %v", err, detected)
	}
}
