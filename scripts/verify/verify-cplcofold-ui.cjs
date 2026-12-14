"use strict";
// UI/controller contracts only: no folding runtime or network requests.
const assert = require("node:assert/strict"), fs = require("node:fs"), path = require("node:path"), vm = require("node:vm");
const coordinateCases = require("../../desktop/runtime/tests/coordinate_cases.json");
const root = path.resolve(__dirname, "..", ".."), workers = [];
let workerRequests = 0;
class Worker {
  constructor(url) { this.url = url; workers.push(this); }
  postMessage(message) { workerRequests++; this.message = message; }
  terminate() { this.terminated = true; }
}
class Element {
  constructor(tag) { this.tag = tag; this.attributes = {}; this.children = []; }
  setAttribute(key, value) { this.attributes[key] = String(value); }
  getAttribute(key) { return this.attributes[key]; }
  appendChild(child) { this.children.push(child); return child; }
}
const document = {querySelector: () => null, documentElement: {dataset: {}}, createElementNS: (_, tag) => new Element(tag)};
const context = vm.createContext({console, Worker, document,
  getComputedStyle: () => ({getPropertyValue: () => "#123456"}),
  window: {}
});
for (const file of ["support-kernels.js", "analysis-data.js", "comrades-analysis.js", "analysis-pages.js", "structure-controller.js", "structure-ui.js", "analysis-ui.js"]) {
  vm.runInContext(fs.readFileSync(path.join(root, "web", file), "utf8"), context, {filename: file});
}
const {Hyb2Pages: pages, Hyb2Structure: controller, Hyb2StructureUI: ui, Hyb2UI: controls} = context.window;
const plain = value => JSON.parse(JSON.stringify(value));
const api = {toasts: [], downloads: [], copies: [], navigations: [], navigate(page) { this.navigations.push(page); }, render() {}, showToast(message) { this.toasts.push(message); },
  download(name, contents) { this.downloads.push({name, contents}); }, copyText(text) { this.copies.push(text); }};
// Two pasted strands with no HYB evidence. The form predates the three setup
// steps (sequence-only CPLcofold, which is no longer offered): it opens and
// folds as Sequence only, Two regions, RNAcofold.
function state(overrides = {}) {
  return {summary: {rnaNames: []}, records: [], structure: {
    engine: "cplfold", cplfoldMode: "cofold", source: "paste", pastedSequence: "GGG", cplfoldSequenceTwo: "CCC",
    cplfoldEvidence: "none", cplfoldBeam: "20", cplfoldMaxPhase1: "1", cplfoldEnergyDelta: "0",
    cplfoldEnergyModel: "DP09", cplfoldAlpha: "0.5", cplfoldBeta: "0", cplfoldAllowPseudoknot: false,
    status: "idle", result: null, viewMode: "folded", ...overrides
  }};
}
// CPLfold and CPLcofold are always guided by the HYB chimeras. CPLcofold
// folds reference regions A:1-a (G…) and B:1-b (C…), with HYB rows joining
// A:1 to B:1 and A:1 to A:a; CPLfold (cplfoldMode "single") folds A:1-a.
function cplState({a = 3, b = 3, ...overrides} = {}) {
  const target = state({source: "reference", rna: "A", start: 1, end: a, secondRna: "B", secondStart: 1, secondEnd: b,
    cplfoldEvidence: "hyb-blocks", ...overrides});
  target.summary.rnaNames = ["A", "B"];
  target.reference = {mapping: {A: "A", B: "B"}};
  target.view = {structureEvidence: {guided: true, rnas: ["A", "B"], records: [
    {id: "cross", index: 0, rnaOne: "A", rnaOneStart: 1, rnaOneEnd: 1, rnaTwo: "B", rnaTwoStart: 1, rnaTwoEnd: 1},
    {id: "intra", index: 1, rnaOne: "A", rnaOneStart: 1, rnaOneEnd: 1, rnaTwo: "A", rnaTwoStart: a, rnaTwoEnd: a}],
  fasta: {mapping: {A: "A", B: "B"}, sequences: [{id: "A", sequence: "G".repeat(1200)}, {id: "B", sequence: "C".repeat(1200)}]}}};
  return target;
}
// Download local inputs of a guided fold: the FASTA and the bonus matrix,
// once the worker has prepared the matrix. Returns the downloaded files.
function localInputs(target) {
  const downloads = api.downloads.length;
  assert.equal(ui.handleAction("download-local-cplfold-input", target, api), true);
  assert.equal(api.downloads.length, downloads, "both files wait for the current matrix");
  const {type, sequence, cutpoint} = target.structureWorker.message;
  assert.equal(type, "cplfold-bonus-matrix");
  target.structureWorker.onmessage({data: {type: "bonus-matrix-complete", result: {sequence, cutpoint,
    evidence: {source: "hyb-block-intervals", bonusEntries: [{one: 1, two: sequence.length, value: 1}]}}}});
  return api.downloads.slice(downloads);
}
const steps = target => plain(context.window.Hyb2Data.structureSteps(target.structure));
let current = state({pastedSequence: " ggt ", cplfoldSequenceTwo: " aCC "});
const numbered = state({pastedSequence: "\ufeff>label & 1\r1 GGGGAAAACCCC&ggttttcccc", cplfoldSequenceTwo: ""});
const numberedInfo = pages.getStructureSequence(numbered);
assert.deepEqual([numberedInfo.sequence, numberedInfo.cutpoint], ["GGGGAAAACCCCGGUUUUCCCC", 12]);
assert.match(pages.getStructureSequence(state({pastedSequence: ">a\nggg\n>b\nccc"})).error, /2 FASTA records/);
assert.deepEqual(plain(context.window.Hyb2Data.normaliseFoldSequence("1 ggt", false).invalid), ["1"]);
// Removing U from the input contract must block even a DNA T normalized to U.
{
  const rules = context.Hyb2FoldText, original = rules.alphabet;
  try {
    rules.alphabet = "ACG";
    const count = workers.length;
    assert.equal(controller.predict(numbered, api), false);
    assert.equal(workers.length, count);
    assert.equal(pages.getStructureSequence(state({pastedSequence: "ggg&ccc", cplfoldSequenceTwo: ""})).displaySequence, "GGG&CCC");
  } finally { rules.alphabet = original; }
}
let info = pages.getStructureSequence(current);
assert.deepEqual(plain([info.sequence, info.displaySequence, info.cutpoint, info.strandLengths, info.error]), ["GGUACC", "GGU&ACC", 3, [3, 3], ""]);
{
  const html = pages.renderStructure(current);
  assert.deepEqual(steps(current), {evidence: "sequence", regions: "two", algorithm: "rnacofold"});
  assert.match(html, /data-key="stepAlgorithm"><option value="rnacofold" selected>RNAcofold<\/option><\/select>/);
  assert.match(html, /data-key="cplfoldSequenceTwo"/);
  assert.match(html, /Predict RNAcofold structure/);
  assert.match(html, /RNAcofold · Pasted RNA A \+ RNA B · 6 nt · sequence only/, "Setup summary");
  assert.doesNotMatch(html, /data-key="cplfoldEvidence"|data-key="cplfoldEnergyModel"/, "no sequence-only CPLcofold");
  const guided = pages.renderStructure(cplState());
  assert.match(guided, /data-key="stepAlgorithm"><option value="cplcofold" selected>CPLcofold · Hyb2<\/option><\/select>/);
  assert.match(guided, /Predict CPLcofold candidates/);
  assert.doesNotMatch(guided, /value="CC09"|value="RE"/);
}
for (const [a, b] of [["G&", ""], ["&C", ""], ["G&C&A", ""], ["G&C", "A"], ["", "C"], ["G", ""], ["GN", "C"], ["G", "C&"]]) {
  const invalid = state({pastedSequence: a, cplfoldSequenceTwo: b});
  assert.ok(pages.getStructureSequence(invalid).error, `${a}/${b} must fail`);
  const count = workers.length;
  assert.equal(controller.predict(invalid, api), false); assert.equal(workers.length, count);
}
const joined = pages.getStructureSequence(state({pastedSequence: "GGG&CCC", cplfoldSequenceTwo: ""}));
assert.equal(joined.sequence, "GGGCCC"); assert.equal(joined.cutpoint, 3);
assert.ok(pages.getStructureSequence(state({cplfoldMode: "single", pastedSequence: "GGG&CCC"})).error);
for (const length of [1, 4]) {
  const target = state({pastedSequence: ">A\r1 " + "g".repeat(length), cplfoldSequenceTwo: "c\u0085".repeat(length)});
  assert.equal(pages.getStructureSequence(target).displaySequence, "G".repeat(length) + "&" + "C".repeat(length));
  assert.equal(controller.predict(target, api), true);
  assert.deepEqual(plain([workers.at(-1).message.type, workers.at(-1).message.sequenceA, workers.at(-1).message.sequenceB]),
    ["cofold", "G".repeat(length), "C".repeat(length)]);
  controller.cancel(target);
}
{
  const rules = context.Hyb2FoldText;
  const original = {minSequenceNt: rules.minSequenceNt, minPastedNt: rules.minPastedNt, minWindowNt: rules.minWindowNt};
  try {
    Object.assign(rules, {minSequenceNt: 3, minPastedNt: 20, minWindowNt: 30});
    for (const [a, b] of [["GG", "CCC"], ["GGG", "CC"], ["GG&CCC", ""], ["GGG&CC", ""]]) {
      const target = state({pastedSequence: a, cplfoldSequenceTwo: b});
      const before = workers.length;
      assert.match(pages.getStructureSequence(target).error, /at least 3 nt/);
      assert.equal(controller.predict(target, api), false);
      assert.equal(workers.length, before);
    }
    const target = state({pastedSequence: "GGG", cplfoldSequenceTwo: "CCC"});
    assert.equal(controller.predict(target, api), true,
      "two pasted fragments do not inherit the single-paste or single-window cutoff");
    controller.cancel(target);
  } finally { Object.assign(rules, original); }
}
// Two regions for CPLfold is CPLcofold: a model CPLcofold lacks becomes its default.
const changed = cplState({cplfoldMode: "single", a: 10, cplfoldEnergyModel: "CC09"});
controls.handleChange(changed, {dataset: {feature: "structure-control", key: "stepRegions"}, value: "two", type: "select-one"}, api);
assert.deepEqual(steps(changed), {evidence: "guided", regions: "two", algorithm: "cplcofold"});
assert.equal(changed.structure.cplfoldEnergyModel, "DP09");
// RNAcofold sends the two strands to the ViennaRNA worker; CPLcofold sends
// the same strands, cut from the reference, with their HYB rows.
current = state(); assert.equal(controller.predict(current, api), true);
assert.match(workers.at(-1).url, /structure\.worker\.js/);
assert.deepEqual(plain(workers.at(-1).message), {type: "cofold", sequenceA: "GGG", sequenceB: "CCC", minimumLoop: 3, temperature: 37});
controller.cancel(current);
current = cplState(); assert.equal(controller.predict(current, api), true);
assert.match(workers.at(-1).url, /cplfold\.worker\.mjs/);
assert.deepEqual(plain([workers.at(-1).message.sequence, workers.at(-1).message.cutpoint, workers.at(-1).message.evidenceMode, workers.at(-1).message.evidenceArms.length]), ["GGGCCC", 3, "hyb-blocks", 2]);
assert.equal(workers.at(-1).message.allowPseudoknot, false); controller.cancel(current);
function assertRejectsLocalOptions(target, issue) {
  const count = workers.length, requests = workerRequests;
  const downloads = api.downloads.length, toasts = api.toasts.length;
  assert.equal(ui.handleAction("download-local-cplfold-input", target, api), true);
  assert.equal(api.downloads.length, downloads, "no partial FASTA or bonus TSV");
  assert.deepEqual([workers.length, workerRequests], [count, requests], "no worker started or sent a request");
  assert.equal(api.toasts.length, toasts + 1);
  const message = api.toasts.at(-1);
  assert.match(message, issue);
  assert.doesNotMatch(message, /bin\/cpl(?:co)?fold/);
  assert.throws(() => ui.localCplfoldCommand(target.structure, target.structure.cplfoldEvidence === "hyb-blocks"), {message});
  return message;
}
function assertRejectsModel(target) {
  const workerCount = workers.length, runId = target.structure.runId;
  const engine = target.structure.cplfoldMode === "cofold" ? "CPLcofold" : "CPLfold";
  const message = assertRejectsLocalOptions(target, new RegExp(engine + " energy model"));
  assert.ok(message.includes(context.Hyb2EngineParameters[engine.toLowerCase()].models.map(model => model.value).join(", ")));
  assert.equal(controller.predict(target, api), false);
  assert.equal(api.toasts.at(-1), message);
  assert.equal(controller.probeCplfoldCapacity(target, api), false);
  assert.equal(api.toasts.at(-1), message);
  assert.equal(workers.length, workerCount);
  assert.equal(target.structure.runId, runId, "no prediction, probe or matrix request, even on a reused worker");
}
assertRejectsModel(cplState({cplfoldEnergyModel: "CC09"}));
assertRejectsModel(cplState({cplfoldMode: "single", a: 10, cplfoldEnergyModel: "retired"}));
for (const [mode, input] of [["cofold", "dp03"], ["cofold", "dP09"], ["single", "cc09"]]) {
  const target = cplState({cplfoldMode: mode, a: 10, cplfoldEnergyModel: input});
  assert.equal(controller.predict(target, api), true);
  assert.equal(target.structureWorker.message.energyModel, input.toUpperCase());
  controller.cancel(target);
  assert.deepEqual(localInputs(target).map(file => file.name), ["cplfold-input.fasta", "cplfold-bonus-matrix.tsv"]);
  assert.ok(api.toasts.at(-1).includes("--model " + input.toUpperCase() + " "));
}
const badTopology = cplState({cplfoldAllowPseudoknot: "false"});
const workerCount = workers.length, downloadCount = api.downloads.length;
assert.doesNotMatch(pages.renderStructure(badTopology), /data-key="cplfoldAllowPseudoknot" checked/);
assert.equal(controller.predict(badTopology, api), false);
assert.equal(controller.probeCplfoldCapacity(badTopology, api), false);
ui.handleAction("download-local-cplfold-input", badTopology, api);
assert.match(api.toasts.at(-1), /must be a boolean/);
assert.equal(workers.length, workerCount);
assert.equal(api.downloads.length, downloadCount);
// A changed catalog must drive the picker, mode transition, local command,
// request payload and limits, without a second list of models in the UI.
{
  const catalog = context.Hyb2EngineParameters;
  const original = catalog.cplcofold;
  catalog.cplcofold = {...original, models: [{value: "DP03", label: "DP03"}, {value: "NEW", label: "New cofold model"}], defaultModel: "NEW",
    ranges: {...original.ranges, energyDelta: [0, 8], beamSize: [1, 10]}, defaults: {...original.defaults, beamSize: 7, allowPseudoknot: true}};
  try {
    const target = cplState({cplfoldMode: "single", a: 10});
    const retained = cplState({cplfoldMode: "single", a: 10, cplfoldEnergyModel: "DP03"});
    controls.handleChange(retained, {dataset: {feature: "structure-control", key: "stepRegions"}, value: "two", type: "select-one"}, api);
    assert.equal(retained.structure.cplfoldEnergyModel, "DP03");
    controls.handleChange(target, {dataset: {feature: "structure-control", key: "stepRegions"}, value: "two", type: "select-one"}, api);
    assert.equal(target.structure.cplfoldEnergyModel, "NEW");
    delete target.structure.cplfoldBeam;
    delete target.structure.cplfoldAllowPseudoknot;
    assert.match(pages.renderStructure(target), /value="true"[^>]*data-key="cplfoldAllowPseudoknot" checked/);
    assert.match(ui.localCplfoldCommand(target.structure, false), /--mode pseudoknot/);
    assert.match(pages.renderStructure(target), /value="7" selected>7 · browser default/);
    assert.match(ui.localCplfoldCommand(target.structure, false), /--beam 7 /);
    assert.match(pages.renderStructure(target), /value="NEW" selected>New cofold model/);
    for (const input of ["new", undefined, null, ""]) {
      target.structure.cplfoldEnergyModel = input;
      assert.match(ui.localCplfoldCommand(target.structure, false), /--model NEW\b/);
      assert.equal(controller.predict(target, api), true);
      assert.equal(workers.at(-1).message.energyModel, "NEW");
      assert.equal(workers.at(-1).message.beamSize, 7);
      assert.equal(workers.at(-1).message.allowPseudoknot, true);
      controller.cancel(target);
    }
    target.structure.cplfoldEnergyDelta = "9";
    assert.equal(controller.predict(target, api), false);
    assert.match(api.toasts.at(-1), /from 0 to 8/);
    const stale = cplState({cplfoldBeam: "7"}); // DP09 was removed; all other parameters are valid.
    const html = pages.renderStructure(stale);
    assert.match(html, /selected disabled>Choose a supported model/);
    assert.doesNotMatch(html, /bin\/cplcofold --sequence-file/);
    assertRejectsModel(stale);
  } finally { catalog.cplcofold = original; }
}
// CPLcofold uses the browser limits and routing.
const long = cplState({a: 40, b: 40});
assert.equal(controller.predict(long, api), false); assert.match(api.toasts.at(-1), /80 nt.*75 nt browser baseline/);
assert.match(pages.renderStructure(long), /CPLcofold · Hyb2 · Browser \(Pyodide\)/);
assert.equal(controller.predict(cplState(), api), true);
const probe = cplState(); assert.equal(controller.probeCplfoldCapacity(probe, api), true);
assert.equal(workers.at(-1).message.cofold, true);
const doubleProfile = probe.structure.cplfoldCapacity.profileKey; controller.cancel(probe);
const singleProbe = cplState({cplfoldMode: "single", a: 10}); assert.equal(controller.probeCplfoldCapacity(singleProbe, api), true);
assert.equal(workers.at(-1).message.cofold, false);
assert.notEqual(singleProbe.structure.cplfoldCapacity.profileKey, doubleProfile); controller.cancel(singleProbe);
const stale = cplState({a: 40, b: 40,
  cplfoldCapacity: {status: "ready", baselineLength: 75, hardCeiling: 500, recommendedLength: 200, profileKey: singleProbe.structure.cplfoldCapacity.profileKey}});
assert.equal(controller.predict(stale, api), false); assert.match(api.toasts.at(-1), /settings changed/i);
// Real reference coordinates map to compact A+B, retaining inter- and intra-strand reads.
const ref = state({source: "reference", rna: "A", start: "2", end: "7", secondRna: "B", secondStart: "3", secondEnd: "8", cplfoldEvidence: "hyb-blocks"});
ref.reference = {mapping: {A: "A", B: "B"}};
const records = [
  {id: "cross", index: 0, rnaOne: "A", rnaOneStart: 3, rnaOneEnd: 4, rnaTwo: "B", rnaTwoStart: 4, rnaTwoEnd: 5},
  {id: "intra-A", index: 1, rnaOne: "A", rnaOneStart: 2, rnaOneEnd: 3, rnaTwo: "A", rnaTwoStart: 6, rnaTwoEnd: 7},
  {id: "intra-B", index: 2, rnaOne: "B", rnaOneStart: 3, rnaOneEnd: 4, rnaTwo: "B", rnaTwoStart: 7, rnaTwoEnd: 8}
];
ref.view = {structureEvidence: {guided: true, rnas: ["A", "B"], records,
  fasta: {mapping: {A: "A", B: "B"}, sequences: [{id: "A", sequence: "AGGGCCCA"}, {id: "B", sequence: "AAGGGCCCAA"}]}}};
const assembly = pages.getStructureSequence(ref);
assert.equal(assembly.error, ""); assert.equal(assembly.sequence, "GGGCCCGGGCCC");
assert.equal(assembly.cutpoint, 6);
assert.match(pages.renderStructure(ref), /Region 2 start/);
assert.deepEqual(plain(assembly.assembly.evidenceArms.map(a => [a.oneStart, a.oneEnd, a.twoStart, a.twoEnd])), [[2, 3, 8, 9], [1, 2, 5, 6], [7, 8, 11, 12]]);
assert.deepEqual(plain(assembly.sourceSegments.map(s => [s.preparedStart, s.preparedEnd])), [[1, 6], [7, 12]]);
for (const fields of [{start: "7", end: "2"}, {secondStart: "8", secondEnd: "3"}]) {
  const target = {...ref, structure: {...ref.structure, ...fields}};
  const before = workers.length;
  assert.match(pages.getStructureSequence(target).error, /start must not be after the end/);
  assert.equal(controller.predict(target, api), false);
  assert.equal(workers.length, before, "reversed regions are rejected, not swapped");
}
// Preparation sees the original state values, not String(array) or a rounded
// decimal. Cover sequence-only and guided single windows as well as both sides.
{
  const modes = [
    {engine: "cplfold", cplfoldMode: "single", cplfoldEvidence: "hyb-blocks"},
    {engine: "viennarna", constraintMode: "none"},
    {engine: "viennarna", constraintMode: "none", cplfoldMode: "cofold", evidenceLayout: "paired"},
    {engine: "cplfold", cplfoldMode: "cofold", cplfoldEvidence: "hyb-blocks"}
  ];
  // Blank fields can omit a single-window bound; explicit null stays invalid.
  const invalid = coordinateCases.invalid
    .filter(value => typeof value !== "string" || value.trim() !== "")
    .concat(coordinateCases.nonFinite.map(Number));
  // Keep A/B at 8/10 nt; offset controls belong to the 24 nt direct-assembly fixture.
  const singleWindows = coordinateCases.validWindows.filter(({expected}) => expected[0] === 1 && expected[1] === 10);
  for (const mode of modes) {
    const paired = mode.cplfoldMode === "cofold" || mode.evidenceLayout === "paired";
    const guided = mode.cplfoldEvidence === "hyb-blocks";
    const base = {...ref, structure: {...ref.structure, cplfoldMode: "single", ...mode,
      rna: paired ? "A" : "B", start: 1, end: paired ? 8 : 10, secondStart: 1, secondEnd: 10},
      view: {structureEvidence: {...ref.view.structureEvidence, guided}}};
    assert.equal(pages.getStructureSequence(base).error, "");
    for (const key of paired ? ["start", "end", "secondStart", "secondEnd"] : ["start", "end"]) {
      for (const value of invalid) {
        const target = {...base, structure: {...base.structure, [key]: value}};
        const result = pages.getStructureSequence(target);
        const label = JSON.stringify({mode, key, value});
        assert.match(result.error, /whole numbers|Enter/, label);
        assert.equal(result.sequence, "", label);
        const before = workers.length;
        assert.equal(controller.predict(target, api), false, label);
        assert.equal(workers.length, before, label);
      }
    }
    if (!paired) {
      for (const {input: [start, end], expected} of singleWindows) {
        const result = pages.getStructureSequence({...base, structure: {...base.structure, start, end}});
        assert.deepEqual([result.sequence, result.sourceStart, result.sourceEnd, result.error], ["AAGGGCCCAA", expected[0], expected[1], ""]);
      }
    }
  }
  const asymmetric = pages.getStructureSequence({...ref, structure: {...ref.structure, secondEnd: " 9 "}});
  assert.deepEqual([asymmetric.sequence, asymmetric.cutpoint, asymmetric.error], ["GGGCCCGGGCCCA", 6, ""]);
  assert.deepEqual(plain(asymmetric.sourceSegments.map(segment => [segment.referenceStart, segment.referenceEnd, segment.preparedStart, segment.preparedEnd])),
    [[2, 7, 1, 6], [3, 9, 7, 13]]);
}
{
  const rules = context.Hyb2FoldText, original = rules.minSequenceNt;
  try {
    rules.minSequenceNt = 7;
    const target = {...ref, structure: {...ref.structure}};
    const before = workers.length;
    assert.match(pages.getStructureSequence(target).error, /at least 7 nt/);
    assert.equal(controller.predict(target, api), false);
    assert.equal(workers.length, before);
  } finally { rules.minSequenceNt = original; }
}
// A scope change preserves the historical fold, but Setup's local inputs
// belong to the current evidence. Equal sequence, nick and kernel are not
// evidence provenance: red supports (1,8), blue supports (2,7).
for (const mode of ["single", "cofold"]) {
  const sequence = mode === "cofold" ? "GGGGCCCC" : "GGGGCCCCAA";
  const red = {engine: mode === "cofold" ? "CPLcofold" : "CPLfold", sequence, cutpoint: mode === "cofold" ? 4 : null,
    evidenceDatasetIds: ["red"], evidenceDatasets: ["Red"],
    rawHybArms: [{recordId: "same-row", oneStart: 1, oneEnd: 1, twoStart: 8, twoEnd: 8}],
    evidence: {source: "hyb-block-intervals", supportKernel: "block", bonusEntries: [{one: 1, two: 8, value: Math.LN2}]}};
  const target = state({cplfoldMode: mode, source: "reference", rna: "A", start: "1", end: mode === "cofold" ? "4" : String(sequence.length),
    secondRna: "B", secondStart: "1", secondEnd: "4", cplfoldEvidence: "hyb-blocks",
    evidenceDatasets: "scope", status: "complete", result: red});
  target.reference = {mapping: {A: "A", B: "B"}};
  target.view = {structureEvidence: {guided: true, rnas: ["A", "B"],
    records: [{id: "same-row", index: 0, rnaOne: "A", rnaOneStart: 2, rnaOneEnd: 2,
      rnaTwo: mode === "cofold" ? "B" : "A", rnaTwoStart: mode === "cofold" ? 3 : 7, rnaTwoEnd: mode === "cofold" ? 3 : 7}],
    fasta: {mapping: {A: "A", B: "B"}, sequences: [{id: "A", sequence: mode === "cofold" ? "GGGG" : sequence}, {id: "B", sequence: "CCCC"}]}}};
  const blue = {sequence, cutpoint: red.cutpoint, evidence: {...red.evidence, supportKernel: "duplex", bonusEntries: [{one: 2, two: 7, value: Math.LN2}]}};
  // New dataset, then new rows under the historical dataset's unchanged ID and label.
  for (const [id, label] of [["blue", "Blue"], ["red", "Red"]]) {
    target.selection = {datasetIds: [id]};
    Object.assign(target.view.structureEvidence, {datasetIds: [id], datasets: [label]});
    const downloads = api.downloads.length, requests = workerRequests;
    ui.handleAction("download-local-cplfold-input", target, api);
    assert.equal(api.downloads.length, downloads, "neither file is downloaded before the current matrix succeeds");
    assert.equal(workerRequests, requests + 1);
    const worker = target.structureWorker;
    assert.deepEqual([worker.message.type, worker.message.sequence, worker.message.cutpoint ?? null, worker.message.supportKernel],
      ["cplfold-bonus-matrix", sequence, red.cutpoint, "duplex"]);
    assert.deepEqual(plain(worker.message.evidenceArms.map(a => [a.recordId, a.oneStart, a.oneEnd, a.twoStart, a.twoEnd])), [["same-row", 2, 2, 7, 7]]);
    ui.handleAction("download-local-cplfold-input", target, api);
    assert.match(api.toasts.at(-1), /finish or cancel/);
    assert.deepEqual([api.downloads.length, workerRequests], [downloads, requests + 1], "a second click leaves the running export alone");
    worker.onmessage({data: {type: "bonus-matrix-complete", result: blue}});
    const localFiles = api.downloads.slice(downloads);
    assert.deepEqual(localFiles.map(file => file.name), ["cplfold-input.fasta", "cplfold-bonus-matrix.tsv"]);
    assert.match(localFiles[1].contents, /\n2\t7\t0\.69314718/, mode + ": current blue evidence, not the red fold's matrix");
    assert.doesNotMatch(localFiles[1].contents, /\n1\t8\t/);
    assert.equal(localFiles[0].contents, mode === "cofold" ? ">HYB2_Web_RNA_A\nGGGG\n>HYB2_Web_RNA_B\nCCCC\n" : ">HYB2_Web_prepared_sequence\n" + sequence + "\n");
    assert.equal(target.structure.result, red, "matrix-only generation leaves the historical fold intact");
  }
  ui.handleAction("download-cplfold-evidence", target, api);
  assert.match(api.downloads.at(-1).contents, /\n1\t8\t0\.69314718/, "the result's explicit matrix export remains historical");
  assert.doesNotMatch(api.downloads.at(-1).contents, /\n2\t7\t/);
  for (const outcome of ["error", "crash", "cancel"]) {
    const count = api.downloads.length;
    ui.handleAction("download-local-cplfold-input", target, api);
    const worker = target.structureWorker;
    if (outcome === "error") worker.onmessage({data: {type: "error", message: "Synthetic current-matrix failure"}});
    else if (outcome === "crash") worker.onerror();
    else ui.handleAction("cancel-structure", target, api);
    worker.onmessage({data: {type: "bonus-matrix-complete", result: blue}});
    assert.equal(worker.terminated, true);
    assert.equal(api.downloads.length, count, outcome + ": no partial FASTA and no fallback to the saved matrix");
    assert.equal(target.structure.result, red);
  }
}
// Validate command options before requesting any matrix, even with a saved prediction.
const cachedMatrix = {sequence: assembly.sequence, cutpoint: assembly.cutpoint,
  evidence: {source: "hyb-block-intervals", bonusEntries: [{one: 2, two: 9, value: 1}]}};
for (const result of [null, cachedMatrix]) {
  const target = overrides => ({...ref, structure: {...ref.structure, status: result ? "complete" : "idle", result, ...overrides}});
  assertRejectsModel(target({cplfoldEnergyModel: "CC09"}));
  for (const [key, values, issue] of [
    ["cplfoldBeam", [-1, 2.5, "2e1", true], /--beam.*integer/],
    ["cplfoldMaxPhase1", [0, "1.5", "1 --quiet"], /--max-phase1.*integer/],
    ["cplfoldEnergyDelta", [-1, "", "0x10", NaN, "1e309"], /--delta/],
    ["cplfoldAlpha", [-0.5, "NaN"], /--alpha/], ["cplfoldBeta", [-1, Infinity], /--beta/],
    ["cplfoldAllowPseudoknot", ["false"], /must be a boolean/]
  ]) {
    for (const value of values) assertRejectsLocalOptions(target({[key]: value}), issue);
  }

  const valid = target({cplfoldBeam: 0, cplfoldEnergyDelta: 0, cplfoldAlpha: 0, cplfoldBeta: 0});
  const downloads = api.downloads.length, requests = workerRequests;
  ui.handleAction("download-local-cplfold-input", valid, api);
  assert.equal(workerRequests, requests + 1);
  assert.equal(api.downloads.length, downloads, "wait for both guided files");
  const worker = valid.structureWorker;
  assert.equal(worker.message.type, "cplfold-bonus-matrix");
  worker.onmessage({data: {type: "bonus-matrix-complete", result: cachedMatrix}});
  assert.deepEqual(api.downloads.slice(downloads).map(file => file.name), ["cplfold-input.fasta", "cplfold-bonus-matrix.tsv"]);
  assert.match(api.downloads.at(-1).contents, /\n2\t9\t1\./);
  assert.match(api.toasts.at(-1), /bin\/cplcofold .*--beam 0 --delta 0 .*--beta 0 --alpha 0/);
}
// The provider can leave its previous rows in the view while loading their replacement.
for (const view of [{structureEvidence: null}, {...ref.view, loading: {structureEvidence: true}}]) {
  const target = {...ref, view, structure: {...ref.structure, status: "complete", result: cachedMatrix}};
  const before = [workerRequests, api.downloads.length];
  ui.handleAction("download-local-cplfold-input", target, api);
  assert.deepEqual([workerRequests, api.downloads.length], before);
  assert.match(api.toasts.at(-1), /load/i);
  assert.equal(target.structure.result, cachedMatrix);
}
// A prediction is not a substitute for a missing input-preparation module.
delete context.window.Hyb2Pages;
try {
  const target = cplState({result: cachedMatrix});
  const before = [workerRequests, api.downloads.length];
  ui.handleAction("download-local-cplfold-input", target, api);
  assert.deepEqual([workerRequests, api.downloads.length], before);
  assert.match(api.toasts.at(-1), /valid sequence/);
} finally { context.window.Hyb2Pages = pages; }
// A saved guided form without any evidence must not silently export just the sequence.
const missingEvidence = state({cplfoldMode: "single", cplfoldEvidence: "hyb-blocks", pastedSequence: "GGGCCC"});
const beforeMissing = [workers.length, workerRequests, api.downloads.length];
ui.handleAction("download-local-cplfold-input", missingEvidence, api);
assert.deepEqual([workers.length, workerRequests, api.downloads.length], beforeMissing);
assert.match(api.toasts.at(-1), /No eligible records/);

// A kernel left in an old saved form is ignored: the About command stays, and
// the matrix is built anew with the RNAduplex read support.
const editable = {...ref, structure: {...ref.structure, cplfoldKernel: "rnacofold"}};
assert.match(pages.renderStructure(editable), /bin\/cplcofold .*--bonus-matrix-file/);
editable.structure.result = cachedMatrix; // an old Gaussian matrix cannot stand in for it
const pendingDownloads = api.downloads.length;
ui.handleAction("download-local-cplfold-input", editable, api);
assert.equal(editable.structureWorker.message.supportKernel, "duplex");
editable.structureWorker.onmessage({data: {type: "error", message: "Synthetic matrix failure"}});
assert.equal(api.downloads.length, pendingDownloads);

const delta = cplState({cplfoldEnergyDelta: "-1"});
assertRejectsLocalOptions(delta, /--delta.*nonnegative/);
assert.match(pages.renderStructure(delta), /Energy window \(--delta\) must be ≥ 0/);
assert.doesNotMatch(pages.renderStructure(delta), /bin\/cplcofold --sequence-file/);
change(delta, "cplfoldEnergyDelta", "0");
assert.match(pages.renderStructure(delta), /bin\/cplcofold .*--delta 0/);
localInputs(delta);
assert.match(api.toasts.at(-1), /bin\/cplcofold .*--delta 0/);
// bin/cplfold refuses more than 1,000 nt unless HYB2_CPLFOLD_MAX_NT raises its guard: the
// About and downloaded commands raise it to the FASTA's length, both strands.
for (const [a, b, prefix] of [[600, 400, ""], [600, 401, "HYB2_CPLFOLD_MAX_NT=1001 "]]) {
  const long = cplState({a, b});
  assert.ok(pages.renderStructure(long).includes("Run <code>" + prefix + "bin/cplcofold --sequence-file "), `${a} + ${b} nt About`);
  localInputs(long);
  assert.ok(api.toasts.at(-1).startsWith("CPLfold local inputs downloaded. Run: " + prefix + "bin/cplcofold --sequence-file "), api.toasts.at(-1));
}

// The legacy single-strand CLI accepts signed, finite alpha/beta; cofold does not.
const signed = {...ref.structure, cplfoldMode: "single", cplfoldAlpha: "-0.5", cplfoldBeta: "-2e-8"};
assert.match(ui.localCplfoldCommand(signed, true), /^bin\/cplfold .*--beta=-2e-8 --alpha -0.5\b/);
assert.throws(() => ui.localCplfoldCommand({...signed, cplfoldBeta: -Infinity}, true), /--beta.*finite/);
assert.equal(controller.predict(ref, api), true); assert.equal(workers.at(-1).message.cutpoint, 6);
assert.equal(workers.at(-1).message.evidenceArms.length, 3); controller.cancel(ref);
assert.equal(controller.downloadCplfoldBonusMatrix(ref, api, assembly, () => {}), true);
assert.equal(workers.at(-1).message.type, "cplfold-bonus-matrix"); assert.equal(workers.at(-1).message.cutpoint, 6); controller.cancel(ref);
const pairs = [{left: 1, right: 6, leftBase: "G", rightBase: "C", type: "G–C", layer: "primary"},
  {left: 2, right: 5, leftBase: "G", rightBase: "C", type: "G–C", layer: "primary"},
  {left: 3, right: 4, leftBase: "G", rightBase: "C", type: "G–C", layer: "primary"}];
const candidate = {dotBracket: "((()))", dotBracketWithBreak: "(((&)))", pairs, unpaired: 0, energy: -2.5, effectiveEnergy: -2.5,
  phase1Energy: -2.5, phase1Structure: "((()))", phase2Structure: null, score: -2.5, type: "phase1", topology: "nested", crossingPairs: 0,
  energyMetadata: {energy_kind: "thermodynamic", energy_model: "Turner-LinearCoFold"}, intermolecularPairs: 3,
  comradesPairCounts: [0, 0, 0], comradesScore: 0};
const result = {...candidate, sequence: "GGGCCC", displaySequence: "GGG&CCC", engine: "CPLcofold", cutpoint: 3, strandLengths: [3, 3],
  selectedCandidate: 0, candidates: [candidate, {...candidate, dotBracket: "......", dotBracketWithBreak: "...&...", pairs: [], comradesPairCounts: [], unpaired: 6,
    energyMetadata: {energy_kind: "heuristic", energy_model: "experimental-test-model"}, intermolecularPairs: 0}],
  parameters: {allowPseudoknot: false, energyModel: "DP09"}, allowPseudoknot: false, evidence: {source: "none", supportKernel: "duplex", bonusEntries: []}};
current = cplState(); controller.predict(current, api); current.structureWorker.onmessage({data: {type: "complete", result}});
assert.equal(current.structure.result.engine, "CPLcofold"); assert.match(current.structure.message, /CPLcofold completed/);
assert.equal(current.structure.result.cutpoint, 3); assert.equal(current.structure.result.sequence.length, 6);
assert.equal(ui.handleAction("select-cplfold-candidate", current, api, {dataset: {candidateIndex: "1"}}), true);
assert.equal(current.structure.result.dotBracketWithBreak, "...&..."); assert.equal(current.structure.result.energyMetadata.energy_kind, "heuristic");
assert.match(pages.renderStructureResult(current.structure.result, null, "folded", true), /Experimental pseudoknot energy/);
// A fold that no HYB row guided is labelled so under the result title; a HYB-guided one is not.
assert.match(pages.renderStructureResult(current.structure.result, null, "folded", true), /class="card-note structure-result-evidence">Sequence only: no chimeric reads guided this fold\./);
assert.doesNotMatch(pages.renderStructureResult({...current.structure.result, evidence: {source: "hyb-block-intervals", bonusEntries: []}}, null, "folded", true), /Sequence only: no chimeric reads/);
assert.doesNotMatch(pages.renderStructureResult(current.structure.result, null, "folded", true), /data-view-mode="(?:varna|folded)"|toggle-structure-editor/);
ui.selectCplfoldCandidate(current.structure.result, 0);
const report = ui.structureReport(current, current.structure.result);
assert.equal(report.source.cutpoint, 3); assert.equal(report.source.displaySequence, "GGG&CCC");
assert.equal(report.prediction.dotBracketWithBreak, "(((&)))"); assert.equal(report.prediction.energyMetadata.energy_kind, "thermodynamic");
assert.match(ui.cplfoldCandidatesTsv(current.structure.result), /dot_bracket\tcutpoint/);
assert.match(ui.cplfoldCandidatesTsv(current.structure.result), /\(\(\(&\)\)\)\t3/);
assert.match(ui.cplfoldEvidenceTsv(current.structure.result), /# cutpoint=3/);
const historicalResult = {...current.structure.result, evidence: {source: "hyb-block-intervals", supportKernel: "rnacofold",
  transform: "RNAcofold intermolecular pairs; log1p", bonusEntries: [{one: 1, two: 6, value: 1}]}};
assert.match(pages.renderStructureResult(historicalResult, null, "folded", true), / · RNAcofold pairs<\/small>/);
assert.match(ui.cplfoldEvidenceTsv(historicalResult), /# transform=RNAcofold intermolecular pairs; log1p\n# support_kernel=rnacofold\n/);
ui.handleAction("copy-structure-output", current, api); assert.match(api.copies.at(-1), /^>[^\n]+  dG -2\.50 kcal\/mol  Cij sum 0  COMRADES score 0\nGGG&CCC\n\(\(\(&\)\)\)\n$/);
ui.handleAction("download-structure-dot-bracket", current, api); assert.match(api.downloads.at(-1).contents, /GGG&CCC\n\(\(\(&\)\)\)/);
ui.handleAction("download-structure-ct", current, api);
const ct = api.downloads.at(-1).contents.trim().split("\n").slice(1).map(line => line.split("\t"));
assert.deepEqual(ct[2].slice(2, 4), ["2", "0"]); assert.deepEqual(ct[3].slice(2, 4), ["0", "5"]);
assert.equal(localInputs(current)[0].contents, ">HYB2_Web_RNA_A\nGGG\n>HYB2_Web_RNA_B\nCCC\n");
assert.match(ui.localCplfoldCommand(current.structure, false), /^bin\/cplcofold .*--mode standard/);
assert.match(ui.localCplfoldCommand({...current.structure, cplfoldAllowPseudoknot: true}, false), /--mode pseudoknot/);
assert.match(pages.renderStructureExportMenu(current.structure.result), /download-cplfold-candidates/);
const diagram = ui.buildStructureDiagram(current.structure.result, null, "folded");
const backbones = diagram.children.filter(node => node.attributes["data-strand"]);
assert.equal(backbones.length, 2);
assert.ok(Number(backbones[0].attributes.x2) < Number(backbones[1].attributes.x1), "backbone must have a visible gap at the nick");
assert.equal(diagram.children.find(node => node.attributes["data-chain-break"]).attributes["data-chain-break"], "3");
// RNAcofold's result is a two-strand result too: the same rendering, exports and report.
{
  const cofoldPairs = pairs.map(({layer, ...pair}) => ({...pair, leftStrand: "A", leftStrandPosition: pair.left,
    rightStrand: "B", rightStrandPosition: pair.right - 3, intermolecular: true}));
  const folded = {algorithm: "RNAcofold", model: "RNAcofold --noconv --noPS", engine: "ViennaRNA", engineVersion: "2.7.2",
    temperature: 37, minimumLoop: 3, energy: -2.5, energyUnit: "kcal/mol", sequence: "GGGCCC", displaySequence: "GGG&CCC",
    cutpoint: 3, strandLengths: [3, 3], dotBracket: "((()))", dotBracketWithBreak: "(((&)))", pairs: cofoldPairs,
    intermolecularPairs: 3, unpaired: 0, constraintMode: "none", constraintCount: 0, constraints: [], elapsedMs: 1};
  const target = state();
  assert.equal(controller.predict(target, api), true);
  target.structureWorker.onmessage({data: {type: "complete", result: folded}});
  assert.equal(target.structure.status, "complete", target.structure.message);
  assert.equal(target.structure.message, "RNAcofold folded the two strands.");
  const saved = target.structure.result;
  assert.deepEqual(plain([saved.engine, saved.algorithm, saved.cutpoint, saved.sequence, saved.source]), ["ViennaRNA", "RNAcofold", 3, "GGGCCC", "paste"]);
  assert.match(pages.renderStructureResult(saved, null, "folded", true), /<strong>RNAcofold · two RNA molecules<\/strong> · A 3 nt \+ B 3 nt/);
  assert.equal(ui.handleAction("copy-structure-output", target, api), true); assert.match(api.copies.at(-1), /\nGGG&CCC\n\(\(\(&\)\)\)\n$/);
  ui.handleAction("download-structure-dot-bracket", target, api); assert.match(api.downloads.at(-1).contents, /GGG&CCC\n\(\(\(&\)\)\)/);
  ui.handleAction("download-structure-ct", target, api);
  const rows = api.downloads.at(-1).contents.trim().split("\n").slice(1).map(line => line.split("\t"));
  assert.deepEqual(rows[2].slice(2, 4), ["2", "0"]); assert.deepEqual(rows[3].slice(2, 4), ["0", "5"]);
  const cofoldReport = ui.structureReport(target, saved);
  assert.deepEqual(plain([cofoldReport.source.cutpoint, cofoldReport.source.displaySequence, cofoldReport.prediction.algorithm,
    cofoldReport.prediction.dotBracketWithBreak, cofoldReport.prediction.mfe]), [3, "GGG&CCC", "RNAcofold", "(((&)))", -2.5]);
  assert.match(cofoldReport.methodScope.note, /RNAcofold/);
  assert.match(pages.renderStructure(target), /class="structure-setup-line">RNAcofold · Pasted RNA A \+ RNA B · 6 nt · sequence only/);
  assert.equal(ui.buildStructureDiagram(saved, null, "folded").children.filter(node => node.attributes["data-strand"]).length, 2);
}
// A stale single-chain worker response must not become a seemingly valid
// cofold result, nor one engine's two strands the other's.
for (const [wrongRuntime, reply] of [[cplState(), {...result, engine: "CPLfold", cutpoint: undefined}],
  [state(), {...result, engine: "CPLfold", cutpoint: undefined}], [state(), result]]) {
  assert.equal(controller.predict(wrongRuntime, api), true);
  wrongRuntime.structureWorker.onmessage({data: {type: "complete", result: reply}});
  assert.equal(wrongRuntime.structure.status, "error");
  assert.equal(wrongRuntime.structure.result, null);
  assert.match(api.toasts.at(-1), /did not preserve the two RNA strands/);
}
const overCeiling = cplState({a: 251, b: 250});
assert.equal(controller.predict(overCeiling, api), false);
assert.match(api.toasts.at(-1), /CPLfold browser maximum: 500 nt/);
// The local CLI can use larger inputs and search budgets than the browser.
const localBeam = context.Hyb2EngineParameters.cplcofold.ranges.beamSize[1] + 1;
Object.assign(overCeiling.structure, {cplfoldBeam: String(localBeam), cplfoldEnergyDelta: "51", cplfoldMaxPhase1: "21", cplfoldBeta: "1.5"});
assert.equal(localInputs(overCeiling)[0].contents, ">HYB2_Web_RNA_A\n" + "G".repeat(251) + "\n>HYB2_Web_RNA_B\n" + "C".repeat(250) + "\n");
assert.ok(api.toasts.at(-1).includes("--beam " + localBeam + " --delta 51 --max-phase1 21 "));
assert.match(api.toasts.at(-1), /--beta 1.5\b/);
const sequenceReference = state({...ref.structure, cplfoldEvidence: "none", status: "idle"});
sequenceReference.reference = ref.reference;
sequenceReference.view = {structureEvidence: {...ref.view.structureEvidence, guided: false, records: []}};
assert.equal(pages.getStructureSequence(sequenceReference).sequence, "GGGCCCGGGCCC");
assert.equal(pages.getStructureSequence(sequenceReference).error, "");
// The fallback command generator works before the structure UI has loaded too.
const savedUi = context.window.Hyb2StructureUI;
delete context.window.Hyb2StructureUI;
assert.match(pages.cplfoldLocalCommand(current.structure, false), /^bin\/cplcofold .*--mode standard/);
context.window.Hyb2StructureUI = savedUi;


// The three steps, guided by the HYB chimeras, give CPLfold for one region
// and CPLcofold for two, from any setup. They never change the selected
// CPLfold ranking options or the regions.
function change(target, key, value, handler = "handleChange") {
  const element = {dataset: {feature: "structure-control", key}, value, type: "select-one"};
  assert.equal(controls[handler](target, element, api), true);
}
function rankingOptions(target) {
  const s = target.structure;
  return [s.cplfoldAlpha, s.cplfoldBeta, s.cplfoldAllowPseudoknot];
}
const regionFields = target => ["rna", "start", "end", "secondRna", "secondStart", "secondEnd"].map(key => target.structure[key]);
for (const handler of ["handleChange", "handleInput"]) {
  // guided CPLfold; a form saved as sequence-only CPLfold (ViennaRNA MFE); a form saved with COMRADES; ViennaRNA MFE from a pasted sequence
  for (const from of [{cplfoldEvidence: "hyb-blocks"}, {cplfoldEvidence: "none"}, {engine: "viennarna", constraintMode: "hyb-guided"},
    {engine: "viennarna", constraintMode: "none", source: "paste"}]) {
    for (const [regions, secondRna] of [["two", "A"], ["two", "B"], ["one", "B"]]) {
      const one = regions === "one", algorithm = one ? "cplfold" : "cplcofold";
      const target = state({source: "reference", cplfoldMode: "single", rna: "A", start: "3", end: "8",
        secondRna, secondStart: "13", secondEnd: "18", cplfoldAlpha: "0.75", cplfoldBeta: "0.3",
        cplfoldAllowPseudoknot: true, ...from});
      target.summary.rnaNames = ["A", "B"];
      const options = rankingOptions(target), fields = regionFields(target), label = JSON.stringify({from, regions, secondRna});
      for (const [key, value] of [["stepEvidence", "guided"], ["stepRegions", regions], ["stepAlgorithm", algorithm]]) change(target, key, value, handler);
      assert.deepEqual(steps(target), {evidence: "guided", regions, algorithm}, label);
      assert.deepEqual([target.structure.engine, target.structure.cplfoldEvidence], ["cplfold", "hyb-blocks"], label);
      assert.equal(target.structure.cplfoldMode, one ? "single" : "cofold");
      assert.equal(target.structure.evidenceLayout, one ? "single" : "paired");
      assert.equal(target.structure.source, "reference");
      assert.deepEqual(rankingOptions(target), options);
      assert.deepEqual(regionFields(target), fields, label);
      // COMRADES and IRIS run in HYB2 Desktop: either name keeps the steps' algorithm and the regions
      for (const removed of ["comrades", "iris"]) {
        change(target, "stepAlgorithm", removed, handler);
        assert.deepEqual(steps(target), {evidence: "guided", regions, algorithm}, label);
        assert.deepEqual([target.structure.engine, target.structure.constraintMode, target.structure.evidenceLayout],
          ["cplfold", "none", one ? "single" : "paired"], label);
        assert.deepEqual(regionFields(target), fields, label);
      }
      change(target, "stepAlgorithm", algorithm, handler);
      assert.deepEqual(regionFields(target), fields, label);
      change(target, "stepRegions", "one", handler);
      assert.equal(target.structure.cplfoldMode, "single"); assert.deepEqual(rankingOptions(target), options);
    }
  }
}
// A form saved with COMRADES on two regions reads as CPLcofold and keeps them; a model CPLcofold lacks becomes its default.
const fromPairedVienna = state({engine: "viennarna", constraintMode: "hyb-guided", source: "reference", evidenceLayout: "paired", cplfoldMode: "single",
  rna: "A", start: "3", end: "8", secondRna: "A", secondStart: "13", secondEnd: "18", cplfoldEnergyModel: "CC09"});
assert.deepEqual(steps(fromPairedVienna), {evidence: "guided", regions: "two", algorithm: "cplcofold"});
change(fromPairedVienna, "stepAlgorithm", "cplcofold");
assert.equal(fromPairedVienna.structure.cplfoldMode, "cofold");
assert.equal(fromPairedVienna.structure.cplfoldEnergyModel, "DP09");
assert.deepEqual([fromPairedVienna.structure.rna, fromPairedVienna.structure.start, fromPairedVienna.structure.end,
  fromPairedVienna.structure.secondRna, fromPairedVienna.structure.secondStart, fromPairedVienna.structure.secondEnd], ["A", "3", "8", "A", "13", "18"]);

const localSequence = "AAGGGCCCAAAACCCGGGUU";
const localRecords = [
  {id: "local-cross", index: 0, rnaOne: "A", rnaOneStart: 4, rnaOneEnd: 5, rnaTwo: "A", rnaTwoStart: 14, rnaTwoEnd: 15},
  {id: "local-intra-A", index: 1, rnaOne: "A", rnaOneStart: 3, rnaOneEnd: 4, rnaTwo: "A", rnaTwoStart: 7, rnaTwoEnd: 8},
  {id: "local-intra-B", index: 2, rnaOne: "A", rnaOneStart: 13, rnaOneEnd: 14, rnaTwo: "A", rnaTwoStart: 17, rnaTwoEnd: 18}
];
function localState(overrides = {}) {
  const target = state({source: "reference", rna: "A", start: "3", end: overrides.cplfoldMode === "single" ? "12" : "8",
    secondRna: "A", secondStart: "13", secondEnd: "18", cplfoldEvidence: "hyb-blocks", ...overrides});
  target.summary.rnaNames = ["A", "B"];
  target.reference = {mapping: {A: "A", B: "B"}};
  target.view = {structureEvidence: {guided: target.structure.cplfoldEvidence === "hyb-blocks", rnas: ["A", "B"], records: localRecords,
    fasta: {mapping: {A: "A", B: "B"}, sequences: [{id: "A", sequence: localSequence}, {id: "B", sequence: localSequence}]}}};
  return target;
}

const catalog = context.Hyb2SupportKernels;
const kernels = Array.from(catalog.options, option => option.value);
for (const known of ["gaussian", "block", "block-normalized", "duplex", "comrades"]) assert.ok(kernels.includes(known));
// CPLfold and CPLcofold always use the RNAduplex read support: the setup names
// it, offers no other, and every request sends it, also from a saved form that
// still holds an older kernel.
assert.equal(catalog.defaultKernel, "duplex");
for (const layout of ["single", "cofold"]) {
  for (const saved of [undefined, "gaussian", "rnacofold"]) {
    const target = localState({cplfoldMode: layout, cplfoldKernel: saved});
    const html = pages.renderStructure(target);
    assert.doesNotMatch(html, /data-key="cplfoldKernel"|Choose a supported kernel|Gaussian/);
    assert.match(html, /<strong>Read support \(B_ij\):<\/strong> RNAduplex pairs between the two arms of each read at 37 °C, with no arm-internal pairing\./);
    assert.equal(controller.predict(target, api), true);
    assert.equal(target.structureWorker.message.type, "cplfold");
    assert.equal(target.structureWorker.message.supportKernel, "duplex");
    controller.cancel(target);
    assert.equal(controller.downloadCplfoldBonusMatrix(target, api), true);
    assert.equal(target.structureWorker.message.type, "cplfold-bonus-matrix");
    assert.equal(target.structureWorker.message.supportKernel, "duplex");
    controller.cancel(target);
    assert.equal(controller.probeCplfoldCapacity(target, api), true);
    assert.equal(target.structureWorker.message.supportKernel, "duplex");
    controller.cancel(target);
  }
}

// The catalog names the kernel; the page has no list of its own.
const extra = {value: "test-support", resultLabel: "Catalog test support", pairModel: "RNAcofold"};
context.Hyb2SupportKernels = {...catalog, defaultKernel: extra.value, options: [...catalog.options, extra]};
const extension = localState();
assert.equal(controller.predict(extension, api), true);
assert.equal(extension.structureWorker.message.supportKernel, extra.value);
assert.equal(context.window.Hyb2Comrades.pairCountSource({evidence: {supportKernel: extra.value}}), "RNAcofold");
const newEvidence = {source: "hyb-block-intervals", supportKernel: extra.value};
assert.equal(pages.cplfoldBonusKind(newEvidence), "hyb_bonus", "a pair model alone does not identify the transform");
assert.equal(pages.cplfoldBonusKind({...newEvidence, saturatingQ: 2}), "saturating_hyb_bonus");
// A catalog option's transform and result label are used without a JS list.
const transformed = {value: "test-saturating", resultLabel: "catalog pairs", bonus: "saturating_hyb_bonus"};
context.Hyb2SupportKernels = {...catalog, options: [...catalog.options, transformed]};
assert.equal(pages.cplfoldBonusKind({source: "hyb-block-intervals", supportKernel: transformed.value}), "saturating_hyb_bonus");
assert.match(pages.renderStructureResult({...historicalResult, evidence: {...historicalResult.evidence, supportKernel: transformed.value}}, null, "folded", true), / · catalog pairs<\/small>/);
controller.cancel(extension);
context.Hyb2SupportKernels = catalog;
for (const option of catalog.options) {
  assert.ok(option.resultLabel && option.transform, option.value + " needs a catalog result label and transform");
  assert.equal(pages.cplfoldBonusKind({source: "hyb-block-intervals", supportKernel: option.value}), option.bonus);
}
// Historical results: a missing kernel was Gaussian; rnacofold is retired.
assert.equal(pages.cplfoldBonusKind({source: "hyb-block-intervals"}), "log1p_hyb_bonus");
assert.equal(pages.cplfoldBonusKind({source: "hyb-block-intervals", supportKernel: "rnacofold"}), "log1p_hyb_bonus");
assert.equal(pages.cplfoldBonusKind({source: "hyb-block-intervals", supportKernel: "retired"}), "hyb_bonus");

const sameRna = localState();
const localInfo = pages.getStructureSequence(sameRna);
assert.equal(localInfo.error, ""); assert.equal(localInfo.sequence, "GGGCCCCCCGGG");
assert.equal(localInfo.displaySequence, "GGGCCC&CCCGGG"); assert.equal(localInfo.cutpoint, 6);
assert.deepEqual(plain(localInfo.sourceSegments.map(segment => [segment.rna, segment.referenceStart, segment.referenceEnd, segment.preparedStart, segment.preparedEnd])),
  [["A", 3, 8, 1, 6], ["A", 13, 18, 7, 12]]);
const sourcePosition = position => {
  const segment = localInfo.sourceSegments.find(s => s.preparedStart <= position && position <= s.preparedEnd);
  return segment.referenceStart + position - segment.preparedStart;
};
assert.deepEqual([1, 6, 7, 12].map(sourcePosition), [3, 8, 13, 18]);
assert.deepEqual(plain(localInfo.assembly.evidenceArms.map(a => [a.oneStart, a.oneEnd, a.twoStart, a.twoEnd])), [[2, 3, 8, 9], [1, 2, 5, 6], [7, 8, 11, 12]]);
assert.doesNotMatch(pages.renderStructure(sameRna), /data-key="workflow"|Folding workflow/);
assert.match(pages.renderStructure(sameRna), /Region 1 start/);
assert.match(pages.renderStructure(sameRna), /Region 2 start/);
assert.match(pages.renderStructure(sameRna), /fold as strands A and B, each 5′→3′\. Any sequence between them is excluded\./);
assert.equal(controller.predict(sameRna, api), true);
assert.deepEqual(plain([workers.at(-1).message.sequence, workers.at(-1).message.cutpoint]), ["GGGCCCCCCGGG", 6]);
controller.cancel(sameRna);
// A form saved with a Folding workflow preset folds as its fields say: the
// preset, and its checks of the regions, are ignored.
for (const workflow of ["custom", "short-intramolecular", "long-intramolecular", "intermolecular", "homodimer"]) {
  for (const secondRna of ["A", "B"]) {
    const saved = localState({workflow, secondRna});
    assert.equal(pages.getStructureSequence(saved).error, "", workflow + " with region 2 on " + secondRna);
    assert.doesNotMatch(pages.renderStructure(saved), /data-key="workflow"/);
  }
}

// Guided CPLcofold of two regions on one RNA can use only the HYB rows
// marked as homodimers: a checkbox shown only there.
const homodimerRecords = [
  {...localRecords[1], id: "homodimer", index: 10, isHomodimer: true},
  {...localRecords[1], id: "ordinary", index: 11, isHomodimer: false}
];
const homodimer = localState();
homodimer.view.structureEvidence.records = homodimerRecords;
const tickHomodimer = checked => assert.equal(controls.handleChange(homodimer,
  {dataset: {feature: "structure-control", key: "homodimerOnly"}, type: "checkbox", checked}, api), true);
assert.match(pages.renderStructure(homodimer), /data-key="homodimerOnly">/);
tickHomodimer(true);
assert.equal(homodimer.structure.homodimerOnly, true);
assert.match(pages.renderStructure(homodimer), /data-key="homodimerOnly" checked>/);
assert.equal(pages.getStructureSequence(homodimer).assembly.evidenceArms.length, 1);
assert.equal(pages.getStructureSequence(homodimer).assembly.skipped.homodimerFilter, 1);
assert.match(pages.renderStructure(homodimer), /Homodimer filter active/);
// Region 2 on another RNA: no checkbox and no filter.
change(homodimer, "secondRna", "B");
assert.doesNotMatch(pages.renderStructure(homodimer), /data-key="homodimerOnly"/);
assert.equal(pages.getStructureSequence(homodimer).assembly.evidenceArms.length, 2);
change(homodimer, "secondRna", "A");
tickHomodimer(false);
assert.equal(pages.getStructureSequence(homodimer).assembly.evidenceArms.length, 2);
assert.doesNotMatch(pages.renderStructure(homodimer), /Homodimer filter active/);
// Neither one guided region nor two sequence-only regions offer it.
assert.doesNotMatch(pages.renderStructure(localState({cplfoldMode: "single"})), /data-key="homodimerOnly"/);
assert.doesNotMatch(pages.renderStructure(localState({cplfoldEvidence: "none"})), /data-key="homodimerOnly"/);
// A form saved with the homodimer preset keeps its filter.
const savedHomodimer = localState({workflow: "homodimer", homodimerOnly: true, secondStart: "3", secondEnd: "8"});
savedHomodimer.view.structureEvidence.records = homodimerRecords;
assert.equal(pages.getStructureSequence(savedHomodimer).assembly.skipped.homodimerFilter, 1);

function regionHandoff(partner, partnerStart, partnerEnd, overrides = {}) {
  const target = localState({cplfoldMode: "cofold", secondRna: "STALE", secondStart: "1", secondEnd: "2",
    cplfoldAlpha: "0.75", cplfoldBeta: "0.3", cplfoldAllowPseudoknot: true, ...overrides});
  const end = partnerStart === "" && partnerEnd === "" ? 12 : 8;
  target.region = {rna: "A", start: "3", end: String(end), partner, partnerStart, partnerEnd};
  target.view.regionReference = {id: "A", start: 3, end, sequence: localSequence.slice(2, end), params: {rna: "A", start: "3", end: String(end)}};
  return target;
}
for (const partner of ["A", "B"]) {
  const target = regionHandoff(partner, "13", "18"), options = rankingOptions(target), navigations = api.navigations.length;
  assert.deepEqual(plain(pages.getRegionPartner(target.region)), {rna: partner, start: 13, end: 18});
  controls.handleAction(target, {dataset: {featureAction: "region-send-structure"}}, api);
  assert.equal(api.navigations.length, navigations + 1); assert.equal(api.navigations.at(-1), "structure");
  assert.equal(target.structure.engine, "cplfold"); assert.equal(target.structure.cplfoldMode, "cofold");
  assert.equal(target.structure.evidenceLayout, "paired");
  assert.deepEqual([target.structure.rna, target.structure.start, target.structure.end, target.structure.secondRna, target.structure.secondStart, target.structure.secondEnd], ["A", 3, 8, partner, 13, 18]);
  assert.deepEqual(rankingOptions(target), options);
  assert.equal(pages.getStructureSequence(target).sequence.length, 12);
  assert.equal(pages.getStructureSequence(target).cutpoint, 6);
}
for (const partner of ["", "A"]) {
  const target = regionHandoff(partner, "", ""), navigations = api.navigations.length;
  controls.handleAction(target, {dataset: {featureAction: "region-send-structure"}}, api);
  assert.equal(api.navigations.length, navigations + 1);
  assert.equal(target.structure.cplfoldMode, "single"); assert.equal(target.structure.evidenceLayout, "single");
  assert.deepEqual([target.structure.secondRna, target.structure.secondStart, target.structure.secondEnd], ["", "", ""]);
  assert.equal(pages.getStructureSequence(target).sequence.length, 10);
}
// The Region page sets the Regions step only: a sequence-only fold stays
// sequence only, RNAcofold for two regions and ViennaRNA MFE for one.
for (const [partner, partnerStart, partnerEnd, algorithm] of [["B", "13", "18", "rnacofold"], ["", "", "", "vienna"]]) {
  const target = regionHandoff(partner, partnerStart, partnerEnd, {engine: "viennarna", constraintMode: "none", evidenceLayout: "paired"});
  assert.deepEqual(steps(target), {evidence: "sequence", regions: "two", algorithm: "rnacofold"});
  controls.handleAction(target, {dataset: {featureAction: "region-send-structure"}}, api);
  assert.deepEqual(steps(target), {evidence: "sequence", regions: partner ? "two" : "one", algorithm});
}
for (const [partner, start, end] of [["A", "13", ""], ["A", "", "18"], ["A", "0", "18"], ["A", 0, 0], ["A", "18", "13"], ["A", "13.5", "18"], ["", "13", "18"], ["A", "bad", "18"]]) {
  const target = regionHandoff(partner, start, end), original = plain(target.structure), navigations = api.navigations.length;
  controls.handleAction(target, {dataset: {featureAction: "region-send-structure"}}, api);
  assert.equal(api.navigations.length, navigations, `${partner}:${start}-${end} must not navigate`);
  assert.deepEqual(plain(target.structure), original);
  assert.match(api.toasts.at(-1), /valid 1-based start\/end coordinates/);
}

// Fold this region on the Contact Map, as on the desktop: the selection's X
// and Y ranges padded by max(50 nt, 2 bins) and kept on their RNA; on one
// RNA, ranges that overlap or meet fold as one window, else as Region 1 and
// Region 2. Without a mapped reference it says so and stays on the map.
{
  const pageData = context.window.Hyb2PageData;
  const lengths = {A: 1000, B: 1020};
  context.window.Hyb2PageData = {referenceLength: (target, rna) => lengths[rna] || null};
  const foldFromMap = (contact, extra = {}) => {
    const target = Object.assign(localState({evidenceDatasets: "all"}), extra), navigations = api.navigations.length;
    target.contact = {rnaX: "A", ...contact};
    controls.handleAction(target, {dataset: {featureAction: "contact-fold-region"}}, api);
    assert.equal(api.navigations.length, navigations + 1);
    assert.equal(api.navigations.at(-1), "structure");
    return target;
  };
  for (const [rnaY, selection, binSize, fields] of [
    // 50-159 and 160-269 meet: one window
    ["A", {x: 100, y: 210}, 10, ["A", 50, 269, "", "", ""]],
    // a dragged region to its last bins: 50-199 and 550-709 are apart
    ["A", {x: 100, y: 600, xEnd: 140, yEnd: 650}, 10, ["A", 50, 199, "A", 550, 709]],
    // ranges on two RNAs are never one window
    ["B", {x: 100, y: 120}, 10, ["A", 50, 159, "B", 70, 179]],
    // 50 nt bins pad by 100 nt, kept on each RNA (A 1,000 nt, B 1,020 nt)
    ["B", {x: 0, y: 950}, 50, ["A", 1, 149, "B", 850, 1020]]
  ]) {
    const target = foldFromMap({rnaY, selection, matrix: {binSize}}), label = JSON.stringify({rnaY, selection, binSize});
    assert.deepEqual(regionFields(target), fields, label);
    assert.deepEqual(steps(target), fields[3] ? {evidence: "guided", regions: "two", algorithm: "cplcofold"} : {evidence: "guided", regions: "one", algorithm: "cplfold"}, label);
    assert.equal(target.structure.evidenceDatasets, "all", "with one dataset loaded the evidence choice is kept");
  }
  // the map's dataset, or the scope it merges, is the evidence
  const datasets = [{id: "primary", primary: true, rnaNames: ["A", "B"]}, {id: "rep2", rnaNames: ["A", "B"]}];
  const cell = {rnaY: "A", selection: {x: 100, y: 210}, matrix: {binSize: 10}};
  assert.equal(foldFromMap({...cell, datasetId: "rep2"}, {datasets, selection: {datasetIds: ["primary"]}}).structure.evidenceDatasets, "rep2");
  assert.equal(foldFromMap({...cell, datasetId: ""}, {datasets, selection: {datasetIds: ["primary", "rep2"]}}).structure.evidenceDatasets, "scope");
  const unmapped = localState(), navigations = api.navigations.length;
  unmapped.contact = {rnaX: "A", rnaY: "C", selection: {x: 100, y: 210}, matrix: {binSize: 10}};
  const before = plain(unmapped.structure);
  controls.handleAction(unmapped, {dataset: {featureAction: "contact-fold-region"}}, api);
  assert.equal(api.navigations.length, navigations, "an RNA without a mapped reference cannot be folded");
  assert.deepEqual(plain(unmapped.structure), before);
  assert.match(api.toasts.at(-1), /Reference sequence is unavailable for this map's RNAs/);
  context.window.Hyb2PageData = pageData;
}

// Two regions with an empty Region 2 RNA start on region 1's RNA.
const emptySecondRna = localState({cplfoldMode: "single", secondRna: ""});
change(emptySecondRna, "stepRegions", "two");
assert.equal(emptySecondRna.structure.secondRna, "A");
assert.equal(pages.getStructureSequence(emptySecondRna).error, "");
// Changing a ranking parameter must not silently repair an invalid energy model.
const invalidModel = cplState({cplfoldEnergyModel: "CC09"});
change(invalidModel, "cplfoldAlpha", "0.75");
assert.equal(invalidModel.structure.cplfoldEnergyModel, "CC09");
assert.equal(controller.predict(invalidModel, api), false);
assert.ok(api.toasts.at(-1).includes(context.Hyb2EngineParameters.cplcofold.models.map(model => model.value).join(", ")));

for (const secondRna of ["A", "B"]) {
  const target = localState({secondRna, cplfoldEvidence: "none"});
  const copyCount = api.copies.length, downloadCount = api.downloads.length;
  controls.handleAction(target, {dataset: {featureAction: "copy-structure-sequence"}}, api);
  assert.equal(api.copies.length, copyCount + 1);
  assert.equal(api.copies.at(-1), "GGGCCC&CCCGGG");
  controls.handleAction(target, {dataset: {featureAction: "structure-download-fasta"}}, api);
  assert.equal(api.downloads.length, downloadCount + 1);
  assert.deepEqual(api.downloads.at(-1), {name: "structure-input.fasta", contents: ">HYB2_Web_RNA_A\nGGGCCC\n>HYB2_Web_RNA_B\nCCCGGG\n"});
}
const genericSingle = state({cplfoldMode: "single", pastedSequence: "GGGCCC"});
controls.handleAction(genericSingle, {dataset: {featureAction: "copy-structure-sequence"}}, api);
assert.equal(api.copies.at(-1), "GGGCCC");
controls.handleAction(genericSingle, {dataset: {featureAction: "structure-download-fasta"}}, api);
assert.equal(api.downloads.at(-1).contents.split("\n").filter(line => line.startsWith(">")).length, 1);
assert.match(api.downloads.at(-1).contents, /\nGGGCCC\n$/);

// A record is a single sequence even after a two-window reference workflow.
const selectedRecord = localState({cplfoldEvidence: "hyb-blocks", homodimerOnly: true, constraintMode: "hyb-guided"});
controls.handleAction(selectedRecord, {dataset: {featureAction: "record-fold", recordIndex: "2"}}, api);
assert.equal(selectedRecord.structure.source, "record");
assert.equal(selectedRecord.structure.selectedRecordIndex, 2);
assert.equal(selectedRecord.structure.cplfoldMode, "single");
assert.equal(selectedRecord.structure.evidenceLayout, "single");
assert.equal(selectedRecord.structure.homodimerOnly, false);
assert.deepEqual(steps(selectedRecord), {evidence: "sequence", regions: "one", algorithm: "vienna"});
assert.deepEqual([selectedRecord.structure.engine, selectedRecord.structure.constraintMode], ["viennarna", "none"]);
assert.equal(api.navigations.at(-1), "structure");

// Leaving the default setup's sequence-only fallback (ViennaRNA MFE) is the user's own choice of HYB evidence.
const fallback = state({engine: "viennarna", constraintMode: "none", cplfoldMode: "single", evidenceLayout: "single", cplfoldEvidence: "hyb-blocks",
  source: "reference", rna: "A", start: 1, end: 75, defaultRegionEnd: 201, evidenceFallback: "A|1|75|", evidenceSeen: "none"});
assert.deepEqual(steps(fallback), {evidence: "sequence", regions: "one", algorithm: "vienna"});
assert.equal(ui.handleAction("structure-use-hyb-evidence", fallback, api), true);
assert.deepEqual(plain([fallback.structure.cplfoldEvidence, fallback.structure.evidenceChosen, fallback.structure.evidenceFallback === undefined, fallback.structure.source]), ["hyb-blocks", true, true, "reference"]);
assert.deepEqual(steps(fallback), {evidence: "guided", regions: "one", algorithm: "cplfold"});
assert.equal(pages.syncDefaultStructureEvidence(fallback), false);
assert.deepEqual(steps(fallback), {evidence: "guided", regions: "one", algorithm: "cplfold"}, "the default-setup fallback leaves a chosen evidence alone");

// The RNAduplex counts that build B also score the result, so no second worker
// runs. Exercise each strand layout; switching candidates must switch C,
// never B.
async function verifyPairScoring() {
  vm.runInContext(fs.readFileSync(path.join(root, "web", "structure-editor.js"), "utf8"), context);
  const editor = context.window.Hyb2StructureEditor;
  const kernel = "duplex", model = "RNAduplex";
  for (const layout of ["single", "cofold"]) {
    const target = localState({cplfoldMode: layout, ...(layout === "single" ? {end: "18"} : {})});
    const {sequence, cutpoint} = pages.getStructureSequence(target);
    const end = sequence.lastIndexOf("C") + 1;
    const pairList = [0, 1].map((i) => ({...pairs[i], left: 1 + i, right: end - i, bonusSupport: i ? 0.6 : 1.8, evidenceSupport: i ? 0.6 : 1.8}));
    function member(list, counts, score) {
      const db = Array(sequence.length).fill(".");
      list.forEach(p => { db[p.left - 1] = "("; db[p.right - 1] = ")"; });
      return {...candidate, pairs: list, dotBracket: db.join(""), unpaired: sequence.length - 2 * list.length,
        comradesPairCounts: counts, comradesScore: score};
    }
    const first = member(pairList, [10, 2], 24), second = member(pairList.slice(1), [2], 4);
    const response = {...first, engine: cutpoint ? "CPLcofold" : "CPLfold", sequence, cutpoint, candidates: [first, second],
      parameters: {supportKernel: kernel}, evidence: {source: "hyb-block-intervals", supportKernel: kernel, maximumBonus: 1.8},
      nucleotideSupport: Array(sequence.length).fill(1.8), maximumNucleotideSupport: 1.8};
    let reply = response;
    async function run() {
      assert.equal(controller.predict(target, api), true);
      const count = workers.length;
      target.structureWorker.onmessage({data: {type: "complete", result: reply}});
      assert.equal(workers.length, count, "no second arm estimator should start");
    }
    await run();
    assert.equal(target.structure.status, "complete", target.structure.message);
    const selected = target.structure.result;
    assert.match(pages.renderStructureResult(selected), new RegExp("COMRADES score</span><strong>24</strong><small>" + model + " counts · up to 1,000,000 per paired endpoint"));
    // One strand opens on the VARNA drawing, coloured from these counts; two strands on the arcs.
    assert.match(pages.renderStructureResult(selected), cutpoint ? /data-view-mode="arc" aria-pressed="true"/ : /data-view-mode="varna" aria-pressed="true"[\s\S]*coloured by log2\(count \+ 1\)/);
    if (!cutpoint) assert.match(pages.renderStructureResult({...selected, comradesPairCounts: undefined}), /has no chimera counts/);
    const drawing = editor.evidenceFor(selected);
    // the editor colours log2(count + 1): log2 11 = 3.46, log2 3 = 1.58
    assert.equal(drawing.kind, "log2(" + model + " count + 1)");
    assert.deepEqual([drawing.values[0], drawing.values[end - 1], drawing.values[1], drawing.values[end - 2], drawing.values[2]], [3.46, 3.46, 1.58, 1.58, 0]);
    // Export's VARNA command is plot_VARNA on the downloaded CT, in the
    // editor's colours.
    ui.handleAction("download-structure-ct", target, api);
    const ctText = api.downloads.at(-1).contents;
    ui.handleAction("download-structure-varna", target, api);
    const varna = api.downloads.at(-1);
    assert.equal(varna.name, "rna-secondary-structure-varna.sh");
    assert.ok(varna.contents.includes("cat >hyb2-structure.ct <<'EOF'\n" + ctText + "EOF\n"));
    const log2 = varna.contents.split("cat >hyb2-structure.log2scores.txt <<'EOF'\n")[1].split("\nEOF\n")[0].split("\n");
    assert.deepEqual([log2.length, log2[0], log2[end - 1], log2[1], log2[end - 2], log2[2]], [sequence.length, "3.46", "3.46", "1.58", "1.58", "0"]);
    assert.match(varna.contents, /-colorMapMax 3\.46 \\\n {2}-colorMapStyle '0:#FFFFFF,0\.69:#4747FF,/);
    const arcs = ui.buildStructureDiagram(selected, null, "arc").children.filter(node => node.attributes["data-arc-source"] === "prediction");
    assert.match(arcs[1].children[0].textContent, /HYB bonus 0\.6000; raw pair count 2/);
    // opacity on log2(count + 1) too, not the count: log2 3 / log2 11 of the way
    assert.ok(Math.abs(Number(arcs[1].attributes.opacity) - (0.32 + 0.64 * Math.log2(3) / Math.log2(11))) < 1e-12, arcs[1].attributes.opacity);
    assert.equal(ui.selectCplfoldCandidate(selected, 1), true);
    assert.match(pages.renderStructureResult(selected), /COMRADES score<\/span><strong>4<\/strong>/);
    assert.equal(editor.evidenceFor(selected).values[0], 0);
    assert.equal(ui.structureReport(target, selected).prediction.comradesScore, 4);
    assert.equal(ui.structurePairCijTsv(selected).trim().split("\t").at(-1), "2");
    const capped = member(pairList.slice(0, 1), [2_000_000], 2_000_000);
    reply = {...response, ...capped, candidates: [capped], evidence: {...response.evidence, pairCounter: "host-supplied evidencePairs", saturatingQ: 2_000_000}};
    await run();
    assert.equal(target.structure.status, "complete", target.structure.message);
    const cappedReport = ui.structureReport(target, target.structure.result);
    assert.equal(cappedReport.prediction.comradesScore, 2_000_000);
    assert.match(cappedReport.methodScope.note, /host-supplied.*min\(C_ij, 1,000,000\)/);
    assert.equal(editor.evidenceFor(target.structure.result).values[0], 20.93);
    for (const bad of [{...response, comradesScore: undefined}, {...response, candidates: [first, {...second, comradesPairCounts: []}]},
      {...reply, comradesScore: 4_000_000},
      {...response, evidence: {...response.evidence, supportKernel: "gaussian"}}]) {
      reply = bad;
      await run();
      assert.equal(target.structure.status, "error");
      assert.equal(target.structure.result, null);
      assert.match(target.structure.message, /raw COMRADES counts and scores/);
    }
  }
}
verifyPairScoring().then(() => console.log("cplcofold-ui-controller-export-contract: ok")).catch(error => { console.error(error); process.exitCode = 1; });
