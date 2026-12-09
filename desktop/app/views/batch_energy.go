package views

// Explore › Binding energies: the web's "HYB binding energies" batch tool
// (web/batch-tools.js). Column 3 of an imported .hyb (the ΔG of the two
// arms) is recalculated for all its records, or for those matching the
// Interactions filters, with RNAduplex (as the pipeline) or RNAcofold,
// as a `batch_energy` task (desktop/runtime/batch_energy.py).
// The task writes energies.hyb, audit.tsv, cij.tsv, parameters.json and a ZIP
// to its run folder, then switches the sample to a newly built index
// of the result. Original inputs and previous outputs are kept.

import (
	"encoding/json"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"strings"

	"github.com/egoist/mygo/ui"

	"hyb2desktop/core"
	"hyb2desktop/model"
)

// batchEngines are the web's engines: value, label and what to know.
var batchEngines = [][3]string{
	{"rnaduplex", "RNAduplex (ViennaRNA), intermolecular pairs only", "The HYB2 pipeline's default: only pairs between the two arms (bundled, 37 °C); combined arms up to 2,000 nt. Arms that form no pair keep their energy."},
	{"rnacofold", "RNAcofold (ViennaRNA), including arm-internal pairs", "ViennaRNA's MFE cofold (bundled, 37 °C), in which each arm may also pair with itself; combined arms up to 2,000 nt."},
}

// batchCost is an engine's records per job and time per record, for the
// run-time estimate, using the web's time per record (ENERGY_ENGINES msPerRecord).
type batchCost struct {
	chunk int64
	ms    float64
}

var batchEngineCost = map[string]batchCost{
	"rnaduplex": {chunk: 500, ms: 3},
	"rnacofold": {chunk: 64, ms: 15},
}

// batchNoReference is the web's note when there is no mapped FASTA.
const batchNoReference = "Load and map a reference FASTA first."

var batchRecordLabels = []string{"All records of the sample", "Records matching the Interactions filters"}

type batchEnergyState struct {
	sample, engine, records string
	err                     string
	// cpus are the CPUs tasks may use (Preferences), the task's workers;
	// counts the records of each sample (analysis_summary), by
	// batchCountKey: the project, the sample and its
	// index, so a rebuilt index or another project counts again; countsFor
	// is the project the counts are of (another one clears them).
	cpus      int
	cpusAsked bool
	countLoad loader
	counts    map[string]int64
	countsFor string
	// result is the newest finished task's result.json (keyed by task id).
	resultFor string
	result    *batchEnergyResult
	loading   bool
	cijList   ui.ListState
}

// batchEnergyResult is the part of result.json the page shows.
type batchEnergyResult struct {
	Message string            `json:"message"`
	Outputs map[string]string `json:"outputs"`
	Summary struct {
		Updated    int64  `json:"updated"`
		Unchanged  int64  `json:"unchanged"`
		Engine     string `json:"engine"`
		EngineName string `json:"engine_name"`
		Records    string `json:"records"`
		SampleID   string `json:"sample_id"`
		SourceFile string `json:"source_file"`
	} `json:"summary"`
	Cij *struct {
		EvaluatedRecords int64 `json:"evaluatedRecords"`
		RecordsWithPairs int64 `json:"recordsWithPairs"`
		SupportedPairs   int64 `json:"supportedPairs"`
		Observations     int64 `json:"observations"`
		MaximumCount     int64 `json:"maximumCount"`
		Preview          []struct {
			ReferenceI string `json:"referenceI"`
			PositionI  int64  `json:"positionI"`
			ReferenceJ string `json:"referenceJ"`
			PositionJ  int64  `json:"positionJ"`
			Count      int64  `json:"count"`
		} `json:"preview"`
	} `json:"cij"`
}

func batchEngineOf(label string) [3]string {
	for _, e := range batchEngines {
		if e[1] == label {
			return e
		}
	}
	return batchEngines[0]
}

// batchSampleLabels are the selection's imported .hyb samples: a sample
// run through the pipeline already has column 3 from that run.
func (p *explorePage) batchSampleLabels() ([]string, map[string]string) {
	var ids []string
	for _, id := range p.ids {
		if s := p.a.Project.Sample(id); s != nil && s.Reads.Format == "hyb" {
			ids = append(ids, id)
		}
	}
	return p.sampleLabels(ids)
}

const batchNoImports = "Only imported .hyb samples are offered: a sample run through the pipeline already has these energies from that run. " +
	"None of the samples in the top bar's selection is an imported .hyb."

// batchHasReference: the sample's reference is in the project, so its arms
// can be cut from it.
func (p *explorePage) batchHasReference(id string) bool {
	s := p.a.Project.Sample(id)
	return s != nil && s.ReferenceID != "" && p.a.Project.Reference(s.ReferenceID) != nil
}

// loadBatchInputs asks for the task's CPUs once and the sample's records.
func (p *explorePage) loadBatchInputs(sample string) {
	s := &p.be
	a := p.a
	if !s.cpusAsked {
		s.cpusAsked = true
		a.Go(func() func() {
			cpus := 1
			if prefs, err := a.B.Preferences(); err == nil {
				if budget, _ := prefs["budget"].(map[string]any); budget != nil {
					cpus = max(1, int(num(budget["cpu"])))
				}
			}
			return func() { s.cpus = cpus }
		})
	}
	if sample == "" {
		return
	}
	path := a.Project.Path
	if s.countsFor != path {
		s.counts, s.countsFor = nil, path
	}
	key := p.batchCountKey(sample)
	if _, done := s.counts[key]; done {
		return
	}
	p.ensure(&s.countLoad, key, func() (func(), error) {
		got, err := p.query(path, "analysis_summary", []string{sample}, core.Obj{"pairs": false})
		if err != nil {
			return nil, err
		}
		merged, _ := got["merged"].(map[string]any)
		count := int64(num(merged["records"]))
		return func() {
			if s.counts == nil {
				s.counts = map[string]int64{}
			}
			s.counts[key] = count
		}, nil
	})
}

// batchCountKey keys a sample's record count: the project, the sample and
// its index (stage time and file), as the top bar's selection stamp.
func (p *explorePage) batchCountKey(sample string) string {
	index := ""
	if s := p.a.Project.Sample(sample); s != nil {
		index = s.Stages["index"].UpdatedAt + "\x00" + s.Outputs.Index
	}
	return p.a.Project.Path + "\x00" + sample + "\x00" + index
}

// batchEstimate is the run-time estimate of all the sample's records, as the
// web's, " All N records: about … with W parallel workers here." ("" while
// unknown). The workers are counted from the jobs of the records it folds.
func batchEstimate(engine string, records int64, cpus int) string {
	cost, ok := batchEngineCost[engine]
	if !ok || records <= 0 || cpus <= 0 {
		return ""
	}
	workers := max(1, min(int64(cpus), (records+cost.chunk-1)/cost.chunk))
	ms := float64(records) * cost.ms / float64(workers)
	text := fmt.Sprintf(" All %s records: about %s with %d", FormatNumber(records), batchDuration(ms), workers)
	if workers == 1 {
		return text + " worker here."
	}
	return text + " parallel workers here."
}

// batchDuration is the web's duration(ms): seconds, minutes or hours.
func batchDuration(ms float64) string {
	seconds := max(1, math.Round(ms/1000))
	switch {
	case seconds < 90:
		return fmt.Sprintf("%.0f s", seconds)
	case seconds < 5400:
		return fmt.Sprintf("%.0f min", math.Round(seconds/60))
	}
	return fmt.Sprintf("%.1f h", seconds/3600)
}

func (p *explorePage) batchEnergyView(c *ui.Context) {
	s := &p.be
	t := c.Theme()
	labels, ids := p.batchSampleLabels()
	if s.engine == "" {
		// RNAcofold, as the pipeline
		s.engine, s.records = batchEngines[0][1], batchRecordLabels[0]
	}
	if _, ok := ids[s.sample]; !ok && len(labels) > 0 {
		s.sample = labels[0]
	}
	engine := batchEngineOf(s.engine)
	s.engine = engine[1]
	filtered := s.records == batchRecordLabels[1]
	sample := ids[s.sample]
	p.loadBatchInputs(sample)
	hasReference := sample != "" && p.batchHasReference(sample)
	ui.Scroll(c.Key("be-scroll")).Grow(1).Children(func() {
		ui.Column(c).Gap(Space3).Children(func() {
			Card(c, "HYB binding energies", func() {
				ui.Text(c, "Recalculate column 3 (ΔG of the two arms, kcal/mol, 37 °C) of an imported .hyb from its reference's arm sequences. "+
					"When complete, the analysis table uses the updated HYB and its new index. The original file stays unchanged; the updated HYB, audit and parameters are saved in the run folder.").
					FontSize(12).TextColor(t.TextMuted)
				running := cmpTaskRows(c, p.a, "batch_energy")
				if len(labels) == 0 {
					ui.Text(c, batchNoImports).FontSize(FontSmall).TextColor(t.TextMuted)
					return
				}
				ui.Row(c).Gap(Space3).Wrap().AlignItems(ui.End).Children(func() {
					picker(c, "be-sample", "Sample", &s.sample, labels, 180)
					names := make([]string, len(batchEngines))
					for i, e := range batchEngines {
						names[i] = e[1]
					}
					picker(c, "be-engine", "Engine", &s.engine, names, 300)
					picker(c, "be-records", "Records", &s.records, batchRecordLabels, 280)
					if ui.PrimaryButton(c, "Calculate binding energies").Tooltip("Runs as a task; progress and Cancel show here and in the task list").
						Disabled(running > 0 || len(labels) == 0 || !hasReference).Clicked() {
						p.runBatchEnergy(sample, engine, filtered)
					}
				})
				note := engine[2] + batchEstimate(engine[0], s.counts[p.batchCountKey(sample)], s.cpus)
				if filtered {
					note += " Records: " + nameOr(describeFilters(p.ix.applied), "the Interactions filters (none set: every record)") + "."
				}
				ui.Text(c, note).FontSize(FontSmall).TextColor(t.TextMuted)
				status := "Unmapped, antisense, ambiguous, over-limit or unselected rows retain their original energy and are listed in the audit."
				if !hasReference {
					status = batchNoReference
				}
				ui.Text(c, status).FontSize(FontSmall).TextColor(t.TextMuted)
				if s.err != "" {
					errorLine(c, s.err)
				}
			})
			p.batchEnergyResultCard(c)
		})
	})
}

func (p *explorePage) runBatchEnergy(sample string, engine [3]string, filtered bool) {
	s := &p.be
	parameters := map[string]any{"engine": engine[0], "records": "all"}
	if filtered {
		parameters["records"], parameters["filters"] = "filtered", p.ix.applied.payload()
	}
	label := "Binding energies · " + sample + " · " + engine[0]
	if smp := p.a.Project.Sample(sample); smp != nil {
		label = "Binding energies · " + smp.Label() + " · " + engine[0]
	}
	s.err = ""
	p.a.StartTask(core.TaskStartRequest{Kind: "batch_energy", SampleID: &sample, Parameters: parameters}, label, func(_ model.Task, err error) {
		if err != nil {
			s.err = "Could not start: " + ShortError(err.Error())
		}
	})
}

// latestBatchEnergy is the newest succeeded batch_energy task with an output.
func (p *explorePage) latestBatchEnergy() (model.Task, string) {
	for _, task := range p.a.TaskList() {
		if task.Kind != "batch_energy" || task.Status != "succeeded" {
			continue
		}
		if output, _ := task.Output.(string); output != "" {
			return task, output
		}
	}
	return model.Task{}, ""
}

func (p *explorePage) batchEnergyResultCard(c *ui.Context) {
	s := &p.be
	t := c.Theme()
	task, output := p.latestBatchEnergy()
	if output == "" {
		return
	}
	if s.resultFor != task.TaskID && !s.loading {
		s.loading = true
		id := task.TaskID
		p.a.Go(func() func() {
			res, err := readBatchEnergyResult(filepath.Join(filepath.Dir(output), "result.json"))
			return func() {
				s.loading, s.resultFor, s.result = false, id, res
				s.cijList = ui.ListState{}
				if err != nil {
					s.result = &batchEnergyResult{Message: "Could not read the result: " + ShortError(err.Error())}
				}
			}
		})
	}
	res := s.result
	if res == nil || s.resultFor != task.TaskID {
		return
	}
	Card(c, "", func() {
		ui.Row(c).Gap(Space2).AlignItems(ui.Center).Wrap().Children(func() {
			ui.Column(c).Grow(1).Shrink(1).MinWidth(0).Children(func() {
				ui.Text(c, p.a.TaskLabel(task)).FontSize(FontTitle).Bold()
				ui.Text(c, "Finished "+FormatTime(task.FinishedAt)+" · "+task.TaskID).FontSize(FontSmall).TextColor(t.TextMuted)
			})
			base := batchEnergyBase(res)
			if path := res.Outputs["hyb"]; path != "" && ui.Button(c, "Save updated HYB…").Clicked() {
				saveExport(p.a, "Save the updated HYB", base+".hyb", func() ([]byte, error) { return os.ReadFile(path) })
			}
			tip := "energies.hyb, audit.tsv and parameters.json"
			if res.Outputs["cij"] != "" {
				tip = "energies.hyb, audit.tsv, cij.tsv and parameters.json"
			}
			if path := res.Outputs["zip"]; path != "" && ui.Button(c, "Save HYB + audit ZIP…").Tooltip(tip).Clicked() {
				saveExport(p.a, "Save the HYB and its audit", base+".zip", func() ([]byte, error) { return os.ReadFile(path) })
			}
		})
		if res.Message != "" {
			ui.Text(c, res.Message).FontSize(FontSmall)
		}
		if dir := filepath.Dir(output); dir != "" {
			files := []string{"energies.hyb", "audit.tsv", "parameters.json", batchEnergyBase(res) + ".zip"}
			if res.Outputs["cij"] != "" {
				files = append(files, "cij.tsv")
			}
			ui.Text(c, "Files: "+strings.Join(files, ", ")+" in "+dir).
				FontSize(11).TextColor(t.TextMuted).Selectable()
		}
	})
	p.batchCijCard(c, res)
}

func (p *explorePage) batchCijCard(c *ui.Context, res *batchEnergyResult) {
	t := c.Theme()
	Card(c, "Cij pair support", func() {
		cij := res.Cij
		if cij == nil {
			ui.Text(c, "Cij was not recorded for this run. Recalculate binding energies to view pair support.").FontSize(FontSmall).TextColor(t.TextMuted)
			return
		}
		scope := "all records"
		if res.Summary.Records == "filtered" {
			scope = "records matching the Interactions filters"
		}
		ui.Row(c).Gap(Space2).AlignItems(ui.Center).Children(func() {
			ui.Text(c, res.Summary.EngineName+" · "+scope+" · "+FormatNumber(cij.EvaluatedRecords)+" evaluated records in this run.").
				FontSize(FontSmall).TextColor(t.TextMuted).Grow(1).Shrink(1).MinWidth(0)
			if path := res.Outputs["cij"]; path != "" && ui.Button(c, "Save Cij TSV…").Clicked() {
				saveExport(p.a, "Save the Cij pair counts", batchEnergyBase(res)+"-cij.tsv", func() ([]byte, error) { return os.ReadFile(path) })
			}
		})
		ui.Text(c, "Cij counts cross-arm pair observations, with weight 1 per HYB row, not read multiplicity. It is not ΔG or a candidate structure score.").
			FontSize(FontSmall).TextColor(t.TextMuted)
		if cij.EvaluatedRecords == 0 {
			ui.Text(c, "No eligible rows were calculated in this run; Cij is unavailable.").FontSize(FontSmall).TextColor(t.TextMuted)
			return
		}
		ui.Text(c, fmt.Sprintf("%s supported pairs · %s records with pairs · %s pair observations · maximum Cij %s",
			FormatNumber(cij.SupportedPairs), FormatNumber(cij.RecordsWithPairs), FormatNumber(cij.Observations), FormatNumber(cij.MaximumCount))).FontSize(FontBody).Bold()
		if cij.SupportedPairs == 0 {
			ui.Text(c, "No cross-arm support was found. Cij is 0 for all pairs; arm-internal pairs do not contribute.").FontSize(FontSmall).TextColor(t.TextMuted)
			return
		}
		ui.Text(c, fmt.Sprintf("Top %d of %s pairs, ranked by Cij. Positions are 1-based on the mapped FASTA; reversed endpoints are combined. TSV contains all nonzero pairs.",
			len(cij.Preview), FormatNumber(cij.SupportedPairs))).FontSize(FontSmall).TextColor(t.TextMuted)
		columns := []ui.TableColumn{{Title: "Reference i", MinWidth: 120}, {Title: "Position i", Width: 100, Align: ui.End},
			{Title: "Reference j", MinWidth: 120}, {Title: "Position j", Width: 100, Align: ui.End}, {Title: "Cij", Width: 70, Align: ui.End}}
		ui.Table(c.Key("be-cij-table"), &p.be.cijList, columns, len(cij.Preview), func(row, col int) {
			r := cij.Preview[row]
			values := []string{r.ReferenceI, FormatNumber(r.PositionI), r.ReferenceJ, FormatNumber(r.PositionJ), FormatNumber(r.Count)}
			ui.Text(c, values[col]).FontSize(FontSmall).SingleLine().Tooltip(values[col])
		}).Height(float32(min(len(cij.Preview), 8))*28 + 34).Label("Cij pair support")
	})
}

// batchEnergyBase names the saved files as the web's downloads.
func batchEnergyBase(res *batchEnergyResult) string {
	return "hyb2-energies-" + nameOr(res.Summary.Engine, "rnacofold")
}

func readBatchEnergyResult(path string) (*batchEnergyResult, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var res batchEnergyResult
	if err := json.Unmarshal(raw, &res); err != nil {
		return nil, fmt.Errorf("result.json: %w", err)
	}
	return &res, nil
}
