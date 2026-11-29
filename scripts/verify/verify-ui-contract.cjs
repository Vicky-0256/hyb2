"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const zlib = require("node:zlib");

const repository = path.resolve(__dirname, "..", "..");
const engineCatalogSource = fs.readFileSync(path.join(repository, "web", "support-kernels.js"), "utf8");
const appSource = fs.readFileSync(path.join(repository, "web", "app.js"), "utf8");
const analysisPagesSource = fs.readFileSync(path.join(repository, "web", "analysis-pages.js"), "utf8");
const overviewPageSource = fs.readFileSync(path.join(repository, "web", "overview-page.js"), "utf8");
const reportPageSource = fs.readFileSync(path.join(repository, "web", "report-page.js"), "utf8");
const reportCssSource = fs.readFileSync(path.join(repository, "web", "report.css"), "utf8");
const indexSource = fs.readFileSync(path.join(repository, "web", "index.html"), "utf8");
const localCplfoldSource = fs.readFileSync(path.join(repository, "web", "local-cplfold.html"), "utf8");
const workflowSource = fs.readFileSync(path.join(repository, ".github", "workflows", "deploy-pages.yml"), "utf8");
// the included example (web/example.js; scripts/verify/verify-example.cjs checks it in depth)
const example = require(path.join(repository, "web", "example.js"));
example.files().forEach(function (file) {
  const full = path.join(repository, "web", example.directory, file);
  assert.ok(fs.existsSync(full) && fs.statSync(full).size > 0, "the landing-page example file " + file + " must be present");
  assert.ok(fs.statSync(full).size < 100 * 1024 * 1024, file + " must remain below GitHub's single-file limit");
});
const exampleHybLines = zlib.gunzipSync(fs.readFileSync(path.join(repository, "web", example.directory, example.primary.file))).toString("utf8").trimEnd().split(/\r?\n/);
const exampleFastaSource = fs.readFileSync(path.join(repository, "web", example.directory, example.reference.file), "utf8");
assert.equal(exampleHybLines.length, example.primary.records,
  "the landing-page HYB example must be the checked-in 1-in-10 ZAFR_REP1 subset");
assert.match(exampleHybLines[0], /ZIKV_African_KX377335-1_virusRNA/,
  "the landing-page HYB example must use the ZIKV reference name");
assert.equal(exampleFastaSource.split(/\r?\n/, 1)[0], ">ZIKV_African_KX377335-1_virusRNA",
  "the landing-page FASTA example must match the ZIKV reference name used in the HYB file");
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
  window: {}
});

vm.runInContext(engineCatalogSource, context);
vm.runInContext(
  fs.readFileSync(path.join(repository, "web", "analysis-ui.js"), "utf8"),
  context,
  { filename: "analysis-ui.js" }
);
context.window.HYB2_BUILD = { commit: "test-commit" };

function invokeEmptyExport(action, state) {
  const events = { downloads: [], toasts: [] };
  const handled = context.window.Hyb2UI.handleAction(
    state,
    { dataset: { featureAction: action } },
    {
      download: function () { events.downloads.push("text"); },
      downloadBlob: function () { events.downloads.push("blob"); },
      showToast: function (message) { events.toasts.push(message); }
    }
  );

  assert.equal(handled, true, action + " should be handled");
  assert.deepEqual(events.downloads, [], action + " should not download an empty visual");
  assert.equal(events.toasts.length, 1, action + " should explain why no file was downloaded");
  assert.match(events.toasts[0], /with data before downloading/);
}

const emptyStates = {
  contact: { contact: { matrix: null } },
  viewpoint: { viewpoint: { results: { ready: false, bins: [] } } },
  comparison: { comparison: { result: { ready: false, cells: [] } } }
};

["contact-download-svg", "contact-download-png"].forEach(function (action) {
  invokeEmptyExport(action, emptyStates.contact);
});
["viewpoint-download-svg", "viewpoint-download-png"].forEach(function (action) {
  invokeEmptyExport(action, emptyStates.viewpoint);
});
["comparison-download-svg", "comparison-download-png"].forEach(function (action) {
  invokeEmptyExport(action, emptyStates.comparison);
});
invokeEmptyExport("comparison-export-tsv", emptyStates.comparison);
invokeEmptyExport("comparison-export-deseq-counts", emptyStates.comparison);
invokeEmptyExport("comparison-export-hyb2-names", emptyStates.comparison);
invokeEmptyExport("comparison-export-deseq-metadata", emptyStates.comparison);

assert.equal(context.window.Hyb2UI.visualExportReady({ contact: { matrix: { cells: [{ x: 0, y: 0 }] } } }, "contact"), true);
assert.equal(context.window.Hyb2UI.visualExportReady({ viewpoint: { results: { ready: true, bins: [{ start: 1 }] } } }, "viewpoint"), true);
assert.equal(context.window.Hyb2UI.visualExportReady({ comparison: { result: { ready: true, cells: [{ x: 0, y: 0 }] } } }, "comparison"), true);

assert.deepEqual(
  JSON.parse(JSON.stringify(context.window.Hyb2UI.contactYAxisLabels({ yStart: 10, yEnd: 30 }, 10))),
  { top: 10, bottom: 39 },
  "Contact Y-axis labels must follow the same top-to-bottom order as cell rendering and hit testing"
);
const capParameters = context.window.Hyb2UI.contactParameters({
  summary: { fileName: "fixture.hyb", sha256: "abc" },
  contact: {
    rnaX: "A", rnaY: "B", binSize: 10, measure: "records", colourCap: "custom", customCap: "",
    scale: "linear", orientation: "normalised", chimeraType: "all", homodimer: "all", matrix: { cap: 7 }
  }
});
assert.equal(capParameters.parameters.customCap, null, "a blank custom cap must not be exported as zero");
assert.equal(capParameters.parameters.effectiveColourCap, 7, "parameter export must record the cap actually applied");
const contactExportState = {
  summary: { fileName: "fixture.hyb", fileSize: 88, sha256: "abc" },
  contact: {
    rnaX: "RNA_A", rnaY: "RNA_B", binSize: 10, measure: "records", colourCap: "max", customCap: "",
    scale: "linear", orientation: "normalised", chimeraType: "all", homodimer: "all",
    // The contact map is a single canvas. Its visible extent is the canonical
    // overviewView regardless of how the user reached it (drag, click, or wheel).
    zoomSelection: { x: 30, y: 130 },
    overviewView: { xStart: 20, xEnd: 40, yStart: 120, yEnd: 150 },
    selection: { x: 30, y: 130 },
    matrix: {
      xMin: 0, xMax: 90, yMin: 100, yMax: 190, binSize: 10, cap: 1, max: 1,
      cells: [{ x: 20, y: 120, value: 1 }]
    }
  }
};
const contactExportParameters = context.window.Hyb2UI.contactParameters(contactExportState);
{
  const exported = JSON.parse(JSON.stringify(contactExportParameters.parameters.exportedView));
  delete exported.coordinates;
  assert.deepEqual(exported, {
    stage: "overview", xStart: 20, xEnd: 49, yStart: 120, yEnd: 159,
    firstBinXStart: 20, lastBinXEnd: 49, firstBinYStart: 120, lastBinYEnd: 159, rnaXLength: null, rnaYLength: null
  });
}
// D4: a map drawn with larger bins than requested (cell budget) records both
// sizes, uses the drawn bins for coordinates and clips the view to the RNA
{
  const adjusted = JSON.parse(JSON.stringify(contactExportState));
  adjusted.contact.overviewView = null;
  adjusted.contact.selection = { x: 10800, y: 0 };
  adjusted.contact.matrix = { xMin: 1, xMax: 10807, yMin: 1, yMax: 10807, binSize: 20, length: 10807, cap: 1, max: 1,
    cells: [{ x: 10800, y: 0, value: 1 }] };
  const p = context.window.Hyb2UI.contactParameters(adjusted).parameters;
  assert.equal(p.binSize, 10);
  assert.equal(p.requestedBinSize, 10);
  assert.equal(p.effectiveBinSize, 20);
  assert.equal(p.binSizeAdjusted, true);
  assert.equal(p.exportedView.xStart, 1);
  assert.equal(p.exportedView.xEnd, 10807, "the view end is clipped to the RNA length");
  assert.equal(p.exportedView.lastBinXEnd, 10819, "the last bin edge matches contact-map.tsv");
  assert.equal(p.exportedView.firstBinXStart, 0);
  assert.deepEqual(JSON.parse(JSON.stringify(p.selectedCell)), { xStart: 10800, xEnd: 10819, yStart: 0, yEnd: 19 });
}
assert.deepEqual(JSON.parse(JSON.stringify(contactExportParameters.parameters.selectedCell)), {
  xStart: 30, xEnd: 39, yStart: 130, yEnd: 139
});
assert.equal(contactExportParameters.sourceHyb.fileSize, 88);
const contactSvg = context.window.Hyb2UI.buildContactSvg(contactExportState);
{
  const bw = JSON.parse(JSON.stringify(contactExportState));
  const matrix = bw.contact.matrix;
  const view = bw.contact.overviewView;
  let renders = 0;
  context.window.Hyb2UI.handleChange(bw, { dataset: { feature: "contact-control", key: "palette" }, value: "monochrome" }, { render: function () { renders++; } });
  assert.equal(renders, 1);
  assert.equal(bw.contact.matrix, matrix, "palette changes must not recalculate data");
  assert.equal(bw.contact.overviewView, view, "palette changes preserve zoom");
  const svg = context.window.Hyb2UI.buildContactSvg(bw);
  assert.match(svg, /fill="rgb\(0, 0, 0\)"/, "maximum count exports black");
  assert.match(svg, /fill="#ffffff"/, "monochrome export uses white paper");
  assert.equal(context.window.Hyb2UI.contactParameters(bw).parameters.palette, "monochrome");
  for (const theme of ["light", "dark"]) {
    let previous = 256;
    for (let step = 0; step <= 64; step++) {
      const rgb = Array.from(context.window.Hyb2UI.viridisRgb(step / 64, theme, "monochrome"));
      assert.equal(rgb[0], rgb[1]);
      assert.equal(rgb[1], rgb[2]);
      assert.ok(rgb[0] < previous, "grayscale decreases monotonically");
      previous = rgb[0];
    }
    assert.equal(context.window.Hyb2UI.viridis(0, theme, "monochrome"), "rgb(255, 255, 255)");
    assert.equal(context.window.Hyb2UI.viridis(1, theme, "monochrome"), "rgb(0, 0, 0)");
  }
}

// Contact Map display settings (scale, colour cap) keep the map and the zoom;
// data settings rebuild it.
for (const [key, value] of [["scale", "log"], ["colourCap", "max"], ["customCap", "7"]]) {
  const display = JSON.parse(JSON.stringify(contactExportState));
  const matrix = display.contact.matrix;
  const view = display.contact.overviewView;
  let renders = 0;
  context.window.Hyb2UI.handleChange(display, { dataset: { feature: "contact-control", key: key }, value: value }, { render: function () { renders++; } });
  assert.equal(renders, 1, key + " redraws once");
  assert.equal(display.contact.matrix, matrix, key + " keeps the binned map");
  assert.equal(display.contact.overviewView, view, key + " keeps the zoom");
  assert.equal(display.contact[key], value);
}
{
  const data = JSON.parse(JSON.stringify(contactExportState));
  context.window.Hyb2UI.handleChange(data, { dataset: { feature: "contact-control", key: "binSize" }, value: "25" }, { render: function () {} });
  assert.ok(data.contact.matrixStale || data.contact.matrix === null, "a data setting rebuilds the map");
}

// Contact Map colour styles: every style but the theme-following "colour"
// is the same in both themes and prints on its own paper.
{
  const palettes = context.window.Hyb2UI.contactPalettes;
  assert.ok(palettes.length >= 8, "the Contact Map offers several colour styles");
  for (const palette of palettes) {
    const ui = context.window.Hyb2UI;
    if (palette.value !== "colour") {
      assert.equal(ui.viridis(0.37, "light", palette.value), ui.viridis(0.37, "dark", palette.value), palette.value + " ignores the page theme");
    }
    assert.notEqual(ui.viridis(0, "light", palette.value), ui.viridis(1, "light", palette.value), palette.value + " spans a range");
  }
  assert.equal(context.window.Hyb2UI.viridis(0, "light", "reds"), "rgb(255, 255, 255)", "White–red starts white");
  assert.equal(context.window.Hyb2UI.viridis(0, "light", "greys-inverted"), "rgb(0, 0, 0)", "inverted greys start black");
  assert.equal(context.window.Hyb2UI.viridis(1, "light", "greys-inverted"), "rgb(255, 255, 255)");
  const inverted = JSON.parse(JSON.stringify(contactExportState));
  inverted.contact.palette = "greys-inverted";
  assert.match(context.window.Hyb2UI.buildContactSvg(inverted), /<rect width="100%" height="100%" fill="#000000"/, "inverted greys export on black paper");
  const reds = JSON.parse(JSON.stringify(contactExportState));
  reds.contact.palette = "reds";
  assert.match(context.window.Hyb2UI.buildContactSvg(reds), /<rect width="100%" height="100%" fill="#ffffff"/, "White–red exports on white paper");
}

assert.match(contactSvg, />120<\/text>/, "Contact SVG must label the top Y coordinate");
assert.match(contactSvg, />159<\/text>/, "Contact SVG must label the bottom Y coordinate");
assert.match(contactSvg, />RNA_A position \(nt\)<\/text>/, "Contact SVG must title the X axis");
assert.match(contactSvg, />RNA_B position \(nt\)<\/text>/, "Contact SVG must title the Y axis");
{
  // B1/B4: with the UI kit loaded the Contact SVG carries the colour bar
  const kitContext = vm.createContext({ Intl, Number, String, Boolean, Object, Array, Math, RegExp, Set, Map, window: {} });
  vm.runInContext(fs.readFileSync(path.join(repository, "web", "ui-kit.js"), "utf8"), kitContext, { filename: "ui-kit.js" });
  vm.runInContext(fs.readFileSync(path.join(repository, "web", "analysis-ui.js"), "utf8"), kitContext, { filename: "analysis-ui.js" });
  const kitSvg = kitContext.window.Hyb2UI.buildContactSvg(contactExportState);
  assert.match(kitSvg, /<g class="chart-legend"/, "the Contact SVG has a colour bar");
  assert.match(kitSvg, />Record count \(linear\)<\/text>/, "the colour bar names the measure and the scale");
  assert.match(kitSvg, /<rect width="100%" height="100%" fill="#ffffff"\/>/, "the Contact SVG is light");
  assert.ok((kitSvg.match(/<line x1="[\d.]+" x2="[\d.]+" y1="[\d.]+" y2="[\d.]+" stroke/g) || []).length >= 8, "the Contact SVG axes carry interior ticks (K5)");
}
contactExportState.contact.overviewView = null;
contactExportState.contact.overviewView = { xStart: 10, xEnd: 60, yStart: 110, yEnd: 170 };
const overviewExport = context.window.Hyb2UI.contactParameters(contactExportState);
assert.deepEqual(["stage", "xStart", "xEnd", "yStart", "yEnd"].map(function (key) { return overviewExport.parameters.exportedView[key]; }),
  ["overview", 10, 69, 110, 179], "the single map export must describe the visible overview canvas");

const reproducibilityState = {
  summary: { fileName: "primary.hyb", fileSize: 321, sha256: "primary-sha" },
  // Provider-fed view model (web/page-data.js): DatasetInfo.reference and the
  // queryHybrids total for the current filters.
  reference: { fileName: "reference.fa", fileSize: 99, sha256: "fasta-sha", mapping: { RNA_A: "ref_A" } },
  filters: { rna: "RNA_A", chimeraType: "Type_2", minSupport: "3" },
  view: { interactions: { total: 2, offset: 0, rows: [] } },
  viewpoint: {
    rna: "RNA_A", partner: "RNA_B", chimeraType: "Type_2", homodimer: "exclude",
    rangeMode: "reference", start: "5", end: "40", binSize: "10", measure: "support",
    results: { start: 1, end: 80, binSize: 10, records: [{}, {}], armContributions: 2, totalCoverage: 44 }
  },
  region: {
    rna: "RNA_A", start: "5", end: "40", partner: "RNA_B", overlap: "contained",
    results: { profileBinSize: 2, records: [{}], support: 7, partners: [{ name: "RNA_B" }] }
  },
  comparison: {
    conditionALabel: "Control", conditionBLabel: "Treatment", rnaX: "RNA_A", rnaY: "RNA_B",
    binSize: "25", measure: "records", normalise: "none",
    datasets: [
      { id: "primary", label: "P", condition: "A", fileName: "primary.hyb", fileSize: 321, summary: { sha256: "primary-sha", validRecords: 4, supportInteractions: 5 } },
      { id: "secondary", label: "S", condition: "B", fileName: "second.hyb", fileSize: 123, sha256: "second-sha", summary: { validRecords: 3, supportInteractions: 6 } }
    ],
    selection: { x: 50, y: 75 },
    result: { ready: true, binSize: 25, cells: [{ x: 50, y: 75 }], conservedCells: [] }
  }
};
const interactionReport = context.window.Hyb2UI.interactionParameters(reproducibilityState);
assert.equal(interactionReport.version, "0.5.0");
assert.equal(interactionReport.buildCommit, "test-commit");
assert.equal(interactionReport.sourceHyb.sha256, "primary-sha");
assert.equal(interactionReport.sourceHyb.sha256Status, "available");
assert.equal(interactionReport.parameters.chimeraType, "Type_2");
assert.equal(interactionReport.result.matchingRecords, 2);
const viewpointReport = context.window.Hyb2UI.viewpointParameters(reproducibilityState);
assert.equal(viewpointReport.sourceFasta.mappedReferenceId, "ref_A");
assert.equal(viewpointReport.parameters.measure, "cluster-support");
assert.equal(viewpointReport.parameters.effectiveEnd, 80);
assert.equal(viewpointReport.parameters.rangeMode, "reference");
assert.equal(viewpointReport.parameters.requestedStart, 1, "full-reference exports do not retain the ignored local start");
assert.equal(viewpointReport.parameters.requestedEnd, 80, "full-reference exports use the mapped reference end");
const localViewpointReport = context.window.Hyb2UI.viewpointParameters({
  ...reproducibilityState,
  viewpoint: { ...reproducibilityState.viewpoint, rangeMode: "coordinates" }
});
assert.equal(localViewpointReport.parameters.requestedStart, 5, "coordinate mode keeps the explicit requested range");
assert.equal(localViewpointReport.parameters.requestedEnd, 40);
const regionReport = context.window.Hyb2UI.regionParameters(reproducibilityState);
assert.equal(regionReport.parameters.overlapRule, "contained");
assert.equal(regionReport.result.clusterSupport, 7);
const comparisonReport = context.window.Hyb2UI.comparisonParameters(reproducibilityState);
assert.equal(comparisonReport.parameters.conditionALabel, "Control");
assert.equal(comparisonReport.parameters.conditionBLabel, "Treatment");
assert.equal(comparisonReport.parameters.normalisation, "none");
assert.equal(comparisonReport.parameters.pseudocount, 0.5);
assert.equal(comparisonReport.datasets[1].sha256, "second-sha");
assert.deepEqual(JSON.parse(JSON.stringify(comparisonReport.result.selectedBin)), { xStart: 50, xEnd: 74, yStart: 75, yEnd: 99 });
assert.equal(comparisonReport.methodScope.replicateAwareStatisticalTesting, false);
// A DESeq2 result whose inputs changed since the run must not be reported as
// a current replicate-aware test.
context.window.Hyb2DeseqCard = { parameters: function () { return { result: { current: false } }; } };
const staleTestReport = context.window.Hyb2UI.comparisonParameters(reproducibilityState);
assert.equal(staleTestReport.methodScope.replicateAwareStatisticalTesting, false, "a stale differential test is not a current test");
assert.equal(staleTestReport.methodScope.adjustedPValues, false, "a stale differential test gives no current adjusted p-values");
context.window.Hyb2DeseqCard = { parameters: function () { return { result: { current: true } }; } };
assert.equal(context.window.Hyb2UI.comparisonParameters(reproducibilityState).methodScope.adjustedPValues, true);
delete context.window.Hyb2DeseqCard;
// Similarity colours: similarity_heatmap.R puts white at the smallest plotted
// count and teal at the 95% quantile cap (CIELAB ramp).
const similarityScale = { similarityCap: 10, similarityFloor: 2, conservedCells: [] };
assert.equal(context.window.Hyb2UI.conservedRatio(2, similarityScale), 0, "the smallest count is white");
assert.equal(context.window.Hyb2UI.conservedRatio(6, similarityScale), 0.5);
assert.equal(context.window.Hyb2UI.conservedRatio(40, similarityScale), 1, "counts above the cap take the cap colour");
assert.equal(context.window.Hyb2UI.conservedRatio(3, { similarityCap: 3, similarityFloor: 3 }), 0.5,
  "a single-valued scale maps to the midpoint, like scales::rescale");
assert.equal(context.window.Hyb2UI.conservedRatio(4, { similarityCap: 8, conservedCells: [{ similarity: 4 }, { similarity: 8 }] }), 0,
  "without similarityFloor the floor is the smallest conserved cell");
assert.equal(context.window.Hyb2UI.conservedColor(0), "rgb(255, 255, 255)");
assert.equal(context.window.Hyb2UI.conservedColor(1), "rgb(0, 160, 135)");
assert.equal(context.window.Hyb2UI.conservedColor(0.5), "rgb(153, 208, 193)", "the ramp interpolates in CIELAB");
[0, 0.25, 0.5, 0.75, 1].forEach(function (ratio) {
  assert.equal(context.window.Hyb2UI.conservedColor(ratio, "dark"), context.window.Hyb2UI.conservedColor(ratio, "light"), "reference figure colors stay identical across themes");
});
// The panel behind the similarity heatmap is display only: R's white by
// default, ggplot's grey on request; changing it keeps the computed result.
// Large maps are rasterised into one pixel buffer: every cell covers at
// least one device pixel, later cells over earlier ones.
{
  const canvas = { width: 20, height: 10 };
  const buffer = new Uint8ClampedArray(20 * 10 * 4);
  let put = null;
  const fake = {
    canvas: canvas,
    getImageData: function (x, y, w, h) { return { width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }; },
    putImageData: function (image, x, y) { put = { image: image, x: x, y: y }; }
  };
  const geometry = { left: 0, top: 0, plotWidth: 10, plotHeight: 5, cellWidth: 0.5, cellHeight: 0.5, xStart: 0, yStart: 0, yEnd: 10 };
  // cells are drawn 0.9 css px (1.8 device px) wide, so they overlap as with fillRect;
  // y grows upwards, so the top row holds the largest y
  const cells = [{ x: 0, y: 10, c: "rgb(1, 2, 3)" }, { x: 0, y: 10, c: "rgb(7, 8, 9)" }, { x: 10, y: 10, c: "rgb(4, 5, 6)" }, { x: 0, y: 0, c: "rgb(10, 11, 12)" }];
  context.window.Hyb2UI.rasterComparisonCells(fake, { width: 10, height: 5 }, geometry, { binSize: 10 }, cells, 0.9, 0.9,
    function (cell) { return cell.c; });
  assert.ok(put && put.x === 0 && put.y === 0, "the plot area is written back");
  const px = put.image.data;
  assert.deepEqual(Array.from(px.slice(0, 4)), [7, 8, 9, 255], "the later cell wins its pixel");
  assert.deepEqual(Array.from(px.slice(4, 8)), [4, 5, 6, 255], "the next cell starts at its own device pixel");
  assert.deepEqual(Array.from(px.slice(12, 16)), [0, 0, 0, 0], "beyond the last cell nothing is written");
  assert.deepEqual(Array.from(px.slice(80, 84)), [10, 11, 12, 255], "the bin at y = 0 sits one row below y = 10");
  void buffer;
}
{
  // the raster's packed effect colours are effectColor()'s
  const pack = context.window.Hyb2UI.effectPacker(false);
  for (let k = -1200; k <= 1200; k += 7) {
    const value = k / 1000;
    const rgb = context.window.Hyb2UI.effectColor(value).match(/\d+/g).map(Number);
    const p = pack(value);
    assert.deepEqual([p & 255, (p >>> 8) & 255, (p >>> 16) & 255, p >>> 24], rgb.concat(255), "effect " + value);
  }
}
{
  // B2: the Contact Map scale is the "Mint–navy sequential" ramp; relative
  // luminance is monotonic (falling on the light surface, rising on dark)
  const luminance = function (rgb) {
    const lin = rgb.map(function (c) { c /= 255; return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4); });
    return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
  };
  [["light", -1], ["dark", 1]].forEach(function (entry) {
    let previous = null;
    for (let step = 0; step <= 64; step += 1) {
      const value = luminance(Array.from(context.window.Hyb2UI.viridisRgb(step / 64, entry[0])));
      if (previous !== null) {
        assert.ok((value - previous) * entry[1] > 0, entry[0] + " contact scale luminance must be monotonic at " + step + "/64");
      }
      previous = value;
    }
  });
  assert.equal(context.window.Hyb2UI.viridis(1, "light"), "rgb(60, 84, 136)");
}
assert.equal(context.window.Hyb2UI.similarityPanelColor({}), "#ffffff");
assert.equal(context.window.Hyb2UI.similarityPanelColor({ similarityPanel: "grey" }), "#ebebeb");
assert.match(comparisonReport.parameters.similarityPanel, /^white/);
{
  const displayState = { comparison: { similarityPanel: "white", result: { ready: true }, selection: { x: 1, y: 1 } } };
  let rendered = 0;
  const handled = context.window.Hyb2UI.handleChange(displayState, { dataset: { feature: "comparison-display", key: "similarityPanel" }, value: "grey" }, { render: function () { rendered += 1; } });
  assert.equal(handled, true);
  assert.equal(displayState.comparison.similarityPanel, "grey");
  assert.ok(displayState.comparison.result && displayState.comparison.selection, "the panel colour does not drop the result");
  assert.equal(rendered, 1);
}
assert.equal(comparisonReport.methodScope.webRBaseRuntimeSmoke, "recorded-manual-pass");
assert.equal(comparisonReport.methodScope.webRRuntimeValidated, false);
assert.equal(comparisonReport.methodScope.webRRuntimeVendored, false);
assert.equal(comparisonReport.methodScope.webRDeploymentCiSmoke, false);
assert.equal(comparisonReport.methodScope.pinnedDeSeq2ClosureValidated, false);
assert.equal(comparisonReport.methodScope.deSeq2WasmReady, false);
assert.match(comparisonReport.methodScope.releaseBlocker, /DESeq2 1\.52\.0 WebAssembly closure.*numerical parity/);
assert.equal(comparisonReport.methodScope.localCliExportAvailable, true);
assert.equal(comparisonReport.datasets[1].sha256Status, "available");
assert.match(analysisPagesSource, /renderNoContactData\(contact, matrix\)/);
assert.match(analysisPagesSource, /matrix && matrix\.limitExceeded && matrix\.reason/,
  "a contact work-limit failure must surface its actionable reason instead of claiming there were no records");
assert.match(overviewPageSource, /data-action="download-rna-counts"/,
  "Overview must expose the planned RNA-count CSV export");
assert.match(overviewPageSource, /data-action="download-rna-pairs"/,
  "Overview must expose the planned RNA-pair CSV export");
["interactions-export-params", "viewpoint-export-params", "region-export-params", "comparison-export-params"].forEach(function (action) {
  assert.match(analysisPagesSource, new RegExp('data-feature-action="' + action + '"'),
    action + " must expose a companion reproducibility report");
});
assert.match(analysisPagesSource, /data-feature-action="comparison-export-selected"/,
  "a selected comparison bin must expose its per-dataset values for audit and export");
assert.match(analysisPagesSource, /data-feature-action="comparison-export-deseq-counts"/,
  "Compare must expose its raw feature-by-sample matrix for the validated local DESeq2 fallback");
assert.match(analysisPagesSource, /data-feature-action="comparison-export-hyb2-names"/,
  "Compare must expose the two-column headerless names.table required by the legacy HYB2 CLI");
assert.match(analysisPagesSource, /data-feature-action="comparison-export-deseq-metadata"/,
  "Compare must retain extended headered metadata for audit and custom R workflows");
assert.doesNotMatch(overviewPageSource, /single-region HYB block bonus matrix/,
  "the Overview structure text must not imply that CPLfold uses one HYB block only");
assert.match(overviewPageSource, /bonus matrix built from all eligible HYB rows in the selected regions/,
  "the Overview structure text must describe the full eligible-row bonus-matrix scope");
assert.doesNotMatch(overviewPageSource, /structure workspace accepts reference regions, HYB record sequences, and pasted sequences/,
  "the Overview structure text must not imply that every structure mode exposes every sequence source");
assert.match(overviewPageSource, /Folds guided by HYB chimeras read reference regions[^<]*Sequence-only folds also accept a HYB record \(one region\) or pasted sequences/,
  "the Overview structure text must qualify sequence-source availability by the Evidence step");
assert.doesNotMatch(overviewPageSource, /CPLfold\/Pyodide engine predicts[^<]*from a sequence or a bonus matrix/,
  "the Overview structure text must not offer sequence-only CPLfold");
assert.doesNotMatch(fs.readFileSync(path.join(repository, "web", "local-cplfold.html"), "utf8"), /bonus matrix from the selected HYB block/,
  "the local CPLfold guide must not imply that the bonus matrix comes from one HYB block");
assert.match(fs.readFileSync(path.join(repository, "web", "local-cplfold.html"), "utf8"), /all eligible HYB rows in the selected reference region/,
  "the local CPLfold guide must describe the full eligible-row bonus-matrix scope");
assert.match(analysisPagesSource, /headerless HYB2 names\.table[\s\S]*?Extended metadata has a header/,
  "Compare must distinguish legacy CLI input from extended metadata");

const comparisonExportState = {
  comparison: { datasets: [{ id: "a", condition: "A" }], result: { ready: true, cells: [{ x: 0, y: 0 }] } }
};
const comparisonExportEvents = { downloads: [], toasts: [] };
context.window.Hyb2Data = {
  comparisonCountMatrixToTsv: function () { return "counts"; },
  comparisonLegacyNamesToTsv: function () { return "names"; },
  comparisonSampleMetadataToTsv: function () { return "metadata"; }
};
const comparisonExportApi = {
  download: function (name, contents, mediaType) {
    comparisonExportEvents.downloads.push({ name: name, contents: contents, mediaType: mediaType });
  },
  showToast: function (message) { comparisonExportEvents.toasts.push(message); }
};
context.window.Hyb2UI.handleAction(
  comparisonExportState,
  { dataset: { featureAction: "comparison-export-deseq-counts" } },
  comparisonExportApi
);
context.window.Hyb2UI.handleAction(
  comparisonExportState,
  { dataset: { featureAction: "comparison-export-hyb2-names" } },
  comparisonExportApi
);
context.window.Hyb2UI.handleAction(
  comparisonExportState,
  { dataset: { featureAction: "comparison-export-deseq-metadata" } },
  comparisonExportApi
);
assert.deepEqual(JSON.parse(JSON.stringify(comparisonExportEvents.downloads)), [
  { name: "hyb2-web.table.txt", contents: "counts", mediaType: "text/tab-separated-values" },
  { name: "hyb2-web_names.table", contents: "names", mediaType: "text/tab-separated-values" },
  { name: "deseq2-sample-metadata.tsv", contents: "metadata", mediaType: "text/tab-separated-values" }
]);
comparisonExportEvents.downloads.length = 0;
comparisonExportEvents.toasts.length = 0;
context.window.Hyb2Data.comparisonCountMatrixToTsv = function () {
  throw new Error("Cannot export HYB2/DESeq2 counts: count exceeds the legacy R integer maximum.");
};
context.window.Hyb2UI.handleAction(
  comparisonExportState,
  { dataset: { featureAction: "comparison-export-deseq-counts" } },
  comparisonExportApi
);
assert.deepEqual(comparisonExportEvents.downloads, [], "An invalid count matrix must not trigger a download");
assert.match(comparisonExportEvents.toasts[0], /exceeds the legacy R integer maximum/,
  "Count-export failures must surface an actionable error to the user");
assert.match(analysisPagesSource, /item \? item\.rawValue : 0/,
  "the selected-bin breakdown must display explicit zeroes for datasets without that bin");
assert.match(appSource, /pageData\.queryHybrids\(\{ offset: 0, limit: null \}\)/,
  "the RNA-count and RNA-pair exports must request every row from the DataProvider");
assert.match(appSource, /withAllRows\(function \(rows\) \{\s*downloadText\("rna_counts\.csv", window\.Hyb2Data\.rnaCountsToCsv\(rows\), "text\/csv"\)/,
  "the RNA-count control must download a complete record-derived CSV");
assert.match(appSource, /withAllRows\(function \(rows\) \{\s*downloadText\("rna_pairs\.csv", window\.Hyb2Data\.rnaPairsToCsv\(rows\), "text\/csv"\)/,
  "the RNA-pair control must download a complete record-derived CSV");

const comparisonCells = [
  { x: 0, y: 0, presentDatasets: 2, similarity: 3 },
  { x: 20, y: 0, presentDatasets: 2, similarity: 1 },
  { x: 0, y: 10, presentDatasets: 1, similarity: 0 },
  { x: 20, y: 20, presentDatasets: 2, similarity: 2 }
];
const comparisonState = {
  comparison: {
    result: {
      ready: true,
      cells: comparisonCells,
      conservedCells: comparisonCells.filter(function (cell) { return cell.similarity > 0; })
    },
    selection: null,
    activeMap: null
  }
};

assert.equal(context.window.Hyb2UI.moveComparisonSelection(comparisonState, "effect", "ArrowRight"), true);
assert.equal(comparisonState.comparison.selection.x, 20);
assert.equal(comparisonState.comparison.selection.y, 0);
assert.equal(comparisonState.comparison.activeMap, "effect");
// y grows upwards on the maps: ArrowUp moves to a larger y
assert.equal(context.window.Hyb2UI.moveComparisonSelection(comparisonState, "effect", "ArrowUp"), true);
assert.equal(comparisonState.comparison.selection.x, 20);
assert.equal(comparisonState.comparison.selection.y, 20);
comparisonState.comparison.selection = null;
assert.equal(context.window.Hyb2UI.moveComparisonSelection(comparisonState, "conserved", "ArrowUp"), true);
assert.equal(comparisonState.comparison.selection.x, 20);
assert.equal(comparisonState.comparison.selection.y, 20);
assert.equal(comparisonState.comparison.activeMap, "conserved");

const comparisonRemovalState = {
  comparison: {
    datasets: [
      { id: "primary", summary: { rnaNames: ["RNA_A", "RNA_B"] } },
      { id: "secondary", summary: { rnaNames: ["RNA_UNIQUE"] } }
    ],
    rnaX: "RNA_UNIQUE",
    rnaY: "RNA_UNIQUE",
    result: { stale: true },
    selection: { x: 1, y: 1 }
  }
};
context.window.Hyb2UI.handleAction(
  comparisonRemovalState,
  { dataset: { featureAction: "remove-comparison-dataset", datasetId: "secondary" } },
  { render: function () {}, showToast: function () {} }
);
assert.equal(comparisonRemovalState.comparison.rnaX, "RNA_A");
assert.equal(comparisonRemovalState.comparison.rnaY, "RNA_A");
assert.equal(comparisonRemovalState.comparison.result, null);
assert.equal(comparisonRemovalState.comparison.selection, null);

const typedComparisonState = { comparison: { conditionALabel: "Old", result: { stale: true }, selection: { x: 1, y: 1 } } };
assert.equal(context.window.Hyb2UI.handleInput(typedComparisonState, {
  dataset: { feature: "comparison-control", key: "conditionALabel" }, value: "New label"
}), true);
assert.equal(typedComparisonState.comparison.conditionALabel, "New label",
  "delegated input must persist unblurred text before an asynchronous render");
assert.deepEqual(typedComparisonState.comparison.result, { stale: true },
  "condition labels are display only: typing one keeps a (whole-genome) comparison result");
assert.equal(context.window.Hyb2UI.handleInput(typedComparisonState, {
  dataset: { feature: "comparison-control", key: "binSize" }, value: "25"
}), true);
assert.equal(typedComparisonState.comparison.result, null, "an analysis setting invalidates the result");

const partnerSelectionState = { filters: { partner: "" }, selectedRecordIndex: 7, interactionScrollTop: 12 };
context.window.Hyb2UI.handleAction(partnerSelectionState, {
  dataset: { featureAction: "select-partner", partner: "RNA_B" }
}, { updateInteractionHash: function () {}, render: function () {} });
assert.equal(partnerSelectionState.selectedRecordIndex, null,
  "selecting a partner must close a record drawer that may not belong to the filtered results");

context.window.Hyb2Pages = {
  findRecord: function () {
    return { rnaOne: "RNA_A", rnaOneStart: 11, rnaOneEnd: 20, rnaTwo: "RNA_B", rnaTwoStart: 31, rnaTwoEnd: 40 };
  }
};
const navigationApi = {
  chooseHybCalls: 0,
  removeFastaCalls: 0,
  toasts: [],
  lastNavigation: null,
  navigate: function (page) { this.lastNavigation = page; },
  render: function () {},
  showToast: function (message) { this.toasts.push(message); },
  chooseHyb: function () { this.chooseHybCalls += 1; },
  removeFasta: function () {
    this.removeFastaCalls += 1;
    fastaState.fasta = null;
    fastaState.viewpoint.results = null;
    fastaState.viewpoint.rangeMode = "coordinates";
  }
};
const regionState = {
  records: [],
  region: { results: { stale: true } },
  contact: { rnaX: "RNA_A", rnaY: "RNA_B", selection: { x: 10, y: 30 }, matrix: { binSize: 10 } },
  viewpoint: { rna: "RNA_A", partner: "RNA_B", selection: { start: 11 }, results: { bins: [{ start: 11, end: 20 }] } },
  comparison: { rnaX: "RNA_A", rnaY: "RNA_B", selection: { x: 10, y: 30 }, result: { binSize: 10 } }
};
["record-region", "contact-explore-region", "viewpoint-explore-region", "comparison-explore-region"].forEach(function (action) {
  regionState.region.results = { stale: true };
  context.window.Hyb2UI.handleAction(regionState, { dataset: { featureAction: action, recordIndex: "0", arm: "1" } }, navigationApi);
  assert.equal(regionState.region.results, null, action + " should invalidate cached region results");
});
assert.equal(regionState.region.partnerStart, 30,
  "map-to-region navigation must retain the selected Y-bin start");
assert.equal(regionState.region.partnerEnd, 39,
  "map-to-region navigation must retain the selected Y-bin end");
regionState.region.results = { stale: true };
assert.equal(
  context.window.Hyb2UI.handleAction(regionState, { dataset: { featureAction: "explore-region" } }, navigationApi),
  true,
  "the Region Explorer primary action must be live"
);
assert.equal(regionState.region.results, null, "exploring a region should invalidate its cached result before rendering");

// Region Explorer partner range: a typed range is kept when it fits the new
// Partner RNA, cleared with a note when it lies outside it, and cleared
// without a Partner RNA (coordinates are per RNA).
{
  const dataSandbox = vm.createContext({ window: {} });
  vm.runInContext(engineCatalogSource, dataSandbox);
  vm.runInContext(fs.readFileSync(path.join(repository, "web", "analysis-data.js"), "utf8"), dataSandbox, { filename: "analysis-data.js" });
  const previousData = context.window.Hyb2Data;
  const previousPageData = context.window.Hyb2PageData;
  context.window.Hyb2Data = Object.assign({}, previousData, { coordinateRangeIssue: dataSandbox.window.Hyb2Data.coordinateRangeIssue });
  context.window.Hyb2PageData = { coordinateLimit: function (state, rna) { return rna === "RNA_SHORT" ? 100 : 1000; } };
  const partnerApi = { toasts: [], render: function () {}, showToast: function (message) { this.toasts.push(message); } };
  const partnerState = { region: { rna: "RNA_A", start: "1", end: "50", partner: "RNA_LONG", partnerStart: "200", partnerEnd: "400", results: {} } };
  const choosePartner = function (value) {
    context.window.Hyb2UI.handleChange(partnerState, { dataset: { feature: "region-control", key: "partner" }, value: value }, partnerApi);
    return [partnerState.region.partner, partnerState.region.partnerStart, partnerState.region.partnerEnd];
  };
  assert.deepEqual(choosePartner("RNA_OTHER"), ["RNA_OTHER", "200", "400"], "a range that fits the new Partner RNA is kept");
  assert.deepEqual(partnerApi.toasts, []);
  assert.deepEqual(choosePartner("RNA_SHORT"), ["RNA_SHORT", "", ""], "a range outside the new Partner RNA is cleared");
  assert.deepEqual(partnerApi.toasts, ["Partner start and end cleared: they are outside RNA_SHORT (1–100)."]);
  partnerState.region.partnerStart = "10";
  partnerState.region.partnerEnd = "";
  assert.deepEqual(choosePartner("RNA_LONG"), ["RNA_LONG", "10", ""], "a half-typed range is left for its own message");
  partnerState.region.partnerEnd = "20";
  assert.deepEqual(choosePartner(""), ["", "", ""], "no Partner RNA: no partner range");
  assert.equal(partnerState.region.results, null);
  context.window.Hyb2Data = previousData;
  context.window.Hyb2PageData = previousPageData;
}

context.window.Hyb2Data = {
  findFastaEntry: function (fasta, rna) {
    const id = fasta && fasta.mapping && fasta.mapping[rna];
    return id && (fasta.sequences || []).find(function (entry) { return entry.id === id; }) || null;
  }
};
const fastaState = {
  summary: { rnaNames: ["RNA_A", "RNA_B"] },
  fasta: {
    mapping: {}, sequences: [{ id: "reference_A", sequence: "ACGU" }],
    mappingEditorRna: "RNA_A", mappingEditorReference: ""
  },
  viewpoint: { rna: "RNA_A", rangeMode: "reference", results: { stale: true } }
};
assert.equal(context.window.Hyb2UI.handleInput(fastaState, {
  dataset: { feature: "fasta-mapping-editor", key: "mappingEditorReference" }, value: "reference_A"
}), true);
assert.equal(fastaState.fasta.mappingEditorReference, "reference_A",
  "search-input text must be synchronised before an asynchronous render");
const mappingReferenceInput = { value: "stale-reference" };
let mappingEditorRenderCalls = 0;
assert.equal(context.window.Hyb2UI.handleChange(fastaState, {
  dataset: { feature: "fasta-mapping-editor", key: "mappingEditorRna" },
  value: "RNA_B",
  closest: function () {
    return { querySelector: function () { return mappingReferenceInput; } };
  }
}, {
  render: function () { mappingEditorRenderCalls += 1; }
}), true);
assert.equal(fastaState.fasta.mappingEditorRna, "RNA_B");
assert.equal(fastaState.fasta.mappingEditorReference, "",
  "changing the edited RNA should synchronise its current mapping");
assert.equal(mappingReferenceInput.value, "",
  "the mounted reference input should be updated without replacing either editor control");
assert.equal(mappingEditorRenderCalls, 0,
  "moving between FASTA mapping search fields must not rebuild the dialog DOM");
fastaState.fasta.mappingEditorRna = "RNA_A";
fastaState.fasta.mappingEditorReference = "reference_A";
context.window.Hyb2UI.handleAction(
  fastaState,
  { dataset: { featureAction: "apply-fasta-mapping" } },
  navigationApi
);
assert.equal(fastaState.fasta.mapping.RNA_A, "reference_A",
  "the bounded FASTA editor must apply an exact mapping");
assert.equal(fastaState.fasta.manualMapping.RNA_A, "reference_A");
assert.equal(fastaState.viewpoint.rangeMode, "reference",
  "applying a valid mapping should retain full-reference Viewpoint mode");
context.window.Hyb2UI.handleAction(
  fastaState,
  { dataset: { featureAction: "remove-current-fasta-mapping" } },
  navigationApi
);
assert.equal(context.window.Hyb2Data.findFastaEntry(fastaState.fasta, "RNA_A"), null,
  "marking an RNA as not matched must stop reference selection");
assert.equal(fastaState.fasta.manualMapping.RNA_A, "");
context.window.Hyb2UI.handleAction(
  fastaState,
  { dataset: { featureAction: "edit-fasta-mapping", rna: "RNA_B" } },
  navigationApi
);
assert.equal(fastaState.fasta.mappingEditorRna, "RNA_B");
fastaState.viewpoint.rangeMode = "reference";
context.window.Hyb2UI.handleChange(
  fastaState,
  { dataset: { feature: "fasta-mapping", rna: "RNA_A" }, value: "reference_A" },
  navigationApi
);
assert.equal(fastaState.viewpoint.results, null, "FASTA mapping changes should invalidate viewpoint results");
assert.equal(fastaState.viewpoint.rangeMode, "reference", "a valid mapping should retain full-reference mode");
context.window.Hyb2UI.handleChange(
  fastaState,
  { dataset: { feature: "fasta-mapping", rna: "RNA_A" }, value: "" },
  navigationApi
);
assert.equal(fastaState.viewpoint.rangeMode, "coordinates", "removing the anchor mapping should leave full-reference mode");
fastaState.viewpoint.rangeMode = "reference";
fastaState.viewpoint.results = { stale: true };
context.window.Hyb2UI.handleAction(fastaState, { dataset: { featureAction: "remove-fasta" } }, navigationApi);
assert.equal(navigationApi.removeFastaCalls, 1, "removing FASTA should delegate to the app session owner");
assert.equal(fastaState.fasta, null, "removing FASTA should clear the loaded reference");
assert.equal(fastaState.viewpoint.results, null, "removing FASTA should invalidate viewpoint results");
assert.equal(fastaState.viewpoint.rangeMode, "coordinates", "removing FASTA should leave full-reference mode");

const replaceState = { dialog: "files" };
context.window.Hyb2UI.handleAction(replaceState, { dataset: { featureAction: "replace-hyb" } }, navigationApi);
assert.equal(replaceState.dialog, null, "replacing HYB must close the Files dialog before landing renders");
assert.equal(navigationApi.chooseHybCalls, 1);

// The structure controls set the three setup steps (Evidence, Regions,
// Algorithm) through analysis-data.js; the stubs above stay in place.
{
  const dataSandbox = vm.createContext({ window: {} });
  vm.runInContext(engineCatalogSource, dataSandbox);
  vm.runInContext(fs.readFileSync(path.join(repository, "web", "analysis-data.js"), "utf8"), dataSandbox, { filename: "analysis-data.js" });
  context.window.Hyb2Data = Object.assign({}, dataSandbox.window.Hyb2Data, context.window.Hyb2Data);
}
const structureSteps = function (structure) {
  const steps = context.window.Hyb2Data.structureSteps(structure);
  return [steps.evidence, steps.regions, steps.algorithm];
};
let structureResetCount = 0;
const structureResetOptions = [];
context.window.Hyb2Structure = {
  reset: function (state, options) {
    structureResetCount += 1;
    structureResetOptions.push(options || {});
    state.structure.result = null;
    state.structure.selectedNucleotide = null;
    if (options && options.clearConstraints) {
      state.structure.constraintText = "";
    }
  }
};
const structureControlState = {
  structure: { source: "paste", pastedSequence: "AAAA", constraintMode: "none", constraintText: "", selectedNucleotide: 3, result: { stale: true } }
};
context.window.Hyb2UI.handleChange(
  structureControlState,
  { dataset: { feature: "structure-control", key: "constraintMode" }, type: "select-one", value: "manual-hard-base-pairs" },
  navigationApi
);
assert.equal(structureControlState.structure.constraintMode, "manual-hard-base-pairs");
assert.equal(structureControlState.structure.result, null);
context.window.Hyb2UI.handleChange(
  structureControlState,
  { dataset: { feature: "structure-control", key: "constraintText" }, type: "textarea", value: "4-18\n7-15" },
  navigationApi
);
assert.equal(structureControlState.structure.constraintText, "4-18\n7-15");
assert.equal(structureResetCount, 2, "Manual constraint controls should invalidate an old structure result");
assert.equal(structureResetOptions[1].clearConstraints, false,
  "editing constraints for the same sequence must not clear the constraint editor");
context.window.Hyb2UI.handleInput(
  structureControlState,
  { dataset: { feature: "structure-control", key: "pastedSequence" }, type: "textarea", value: "CCCC" }
);
assert.equal(structureResetOptions.at(-1).clearConstraints, true);
assert.equal(structureControlState.structure.constraintMode, "manual-hard-base-pairs");
assert.equal(structureControlState.structure.constraintText, "",
  "changing the folded sequence must clear constraints authored for its predecessor");
assert.equal(structureControlState.structure.selectedNucleotide, null);

assert.deepEqual(structureSteps(structureControlState.structure), ["sequence", "one", "vienna"],
  "manual hard pairs are an option of ViennaRNA MFE, sequence only");
Object.assign(structureControlState.structure, {
  engine: "viennarna",
  source: "paste",
  cplfoldEvidence: "hyb-blocks",
  constraintText: "4-18"
});
context.window.Hyb2UI.handleChange(
  structureControlState,
  { dataset: { feature: "structure-control", key: "stepEvidence" }, type: "select-one", value: "guided" },
  navigationApi
);
assert.deepEqual(structureSteps(structureControlState.structure), ["guided", "one", "cplfold"],
  "guided by HYB chimeras, one region, defaults to CPLfold");
assert.deepEqual([structureControlState.structure.engine, structureControlState.structure.constraintMode], ["cplfold", "none"]);
assert.equal(structureControlState.structure.source, "reference",
  "HYB-guided CPLfold must use a mapped reference region");
assert.equal(structureControlState.structure.constraintText, "",
  "switching engines must clear coordinate-specific ViennaRNA hard pairs");
assert.equal(structureControlState.structure.stepEvidence, undefined, "a step control is not stored as a form field");
context.window.Hyb2UI.handleChange(
  structureControlState,
  { dataset: { feature: "structure-control", key: "source" }, type: "select-one", value: "paste" },
  navigationApi
);
assert.deepEqual([structureControlState.structure.cplfoldEvidence, structureControlState.structure.source], ["hyb-blocks", "reference"],
  "a guided fold reads a reference region: a pasted source never switches the evidence to sequence only");
assert.deepEqual(structureSteps(structureControlState.structure), ["guided", "one", "cplfold"]);
context.window.Hyb2UI.handleChange(
  structureControlState,
  { dataset: { feature: "structure-control", key: "cplfoldAllowPseudoknot" }, type: "radio", value: "false" },
  navigationApi
);
assert.equal(structureControlState.structure.cplfoldAllowPseudoknot, false,
  "the pseudoknot radio control must store a boolean false rather than the truthy string 'false'");

Object.assign(structureControlState.structure, {
  engine: "cplfold",
  source: "reference",
  selectedRecordIndex: null,
  constraintMode: "hyb-guided",
  cplfoldEvidence: "hyb-blocks",
  result: { stale: true }
});
context.window.Hyb2UI.handleAction(
  structureControlState,
  { dataset: { featureAction: "record-fold", recordIndex: "7" } },
  navigationApi
);
assert.equal(structureControlState.structure.source, "record");
assert.equal(structureControlState.structure.selectedRecordIndex, 7);
assert.equal(structureControlState.structure.constraintMode, "none",
  "folding a read must not retain reference-coordinate ViennaRNA evidence");
assert.deepEqual(structureSteps(structureControlState.structure), ["sequence", "one", "vienna"],
  "folding a read is a sequence-only ViennaRNA MFE fold, not reference-coordinate CPLfold evidence");
assert.equal(structureControlState.structure.engine, "viennarna");
assert.equal(navigationApi.lastNavigation, "structure");

assert.match(appSource, /addEventListener\("hashchange", handleHashChange\)/);
assert.match(appSource, /addEventListener\("input", handleInput\)/,
  "text controls must synchronise state before blur so asynchronous renders cannot erase typing");
assert.match(appSource, /element\.type === "search"/,
  "searchable large-list and FASTA mapping controls must synchronise input before blur");
assert.match(appSource, /if \(isTextEntry\(event\.target\)\) \{\s*api\.render = function \(\) \{ scheduleCommittedInputRender\(event\.target\); \};/,
  "text-field blur must use the committed-input rendering path");
assert.match(appSource, /addEventListener\("pointerdown", handlePointerDown\)[\s\S]*?addEventListener\("click", finishPointerAction\)/,
  "pointer actions must keep a blur-triggered render from replacing their click target");
assert.match(analysisPagesSource, /available\.length > 750/,
  "large RNA collections must switch away from an unbounded native select");
assert.match(analysisPagesSource, /rnas\.slice\(0, 500\)/);
assert.match(analysisPagesSource, /fasta\.sequences\.slice\(0, 500\)/);
assert.match(analysisPagesSource, /data-feature-action="probe-cplfold-capacity"/);
assert.match(analysisPagesSource, /data-feature-action="download-local-cplfold-input"/);
assert.match(analysisPagesSource, /data-key="cplfoldAllowPseudoknot"/);
assert.match(analysisPagesSource, /Secondary structure only/);
assert.match(analysisPagesSource, /Download local inputs/);
assert.match(analysisPagesSource, /cplfold-bonus-matrix\.tsv/);
assert.match(fs.readFileSync(path.join(repository, "bin", "cplfold"), "utf8"), /--sequence-file/);
assert.match(fs.readFileSync(path.join(repository, "third_party", "cplfold", "cplfold", "cli.py"), "utf8"), /--bonus-matrix-file/);
assert.match(fs.readFileSync(path.join(repository, "web", "cplfold.worker.mjs"), "utf8"), /cplfold-capacity/);
assert.match(fs.readFileSync(path.join(repository, "web", "cplfold.worker.mjs"), "utf8"), /cplfold-bonus-matrix/);
assert.match(fs.readFileSync(path.join(repository, "web", "cplfold.worker.mjs"), "utf8"), /allowPseudoknot/);
assert.match(fs.readFileSync(path.join(repository, "web", "cplfold", "cplfold_web.py"), "utf8"), /allow_pseudoknot/);
assert.match(fs.readFileSync(path.join(repository, "third_party", "cplfold", "cplfold", "cli.py"), "utf8"), /--no-pseudoknot/);
assert.doesNotMatch(analysisPagesSource, /rnas\.map[\s\S]{0,300}fasta\.sequences\.map/,
  "FASTA mapping controls must not build an RNA-by-reference Cartesian option set");
assert.match(appSource, /function handleHashChange\(\)\s*{\s*const previousPage = state\.activePage;[\s\S]{0,400}?syncRoute\(\);\s*render\(\);[\s\S]*?previousPage !== state\.activePage[\s\S]*?window\.scrollTo\(0, 0\)/,
  "page navigation must reveal the new page heading instead of retaining another page's scroll offset");
assert.match(appSource, /function handleHashChange\(\)\s*{\s*const previousPage = state\.activePage;[\s\S]{0,300}?if \(state\.dialog[^)]*\) {\s*state\.dialog = null;\s*}\s*syncRoute\(\);/,
  "Back or Forward closes an open drawer before the new route is drawn");
assert.doesNotMatch(appSource, /<div class="pop-layer" data-action="close-dialog">/);
assert.match(appSource, /dialogLayer && event\.target === dialogLayer/);
assert.match(appSource, /state\.dialog === "files" && state\.summary/,
  "Files dialog rendering must be defensive while a replacement HYB is loading");
assert.match(appSource, /state\.dialog = null;\s*state\.file = file;/,
  "starting any HYB parse must close an open workspace dialog");
assert.match(appSource, /state\.summary = null;\s*state\.records = \[\];\s*state\.filters = null;\s*state\.interactionResults = \[\];/,
  "replacing a HYB must release old primary records and derived interaction state before parsing");
assert.match(appSource, /rebuildFastaMapping\(summary\)/,
  "replacing HYB must rebuild the retained FASTA mapping for the new RNA names");
assert.match(appSource, /state\.parseSession === parseSession && state\.file === file/,
  "primary-file parsing must guard delayed callbacks with a session identity");

const fastaLoaderMatch = appSource.match(/async function loadFasta\(file\)\s*{([\s\S]*?)\n  async function loadComparisonFiles/);
assert.ok(fastaLoaderMatch, "The FASTA loader should remain available for session-safety checks");
const fastaLoaderSource = fastaLoaderMatch[1];
assert.match(fastaLoaderSource, /const primaryFile = state\.file;/);
assert.match(fastaLoaderSource, /const primarySummary = state\.summary;/);
assert.match(fastaLoaderSource, /if \(!state\.analysisEntered\) \{\s*render\(\);\s*\}/,
  "the file-review stage must show that a FASTA is being read before analysis opens");
assert.match(fastaLoaderSource, /state\.fastaLoadSession = fastaLoadSession;/);
assert.match(
  fastaLoaderSource,
  /return state\.fastaLoadSession === fastaLoadSession &&\s*state\.file === primaryFile &&\s*state\.summary === primarySummary;/,
  "FASTA loads must belong to the same token, primary file, and parsed summary"
);
assert.match(fastaLoaderSource, /const text = await file\.text\(\);\s*if \(!fastaLoadSessionIsCurrent\(\)\)/,
  "FASTA text reads must re-check their captured analysis session");
assert.match(fastaLoaderSource, /const mapping = window\.Hyb2Data\.buildFastaMapping\(primarySummary\.rnaNames \|\| \[\], sequences, manualMapping\)/,
  "FASTA mapping must use the captured summary rather than a replacement analysis");
assert.match(fastaLoaderSource, /const hash = await digestFile\(file\);\s*if \(state\.fasta !== loadedFasta\)/,
  "FASTA digest completion must use file identity so a retained reference can finish hashing across a primary-HYB replacement");
assert.match(fastaLoaderSource, /if \(state\.fastaLoadSession === fastaLoadSession\) \{\s*invalidateFastaLoad\(\);\s*}/,
  "an old retained-FASTA digest must not invalidate a newer FASTA load token");
assert.match(fastaLoaderSource, /state\.dialog === "files" \|\| !state\.analysisEntered/,
  "the file-review stage must refresh when FASTA loading or fingerprinting finishes");
assert.match(fastaLoaderSource, /catch \(error\) \{\s*if \(loadedFasta\) \{\s*if \(state\.fasta !== loadedFasta\)/,
  "FASTA hash failures must update only the same retained reference object");
assert.match(fastaLoaderSource, /loadedFasta\.sha256Unavailable = true;[\s\S]*?render\(\);[\s\S]*?fingerprint is unavailable/,
  "a FASTA hash failure must leave an explicit terminal unavailable state");
assert.match(appSource, /stillPrimary = function \(\) \{\s*return state\.summary === summary \|\| state\.primarySummary === summary;[\s\S]*?digestFile\(file\)\.then[\s\S]*?if \(stillPrimary\(\)\) \{\s*summary\.sha256 = hash;\s*summary\.sha256Unavailable = !hash;[\s\S]*?\.catch[\s\S]*?summary\.sha256Unavailable = true;/,
  "primary HYB hashing must handle failures without an unhandled rejection or a permanent pending label");
assert.match(analysisPagesSource, /sha256Unavailable \? "Unavailable" : "Calculating locally…"/,
  "the Files drawer must distinguish terminal hash failure from pending calculation");
assert.match(indexSource, /<script src="\.\/build-info\.js" defer><\/script>/);
// every text download ends with a newline; a local copy writes buildCommit "unknown"
assert.match(appSource, /function downloadText\(fileName, content, type\) \{[\s\S]{0,200}content \+= "\\n";/);
assert.doesNotMatch(appSource + reportPageSource, /HYB2_BUILD\.commit \|\| null/);
assert.match(appSource, /HYB2_BUILD\.commit \|\| "unknown"/);
// the Region FASTA uses RNA letters, like the Structure FASTA
assert.match(fs.readFileSync(path.join(repository, "web", "analysis-ui.js"), "utf8"), /region-download-fasta[\s\S]{0,400}\.replace\(\/T\/g, "U"\)\.replace\(\/t\/g, "u"\)/);
// the Contact Map names the datasets it reads; merged scope is the default option
assert.match(analysisPagesSource, /datasets in scope merged/);
assert.match(analysisPagesSource, /data-contact-scope>Map data: /);
assert.match(appSource, /data-action="start-over"/,
  "the Data panel must expose a start-over action");
assert.match(appSource, /action === "start-over"\) \{\s*state\.dialog = "clear";/,
  "start-over must ask before it discards the session");
assert.match(appSource, /action === "confirm-clear"\) \{\s*resetToLanding\(\);/,
  "confirming must clear state and return to the landing upload screen");
// Data, Help, Display and Privacy share one drawer; the header has no
// destructive control and no bare glyph button.
["files", "display", "privacy"].forEach(function (id) {
  assert.match(appSource, new RegExp('state\\.dialog === "' + id + '"[\\s\\S]{0,200}?renderDrawer\\("' + id + '"'), id + " must open as a drawer");
});
assert.match(appSource, /return renderDrawer\("help"/, "help must open as a drawer");
const workspaceHeader = appSource.match(/function renderWorkspaceHeader\(\) \{([\s\S]*?)\n  \}/)[1];
assert.doesNotMatch(workspaceHeader, /start-over|toggle-theme/, "the header keeps Start over and the theme switch in their panels");
assert.match(workspaceHeader, /data-action="open-files">Data</);
assert.match(appSource, /const PAGE_HELP = \{[\s\S]*?"contact-map"[\s\S]*?compare[\s\S]*?structure/, "help must explain the analysis pages");
assert.match(indexSource, /vendor\/d3\/d3\.v3\.min\.js/,
  "the folded RNA view must load its pinned local D3 dependency");
assert.match(indexSource, /vendor\/fornac\/fornac\.js/,
  "the folded RNA view must load the pinned local fornac renderer");
assert.ok(fs.existsSync(path.join(repository, "web", "vendor", "fornac", "LICENSE.txt")),
  "the vendored fornac renderer must include its Apache-2.0 license");
assert.ok(fs.existsSync(path.join(repository, "web", "vendor", "d3", "LICENSE.txt")),
  "the vendored D3 dependency must include its license");
assert.match(workflowSource, /GITHUB_SHA[\s\S]*?> web\/build-info\.js/,
  "the Pages artifact must record the exact deployed Git commit");
assert.match(workflowSource, /Version static assets for browser cache refresh[\s\S]*?app\.js\?build=\$\{GITHUB_SHA\}[\s\S]*?styles\.css\?build=\$\{GITHUB_SHA\}/,
  "the deployed HTML must version CSS and JavaScript URLs with the exact Git commit");
function workflowSection(source, header) {
  const lines = source.split(/\r?\n/);
  const start = lines.findIndex(line => line.trim() === header);
  assert.notEqual(start, -1, "missing workflow section " + header);
  const indent = lines[start].search(/\S/);
  let end = start + 1;
  while (end < lines.length && (/^\s*(?:#|$)/.test(lines[end]) || lines[end].search(/\S/) > indent)) end += 1;
  return lines.slice(start + 1, end).join("\n");
}

function actionStep(job, action) {
  const steps = workflowSection(job, "steps:").split(/^\s*- /m);
  const step = steps.find(text => text.split("\n").some(line => line.trim().startsWith("uses: " + action + "@")));
  assert.ok(step, "expected workflow action " + action);
  return step;
}

const pagesBuild = workflowSection(workflowSource, "build:");
const pagesDeploy = workflowSection(workflowSource, "deploy:");
const pagesDesktop = workflowSection(workflowSource, "desktop:");
const desktopWorkflow = fs.readFileSync(path.join(repository, ".github/workflows/desktop-release.yml"), "utf8");
const releaseWorkflow = fs.readFileSync(path.join(repository, ".github/workflows/release-gate.yml"), "utf8");
const publishWorkflow = fs.readFileSync(path.join(repository, ".github/workflows/publish-desktop.yml"), "utf8");
const desktopPackage = workflowSection(desktopWorkflow, "package:");
const releaseRead = workflowSection(pagesBuild, "- name: Read published desktop releases");
assert.match(releaseRead, /id: releases[\s\S]*node scripts\/build\/write-releases\.mjs[\s\S]*sha256=\$\(sha256sum web\/releases\.js/,
  "Pages must build and fingerprint the published desktop version list");
assert.match(pagesBuild, /test "\$\(git rev-parse HEAD\)" = "\$GITHUB_SHA"/,
  "the Pages source must be the invoking commit");
assert.match(pagesBuild, /releaseTag: process\.env\.RELEASE_TAG/,
  "tag builds must stamp the installer version shown by the site");
assert.match(pagesBuild, /bash scripts\/verify\/verify-browser-release\.sh/,
  "the complete browser gate runs before Pages artifacts are uploaded");
{
  const publish = workflowSection(publishWorkflow, "publish:");
  const tagPackage = workflowSection(publishWorkflow, "package:");
  const tagBrowser = workflowSection(publishWorkflow, "browser:");
  assert.match(tagPackage, /^      release_installers: true$/m, "tags must still check the versioned installers");
  assert.match(tagBrowser, /^    uses: \.\/\.github\/workflows\/deploy-pages\.yml$/m);
  assert.match(tagBrowser, /^      release_tag: \$\{\{ github\.ref_name \}\}$/m,
    "the browser release build is pinned to this tag");
  for (const job of [tagBrowser, tagPackage, desktopPackage]) {
    assert.doesNotMatch(job, /^    if:/m, "build checks must run without redistribution approval");
  }
  assert.match(publish, /^    needs: \[browser, package\]$/m);
  assert.match(publish, /\bgh release create\b/);
  assert.match(publish, /node scripts\/build\/write-releases\.mjs --check-installers release/,
    "only the exact expected set of installers may be published");
  assert.match(publish, /sha256sum -- \* > SHA256SUMS\.txt/,
    "the release checksum file covers the verified installers");
  // The github-pages environment admits only main.
  assert.doesNotMatch(publishWorkflow, /actions\/deploy-pages@|^\s+environment:/m,
    "a release tag never deploys Pages");
  assert.match(publish, /\bgh release create\b[\s\S]*\bgh workflow run deploy-pages\.yml --repo "\$GITHUB_REPOSITORY" --ref main$/m,
    "a published release starts a Pages build on main, which lists its installers");
  assert.match(workflowSource, /^  workflow_dispatch:$/m,
    "the release publisher can start the Pages workflow on main");

  // A release must verify the actual collected installer, not a loose build archive.
  const installerCheck = desktopPackage.indexOf("desktop/scripts/verify-installer.py");
  const artifactUpload = desktopPackage.indexOf("uses: actions/upload-artifact@4");
  assert.ok(installerCheck > 0 && (artifactUpload < 0 || installerCheck < artifactUpload),
    "each final installer is verified before an artifact can be uploaded");
  assert.match(desktopPackage, /copy_one "\$out\/\$name\.tar\.gz"/,
    "Linux tarball is collected as an exact release asset");
  assert.match(desktopPackage, /copy_one "\$out\/\$name\.deb"/,
    "Linux deb is collected as an exact release asset");

  const uploads = workflowSection(desktopPackage, "steps:").split(/^      - /m)
    .filter(step => /^\s*uses: actions\/upload-artifact@/m.test(step));
  assert.equal(uploads.length, 2, "check each downloadable desktop artifact");
  const installers = uploads.find(step => /^\s*name: release-\$\{\{ matrix.target \}\}$/m.test(step));
  const debugBuild = uploads.find(step => /^\s*name: hyb2-desktop-\$\{\{ matrix.target \}\}$/m.test(step));
  assert.ok(installers && debugBuild, "expected tag installer and manual debug handoffs");

  // These guards are conjunctions. Evaluate their clauses locally, without running workflow code.
  function allows(condition, facts) {
    if (!condition) return true;
    const expression = condition[1].trim().replace(/^\$\{\{\s*(.*?)\s*\}\}$/, "$1");
    return expression.split(/\s*&&\s*/).every(clause => facts[clause] === true);
  }
  const publishIf = publish.match(/^    if: (.+)$/m);
  const installerIf = installers.match(/^        if: (.+)$/m);
  const debugIf = debugBuild.match(/^        if: (.+)$/m);
  for (const approval of ["", "false", "true"]) {
    const approved = approval === "true";
    const repositoryVars = { "vars.CPLFOLD_DISTRIBUTION_APPROVED == 'true'": approved };
    assert.equal(allows(publishIf, repositoryVars), approved, "tag publication, approval=" + (approval || "unset"));
    for (const [event, release, debug] of [["push", true, false], ["workflow_dispatch", false, true],
      ["workflow_dispatch", false, false], ["pull_request", false, false]]) {
      const facts = { ...repositoryVars, "inputs.release_installers": release,
        "github.event_name == 'workflow_dispatch'": event === "workflow_dispatch", "inputs.upload_debug_build": debug };
      const scenario = ` (approval=${approval || "unset"}, ${event}, debug=${debug})`;
      assert.equal(allows(installerIf, facts), approved && release, "installer upload" + scenario);
      assert.equal(allows(debugIf, facts), approved && debug, "debug upload" + scenario);
    }
  }
}
const configurePages = actionStep(pagesBuild, "actions/configure-pages");
const uploadPages = actionStep(pagesBuild, "actions/upload-pages-artifact");
for (const section of [configurePages, uploadPages]) {
  assert.doesNotMatch(section, /refs\/tags|inputs\.release_tag/,
    "release tags do not prepare a Pages artifact");
  assert.match(section, /github\.ref == 'refs\/heads\/main'/,
    "normal main-branch code updates still prepare a Pages deployment");
  assert.match(section, /vars\.CPLFOLD_DISTRIBUTION_APPROVED == 'true'/,
    "Pages publication requires distribution approval");
}
assert.match(pagesDesktop, /^\s*uses:\s*\.\/\.github\/workflows\/desktop-release\.yml\s*$/m,
  "the main Pages build also verifies matching desktop packages");
assert.match(pagesDeploy, /^    needs: \[build, desktop\]$/m,
  "main Pages deploy waits for the complete browser and desktop gates");
assert.match(pagesDeploy, /git rev-parse FETCH_HEAD[\s\S]*GITHUB_SHA/,
  "a delayed main build cannot replace a newer commit's site");
assert.match(pagesDeploy, /node scripts\/build\/write-releases\.mjs --check-main-deployment/,
  "main deployment checks the release catalog while holding the Pages lock");
assert.match(pagesDeploy, /RELEASE_CATALOG_SHA256: \$\{\{ needs\.build\.outputs\.release_catalog_sha256 \}\}/,
  "main deployment compares the catalog built into the verified artifact");
assert.match(pagesDeploy, /if: steps\.release-catalog\.outputs\.current == 'true'/,
  "a main build whose release list changed during the build is not deployed");
assert.match(pagesDeploy, /artifact_name: \$\{\{ needs\.build\.outputs\.pages_artifact_name \}\}/,
  "main deploy promotes the exact site artifact that was verified");
assert.match(pagesDeploy, /group: github-pages[\s\S]*cancel-in-progress: false/,
  "main Pages deploys queue behind one non-cancelling lock");
for (const job of [pagesBuild, desktopPackage]) {
  const checkout = actionStep(job, "actions/checkout");
  assert.match(job, /test "\$\(git rev-parse HEAD\)" = "\$GITHUB_SHA"/,
    "browser and desktop packages must build from the invoking commit");
  const ref = checkout.match(/^\s*ref:\s*(.+)$/m);
  if (ref) assert.match(ref[1], /^\$\{\{\s*github\.sha\s*\}\}\s*$/, "both builds must use the event commit");
  const checkoutRepo = checkout.match(/^\s*repository:\s*(.+)$/m);
  if (checkoutRepo) assert.match(checkoutRepo[1], /^\$\{\{\s*github\.repository\s*\}\}\s*$/, "both builds must use this repository");
}
assert.match(analysisPagesSource, /Git commit:/,
  "the Files drawer must display deployed build provenance");
assert.match(appSource, /data-action="load-example"/,
  "the landing page must expose the included example action");
assert.match(appSource, /analysisEntered: false/,
  "the app must begin in the file-preparation stage");
assert.match(appSource, /const workspaceOpen = !!state\.summary && state\.analysisEntered;/,
  "a parsed HYB must not open the workspace until the user confirms");
assert.match(appSource, /if \(!state\.summary \|\| !state\.analysisEntered\) \{\s*state\.activePage = "landing";/,
  "unconfirmed parsed files must remain on the landing review stage even if the hash changes");
assert.match(appSource, /state\.summary && !state\.analysisEntered\) \{\s*return renderPreparedFilePanel\(\);/,
  "the landing page must render the file-review stage after HYB parsing");
assert.match(indexSource, /stylesheet" href="\.\/report\.css"/,
  "the report stylesheet must be included in the static application");
assert.match(indexSource, /script src="\.\/report-page\.js" defer/,
  "the report page module must load before the app controller");
assert.match(appSource, /const reportPage = \{ id: "report"/,
  "the app must register a dedicated report route");
assert.match(appSource, /workspacePages\.some\(function \(page\) \{ return page\.id === candidate; \}\)/,
  "the report route must be accepted by workspace navigation");
assert.match(appSource, /data-action="navigate" data-page="report">Report/,
  "the workspace header must expose the consolidated report action");
assert.match(appSource, /action === "print-report"/,
  "the report must invoke the browser print dialog");
assert.match(appSource, /action === "download-full-report"/,
  "the report must expose a machine-readable download action");
assert.match(appSource, /window\.Hyb2Report\.afterRender\(state, featureApi\(\)\)/,
  "the report must receive its post-render structure visualisation hook");
assert.match(reportPageSource, /data-report-page/,
  "the report page must have a stable root marker");
assert.match(reportPageSource, /Print \/ Save PDF/,
  "the report page must expose browser PDF instructions");
assert.match(reportPageSource, /Executive summary/,
  "the report page must include an executive summary");
assert.match(reportPageSource, /Contact Map/,
  "the report page must include Contact Map state");
assert.match(reportPageSource, /RNA Structure/,
  "the report page must include RNA Structure state");
assert.match(reportCssSource, /@media print/,
  "the report must have print-specific CSS");
assert.match(reportCssSource, /\.workspace-header[\s\S]*\.sidebar[\s\S]*\.report-actions/,
  "print CSS must remove workspace chrome and report-only controls");
const pushPaths = workflowSection(workflowSection(workflowSource, "push:"), "paths:");
const pathFilters = Array.from(pushPaths.matchAll(/^\s*-\s*["']?([^"'#\s]+)["']?/gm), match => match[1]);
function pagesTracks(file) {
  // The Pages filters use literal paths, * and **. Later negative filters can exclude a match.
  let included = false;
  for (const filter of pathFilters) {
    const exclude = filter.startsWith("!");
    const glob = exclude ? filter.slice(1) : filter;
    const expression = glob.split(/(\*\*|\*)/).map(part => {
      if (part === "**") return ".*";
      if (part === "*") return "[^/]*";
      return part.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&");
    }).join("");
    if (new RegExp("^" + expression + "$").test(file)) included = !exclude;
  }
  return included;
}
const browserGatePath = "scripts/verify/verify-browser-release.sh";
const browserGate = fs.readFileSync(path.join(repository, browserGatePath), "utf8");
for (const input of [browserGatePath, "scripts/build/write-releases.mjs", ".gitattributes"]) {
  assert.ok(pagesTracks(input), "changes to " + input + " must trigger Pages");
}
for (const job of [pagesBuild, workflowSection(releaseWorkflow, "browser:")]) {
  if (job === pagesBuild) {
    assert.match(job, /^\s*bash scripts\/verify\/verify-browser-release\.sh\s*$/m,
      "the shared Pages build must run the browser checks");
  } else {
    assert.match(job, /^\s*uses: \.\/\.github\/workflows\/deploy-pages\.yml\s*$/m,
      "release gate reuses the same browser-check workflow");
    assert.match(job, /^      browser_only: true$/m);
  }
}
const sharedChecks = ["verify-report-render.cjs", "verify-deseq.cjs", "verify-arc-map.cjs",
  "verify-region-panels.cjs", "verify-folding-energy.cjs", "verify-vienna-wasm.cjs",
  "verify-cplfold-pyodide.mjs", "verify-cplfold-worker.mjs", "verify-structure-worker.cjs",
  "verify-structure-render.cjs", "verify-cplfold-worker-lifecycle.cjs", "verify-protocol-contract.cjs",
  "verify-ui-contract.cjs", "verify-analysis-data.cjs"];
assert.match(browserGate, /for check in scripts\/verify\/verify-\*\.cjs scripts\/verify\/verify-\*\.mjs/,
  "the shared browser gate runs every registered verification script");
for (const check of sharedChecks) {
  assert.ok(pagesTracks("scripts/verify/" + check), "the deployment workflow must track " + check);
  assert.ok(fs.existsSync(path.join(repository, "scripts", "verify", check)), "the shared browser gate must include " + check);
}
assert.ok(workflowSource.indexOf("bash scripts/build/build-vienna-wasm.sh") < workflowSource.indexOf("bash scripts/verify/verify-browser-release.sh"),
  "browser checks run after the ViennaRNA build so energy integration executes");

// Loading or closing a file resets the arc map, region panels and folding
// energy states and stops the DESeq2 and RNAcofold workers.
const resetSites = appSource.match(/state\.comparison = null;\s*resetAnalysisModules\(\);/g) || [];
assert.equal(resetSites.length, 4, "resetDataState, startParsing, clearSession and resetToLanding must reset the analysis modules");
assert.match(appSource, /function unmount\(\)[\s\S]*?stopAnalysisWorkers\(\);[\s\S]*?\n  }/,
  "unmounting must stop the analysis workers");
const moduleResetSource = appSource.match(/  function stopAnalysisWorkers\(\) \{[\s\S]*?\n  function cancelComparisonLoads/);
assert.ok(moduleResetSource, "app.js must define stopAnalysisWorkers/resetAnalysisModules");
const resetCalls = [];
const resetContext = vm.createContext({
  state: { arcMap: { a: "old" }, regionPanels: { padj: "0.5" }, foldingEnergy: { running: true } },
  window: {
    Hyb2DeseqCard: { stop: function () { resetCalls.push("deseq"); } },
    Hyb2FoldingEnergy: { stop: function (fe) { resetCalls.push("energy"); fe.running = false; }, defaultState: function () { return { fresh: "energy" }; } },
    Hyb2ArcMap: { defaultState: function () { return { fresh: "arc" }; } },
    Hyb2RegionPanels: { defaultState: function () { return { fresh: "panels" }; } }
  }
});
vm.runInContext(moduleResetSource[0].replace(/\n  function cancelComparisonLoads$/, "") + "\nresetAnalysisModules();", resetContext);
assert.deepEqual(resetCalls, ["deseq", "energy"], "the reset stops both analysis workers");
assert.equal(JSON.stringify(resetContext.state), JSON.stringify({ arcMap: { fresh: "arc" }, regionPanels: { fresh: "panels" }, foldingEnergy: { fresh: "energy" } }),
  "the reset restores the modules' default states");
const bareResetContext = vm.createContext({ state: { arcMap: { a: 1 } }, window: {} });
vm.runInContext(moduleResetSource[0].replace(/\n  function cancelComparisonLoads$/, "") + "\nresetAnalysisModules();", bareResetContext);
assert.equal(bareResetContext.state.arcMap, null, "without the modules the reset still clears their state");
assert.match(appSource, /data-action="enter-analysis">Enter analysis/,
  "the file-review stage must expose a separate analysis-entry action");
{
  // First screen: the drop zone comes before the example, and Enter
  // analysis comes before the (long) list of loaded files.
  const filePanel = appSource.slice(appSource.indexOf("function renderFilePanel()"), appSource.indexOf("function renderExampleStrip()"));
  assert.ok(filePanel.indexOf('class="dropzone"') > 0 && filePanel.indexOf('class="dropzone"') < filePanel.indexOf("renderExampleStrip()"),
    "the HYB drop zone must come before the example");
  const prepared = appSource.slice(appSource.indexOf("function renderPreparedFilePanel()"));
  assert.ok(prepared.indexOf('class="prepared-next-step"') < prepared.indexOf('class="prepared-file-list"'),
    "Enter analysis must come before the file list");
  assert.match(appSource, /<details class="example-more"[\s\S]*?class="example-files"/,
    "the example's description and downloads must be folded");
}
assert.match(appSource, /data-action="reload-page">Reload page/,
  "a landing load error must offer Reload page");
assert.match(appSource, /action === "reload-page"\)\s*\{\s*window\.location\.reload\(\);/,
  "Reload page must reload the page");
assert.match(appSource, /error\.source === "example"[\s\S]*?data-action="load-example">Try again/,
  "a failed example load must offer Try again");
assert.match(appSource, /function enterAnalysis\(\)\s*\{[\s\S]*?state\.analysisEntered = true;[\s\S]*?navigate\("overview"\);/,
  "entering analysis must be an explicit state transition");
assert.match(appSource, /state\.loading = null;\s*state\.analysisEntered = false;\s*state\.activePage = "landing";\s*setRouteHash\("#\/"\);\s*if \(parseSession\.referenceFile\)/,
  "HYB parsing must finish on the review stage instead of navigating directly to Overview");
assert.match(appSource, /example\.downloads\.map\(/,
  "the included example must visibly list its files with download links");
assert.match(appSource, /\[example\.primary\.file, example\.reference\.file\]\.map\(function \(name\) \{\s*return fetchExampleFile\(name/,
  "the included example must load both HYB and FASTA assets");
assert.match(appSource, /startParsing\(files\[0\], \{ referenceFile: files\[1\], example: true \}\)/,
  "the example HYB is parsed like an upload, with its FASTA");
assert.match(appSource, /id="fasta-file-input"[^>]*accept="\.fa,\.fasta,\.fna,\.fas,text\/plain"/,
  "the landing page must expose an optional FASTA file input");
assert.match(appSource, /state\.landingFastaFile = file;[\s\S]*?render\(\);/,
  "a FASTA selected before the primary HYB must be retained on the landing page");
assert.match(appSource, /const referenceFile = parseOptions\.referenceFile \|\| state\.landingFastaFile \|\| null;/,
  "primary HYB parsing must carry a landing-page FASTA into the workspace");
assert.match(appSource, /if \(parseSession\.referenceFile\) \{\s*loadFasta\(parseSession\.referenceFile\);\s*\}/,
  "a retained example or landing-page FASTA must load after HYB parsing");
assert.match(analysisPagesSource, /href="\.\/local-cplfold\.html"[^>]*>Open local run guide<\/a>/,
  "the CPLfold setup must link to the dedicated local-run guide page");
assert.match(localCplfoldSource, /<h1 id="local-run-title">Run longer sequences locally<\/h1>/,
  "the dedicated local-run guide page must have a clear title");
assert.match(localCplfoldSource, /--bonus-matrix-file cplfold-bonus-matrix\.tsv/,
  "the local-run guide must document the HYB-derived bonus matrix input");
assert.match(localCplfoldSource, /HYB2_CPLFOLD_MAX_NT=2000 bin\/cplfold/,
  "the local-run guide must document deliberate local sequence-limit override");
assert.match(appSource, /removeFasta: removeFasta/,
  "the feature UI must delegate FASTA removal to the app session owner");
assert.match(appSource, /function startParsing\(file(?:,\s*options)?\)\s*{\s*terminateWorker\(\);\s*cancelComparisonLoads\(\);\s*invalidateFastaLoad\(\);/,
  "starting a replacement primary HYB must cancel pending parser and FASTA work");
assert.match(appSource, /function removeFasta\(\)\s*{\s*invalidateFastaLoad\(\);/,
  "removing the reference must cancel pending FASTA work");
assert.match(appSource, /function clearSession\(\)\s*{\s*terminateWorker\(\);\s*cancelComparisonLoads\(\);\s*invalidateFastaLoad\(\);/,
  "clearing the analysis must cancel pending comparison and FASTA work");
assert.match(appSource, /function resetToLanding\(\)\s*{\s*terminateWorker\(\);\s*cancelComparisonLoads\(\);\s*invalidateFastaLoad\(\);/,
  "resetting to the landing page must cancel pending comparison and FASTA work");
const resetSource = appSource.match(/function resetToLanding\(\)\s*{([\s\S]*?)\n  function terminateWorker/);
assert.ok(resetSource);
assert.match(resetSource[1], /state\.activePage = "landing";[\s\S]*?setRouteHash\("#\/"\);/,
  "resetting the analysis must also return the browser route to the landing hash");
["summary", "records", "fasta", "filters", "interactionResults", "contact", "region", "viewpoint", "comparison", "structure", "analysisEntered"].forEach(function (field) {
  assert.match(resetSource[1], new RegExp("state\\." + field + "\\s*="),
    "resetting after a failed replacement must release " + field);
});

const comparisonLoaderMatch = appSource.match(/async function loadComparisonFiles\(files(?:, options)?\)\s*{([\s\S]*?)\n  function parseComparisonFile/);
assert.ok(comparisonLoaderMatch, "The comparison loader should remain available for session-safety checks");
const comparisonLoaderSource = comparisonLoaderMatch[1];
assert.match(comparisonLoaderSource, /const comparisonSession = state\.comparison;/);
assert.match(comparisonLoaderSource, /const primaryFile = state\.file;/);
assert.match(comparisonLoaderSource, /cancelComparisonLoads\(\);\s*const comparisonLoadSession = \{\};\s*state\.comparisonLoadSession = comparisonLoadSession;/,
  "a new comparison batch must cancel and supersede any prior batch");
assert.match(comparisonLoaderSource, /state\.comparison === comparisonSession &&\s*state\.file === primaryFile &&\s*state\.comparisonLoadSession === comparisonLoadSession;/,
  "comparison callbacks must belong to the captured dataset, primary file, and load token");
assert.match(comparisonLoaderSource, /const parsed = await parseComparisonFile\(file\);\s*if \(!comparisonSessionIsCurrent\(\)\)\s*{\s*return;/);
assert.ok(
  (comparisonLoaderSource.match(/comparisonSessionIsCurrent\(\)/g) || []).length >= 5,
  "Every asynchronous comparison phase should verify that its primary session is still current"
);
assert.doesNotMatch(
  comparisonLoaderSource,
  /state\.comparison\.(?:datasets|error|loading|result)/,
  "Comparison mutations must target the captured session, never a replacement session"
);

const comparisonParserSource = appSource.match(/function parseComparisonFile\(file\)\s*{([\s\S]*?)\n  function cancelComparisonLoads/);
assert.ok(comparisonParserSource, "Comparison parsing should expose a cancellable operation boundary");
assert.match(comparisonParserSource[1], /state\.comparisonParsers\.add\(parser\)/,
  "each comparison worker must be registered while active");
assert.match(comparisonParserSource[1], /state\.comparisonParsers\.delete\(parser\)/,
  "settled comparison workers must leave the active registry");
assert.match(comparisonParserSource[1], /error\.name = "AbortError";\s*reject\(error\);/,
  "cancelling comparison parsing must settle its pending Promise");
assert.match(appSource, /function cancelComparisonLoads\(\)\s*{\s*state\.comparisonLoadSession = null;\s*Array\.from\(state\.comparisonParsers\)\.forEach[\s\S]*?parser\.cancel\(\);[\s\S]*?state\.comparisonParsers\.clear\(\);\s*}/,
  "comparison cancellation must terminate every active parser and invalidate its batch token");

// The Compare page builds whole-genome comparisons in comparison.worker.js
// (checked against the in-thread result in verify-example.cjs) and pages the
// data table from a cached order instead of sorting every cell per render.
const pageDataSource = fs.readFileSync(path.join(repository, "web", "page-data.js"), "utf8");
assert.match(pageDataSource, /"comparison\.worker\.js\?build=" \+ encodeURIComponent\(root\.HYB2_BUILD && root\.HYB2_BUILD\.commit \|\| "local"\)/,
  "the comparison worker URL carries the build cache-buster");
assert.match(pageDataSource, /function invalidate\(\) \{[\s\S]*?cancelComparisonJob\(\);/, "invalidating the page data cancels a running comparison");
assert.match(fs.readFileSync(path.join(repository, "web", "comparison.worker.js"), "utf8"), /importScripts\("\.\/analysis-data\.js" \+ BUILD_QUERY/,
  "the worker loads analysis-data.js with the page's build query");
assert.doesNotMatch(analysisPagesSource, /result\.cells\.slice\(\)\.sort/, "the comparison data table must not sort every cell on render");
assert.match(analysisPagesSource, /data-comparison-progress/, "the Compare placeholder shows the comparison progress");

process.stdout.write("ui-contract: ok\n");

// The skip link is outside #app and must not enter the hash router.
{
  const interaction = fs.readFileSync(path.join(repository, 'web', 'interaction.js'), 'utf8');
  let click;
  let focused = false;
  let scrolled = false;
  let prevented = false;
  const main = { focus() { focused = true; }, scrollIntoView() { scrolled = true; } };
  const sandbox = { document: {
    addEventListener(type, listener) { assert.equal(type, 'click'); click = listener; },
    getElementById(id) { assert.equal(id, 'main-content'); return main; }
  } };
  vm.runInNewContext(interaction.slice(interaction.indexOf('  // The skip link'), interaction.indexOf('  // Letter after')), sandbox);
  click({ target: { closest: () => ({}) }, preventDefault() { prevented = true; } });
  assert.ok(prevented && focused && scrolled, 'skip must focus and scroll without changing the fragment');
  assert.match(appSource, /<main id="main-content" tabindex="-1" class="landing-main"/);
  assert.match(appSource, /<main id="main-content" tabindex="-1" class="workspace-main"/);
  for (const page of ['report', 'interactions', 'contact-map', 'landing']) {
    let restored;
    const routeContext = {
      window: { location: { hash: '#main-content' } },
      state: { activePage: page }, lastRouteHash: '#/workspace/' + page,
      restoreRouteHash(hash) { restored = hash; }
    };
    vm.runInNewContext(appSource.slice(appSource.indexOf('  function syncRoute()'), appSource.indexOf('  function openDesktopDrawer()')) + '\nsyncRoute();', routeContext);
    assert.equal(routeContext.state.activePage, page);
    assert.equal(restored, '#/workspace/' + page);
  }
}
console.log('skip-link-routing: ok');

// RNA Structure's default region is capped to what browser CPLfold can fold
// before the page derives anything from it: its first draw can be the only
// one (the Report has already loaded the page's data), and a scope change
// that brings a parked default region back keeps it a default. A region the
// user set is never capped.
{
  const sandbox = vm.createContext({
    console: console,
    document: { querySelector: function () { return null; }, documentElement: { dataset: {} } },
    getComputedStyle: function () { return { getPropertyValue: function () { return "#123456"; } }; },
    window: {}
  });
  ["support-kernels.js", "analysis-data.js", "comrades-analysis.js", "analysis-pages.js"].forEach(function (file) {
    vm.runInContext(fs.readFileSync(path.join(repository, "web", file), "utf8"), sandbox, { filename: file });
  });
  sandbox.window.Hyb2Data.defaultRegionState = summary => ({ rna: summary.rnaNames[0], start: 1, end: 201 });
  const pages = sandbox.window.Hyb2Pages;
  const structurePage = function (structure) {
    return {
      summary: { rnaNames: ["A"] }, records: [], datasets: [], reference: { mapping: { A: "A" } },
      view: { structureEvidence: { guided: true, rnas: ["A"],
        records: [{ id: "near", index: 0, rnaOne: "A", rnaOneStart: 5, rnaOneEnd: 12, rnaTwo: "A", rnaTwoStart: 40, rnaTwoEnd: 47 },
          { id: "far", index: 1, rnaOne: "A", rnaOneStart: 20, rnaOneEnd: 27, rnaTwo: "A", rnaTwoStart: 150, rnaTwoEnd: 157 }],
        fasta: { mapping: { A: "A" }, sequences: [{ id: "A", sequence: "GGGAAACCCU".repeat(30) }] } } },
      structure: Object.assign({ engine: "cplfold", cplfoldMode: "single", cplfoldEvidence: "hyb-blocks", source: "reference", rna: "A", start: 1, end: 201,
        status: "idle", result: null, viewMode: "folded" }, structure)
    };
  };
  const untouched = structurePage({ defaultRegionEnd: 201 });
  const firstDraw = pages.renderStructure(untouched);
  assert.equal(untouched.structure.end, 75, "an untouched default region is capped at the 75 nt browser baseline");
  // the setup line prints a HYB-guided range as the sequence-only one below: en dash
  assert.match(firstDraw, /A:1–75 · 75 nt/, "the first draw of RNA Structure already shows the capped default region");
  assert.doesNotMatch(firstDraw, /201 nt/, "the first draw must not describe the uncapped default region");
  assert.doesNotMatch(firstDraw, /data-feature-action="predict-structure"[^>]* disabled/, "the capped default region can be predicted from the first draw");
  const chosen = structurePage({});
  assert.match(pages.renderStructure(chosen), /A:1–201 · 201 nt/, "a region the user set is drawn as set");
  assert.equal(chosen.structure.end, 201, "a region the user set is not capped");

  const scopeStart = appSource.indexOf("  const SCOPE_PARKED_KEYS");
  const scopeEnd = appSource.indexOf("  // \"All merged\" or one condition's group", scopeStart);
  assert.ok(scopeStart >= 0 && scopeEnd > scopeStart, "app.js holds carryScopeSettings");
  vm.runInContext(appSource.slice(scopeStart, scopeEnd), sandbox, { filename: "app.js (scope settings)" });
  const switchScope = function (structure, rnas) {
    sandbox.state.summary = { rnaNames: rnas };
    sandbox.carryScopeSettings({}, rnas);
    return JSON.parse(JSON.stringify([structure.rna, structure.start, structure.end, structure.defaultRegionEnd === undefined ? null : structure.defaultRegionEnd]));
  };
  // never opened RNA Structure: the default region is still uncapped when its RNA leaves the scope
  sandbox.state = { structure: structurePage({ defaultRegionEnd: 201 }).structure };
  assert.deepEqual(switchScope(sandbox.state.structure, ["B"]), ["B", 1, 75, 201], "a scope without the RNA gets a capped default region");
  assert.deepEqual(switchScope(sandbox.state.structure, ["A", "B"]), ["A", 1, 75, 201], "a parked default region comes back capped and still a default");
  sandbox.state = { structure: structurePage({ start: 10, end: 190 }).structure };
  switchScope(sandbox.state.structure, ["B"]);
  assert.deepEqual(switchScope(sandbox.state.structure, ["A", "B"]), ["A", 10, 190, null], "a parked region the user set comes back as set");

  // The untouched default setup is runnable: when its default region holds no
  // eligible HYB row, its default Evidence (guided, CPLfold) becomes Sequence
  // only (ViennaRNA MFE), the setup says so and offers the way back. A region
  // or Evidence the user chose keeps the disabled Predict and its reason.
  const sync = pages.syncDefaultStructureEvidence;
  assert.equal(typeof sync, "function", "analysis-pages.js exports syncDefaultStructureEvidence");
  const steps = function (page) {
    const value = sandbox.window.Hyb2Data.structureSteps(page.structure);
    return [value.evidence, value.regions, value.algorithm];
  };
  const farOnly = function (structure) {
    const page = structurePage(structure);
    page.view.structureEvidence.records = page.view.structureEvidence.records.filter(function (record) { return record.id === "far"; });
    return page;
  };
  // what page-data.js loads for the setup now set
  const reload = function (page) {
    const form = page.structure;
    page.view.structureEvidence.guided = form.engine === "iris" ||
      (form.engine === "cplfold" ? form.cplfoldEvidence === "hyb-blocks" : form.constraintMode === "hyb-guided");
  };
  const disabledPredict = /data-feature-action="predict-structure"[^>]* disabled/;
  const fallbackNote = /class="notice structure-evidence-fallback"[^>]*>.*No HYB row lies fully inside the default region \(1–75\).*data-feature-action="structure-use-hyb-evidence"/;

  const supported = structurePage({ defaultRegionEnd: 201 });
  assert.equal(sync(supported), false, "a default region that holds HYB rows keeps the HYB evidence");
  assert.deepEqual(steps(supported), ["guided", "one", "cplfold"]);
  assert.doesNotMatch(pages.renderStructure(supported), /structure-evidence-fallback/);

  const empty = farOnly({ defaultRegionEnd: 201 });
  assert.equal(sync(empty), true, "a default region without HYB rows changes the evidence");
  assert.deepEqual([empty.structure.end, empty.structure.engine, !!empty.structure.evidenceFallback, !!empty.structure.evidenceChosen], [75, "viennarna", true, false],
    "the capped default region falls back to sequence only, as a default");
  assert.deepEqual(steps(empty), ["sequence", "one", "vienna"], "the fallback is Sequence only: ViennaRNA MFE, not sequence-only CPLfold");
  reload(empty);
  assert.equal(sync(empty), false, "the fallback is stable");
  const fallbackDraw = pages.renderStructure(empty);
  assert.match(fallbackDraw, /ViennaRNA MFE · A:1–75 · 75 nt · sequence only/, "the setup line names the sequence-only fold");
  assert.match(fallbackDraw, fallbackNote, "the setup says why it is sequence only and offers the way back");
  assert.match(fallbackDraw, /data-key="stepEvidence"[^>]*>(?:(?!<\/select>).)*value="sequence" selected/, "the Evidence step shows Sequence only");
  assert.doesNotMatch(fallbackDraw, disabledPredict, "the untouched default setup can be predicted");

  // the region is edited (analysis-ui.js clears defaultRegionEnd): the HYB default is back
  delete empty.structure.defaultRegionEnd;
  empty.structure.end = 60;
  assert.equal(sync(empty), true, "a region the user set brings the default evidence back");
  assert.deepEqual([empty.structure.cplfoldEvidence, empty.structure.evidenceFallback, !!empty.structure.evidenceChosen], ["hyb-blocks", undefined, false]);
  assert.deepEqual(steps(empty), ["guided", "one", "cplfold"]);
  reload(empty);
  assert.equal(sync(empty), false, "a region the user set is never given the fallback");
  const userRegionDraw = pages.renderStructure(empty);
  assert.match(userRegionDraw, disabledPredict, "a user-set region without HYB rows keeps Predict disabled");
  assert.match(userRegionDraw, /Cannot run yet: No forward-strand HYB rows are fully contained/, "and says why");
  assert.doesNotMatch(userRegionDraw, /structure-evidence-fallback/);

  // the Evidence step is set by hand: from then on it is the user's
  const picked = farOnly({ defaultRegionEnd: 201 });
  sync(picked);
  reload(picked);
  sandbox.window.Hyb2Data.setStructureSteps(picked.structure, { evidence: "guided" });
  reload(picked);
  assert.equal(sync(picked), false, "Evidence the user picked is not changed back");
  assert.deepEqual([picked.structure.cplfoldEvidence, picked.structure.evidenceChosen, picked.structure.evidenceFallback], ["hyb-blocks", true, undefined]);
  assert.deepEqual(steps(picked), ["guided", "one", "cplfold"]);
  assert.match(pages.renderStructure(picked), disabledPredict, "a picked HYB evidence without rows keeps Predict disabled");
  // a form saved before the steps with sequence-only CPLfold opens as ViennaRNA MFE
  const sequenceOnly = farOnly({ defaultRegionEnd: 201, cplfoldEvidence: "none" });
  reload(sequenceOnly);
  assert.equal(sync(sequenceOnly), false);
  assert.doesNotMatch(pages.renderStructure(sequenceOnly), /structure-evidence-fallback/, "sequence only the user picked carries no fallback note");
  assert.deepEqual(steps(sequenceOnly), ["sequence", "one", "vienna"]);
  const oneDataset = farOnly({ defaultRegionEnd: 201, evidenceDatasets: "d2" });
  assert.equal(sync(oneDataset), false, "a HYB evidence dataset the user picked is not replaced by sequence only");
  assert.equal(oneDataset.structure.cplfoldEvidence, "hyb-blocks");
  assert.deepEqual(steps(oneDataset), ["guided", "one", "cplfold"]);
  // two regions are not a default setup to fall back
  const twoRegions = farOnly({ defaultRegionEnd: 201, cplfoldMode: "cofold", secondRna: "A", secondStart: 140, secondEnd: 170 });
  assert.equal(sync(twoRegions), false, "only the default one-region CPLfold setup falls back");
  assert.deepEqual(steps(twoRegions), ["guided", "two", "cplcofold"]);

  // a result on screen is not touched; the fallback follows a new default region
  const folded = farOnly({ defaultRegionEnd: 201 });
  sync(folded);
  reload(folded);
  folded.structure.rna = "B";
  folded.structure.result = { sequence: "GGGAAACCC" };
  assert.equal(sync(folded), false, "a setup that holds a result is left as it ran");
  assert.deepEqual(steps(folded), ["sequence", "one", "vienna"]);
  folded.structure.result = null;
  assert.equal(sync(folded), true, "another default region is checked again from the HYB default");
  assert.equal(folded.structure.cplfoldEvidence, "hyb-blocks");
  assert.deepEqual(steps(folded), ["guided", "one", "cplfold"]);

  assert.match(appSource, /let pendingData = requestPageData\(\);[\s\S]{0,400}if \(!pendingData && \(state\.activePage === "structure" \|\| state\.activePage === "report"\)[\s\S]{0,200}syncDefaultStructureEvidence\(state\)\) \{\s*pendingData = requestPageData\(\);/,
    "app.js settles the default evidence on current data, on RNA Structure and on the Report that shows the same setup, and then loads what the new mode needs");
  assert.match(analysisPagesSource, /Sequence only: no HYB evidence guided this fold\./, "a CPLfold result without HYB evidence is labelled sequence only");
}
console.log('structure-default-region-cap: ok');

// D5: switching default regions to two local regions (CPLcofold) keeps their
// combined length within the CPLfold length gate, and region 2 is region 1's
// HYB partner window; regions the user set are left alone
{
  const sandbox = vm.createContext({ Intl, Number, String, Boolean, Object, Array, Math, RegExp, Set, Map, Uint8Array, Float64Array, window: {} });
  vm.runInContext(engineCatalogSource, sandbox);
  vm.runInContext(fs.readFileSync(path.join(repository, "web", "analysis-data.js"), "utf8"), sandbox, { filename: "analysis-data.js" });
  vm.runInContext(fs.readFileSync(path.join(repository, "web", "analysis-ui.js"), "utf8"), sandbox, { filename: "analysis-ui.js" });
  sandbox.window.Hyb2Structure = {
    validateLength: function (length) { return length > 75 ? "above the 75 nt baseline" : ""; },
    reset: function () {}
  };
  const rec = function (a, b, c, d) {
    return { rnaOne: "A", rnaOneStart: a, rnaOneEnd: b, rnaTwo: "A", rnaTwoStart: c, rnaTwoEnd: d, supportCount: 1 };
  };
  const setup = function (extra) {
    return {
      summary: { rnaNames: ["A"] },
      records: [rec(5, 20, 5000, 5020), rec(8, 22, 5005, 5025), rec(60, 70, 9000, 9010)],
      structure: Object.assign({ engine: "cplfold", cplfoldMode: "single", source: "reference", rna: "A", start: 1, end: 75,
        defaultRegionEnd: 201, secondRna: "A", secondStart: 10607, secondEnd: 10807, workflow: "custom", cplfoldEnergyModel: "DP09" }, extra || {})
    };
  };
  const change = function (state, key, value) {
    sandbox.window.Hyb2UI.handleChange(state, { dataset: { feature: "structure-control", key: key }, value: value, type: "select-one" }, { render: function () {}, showToast: function () {} });
  };
  const fitted = setup();
  change(fitted, "stepRegions", "two");
  const s = fitted.structure;
  assert.deepEqual([s.engine, s.cplfoldMode, s.evidenceLayout], ["cplfold", "cofold", "paired"], "two guided regions default to CPLcofold");
  const total = (s.end - s.start + 1) + (s.secondEnd - s.secondStart + 1);
  assert.ok(total <= 75, "default CPLcofold regions fit the 75 nt gate (" + total + " nt)");
  assert.deepEqual([s.start, s.end], [1, 38], "region 1 keeps its start and half the length");
  assert.ok(s.secondStart <= 5000 && s.secondEnd >= 5025 && s.secondRna === "A", "region 2 is the partner window with HYB rows");
  // another algorithm for the same two regions keeps them
  const fittedRegions = [s.start, s.end, s.secondRna, s.secondStart, s.secondEnd].join("|");
  change(fitted, "stepAlgorithm", "comrades");
  assert.deepEqual([s.engine, s.constraintMode, s.evidenceLayout], ["viennarna", "hyb-guided", "paired"], "COMRADES on two regions is its spacer layout");
  assert.equal([s.start, s.end, s.secondRna, s.secondStart, s.secondEnd].join("|"), fittedRegions, "COMRADES folds the same two regions");
  change(fitted, "stepAlgorithm", "cplcofold");
  assert.equal([s.start, s.end, s.secondRna, s.secondStart, s.secondEnd].join("|"), fittedRegions);
  change(fitted, "stepRegions", "one");
  assert.deepEqual([fitted.structure.start, fitted.structure.end], [1, 75], "back to one region restores the default region 1");
  // no row joins region 1 to a short window: both regions move to the rows
  const far = setup();
  far.records = [rec(5, 60, 5000, 5060), rec(300, 320, 900, 925), rec(302, 318, 905, 920)];
  change(far, "stepRegions", "two");
  const f = far.structure;
  assert.ok((f.end - f.start + 1) + (f.secondEnd - f.secondStart + 1) <= 75, "the moved regions fit the gate");
  assert.ok(f.start <= 300 && f.end >= 320 && f.secondStart <= 900 && f.secondEnd >= 925, "both regions hold the short HYB rows: " + [f.start, f.end, f.secondStart, f.secondEnd]);
  const userSet = setup({ secondRegionEdited: true });
  change(userSet, "stepRegions", "two");
  assert.deepEqual([userSet.structure.end, userSet.structure.secondStart, userSet.structure.secondEnd], [75, 10607, 10807],
    "a region 2 the user set is not moved");
  console.log("structure-default-cofold-regions: ok");
}
console.log('structure-default-evidence-fallback: ok');

// Downloads: the blob URL outlives click() so Safari and Firefox can finish a
// large download, and names built from FASTA IDs are made safe first.
// Fingerprints: large files (or any file without WebCrypto) are hashed in
// slices, never read whole.
{
  const between = function (startText, endText) {
    const start = appSource.indexOf(startText);
    const end = appSource.indexOf(endText, start);
    assert.ok(start >= 0 && end > start, "app.js holds " + startText);
    return appSource.slice(start, end);
  };
  const downloadSource = between("  function downloadBlob(fileName, blob) {", "  // The toast is part of the rendered markup");
  const digestSource = between("  const DIGEST_WHOLE_FILE_BYTES", "  function clearSession() {");
  assert.match(digestSource, /window\.crypto\.subtle && size <= DIGEST_WHOLE_FILE_BYTES/, "only files up to the ceiling go to WebCrypto whole");
  const timers = [];
  const revoked = [];
  const clicked = [];
  const sandbox = vm.createContext({
    URL: { createObjectURL: function () { return "blob:" + (clicked.length + 1); }, revokeObjectURL: function (url) { revoked.push(url); } },
    document: { body: { appendChild: function () {} }, createElement: function () {
      return { click: function () { clicked.push(this.download); }, remove: function () {} };
    } },
    window: { setTimeout: function (fn, ms) { timers.push({ fn: fn, ms: ms }); }, crypto: null }
  });
  vm.runInContext(fs.readFileSync(path.join(repository, "web", "analysis-data.js"), "utf8"), sandbox, { filename: "analysis-data.js" });
  vm.runInContext(downloadSource + digestSource + "\nthis.downloadBlob = downloadBlob; this.digestFile = digestFile;", sandbox, { filename: "app.js (download, digest)" });
  sandbox.downloadBlob("sp|P1|ZIKV:1-20.fasta", {});
  assert.deepEqual(clicked, ["sp_P1_ZIKV_1-20.fasta"], "the browser download name is sanitised");
  assert.deepEqual(revoked, [], "the blob URL is not revoked when click() returns");
  assert.ok(timers.length === 1 && timers[0].ms >= 30000, "the blob URL lives at least 30 s");
  timers[0].fn();
  assert.deepEqual(revoked, ["blob:1"]);

  const crypto = require("node:crypto");
  const bytes = crypto.randomBytes(17 * 1024 * 1024 + 17);
  const slices = [];
  const sliced = {
    size: bytes.length,
    arrayBuffer: function () { throw new Error("the file must not be read whole"); },
    slice: function (start, end) {
      slices.push(end - start);
      return { arrayBuffer: async function () { return bytes.buffer.slice(bytes.byteOffset + start, bytes.byteOffset + end); } };
    }
  };
  sandbox.digestFile(sliced).then(function (hash) {
    assert.equal(hash, crypto.createHash("sha256").update(bytes).digest("hex"), "the sliced SHA-256 matches node:crypto");
    assert.ok(slices.length === 3 && slices.every(function (size) { return size <= 8 * 1024 * 1024; }), "the file is read in 8 MB slices");
    console.log("download-and-digest: ok");
  }).catch(function (error) {
    console.error(error);
    process.exit(1);
  });
}

// Fitting two default cofold regions to the length limit only ever shortens
// region 2: a short region 2 (B:1-101 of a 120 nt RNA) must not grow past
// its RNA's end when no HYB row joins the regions.
{
  const W = path.join(repository, "web");
  const ctx = vm.createContext({ window: {}, self: {}, console: console });
  vm.runInContext(fs.readFileSync(path.join(W, "analysis-data.js"), "utf8"), ctx);
  const src = fs.readFileSync(path.join(W, "analysis-ui.js"), "utf8");
  const cut = function (name) {
    const start = src.indexOf("  function " + name + "(");
    assert.ok(start >= 0, name + " is in analysis-ui.js");
    return src.slice(start, src.indexOf("\n  }\n", start) + 4);
  };
  ctx.window.Hyb2Structure = { validateLength: function (n) { return n > 600 ? "too long" : ""; } };
  const fit = vm.runInContext("(function(){" + cut("foldableCplfoldLength") + cut("fitDefaultCofoldRegions") +
    ";return fitDefaultCofoldRegions;})()", ctx);
  const state = { records: [], structure: { engine: "cplfold", cplfoldMode: "cofold", source: "reference", defaultRegionEnd: 1000,
    rna: "A", start: 1, end: 1000, secondRna: "B", secondStart: 1, secondEnd: 101, workflow: "custom" } };
  fit(state);
  assert.equal(state.structure.end, 300, "region 1 is cut to half the limit");
  assert.equal(state.structure.secondEnd, 101, "region 2 keeps its shorter end");
  console.log("cofold-region-fit: ok");
}
