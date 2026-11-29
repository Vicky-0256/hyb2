"use strict";

// DataProvider contract (RAWDATA_APP_PLAN.md R4): BrowserProvider shapes,
// equivalence with the legacy record-based analysis, the page-data layer, and
// the rule that analysis pages never read rows or files directly.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const zlib = require("node:zlib");

const repository = path.resolve(__dirname, "..", "..");
const web = function (file) { return path.join(repository, "web", file); };

// the first 10,000 records of the included example's primary file
function exampleText() {
  const lines = zlib.gunzipSync(fs.readFileSync(web("assets/examples/zikv-virion/ZAFR_REP1_1in10.hyb.gz"))).toString("utf8").split("\n");
  return lines.slice(0, 10000).join("\n") + "\n";
}

async function parseExample() {
  const parserContext = vm.createContext({
    Number, String, Boolean, Object, Array, Math, RegExp, Intl, TextDecoder,
    self: { postMessage: function () {} }
  });
  vm.runInContext(fs.readFileSync(web("parser.worker.js"), "utf8"), parserContext, { filename: "parser.worker.js" });
  const text = exampleText();
  return new Promise(function (resolve, reject) {
    parserContext.self.postMessage = function (message) {
      if (message.type === "complete") resolve(message);
      if (message.type === "error") reject(new Error(message.message));
    };
    parserContext.self.onmessage({ data: { file: new File([text], "ZAFR_REP1_1in10.hyb", { type: "text/plain" }) } });
  });
}

function loadAnalysisContext() {
  const context = vm.createContext({
    Intl, Number, String, Boolean, Object, Array, Math, RegExp, Set, Map, JSON, Promise, Float64Array, Date, Error,
    console,
    window: {}
  });
  context.globalThis = context;
  ["support-kernels.js", "analysis-data.js", "comrades-analysis.js", "data-provider.js", "page-data.js"].forEach(function (file) {
    vm.runInContext(fs.readFileSync(web(file), "utf8"), context, { filename: file });
  });
  return context;
}

function plain(value) {
  return JSON.parse(JSON.stringify(value));
}

async function verifyReferenceCoordinates(context) {
  const { Hyb2Data: data, Hyb2Provider, Hyb2Comrades } = context.window;
  const rules = context.Hyb2FoldText;
  const sequences = data.parseFasta(">X\n🧬acgtcatgcaag\n>Y\nttgc");
  const fasta = { sequences, mapping: data.buildFastaMapping(["X", "Y"], sequences) };
  const records = [{ id: "cross", rnaOne: "X", rnaOneStart: 3, rnaOneEnd: 5, rnaTwo: "Y", rnaTwoStart: 1, rnaTwoEnd: 3, supportCount: 1 }];
  const provider = new Hyb2Provider.BrowserProvider({ data });
  provider.addDataset({ id: "test", summary: { rnaNames: ["X", "Y"] }, records });
  provider.setReference(fasta);
  const read = (rna, start, end) => provider.getSequence("test", { rna, start, end });

  const mapped = (await provider.listDatasets())[0].reference.mapped;
  assert.deepEqual([mapped.X.length, mapped.Y.length], [13, 4]);
  for (const [x, y, lx, ly] of [["X", "Y", 13, 4], ["Y", "X", 4, 13]]) {
    const bins = await provider.getContactBins("test", { rnaX: x, rnaY: y, binSize: 1 });
    assert.deepEqual([bins.lengthX, bins.lengthY, bins.length, bins.length2], [lx, ly, lx, ly]);
  }
  const full = await read("X");
  assert.deepEqual([full.start, full.end, full.length, full.sequence, plain(full.invalidCharacters)], [1, 13, 13, "🧬ACGTCATGCAAG", ["🧬"]]);
  const first = await read("X", 1, 1);
  assert.deepEqual([first.sequence, plain(first.invalidCharacters)], ["🧬", ["🧬"]]);
  const preview = await read("X", 3, 12);
  assert.deepEqual([preview.sequence, preview.length, plain(preview.invalidCharacters)], ["CGTCATGCAA", 13, []]);
  const tail = await read("X", 12, 99);
  assert.deepEqual([tail.start, tail.end, tail.sequence], [12, 13, "AG"]);
  assert.equal(await read("X", 14), null);

  const regions = [{ rna: "X", start: 3, end: 12 }, { rna: "Y", start: 1, end: 3 }];
  const fold = (regions, cofold) => Hyb2Comrades.prepareReferenceAssembly(records, fasta, { regions, cofold });
  const assembly = fold(regions, true);
  assert.equal(assembly.sequence, "CGUCAUGCAAUUG");
  assert.deepEqual([assembly.evidenceArms[0].sequenceOne, assembly.evidenceArms[0].sequenceTwo], ["CGU", "UUG"]);
  assert.throws(() => fold(regions, false), /mapped FASTA sequence for X contains unsupported symbols: 🧬/u);
  assert.throws(() => fold([{ ...regions[0], start: 1 }, regions[1]], true), /Selected region X:1-12 contains unsupported symbols: 🧬/u);
  assert.throws(() => fold([{ ...regions[0], end: 14 }, regions[1]], true), /exceeds the mapped FASTA length of 13/);

  // In-place reference edits and a changed folding alphabet invalidate the
  // prepared view without changing what the non-folding preview accepts.
  const previous = rules.reference(sequences[0]);
  assert.equal(rules.reference(sequences[0]), previous);
  sequences[0].sequence = "T ß\u0085🧬🧬N";
  const changed = rules.reference(sequences[0]);
  assert.notEqual(changed, previous);
  assert.deepEqual([changed.length, changed.rawWindow(1, 5)], [5, "Tß🧬🧬N"]);
  assert.deepEqual(plain((await read("X")).invalidCharacters), ["ß", "🧬", "N"]);
  const ordinary = rules.reference(sequences[1]);
  assert.deepEqual([ordinary.length, (await read("Y")).sequence, ordinary.window(1, 4)], [4, "TTGC", "UUGC"]);
  const alphabet = rules.alphabet;
  try {
    rules.alphabet = "ACG";
    assert.equal(changed.window(1, 1, true), "U", "a held raw view keeps its original alphabet even on its first fold");
    const restricted = rules.reference(sequences[1]);
    assert.notEqual(restricted, ordinary);
    assert.equal(restricted.rawWindow(1, 4), "TTGC");
    assert.throws(() => restricted.window(3, 4), /unsupported symbols: U/);
    assert.equal(restricted.window(3, 4, true), "GC");
  } finally { rules.alphabet = alphabet; }
}

async function verifyContactWeights(context) {
  const { Hyb2Data: data, Hyb2Provider } = context.window;
  const provider = new Hyb2Provider.BrowserProvider({ data });
  const records = [
    { rnaOne: "A", rnaOneStart: 11, rnaOneEnd: 29, rnaTwo: "A", rnaTwoStart: 31, rnaTwoEnd: 49, supportCount: 3, rawReadCount: 7 },
    { rnaOne: "A", rnaOneStart: 61, rnaOneEnd: 69, rnaTwo: "A", rnaTwoStart: 71, rnaTwoEnd: 79, supportCount: 2 }
  ];
  for (const id of ["one", "two"]) provider.addDataset({ id, records, summary: { rnaNames: ["A"] } });
  const base = { rnaX: "A", rnaY: "A", binSize: 10, orientation: "normalised" };
  for (const [measure, total, cellSum, firstWeight] of [["records", 2, 5, 1], ["support", 5, 14, 3], ["reads", 7, 28, 7]]) {
    const q = { ...base, measure };
    const bins = await provider.getContactBins("one", q);
    assert.equal(bins.measure, measure);
    assert.equal(bins.total, total, "total counts each record weight once");
    assert.deepEqual([bins.recordsUsed, bins.totalSupport], [2, 5], "metadata counts rows without raw reads too");
    assert.equal(bins.count.reduce((sum, n) => sum + n, 0), cellSum);
    assert.ok(bins.count.every(n => n > 0), "missing raw counts must not create zero-valued cells");
    const region = await provider.getContactBins("one", { ...q, region: { x: [15, 19], y: [35, 39] } });
    assert.equal(region.total, firstWeight);
    assert.deepEqual([region.recordsUsed, region.totalSupport], [1, 3]);
    assert.deepEqual(plain([region.x, region.y, region.count]), [[10], [30], [firstWeight]]);
    const empty = await provider.getContactBins("one", { ...q, region: { x: [80, 89], y: [80, 89] } });
    assert.equal(empty.total, 0);
    assert.deepEqual([empty.recordsUsed, empty.totalSupport], [0, 0]);
    assert.equal(empty.count.length, 0);
    assert.equal((await provider.getContactBins(["one", "two"], q)).total, 2 * total);
  }
  await assert.rejects(provider.getContactBins("one", { ...base, measure: "unknown" }), /measure must be/);
}

async function verifyContactFiltersAndBudgets(context) {
  const { Hyb2Data: data, Hyb2Provider } = context.window;
  const provider = new Hyb2Provider.BrowserProvider({ data });
  const row = { rnaOne: "A", rnaOneStart: 11, rnaOneEnd: 19, rnaTwo: "B", rnaTwoStart: 31, rnaTwoEnd: 39, supportCount: 1 };
  provider.addDataset({ id: "types", summary: { rnaNames: ["A", "B"] },
    records: [1, 2, 3].map(n => ({ ...row, chimeraType: "Type_" + n })) });
  const base = { gene: "A", gene2: "B", binSize: 10, measure: "records" };
  for (const [filter, total] of [
    [{ types: ["Type_1", "Type_2"] }, 2], [{ types: ["Type_2"] }, 1],
    [{ types: [] }, 3], [{ types: ["missing"] }, 0],
    [{ types: ["Type_1", "Type_1", "missing"] }, 1],
    [{ types: ["Type_1", "Type_2"], chimeraType: "all" }, 2],
    [{ types: ["Type_1", "Type_2"], chimeraType: "Type_3" }, 1]
  ]) {
    const b = await provider.getContactBins("types", { ...base, ...filter });
    assert.equal(b.total, total);
    assert.deepEqual(plain([b.x, b.y, b.count]), total ? [[10], [30], [total]] : [[], [], []]);
  }
  for (const types of ["Type_1", [1]]) {
    await assert.rejects(provider.getContactBins("types", { ...base, types }), /types must be/);
  }
  provider.addDataset({ id: "long", summary: { rnaNames: ["A", "B"] },
    records: [{ ...row, rnaOneStart: 1, rnaOneEnd: 6000, rnaTwoStart: 1, rnaTwoEnd: 4000 }] });
  const budget = data.getContactResourceBudget();
  data.setContactResourceBudget({ maximumCells: 64, maximumBinContributions: 128 });
  try {
    for (const [region, maxCells, binSize, cells] of [
      [{ x: [15, 19], y: [35, 39] }, 1, 10, [[10, 30, 1]]],
      [{ x: [15, 20], y: [35, 39] }, 2, 10, [[10, 30, 1], [20, 30, 1]]],
      [{ x: [7000, 7009] }, 1, 10, []],
      [{ x: [15, 19] }, 4, 1280, [[0, 0, 1], [0, 1280, 1], [0, 2560, 1], [0, 3840, 1]]],
      [{ y: [35, 39] }, 4, 2560, [[0, 0, 1], [2560, 0, 1], [5120, 0, 1]]]
    ]) {
      const b = await provider.getContactBins("long", { ...base, region, maxCells });
      assert.equal(b.ready, true, b.reason);
      assert.equal(b.binSize, binSize);
      assert.equal(b.total, cells.length ? 1 : 0);
      assert.deepEqual(plain(Array.from(b.x, (x, i) => [x, b.y[i], b.count[i]])), cells);
      assert.deepEqual([b.lengthX, b.lengthY], [6000, 4000], "cropping must not shorten the RNAs");
    }
    const full = await provider.getContactBins("long", base);
    assert.equal(full.ready, false, "uncapped fixed-resolution requests still enforce the resource budget");
    assert.equal(full.limitExceeded, true);
  } finally { data.setContactResourceBudget(budget); }
}

async function main() {
  const parsed = await parseExample();
  const context = loadAnalysisContext();
  const data = context.window.Hyb2Data;
  const api = context.window.Hyb2Provider;
  const pageDataApi = context.window.Hyb2PageData;
  assert.ok(data && api && pageDataApi, "analysis-data.js, data-provider.js and page-data.js must load in one context");
  await verifyReferenceCoordinates(context);
  await verifyContactWeights(context);
  await verifyContactFiltersAndBudgets(context);

  const records = parsed.records.map(function (record, index) { record.index = index; return record; });
  const summary = parsed.summary;
  const fastaText = fs.readFileSync(web("assets/examples/zikv-virion/ZAFR.fasta"), "utf8");
  const sequences = data.parseFasta(fastaText);
  const fasta = { fileName: "ZAFR.fasta", fileSize: fastaText.length, sha256: "fasta-sha", sequences: sequences, mapping: data.buildFastaMapping(summary.rnaNames, sequences) };

  // ---- Interface ----
  const provider = new api.BrowserProvider({ data: data });
  assert.deepEqual(plain(api.METHODS), ["listDatasets", "getSummary", "getContactBins", "queryHybrids", "getTopInteractions", "getSequence", "getArms"]);
  assert.ok(api.implementsProvider(provider), "BrowserProvider must implement every DataProvider method");
  api.METHODS.forEach(function (method) {
    assert.equal(provider[method].constructor.name, "AsyncFunction", method + " must be async");
  });
  assert.deepEqual(plain(api.normaliseSelection("a")), { datasetIds: ["a"] });
  assert.deepEqual(plain(api.normaliseSelection(["a", "b"])), { datasetIds: ["a", "b"] });
  assert.deepEqual(plain(api.normaliseSelection({ datasetId: "a" })), { datasetIds: ["a"] });

  const changes = [];
  provider.subscribe(function (detail) { changes.push(detail); });
  provider.addDataset({ id: "primary", primary: true, condition: "A", label: "Primary", summary: summary, records: records });
  provider.setReference(fasta);
  assert.equal(changes.length, 2, "registration must notify subscribers");
  const primary = { datasetIds: ["primary"] };

  // ---- listDatasets ----
  const datasets = await provider.listDatasets();
  assert.equal(datasets.length, 1);
  assert.equal(datasets[0].id, "primary");
  assert.equal(datasets[0].primary, true);
  assert.equal(datasets[0].validRecords, summary.validRecords);
  assert.equal(datasets[0].reference.sequenceCount, 1);
  const zikv = summary.rnaNames[0];
  assert.equal(datasets[0].reference.mapped[zikv].length, sequences[0].sequence.length);

  // ---- getSummary ----
  const single = await provider.getSummary(primary);
  assert.equal(single, summary, "single-dataset summaries keep the parser summary identity");
  assert.equal(Object.keys(single).indexOf("rnaExtents"), -1, "rnaExtents must not change JSON exports of the parser summary");
  assert.deepEqual(plain(single.rnaExtents[zikv]), plain(data.getRnaExtent(records, zikv)));

  // ---- getContactBins equals the legacy contact matrix ----
  const contact = data.defaultContactState(summary);
  const bins = await provider.getContactBins(primary, contact);
  ["x", "y", "count", "records", "support"].forEach(function (key) {
    assert.ok(Array.isArray(bins[key]), "contact bins need a " + key + " array");
    assert.equal(bins[key].length, bins.x.length);
  });
  assert.equal(bins.binSize, 10);
  assert.equal(bins.length, sequences[0].sequence.length, "length is the mapped reference length");
  assert.equal(bins.total, bins.recordsUsed);
  const legacyMatrix = data.buildContactMatrix(records, contact);
  const providerMatrix = data.contactMatrixFromBins(bins, contact);
  assert.deepEqual(plain(providerMatrix.cells), plain(legacyMatrix.cells), "provider contact cells must equal the legacy matrix");
  assert.equal(providerMatrix.cap, legacyMatrix.cap);
  assert.equal(providerMatrix.recordsUsed, legacyMatrix.recordsUsed);
  const capped = await provider.getContactBins(primary, Object.assign({}, contact, { maxCells: Math.max(1, Math.floor(bins.x.length / 3)) }));
  assert.ok(capped.binSize > 10 && capped.binSizeAdjusted, "maxCells must double the bin size until the map fits");
  assert.ok(capped.x.length <= Math.floor(bins.x.length / 3));
  const windowed = await provider.getContactBins(primary, Object.assign({}, contact, { region: { x: [1, 2000], y: [1, 2000] } }));
  assert.ok(windowed.x.every(function (x, index) { return x <= 2000 && windowed.y[index] <= 2000; }));

  // ---- queryHybrids ----
  const filters = Object.assign(data.defaultInteractionFilters(), { rna: zikv, minSupport: "1" });
  const legacyFiltered = data.getFilteredRecords({ records: records, filters: filters });
  const page = await provider.queryHybrids(primary, { filters: filters, offset: 5, limit: 7 });
  assert.equal(page.total, legacyFiltered.length);
  assert.equal(page.rows.length, 7);
  assert.equal(page.rows[0], legacyFiltered[5], "rows are paged in file order");
  const all = await provider.queryHybrids(primary, { filters: filters, limit: null });
  assert.equal(all.rows.length, legacyFiltered.length);
  const byIndex = await provider.queryHybrids(primary, { indices: [42] });
  assert.equal(byIndex.rows[0].index, 42);
  const top = await provider.queryHybrids(primary, { order: "reads", limit: 3 });
  assert.equal(top.order, "reads");
  assert.ok(top.rows[0].rawReadCount >= top.rows[2].rawReadCount, "order=reads sorts by source reads, not cluster support");
  const region = { rna: zikv, start: 100, end: 400, partner: "", partnerStart: "", partnerEnd: "", overlap: "any" };
  const regionRows = await provider.queryHybrids(primary, { region: region, limit: null });
  assert.deepEqual(
    plain(data.regionResultsFromRecords(regionRows.rows, region).partners),
    plain(data.getRegionResults({ records: records, region: region }).partners)
  );
  const cell = { rnaX: contact.rnaX, rnaY: contact.rnaY, binSize: 10, orientation: "normalised", chimeraType: "all", homodimer: "all", x: providerMatrix.cells[0].x, y: providerMatrix.cells[0].y };
  const cellRows = await provider.queryHybrids(primary, { cell: cell, limit: null });
  assert.equal(cellRows.total, providerMatrix.cells[0].records, "a contact cell's records equal its queryHybrids rows");

  // ---- getTopInteractions ----
  const partners = await provider.getTopInteractions(primary, { by: "partner", rna: zikv, filters: filters, countMode: "support" });
  assert.deepEqual(plain(partners.rows), plain(data.getPartnerCounts(legacyFiltered, zikv, "support")));
  const topBins = await provider.getTopInteractions(primary, Object.assign({ by: "bin", limit: 5 }, contact));
  assert.equal(topBins.rows.length, 5);
  assert.equal(topBins.rows[0].xEnd, topBins.rows[0].x + 9);
  assert.ok(topBins.rows[0].count >= topBins.rows[4].count);

  // ---- getSequence ----
  const slice = await provider.getSequence(primary, { rna: zikv, start: 11, end: 20 });
  assert.equal(slice.sequence, data.extractReference(fasta, zikv, 11, 20).sequence);
  assert.equal(slice.length, sequences[0].sequence.length);
  assert.equal(await provider.getSequence(primary, { rna: "not-mapped" }), null);

  // ---- getArms (viewpoint) equals the legacy viewpoint ----
  const viewpoint = Object.assign(data.defaultViewpointState(summary, records), { binSize: "10" });
  const legacyViewpoint = data.getViewpointResults({ records: records, summary: summary, fasta: fasta, viewpoint: viewpoint });
  const range = data.viewpointRange(viewpoint, { extent: single.rnaExtents[zikv], referenceLength: null });
  const arms = await provider.getArms(primary, { rna: zikv, start: range.start, end: range.end });
  ["index", "id", "rnaOne", "oneStart", "oneEnd", "rnaTwo", "twoStart", "twoEnd", "support", "homodimer", "chimeraType"].forEach(function (key) {
    assert.equal(arms[key].length, arms.total, "arms." + key + " must be a column of length total");
  });
  const providerViewpoint = data.viewpointResultsFromRecords(viewpoint, api.armsToRecords(arms), { extent: single.rnaExtents[zikv], referenceLength: null });
  assert.deepEqual(plain(providerViewpoint.bins), plain(legacyViewpoint.bins));
  assert.equal(providerViewpoint.records.length, legacyViewpoint.records.length);

  // ---- merged selections sum counts ----
  provider.addDataset({ id: "copy", condition: "B", summary: Object.assign({}, summary), records: records.map(function (record) { return Object.assign({}, record); }) });
  const merged = { datasetIds: ["primary", "copy"] };
  const mergedSummary = await provider.getSummary(merged);
  assert.equal(mergedSummary.validRecords, summary.validRecords * 2);
  assert.equal(mergedSummary.rnaCounts[0].support, summary.rnaCounts[0].support * 2);
  const mergedBins = await provider.getContactBins(merged, contact);
  assert.equal(mergedBins.total, bins.total * 2);
  const mergedRows = await provider.queryHybrids(merged, { offset: records.length, limit: 1 });
  assert.equal(mergedRows.rows[0].datasetId, "copy");
  assert.equal(mergedRows.rows[0].index, records.length);
  provider.removeDataset("copy");

  // ---- page-data layer fills every page through the provider ----
  const state = { selection: null, summary: null, density: "comfortable", interactionScrollTop: 0, selectedRecordIndex: 3 };
  let updates = 0;
  const controller = pageDataApi.createController({ state: state, initialiseOnSelection: true, onUpdate: function () { updates += 1; } });
  controller.setProvider(provider);
  await controller.setSelection(primary);
  assert.equal(state.summary, summary);
  assert.equal(state.reference.mapping[zikv], sequences[0].id);
  assert.ok(state.filters && state.contact && state.region && state.viewpoint && state.comparison && state.structure, "embedded selections initialise page state");
  state.selectedRecordIndex = 3;
  for (const pageId of pageDataApi.PAGE_IDS) {
    let pending = controller.ensure(pageId);
    for (let round = 0; pending && round < 5; round += 1) {
      await pending;
      pending = controller.ensure(pageId);
    }
    assert.equal(pending, null, pageId + " data must settle");
  }
  assert.equal(state.view.interactions.total, records.length);
  assert.equal(state.view.selectedRecord.record.index, 3);
  assert.deepEqual(plain(state.contact.matrix.cells), plain(data.buildContactMatrix(records, state.contact).cells));
  assert.deepEqual(plain(state.viewpoint.results.bins), plain(data.getViewpointResults({ records: records, summary: summary, fasta: fasta, viewpoint: state.viewpoint }).bins));
  assert.equal(state.region.results.records.length, data.getRegionResults({ records: records, region: state.region }).records.length);
  assert.ok(state.view.regionReference && state.view.regionReference.sequence.length > 0);
  assert.equal(state.comparison.datasets.length, 1);
  assert.equal(state.comparison.result.ready, false, "one dataset cannot form a comparison");
  assert.equal(state.view.report.filteredTotal, records.length);
  assert.ok(state.view.structureEvidence && state.view.structureEvidence.fasta.sequences.length === 1);
  // An RNA named "__proto__" must stay a key of the name map.
  assert.equal(Object.getPrototypeOf(state.view.structureEvidence.fasta.mapping), null);
  // The binding-energy card's CPLcofold estimate: the interactions task counts
  // the primary file's records by combined arm length, under the key the
  // card reads (batch-tools.js).
  vm.runInContext(fs.readFileSync(web("batch-tools.js"), "utf8"), context, { filename: "batch-tools.js" });
  state.hybEnergySettings = { engine: "cplcofold", records: "all" };
  assert.doesNotMatch(context.window.Hyb2Batch.renderEnergy(state), /records: about/, "no estimate before the arm lengths are counted");
  let energyPending = controller.ensure("interactions");
  while (energyPending) { await energyPending; energyPending = controller.ensure("interactions"); }
  const armLengths = new Map();
  records.forEach(function (record) {
    const cols = record.raw.split("\t");
    const length = (cols[7] - cols[6] + 1) + (cols[13] - cols[12] + 1);
    armLengths.set(length, (armLengths.get(length) || 0) + 1);
  });
  assert.deepEqual(new Map(plain(state.view.energySelection.armLengths)), armLengths);
  assert.match(context.window.Hyb2Batch.renderEnergy(state),
    new RegExp("All " + summary.validRecords.toLocaleString("en-US") + " records: about [0-9.,]+\u00a0(s|min|h) with 1 worker here\\."));
  delete state.hybEnergySettings;
  state.contact.binSize = 25;
  state.contact.matrix = null;
  await controller.ensure("contact-map");
  assert.equal(state.contact.matrix.binSize, 25, "invalidated slots are refetched with the new query");
  const windowLoaded = await controller.loadInteractionWindow(2000);
  assert.equal(windowLoaded, true);
  assert.ok(state.view.interactions.offset <= 2000 && state.view.interactions.offset + state.view.interactions.rows.length > 2000);
  state.comparison.binSize = "50";
  provider.addDataset({ id: "second", condition: "B", label: "Second", summary: Object.assign({}, summary), records: records.slice(0, 500) });
  await Promise.resolve();
  await controller.ensure("compare");
  let comparePending = controller.ensure("compare");
  while (comparePending) { await comparePending; comparePending = controller.ensure("compare"); }
  assert.equal(state.comparison.datasets.length, 2, "Compare lists datasets from listDatasets()");
  assert.equal(state.comparison.result.ready, true, String(state.comparison.result.reason) + JSON.stringify(state.comparison.datasets.map(function (d) { return [d.id, d.condition]; })));
  assert.ok(updates >= 1, "provider changes notify the page layer");
  controller.destroy();

  // ---- pages read data only through the provider ----
  ["analysis-pages.js", "analysis-ui.js", "overview-page.js", "report-page.js", "structure-ui.js", "structure-controller.js"].forEach(function (file) {
    const source = fs.readFileSync(web(file), "utf8");
    assert.doesNotMatch(source, /state\.records|\.records\s*\|\|\s*\[\]\)\.slice/, file + " must not read parsed rows directly");
    assert.doesNotMatch(source, /FileReader|\.arrayBuffer\(\)|file\.text\(\)/, file + " must not read files");
    assert.doesNotMatch(source, /Hyb2Data\.(buildContactMatrix|getFilteredRecords|getRegionResults|getViewpointResults|getCellRecords)\(/, file + " must not compute from in-memory rows");
  });

  process.stdout.write("data-provider-contract: ok\n");
}

main().catch(function (error) {
  console.error(error);
  process.exit(1);
});
