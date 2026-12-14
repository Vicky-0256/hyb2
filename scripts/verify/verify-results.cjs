#!/usr/bin/env node
// Checks web/results.js, the result record behind the Report page and its
// exports:
//   - a step that did not run is not_run and its results are null, never 0;
//   - the Report page's status chips and "Results at a glance" values, the
//     Markdown report, summary.json and the TSV tables agree with the record;
//   - the one result package has report.md, evidence.json, every table
//     (all filtered records, no bounded interactions_top.tsv), structure and
//     figure SVG; the manifest's sizes and SHA-256 match the files; the ZIP
//     reads back byte for byte.
// The same checks on the real ZAFR vs ZASI example run in verify-example.cjs.
"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const schemaCheck = require("./json-schema-lite.cjs");

const repository = path.resolve(__dirname, "..", "..");
const web = function (file) { return path.join(repository, "web", file); };

function load(context, files) {
  files.forEach(function (file) {
    vm.runInContext(fs.readFileSync(web(file), "utf8"), context, { filename: file });
  });
}

const context = vm.createContext({
  Intl, Number, String, Boolean, Object, Array, Math, Date, RegExp, Set, Map, WeakMap, JSON, Promise, Uint8Array, Uint32Array, DataView, TextEncoder, Blob,
  crypto: globalThis.crypto, console,
  window: {}
});
context.window.window = context.window;
context.window.crypto = globalThis.crypto;
context.window.HYB2_BUILD = { commit: "0123456789abcdef0123" };
context.window.Hyb2Data = {
  recordsToCsv: function (records) {
    return ["sequence_id,rna_1,rna_1_start,rna_1_end,rna_2,rna_2_start,rna_2_end,support_count,dG,overlap_score,homodimer_overlap_ge_5,chimera_type,chimera_type_source"].concat(records.map(function (r) {
      return [r.id, r.rnaOne, r.rnaOneStart, r.rnaOneEnd, r.rnaTwo, r.rnaTwoStart, r.rnaTwoEnd, r.supportCount, r.dg === null ? "" : r.dg,
        r.overlapScore ?? "", !!r.isHomodimer, r.chimeraType || "", r.chimeraTypeSource || ""].map(function (v) {
        const text = String(v);
        return /[",\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
      }).join(",");
    })).join("\n");
  }
};
// results.js reads window.*; report-page.js needs the helpers below
load(context, ["support-kernels.js", "results.js"]);
context.window.Hyb2UI = {};
// the Structure page's own report (structure-ui.js), exported unchanged
context.window.Hyb2StructureUI = { structureReport: function (state, result) { return { application: "HYB2 Web Lite", engine: result.engine, dotBracket: result.dotBracket }; } };
load(context, ["report-page.js"]);
const R = context.window.Hyb2Results;
const report = context.window.Hyb2Report;

// ---- an empty session: nothing beyond parsing ran
const summary = {
  fileName: "sample.hyb", fileSize: 4096, validRecords: 120, invalidRecords: 0, uniqueRNAs: 3, uniquePairs: 2, supportInteractions: 150,
  inferredChimeraTypeRecords: 0, rnaNames: ["RNA_A", "RNA_B", "RNA_C"],
  rnaCounts: [{ name: "RNA_A", records: 100, support: 120 }], pairCounts: [{ rnaOne: "RNA_A", rnaTwo: "RNA_B", records: 90, support: 110 }]
};
const empty = { summary: summary, filters: {}, view: { report: { filteredTotal: 120, filteredSample: [], partnerCounts: [] } } };
const bare = R.build(empty, { generatedAt: "2026-10-16T00:00:00.000Z" });
const status = function (record, key) { return record.steps.find(function (s) { return s.key === key; }).status; };
const result = function (record, id) { return record.results.find(function (r) { return r.id === id; }); };
for (const [structure, expected] of [[{engine: "cplfold"}, false],
  [{engine: "cplfold", cplfoldAllowPseudoknot: "false"}, null],
  [{engine: "cplfold", cplfoldAllowPseudoknot: false, result: {engine: "CPLfold"}}, true]]) {
  const record = R.build({...empty, structure});
  assert.equal(record.steps.find(s => s.key === "structure").parameters.pseudoknots, expected);
}
assert.equal(bare.schema, "hyb2-result/1.0");
assert.equal(bare.steps.length, R.STEPS.length);
assert.equal(bare.results.length, R.RESULTS.length, "every catalog result is listed, run or not");
assert.equal(status(bare, "parse"), "ok");
["contact_map", "viewpoint", "region", "comparison", "differential_test", "arc_map", "region_structures", "folding_energy", "structure", "literature_search"].forEach(function (key) {
  assert.equal(status(bare, key), "not_run", key + " did not run");
});
bare.results.forEach(function (r) {
  const step = bare.steps.find(function (s) { return s.id === r.step; });
  if (step.status === "not_run") {
    assert.equal(r.value, null, r.id + " of a step that did not run is null, not 0");
    assert.equal(r.status, "not_run");
  }
});
assert.equal(result(bare, "R01").value, 120);
assert.equal(result(bare, "R06").value, 0, "a counted zero stays 0");
assert.deepEqual(JSON.parse(JSON.stringify(bare.literatureSearch)), { status: "not_run", lookups: 0, includedInReport: 0, hit_count: null },
  "no literature search: status not_run and hit_count null, not 0");
// data still arriving from the DataProvider is pending, not not_run
const loadingState = { summary: summary, filters: {}, viewpoint: { rna: "RNA_A" }, region: { rna: "RNA_A" } };
const loading = R.build(loadingState, {});
["interactions", "viewpoint", "region"].forEach(function (key) { assert.equal(status(loading, key), "pending", key + " while its data loads"); });
assert.equal(result(loading, "R09").value, null);
assert.equal(result(loading, "R09").status, "pending");
const waitingHtml = report.render(Object.assign({}, loadingState, { reportExport: { audience: "package", status: "ready", list: [] } }));
assert.match(waitingHtml, /data-export-waiting>Still being prepared: S03 /, "the export panel names the steps still being prepared");
// fixed ids: the same key has the same id in every record
assert.equal(result(bare, "R23").key, "significant_cells");
assert.equal(bare.steps.find(function (s) { return s.key === "differential_test"; }).id, "S08");
assert.ok(bare.warnings.some(function (w) { return /No reference FASTA/.test(w.text); }));

// ---- a session with analyses
const records = [
  { id: "r1", rnaOne: "RNA_A", rnaOneStart: 1, rnaOneEnd: 20, rnaTwo: "RNA_B", rnaTwoStart: 50, rnaTwoEnd: 70, supportCount: 3, dg: -10.5 },
  { id: "r2", rnaOne: "RNA_A", rnaOneStart: 5, rnaOneEnd: 25, rnaTwo: "RNA_B", rnaTwoStart: 55, rnaTwoEnd: 75, supportCount: 1, dg: null },
  { id: "r3,odd", rnaOne: "RNA_A", rnaOneStart: 9, rnaOneEnd: 30, rnaTwo: "RNA_C", rnaTwoStart: 2, rnaTwoEnd: 22, supportCount: 2, dg: -3 }
];
const full = {
  summary: summary,
  filters: { rna: "RNA_A", minSupport: "1" },
  view: { report: { filteredTotal: 3, filteredSample: records, partnerCounts: [] } },
  reference: { fileName: "ref.fa", fileSize: 99, sha256: "ab".repeat(32), sequenceCount: 2, mapping: { RNA_A: "RNA_A", RNA_B: "RNA_B" } },
  contact: { rnaX: "RNA_A", rnaY: "RNA_B", binSize: 10, matrix: { ready: true, cells: [{ x: 1, y: 51, value: 2, records: 2, support: 4 }, { x: 11, y: 61, value: 1, records: 1, support: 1 }], recordsUsed: 2, binSize: 10, cap: 2 } },
  viewpoint: { rna: "RNA_A", results: { ready: true, rna: "RNA_A", start: 1, end: 30, binSize: 10, max: 0, records: [], bins: [{ start: 1, end: 10, value: 0 }] } },
  comparison: {
    conditionALabel: "Control", conditionBLabel: "Treated", binSize: "10",
    datasets: [{ id: "primary", fileName: "sample.hyb", condition: "A", summary: { validRecords: 120 } }, { id: "d2", fileName: "other.hyb", label: "T1", condition: "B", summary: { validRecords: 80 } }],
    result: { ready: true, groupA: [{}], groupB: [{}], cells: [{ x: 1, y: 51, conditionA: 2, conditionB: 1, effect: 1, similarity: 1, presentDatasets: 2 }], conservedCells: [] },
    deseq: { status: "error", error: "Each condition needs at least two replicates.", minCount: "2", radius: "100", padjCutoff: "0.05" }
  },
  reportPurpose: "  Which RNA_A contacts change on treatment? | check  ",
  structure: { engine: "vienna", source: "reference", rna: "RNA_B", start: 101, end: 108, result: { engine: "ViennaRNA", source: "reference", sourceRna: "RNA_A", sourceStart: 11, sourceEnd: 18, sequence: "GGGAAACC", dotBracket: "(((..)))", energy: -1.2, pairs: [[1, 8], [2, 7], [3, 6]], crossingPairs: 0, selectedCandidate: 1, completedAt: "2026-10-16T12:34:56.000Z",
    candidates: [{ type: "mfe", topology: "nested", energy: -1.0, pairs: [[1, 8]], crossingPairs: 0, dotBracket: "(......)" }, { type: "suboptimal", topology: "nested", energy: -1.2, pairs: [{ left: 1, right: 8 }, { left: 2, right: 7 }, { left: 3, right: 6 }], crossingPairs: 0, dotBracket: "(((..)))" }] } },
  evidence: { cards: [{ status: "no_match", include_in_report: false, hit_count: 0, entries: [] }] }
};
const record = R.build(full, { generatedAt: "2026-10-16T00:00:00.000Z", interactionRows: records, interactionTotal: 3 });
assert.equal(status(record, "contact_map"), "ok");
assert.equal(status(record, "viewpoint"), "no_result", "a profile of zeros is a result with nothing in it");
assert.equal(status(record, "differential_test"), "failed");
assert.equal(record.steps.find(function (s) { return s.key === "differential_test"; }).detail, "Each condition needs at least two replicates.");
["R22", "R23", "R26"].forEach(function (id) { assert.equal(result(record, id).value, null, id + " of a failed test is null"); });
assert.equal(status(record, "structure"), "ok");
assert.equal(result(record, "R39").value, 3);
assert.equal(status(record, "literature_search"), "no_result", "a lookup with no match ran and found nothing");
assert.equal(record.literatureSearch.hit_count, null, "no card added: hit_count unknown, not 0");
assert.equal(result(record, "R41").value, 0, "the search ran: zero cards added is a count");

// results carry type and scope; purpose is the researcher's text
record.results.forEach(function (r) {
  assert.ok(["integer", "number", "string"].indexOf(r.type) >= 0, r.id + " type");
  const step = record.steps.find(function (s) { return s.id === r.step; });
  assert.equal(r.scope, step.scope, r.id + " scope = its step's scope");
  if (r.value !== null) {
    assert.equal(r.type === "string" ? typeof r.value === "string" : typeof r.value === "number" && (r.type === "number" || Number.isInteger(r.value)), true, r.id + " value matches its type");
  }
});
assert.equal(record.steps.find(function (s) { return s.key === "contact_map"; }).scope, "sample.hyb: RNA_A × RNA_B, 10-nt bins");
assert.equal(record.steps.find(function (s) { return s.key === "viewpoint"; }).scope, "sample.hyb: RNA_A 1-30");
assert.deepEqual(JSON.parse(JSON.stringify(record.scope.purpose)), { text: "Which RNA_A contacts change on treatment? | check", source: "researcher" });
assert.equal(bare.scope.purpose, null, "no purpose typed: null");

// nature, completion time and run id
record.results.forEach(function (r) { assert.ok(R.NATURE_TEXT[r.nature], r.id + " has a known nature"); });
assert.equal(result(record, "R23").nature, "statistical_test");
assert.equal(result(record, "R38").nature, "prediction");
// energies print with two decimals, as the structure page and DBN/CT do
assert.equal(R.formatValue({ value: -25.5, unit: "kcal/mol" }), "-25.50");
assert.equal(R.formatValue({ value: -3502.4, unit: "kcal/mol" }), "-3502.40");
assert.equal(R.formatValue({ value: 1.23456789, unit: "" }), "1.23457", "other values keep their precision");
assert.equal(result(record, "R20").nature, "descriptive");
assert.equal(record.steps.find(function (s) { return s.key === "structure"; }).completedAt, "2026-10-16T12:34:56.000Z");
assert.equal(record.steps.find(function (s) { return s.key === "contact_map"; }).completedAt, null, "computed on demand: no completion time");
assert.match(record.run.id, /^run-[0-9a-f]{16}$/);
assert.equal(R.build(full, { generatedAt: "2026-10-17T00:00:00.000Z", interactionRows: records, interactionTotal: 3 }).run.id, record.run.id, "same inputs and results: same run id, whatever the export time");
{
  const regrouped = JSON.parse(JSON.stringify(full));
  const comparison = regrouped.comparison;
  const run = () => R.build(regrouped, { interactionRows: records, interactionTotal: 3 }).run.id;
  comparison.datasets[1].id = "comparison_other_session_0";
  assert.equal(run(), record.run.id, "temporary dataset IDs do not identify the run");
  comparison.datasets[0].condition = "B";
  const primaryChanged = run();
  assert.notEqual(primaryChanged, record.run.id, "the primary assignment counts too");
  comparison.datasets[1].condition = "A";
  assert.notEqual(run(), primaryChanged, "a secondary assignment changes the run");
  assert.notEqual(run(), record.run.id, "swapping groups with unchanged aggregate counts changes the run");
}
const changed = JSON.parse(JSON.stringify(full));
changed.contact.matrix.cells.pop();
assert.notEqual(R.build(changed, { interactionRows: records, interactionTotal: 3 }).run.id, record.run.id, "a different result: a different run id");

// the Report page shows the record's statuses and values
const html = report.render(full);
assert.ok(html.indexOf("<strong>Run</strong> <code>" + record.run.id + "</code>") > 0, "the header shows the run id");
// every explanatory note in parts 3 and 4 names what it rests on
const notesFrom = html.indexOf('id="report-part-figures"');
const notesTo = html.indexOf('id="report-part-limitations"');
const notes = html.slice(notesFrom, notesTo).match(/<p class="report-note"[^>]*>/g) || [];
assert.ok(notes.length >= 3, "there are notes to check");
notes.forEach(function (tag) { assert.match(tag, /data-cites="(?:[SREWT][0-9]{2} ?)+"/, "note cites its source: " + tag); });
// five parts in order, with a table of contents linking to each
const partAt = ["objects", "results", "figures", "methods", "limitations"].map(function (id) {
  assert.ok(html.indexOf('data-target="report-part-' + id + '"') > 0, "contents link to part " + id);
  return html.indexOf('id="report-part-' + id + '"');
});
partAt.reduce(function (previous, at) { assert.ok(at > previous, "parts in order"); return at; }, -1);
const sectionAt = function (id) { return html.indexOf('id="report-' + id + '"'); };
assert.ok(sectionAt("status") > partAt[0] && sectionAt("status") < partAt[1], "Analysis status in part 1");
assert.ok(sectionAt("results-index") > partAt[1] && sectionAt("results-index") < partAt[2], "Results in part 2");
assert.ok(sectionAt("contact-map") > partAt[2] && sectionAt("structure") < partAt[3], "figures in part 3");
assert.ok(sectionAt("source") > partAt[3] && sectionAt("methods") < partAt[4], "methods and sources in part 4");
assert.ok(sectionAt("review") > partAt[4] && sectionAt("limitations") > partAt[4], "limitations and warnings in part 5");
record.limitations.forEach(function (text) { assert.ok(html.indexOf(text.replace(/'/g, "&#39;")) > sectionAt("limitations"), "limitation shown: " + text.slice(0, 30)); });
record.warnings.forEach(function (w) { assert.ok(html.indexOf("<code>" + w.id + "</code>") > sectionAt("limitations"), w.id + " shown in part 5"); });
// every chart and table with data names it
[["Printable heatmap", "tables/contact_map_cells.tsv"], ["Printable coverage profile", "tables/viewpoint_bins.tsv"], ["B · Similarity heatmap", "tables/compare_cells.tsv"],
  ["Top matching records", "tables/interactions.tsv"], ["Top interacting RNAs", "tables/top_rnas.tsv"], ["Printable secondary-structure view", "results/structure_prediction.json"]].forEach(function (pair) {
  const at = html.indexOf("<h3>" + pair[0] + "</h3>");
  assert.ok(at > 0, pair[0] + " is in the report");
  const note = html.indexOf('report-data-note">Data: <code>', at);
  assert.ok(note > at && html.slice(note, note + 400).indexOf(pair[1]) > 0, pair[0] + " links " + pair[1]);
});
assert.match(html, /Cells · R10/, "numbers carry their result ids");
html.replace(/data-result-ref="(R\d\d)">([^<]*)</g, function (all, id, value) {
  assert.equal(value, R.formatValue(result(record, id)), id + " in a section = record");
  return all;
});
assert.match(html, /<textarea id="report-purpose"[^>]*>  Which RNA_A contacts change on treatment\? \| check  <\/textarea>/, "the purpose box shows what was typed");
const chips = {};
html.replace(/data-step="(S\d\d)" data-status="([a-z_]+)"/g, function (all, id, value) { chips[id] = chips[id] || new Set(); chips[id].add(value); return all; });
record.steps.forEach(function (step) {
  assert.ok(chips[step.id], step.id + " has a status chip on the Report page");
  assert.deepEqual(Array.from(chips[step.id]), [step.status], step.id + " chip = record status");
});
const shown = {};
html.replace(/data-result="(R\d\d)">([^<]*)</g, function (all, id, value) { shown[id] = value; return all; });
record.results.forEach(function (r) {
  assert.equal(shown[r.id], R.formatValue(r), r.id + " on the Report page = record");
});
assert.match(html, /Results at a glance/);
// Export: Offline report and one Result package; the page names each table's file
// in the package and offers no download of its own
assert.deepEqual(Array.from(html.matchAll(/data-action="report-export" data-audience="(\w+)">([^<]*)</g), function (m) { return m[1] + " " + m[2]; }), ["people Offline report", "package Result package"]);
assert.doesNotMatch(html, /For AI|For further analysis|data-audience="(?:ai|analysis)"/);
assert.ok(html.indexOf("<code>tables/top_rnas.tsv</code>") > 0, "a table names its file");
assert.doesNotMatch(html, /report-export-file|>Download</);
assert.match(html, /Version<\/strong> <code>HYB2 Web Lite 0\.5\.0 · 0123456789ab/);
assert.match(html, /<strong>Scope<\/strong> Session report/);

// Markdown, summary.json and tables from the same record, in one package;
// files(record) with no options is the whole package (HYB2 Desktop's Go
// tests call it so)
const pkg = R.files(record);
const byPath = function (list, p) { return list.find(function (f) { return f.path === p; }); };
const md = byPath(pkg, "report.md").text;
for (const [normalise, measure, unit, p] of [
  ["library", "records", "records per million valid records", 1],
  ["library", "support", "cluster support units per million support units", 1],
  ["none", "records", "raw records", 0.5],
  ["none", "support", "raw cluster support units", 0.5]
]) {
  const selected = R.build({ ...full, comparison: { ...full.comparison, normalise, measure, similarityMinimum: "10" } }, { steps: ["comparison"] });
  const files = R.files(selected);
  const dictionary = JSON.parse(byPath(files, "data_dictionary.json").text);
  const columns = dictionary.tables.find(t => t.file === "tables/compare_cells.tsv").columns;
  for (const name of ["condition_a", "condition_b"]) {
    const column = columns.find(c => c.name === name);
    assert.equal(column.unit, unit);
    assert.ok(column.description.includes(unit));
  }
  const formula = `log₂((A + ${p}) / (B + ${p}))`;
  assert.match(columns.find(c => c.name === "similarity").description, /zero if either condition falls below 10\./);
  assert.ok(columns.find(c => c.name === "log2_effect").description.includes(formula));
  const markdown = byPath(files, "report.md").text;
  assert.ok(markdown.includes(unit) && markdown.includes(formula));
  assert.doesNotMatch(markdown, /DESeq2|adjusted p-values/);
}
record.results.forEach(function (r) {
  const row = "| " + r.id + " | " + r.step + " | " + r.label.replace(/\|/g, "\\|") + " | " + R.formatValue(r) + " | ";
  assert.ok(md.indexOf(row) >= 0, r.id + " in report.md: " + row);
});
record.steps.forEach(function (s) { assert.ok(md.indexOf("| " + s.id + " | ") >= 0 && md.indexOf("`" + s.status + "`") >= 0); });
assert.match(md, /not generated by a language model|not by a language model/);
assert.ok(md.indexOf("- Purpose: Which RNA_A contacts change on treatment? | check (written by the researcher)") >= 0, "report.md has the purpose");
assert.ok(R.reportMarkdown(bare).indexOf("- Purpose: not stated by the researcher.") >= 0);
assert.ok(md.indexOf("| S04 | Contact map | `ok` | sample.hyb: RNA_A × RNA_B, 10-nt bins |") >= 0, "report.md steps have their scope");
// every HYB2 JSON file against its schema; each names it in $schema
const schemaFor = function (list, fileText) {
  const named = JSON.parse(fileText).$schema;
  const file = list.find(function (f) { return f.path === named; });
  assert.ok(file, "the package carries " + named);
  return JSON.parse(file.text);
};
[["record", record], ["bare", bare], ["loading", loading]].forEach(function (pair) {
  const list = R.files(pair[1]);
  list.filter(function (f) { return /\.json$/.test(f.path) && !/^schema\//.test(f.path) && f.path !== "results/structure_prediction_method.json"; }).forEach(function (f) {
    const problems = schemaCheck.validate(schemaFor(list, f.text), JSON.parse(f.text));
    assert.deepEqual(problems, [], pair[0] + " " + f.path + ": " + problems.slice(0, 3).join("; "));
  });
});
assert.ok(byPath(pkg, "results/structure_prediction_method.json"), "the method's own record is kept, unchecked");
// fields per file, for the export preview
assert.deepEqual(Array.from(byPath(pkg, "tables/top_rnas.tsv").fields), ["name", "records", "support"]);
// top_rnas.tsv holds the parser's per-arm tallies (a record with both arms on
// one RNA counts twice, so a value can exceed R01): its scope and columns say
// so, and the per-pair table keeps the plain per-record wording
const dictionaryTable = function (file) { return JSON.parse(byPath(pkg, "data_dictionary.json").text).tables.find(function (t) { return t.file === file; }); };
const describes = function (file, column) { return dictionaryTable(file).columns.find(function (c) { return c.name === column; }).description; };
assert.match(describes("tables/interactions.tsv", "overlap_score"), /17-column HYB2.*column 17 in 18-column sam2hyb/);
assert.match(describes("tables/interactions.tsv", "chimera_type"), /17-column HYB2.*column 18 in 18-column sam2hyb/);
assert.match(describes("tables/interactions.tsv", "chimera_type_source"), /column_17.*column_18.*inferred/);
assert.match(describes("tables/interactions.tsv", "homodimer_overlap_ge_5"), /same RNA and overlap score >= 5/);
assert.match(dictionaryTable("tables/top_rnas.tsv").scope, /each record counts once per arm/);
// table scopes (Report data notes, manifest.json, data_dictionary.json): a
// count of one is singular, larger counts have thousands separators
const tableScope = function (rec, file) { return rec.tables.find(function (t) { return t.file === file; }).scope; };
assert.equal(tableScope(record, "tables/viewpoint_bins.tsv"), "1 bin");
assert.equal(tableScope(record, "tables/contact_map_cells.tsv"), "all 2 non-empty cells");
assert.equal(tableScope(record, "tables/compare_cells.tsv"), "1 comparable bin");
assert.equal(tableScope(record, "tables/compare_datasets.tsv"), "all 2 datasets");
{
  const pending = R.build({ ...full, comparison: { datasets: [
    ...full.comparison.datasets, { id: "d3", fileName: "unknown.hyb", label: "pending", condition: null, summary: { validRecords: 17 } }
  ] } });
  assert.equal(status(pending, "comparison"), "not_run", "unassigned samples must not keep report export waiting");
  assert.match(byPath(R.files(pending), "tables/compare_datasets.tsv").text, /unknown\.hyb\tpending\t\tUnassigned\t17/);
  const replicates = full.comparison.datasets.map(d => ({ ...d, condition: "A" }));
  assert.equal(status(R.build({ ...full, comparison: { datasets: replicates } }), "comparison"), "not_run");
}
assert.equal(tableScope(record, "tables/interactions.tsv"), "all 3 filtered records");
const manyBins = Object.assign({}, full, { viewpoint: { rna: "RNA_A", results: Object.assign({}, full.viewpoint.results, { end: 108070, max: 1,
  bins: Array.from({ length: 10807 }, function (_, i) { return { start: i * 10 + 1, end: i * 10 + 10, value: i % 2 }; }) }) } });
assert.equal(tableScope(R.build(manyBins, { generatedAt: "2026-10-16T00:00:00.000Z", interactionRows: records, interactionTotal: 3 }), "tables/viewpoint_bins.tsv"), "all 10,807 bins");
assert.match(describes("tables/top_rnas.tsv", "records"), /once per arm.*both arms on this RNA counts twice/);
assert.match(describes("tables/top_rnas.tsv", "support"), /once per arm.*both arms on this RNA adds its support twice/);
assert.equal(describes("tables/top_rna_pairs.tsv", "records"), "Number of records.");
assert.match(report.render(empty), /Records <span class="unit">per arm<\/span>/, "the Report's top RNA table says per arm");
assert.ok(byPath(pkg, "summary.json").fields.indexOf("results") >= 0);
assert.ok(byPath(pkg, "report.md").fields.indexOf("Results") >= 0);
// leaving files out: README and manifest stay, and both say what was left out
const trimmed = R.files(record, { exclude: { "tables/top_rnas.tsv": true, "evidence.json": true, "README.md": true } });
assert.ok(!byPath(trimmed, "tables/top_rnas.tsv") && !byPath(trimmed, "evidence.json") && byPath(trimmed, "README.md"), "left out files go; README stays");
assert.deepEqual(Array.from(trimmed.omitted).sort(), ["evidence.json", "tables/top_rnas.tsv"]);
assert.ok(!JSON.parse(byPath(trimmed, "data_dictionary.json").text).tables.some(function (t) { return t.file === "tables/top_rnas.tsv"; }), "the dictionary describes only tables that stay");
assert.match(byPath(trimmed, "README.md").text, /## Left out by the researcher\n\n- `evidence\.json`/);

// a selected-results report keeps only the chosen steps, and says so everywhere
const selected = R.build(full, { generatedAt: "2026-10-16T00:00:00.000Z", interactionRows: records, interactionTotal: 3, steps: ["contact_map"] });
assert.equal(selected.scope.kind, "selected_results");
assert.equal(selected.scope.label, "Selected results report");
assert.deepEqual(JSON.parse(JSON.stringify(selected.steps.map(function (s) { return s.id; }))), ["S01", "S04"], "parsing always stays");
assert.ok(selected.results.every(function (r) { return r.step === "S01" || r.step === "S04"; }));
assert.ok(selected.tables.every(function (t) { return t.step === "S01" || t.step === "S04"; }));
assert.equal(result(selected, "R10").id, "R10", "ids are not renumbered");
assert.equal(selected.run.id, record.run.id, "a selection is a view of the same run");
assert.ok(selected.scope.omittedSteps.indexOf("S12") >= 0);
assert.match(R.reportMarkdown(selected), /Scope: \*\*Selected results report\*\*\. Only the steps the researcher chose/);
const selectedFiles = R.files(selected);
{
  context.window.Hyb2Evidence = { reportCards: s => s.evidence.cards };
  const researched = { ...full, evidence: { cards: [{ status: "success", hit_count: 4, entries: [] }] } };
  const omitted = R.build(researched, { steps: ["parse"] });
  const retained = R.build(researched, { steps: ["literature_search"] });
  delete context.window.Hyb2Evidence;
  const files = R.files(omitted);
  const evidence = JSON.parse(byPath(files, "evidence.json").text);
  assert.deepEqual(Object.keys(JSON.parse(byPath(files, "provenance.json").text).methods), ["parsing"]);
  assert.deepEqual(JSON.parse(byPath(files, "provenance.json").text).inputs.map(input => input.fileName), ["sample.hyb"]);
  assert.doesNotMatch(byPath(files, "report.md").text, /ref\.fa|other\.hyb/);
  assert.ok(R.build(full, { steps: ["structure"] }).inputs.some(input => input.fileName === "ref.fa"));
  assert.deepEqual(evidence.sources, []);
  assert.deepEqual(evidence.literature_search, { status: "not_run", lookups: 0, includedInReport: 0, hit_count: null });
  assert.deepEqual(JSON.parse(byPath(files, "summary.json").text).literature_search, evidence.literature_search);
  assert.doesNotMatch(byPath(files, "report.md").text, /## External sources|Literature search status|External sources \(S13\)|Structures \(S09/);
  assert.match(R.reportMarkdown(retained), /4 hits in the added cards/);
  assert.equal(retained.run.id, omitted.run.id);
}
assert.match(byPath(selectedFiles, "README.md").text, /\*\*This is a selected-results package, not the whole session\.\*\*/);
assert.ok(!byPath(selectedFiles, "results/structure_prediction.json"), "a left-out step's structure is not exported");
assert.deepEqual(schemaCheck.validate(schemaFor(selectedFiles, byPath(selectedFiles, "summary.json").text), JSON.parse(byPath(selectedFiles, "summary.json").text)), []);
const selectedHtml = report.render(Object.assign({}, full, { reportSelection: { parse: true, contact_map: true } }));
assert.match(selectedHtml, /<strong>Scope<\/strong> Selected results report/);
assert.ok(selectedHtml.indexOf('id="report-contact-map"') > 0 && selectedHtml.indexOf('id="report-viewpoint"') < 0 && selectedHtml.indexOf('id="report-structure"') < 0, "left-out sections are not shown");
assert.equal((selectedHtml.match(/data-action="report-select" data-step=/g) || []).length, 13, "every step can be ticked back in");
assert.match(selectedHtml, /data-step="viewpoint"(?! checked)[^>]*>/);
assert.match(selectedHtml, /left out<\/em>/);

// summary.json against its JSON Schema (shipped in the package)
const schemaFile = byPath(pkg, "schema/summary.schema.json");
assert.ok(schemaFile, "the schema is in the package");
const schema = JSON.parse(schemaFile.text);
[record, bare, loading].forEach(function (rec, index) {
  const problems = schemaCheck.validate(schema, JSON.parse(R.files(rec).find(function (f) { return f.path === "summary.json"; }).text));
  assert.deepEqual(problems, [], "summary.json " + index + " is valid: " + problems.slice(0, 3).join("; "));
});
const broken = JSON.parse(byPath(pkg, "summary.json").text);
broken.results[0].status = "done";
broken.results[1].value = 0.5;
broken.results[1].type = "boolean";
broken.steps[0].extra = 1;
const brokenProblems = schemaCheck.validate(schema, broken);
assert.deepEqual(brokenProblems, ["$.steps[0]: unexpected property extra", '$.results[0].status: "done" not in enum', '$.results[1].type: "boolean" not in enum'], brokenProblems.join("; "));
assert.equal(brokenProblems.length, 3, "the schema catches a wrong status, type and an extra field");
// structures: dot-bracket and base pairs with coordinates and candidates
const structureJson = JSON.parse(byPath(pkg, "results/structure_prediction.json").text);
assert.deepEqual(structureJson.pairs, [[1, 8], [2, 7], [3, 6]]);
assert.equal(structureJson.positionOffset, 10, "a reference window starting at 11 adds 10");
assert.match(structureJson.coordinates, /add 10 for the position on RNA_A/);
assert.equal(structureJson.selectedCandidate, 2, "candidate numbers are 1-based");
assert.deepEqual(structureJson.candidates.map(function (c) { return [c.rank, c.pairs, c.energy]; }), [[1, 1, -1], [2, 3, -1.2]]);
assert.ok(byPath(pkg, "results/structure_prediction.dbn") && byPath(pkg, "results/structure_prediction.json"));
const dualState = JSON.parse(JSON.stringify(full));
Object.assign(dualState.structure, { engine: "cplfold", cplfoldMode: "cofold" });
Object.assign(dualState.structure.result, {
  engine: "CPLcofold", cutpoint: 4, strandLengths: [4, 4],
  displaySequence: "GGGA&AACC", dotBracketWithBreak: "(((.&.)))",
  sourceSegments: [{ preparedStart:1, preparedEnd:4, rna:"RNA_A", referenceStart:11, referenceEnd:14 },
                   { preparedStart:5, preparedEnd:8, rna:"RNA_B", referenceStart:21, referenceEnd:24 }],
  energyMetadata: { energy_kind: "heuristic" }
});
const dualRecord = R.build(dualState, { interactionRows:records, interactionTotal:3 });
const dualFiles = R.files(dualRecord);
// A two-region fold names both regions: S12 scope, report.md parameters,
// provenance.json and the structure name. Region 2 used to be left out.
const dualMd = byPath(dualFiles, "report.md").text;
assert.match(dualMd, /\| S12 \| RNA structure prediction \| `ok` \| RNA_A 11-14 \+ RNA_B 21-24, 8 nt; sequence only, no HYB evidence \|/, "report.md S12 scope names both regions");
assert.match(dualMd, /\*\*S12\*\* [^\n]*rna = RNA_A; start = 11; end = 14; secondRna = RNA_B; secondStart = 21; secondEnd = 24;/, "report.md parameters name both regions");
const dualParameters = JSON.parse(byPath(dualFiles, "provenance.json").text).steps.find(function (s) { return s.id === "S12"; }).parameters;
assert.deepEqual([dualParameters.rna, dualParameters.start, dualParameters.end, dualParameters.secondRna, dualParameters.secondStart, dualParameters.secondEnd], ["RNA_A", 11, 14, "RNA_B", 21, 24], "provenance.json names both regions");
assert.equal(JSON.parse(byPath(dualFiles, "results/structure_prediction.json").text).source, "RNA_A:11-14 + RNA_B:21-24");
assert.deepEqual(JSON.parse(JSON.stringify(R.structureRegions(dualState.structure.result))), [{ rna: "RNA_A", start: 11, end: 14 }, { rna: "RNA_B", start: 21, end: 24 }]);
assert.equal(R.structureRegions(full.structure.result), null, "a one-region fold has no region list");
assert.ok(!("secondRna" in JSON.parse(byPath(pkg, "provenance.json").text).steps.find(function (s) { return s.id === "S12"; }).parameters), "a one-region fold keeps rna/start/end only");
const dualJson = JSON.parse(byPath(dualFiles, "results/structure_prediction.json").text);
assert.equal(dualJson.cutpoint, 4);
assert.equal(dualJson.positionOffset, 0, "a dual-reference result has no single global reference offset");
assert.deepEqual(dualJson.strandLengths, [4, 4]);
assert.equal(dualJson.sourceSegments.length, 2);
assert.equal(dualJson.energyMetadata.energy_kind, "heuristic");
for (const energy of [null, "  ", 0]) {
  const copy = JSON.parse(JSON.stringify(dualState));
  const prediction = copy.structure.result;
  for (const item of [prediction, ...prediction.candidates]) Object.assign(item, { energy, effectiveEnergy: energy });
  const built = R.build(copy);
  const expected = energy === 0 ? 0 : null;
  assert.equal(result(built, "R38").value, expected);
  const json = JSON.parse(byPath(R.files(built), "results/structure_prediction.json").text);
  for (const item of [json, ...json.candidates]) {
    assert.equal(item.energy, expected);
    assert.equal(item.effectiveEnergy, expected);
  }
}
const dualDbn = byPath(dualFiles, "results/structure_prediction.dbn");
assert.match(dualDbn.text, /GGGA&AACC\n\(\(\(\.&\.\)\)\)/);
assert.equal(dualRecord.structures.find(item => item.file === dualDbn.path).length, 8);
// A pasted sequence was not cut from a reference: the RNA and range left in
// the settings by an earlier reference fold are not reported for it.
{
  const pastedState = JSON.parse(JSON.stringify(full));
  pastedState.structure.result.source = "paste";
  delete pastedState.structure.result.sourceRna;
  delete pastedState.structure.result.sourceStart;
  delete pastedState.structure.result.sourceEnd;
  const pastedFiles = R.files(R.build(pastedState, { interactionRows:records, interactionTotal:3 }));
  assert.match(byPath(pastedFiles, "report.md").text, /\| S12 \| RNA structure prediction \| `ok` \| pasted sequence, 8 nt; sequence only, no HYB evidence \|/, "report.md S12 scope names a pasted sequence");
  const pastedParameters = JSON.parse(byPath(pastedFiles, "provenance.json").text).steps.find(function (s) { return s.id === "S12"; }).parameters;
  assert.deepEqual([pastedParameters.source, pastedParameters.rna, pastedParameters.start, pastedParameters.end], ["paste", null, null, null]);
  const pastedJson = JSON.parse(byPath(pastedFiles, "results/structure_prediction.json").text);
  assert.equal(pastedJson.source, "pasted sequence"); assert.equal(pastedJson.positionOffset, 0);
}
// Two reference regions folded as one sequence (paired ViennaRNA layout, no
// strand break): one offset cannot map both, so the segments are exported.
{
  const pairedState = JSON.parse(JSON.stringify(dualState));
  Object.assign(pairedState.structure, { engine: "viennarna" });
  Object.assign(pairedState.structure.result, { engine: "ViennaRNA", cutpoint: null });
  const pairedJson = JSON.parse(byPath(R.files(R.build(pairedState, { interactionRows:records, interactionTotal:3 })), "results/structure_prediction.json").text);
  assert.equal(pairedJson.positionOffset, 0); assert.equal(pairedJson.sourceSegments.length, 2);
  assert.match(pairedJson.coordinates, /use sourceSegments for reference mapping/);
}
// Whether HYB evidence guided the fold is said in report.md (which "Copy AI
// summary" copies) and provenance.json: constraintMode alone reads "none"
// for a sequence-only fold and for a CPLfold run guided by HYB blocks.
assert.match(md, /\| S12 \| RNA structure prediction \| `ok` \| RNA_A 11-18, 8 nt; sequence only, no HYB evidence \|/, "report.md names a sequence-only fold");
assert.match(md, /\*\*S12\*\* [^\n]*hybEvidence = None \(sequence only\)/, "report.md parameters state the HYB evidence");
const structureParameters = function (list) {
  return JSON.parse(byPath(list, "provenance.json").text).steps.find(function (s) { return s.id === "S12"; }).parameters;
};
assert.equal(structureParameters(pkg).hybEvidence, "None (sequence only)");
[[{ evidence: { source: "hyb-block-intervals" } }, "HYB block bonus matrix"]].forEach(function (guidedCase) {
  const guidedState = JSON.parse(JSON.stringify(full));
  Object.assign(guidedState.structure.result, guidedCase[0]);
  const guidedFiles = R.files(R.build(guidedState, { interactionRows: records, interactionTotal: 3 }));
  const guidedMd = byPath(guidedFiles, "report.md").text;
  assert.ok(guidedMd.indexOf("8 nt; guided by HYB evidence (" + guidedCase[1] + ") |") > 0, guidedCase[1] + " in the report.md scope");
  assert.ok(guidedMd.indexOf("hybEvidence = " + guidedCase[1]) > 0 && guidedMd.indexOf("sequence only") < 0, guidedCase[1] + " is not called sequence only");
  assert.equal(structureParameters(guidedFiles).hybEvidence, guidedCase[1]);
});
assert.equal(R.structureGuidedByReads(null), false);
// CPLfold reads that gave no supported pair added no bonus
assert.equal(R.structureGuidedByReads({ evidence: { source: "hyb-block-intervals" }, evidenceSource: "none" }), false);
const summaryJson = JSON.parse(byPath(pkg, "summary.json").text);
assert.deepEqual(summaryJson.results, JSON.parse(JSON.stringify(record.results)), "summary.json results = record");
assert.deepEqual(summaryJson.steps.map(function (s) { return s.status; }), JSON.parse(JSON.stringify(record.steps.map(function (s) { return s.status; }))));
assert.equal(summaryJson.literature_search.hit_count, null);
// every table of the record is in the package, whatever its size
record.tables.forEach(function (t) {
  assert.ok(!("audience" in t), t.file + " has no audience");
  const file = byPath(pkg, t.file);
  assert.ok(file, t.file + " is in the package");
  const lines = file.text.trim().split("\n");
  assert.equal(lines.length - 1, t.rowCount, t.file + " rows = rowCount");
  lines.forEach(function (line) { assert.equal(line.split("\t").length, t.columns.length, t.file + " columns per row"); });
});
record.structures.forEach(function (st) { assert.ok(byPath(pkg, st.file), st.file + " is in the package"); });
// the old AI-only files (report.md, evidence.json, every schema) and the old
// analysis-only ones (all filtered records, every comparison cell) together;
// the bounded table is gone
["report.md", "evidence.json", "tables/interactions.tsv", "tables/compare_cells.tsv"].concat(Object.keys(R.SCHEMAS)).forEach(function (p) {
  assert.ok(byPath(pkg, p), p + " is in the result package");
});
assert.ok(!pkg.some(function (f) { return /interactions_top/.test(f.path); }) && !("AI_INTERACTION_ROWS" in R), "no bounded interactions_top.tsv");
const readme = byPath(pkg, "README.md").text;
assert.ok(readme.indexOf("# HYB2 result package\n\nResult package from HYB2 Web Lite 0.5.0, generated 2026-10-16T00:00:00.000Z.\n") === 0, readme.slice(0, 120));
assert.match(readme, /## Reading order\n\n1\. `report\.md`: purpose, [^\n]*\n2\. `summary\.json`: [^\n]*\n3\. `data_dictionary\.json` before reading a table; `provenance\.json` for methods and parameters; `evidence\.json` for external sources\.\n4\. Tables under `tables\/` [^\n]*; figures under `figures\/`\.\n5\. `schema\/` /);
assert.match(readme, /## Not included\n\n- The input HYB, [^\n]*\n- Local file paths, [^\n]*\n\n## Files\n/, "no audience-specific bullet under Not included");
assert.doesNotMatch(readme + md, /analysis package|AI package|Context package|Data package/);
const interactions = byPath(pkg, "tables/interactions.tsv").text.split("\n");
assert.equal(interactions[3].split("\t")[0], "r3,odd", "a quoted CSV field becomes one TSV cell");
assert.equal(interactions[2].split("\t")[8], "NA", "a missing dG is NA");
const dictionary = JSON.parse(byPath(pkg, "data_dictionary.json").text);
assert.equal(dictionary.conventions.missing.tsv, "NA");
dictionary.tables.forEach(function (t) { t.columns.forEach(function (c) { assert.ok(c.description, t.file + " column " + c.name + " is described"); }); });
const provenance = JSON.parse(byPath(pkg, "provenance.json").text);
assert.equal(provenance.inputs[1].sha256, "ab".repeat(32));
assert.equal(provenance.inputs[0].sha256Status, "pending", "a digest not yet computed is pending, not empty");
assert.ok(!("files" in provenance.inputs[0]), "a single-file scope lists no merged files");
// A merged scope has no single file to hash: its digest is not_computed
// (never a permanent "pending") and each merged file carries its own; a
// Compare dataset's digest is read from the dataset entry.
const mergedState = JSON.parse(JSON.stringify(full));
mergedState.selection = { datasetIds: ["primary", "d2"] };
mergedState.primarySummary = { fileName: "sample.hyb", sha256: "11".repeat(32) };
mergedState.datasets = [{ id: "primary", primary: true, fileName: "sample.hyb", fileSize: 10, validRecords: 120 },
  { id: "d2", fileName: "other.hyb", fileSize: 20, validRecords: 80, sha256: "22".repeat(32) },
  { id: "d3", fileName: "unused.hyb", fileSize: 30, validRecords: 5, sha256: "33".repeat(32) }];
mergedState.comparison.datasets[1].sha256 = "22".repeat(32);
const mergedFiles = R.files(R.build(mergedState, { interactionRows: records, interactionTotal: 3 }));
const mergedInputs = JSON.parse(byPath(mergedFiles, "provenance.json").text).inputs;
assert.equal(mergedInputs[0].sha256Status, "not_computed");
assert.deepEqual(mergedInputs[0].files, [
  { fileName: "sample.hyb", bytes: 10, sha256: "11".repeat(32), sha256Status: "computed", records: 120 },
  { fileName: "other.hyb", bytes: 20, sha256: "22".repeat(32), sha256Status: "computed", records: 80 }]);
const mergedCompare = mergedInputs.filter(i => i.role === "compare_dataset");
assert.equal(mergedCompare.length, 2);
for (const [file, digest] of [["sample.hyb", "11"], ["other.hyb", "22"]]) {
  const input = mergedCompare.find(i => i.fileName === file);
  assert.deepEqual([input.sha256, input.sha256Status], [digest.repeat(32), "computed"], file);
}
const mergedMd = byPath(mergedFiles, "report.md").text;
assert.match(mergedMd, /\*\*I01\*\* primary_hyb: [^\n]*SHA-256 not_computed for the merged set; one digest per file:\n  - `sample\.hyb`, 120 valid records, SHA-256 `(11){32}`\n  - `other\.hyb`, 80 valid records, SHA-256 `(22){32}`\n/);
assert.doesNotMatch(mergedMd, /SHA-256 pending/);
{
  const third = JSON.parse(JSON.stringify(mergedState));
  third.selection.datasetIds = ["d3"];
  third.summary = { ...third.summary, fileName: "unused.hyb", datasetIds: ["d3"], validRecords: 5 };
  third.datasets[2].label = "Recovery 1";
  third.sampleGroups = { primary: "Control", d2: "Treated", d3: "Recovery" };
  third.contact.datasetId = "d2";
  third.reference.mapping.RNA_B = "target_B";
  Object.assign(third.comparison, { rnaX: "RNA_A", rnaY: "RNA_A" });
  third.comparison.result.rnaPairs = [{ id: "d2", rnaX: "RNA_B", rnaY: "RNA_B" }];
  Object.assign(third.structure.result, { engine: "CPLfold", evidence: { source: "hyb-block-intervals" }, evidenceDatasetIds: ["d3"] });
  const files = R.files(R.build(third));
  const provenance = JSON.parse(byPath(files, "provenance.json").text);
  const summary = JSON.parse(byPath(files, "summary.json").text);
  for (const [name, data] of [["summary", summary], ["provenance", provenance]]) {
    assert.deepEqual(schemaCheck.validate(R.SCHEMAS["schema/" + name + ".schema.json"], data), []);
  }
  const step = key => provenance.steps.find(s => s.key === key);
  assert.match(step("parse").scope, /across all RNAs.*Recovery 1 \(Recovery\)/);
  assert.equal(step("contact_map").parameters.samples[0].conditionLabel, "Treated");
  assert.equal(step("contact_map").parameters.currentReference.mapping[1].referenceId, "target_B");
  assert.deepEqual(step("comparison").parameters.samples.map(d => [d.conditionLabel, d.rnaX, d.rnaY]),
    [["Control", "RNA_A", "RNA_A"], ["Treated", "RNA_B", "RNA_B"]]);
  assert.deepEqual(step("comparison").inputs.map(id => provenance.inputs.find(i => i.id === id).fileName), ["sample.hyb", "other.hyb"]);
  assert.doesNotMatch(byPath(files, "tables/compare_datasets.tsv").text, /Recovery|unused\.hyb/);
  assert.equal(step("structure").parameters.evidenceSamples[0].conditionLabel, "Recovery");
  assert.match(byPath(files, "report.md").text, /Recovery 1 \(Recovery\)/);
  third.sampleGroups.d3 = "";
  assert.match(R.build(third).steps[0].scope, /Recovery 1 \(Unassigned\)/);
}
// merged records: interactions.tsv gets the Interactions CSV's dataset columns
{
  const H = context.window.Hyb2Data;
  const seen = [];
  const saved = { recordsToCsv: H.recordsToCsv, scopeDatasets: H.scopeDatasets };
  H.scopeDatasets = function (s) { return s.selection && s.selection.datasetIds.length > 1 ? { primary: { label: "S", fileName: "sample.hyb" } } : null; };
  H.recordsToCsv = function (records, datasets) { seen.push(datasets); return "sequence_id" + (datasets ? ",dataset,dataset_file" : "") + ",line\n"; };
  const mergedPkg = R.files(R.build(mergedState, { interactionRows: records, interactionTotal: 3 }));
  assert.match(byPath(mergedPkg, "tables/interactions.tsv").text, /^sequence_id\tdataset\tdataset_file\tline\n/);
  assert.ok(seen.length && seen.every(function (d) { return d && d.primary.fileName === "sample.hyb"; }), "the merged scope's datasets reach recordsToCsv");
  Object.assign(H, saved);
  if (!saved.scopeDatasets) delete H.scopeDatasets;
}
assert.equal(JSON.parse(byPath(pkg, "summary.json").text).application.buildCommit, "0123456789abcdef0123");
{
  const commit = context.window.HYB2_BUILD;
  context.window.HYB2_BUILD = { commit: null };
  const local = R.files(R.build(full, { interactionRows: records, interactionTotal: 3 }));
  assert.equal(JSON.parse(byPath(local, "summary.json").text).application.buildCommit, "unknown", "a local copy writes buildCommit unknown");
  assert.doesNotMatch(byPath(local, "report.md").text, /build unknown/);
  context.window.HYB2_BUILD = commit;
}
assert.match(dictionary.conventions.coordinates, /HYB2 bin keys/);
assert.deepEqual(schemaCheck.validate(R.SCHEMAS["schema/provenance.schema.json"], JSON.parse(byPath(mergedFiles, "provenance.json").text)), []);
// A differential test run with one unreplicated condition carries the card's
// caveat (deseq-card.js resultCaveat) as a warning into report.md and summary.json.
const caveatState = JSON.parse(JSON.stringify(full));
caveatState.comparison.deseq = { status: "done", minCount: "2", radius: "100", padjCutoff: "0.05",
  result: { summary: { cellsTested: 5, significant: 0, significantUp: 0, significantDown: 0, interactionsUp: 0, interactionsDown: 0 }, interactions: [],
    labels: { A: "Control", B: "Treated" }, datasets: [{ id: "primary", condition: "A" }, { id: "d2", condition: "B" }, { id: "d3", condition: "B" }] } };
context.window.Hyb2DeseqCard = { parameters: function () { return { result: { current: true } }; },
  resultCaveat: function (result) { return result.datasets.length === 3 ? "Control has one replicate (1 + 2). Treat this result as exploratory." : ""; },
  panelSvg: function () { return { svg: '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>' }; } };
const caveatRecord = R.build(caveatState, { interactionRows: records, interactionTotal: 3 });
const caveatFiles = R.files(caveatRecord); // draws panel A's SVG while the card is loaded
delete context.window.Hyb2DeseqCard;
const caveatWarning = caveatRecord.warnings.find(function (w) { return /one replicate/.test(w.text); });
assert.ok(caveatWarning && caveatWarning.step === "S08", "the single-replicate caveat is a warning of the differential test");
assert.ok(byPath(caveatFiles, "report.md").text.indexOf("Control has one replicate (1 + 2). Treat this result as exploratory.") > 0, "the caveat is in report.md");
assert.ok(JSON.parse(byPath(caveatFiles, "summary.json").text).warnings.some(function (w) { return w.id === caveatWarning.id; }), "and in summary.json");
// the figure SVG is in the same package as report.md, which lists it without a package note
assert.equal(byPath(caveatFiles, "figures/A_differential_map.svg").text, '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"></svg>\n');
assert.ok(byPath(caveatFiles, "report.md").text.indexOf("- **F01** (S08) `figures/A_differential_map.svg`: A · Differential coverage map.\n") > 0, "report.md lists the figure");
assert.ok(!record.warnings.some(function (w) { return /one replicate/.test(w.text); }));
// A Region Explorer range that was not queried (page-data.js marks it
// invalid) is not_run with the reason, never a 0-record result.
const invalidRegion = JSON.parse(JSON.stringify(full));
invalidRegion.region = { rna: "RNA_A", start: "300", end: "200", results: { records: [], support: 0, partners: [], profile: [], invalid: true, reason: "Start 300 is after End 200. The start must not be after the end." } };
const invalidRegionStep = R.build(invalidRegion, { interactionRows: records, interactionTotal: 3 }).steps.find(function (s) { return s.key === "region"; });
assert.deepEqual([invalidRegionStep.status, invalidRegionStep.detail], ["not_run", "Start 300 is after End 200. The start must not be after the end."]);
assert.ok(byPath(pkg, "results/structure_prediction.dbn").text.indexOf("(((..)))") > 0);
assert.ok(byPath(pkg, "README.md").text.indexOf("never 0") > 0);

// app.js wires the export buttons: every action it names exists in the
// report markup, and the handlers read the clicked node (actionNode)
const appSource = fs.readFileSync(web("app.js"), "utf8").replace(/\r\n/g, "\n");
["report-export", "report-export-close", "report-export-zip", "report-export-html"].forEach(function (action) {
  assert.ok(appSource.indexOf('action === "' + action + '"') > 0, action + " is handled in app.js");
});
const handlers = appSource.slice(appSource.indexOf('if (action === "report-export")'), appSource.indexOf('if (action === "report-export-html")'));
assert.doesNotMatch(handlers, /\belement\./, "the click handler's node is actionNode");
// report-only actions draw at once: render() otherwise keeps the old page
// while any prefetched page data is still loading, and the click looks lost
const selectHandler = appSource.slice(appSource.indexOf('if (action === "report-select" || action === "report-select-all")'));
const selectEnd = selectHandler.indexOf("return;\n    }");
assert.ok(selectEnd >= 0, "found the end of the report selection handler");
assert.match(selectHandler.slice(0, selectEnd), /render\(REPORT_NOW\)/, "step selection redraws immediately");
assert.match(appSource, /&& !\(options && options\.immediate\)\) \{/, "render() honours options.immediate");
assert.match(fs.readFileSync(web("index.html"), "utf8"), /src="\.\/results\.js"[^]*src="\.\/report-page\.js"/, "index.html loads results.js before report-page.js");

async function main() {
  // manifest digests and the ZIP
  const withManifest = await R.withManifest(pkg, record);
  const manifest = JSON.parse(withManifest.find(function (f) { return f.path === "manifest.json"; }).text);
  assert.equal(manifest.files.length, pkg.length);
  manifest.files.forEach(function (entry) {
    const file = byPath(pkg, entry.path);
    const bytes = Buffer.from(file.text, "utf8");
    assert.equal(entry.bytes, bytes.length, entry.path + " size");
    assert.equal(entry.sha256, crypto.createHash("sha256").update(bytes).digest("hex"), entry.path + " SHA-256");
  });
  const zip = Buffer.from(R.zipBytes(withManifest, "hyb2-result"));
  // read the central directory back
  const endAt = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const entries = zip.readUInt16LE(endAt + 10);
  let at = zip.readUInt32LE(endAt + 16);
  assert.equal(entries, withManifest.length);
  for (let i = 0; i < entries; i += 1) {
    assert.equal(zip.readUInt32LE(at), 0x02014b50);
    const crc = zip.readUInt32LE(at + 16);
    const size = zip.readUInt32LE(at + 20);
    const nameLength = zip.readUInt16LE(at + 28);
    const local = zip.readUInt32LE(at + 42);
    const name = zip.slice(at + 46, at + 46 + nameLength).toString("utf8");
    const localName = zip.readUInt16LE(local + 26);
    const data = zip.slice(local + 30 + localName, local + 30 + localName + size);
    const file = withManifest.find(function (f) { return "hyb2-result/" + f.path === name; });
    assert.ok(file, name + " is a package file");
    assert.equal(data.toString("utf8"), file.text, name + " content");
    assert.equal(crc, R.crc32(new Uint8Array(data)), name + " CRC-32");
    assert.equal(crc, zlibCrc(data), name + " CRC-32 = zlib");
    at += 46 + nameLength;
  }
  process.stdout.write("verify-results: ok (" + record.steps.length + " steps, " + record.results.length + " results, " + record.tables.length + " tables; ZIP " + zip.length + " bytes)\n");
}

function zlibCrc(buffer) {
  return require("node:zlib").crc32 ? require("node:zlib").crc32(buffer) : R.crc32(new Uint8Array(buffer));
}

main().catch(function (error) {
  process.stderr.write((error && error.stack) || String(error));
  process.stderr.write("\n");
  process.exit(1);
});
