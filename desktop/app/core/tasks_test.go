package core

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestIDsAreUniqueAndSafe(t *testing.T) {
	if NewTaskID() == NewTaskID() {
		t.Fatal("task ids repeat")
	}
	if err := ValidateID(NewTaskID()); err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{"../escape", "/tmp/a", "", "a/b", "1abc", strings.Repeat("a", 65)} {
		if ValidateID(id) == nil {
			t.Fatalf("accepted %q", id)
		}
	}
}

func TestISOTimestamps(t *testing.T) {
	if got := iso(time.Unix(0, 0)); got != "1970-01-01T00:00:00.000Z" {
		t.Fatal(got)
	}
	if got := iso(time.UnixMilli(1_709_210_096_789)); got != "2024-02-29T12:34:56.789Z" {
		t.Fatal(got)
	}
}

func TestUnsupportedKindIsRejected(t *testing.T) {
	run := "/p/runs/a"
	// cplfold, pipeline and analysis_index: kinds of earlier versions, whose
	// runs an old project may still hold; resuming one is refused.
	for _, kind := range []string{"sh", "cplfold", "pipeline", "analysis_index"} {
		request := TaskStartRequest{ProjectPath: "/p", Kind: kind, SampleID: ptr("ZAFR_REP1")}
		if _, err := TaskPayload(request, "/p", "a", run, big()); err == nil || err.Error() != unsupportedKind {
			t.Fatalf("%s: %v", kind, err)
		}
	}
}

func TestSampleKindsMapToBridgeOperations(t *testing.T) {
	run := "/p/runs/a"
	for kind, operation := range map[string]string{
		"sample_pipeline": "sample_pipeline_run",
	} {
		request := TaskStartRequest{ProjectPath: "/p", Kind: kind}
		if _, err := TaskPayload(request, "/p", "a", run, big()); err == nil {
			t.Fatalf("%s without sample accepted", kind)
		}
		for _, bad := range []string{"", "  ", "../x", "1abc", "a/b", strings.Repeat("a", 65)} {
			request.SampleID = ptr(bad)
			if _, err := TaskPayload(request, "/p", "a", run, big()); err == nil {
				t.Fatalf("%s accepted %q", kind, bad)
			}
		}
		request.SampleID = ptr("ZAFR_REP1")
		payload, err := TaskPayload(request, "/p", "a", run, big())
		if err != nil {
			t.Fatal(err)
		}
		assertJSON(t, payload, `{"operation":"`+operation+`","project_path":"/p","sample_id":"ZAFR_REP1","task_id":"a","run_dir":"/p/runs/a"}`)
	}
}

func TestCompareRequestsAreValidated(t *testing.T) {
	run := "/p/runs/a"
	good := TaskStartRequest{
		ProjectPath: "/p", Kind: "compare",
		SamplesOne: []string{"ZAFR_REP1", "ZAFR_REP2"},
		SamplesTwo: []string{"ZBRA_REP1", "ZBRA_REP2"},
		Parameters: map[string]any{"min_count": 2},
	}
	if claim, err := ClaimFor(good, big()); err != nil || claim != (Budget{big().CPU, 3072}) {
		t.Fatalf("claim %v %v", claim, err)
	}
	if idPrefix("compare") != "compare-" {
		t.Fatal("prefix")
	}
	payload, err := TaskPayload(good, "/p", "a", run, big())
	if err != nil {
		t.Fatal(err)
	}
	assertJSON(t, payload, `{"operation":"compare_run","project_path":"/p","samples_one":["ZAFR_REP1","ZAFR_REP2"],
		"samples_two":["ZBRA_REP1","ZBRA_REP2"],"parameters":{"min_count":2},"task_id":"a","run_dir":"/p/runs/a"}`)
	edits := []func(*TaskStartRequest){
		func(r *TaskStartRequest) { r.SamplesOne = nil },
		func(r *TaskStartRequest) { r.SamplesTwo = []string{} },
		func(r *TaskStartRequest) { r.SamplesOne = []string{"ZAFR_REP1"}; r.SamplesTwo = []string{"ZBRA_REP1"} },
		func(r *TaskStartRequest) { r.SamplesTwo = []string{"ZAFR_REP1", "ZBRA_REP1"} },
		func(r *TaskStartRequest) { r.SamplesOne = []string{"../x", "ZAFR_REP2"} },
		func(r *TaskStartRequest) { r.Parameters = []any{1} },
	}
	for i, edit := range edits {
		request := good
		edit(&request)
		if _, err := TaskPayload(request, "/p", "a", run, big()); err == nil {
			t.Fatalf("bad request %d accepted", i)
		}
	}
}

func TestStructureReferenceOnlyValidation(t *testing.T) {
	good := TaskStartRequest{Kind: "structure", Engine: ptr("viennarna"), GeneID: ptr("A"), Mode: ptr("genome"),
		Parameters: Obj{"reference_id": "ref", "temperature": 30}}
	payload, err := TaskPayload(good, "/p", "a", "/p/runs/a", big())
	if err != nil || payload["reference_id"] != "ref" || good.Parameters.(Obj)["reference_id"] != "ref" {
		t.Fatalf("reference-only payload: %v %v", payload, err)
	}
	assertJSON(t, payload["parameters"], `{"temperature":30}`)
	assertJSON(t, payload["sample_ids"], `[]`)
	for i, edit := range []func(*TaskStartRequest){
		func(r *TaskStartRequest) { r.Engine = nil },
		func(r *TaskStartRequest) { r.Engine = ptr("cplfold") },
		func(r *TaskStartRequest) { r.Engine = ptr("comrades") },
		func(r *TaskStartRequest) { r.Engine = ptr("iris") },
		func(r *TaskStartRequest) { r.SampleIDs = []string{"one"} },
		func(r *TaskStartRequest) { r.Source, r.Sequence = ptr("paste"), ptr("ACGUACGUACGU") },
		func(r *TaskStartRequest) { r.Parameters = Obj{"reference_id": "../ref"} },
		func(r *TaskStartRequest) { r.Parameters = nil },
	} {
		request := good
		edit(&request)
		if _, err := TaskPayload(request, "/p", "a", "/p/runs/a", big()); err == nil {
			t.Fatalf("invalid reference request %d accepted", i)
		}
	}
}

func TestStructureReferenceOnlyRuntime(t *testing.T) {
	s := newTestService(t)
	project := createProject(t, s)
	file := filepath.Join(t.TempDir(), "ref.fa")
	a, b := strings.Repeat("ACGU", 15), strings.Repeat("GCAA", 15)
	if err := os.WriteFile(file, []byte(">A\n"+a+"\n>B\n"+b+"\n"), 0600); err != nil {
		t.Fatal(err)
	}
	added, err := s.ProjectOp(project, "add_reference", Obj{"source": file, "mode": "copied"})
	if err != nil {
		t.Fatal(err)
	}
	ref := added["reference"].(Obj)["id"]
	for name, target := range map[string]string{"A": "B", "B": ""} {
		if _, err := s.ProjectOp(project, "set_reference_match", Obj{"reference_id": ref, "rna": name, "sequence": target}); err != nil {
			t.Fatal(err)
		}
	}
	for name, want := range map[string]string{"A": b, "\x00fasta:A": a, "\x00fasta:B": b} {
		preview, err := s.ProjectOp(project, "read_reference_sequence", Obj{"reference_id": ref, "name": name})
		if err != nil || preview["sequence"] != want {
			t.Fatalf("preview %q: %v %v", name, preview, err)
		}
	}
	for _, mode := range []string{"genome", "cofold"} {
		want := a
		req := TaskStartRequest{ProjectPath: project, Kind: "structure", Engine: ptr("viennarna"), GeneID: ptr("A"), Mode: &mode,
			Parameters: Obj{"reference_id": ref}, MemMB: ptr(uint64(512))}
		if mode == "cofold" {
			req.Regions = []Region{{GeneID: "A", Start: 1, End: 60}, {GeneID: "B", Start: 1, End: 60}}
			want += "&" + b
		}
		snap, err := s.StartTask(req)
		if err != nil {
			t.Fatal(err)
		}
		id := snap["task_id"].(string)
		if snap = waitTask(t, s, project, id, time.Minute); snap["status"] != "succeeded" {
			t.Fatal(snap)
		}
		waitRegistration(t, s, project, id, "registered")
		out := filepath.Join(project, "structures", id)
		dbn, err := os.ReadFile(filepath.Join(out, "structure.dbn"))
		if err != nil || !slices.Contains(strings.Fields(string(dbn)), want) {
			t.Fatalf("%s: %s %v", mode, dbn, err)
		}
		meta := readJSON(t, filepath.Join(out, "meta.json"))
		t.Log(mode, meta["engine"], meta["engine_version"], meta["evidence_inputs"], strings.Split(string(dbn), "\n")[0])
		assertJSON(t, meta["evidence_inputs"].(Obj)["samples"], `[]`)
		assertJSON(t, meta["evidence_inputs"].(Obj)["hyb"], `[]`)
	}
}

func TestStructureRequestsAreValidated(t *testing.T) {
	run := "/p/runs/a"
	good := TaskStartRequest{
		ProjectPath: "/p", Kind: "structure",
		SampleIDs:  []string{"ZAFR_REP1", "ZAFR_REP2"},
		GeneID:     ptr("ZIKV_African"),
		Mode:       ptr("windows"),
		Windows:    []Window{{Start: 100, End: 400}},
		Parameters: map[string]any{"pseudoknots": true},
		Workers:    ptr(uint32(2)),
	}
	claim, err := ClaimFor(good, big())
	if err != nil || claim != (Budget{2, 4096}) {
		t.Fatalf("claim %v %v", claim, err)
	}
	payload, err := TaskPayload(good, "/p", "a", run, claim)
	if err != nil {
		t.Fatal(err)
	}
	assertJSON(t, payload, `{"operation":"structure_run","project_path":"/p","sample_ids":["ZAFR_REP1","ZAFR_REP2"],
		"gene_id":"ZIKV_African","mode":"windows","windows":[{"start":100,"end":400}],
		"parameters":{"pseudoknots":true},"workers":2,"task_id":"a","run_dir":"/p/runs/a"}`)
	genome := good
	genome.Mode, genome.Windows, genome.Workers, genome.Parameters = ptr("genome"), nil, nil, nil
	claim, err = ClaimFor(genome, big())
	if err != nil || claim.CPU != 4 {
		t.Fatalf("genome claim %v %v", claim, err)
	}
	payload, err = TaskPayload(genome, "/p", "a", run, claim)
	if err != nil {
		t.Fatal(err)
	}
	assertJSON(t, payload["windows"], `[]`)
	assertJSON(t, payload["workers"], `4`)
	assertJSON(t, payload["parameters"], `{}`)
	if _, ok := payload["engine"]; ok {
		t.Fatalf("engine sent by default: %v", payload)
	}
	vienna := genome
	vienna.Engine = ptr("viennarna")
	payload, err = TaskPayload(vienna, "/p", "a", run, claim)
	if err != nil || payload["engine"] != "viennarna" {
		t.Fatalf("vienna payload %v %v", payload, err)
	}
	// IRIS: one reference region, the whole RNA or one window
	irisReq := good
	irisReq.Engine, irisReq.Parameters = ptr("iris"), map[string]any{"K": 2, "C": 20, "fraction": 0.75, "kRange": "4 5 6 7"}
	if payload, err = TaskPayload(irisReq, "/p", "a", run, claim); err != nil || payload["engine"] != "iris" || payload["mode"] != "windows" {
		t.Fatalf("iris payload %v %v", payload, err)
	}
	for i, edit := range []func(*TaskStartRequest){
		func(r *TaskStartRequest) { r.Windows = []Window{{Start: 1, End: 300}, {Start: 400, End: 600}} },
		func(r *TaskStartRequest) {
			r.Mode, r.Regions = ptr("paired"), []Region{{GeneID: "G", Start: 1, End: 30}, {GeneID: "G", Start: 50, End: 90}}
		},
		func(r *TaskStartRequest) {
			r.Mode, r.Windows, r.Source, r.Sequence = ptr("genome"), nil, ptr("paste"), ptr("ACGU")
		},
	} {
		request := irisReq
		edit(&request)
		if _, err := TaskPayload(request, "/p", "a", run, big()); err == nil {
			t.Fatalf("bad iris request %d accepted", i)
		}
	}
	// CPLcofold: two regions as two strands
	cofold := genome
	cofold.Engine, cofold.Mode = ptr("cplcofold"), ptr("cofold")
	cofold.Regions = []Region{{GeneID: "ZIKV_African", Start: 1, End: 45}, {GeneID: "ZIKV_African", Start: 1086, End: 1134}}
	payload, err = TaskPayload(cofold, "/p", "a", run, claim)
	if err != nil || payload["engine"] != "cplcofold" || payload["mode"] != "cofold" {
		t.Fatalf("cofold payload %v %v", payload, err)
	}
	assertJSON(t, payload["regions"], `[{"gene_id":"ZIKV_African","start":1,"end":45},{"gene_id":"ZIKV_African","start":1086,"end":1134}]`)
	for i, edit := range []func(*TaskStartRequest){
		func(r *TaskStartRequest) { r.Regions = r.Regions[:1] },
		func(r *TaskStartRequest) { r.Engine = ptr("cplfold") },
		func(r *TaskStartRequest) { r.Mode = ptr("genome") },
		func(r *TaskStartRequest) { r.Windows = []Window{{Start: 1, End: 30}} },
		func(r *TaskStartRequest) { r.Regions = []Region{{GeneID: "a\nb", Start: 1, End: 30}, r.Regions[1]} },
		func(r *TaskStartRequest) { r.Regions = []Region{{GeneID: "G", Start: 0, End: 30}, r.Regions[1]} },
	} {
		request := cofold
		request.Regions = append([]Region(nil), cofold.Regions...)
		edit(&request)
		if _, err := TaskPayload(request, "/p", "a", run, big()); err == nil {
			t.Fatalf("bad cofold request %d accepted", i)
		}
	}
	// COMRADES of two regions joined by the spacer
	paired := cofold
	paired.Engine, paired.Mode = ptr("comrades"), ptr("paired")
	if payload, err = TaskPayload(paired, "/p", "a", run, claim); err != nil || payload["mode"] != "paired" || payload["regions"] == nil {
		t.Fatalf("paired payload %v %v", payload, err)
	}
	paired.Engine = ptr("viennarna")
	if _, err := TaskPayload(paired, "/p", "a", run, claim); err == nil {
		t.Fatal("paired accepted for ViennaRNA MFE")
	}
	// A pasted or HYB record sequence: one strand folded whole, or two with CPLcofold
	pasted := genome
	pasted.Source, pasted.Sequence, pasted.GeneID = ptr("paste"), ptr("ACGUACGUACGU"), ptr("pasted_sequence")
	if payload, err = TaskPayload(pasted, "/p", "a", run, claim); err != nil || payload["source"] != "paste" ||
		payload["sequence"] != "ACGUACGUACGU" || payload["sequence_two"] != nil {
		t.Fatalf("pasted payload %v %v", payload, err)
	}
	strands := cofold
	strands.Regions, strands.Source = nil, ptr("paste")
	strands.Sequence, strands.SequenceTwo = ptr("GGGGAAAACC"), ptr("GGUUUUCCCC")
	if payload, err = TaskPayload(strands, "/p", "a", run, claim); err != nil || payload["sequence_two"] != "GGUUUUCCCC" ||
		payload["regions"] != nil {
		t.Fatalf("pasted strands payload %v %v", payload, err)
	}
	singleBases := strands
	singleBases.Sequence, singleBases.SequenceTwo = ptr("G"), ptr("C")
	if payload, err = TaskPayload(singleBases, "/p", "a", run, claim); err != nil {
		t.Fatal(err)
	}
	assertJSON(t, payload, `{"operation":"structure_run","project_path":"/p","sample_ids":["ZAFR_REP1","ZAFR_REP2"],
		"gene_id":"ZIKV_African","engine":"cplcofold","mode":"cofold","windows":[],"parameters":{},
		"source":"paste","sequence":"G","sequence_two":"C","workers":4,"task_id":"a","run_dir":"/p/runs/a"}`)
	for i, edit := range []func(*TaskStartRequest){
		func(r *TaskStartRequest) { r.Source = ptr("clipboard") },
		func(r *TaskStartRequest) { r.Source = nil },
		func(r *TaskStartRequest) { r.Sequence = ptr("  ") },
		func(r *TaskStartRequest) { r.Mode, r.Windows = ptr("windows"), []Window{{Start: 1, End: 30}} },
		func(r *TaskStartRequest) { r.SequenceTwo = ptr("ACGU") },
		func(r *TaskStartRequest) { r.Sequence = ptr(strings.Repeat("A", maxSequenceNT+1)) },
		func(r *TaskStartRequest) {
			r.Source, r.Engine, r.Mode, r.SequenceTwo = ptr("record"), ptr("cplcofold"), ptr("cofold"), ptr("ACGUACGUAC")
		},
		func(r *TaskStartRequest) {
			r.Engine, r.Mode, r.Regions = ptr("comrades"), ptr("paired"), cofold.Regions
		},
	} {
		request := pasted
		edit(&request)
		if _, err := TaskPayload(request, "/p", "a", run, big()); err == nil {
			t.Fatalf("bad pasted request %d accepted", i)
		}
	}
	regions := good
	regions.Regions = cofold.Regions
	if _, err := TaskPayload(regions, "/p", "a", run, big()); err == nil {
		t.Fatal("regions accepted outside cofold mode")
	}
	edits := []func(*TaskStartRequest){
		func(r *TaskStartRequest) { r.Engine = ptr("unafold") },
		func(r *TaskStartRequest) { r.SampleIDs = nil },
		func(r *TaskStartRequest) { r.SampleIDs = []string{} },
		func(r *TaskStartRequest) { r.SampleIDs = []string{"../x"} },
		func(r *TaskStartRequest) { r.SampleIDs = []string{"a", "a"} },
		func(r *TaskStartRequest) { r.GeneID = nil },
		func(r *TaskStartRequest) { r.GeneID = ptr("a\nb") },
		func(r *TaskStartRequest) { r.Mode = nil },
		func(r *TaskStartRequest) { r.Mode = ptr("both") },
		func(r *TaskStartRequest) { r.Windows = nil },
		func(r *TaskStartRequest) { r.Windows = []Window{{Start: 5, End: 4}} },
		func(r *TaskStartRequest) { r.Mode = ptr("genome") },
		func(r *TaskStartRequest) { r.Workers = ptr(uint32(0)) },
		func(r *TaskStartRequest) { r.Parameters = []any{1} },
	}
	for i, edit := range edits {
		request := good
		edit(&request)
		if _, err := TaskPayload(request, "/p", "a", run, big()); err == nil {
			t.Fatalf("bad request %d accepted", i)
		}
	}
	// 5-5 is a valid closed interval. The runtime, not Core's payload
	// protocol, enforces the minimum length for explicit reference windows.
	singleBaseWindow := good
	singleBaseWindow.Windows = []Window{{Start: 5, End: 5}}
	if payload, err = TaskPayload(singleBaseWindow, "/p", "a", run, big()); err != nil {
		t.Fatal(err)
	}
	assertJSON(t, payload, `{"operation":"structure_run","project_path":"/p","sample_ids":["ZAFR_REP1","ZAFR_REP2"],
		"gene_id":"ZIKV_African","mode":"windows","windows":[{"start":5,"end":5}],
		"parameters":{"pseudoknots":true},"workers":2,"task_id":"a","run_dir":"/p/runs/a"}`)
	// Unknown window fields are rejected at deserialization.
	if _, err := DecodeTaskStartRequest([]byte(`{"project_path":"/p","kind":"structure","windows":[{"start":1,"end":2,"x":3}]}`)); err == nil {
		t.Fatal("unknown window field accepted")
	}
	if r, err := DecodeTaskStartRequest([]byte(`{"project_path":"/p","kind":"structure","windows":[{"start":1,"end":2}]}`)); err != nil || r.Windows[0] != (Window{1, 2}) {
		t.Fatalf("%v %v", r, err)
	}
}

func TestStructureRegionCoordinatesArePositiveClosedIntervals(t *testing.T) {
	cases := []struct {
		name        string
		regions     []Region
		wantRegions string
		wantError   string
	}{
		{"one-plus-four", []Region{{"A", 1, 1}, {"B", 5, 8}},
			`[{"gene_id":"A","start":1,"end":1},{"gene_id":"B","start":5,"end":8}]`, ""},
		{"four-plus-one", []Region{{"A", 1, 4}, {"B", 5, 5}},
			`[{"gene_id":"A","start":1,"end":4},{"gene_id":"B","start":5,"end":5}]`, ""},
		{"one-plus-one", []Region{{"A", 1, 1}, {"B", 5, 5}},
			`[{"gene_id":"A","start":1,"end":1},{"gene_id":"B","start":5,"end":5}]`, ""},
		{"four-plus-four", []Region{{"A", 1, 4}, {"B", 5, 8}},
			`[{"gene_id":"A","start":1,"end":4},{"gene_id":"B","start":5,"end":8}]`, ""},
		{"first-zero-start", []Region{{"A", 0, 4}, {"B", 5, 8}}, "",
			"structure region A:0-4 must have 1 <= start <= end"},
		{"second-zero-start", []Region{{"A", 1, 4}, {"B", 0, 8}}, "",
			"structure region B:0-8 must have 1 <= start <= end"},
		{"first-zero-end", []Region{{"A", 1, 0}, {"B", 5, 8}}, "",
			"structure region A:1-0 must have 1 <= start <= end"},
		{"second-zero-end", []Region{{"A", 1, 4}, {"B", 5, 0}}, "",
			"structure region B:5-0 must have 1 <= start <= end"},
		{"first-reversed", []Region{{"A", 4, 1}, {"B", 5, 8}}, "",
			"structure region A:4-1 must have 1 <= start <= end"},
		{"second-reversed", []Region{{"A", 1, 4}, {"B", 8, 5}}, "",
			"structure region B:8-5 must have 1 <= start <= end"},
	}
	for _, protocol := range []struct{ engine, mode string }{{"cplcofold", "cofold"}, {"viennarna", "cofold"}, {"comrades", "paired"}} {
		for _, tc := range cases {
			t.Run(protocol.engine+"/"+tc.name, func(t *testing.T) {
				request := TaskStartRequest{ProjectPath: "/p", Kind: "structure", SampleIDs: []string{"sample"},
					GeneID: ptr("A"), Engine: ptr(protocol.engine), Mode: ptr(protocol.mode), Regions: tc.regions}
				payload, err := TaskPayload(request, "/p", "a", "/p/runs/a", big())
				if tc.wantError != "" {
					if err == nil || err.Error() != tc.wantError || payload != nil {
						t.Fatalf("payload %v, error %v; want nil payload and %q", payload, err, tc.wantError)
					}
					return
				}
				if err != nil {
					t.Fatal(err)
				}
				assertJSON(t, payload, `{"operation":"structure_run","project_path":"/p","sample_ids":["sample"],
					"gene_id":"A","engine":"`+protocol.engine+`","mode":"`+protocol.mode+`","windows":[],
					"regions":`+tc.wantRegions+`,"parameters":{},"workers":4,"task_id":"a","run_dir":"/p/runs/a"}`)
			})
		}
	}
}

func TestStructureWindowCoordinatesArePositiveClosedIntervals(t *testing.T) {
	cases := []struct {
		name       string
		window     Window
		wantWindow string
		wantError  string
	}{
		{"single-base", Window{1, 1}, `{"start":1,"end":1}`, ""},
		{"multi-base", Window{1, 4}, `{"start":1,"end":4}`, ""},
		{"zero-start", Window{0, 4}, "", "structure window 0-4 must have 1 <= start <= end"},
		{"both-zero", Window{0, 0}, "", "structure window 0-0 must have 1 <= start <= end"},
		{"zero-end", Window{1, 0}, "", "structure window 1-0 must have 1 <= start <= end"},
		{"reversed", Window{5, 4}, "", "structure window 5-4 must have 1 <= start <= end"},
	}
	for _, engine := range []string{"cplfold", "viennarna", "comrades", "iris"} {
		for _, tc := range cases {
			t.Run(engine+"/"+tc.name, func(t *testing.T) {
				request := TaskStartRequest{ProjectPath: "/p", Kind: "structure", SampleIDs: []string{"sample"},
					GeneID: ptr("A"), Engine: ptr(engine), Mode: ptr("windows"), Windows: []Window{tc.window}}
				payload, err := TaskPayload(request, "/p", "a", "/p/runs/a", big())
				if tc.wantError != "" {
					if err == nil || err.Error() != tc.wantError || payload != nil {
						t.Fatalf("payload %v, error %v; want nil payload and %q", payload, err, tc.wantError)
					}
					return
				}
				if err != nil {
					t.Fatal(err)
				}
				assertJSON(t, payload, `{"operation":"structure_run","project_path":"/p","sample_ids":["sample"],
					"gene_id":"A","engine":"`+engine+`","mode":"windows","windows":[`+tc.wantWindow+`],
					"parameters":{},"workers":4,"task_id":"a","run_dir":"/p/runs/a"}`)
			})
		}
	}
}

func TestClaimsHaveKindDefaultsAndBoundedOverrides(t *testing.T) {
	budget := big()
	claim := func(r TaskStartRequest) Budget {
		t.Helper()
		c, err := ClaimFor(r, budget)
		if err != nil {
			t.Fatal(err)
		}
		return c
	}
	for kind, want := range map[string]Budget{
		"sample_pipeline":  {4, 4096},
		"structure":        {4, 4096},
		"validate_project": {1, 256},
		"energy":           {1, 1024},
	} {
		if got := claim(TaskStartRequest{Kind: kind}); got != want {
			t.Fatalf("%s: %v", kind, got)
		}
	}
	structure := TaskStartRequest{Kind: "structure", Workers: ptr(uint32(64)), MemMB: ptr(uint64(6000))}
	if got := claim(structure); got != (Budget{4, 6000}) {
		t.Fatalf("structure %v", got)
	}
	overridden := TaskStartRequest{Kind: "sample_pipeline", CPU: ptr(uint32(2)), MemMB: ptr(uint64(100))}
	if got := claim(overridden); got != (Budget{2, 100}) {
		t.Fatalf("overridden %v", got)
	}
	for _, bad := range []TaskStartRequest{
		{Kind: "validate_project", CPU: ptr(uint32(0))},
		{Kind: "validate_project", CPU: ptr(uint32(5))},
		{Kind: "validate_project", MemMB: ptr(uint64(0))},
		{Kind: "validate_project", MemMB: ptr(uint64(8001))},
	} {
		if _, err := ClaimFor(bad, budget); err == nil {
			t.Fatalf("accepted %+v", bad)
		}
	}
	// Defaults never exceed a small budget.
	if got, _ := ClaimFor(TaskStartRequest{Kind: "sample_pipeline"}, Budget{1, 512}); got != (Budget{1, 512}) {
		t.Fatalf("small %v", got)
	}
}

func TestAdmissionIsFIFOWithHeadBlocking(t *testing.T) {
	budget := big()
	idle := Budget{}
	ids := func(v []admitted) []string {
		out := []string{}
		for _, a := range v {
			out = append(out, a.id)
		}
		return out
	}
	// Submission order is seq, not slice order.
	queue := []queuedTask{{2, "c", Budget{1, 100}, ""}, {0, "a", Budget{3, 100}, ""}, {1, "b", Budget{3, 100}, ""}}
	// `b` does not fit after `a`; the small `c` must not overtake it.
	if got := ids(admit(queue, idle, budget)); !slices.Equal(got, []string{"a"}) {
		t.Fatal(got)
	}
	if got := admit(queue, Budget{2, 0}, budget); len(got) != 0 {
		t.Fatal(got)
	}
	if got := ids(admit(queue, Budget{1, 0}, budget)); !slices.Equal(got, []string{"a"}) {
		t.Fatal(got)
	}
	// Memory blocks as well as cpu.
	queue = []queuedTask{{0, "m", Budget{1, 5000}, ""}, {1, "n", Budget{1, 10}, ""}}
	if got := admit(queue, Budget{0, 4000}, budget); len(got) != 0 {
		t.Fatal(got)
	}
	if got := ids(admit(queue, idle, budget)); !slices.Equal(got, []string{"m", "n"}) {
		t.Fatal(got)
	}
	// An oversized claim is clamped and runs alone instead of deadlocking.
	queue = []queuedTask{{0, "huge", Budget{64, 1 << 20}, ""}}
	if got := admit(queue, idle, budget); len(got) != 1 || got[0] != (admitted{"huge", budget}) {
		t.Fatal(got)
	}
	if got := admit(queue, Budget{1, 0}, budget); len(got) != 0 {
		t.Fatal(got)
	}
}

func TestEarlyStartOfTheNextSample(t *testing.T) {
	budget := Budget{10, 16000}
	full := Budget{10, 4096}
	next := []queuedTask{{1, "s2", full, "sample_pipeline"}, {2, "s3", full, "sample_pipeline"}}
	// One sample runs: the next one starts early (only the head).
	if got := earlyStart(next, []string{"sample_pipeline"}, full, budget); got == nil || *got != (admitted{"s2", full}) {
		t.Fatal(got)
	}
	// Two already run, or something else runs, or nothing runs (then the
	// normal admission starts it): no early start.
	for _, running := range [][]string{{"sample_pipeline", "sample_pipeline"}, {"structure"}, {"sample_pipeline", "compare"}, nil} {
		if got := earlyStart(next, running, full, budget); got != nil {
			t.Fatalf("%v: %v", running, got)
		}
	}
	// The head must be a sample pipeline (FIFO is kept) and fit in memory.
	if got := earlyStart([]queuedTask{{0, "f", full, "structure"}, {1, "s", full, "sample_pipeline"}}, []string{"sample_pipeline"}, full, budget); got != nil {
		t.Fatal(got)
	}
	if got := earlyStart(next, []string{"sample_pipeline"}, Budget{10, 14000}, budget); got != nil {
		t.Fatal(got)
	}
}

func TestProgressIsPassedThrough(t *testing.T) {
	s := testScheduler(t, 0, 0)
	project := tempProject(t)
	dir := filepath.Join(project, "runs", "with-progress")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	write := func(name, text string) {
		if err := os.WriteFile(filepath.Join(dir, name), []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write("status.json", `{"task_id":"with-progress","kind":"sample_pipeline","status":"succeeded","started_at":"2024-01-01T00:00:00.000Z"}`)
	progress := `{"stage":"bowtie2","detail":"mapping","bytes_done":10,"bytes_total":100,"updated_at":"2024-01-01T00:00:01.000Z"}`
	write("progress.json", progress)
	snap, err := s.Status("with-progress", project)
	if err != nil {
		t.Fatal(err)
	}
	assertJSON(t, snap["progress"], progress)
	if snap["claim"] != nil || snap["resumed_from"] != nil {
		t.Fatalf("missing keys are not null: %v", snap)
	}
	listed, err := s.List(project)
	if err != nil || len(listed) != 1 {
		t.Fatalf("%v %v", listed, err)
	}
	assertJSON(t, listed[0]["progress"], progress)
	// Partial writes or non-objects are reported as no progress.
	write("progress.json", `{"stage":`)
	if snap, _ := s.Status("with-progress", project); snap["progress"] != nil {
		t.Fatal("partial progress passed through")
	}
	write("progress.json", `[1]`)
	if snap, _ := s.Status("with-progress", project); snap["progress"] != nil {
		t.Fatal("non-object progress passed through")
	}
	if err := os.Remove(filepath.Join(dir, "progress.json")); err != nil {
		t.Fatal(err)
	}
	if snap, _ := s.Status("with-progress", project); snap["progress"] != nil {
		t.Fatal("missing progress is not null")
	}
	// The persisted record never contains progress.
	if _, ok := readJSON(t, filepath.Join(dir, "status.json"))["progress"]; ok {
		t.Fatal("progress persisted")
	}
}

func TestPrepareRejectsInvalidRequestsWithoutARunDir(t *testing.T) {
	s := testScheduler(t, 0, 0)
	project := tempProject(t)
	for _, request := range []TaskStartRequest{
		{Kind: "sh"},
		{Kind: "sample_pipeline"},
		{Kind: "validate_project", CPU: ptr(^uint32(0))},
	} {
		if _, err := s.Prepare(request, project, nil); err == nil {
			t.Fatalf("accepted %+v", request)
		}
	}
	if entries, err := os.ReadDir(filepath.Join(project, "runs")); err == nil && len(entries) != 0 {
		t.Fatal("a run directory was reserved")
	}
}

func TestChildCommandPassesResultFile(t *testing.T) {
	request := filepath.Join("/p", "runs", "t", "task-request.json")
	cmd := BridgeCommand("py", "/r", request, []string{"X=1"})
	want := []string{"-m", "desktop.runtime.bridge", "--repo-root", "/r", "--request", request,
		"--result-file", filepath.Join("/p", "runs", "t", "result.json")}
	if !slices.Equal(cmd.Args[1:], want) || cmd.Dir != "/r" {
		t.Fatalf("args %v dir %s", cmd.Args, cmd.Dir)
	}
	if cmd.Env[len(cmd.Env)-1] != "X=1" {
		t.Fatal("env not passed")
	}
}

func TestListMarksStaleRunningAsInterrupted(t *testing.T) {
	s := testScheduler(t, 0, 0)
	project := tempProject(t)
	runs := filepath.Join(project, "runs")
	for _, item := range [][3]string{
		{"old-done", "succeeded", "2024-01-01T00:00:00.000Z"},
		{"stale-run", "running", "2024-06-01T00:00:00.000Z"},
		{"stale-queue", "queued", "2024-03-01T00:00:00.000Z"},
	} {
		dir := filepath.Join(runs, item[0])
		if err := os.MkdirAll(dir, 0o755); err != nil {
			t.Fatal(err)
		}
		// cplfold: a kind of earlier versions; List still reads its runs.
		data, _ := json.Marshal(Obj{"task_id": item[0], "kind": "cplfold", "status": item[1], "started_at": item[2]})
		if err := os.WriteFile(filepath.Join(dir, "status.json"), data, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.MkdirAll(filepath.Join(runs, "analysis-without-status"), 0o755); err != nil {
		t.Fatal(err)
	}
	tasks, err := s.List(project)
	if err != nil {
		t.Fatal(err)
	}
	if len(tasks) != 3 || tasks[0]["task_id"] != "stale-run" || tasks[0]["status"] != "interrupted" ||
		tasks[1]["status"] != "interrupted" || tasks[2]["status"] != "succeeded" {
		t.Fatalf("listed %v", tasks)
	}
	if readJSON(t, filepath.Join(runs, "stale-run", "status.json"))["status"] != "interrupted" {
		t.Fatal("interrupted status not saved")
	}
	if snap, err := s.Status("stale-run", project); err != nil || snap["status"] != "interrupted" {
		t.Fatalf("%v %v", snap, err)
	}
	if _, err := s.Status("missing", project); err == nil {
		t.Fatal("missing task found")
	}
	if _, err := s.List(t.TempDir()); err == nil {
		t.Fatal("listed a directory without project.json")
	}
}

func TestEnergyRequestsAreValidated(t *testing.T) {
	run := "/p/runs/a"
	good := TaskStartRequest{ProjectPath: "/p", Kind: "energy", ComparisonID: ptr("compare-1"),
		Parameters: map[string]any{"length": 40, "padj": 0.01}}
	if idPrefix("energy") != "energy-" {
		t.Fatal("prefix")
	}
	payload, err := TaskPayload(good, "/p", "a", run, big())
	if err != nil {
		t.Fatal(err)
	}
	assertJSON(t, payload, `{"operation":"energy_run","project_path":"/p","comparison_id":"compare-1",
		"parameters":{"length":40,"padj":0.01},"task_id":"a","run_dir":"/p/runs/a"}`)
	for i, edit := range []func(*TaskStartRequest){
		func(r *TaskStartRequest) { r.ComparisonID = nil },
		func(r *TaskStartRequest) { r.ComparisonID = ptr("../x") },
		func(r *TaskStartRequest) { r.Parameters = "40" },
	} {
		request := good
		edit(&request)
		if _, err := TaskPayload(request, "/p", "a", run, big()); err == nil {
			t.Fatalf("bad request %d accepted", i)
		}
	}
}
