"use strict";

// DataProvider contract (RAWDATA_APP_PLAN.md R4): BrowserProvider shapes,
// equivalence with the legacy record-based analysis, the page-data layer, the
// rule that analysis pages never read rows or files directly, and the mounted
// website: every page and the binding-energy refresh through the provider.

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

async function verifyContactRegion() {
  const context = loadAnalysisContext();
  for (const file of ["analysis-pages.js", "analysis-ui.js"]) {
    vm.runInContext(fs.readFileSync(web(file), "utf8"), context, { filename: file });
  }
  const { Hyb2Data: data, Hyb2Provider, Hyb2PageData, Hyb2UI, Hyb2Pages } = context.window;
  const provider = new Hyb2Provider.BrowserProvider({ data });
  const forward = { rnaOne: "A", rnaOneStart: 1, rnaOneEnd: 101, rnaTwo: "A", rnaTwoStart: 10800, rnaTwoEnd: 10807,
    supportCount: 3, chimeraType: "pattern", isHomodimer: true };
  const reverse = { ...forward, rnaOneStart: 10800, rnaOneEnd: 10807, rnaTwoStart: 1, rnaTwoEnd: 101 };
  const records = [forward, reverse, { ...forward, chimeraType: "other" }, { ...forward, isHomodimer: false }];
  for (const id of ["one", "two"]) {
    provider.addDataset({ id, summary: { rnaNames: ["A"] }, records: records.map((row, index) => ({ ...row, index, id: id + index, raw: id + index })) });
  }
  const state = { region: { overlap: "contained" } };
  const controller = Hyb2PageData.createController({ state });
  controller.setProvider(provider);
  await controller.setSelection(["one", "two"]);
  const downloads = {};
  const api = { navigate(page) { assert.equal(page, "region"); }, render() {}, showToast() {}, queryHybrids: controller.queryHybrids,
    download(name, text) { downloads[name] = text; } };
  const act = featureAction => Hyb2UI.handleAction(state, { dataset: { featureAction } }, api);
  for (const datasetId of ["two", ""]) {
    state.contact = { ...data.defaultContactState(state.summary), datasetId, orientation: "normalised", chimeraType: "pattern", homodimer: "only",
      binSize: 100, selection: { x: 0, xEnd: 100, y: 10800, yEnd: 10800 } };
    await controller.ensure("contact-map");
    await controller.ensure("contact-map");
    const html = Hyb2Pages.renderContactMap(state);
    assert.match(html, /A:1–199/);
    assert.match(html, /A:10,800–10,807/);
    act("contact-export-selected");
    act("contact-explore-region");
    await controller.ensure("region");
    const region = state.region;
    assert.deepEqual([region.start, region.end, region.partnerStart, region.partnerEnd, region.overlap], [1, 199, 10800, 10807, "any"]);
    const ids = () => plain(region.results.records.map(row => row.id));
    assert.deepEqual(ids(), datasetId ? ["two0"] : ["one0", "two0"]);
    assert.equal(ids().length, state.view.contactRegion.records);
    assert.equal(region.results.support, datasetId ? 3 : 6);
    assert.match(Hyb2Pages.renderRegion(state), /Include reverse direction/);
    act("region-export-csv");
    assert.ok(downloads["contact-region-records.csv"]);
    assert.equal(downloads["region-interactions.csv"], downloads["contact-region-records.csv"]);
    act("region-toggle-reverse");
    await controller.ensure("region");
    assert.deepEqual(ids(), datasetId ? ["two0", "two1"] : ["one0", "one1", "two0", "two1"]);
    act("region-export-hyb");
    assert.equal(downloads["region-interactions.hyb"], ids().join("\n") + "\n");
    act("region-clear-contact");
    await controller.ensure("region");
    assert.equal(ids().length, 8, "ordinary Region considers either arm and all records in scope");
  }
  state.contact.selection = { x: 0, y: 10800 };
  act("contact-explore-region");
  assert.deepEqual([state.region.start, state.region.end, state.region.partnerEnd], [1, 99, 10807]);
  Hyb2UI.handleInput(state, { dataset: { feature: "region-control", key: "start" }, value: "2" });
  assert.equal(state.region.contactSelection, null);
  const pair = [{ ...forward, rnaTwo: "B" }, { ...reverse, rnaOne: "B" }];
  for (const orientation of ["normalised", "original"]) {
    const region = { ...state.region, partner: "B", contactSelection: { orientation } };
    assert.deepEqual(data.filterRegionRecords(pair, region), orientation === "original" ? pair.slice(0, 1) : pair);
  }
  controller.destroy();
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

// ---- The website on a stand-in host: app.js mounted as on the site, files
// chosen through its inputs and parsed by the production parser worker in
// Node, every page fed through the provider. Only the folding worker is a
// stub; Chromium exercises the actual ViennaRNA build separately.

function FakeElement(tagName) {
  this.tagName = String(tagName || "div").toUpperCase();
  this.innerHTML = "";
  this.textContent = "";
  this.dataset = {};
  this.scrollTop = 0;
  this.listeners = Object.create(null);
  const classes = new Set();
  this.classList = {
    add: function () { Array.from(arguments).forEach(function (name) { classes.add(name); }); },
    remove: function () { Array.from(arguments).forEach(function (name) { classes.delete(name); }); },
    contains: function (name) { return classes.has(name); }
  };
}
FakeElement.prototype.addEventListener = function (type, listener) {
  (this.listeners[type] = this.listeners[type] || []).push(listener);
};
FakeElement.prototype.removeEventListener = function (type, listener) {
  this.listeners[type] = (this.listeners[type] || []).filter(function (item) { return item !== listener; });
};
FakeElement.prototype.contains = function () { return false; };
FakeElement.prototype.appendChild = function () {};
FakeElement.prototype.setAttribute = function (name, value) { this[name] = value; };

// The page-data controller app.js creates gives the test the site's state
// and provider.
function mountSite(Worker) {
  const windowListeners = Object.create(null);
  const site = { state: null, pageData: null, host: new FakeElement("div") };
  const context = {
    Intl, Number, String, Boolean, Object, Array, Math, RegExp, Set, Map, JSON, Promise, Float64Array, Date, Error,
    URLSearchParams, TextDecoder, TextEncoder, Blob, File, console, Worker: Worker,
    setTimeout, clearTimeout,
    navigator: {},
    location: { hash: "", pathname: "/", search: "" },
    history: { replaceState: function (_, __, url) { context.location.hash = String(url).charAt(0) === "#" ? url : ""; } },
    document: {
      activeElement: null,
      documentElement: { dataset: {} },
      head: new FakeElement("head"),
      body: new FakeElement("body"),
      getElementById: function () { return null; },
      querySelector: function () { return null; },
      querySelectorAll: function () { return []; },
      createElement: function (tag) { return new FakeElement(tag); }
    },
    matchMedia: function () { return { matches: false }; },
    scrollTo: function () {},
    addEventListener: function (type, listener) { (windowListeners[type] = windowListeners[type] || []).push(listener); },
    removeEventListener: function (type, listener) {
      windowListeners[type] = (windowListeners[type] || []).filter(function (item) { return item !== listener; });
    },
    dispatchEvent: function () { return true; },
    CustomEvent: function (type, init) { this.type = type; this.detail = init && init.detail; },
    HYB2_BUILD: { commit: "test" }
  };
  context.window = context;
  context.self = context;
  context.globalThis = context;
  vm.createContext(context);
  const load = function (file) { vm.runInContext(fs.readFileSync(web(file), "utf8"), context, { filename: file }); };
  ["support-kernels.js", "analysis-data.js", "example.js", "data-provider.js", "page-data.js", "comrades-analysis.js",
    "batch-tools.js", "analysis-pages.js", "analysis-ui.js", "overview-page.js", "report-page.js"].forEach(load);
  const createController = context.Hyb2PageData.createController;
  context.Hyb2PageData.createController = function (settings) {
    site.state = settings.state;
    site.pageData = createController(settings);
    return site.pageData;
  };
  load("app.js");
  context.Hyb2Web.mount(site.host);
  // a file chosen in the landing page's picker
  site.choose = function (id, file) {
    const input = { id: id, tagName: "INPUT", type: "file", files: [file], value: file.name, hasAttribute: function () { return false; } };
    site.host.listeners.change.forEach(function (listener) { listener({ target: input }); });
  };
  // a page address, as a link or Back would give it
  site.go = function (pageId) {
    context.location.hash = "#/workspace/" + pageId;
    (windowListeners.hashchange || []).forEach(function (listener) { listener({}); });
  };
  site.provider = function () { return site.pageData.getProvider(); };
  site.wait = async function (predicate, label) {
    for (let i = 0; i < 300; i++) {
      if (await predicate()) return;
      await new Promise(function (resolve) { setTimeout(resolve, 10); });
    }
    throw new Error(label + " timed out: " + site.host.innerHTML.slice(-4000));
  };
  return site;
}

// The production parser in Node; a mounted page starts no other worker.
class ParserWorker {
  constructor(url) {
    assert.match(url, /parser\.worker\.js/);
    this.dead = false;
    this.parser = vm.createContext({ TextDecoder, TransformStream, DecompressionStream,
      self: { postMessage: data => { if (!this.dead) this.onmessage({ data }); } } });
    vm.runInContext(fs.readFileSync(web("parser.worker.js"), "utf8"), this.parser);
  }
  terminate() { this.dead = true; }
  postMessage(message) { setTimeout(() => { if (!this.dead) this.parser.self.onmessage({ data: message }); }, 0); }
}

function settle() {
  return new Promise(function (resolve) { setTimeout(resolve, 0); }).then(function () {
    return new Promise(function (resolve) { setTimeout(resolve, 0); });
  });
}

function click(host, dataset) {
  const button = { dataset: dataset };
  const target = {
    closest: function (selector) {
      if (selector === "[data-feature-action]" && dataset.featureAction) return button;
      if (selector === "[data-action]" && dataset.action) return button;
      return null;
    },
    matches: function () { return false; }
  };
  (host.listeners.click || []).forEach(function (listener) { listener({ target: target }); });
}

// Every analysis page renders from the example's first 10,000 records and its
// FASTA, with no placeholder left once the provider has answered.
async function verifyMountedPages() {
  const site = mountSite(ParserWorker);
  const host = site.host;
  assert.match(host.innerHTML, /class="landing/);
  site.choose("fasta-file-input", new File([fs.readFileSync(web("assets/examples/zikv-virion/ZAFR.fasta"), "utf8")], "ZAFR.fasta"));
  site.choose("hyb-file-input", new File([exampleText()], "ZAFR_REP1_1in10.hyb"));
  await site.wait(function () { return host.innerHTML.includes("Enter analysis") && site.provider().reference; }, "loading the example");
  click(host, { action: "enter-analysis" });
  const headings = {
    overview: /<h1>Overview<\/h1>/,
    interactions: /<h1>Interactions<\/h1>/,
    "contact-map": /<h1>Contact map<\/h1>/,
    viewpoint: /<h1>Viewpoint<\/h1>/,
    region: /<h1>Region explorer<\/h1>/,
    compare: /<h1>Compare<\/h1>/,
    structure: /<h1>RNA structure<\/h1>/,
    report: /data-report-page/
  };
  for (const pageId of Object.keys(headings)) {
    site.go(pageId);
    await settle();
    assert.equal(site.state.activePage, pageId);
    assert.match(host.innerHTML, headings[pageId], pageId + " must render");
    assert.doesNotMatch(host.innerHTML, /Preparing the|Loading matching records|Loading the reference/, pageId + " data must arrive through the provider");
  }
  site.go("contact-map");
  await settle();
  assert.match(host.innerHTML, /<canvas id="contact-overview-canvas"/, "the contact map must render from provider bins");
  assert.match(host.innerHTML, /class="card-kicker">White and black /, "the contact map starts in white and black");
  site.go("interactions");
  await settle();
  assert.match(host.innerHTML, /10,000 matching records/);
  assert.match(host.innerHTML, /class="virtual-row"/, "interaction rows must come from queryHybrids");
}

// A finished binding-energy run replaces the primary's working copy in the
// provider and the shown table, without reimporting; a failed or cancelled
// run publishes nothing.
async function verifyEnergyRefresh() {
  let failParse = false, pauseParse = false, release;
  class Worker {
    constructor(url) {
      this.dead = false;
      if (url.includes("parser.worker.js")) {
        this.parser = vm.createContext({ TextDecoder, TransformStream, DecompressionStream,
          self: { postMessage: data => { if (!this.dead) this.onmessage({data}); } } });
        vm.runInContext(fs.readFileSync(web("parser.worker.js"), "utf8"), this.parser);
      }
    }
    terminate() { this.dead = true; }
    postMessage(message) {
      const reply = () => {
        if (this.dead) return;
        if (this.parser) this.parser.self.onmessage({data: message});
        else this.onmessage({data: {type: "result", version: "test",
          energies: message.pairs.map(pair => pair[0] === "ACG" ? -2.25 : -7.5),
          basePairs: message.pairs.map(() => [[1, 3]])}});
      };
      if (this.parser && message.file.name.startsWith("hyb2-energies-") && message.type !== "read-text") {
        if (failParse) { setTimeout(() => this.onmessage({data: {type: "error", message: "test parse failure"}}), 0); return; }
        if (pauseParse) { release = reply; return; }
      }
      setTimeout(reply, 0);
    }
  }
  const site = mountSite(Worker);
  const host = site.host;
  const row = (id, start, partner) => [id, "ACGU", ".", "one", 1, 3, start, start + 2, 0, partner, 4, 6, 1, 3, 0].join("\t");
  const source = "# retained\r\n" + row("red", 2, "two") + "\r\ninvalid\n" + row("blue", 1, "two") + "\n" + row("unmapped", 1, "missing");
  const original = new File([source], "original.hyb");
  const change = (feature, key, value) => {
    const target = {tagName: "SELECT", dataset: {feature, key}, value, hasAttribute: () => false,
      closest: selector => selector === "[data-feature]" ? target : null};
    host.listeners.change.forEach(listener => listener({target}));
  };
  site.choose("fasta-file-input", new File([">one\nAACGUAC\n>two\nGCUAAA\n"], "refs.fa"));
  site.choose("hyb-file-input", original);
  await site.wait(() => host.innerHTML.includes("Enter analysis") && site.provider().reference, "loading the HYB file");
  const provider = site.provider();
  click(host, {action: "enter-analysis"});
  site.go("interactions");
  await site.wait(() => host.innerHTML.includes('class="virtual-row"'), "the Interactions table");
  const selection = site.state.selection;
  const primary = (await provider.listDatasets()).find(dataset => dataset.primary);
  const before = (await provider.queryHybrids(selection, {limit: null})).rows;
  assert.deepEqual(Array.from(before, row => row.dg), [null, null, null]);
  // Prime energy-dependent caches before the update.
  assert.equal((await provider.queryHybrids(selection, {filters: {maxDg: -3}})).total, 0);
  await provider.getContactRecords(selection);
  provider.addDataset({id: "control", label: "Control", condition: "B", summary: {...await provider.getSummary(selection)}, records: before.map(row => ({...row}))});
  await settle();
  change("interaction-filter", "search", "red");
  change("batch-energy-setting", "records", "filtered");
  await settle();
  click(host, {featureAction: "batch-energy-run"});
  await site.wait(() => /1 energies updated/.test(host.innerHTML), "the energy run");
  const rows = (await provider.queryHybrids(selection, {limit: null})).rows;
  assert.deepEqual(Array.from(rows, row => row.dg), [-2.25, null, null], "successful calculation must replace the table's data");
  assert.match(host.innerHTML, /class="num">-2\.25<\/span>/, "the rendered table refreshes without reimporting");
  assert.match(host.innerHTML, /Cij pair support/);
  assert.match(host.innerHTML, /1 supported pairs/);
  assert.match(host.innerHTML, /maximum Cij <strong>1<\/strong>/);
  assert.equal((await provider.getSummary(selection)).withDg, 1);
  assert.equal((await provider.listDatasets()).find(dataset => dataset.primary).label, primary.label);
  assert.deepEqual(Array.from((await provider.queryHybrids({datasetIds: ["control"]}, {limit: null})).rows, row => row.dg), [null, null, null]);
  assert.deepEqual(plain(site.state.selection), plain(selection));
  assert.equal(await original.text(), source);

  // A second filtered run must start from the working copy, retain red's
  // earlier result and rebuild energy filters and the summary for blue.
  change("interaction-filter", "search", "blue");
  await settle();
  click(host, {featureAction: "batch-energy-run"});
  await site.wait(() => host.innerHTML.includes("Download updated HYB"), "the second energy run");
  assert.deepEqual(Array.from((await provider.queryHybrids(selection, {limit: null})).rows, row => row.dg), [-2.25, -7.5, null]);
  assert.equal((await provider.getSummary(selection)).withDg, 2);
  assert.deepEqual(Array.from((await provider.queryHybrids(selection, {filters: {maxDg: -3}})).rows, row => row.id), ["blue"]);
  assert.equal((await provider.queryHybrids(selection, {filters: {search: "red"}})).rows[0].raw, row("red", 2, "two").replace("\t.\t", "\t-2.25\t"));
  const stableSummary = JSON.stringify(await provider.getSummary(selection));
  failParse = true;
  click(host, {featureAction: "batch-energy-run"});
  await site.wait(() => host.innerHTML.includes("test parse failure"), "the failed run");
  assert.equal(JSON.stringify(await provider.getSummary(selection)), stableSummary, "parser failure must not replace the working dataset");
  failParse = false;
  pauseParse = true;
  click(host, {featureAction: "batch-energy-run"});
  await site.wait(() => !!release, "the paused run");
  click(host, {featureAction: "batch-energy-cancel"});
  click(host, {action: "confirm-generic"});
  release();
  await settle();
  assert.equal(JSON.stringify(await provider.getSummary(selection)), stableSummary, "cancellation while parsing must not publish the working copy");
  assert.match(host.innerHTML, /Cancelled/);
  assert.equal(await original.text(), source);
  process.stdout.write("mounted energy refresh, filtered rerun, preservation and failed/cancelled publication: ok\n");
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
  await verifyContactRegion();
  await verifyContactFiltersAndBudgets(context);

  const records = parsed.records.map(function (record, index) { record.index = index; return record; });
  const summary = parsed.summary;
  const fastaText = fs.readFileSync(web("assets/examples/zikv-virion/ZAFR.fasta"), "utf8");
  const sequences = data.parseFasta(fastaText);
  const fasta = { fileName: "ZAFR.fasta", fileSize: fastaText.length, sha256: "fasta-sha", sequences: sequences, mapping: data.buildFastaMapping(summary.rnaNames, sequences) };

  // ---- Interface ----
  const provider = new api.BrowserProvider({ data: data });
  assert.deepEqual(plain(api.METHODS), ["listDatasets", "getSummary", "getContactBins", "queryHybrids", "getTopInteractions", "getSequence", "getArms"]);
  {
    const mixed = new api.BrowserProvider({ data });
    for (const id of ["a", "b", "c"]) {
      const reads = id === "a" ? 7 : null;
      mixed.addDataset({ id, fileName: id + ".hyb", records: [{ ...records[0], rawReadCount: reads }],
        summary: { validRecords: 1, invalidRecords: 1, rawReadInteractions: reads, rawReadCountRecords: reads ? 1 : 0,
          errors: [{ line: 2, error: "invalid" }] } });
    }
    assert.deepEqual(plain((await mixed.listDatasets()).map(d => d.rawReadCountRecords)), [1, 0, 0]);
    const partial = await mixed.getSummary({ datasetIds: ["a", "b"] });
    assert.equal(partial.rawReadInteractions, 7);
    assert.equal(partial.rawReadCountRecords, 1);
    assert.deepEqual(plain(partial.errors.map(e => [e.datasetId, e.fileName, e.line])), [["a", "a.hyb", 2], ["b", "b.hyb", 2]]);
    const absent = await mixed.getSummary({ datasetIds: ["b", "c"] });
    assert.equal(absent.rawReadInteractions, null);
    assert.equal(absent.pairCounts[0].rawReads, null);
  }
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
  // A dragged region (xEnd, yEnd: its last bins) holds the union of its
  // cells' records, each once: arms that span bins must not count twice.
  {
    const busiest = providerMatrix.cells.reduce(function (best, item) { return item.records > best.records ? item : best; });
    const box = Object.assign({}, cell, { x: busiest.x, y: busiest.y, xEnd: busiest.x + 20, yEnd: busiest.y + 20 });
    const union = new Set();
    let sum = 0;
    for (let x = box.x; x <= box.xEnd; x += 10) {
      for (let y = box.y; y <= box.yEnd; y += 10) {
        const rows = (await provider.queryHybrids(primary, { cell: Object.assign({}, cell, { x: x, y: y }), limit: null })).rows;
        sum += rows.length;
        rows.forEach(function (row) { union.add(row.index); });
      }
    }
    assert.ok(sum > union.size, "the region needs records whose arms span several of its bins");
    assert.equal((await provider.queryHybrids(primary, { cell: box, limit: null })).total, union.size, "a region's rows are its cells' rows, each once");
  }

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
  assert.ok(state.filters && state.contact && state.region && state.viewpoint && state.comparison && state.structure, "initialiseOnSelection initialises page state");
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
  // The binding-energy estimate counts filtered primary records, under the
  // same key the card reads, without loading every row to count arm lengths.
  vm.runInContext(fs.readFileSync(web("batch-tools.js"), "utf8"), context, { filename: "batch-tools.js" });
  const previousFilters = state.filters;
  state.filters = Object.assign({}, previousFilters, { search: records[0].id });
  state.hybEnergySettings = { engine: "rnacofold", records: "filtered" };
  assert.match(context.window.Hyb2Batch.renderEnergy(state), /Counting the records of the primary file/);
  let energyPending = controller.ensure("interactions");
  while (energyPending) { await energyPending; energyPending = controller.ensure("interactions"); }
  assert.equal(state.view.energySelection.total, 1);
  assert.match(context.window.Hyb2Batch.renderEnergy(state),
    /The 1 record of the primary file matching the Interactions filters: a few seconds with 1 worker here\./);
  state.filters = previousFilters;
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

  await verifyMountedPages();
  await verifyEnergyRefresh();
  process.stdout.write("data-provider-contract: ok\n");
}

main().catch(function (error) {
  console.error(error);
  process.exit(1);
});
