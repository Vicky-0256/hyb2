"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const repository = path.resolve(__dirname, "..", "..");
const workerInstances = [];
let workerRequests = 0;
// a value made in the page's context, comparable with this one's
const plain = value => JSON.parse(JSON.stringify(value));

function FakeWorker(url, options) {
  this.url = url;
  this.options = options || null;
  this.message = null;
  this.terminated = false;
  workerInstances.push(this);
}

FakeWorker.prototype.postMessage = function (message) {
  workerRequests += 1;
  this.message = message;
};

FakeWorker.prototype.terminate = function () {
  this.terminated = true;
};

const context = vm.createContext({
  Intl,
  Number,
  String,
  Boolean,
  Object,
  Array,
  Math,
  RegExp,
  Set,
  Map,
  Worker: FakeWorker,
  window: {}
});

vm.runInContext(fs.readFileSync(path.join(repository, "web", "support-kernels.js"), "utf8"), context);
vm.runInContext(fs.readFileSync(path.join(repository, "web", "analysis-data.js"), "utf8"), context);
vm.runInContext(
  fs.readFileSync(path.join(repository, "web", "comrades-analysis.js"), "utf8"),
  context,
  { filename: "comrades-analysis.js" }
);

vm.runInContext(
  fs.readFileSync(path.join(repository, "web", "analysis-pages.js"), "utf8"),
  context,
  { filename: "analysis-pages.js" }
);

vm.runInContext(
  fs.readFileSync(path.join(repository, "web", "structure-controller.js"), "utf8"),
  context,
  { filename: "structure-controller.js" }
);

vm.runInContext(
  fs.readFileSync(path.join(repository, "web", "structure-ui.js"), "utf8"),
  context,
  { filename: "structure-ui.js" }
);

const state = {
  summary: { rnaNames: [] },
  records: [],
  structure: {
    source: "paste",
    pastedSequence: "GGGAAACCCC",
    selectedRecordIndex: null,
    minimumLoop: "3",
    temperature: "37",
    constraintMode: "none",
    constraintText: "",
    allowLarge: false,
    selectedNucleotide: null,
    status: "idle",
    progress: 0,
    message: "",
    result: null
  }
};

const setupHtml = context.window.Hyb2Pages.renderStructure(state);
assert.match(setupHtml, /ViennaRNA MFE · Browser/);
assert.match(setupHtml, /Temperature/);
assert.match(setupHtml, /Predict MFE structure/);
assert.match(setupHtml, /Plain MFE/);
assert.match(setupHtml, /Manual hard base pairs \(expert\)/);
assert.doesNotMatch(setupHtml, /id="structure-constraint-text"/);
assert.doesNotMatch(setupHtml, /Nussinov|Pairing score/);

const largeRnaState = {
  summary: { rnaNames: Array.from({ length: 2000 }, function (_, index) { return "RNA_" + index; }) },
  records: [],
  fasta: null,
  structure: Object.assign({}, state.structure, { source: "reference", rna: "RNA_1999" })
};
const largeRnaHtml = context.window.Hyb2Pages.renderStructure(largeRnaState);
assert.match(largeRnaHtml, /type="search" list="options-structure-control-rna" value="RNA_1999"/,
  "large RNA collections should use a search field showing a chosen RNA beyond the suggestion cap");
assert.ok((largeRnaHtml.match(/<option/g) || []).length < 800,
  "a large RNA selector must cap rendered suggestions rather than materialise every RNA in the DOM");

// Choosing among 50,000 RNAs: typing part of a name lists the matches among
// all of them, those starting with it first, at most 200; the RNA changes
// only when the text names one RNA, or is part of only one, or a suggestion
// is picked; other text puts the choice back.
{
  const names = Array.from({ length: 50000 }, function (_, index) { return "RNA_" + String(index).padStart(5, "0"); });
  names[names.length - 1] = "1234_last";
  const nodes = {};
  const search = vm.createContext({
    Intl, Number, String, Boolean, Object, Array, Math, RegExp, Set, Map, Event, Worker: FakeWorker, window: {},
    document: { getElementById: function (id) { return nodes[id] || (nodes[id] = { innerHTML: "", textContent: "" }); } }
  });
  ["support-kernels.js", "analysis-data.js", "comrades-analysis.js", "analysis-pages.js", "structure-controller.js", "structure-ui.js", "analysis-ui.js"].forEach(function (file) {
    vm.runInContext(fs.readFileSync(path.join(repository, "web", file), "utf8"), search, { filename: file });
  });
  const searchState = {
    summary: { rnaNames: names }, records: [], fasta: null,
    structure: Object.assign({}, state.structure, { source: "reference", rna: "RNA_00042" })
  };
  const html = search.window.Hyb2Pages.renderStructure(searchState);
  assert.match(html, /<input type="search" list="options-structure-control-rna" value="RNA_00042"[^>]* placeholder="Type part of a name"/);
  assert.match(html, /Type to search 50,000 RNAs\./);
  const suggested = html.match(/<datalist id="options-structure-control-rna">([\s\S]*?)<\/datalist>/);
  assert.ok(suggested && (suggested[1].match(/<option/g) || []).length <= 201, "the suggestions are capped");

  const api = { render: function () {}, showToast: function () {} };
  // the app's listeners: an input event, and the change event it may send
  const field = {
    dataset: { feature: "structure-control", key: "rna" }, type: "search", value: "",
    getAttribute: function (name) { return name === "list" ? "options-structure-control-rna" : null; },
    dispatchEvent: function (event) { assert.equal(event.type, "change"); search.window.Hyb2UI.handleChange(searchState, field, api); }
  };
  const type = function (text, inputType) {
    field.value = text;
    assert.equal(search.window.Hyb2UI.handleInput(searchState, field, { inputType: inputType || "insertText" }), true);
  };
  const change = function (text) {
    field.value = text;
    assert.equal(search.window.Hyb2UI.handleChange(searchState, field, api), true);
  };
  const listed = function () {
    return Array.from(nodes["options-structure-control-rna"].innerHTML.matchAll(/<option value="([^"]*)">/g), function (match) { return match[1]; });
  };
  const hint = function () { return nodes["options-structure-control-rna-hint"].textContent; };

  type("1");
  const ones = names.filter(function (name) { return name.indexOf("1") !== -1; }).length;
  assert.equal(listed().length, 200, "at most 200 suggestions");
  assert.equal(listed()[0], "1234_last", "names starting with the text come first");
  assert.equal(hint(), ones.toLocaleString("en-US") + " match; 200 shown.");
  type("1234");
  assert.deepEqual(listed(), ["1234_last", "RNA_01234", "RNA_11234", "RNA_12340", "RNA_12341", "RNA_12342", "RNA_12343", "RNA_12344",
    "RNA_12345", "RNA_12346", "RNA_12347", "RNA_12348", "RNA_12349", "RNA_21234", "RNA_31234", "RNA_41234"]);
  assert.equal(hint(), "16 RNAs match.");
  assert.equal(searchState.structure.rna, "RNA_00042", "typing chooses nothing");
  change("1234");
  assert.equal(searchState.structure.rna, "RNA_00042", "text that 16 RNAs hold chooses none of them");
  assert.equal(field.value, "RNA_00042", "the field shows the choice again");
  assert.equal(hint(), "16 RNAs match “1234”.");
  change("1234_L");
  assert.equal(searchState.structure.rna, "1234_last", "the only RNA holding the text is chosen");
  change("rna_00008");
  assert.equal(searchState.structure.rna, "RNA_00008", "a name is chosen whatever its case");
  change("zzz");
  assert.equal(searchState.structure.rna, "RNA_00008");
  assert.equal(field.value, "RNA_00008");
  assert.equal(hint(), "No RNA matches “zzz”.");
  type("RNA_00007", "insertReplacementText");
  assert.equal(searchState.structure.rna, "RNA_00007", "a suggestion picked is chosen at once");
  assert.match(search.window.Hyb2Pages.renderStructure(searchState), /list="options-structure-control-rna" value="RNA_00007"/);

  const pages = search.window.Hyb2Pages;
  const data = search.window.Hyb2Data;
  searchState.summary.rnaRecordCounts = { RNA_00007: 1, "1234_last": 2310 };
  pages.renderStructure(searchState);
  type("");
  assert.equal(listed().length, 200);
  assert.deepEqual(listed().slice(0, 2), ["1234_last · 2,310 records", "RNA_00007 · 1 record"]);
  type("2310");
  assert.ok(listed().every(name => name.split(" · ")[0].includes("2310")));
  change("1234_last · 2,310 records");
  assert.equal(searchState.structure.rna, "1234_last");

  searchState.exampleSetup = true;
  search.window.Hyb2Example = { rnaLabels: { A: "Alpha", AB: "Alpha Beta" } };
  searchState.summary = { rnaNames: ["A", "AB"], rnaRecordCounts: { A: 1, AB: 8 } };
  searchState.fasta = { mapping: { A: "refA", AB: "AB" }, sequences: data.parseFasta(">AB\nGCGCUUCGCC\n>refA\nACGUACGUACGU\n>__proto__\nGGGAAACCCC") };
  Object.assign(searchState.structure, { rna: "AB", start: 20, end: 40 });
  data.setStructureSteps(searchState.structure, { evidence: "guided" });
  assert.match(pages.renderStructure(searchState), /Type to search 3 RNAs/);
  type("");
  assert.deepEqual(listed(), ["Alpha Beta · AB · 8 records · HYB evidence", "Alpha · A · 1 record · refA · HYB evidence", "__proto__ · 0 records · Sequence only"]);
  change("Alpha");
  assert.equal(searchState.structure.rna, "A");
  change("AB");
  assert.equal(searchState.structure.rna, "AB");
  change("refA");
  assert.equal(searchState.structure.rna, "A");
  change("__proto__");
  assert.equal(data.structureSteps(searchState.structure).evidence, "sequence");
  assert.equal(pages.getStructureSequence(searchState).sequence, "GGGAAACCCC");
  assert.deepEqual(searchState.fasta.mapping, { A: "refA", AB: "AB" });

  searchState.fasta.sequences = data.parseFasta(">AB\nGCGCUUCGCC\n>refA\nACGUACGUACGU\n>A\nCCCCAAAGGG");
  assert.match(pages.renderStructure(searchState), /FASTA · A · 0 records · Sequence only/);
  change("FASTA · A");
  assert.equal(pages.getStructureSequence(searchState).sequence, "CCCCAAAGGG");
  change("A");
  assert.equal(pages.getStructureSequence(searchState).sequence, "ACGUACGUAC");

  searchState.referenceOnly = true;
  searchState.summary = { rnaNames: [] };
  delete searchState.fasta.mapping;
  const standalone = pages.renderStructure(searchState);
  assert.match(standalone, /value="guided" disabled/);
  assert.doesNotMatch(standalone, /HYB record sequence/);
  change("refA");
  assert.equal(pages.getStructureSequence(searchState).sequence, "ACGUACGUACGU");
  data.setStructureSteps(searchState.structure, { regions: "two" });
  Object.assign(searchState.structure, { secondRna: "AB", secondStart: 1, secondEnd: 10 });
  assert.match(pages.renderStructure(searchState), /list="options-structure-control-secondRna"/);
  assert.equal(pages.getStructureSequence(searchState).sequence, "ACGUACGUACGUGCGCUUCGCC");
}

const fileDialogRnas = Array.from({ length: 2000 }, function (_, index) { return "RNA_" + index; });
const largeFilesHtml = context.window.Hyb2Pages.getFilesDialogBody({
  summary: { fileName: "large.hyb", fileSize: 1, validRecords: 1, rnaNames: fileDialogRnas, sha256Unavailable: true },
  fasta: {
    fileName: "large.fa", fileSize: 1, sha256Unavailable: true, mapping: {},
    sequences: fileDialogRnas.map(function (rna) { return { id: rna, header: rna, sequence: "ACGU" }; })
  }
});
assert.equal((largeFilesHtml.match(/<option/g) || []).length, 1000,
  "the FASTA mapping editor must cap both RNA and reference suggestions at 500");
assert.equal((largeFilesHtml.match(/class="mapping-row"/g) || []).length, 100,
  "the FASTA mapping preview must remain bounded for large files");

state.records = Array.from({ length: 501 }, function (_, index) {
  return { index: index, id: "record_" + index, sequence: "GCGCUUCGCC", rnaOne: "RNA_A", rnaTwo: "RNA_B" };
});
state.structure.source = "record";
state.structure.selectedRecordIndex = 500;
providerView(state);
state.view.structureSelectedRecord = { index: 500, record: state.records[500] };
const distantRecordHtml = context.window.Hyb2Pages.renderStructure(state);
assert.match(distantRecordHtml, /value="500" selected>record_500/,
  "a record opened from beyond the first 500 rows must remain visible in the selector");
assert.match(distantRecordHtml, /A HYB record joins both arms of one chimeric read\. It may not match a continuous RNA sequence\./);
state.records = [];
state.view = null;
state.structure.source = "paste";
state.structure.selectedRecordIndex = null;

state.structure.constraintMode = "manual-hard-base-pairs";
state.structure.constraintText = "3-8";
const manualSetupHtml = context.window.Hyb2Pages.renderStructure(state);
assert.match(manualSetupHtml, /Manual hard-pair mode/);
assert.match(manualSetupHtml, /id="structure-constraint-text"/);
assert.match(manualSetupHtml, />3-8<\/textarea>/);
assert.match(manualSetupHtml, /the pairs are not inferred from chimeric reads\./);
assert.match(manualSetupHtml, /Predict constrained MFE/);

state.structure.selectedNucleotide = 1;
state.structure.result = {
  algorithm: "ViennaRNA constrained global MFE",
  sequence: "GGGAAACCCC",
  dotBracket: "(((....)))",
  energy: -2.5,
  energyUnit: "kcal/mol",
  elapsedMs: 12,
  unpaired: 4,
  constraintMode: "hard-base-pairs",
  constraintCount: 1,
  constraints: [{ left: 3, right: 8 }],
  pairs: [
    { left: 1, right: 10, leftBase: "G", rightBase: "C", type: "G–C" },
    { left: 2, right: 9, leftBase: "G", rightBase: "C", type: "G–C" },
    { left: 3, right: 8, leftBase: "G", rightBase: "C", type: "G–C" }
  ],
  label: "Pasted sequence"
};

const resultHtml = context.window.Hyb2Pages.renderStructure(state);
assert.match(resultHtml, /-2\.50/);
assert.match(resultHtml, /VARNA drawing/);
assert.match(resultHtml, /data-view-mode="varna"/);
assert.match(resultHtml, /data-view-mode="varna" aria-pressed="true"/);
assert.match(resultHtml, /Download DBN/);
assert.match(resultHtml, /Download CT/);
assert.match(resultHtml, /data-feature-action="download-structure-png">Download PNG/);
assert.match(resultHtml, /data-feature-action="download-structure-varna">Download VARNA command/);
assert.match(resultHtml, /Nucleotide 1/);
assert.match(resultHtml, /Paired with 10 C · G–C/);
assert.match(resultHtml, /Constraint mode/);
assert.match(resultHtml, /Manual hard/);
assert.match(resultHtml, /1 enforced pair/);
assert.match(resultHtml, /Manual hard-pair result/);
assert.match(resultHtml, /class="hard-constraint-pair"/);
assert.match(resultHtml, /Hard pair/);
assert.match(resultHtml, /These pairs do not come from chimeric reads\./);
assert.doesNotMatch(resultHtml, /undefined/);
state.structure.viewMode = "matrix";
const matrixResultHtml = context.window.Hyb2Pages.renderStructure(state);
assert.match(matrixResultHtml, /Base-pair matrix/);
assert.match(matrixResultHtml, /data-view-mode="matrix"/);
assert.match(matrixResultHtml, /data-view-mode="varna" aria-pressed="false"/);
assert.match(matrixResultHtml, /data-view-mode="folded" aria-pressed="false"/);
assert.match(matrixResultHtml, /data-view-mode="arc" aria-pressed="false"/);
assert.doesNotMatch(matrixResultHtml, /data-view-mode="(?:radial|circular)"/, "the views are VARNA, folded, arc and matrix");
let viewRenderCount = 0;
const setView = function (viewMode) {
  return context.window.Hyb2StructureUI.handleAction("set-structure-view", state, {
    render: function () { viewRenderCount += 1; }
  }, { dataset: { viewMode: viewMode } });
};
// a retired ring view falls back to the default view
for (const retired of ["radial", "circular"]) {
  state.structure.viewMode = retired;
  assert.match(context.window.Hyb2Pages.renderStructure(state), /data-view-mode="varna" aria-pressed="true"/, retired);
  assert.equal(context.window.Hyb2StructureUI.structureReport(state, state.structure.result).visualization.viewMode, "varna", retired);
  assert.equal(setView(retired), true);
  assert.equal(state.structure.viewMode, "varna", retired);
}
assert.equal(setView("arc"), true);
assert.equal(state.structure.viewMode, "arc");
assert.equal(viewRenderCount, 3);
const longResult = Object.assign({}, state.structure.result, { sequence: "A".repeat(701) });
const longResultHtml = context.window.Hyb2Pages.renderStructureResult
  ? context.window.Hyb2Pages.renderStructureResult(longResult, null, "arc")
  : "";
if (longResultHtml) {
  assert.match(longResultHtml, /sequence baseline/);
  assert.doesNotMatch(longResultHtml, /Select a nucleotide marker/);
  // wording that fits touch screens too
  assert.doesNotMatch(longResultHtml, /Click (a|along|or)/);
  // The folded and VARNA drawings have no markers to pick: their inspector says where to go.
  for (const view of ["folded", "varna"]) {
    const drawnHtml = context.window.Hyb2Pages.renderStructureResult(longResult, null, view);
    assert.match(drawnHtml, /switch to the Arc or Matrix view/, view);
    assert.doesNotMatch(drawnHtml, /Select a marker to inspect|use the arrow keys along the sequence baseline to inspect/, view);
  }
}

// The VARNA view is VARNA 3.9's own drawing (varna-render.js). Its bases sit
// where VARNAcmd puts them with plot_VARNA's options (the centres in VARNA's
// SVG of this structure, up to VARNA's scale and offset), as large as VARNA
// draws them (radius 5 there), coloured on Lau's scale (0 white, the 0.2 stop
// blue, the top dark red) and numbered from the window's first position.
{
  const varna = vm.createContext({ window: {} });
  vm.runInContext(fs.readFileSync(path.join(repository, "web", "varna-render.js"), "utf8"), varna, { filename: "varna-render.js" });
  const dbn = "((((..((((....))))...((((...))))..((((....)))).))))";
  const pairs = [], open = [];
  for (let i = 1; i <= dbn.length; i += 1) {
    if (dbn[i - 1] === "(") open.push(i);
    if (dbn[i - 1] === ")") pairs.push({ left: open.pop(), right: i });
  }
  const values = Array(dbn.length).fill(0);
  values[0] = values[50] = 5.17;
  values[6] = values[17] = 1.03;
  const svg = varna.window.Hyb2Varna.svg("AUCCGCGAAGGCAAUCCGCGCAUCAUAGAGCGGGGCAACAGAACCAUACGC", pairs, values, 101);
  const bases = [...svg.matchAll(/<circle cx="([-\d.]+)" cy="([-\d.]+)" r="([\d.]+)" fill="(#[0-9a-f]{6})"/g)];
  const expected = [[85.94, 155.83], [85.94, 143.83], [85.94, 131.83], [85.94, 119.83], [76.54, 115.14], [69.12, 107.72], [64.42, 98.32],
    [52.42, 98.32], [40.42, 98.32], [28.42, 98.32], [18.14, 100.45], [10, 93.82], [10, 83.32], [18.14, 76.69], [28.42, 78.82], [40.42, 78.82],
    [52.42, 78.82], [64.42, 78.82], [69.12, 69.43], [76.54, 62.01], [85.94, 57.31], [96.33, 55.83], [100.13, 44.45], [103.93, 33.07],
    [107.72, 21.68], [111.58, 11.92], [121.9, 10], [129.01, 17.73], [126.22, 27.86], [122.42, 39.24], [118.63, 50.62], [114.83, 62.01],
    [122.25, 69.43], [126.95, 78.82], [128.42, 89.22], [139.81, 93.02], [151.19, 96.81], [162.57, 100.61], [173, 101.85], [178.63, 110.71],
    [175.3, 120.67], [165.48, 124.38], [156.4, 119.11], [145.02, 115.31], [133.64, 111.51], [122.25, 107.72], [114.83, 115.14],
    [105.44, 119.83], [105.44, 131.83], [105.44, 143.83], [105.44, 155.83]];
  assert.equal(bases.length, expected.length);
  const scales = [1, 2].map(function (axis) {
    const mine = bases.map(function (base) { return Number(base[axis]); });
    const theirs = expected.map(function (centre) { return centre[axis - 1]; });
    const meanMine = mine.reduce(function (a, b) { return a + b; }) / mine.length;
    const meanTheirs = theirs.reduce(function (a, b) { return a + b; }) / theirs.length;
    let products = 0, squares = 0;
    mine.forEach(function (value, i) { products += (value - meanMine) * (theirs[i] - meanTheirs); squares += (value - meanMine) ** 2; });
    const scale = products / squares;
    mine.forEach(function (value, i) {
      assert.ok(Math.abs(meanTheirs + scale * (value - meanMine) - theirs[i]) < 0.02, "base " + (i + 1) + " sits where VARNA puts it");
    });
    return scale;
  });
  assert.ok(scales[0] > 0 && Math.abs(scales[0] - scales[1]) < 1e-3 * scales[0], "one scale for both axes");
  assert.ok(Math.abs(Number(bases[0][3]) * scales[0] - 5) < 0.01, "the bases are as large as VARNA draws them");
  assert.deepEqual([0, 6, 2].map(function (i) { return bases[i][4]; }), ["#b64747", "#4747ff", "#ffffff"]);
  assert.deepEqual([...svg.matchAll(/font-weight="bold" fill="#404040">(\d+)</g)].map(function (m) { return m[1]; }),
    ["101", "110", "120", "130", "140", "150", "151"]);
}

const report = context.window.Hyb2StructureUI.structureReport(state, state.structure.result);
assert.equal(report.visualization.viewMode, "arc");
assert.equal(report.prediction.constraintMode, "hard-base-pairs");
assert.equal(report.prediction.constraintSource, "manual-user-input");
assert.equal(report.prediction.constraintCount, 1);
assert.equal(report.methodScope.manualHardBasePairsApplied, true);
assert.equal(report.methodScope.automaticRnaCofoldEvidenceSelection, false);
assert.match(report.methodScope.note, /entered manually/);
const referenceReport = context.window.Hyb2StructureUI.structureReport({
  summary: { fileName: "primary.hyb", fileSize: 111, sha256: "hyb-sha" },
  reference: { fileName: "reference.fa", fileSize: 222, sha256: "fasta-sha" }
}, Object.assign({}, state.structure.result, {
  source: "reference",
  sourceRna: "RNA_A",
  sourceStart: 5,
  sourceEnd: 14
}));
assert.equal(referenceReport.sourceHyb.fileSize, 111);
assert.equal(referenceReport.sourceFasta.sha256, "fasta-sha");
assert.equal(referenceReport.sourceFasta.fileSize, 222);
assert.deepEqual(
  JSON.parse(JSON.stringify({ rna: referenceReport.source.rna, start: referenceReport.source.start, end: referenceReport.source.end })),
  { rna: "RNA_A", start: 5, end: 14 }
);
// A form saved while the browser offered COMRADES (constraintMode
// "hyb-guided") opens with the default algorithm of its steps, CPLfold for
// one region, and its COMRADES-only settings are ignored.
const guidedState = structureState("hyb-guided", "");
guidedState.summary = { rnaNames: ["RNA_A"], fileName: "guided.hyb", fileSize: 42, sha256: "guided-sha" };
guidedState.records = [
  {
    id: "read-1", index: 0, rnaOne: "RNA_A", rnaOneStart: 1, rnaOneEnd: 6,
    rnaTwo: "RNA_A", rnaTwoStart: 11, rnaTwoEnd: 16, isHomodimer: false
  }
];
guidedState.fasta = {
  fileName: "guided.fa", fileSize: 17, sha256: "fasta-sha",
  mapping: { RNA_A: "RNA_A" },
  sequences: [{ id: "RNA_A", sequence: "GGGGGGAAAACCCCCC" }]
};
Object.assign(guidedState.structure, {
  source: "reference",
  rna: "RNA_A",
  start: "1",
  end: "16",
  evidenceLayout: "single",
  secondRna: "RNA_A",
  secondStart: "1",
  secondEnd: "16",
  homodimerOnly: false,
  // settings only COMRADES read
  constraintLimit: "75",
  randomFoldCount: "10",
  randomSeed: "guided-contract",
  allowLargeEnsemble: false,
  foldProgram: "mfold"
});
const comradesSetupHtml = context.window.Hyb2Pages.renderStructure(providerView(guidedState));
assert.deepEqual([guidedState.structure.engine, guidedState.structure.cplfoldMode, guidedState.structure.cplfoldEvidence,
  guidedState.structure.constraintMode], ["cplfold", "single", "hyb-blocks", "none"], "an old COMRADES form opens as CPLfold");
providerView(guidedState);
const guidedSequence = context.window.Hyb2Pages.getStructureSequence(guidedState);
assert.equal(guidedSequence.sequence, "GGGGGGAAAACCCCCC");
assert.equal(guidedSequence.assembly.evidenceArms.length, 1);
const guidedSetupHtml = context.window.Hyb2Pages.renderStructure(guidedState);
for (const html of [comradesSetupHtml, guidedSetupHtml]) {
  assert.match(html, /<span class="method-badge">CPLfold · Hyb2 · Browser \(Pyodide\)<\/span>/);
  assert.match(html, /data-key="stepAlgorithm"><option value="cplfold" selected>CPLfold · Hyb2<\/option><\/select>/);
  assert.doesNotMatch(html, /data-key="(?:constraintLimit|randomFoldCount|randomSeed|foldProgram|allowLargeEnsemble|iris[A-Za-z]*)"/,
    "no COMRADES or IRIS setting");
  assert.doesNotMatch(html, /for comparison|COMRADES\(|Run COMRADES|IRIS ensemble|mfold/);
  assert.doesNotMatch(html, /COMRADES and IRIS/, "Methods, not the page, says where COMRADES and IRIS run");
  assert.match(html, /1 eligible record/);
  assert.match(html, /Predict CPLfold candidates/);
}

// Check the preview itself, not other controls that list every available method.
function assemblyPreview(overrides) {
  const target = providerView({ ...guidedState, structure: { ...guidedState.structure, ...overrides } });
  return context.window.Hyb2Pages.renderStructure(target).match(/<section class="assembly-preview">.*?<\/section>/)[0];
}
// an old IRIS form previews CPLfold's evidence
assert.match(assemblyPreview({ engine: "iris" }), /1 eligible record\. CPLfold will build its bonus matrix/);
assert.match(assemblyPreview({ engine: "iris", end: "10" }), /No eligible records/);
for (const cplfoldMode of ["single", "cofold"]) {
  // a kernel left in an old saved form changes nothing: the read support is fixed
  for (const cplfoldKernel of [undefined, "gaussian"]) {
    const preview = assemblyPreview({ engine: "cplfold", cplfoldMode, cplfoldKernel, cplfoldEvidence: "hyb-blocks" });
    assert.match(preview, new RegExp("1 eligible record\\. " + (cplfoldMode === "cofold" ? "CPLcofold" : "CPLfold") +
      " will build its bonus matrix from RNAduplex pairs between read arms, with no arm-internal pairing\\."));
    assert.doesNotMatch(preview, /stem constraints|observation|ensemble|Gaussian/);
  }
}
// RNAcofold: two regions from the sequence only
const noEvidence = assemblyPreview({ engine: "viennarna", constraintMode: "none", cplfoldMode: "cofold", evidenceLayout: "paired" });
assert.match(noEvidence, /No chimeric reads in this input/);
assert.doesNotMatch(noEvidence, /RNAcofold|eligible HYB|bonus matrix/);

// The three setup steps. Evidence and Regions decide the Algorithm offered,
// default first; the sequence sources and the Folding mode follow them.
{
  const data = context.window.Hyb2Data;
  const offered = {
    "guided|one": [["cplfold", "CPLfold · Hyb2"]],
    "guided|two": [["cplcofold", "CPLcofold · Hyb2"]],
    "sequence|one": [["vienna", "ViennaRNA MFE"]],
    "sequence|two": [["rnacofold", "RNAcofold"]]
  };
  const sources = { "guided|one": ["reference"], "guided|two": ["reference"],
    "sequence|one": ["reference", "record", "paste"], "sequence|two": ["reference", "paste"] };
  const options = (html, key) => Array.from(html.match(new RegExp('data-key="' + key + '">(.*?)</select>'))[1]
    .matchAll(/<option value="([^"]*)"( selected)?[^>]*>([^<]*)<\/option>/g), match => [match[1], match[3], !!match[2]]);
  const selected = (html, key) => options(html, key).filter(option => option[2]).map(option => option[0]);
  for (const [key, algorithms] of Object.entries(offered)) {
    const [evidence, regions] = key.split("|");
    for (const [algorithm] of algorithms) {
      const target = { ...guidedState, structure: { ...guidedState.structure } };
      assert.deepEqual(plain(data.setStructureSteps(target.structure, { evidence, regions, algorithm })), { evidence, regions, algorithm });
      const html = context.window.Hyb2Pages.renderStructure(providerView(target));
      assert.deepEqual(plain(data.structureSteps(target.structure)), { evidence, regions, algorithm }, key + ": drawing keeps the steps");
      // the Regions step heads the Sequence column, over the regions it sets; Method does not ask again
      const at = marker => html.indexOf(marker);
      assert.ok(at('id="structure-col-sequence"') < at('data-key="stepRegions"') && at('data-key="stepRegions"') < at('id="structure-col-method"'),
        key + ": Regions in the Sequence column");
      assert.deepEqual([selected(html, "stepEvidence"), selected(html, "stepRegions"), selected(html, "stepAlgorithm")],
        [[evidence], [regions], [algorithm]], key + " " + algorithm);
      assert.deepEqual(options(html, "stepAlgorithm").map(option => [option[0], option[1]]), algorithms, key + ": the algorithms offered");
      assert.deepEqual(options(html, "source").map(option => option[0]), sources[key], key + ": the sequence sources");
      assert.equal(/data-key="constraintMode"/.test(html), algorithm === "vienna", key + " " + algorithm + ": Folding mode is ViennaRNA MFE's");
      assert.doesNotMatch(html, /data-key="(?:engine|cplfoldMode|cplfoldEvidence|evidenceLayout)"/, "the old engine, layout and evidence selects are gone");
    }
    // the default algorithm replaces one the new steps do not offer
    const form = { ...guidedState.structure };
    data.setStructureSteps(form, { evidence: evidence === "guided" ? "sequence" : "guided", regions });
    data.setStructureSteps(form, { evidence });
    assert.equal(data.structureSteps(form).algorithm, algorithms[0][0], key + ": the default algorithm");
  }
  // A form saved while the browser offered COMRADES (constraintMode
  // "hyb-guided", or engine "comrades" as the desktop names it; two regions
  // were its "paired" layout) or IRIS (engine "iris", one region) reads as
  // the default algorithm of its steps, and so does a link or saved step
  // naming either algorithm.
  for (const [old, regions, algorithm] of [
    [{ engine: "viennarna", constraintMode: "hyb-guided", evidenceLayout: "single", cplfoldMode: "single" }, "one", "cplfold"],
    [{ engine: "viennarna", constraintMode: "hyb-guided", evidenceLayout: "paired", cplfoldMode: "single" }, "two", "cplcofold"],
    [{ engine: "comrades", constraintMode: "none", evidenceLayout: "single", cplfoldMode: "single" }, "one", "cplfold"],
    [{ engine: "comrades", constraintMode: "none", evidenceLayout: "paired", cplfoldMode: "single" }, "two", "cplcofold"],
    [{ engine: "iris", constraintMode: "none", evidenceLayout: "single", cplfoldMode: "single" }, "one", "cplfold"]]) {
    const form = { ...guidedState.structure, ...old };
    assert.deepEqual(plain(data.structureSteps(form)), { evidence: "guided", regions, algorithm }, JSON.stringify(old));
    assert.equal(data.normaliseStructureSetup(form), true);
    assert.deepEqual([form.engine, form.cplfoldMode, form.cplfoldEvidence, form.constraintMode, form.evidenceLayout, form.source],
      ["cplfold", regions === "two" ? "cofold" : "single", "hyb-blocks", "none", regions === "two" ? "paired" : "single", "reference"]);
    for (const named of ["comrades", "iris"]) {
      const asked = { ...guidedState.structure };
      assert.deepEqual(plain(data.setStructureSteps(asked, { evidence: "guided", regions, algorithm: named })),
        { evidence: "guided", regions, algorithm }, named + " on " + regions + " region(s)");
      assert.equal(asked.engine, "cplfold");
    }
  }
  // no sequence-only CPLfold or CPLcofold, whatever is asked
  for (const algorithm of ["cplfold", "cplcofold"]) for (const regions of ["one", "two"]) {
    const form = { ...guidedState.structure };
    const steps = data.setStructureSteps(form, { evidence: "sequence", regions, algorithm });
    assert.deepEqual([steps.algorithm, form.engine], [regions === "one" ? "vienna" : "rnacofold", "viennarna"]);
  }
}

// A form saved before the three setup steps with sequence-only CPLfold or
// CPLcofold (cplfoldEvidence "none") opens and folds as Sequence only:
// ViennaRNA MFE for one region, RNAcofold for two.
for (const [cplfoldMode, regions, algorithm, label, request] of [["single", "one", "vienna", "ViennaRNA MFE", "fold"],
  ["cofold", "two", "rnacofold", "RNAcofold", "cofold"]]) {
  const saved = { ...guidedState, structure: { ...guidedState.structure, engine: "cplfold", constraintMode: "none",
    cplfoldMode, cplfoldEvidence: "none", evidenceLayout: "single" } };
  const html = context.window.Hyb2Pages.renderStructure(providerView(saved));
  assert.deepEqual(plain(context.window.Hyb2Data.structureSteps(saved.structure)), { evidence: "sequence", regions, algorithm });
  assert.match(html, /data-key="stepEvidence">(?:(?!<\/select>).)*<option value="sequence" selected>Sequence only/);
  assert.match(html, new RegExp('data-key="stepAlgorithm"><option value="' + algorithm + '" selected>' + label + "</option></select>"));
  assert.doesNotMatch(html, /data-key="cplfoldKernel"|Predict CPLc?o?fold|CPLc?o?fold · Hyb2 · Browser/, "no sequence-only CPLfold");
  assert.equal(saved.structure.engine, "viennarna");
  assert.equal(context.window.Hyb2Structure.predict(providerView(saved), { render() {}, showToast() {} }), true);
  assert.equal(saved.structureWorker.message.type, request);
  context.window.Hyb2Structure.cancel(saved);
}

// Predict on a saved COMRADES or IRIS form starts CPLfold.
for (const old of [{ engine: "viennarna", constraintMode: "hyb-guided" }, { engine: "comrades", constraintMode: "none" },
  { engine: "iris", constraintMode: "none" }]) {
  const saved = { ...guidedState, structure: { ...context.window.Hyb2Data.defaultStructureState(), ...guidedState.structure, ...old,
    evidenceLayout: "single", cplfoldMode: "single", status: "idle", result: null } };
  const workersBefore = workerInstances.length;
  assert.equal(context.window.Hyb2Structure.predict(providerView(saved), { render() {}, showToast() {} }), true, JSON.stringify(old));
  assert.equal(workerInstances.length, workersBefore + 1);
  assert.equal(workerInstances.at(-1).url, "./cplfold.worker.mjs?build=local");
  assert.deepEqual([workerInstances.at(-1).message.type, workerInstances.at(-1).message.evidenceMode,
    workerInstances.at(-1).message.evidenceArms.length], ["cplfold", "hyb-blocks", 1]);
  context.window.Hyb2Structure.cancel(saved);
}

const cplfoldState = structureState("none", "");
cplfoldState.summary = { rnaNames: ["RNA_A"], fileName: "cplfold.hyb", fileSize: 84, sha256: "cplfold-sha" };
cplfoldState.records = [
  {
    id: "block-1", index: 0, rnaOne: "RNA_A", rnaOneStart: 103, rnaOneEnd: 108,
    rnaTwo: "RNA_A", rnaTwoStart: 120, rnaTwoEnd: 125, isHomodimer: false
  }
];
cplfoldState.fasta = {
  fileName: "cplfold.fa", fileSize: 40, sha256: "cplfold-fasta-sha",
  mapping: { RNA_A: "RNA_A" },
  sequences: [{ id: "RNA_A", sequence: "A".repeat(100) + "GGCGCGGCACCGUCCGCGGAACAAACGG" }]
};
Object.assign(cplfoldState.structure, {
  engine: "cplfold",
  source: "reference",
  rna: "RNA_A",
  start: "101",
  end: "128",
  cplfoldEvidence: "hyb-blocks",
  cplfoldBeam: "20",
  cplfoldMaxPhase1: "2",
  cplfoldEnergyDelta: "5",
  cplfoldEnergyModel: "DP09",
  cplfoldAlpha: "0.5",
  cplfoldBeta: "0",
  cplfoldAllowPseudoknot: true
});
providerView(cplfoldState);
const cplfoldSetup = context.window.Hyb2Pages.renderStructure(cplfoldState);
assert.match(cplfoldSetup, /<span class="method-badge">CPLfold · Hyb2 · Browser \(Pyodide\)<\/span>/);
assert.match(cplfoldSetup, /data-key="stepAlgorithm"><option value="cplfold" selected>CPLfold · Hyb2<\/option>/);
assert.doesNotMatch(cplfoldSetup, /data-key="cplfoldEvidence"/, "CPLfold is always guided: no sequence-only evidence control");
assert.match(cplfoldSetup, /Allow pseudoknots/);
assert.match(cplfoldSetup, /Secondary structure only/);
assert.match(cplfoldSetup, /value="true"[^>]*data-key="cplfoldAllowPseudoknot"[^>]* checked/);
assert.match(cplfoldSetup, /1 eligible record/);
assert.match(cplfoldSetup, /Predict CPLfold candidates/);
assert.match(cplfoldSetup, /ViennaRNA: 2,000 nt \(3,000 with confirmation\)/);
assert.match(cplfoldSetup, /CPLfold: 75 nt \(up to 500 after checking\)/);
assert.match(cplfoldSetup, /data-feature-action="probe-cplfold-capacity"[^>]*>Check browser capacity/);
assert.match(cplfoldSetup, /data-feature-action="download-local-cplfold-input"[^>]*>Download local inputs/);
assert.match(cplfoldSetup, /title="Download the prepared FASTA and the HYB bonus matrix for local folding"/);
assert.match(cplfoldSetup, /Run longer sequences locally/);
assert.match(cplfoldSetup, /href="\.\/local-cplfold\.html"[^>]*target="_blank"/);
assert.doesNotMatch(cplfoldSetup, /python3\.11 -m venv \.venv-cplfold/);
assert.doesNotMatch(cplfoldSetup, /HYB2_CPLFOLD_MAX_NT=2000/);
assert.doesNotMatch(cplfoldSetup, /Minimum hairpin loop/);
const cplfoldPrepared = context.window.Hyb2Pages.getStructureSequence(cplfoldState);
assert.equal(cplfoldPrepared.sequence, "GGCGCGGCACCGUCCGCGGAACAAACGG");
assert.deepEqual(JSON.parse(JSON.stringify(cplfoldPrepared.assembly.evidenceArms.map(function (arm) {
  return {
    oneStart: arm.oneStart,
    oneEnd: arm.oneEnd,
    twoStart: arm.twoStart,
    twoEnd: arm.twoEnd,
    recordId: arm.recordId
  };
}))), [
  { oneStart: 3, oneEnd: 8, twoStart: 20, twoEnd: 25, recordId: "block-1" }
], "a non-1 reference window must map HYB coordinates to 1-based prepared-sequence coordinates");
const cplfoldWorkersBefore = workerInstances.length;
assert.equal(context.window.Hyb2Structure.predict(cplfoldState, {
  render: function () {},
  showToast: function () {}
}), true);
assert.equal(workerInstances.length, cplfoldWorkersBefore + 1);
const cplfoldWorker = workerInstances.at(-1);
assert.equal(cplfoldWorker.url, "./cplfold.worker.mjs?build=local");
assert.deepEqual(JSON.parse(JSON.stringify(cplfoldWorker.options)), { type: "module" });
assert.equal(cplfoldWorker.message.type, "cplfold");
assert.equal(cplfoldWorker.message.evidenceMode, "hyb-blocks");
assert.equal(cplfoldWorker.message.evidenceArms.length, 1);
assert.equal(cplfoldWorker.message.energyModel, "DP09");
assert.equal(cplfoldWorker.message.allowPseudoknot, true);
assert.match(context.window.Hyb2Pages.renderStructure(cplfoldState), /aria-label="CPLfold structure prediction progress"/);
cplfoldWorker.onmessage({ data: { type: "complete", result: {
  algorithm: "CPLfold two-phase pseudoknot prediction",
  model: "LinearFold Vienna-mode scoring with CPLfold/HotKnots DP09 energy ranking",
  engine: "CPLfold",
  engineVersion: "24bab52",
  bridgeVersion: "5",
  allowPseudoknot: true,
  runtime: "Pyodide test runtime",
  dotBracket: "..(((((..[[[[)))))......]]]]",
  energy: -8.0204,
  effectiveEnergy: -8.0204,
  phase1Energy: -3.2,
  score: -100,
  energyUnit: "kcal/mol",
  elapsedMs: 900,
  runtimeLoadMs: 600,
  foldElapsedMs: 300,
  unpaired: 11,
  structureType: "pseudoknot",
  topology: "pseudoknotted",
  crossingPairs: 8,
  constraintMode: "none",
  constraintSource: "none",
  constraintCount: 0,
  constraints: [],
  evidenceMode: "hyb-blocks",
  evidenceSource: "hyb-block-bonus-matrix",
  selectedCandidate: 0,
  parameters: { beamSize: 20, maxPhase1: 2, energyDelta: 5, energyModel: "DP09", alpha: 0.5, beta: 0, allowPseudoknot: true },
  evidence: {
    source: "hyb-block-intervals", supportKernel: "duplex", saturatingQ: 2, inputRecords: 1, uniqueBlocks: 1,
    nonzeroBonusCells: 4, nonzeroUpperTriangleCells: 2, maximumBonus: 0.8,
    bonusEntries: [{ one: 3, two: 20, value: 0.8 }, { one: 4, two: 19, value: 0.4 }]
  },
  maximumNucleotideSupport: 0.8,
  nucleotideSupport: Array(28).fill(0),
  comradesPairCounts: [2, 0],
  comradesScore: 4,
  pairs: [
    { left: 3, right: 18, leftBase: "C", rightBase: "G", type: "C–G", layer: "primary", evidenceSupport: 0.2, bonusSupport: 0.2 },
    { left: 10, right: 28, leftBase: "C", rightBase: "G", type: "C–G", layer: "pseudoknot-1", evidenceSupport: 0.3, bonusSupport: 0.3 }
  ],
  candidates: [
    {
      index: 0, dotBracket: "..(((((..[[[[)))))......]]]]", type: "pseudoknot", topology: "pseudoknotted",
      energy: -8.0204, effectiveEnergy: -8.0204, phase1Energy: -3.2, score: -100, crossingPairs: 8,
      unpaired: 11, comradesPairCounts: [2, 0], comradesScore: 4,
      pairs: [
        { left: 3, right: 18, leftBase: "C", rightBase: "G", type: "C–G", layer: "primary", evidenceSupport: 0.2, bonusSupport: 0.2 },
        { left: 10, right: 28, leftBase: "C", rightBase: "G", type: "C–G", layer: "pseudoknot-1", evidenceSupport: 0.3, bonusSupport: 0.3 }
      ]
    },
    {
      index: 1, dotBracket: "..(((((......)))))..........", type: "phase1", topology: "nested",
      energy: -4.1, effectiveEnergy: -4.1, phase1Energy: -4.1, score: -80, crossingPairs: 0,
      unpaired: 17, comradesPairCounts: [2], comradesScore: 4,
      pairs: [{ left: 3, right: 18, leftBase: "C", rightBase: "G", type: "C–G", layer: "primary", evidenceSupport: 0.2, bonusSupport: 0.2 }]
    }
  ]
} } });
// The fold's own RNAduplex counts score the CPLfold result: no other worker runs.
assert.equal(workerInstances.at(-1), cplfoldWorker);
assert.equal(cplfoldWorker.terminated, false, "a finished CPLfold run keeps its worker and loaded runtime");
assert.equal(cplfoldState.structureWorker, null);
assert.equal(cplfoldState.structure.status, "complete");
assert.deepEqual(cplfoldState.structure.result.comradesPairCounts, [2, 0]);
const cplfoldResultHtml = context.window.Hyb2Pages.renderStructure(cplfoldState);
assert.match(cplfoldResultHtml, /Pseudoknot candidate/);
assert.match(cplfoldResultHtml, /HYB-derived CPLfold bonus matrix/);
assert.match(cplfoldResultHtml, /data-feature-action="select-cplfold-candidate"/);
assert.match(cplfoldResultHtml, /Choose a row to show that candidate in the diagram, the statistics and the exports\./);
assert.match(cplfoldResultHtml, /class="cplfold-candidate-row is-selected"[^>]*aria-pressed="true"/);
assert.match(cplfoldResultHtml, /View structure/);
assert.match(cplfoldResultHtml, /Download bonus matrix/);
assert.match(cplfoldResultHtml, /data-feature-action="download-local-cplfold-input"[^>]*>Download local inputs/);
assert.match(cplfoldResultHtml, /pseudoknot-1/);
// The output: the header (label, dG, Cij sum, COMRADES score), sequence and
// dot-bracket copy together; the pair list gives each pair's Cij, 0 for a
// pair no chimera supports.
assert.match(cplfoldResultHtml, /<p class="structure-output-header">&gt;RNA_A:101-128  dG -8\.02 kcal\/mol  Cij sum 2  COMRADES score 4<\/p>/);
assert.match(cplfoldResultHtml, /primary · Cij 2 · bonus 0\.200<\/span>/);
assert.match(cplfoldResultHtml, /pseudoknot-1 · Cij 0 · bonus 0\.300<\/span>/);
const outputEvents = { copies: [], downloads: [], toasts: [] };
const outputApi = {
  copyText: function (text, message) { outputEvents.copies.push(text); outputEvents.toasts.push(message); },
  download: function (name, contents, mediaType) { outputEvents.downloads.push({ name: name, contents: contents, mediaType: mediaType }); },
  showToast: function (message) { outputEvents.toasts.push(message); }
};
assert.equal(context.window.Hyb2StructureUI.handleAction("copy-structure-output", cplfoldState, outputApi), true);
assert.equal(outputEvents.copies[0], ">RNA_A:101-128  dG -8.02 kcal/mol  Cij sum 2  COMRADES score 4\nGGCGCGGCACCGUCCGCGGAACAAACGG\n..(((((..[[[[)))))......]]]]\n");
assert.equal(context.window.Hyb2StructureUI.handleAction("copy-structure-pair-cij", cplfoldState, outputApi), true);
assert.equal(outputEvents.copies[1], "i\tj\tCij\n3\t18\t2\n10\t28\t0\n");
assert.equal(context.window.Hyb2StructureUI.handleAction("download-structure-pair-cij", cplfoldState, outputApi), true);
assert.deepEqual(outputEvents.downloads, [{ name: "rna-secondary-structure-pair-cij.tsv", contents: outputEvents.copies[1], mediaType: "text/tab-separated-values" }]);
// a result from before the counts were recorded says so; its list has no Cij
const uncounted = Object.assign({}, cplfoldState.structure.result, { comradesPairCounts: undefined, comradesScore: undefined });
assert.equal(context.window.Hyb2Pages.structureOutputHeader(uncounted), ">RNA_A:101-128  dG -8.02 kcal/mol");
assert.match(context.window.Hyb2Pages.renderStructureResult(uncounted, null, "arc"), /Cij was not recorded for this prediction\./);
assert.equal(context.window.Hyb2StructureUI.structurePairCijTsv(uncounted), "i\tj\n3\t18\n10\t28\n");
const cplfoldApi = { renders: 0, toasts: [], render: function () { this.renders += 1; }, showToast: function (message) { this.toasts.push(message); } };
const localInputEvents = { downloads: [], toasts: [] };
const localInputApi = {
  render: function () {},
  download: function (name, contents, mediaType) {
    localInputEvents.downloads.push({ name: name, contents: contents, mediaType: mediaType });
  },
  showToast: function (message) { localInputEvents.toasts.push(message); }
};
assert.equal(context.window.Hyb2StructureUI.handleAction("download-local-cplfold-input", cplfoldState, localInputApi), true);
assert.equal(localInputEvents.downloads.length, 0, "a previous fold is not the current input matrix");
cplfoldWorker.onmessage({ data: { type: "bonus-matrix-complete", result: {
  sequence: cplfoldPrepared.sequence, evidence: { source: "hyb-block-intervals", bonusEntries: [{ one: 6, two: 17, value: 0.6 }] }
} } });
assert.deepEqual(localInputEvents.downloads, [{
  name: "cplfold-input.fasta",
  contents: ">HYB2_Web_prepared_sequence\nGGCGCGGCACCGUCCGCGGAACAAACGG\n",
  mediaType: "text/plain"
}, {
  name: "cplfold-bonus-matrix.tsv",
  contents: "# HYB2 CPLfold bonus matrix\n# sequence_length=28\n# coordinate_system=prepared-sequence-1-based-inclusive\n# transform=IRIS-style Gaussian arm blocks; symmetric outer product; threshold 1e-6; log1p\nprepared_position_1\tprepared_position_2\tlog1p_gaussian_hyb_bonus\n6\t17\t0.60000000\n",
  mediaType: "text/tab-separated-values"
}]);
assert.match(localInputEvents.toasts[0], /bin\/cplfold --sequence-file cplfold-input\.fasta --bonus-matrix-file cplfold-bonus-matrix\.tsv/);

const preResultCplfoldState = Object.assign({}, cplfoldState, {
  structure: Object.assign({}, cplfoldState.structure, {
    status: "idle",
    operation: null,
    progress: 0,
    message: "",
    result: null,
    runId: 0,
    runningSequenceInfo: null
  })
});
const preResultInputEvents = { downloads: [], toasts: [], renders: 0 };
const preResultInputApi = {
  download: function (name, contents, mediaType) {
    preResultInputEvents.downloads.push({ name: name, contents: contents, mediaType: mediaType });
  },
  render: function () { preResultInputEvents.renders += 1; },
  showToast: function (message) { preResultInputEvents.toasts.push(message); }
};
const preResultWorkersBefore = workerInstances.length;
assert.equal(context.window.Hyb2StructureUI.handleAction("download-local-cplfold-input", preResultCplfoldState, preResultInputApi), true);
assert.equal(workerInstances.length, preResultWorkersBefore, "the bonus-matrix export reuses the loaded CPLfold worker");
const bonusMatrixWorker = cplfoldWorker;
assert.equal(bonusMatrixWorker.message.type, "cplfold-bonus-matrix");
assert.equal(bonusMatrixWorker.message.evidenceArms.length, 1);
bonusMatrixWorker.onmessage({ data: { type: "bonus-matrix-complete", result: {
  engine: "CPLfold",
  engineVersion: "24bab52",
  bridgeVersion: "5",
  sequence: "GGCGCGGCACCGUCCGCGGAACAAACGG",
  evidenceMode: "hyb-blocks",
  evidence: {
    source: "hyb-block-intervals",
    inputRecords: 1,
    bonusEntries: [{ one: 3, two: 20, value: 0.8 }]
  }
} } });
assert.equal(preResultInputEvents.downloads.length, 2);
assert.equal(preResultInputEvents.downloads[0].name, "cplfold-input.fasta");
assert.equal(preResultInputEvents.downloads[1].name, "cplfold-bonus-matrix.tsv");
assert.match(preResultInputEvents.downloads[1].contents, /sequence_length=28/);
assert.match(preResultInputEvents.toasts.at(-1), /--bonus-matrix-file cplfold-bonus-matrix\.tsv/);
assert.equal(preResultCplfoldState.structure.status, "idle");
assert.equal(context.window.Hyb2StructureUI.handleAction("select-cplfold-candidate", cplfoldState, cplfoldApi, { dataset: { candidateIndex: "1" } }), true);
assert.equal(cplfoldState.structure.result.selectedCandidate, 1);
assert.equal(cplfoldApi.renders, 1);
assert.equal(cplfoldState.structure.result.topology, "nested");
assert.equal(cplfoldState.structure.result.dotBracket, "..(((((......)))))..........");
const cplfoldReport = context.window.Hyb2StructureUI.structureReport(cplfoldState, cplfoldState.structure.result);
assert.equal(cplfoldReport.methodScope.cplfoldPurePythonBrowserExecution, true);
assert.equal(cplfoldReport.prediction.pseudoknotAllowed, true);
assert.equal(cplfoldReport.methodScope.cplfoldPseudoknotPrediction, true);
assert.equal(cplfoldReport.methodScope.cplfoldHybBlockBonusMatrix, true);
assert.equal(cplfoldReport.methodScope.numbaJitAvailable, false);
assert.equal(cplfoldReport.methodScope.browserCplfoldBaselineLength, 75);
assert.equal(cplfoldReport.methodScope.browserCplfoldHardCeiling, 500);
assert.equal(cplfoldReport.prediction.selectedCandidateIndex, 1);
assert.equal(cplfoldReport.prediction.selectedCandidateRank, 2);
assert.equal(cplfoldReport.prediction.runtimeLoadMs, 600);
assert.equal(cplfoldReport.prediction.foldElapsedMs, 300);
assert.equal(cplfoldReport.prediction.evidenceMode, "hyb-blocks");
assert.match(context.window.Hyb2StructureUI.cplfoldEvidenceTsv(cplfoldState.structure.result), /3\t20\t0\.800000/);
assert.match(context.window.Hyb2StructureUI.cplfoldCandidatesTsv(cplfoldState.structure.result), /2\tyes\tphase1\tnested/);
// energies and the fold score: 2 decimals, NA when missing
context.window.Hyb2StructureUI.cplfoldCandidatesTsv(cplfoldState.structure.result).trim().split("\n").slice(1).forEach(function (line) {
  line.split("\t").slice(4, 8).forEach(function (cell) { assert.match(cell, /^(-?\d+\.\d{2}|NA)$/, "candidate energy/score cell " + cell); });
});
const sequenceOnlyCplfoldResult = Object.assign({}, cplfoldState.structure.result, {
  evidenceMode: "none",
  evidenceSource: "none",
  evidence: { source: "none", inputRecords: 0, bonusEntries: [] }
});
// the downloads sit in the page heading's Export menu, not in the result
const sequenceOnlyCplfoldHtml = context.window.Hyb2Pages.renderStructureResult(sequenceOnlyCplfoldResult, null) +
  context.window.Hyb2Pages.renderStructureExportMenu(sequenceOnlyCplfoldResult);
assert.doesNotMatch(sequenceOnlyCplfoldHtml, /Download bonus matrix/,
  "sequence-only CPLfold must not offer an empty HYB bonus export");
assert.match(sequenceOnlyCplfoldHtml, /Download candidates/);

// Cij belongs to the prediction's full input pool, not the current form,
// batch-energy result or the subset of pairs in the selected candidate.
{
  const ui = context.window.Hyb2StructureUI, pages = context.window.Hyb2Pages;
  const saved = plain(cplfoldState.structure.result);
  saved.evidence.cij = { supportedPairs: 2, observations: 5, maximumCount: 3,
    preview: [{ one: 4, two: 19, count: 3 }, { one: 3, two: 20, count: 2 }] };
  saved.evidence.saturatingScale = 3.6;
  saved.evidence.bonusEntries.forEach((entry, index) => { entry.count = index + 2; });
  const current = { structure: { ...cplfoldState.structure, start: "999", result: saved },
    batchEnergy: { result: { cij: { supportedPairs: 999 } } } };
  const downloads = [];
  const api = { download: (name, text) => downloads.push({ name, text }), showToast() {}, render() {} };
  const expected = "# HYB2 CPLfold input Cij\n# sequence_length=28\n# coordinate_system=prepared-sequence-1-based-inclusive\n# support_kernel=duplex\nprepared_position_1\tprepared_position_2\tCij\n3\t20\t2\n4\t19\t3\n";
  for (const index of [0, 1]) {
    assert.equal(ui.handleAction("select-cplfold-candidate", current, api, { dataset: { candidateIndex: String(index) } }), true);
    const html = pages.renderStructureResult(saved, null);
    assert.match(html, /Cij used for this prediction/);
    assert.match(html, /2 supported pairs/);
    assert.match(html, /5 pair observations/);
    assert.match(html, /<td class="num">4<\/td><td class="num">19<\/td><td class="num">3<\/td>/);
    assert.equal(ui.handleAction("download-cplfold-cij", current, api), true);
    assert.deepEqual(downloads.at(-1), { name: "cplfold-cij.tsv", text: expected });
    // offered once, on the Cij card, not again in the Export menu
    assert.equal((html + pages.renderStructureExportMenu(saved)).split('data-feature-action="download-cplfold-cij"').length, 2);
  }
  saved.cutpoint = 12;
  assert.match(pages.renderStructureResult(saved, null), /compact A\+B; &amp; has no coordinate/);
  assert.match(ui.cplfoldCijTsv(saved), /# cutpoint=12\n/);
  saved.evidence.cij = { supportedPairs: 0, observations: 0, maximumCount: 0, preview: [] };
  saved.evidence.bonusEntries = [];
  assert.match(pages.renderStructureResult(saved, null), /Cij is 0 for all pairs/);
  assert.doesNotMatch(pages.renderStructureResult(saved, null), /Cij was not recorded/);
  delete saved.evidence.cij;
  assert.match(pages.renderStructureResult(saved, null), /Cij was not recorded for this prediction/);
  assert.equal(ui.handleAction("download-cplfold-cij", current, api), false);
  assert.doesNotMatch(sequenceOnlyCplfoldHtml, /data-structure-cij|download-cplfold-cij/);
}

const pseudoknotFreeSetupState = Object.assign({}, cplfoldState, {
  structure: Object.assign({}, cplfoldState.structure, {
    cplfoldAllowPseudoknot: false,
    result: null,
    status: "idle",
    operation: null,
    message: ""
  })
});
const pseudoknotFreeSetupHtml = context.window.Hyb2Pages.renderStructure(pseudoknotFreeSetupState);
assert.match(pseudoknotFreeSetupHtml, /Secondary structure only/);
assert.match(pseudoknotFreeSetupHtml, /value="false"[^>]*data-key="cplfoldAllowPseudoknot"[^>]* checked/);
assert.doesNotMatch(pseudoknotFreeSetupHtml, /value="true"[^>]*data-key="cplfoldAllowPseudoknot"[^>]* checked/);
assert.match(context.window.Hyb2StructureUI.localCplfoldCommand(pseudoknotFreeSetupState.structure, true), /--no-pseudoknot/);
const pseudoknotFreeResult = Object.assign({}, cplfoldState.structure.result, {
  algorithm: "CPLfold pseudoknot-free secondary-structure prediction",
  allowPseudoknot: false,
  structureType: "phase1",
  topology: "nested",
  crossingPairs: 0,
  parameters: Object.assign({}, cplfoldState.structure.result.parameters, { allowPseudoknot: false }),
  candidates: [cplfoldState.structure.result.candidates[1]]
});
const pseudoknotFreeResultHtml = context.window.Hyb2Pages.renderStructureResult(pseudoknotFreeResult, null);
assert.match(pseudoknotFreeResultHtml, /Pseudoknot search disabled/);
assert.match(pseudoknotFreeResultHtml, /Phase 2 was skipped, so no pairs cross; beta is ignored\./);
assert.match(pseudoknotFreeResultHtml, /ranked [\d,]+ phase-1 secondary-structure candidates?\. Phase 2 was skipped/);
const pseudoknotFreeReport = context.window.Hyb2StructureUI.structureReport(pseudoknotFreeSetupState, pseudoknotFreeResult);
assert.equal(pseudoknotFreeReport.prediction.pseudoknotAllowed, false);
assert.equal(pseudoknotFreeReport.methodScope.cplfoldPseudoknotPrediction, false);

const oversizedCplfoldState = structureState("none", "");
oversizedCplfoldState.records = [{ id: "read-1", index: 0, rnaOne: "RNA_A", rnaOneStart: 1, rnaOneEnd: 6,
  rnaTwo: "RNA_A", rnaTwoStart: 60, rnaTwoEnd: 66, isHomodimer: false }];
oversizedCplfoldState.fasta = { mapping: { RNA_A: "RNA_A" }, sequences: [{ id: "RNA_A", sequence: "A".repeat(76) }] };
Object.assign(oversizedCplfoldState.structure, {
  engine: "cplfold",
  source: "reference",
  rna: "RNA_A",
  start: "1",
  end: "76",
  cplfoldEvidence: "hyb-blocks",
  cplfoldBeam: "20",
  cplfoldMaxPhase1: "1",
  cplfoldEnergyDelta: "5",
  cplfoldEnergyModel: "DP09",
  cplfoldAlpha: "0.5",
  cplfoldBeta: "0"
});
providerView(oversizedCplfoldState);
const workersBeforeOversizedCplfold = workerInstances.length;
assert.equal(context.window.Hyb2Structure.predict(oversizedCplfoldState, controllerApiForCplfold()), false);
assert.equal(workerInstances.length, workersBeforeOversizedCplfold);

function controllerApiForCplfold() {
  return { render: function () {}, showToast: function (message) { assert.match(message, /Check browser capacity first/); } };
}

const pngEvents = { downloads: [], toasts: [], revoked: [] };
state.structure.viewMode = "arc";
const exportSvg = {
  attributes: { viewBox: "0 0 920 300", width: "100%", height: "300" },
  getAttribute: function (name) { return this.attributes[name] || ""; },
  setAttribute: function (name, value) { this.attributes[name] = value; },
  cloneNode: function () {
    return {
      attributes: Object.assign({}, this.attributes),
      getAttribute: this.getAttribute,
      setAttribute: this.setAttribute
    };
  }
};
let drawCall = null;
const pngBlob = new Blob(["png"], { type: "image/png" });
context.document = {
  querySelector: function () { return exportSvg; },
  createElement: function (name) {
    assert.equal(name, "canvas");
    return {
      width: 0,
      height: 0,
      getContext: function (kind) {
        assert.equal(kind, "2d");
        return {
          drawImage: function () { drawCall = Array.from(arguments); }
        };
      },
      toBlob: function (callback, type) {
        assert.equal(type, "image/png");
        callback(pngBlob);
      }
    };
  }
};
context.XMLSerializer = function () {};
context.XMLSerializer.prototype.serializeToString = function (svg) {
  assert.equal(svg.attributes.width, "1840");
  assert.equal(svg.attributes.height, "600");
  return '<svg viewBox="0 0 920 300"></svg>';
};
context.Blob = Blob;
context.URL = {
  createObjectURL: function (blob) {
    assert.equal(blob.type, "image/svg+xml;charset=utf-8");
    return "blob:structure-svg";
  },
  revokeObjectURL: function (url) { pngEvents.revoked.push(url); }
};
context.Image = function () {};
Object.defineProperty(context.Image.prototype, "src", {
  set: function (value) {
    assert.equal(value, "blob:structure-svg");
    this.onload();
  }
});
const pngApi = {
  downloadBlob: function (fileName, blob) { pngEvents.downloads.push({ fileName: fileName, blob: blob }); },
  showToast: function (message) { pngEvents.toasts.push(message); }
};
assert.equal(context.window.Hyb2StructureUI.handleAction("download-structure-png", state, pngApi), true);
assert.equal(pngEvents.downloads.length, 1);
assert.equal(pngEvents.downloads[0].fileName, "rna-secondary-structure-arcs.png");
assert.equal(pngEvents.downloads[0].blob, pngBlob);
assert.equal(drawCall[3], 1840);
assert.equal(drawCall[4], 600);
assert.deepEqual(pngEvents.revoked, ["blob:structure-svg"]);
assert.match(pngEvents.toasts.at(-1), /Structure PNG downloaded\./);

context.document.querySelector = function () { return null; };
const missingPngEvents = { downloads: 0, toasts: [] };
assert.equal(context.window.Hyb2StructureUI.handleAction("download-structure-png", state, {
  downloadBlob: function () { missingPngEvents.downloads += 1; },
  showToast: function (message) { missingPngEvents.toasts.push(message); }
}), true);
assert.equal(missingPngEvents.downloads, 0);
assert.match(missingPngEvents.toasts.at(-1), /not ready to export/);

context.document.querySelector = function () { return exportSvg; };
context.document.createElement = function () {
  return {
    width: 0,
    height: 0,
    getContext: function () { return { drawImage: function () {} }; },
    toBlob: function (callback) { callback(null); }
  };
};
const failedPngEvents = { downloads: 0, toasts: [] };
assert.equal(context.window.Hyb2StructureUI.handleAction("download-structure-png", state, {
  downloadBlob: function () { failedPngEvents.downloads += 1; },
  showToast: function (message) { failedPngEvents.toasts.push(message); }
}), true);
assert.equal(failedPngEvents.downloads, 0, "a null canvas blob must not start a download");
assert.match(failedPngEvents.toasts.at(-1), /could not create the structure PNG/);

const parsed = context.window.Hyb2Structure.parseManualConstraints("4-8\n3-9", "GCGCUUCGCC", 3);
assert.deepEqual(JSON.parse(JSON.stringify(parsed)), [{ left: 3, right: 9 }, { left: 4, right: 8 }]);
assert.throws(function () {
  context.window.Hyb2Structure.parseManualConstraints("4,8", "GCGCUUCGCC", 3);
}, /i-j format/);
assert.throws(function () {
  context.window.Hyb2Structure.parseManualConstraints("3-9\n3-10", "GCGCUUCGCC", 3);
}, /reuses a nucleotide/);
assert.throws(function () {
  context.window.Hyb2Structure.parseManualConstraints("1-7\n3-9", "GCGCUUCGCC", 3);
}, /must not cross/);

const controllerApi = {
  renders: 0,
  toasts: [],
  render: function () { this.renders += 1; },
  showToast: function (message) { this.toasts.push(message); }
};
const controllerWorkerBaseline = workerInstances.length;
const constrainedState = structureState("manual-hard-base-pairs", "4-8");
assert.equal(context.window.Hyb2Structure.predict(constrainedState, controllerApi), true);
assert.equal(workerInstances.length, controllerWorkerBaseline + 1);
assert.equal(workerInstances.at(-1).url, "./structure.worker.js?build=local");
assert.deepEqual(JSON.parse(JSON.stringify(workerInstances.at(-1).message.constraints)), [{ left: 4, right: 8 }]);

const plainState = structureState("none", "not parsed in plain mode");
assert.equal(context.window.Hyb2Structure.predict(plainState, controllerApi), true);
assert.equal(workerInstances.length, controllerWorkerBaseline + 2);
assert.deepEqual(JSON.parse(JSON.stringify(workerInstances.at(-1).message.constraints)), []);

const referenceState = structureState("none", "");
referenceState.fasta = { mapping: { RNA_A: "ref_A" },
  sequences: context.window.Hyb2Data.parseFasta(">ref_A\nA\u0085cgtacgtacgt\n") };
referenceState.structure.source = "reference";
referenceState.structure.rna = "RNA_A";
referenceState.structure.start = "";
referenceState.structure.end = "";
providerView(referenceState);
const effectiveReference = context.window.Hyb2Pages.getStructureSequence(referenceState);
assert.equal(effectiveReference.sourceStart, 1);
assert.equal(effectiveReference.sourceEnd, 12, "blank bounds span bases, not FASTA layout characters");
const beforeShort = workerInstances.length;
for (const [start, end] of [["2", "10"], ["", "9"], ["4", ""]]) {
  Object.assign(referenceState.structure, { start, end });
  assert.equal(context.window.Hyb2Structure.predict(referenceState, controllerApi), false, `${start}..${end} selects nine bases`);
  assert.match(controllerApi.toasts.at(-1), /at least 10 nt/);
}
assert.equal(workerInstances.length, beforeShort);
referenceState.structure.start = "2";
referenceState.structure.end = "11";
assert.equal(context.window.Hyb2Structure.predict(referenceState, controllerApi), true);
const referenceWorker = workerInstances.at(-1);
assert.equal(referenceWorker.message.sequence, "CGUACGUACG", "slice the normalized reference at 1-based inclusive coordinates");
referenceWorker.onmessage({ data: { type: "complete", result: {
  algorithm: "ViennaRNA MFE", sequence: "CGUACGUACG", dotBracket: "..........", pairs: []
} } });
assert.equal(referenceState.structure.result.label, "RNA_A:2-11");
assert.equal(referenceState.structure.result.sourceRna, "RNA_A");
assert.equal(referenceState.structure.result.sourceStart, 2);
assert.equal(referenceState.structure.result.sourceEnd, 11);
const windowRules = context.Hyb2FoldText;
const previousMinimum = windowRules.minWindowNt;
try {
  windowRules.minWindowNt = 13;
  assert.equal(context.window.Hyb2Structure.predict(referenceState, controllerApi), false);
  assert.match(controllerApi.toasts.at(-1), /at least 13 nt/);
  const whole = { ...referenceState, structure: { ...referenceState.structure, start: "", end: "" } };
  assert.equal(context.window.Hyb2Pages.getStructureSequence(whole).sequence, "ACGUACGUACGU", "blank bounds request the whole RNA, not a window");
} finally {
  windowRules.minWindowNt = previousMinimum;
}

// Task input policy is source-specific, after normalization. The prepared
// engine accepts shorter input; the form must not invent a fourth cutoff.
// A HYB record or a pasted sequence folds from the sequence only, with
// ViennaRNA MFE; so does a form saved as sequence-only CPLfold ("cplfold").
function lengthState(source, length, engine = "viennarna", bounds = {}) {
  const target = structureState("none", "");
  Object.assign(target.structure, {engine, source, cplfoldMode: "single", cplfoldEvidence: "none",
    pastedSequence: ">mine\r1 " + "g".repeat(length) + "\u0085", rna: "A", start: "", end: "", ...bounds});
  if (source === "record") {
    target.structure.selectedRecordIndex = 0;
    target.records = [{id: "short", index: 0, sequence: " g".repeat(length) + "\u0085"}];
  }
  if (source === "reference") {
    target.fasta = {mapping: {A: "A"}, sequences: [{id: "A", sequence: "g\u0085".repeat(length)}]};
  }
  return providerView(target);
}
function checkInputLength(target, accepted, expectedLength, minimum) {
  const info = context.window.Hyb2Pages.getStructureSequence(target);
  const before = workerRequests, instances = workerInstances.length;
  if (accepted) {
    assert.equal(info.error, "", JSON.stringify(target.structure));
    assert.equal(info.sequence, "G".repeat(expectedLength));
  } else {
    assert.match(info.error, new RegExp("at least " + minimum + " nt"));
  }
  assert.equal(context.window.Hyb2Structure.predict(target, controllerApi), accepted, info.error);
  assert.equal(workerRequests, before + Number(accepted));
  if (accepted) {
    assert.deepEqual([target.structure.engine, target.structureWorker.message.type], ["viennarna", "fold"]);
    assert.equal(target.structureWorker.message.sequence, info.sequence);
    context.window.Hyb2Structure.cancel(target);
  } else assert.equal(workerInstances.length, instances);
}
for (const engine of ["cplfold", "viennarna"]) {
  for (const length of [4, 5, 7]) checkInputLength(lengthState("paste", length, engine), length >= 5, length, 5);
  for (const source of ["record", "reference"]) {
    for (const length of [0, 1]) checkInputLength(lengthState(source, length, engine), length >= 1, length, 1);
  }
  const whole = lengthState("reference", 4, engine);
  checkInputLength(whole, true, 4);
  // Covering the entire record does not make typed coordinates a whole-record request.
  for (const [start, end] of [["1", "4"], ["1", ""], ["", "4"]]) {
    Object.assign(whole.structure, {start, end});
    checkInputLength(whole, false, 4, 10);
  }
}
const originalMinima = {minPastedNt: windowRules.minPastedNt, minSequenceNt: windowRules.minSequenceNt};
try {
  windowRules.minPastedNt = 6;
  checkInputLength(lengthState("paste", 5), false, 5, 6);
  checkInputLength(lengthState("paste", 6), true, 6);
  checkInputLength(lengthState("record", 1), true, 1);
  windowRules.minPastedNt = originalMinima.minPastedNt;
  windowRules.minSequenceNt = 11;
  checkInputLength(lengthState("paste", 5), true, 5);
  checkInputLength(lengthState("reference", 12, "viennarna", {start: "2", end: "11"}), true, 10);
  for (const source of ["record", "reference"]) {
    checkInputLength(lengthState(source, 10), false, 10, 11);
    checkInputLength(lengthState(source, 11), true, 11);
  }
} finally {
  Object.assign(windowRules, originalMinima);
}

referenceState.fasta.sequences = [{ id: "ref_A", sequence: "AAAAAAAAAAAA" }, { id: "ref_A", sequence: "CCCCCCCCCCCC" }];
providerView(referenceState);
const beforeDuplicate = workerInstances.length;
assert.equal(context.window.Hyb2Structure.predict(referenceState, controllerApi), false);
assert.match(controllerApi.toasts.at(-1), /duplicate.*ref_A/i);
assert.equal(workerInstances.length, beforeDuplicate);
for (const raw of ["ACGUACGUACGUN", "ACGUANGUACGU"]) {
  referenceState.fasta.sequences = context.window.Hyb2Data.parseFasta(">ref_A\n" + raw);
  providerView(referenceState);
  const previousCount = workerInstances.length;
  assert.equal(context.window.Hyb2Structure.predict(referenceState, controllerApi), false);
  assert.match(controllerApi.toasts.at(-1), /unsupported.*N/i);
  assert.equal(workerInstances.length, previousCount, "a single-strand fold validates the whole selected record");
}

const invalidState = structureState("manual-hard-base-pairs", "4,8");
const workersBeforeInvalidSyntax = workerInstances.length;
assert.equal(context.window.Hyb2Structure.predict(invalidState, controllerApi), false);
assert.equal(workerInstances.length, workersBeforeInvalidSyntax, "Invalid manual syntax must not start a Worker");
assert.equal(invalidState.structure.status, "error");
assert.match(controllerApi.toasts.at(-1), /i-j format/);

const zeroBoundaryState = structureState("none", "");
zeroBoundaryState.structure.minimumLoop = "0";
zeroBoundaryState.structure.temperature = "0";
assert.equal(context.window.Hyb2Structure.predict(zeroBoundaryState, controllerApi), true);
assert.equal(workerInstances.at(-1).message.minimumLoop, 0, "A zero-nucleotide minimum loop is a valid explicit boundary");
assert.equal(workerInstances.at(-1).message.temperature, 0, "0 °C is a valid explicit boundary");

const upperBoundaryState = structureState("none", "");
upperBoundaryState.structure.minimumLoop = "12";
upperBoundaryState.structure.temperature = "100";
assert.equal(context.window.Hyb2Structure.predict(upperBoundaryState, controllerApi), true);
assert.equal(workerInstances.at(-1).message.minimumLoop, 12);
assert.equal(workerInstances.at(-1).message.temperature, 100);

const legacyState = structureState("none", "");
delete legacyState.structure.minimumLoop;
delete legacyState.structure.temperature;
assert.equal(context.window.Hyb2Structure.predict(legacyState, controllerApi), true);
assert.equal(workerInstances.at(-1).message.minimumLoop, 3, "A missing legacy minimumLoop field should use the default");
assert.equal(workerInstances.at(-1).message.temperature, 37, "A missing legacy temperature field should use the default");

const resetState = structureState("manual-hard-base-pairs", "2-9");
resetState.structure.selectedNucleotide = 7;
resetState.structure.result = { stale: true };
resetState.structure.allowLarge = true;
context.window.Hyb2Structure.reset(resetState, { clearConstraints: true });
assert.equal(resetState.structure.result, null);
assert.equal(resetState.structure.selectedNucleotide, null,
  "invalidating a fold must not carry a nucleotide selection into another result");
assert.equal(resetState.structure.constraintMode, "manual-hard-base-pairs",
  "clearing sequence-specific pairs may keep the user in explicit constraint-entry mode");
assert.equal(resetState.structure.constraintText, "",
  "sequence-provenance changes must not apply hard pairs authored for a different sequence");
assert.equal(resetState.structure.allowLarge, false,
  "large-sequence consent must be renewed after changing sequence provenance");
const parameterResetState = structureState("manual-hard-base-pairs", "2-9");
parameterResetState.structure.selectedNucleotide = 2;
context.window.Hyb2Structure.reset(parameterResetState);
assert.equal(parameterResetState.structure.constraintText, "2-9",
  "parameter-only invalidation may retain explicitly authored hard pairs for the same sequence");
assert.equal(parameterResetState.structure.selectedNucleotide, null);

[
  { field: "minimumLoop", value: "", pattern: /whole number from 0 to 12/ },
  { field: "minimumLoop", value: "three", pattern: /whole number from 0 to 12/ },
  { field: "minimumLoop", value: "3.5", pattern: /whole number from 0 to 12/ },
  { field: "minimumLoop", value: "-1", pattern: /whole number from 0 to 12/ },
  { field: "minimumLoop", value: "13", pattern: /whole number from 0 to 12/ },
  { field: "minimumLoop", value: null, pattern: /whole number from 0 to 12/ },
  { field: "temperature", value: "", pattern: /number from 0 to 100 °C/ },
  { field: "temperature", value: "cold", pattern: /number from 0 to 100 °C/ },
  { field: "temperature", value: "-0.1", pattern: /number from 0 to 100 °C/ },
  { field: "temperature", value: "100.1", pattern: /number from 0 to 100 °C/ },
  { field: "temperature", value: null, pattern: /number from 0 to 100 °C/ }
].forEach(function (fixture) {
  const parameterState = structureState("none", "");
  const workersBefore = workerInstances.length;
  parameterState.structure[fixture.field] = fixture.value;
  assert.equal(context.window.Hyb2Structure.predict(parameterState, controllerApi), false,
    fixture.field + "=" + String(fixture.value) + " should be rejected");
  assert.equal(workerInstances.length, workersBefore, "Invalid parameters must not start a Worker");
  assert.equal(parameterState.structure.status, "error");
  assert.match(parameterState.structure.message, fixture.pattern);
  assert.equal(controllerApi.toasts.at(-1), parameterState.structure.message,
    "The actionable parameter error should also be shown as a toast");
});

// Mirrors web/page-data.js: pages receive DataProvider results in
// state.view / state.reference instead of raw records and the parsed FASTA.
function providerView(target) {
  const fasta = target.fasta || null;
  const records = target.records || [];
  const structure = target.structure || {};
  // as page-data.js loads it
  const guided = context.window.Hyb2Data.structureSteps(structure).evidence === "guided";
  const rnas = [structure.rna, structure.secondRna].filter(function (rna, index, list) { return rna && list.indexOf(rna) === index; });
  const mapped = {};
  Object.keys(fasta && fasta.mapping || {}).forEach(function (rna) {
    const entry = (fasta.sequences || []).find(function (item) { return item.id === fasta.mapping[rna]; });
    mapped[rna] = { referenceId: fasta.mapping[rna], length: entry ? entry.sequence.length : 0 };
  });
  target.reference = fasta ? {
    fileName: fasta.fileName, fileSize: fasta.fileSize, sha256: fasta.sha256,
    mapping: Object.assign({}, fasta.mapping), mapped: mapped, sequenceCount: (fasta.sequences || []).length
  } : null;
  target.view = Object.assign({}, target.view, {
    structureRecords: records.slice(0, 500),
    structureEvidence: fasta ? {
      fasta: { sequences: fasta.sequences || [], mapping: Object.assign({}, fasta.mapping) },
      records: guided ? records : null,
      guided: guided,
      rnas: rnas
    } : null
  });
  return target;
}

function structureState(constraintMode, constraintText) {
  return {
    summary: { rnaNames: [], fileName: "fixture.hyb", sha256: "fixture" },
    records: [],
    structureWorker: null,
    structure: {
      source: "paste",
      engine: "viennarna",
      pastedSequence: "GCGCUUCGCC",
      selectedRecordIndex: null,
      minimumLoop: "3",
      temperature: "37",
      constraintMode: constraintMode,
      constraintText: constraintText,
      evidenceLayout: "single",
      secondRna: "",
      secondStart: "",
      secondEnd: "",
      homodimerOnly: false,
      allowLarge: false,
      selectedNucleotide: null,
      status: "idle",
      progress: 0,
      message: "",
      result: null,
      runId: 0
    }
  };
}

process.stdout.write("structure-render-controller-contract: ok\n");
