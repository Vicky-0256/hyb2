// The web Compare page's own code on .hyb files, for test_compare.py:
// parser.worker.js parseRecord, deseq-card.js collectArms, deseq.js binArms /
// countTable / compare, batch-tools.js topRegions / mapBatch / mapFiles and
// analysis-data.js's count table and names.table exports.
//
//   node web_compare_reference.js request.json   (prints JSON)
//
// request: {samples: [{id, label, fileName, condition: "A"|"B", path, rnaX, rnaY}],
//           labels: {A, B}, options: {minCount, radius, padjCutoff},
//           probability, topMaps: <desktop top_maps.json, optional>}
"use strict";
const fs = require("fs");
const path = require("path");
const vm = require("vm");

const web = path.resolve(__dirname, "..", "..", "..", "web");
globalThis.window = globalThis;
globalThis.self = globalThis;
for (const name of ["deseq.js", "deseq-card.js", "batch-tools.js", "analysis-data.js", "parser.worker.js"]) {
  vm.runInThisContext(fs.readFileSync(path.join(web, name), "utf8"), { filename: name });
}
const D = globalThis.Hyb2Deseq;

// parser.worker.js consumeLine on a whole file
function readArms(file) {
  const arms = { index: [], rnaOne: [], rnaTwo: [], oneStart: [], oneEnd: [], twoStart: [], twoEnd: [] };
  fs.readFileSync(file, "utf8").split(/\r?\n/).forEach(function (raw, k) {
    const line = k === 0 ? raw.replace(/^﻿/, "") : raw;
    if (!line.trim() || /^\s*#/.test(line)) {
      return;
    }
    const parsed = parseRecord(line, k + 1); // eslint-disable-line no-undef
    if (!parsed.ok) {
      return;
    }
    const r = parsed.record;
    arms.index.push(arms.index.length);
    arms.rnaOne.push(r.rnaOne); arms.rnaTwo.push(r.rnaTwo);
    arms.oneStart.push(r.rnaOneStart); arms.oneEnd.push(r.rnaOneEnd);
    arms.twoStart.push(r.rnaTwoStart); arms.twoEnd.push(r.rnaTwoEnd);
  });
  return arms;
}

const request = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
// Query regressions exercise the real import worker, Explore provider and
// Compare binning without requiring enough samples for a DESeq fit.
if (request.contactQueries || request.hybridQueries || request.viewpointQueries || request.pageQueries) {
  for (const name of ["ui-kit.js", "support-kernels.js", "comrades-analysis.js", "data-provider.js", "page-data.js", "analysis-pages.js", "analysis-ui.js"]) {
    vm.runInThisContext(fs.readFileSync(path.join(web, name), "utf8"), { filename: name });
  }
  (async function () {
    const provider = new window.Hyb2Provider.BrowserProvider({ data: window.Hyb2Data });
    const samples = request.samples || [{ id: "sample", path: request.path }];
    for (const sample of samples) {
      const parsed = await new Promise(function (resolve, reject) {
        self.postMessage = function (message) {
          if (message.type === "complete") { resolve(message); }
          if (message.type === "error") { reject(new Error(message.message)); }
        };
        self.onmessage({ data: { file: new File([fs.readFileSync(sample.path)], path.basename(sample.path)) } });
      });
      provider.addDataset({ id: sample.id, records: parsed.records, summary: parsed.summary });
    }
    if (request.reference) {
      const sequences = window.Hyb2Data.parseFasta(fs.readFileSync(request.reference, "utf8"));
      const names = (await provider.listDatasets()).flatMap(dataset => dataset.rnaNames);
      provider.setReference({ fileName: path.basename(request.reference), sequences,
        mapping: window.Hyb2Data.buildFastaMapping(names, sequences) });
    }
    if (request.contactBudget) window.Hyb2Data.setContactResourceBudget(request.contactBudget);
    const results = [];
    for (const query of request.contactQueries || []) {
      const bins = await provider.getContactBins("sample", query);
      const arms = window.Hyb2DeseqCard.collectArms(readArms(request.path), query);
      const compare = D.binArms(arms, query.binSize);
      results.push({ ready: bins.ready, reason: bins.reason, binSize: bins.binSize,
        total: bins.total, measure: bins.measure,
        records: Array.from(bins.records), support: Array.from(bins.support),
        recordsUsed: bins.recordsUsed, totalSupport: bins.totalSupport,
        explore: Array.from(bins.x, (x, i) => [x, bins.y[i], bins.count[i]]),
        compare: Array.from(compare.x, (x, i) => [x, compare.y[i], compare.count[i]]) });
    }
    for (const entry of request.hybridQueries || []) {
      results.push(await provider.queryHybrids(entry.selection, entry.query));
    }
    for (const query of request.viewpointQueries || []) {
      const summary = await provider.getSummary("sample");
      const context = { extent: summary.rnaExtents[query.rna], referenceLength: request.referenceLength };
      const range = window.Hyb2Data.viewpointRange(query, context);
      const arms = range ? await provider.getArms("sample", Object.assign({}, query, range)) : null;
      results.push(window.Hyb2Data.viewpointResultsFromRecords(query, window.Hyb2Provider.armsToRecords(arms), context));
    }
    for (const entry of request.pageQueries || []) {
      const state = {};
      const controller = window.Hyb2PageData.createController({ state, initialiseOnSelection: true });
      controller.setProvider(provider);
      try {
        await controller.setSelection(entry.selection || "sample");
        state[entry.kind] = Object.assign({}, state[entry.kind], entry.query, { results: null });
        for (let round = 0; round < 8; round++) {
          const pending = controller.ensure(entry.kind === "contact" ? "contact-map" : entry.kind);
          if (!pending) break;
          await pending;
          if (round === 7) throw new Error("page did not settle");
        }
        if (entry.exportActions) {
          const files = {};
          for (const action of entry.exportActions) {
            const handled = window.Hyb2UI.handleAction(state, { dataset: { featureAction: action } }, {
              download: function (name, text) { files[name] = text; },
              showToast: function () {}
            });
            if (!handled) throw new Error("export action not handled: " + action);
          }
          // the page's parameters as the web report records them (Hyb2UI.contactParameters, ...)
          if (entry.parameters) files["parameters.json"] = JSON.stringify(window.Hyb2UI[entry.parameters](state));
          results.push(files);
          continue;
        }
        const result = state[entry.kind].results;
        results.push(entry.kind === "viewpoint"
          ? { ...result, tsv: window.Hyb2Data.viewpointToTsv(result) } : result);
      } finally {
        controller.destroy();
      }
    }
    process.stdout.write(JSON.stringify(results));
  }()).catch(function (error) { console.error(error); process.exitCode = 1; });
} else {
const out = {};
const samples = request.samples.map(function (s) {
  const all = readArms(s.path);
  const arms = globalThis.Hyb2DeseqCard.collectArms(all, s);
  return Object.assign({}, s, { arms: arms, cells: D.binArms(arms, 10),
    librarySize: globalThis.Hyb2DeseqCard.librarySize(all, s.rnaX) });
});
out.records = samples.map(function (s) { return s.arms.length / 4; });
out.cells = samples.map(function (s) {
  return Array.from(s.cells.x, function (x, i) { return [x, s.cells.y[i], s.cells.count[i]]; });
});

// the exports, from the web's own writers over the DESeq2 count table
const table = D.countTable(samples.map(function (s) { return s.cells; }));
const comparison = {
  conditionALabel: request.labels.A, conditionBLabel: request.labels.B,
  datasets: samples.map(function (s) { return { id: s.id, condition: s.condition, fileName: s.fileName }; })
};
const cells = [];
// deseq.js keys: xBin * 2^25 + yBin
for (let i = 0; i < table.n; i += 1) {
  const xb = Math.floor(table.key[i] / 33554432);
  const datasets = [];
  samples.forEach(function (s, j) {
    if (table.table[i * table.m + j]) {
      datasets.push({ id: s.id, rawValue: table.table[i * table.m + j] });
    }
  });
  cells.push({ x: xb * 10, y: (table.key[i] - xb * 33554432) * 10, datasets: datasets });
}
out.counts = window.Hyb2Data.comparisonCountMatrixToTsv(comparison, { ready: true, cells: cells });
out.names = window.Hyb2Data.comparisonLegacyNamesToTsv(comparison);

// the differential test, as the card runs it without a Worker
const result = D.compare(samples.map(function (s) { return { name: s.id, cells: s.cells }; }),
  samples.map(function (s) { return s.condition === "A"; }),
  Object.assign({ alpha: 0.01, binSize: 10, normalization: "hyb-target-rna",
    librarySizes: samples.map(function (s) { return s.librarySize; }) }, request.options));
out.summary = result.summary;
out.interactions = result.interactions;

// Top 10 local maps: the web's cells and cap from the .hyb files
const regions = globalThis.Hyb2Batch.topRegions(result.interactions);
const batch = globalThis.Hyb2Batch.mapBatch(samples.map(function (s) {
  return { id: s.id, label: s.label, condition: s.condition, rnaX: s.rnaX, rnaY: s.rnaY, arms: s.arms };
}), regions, null, request.probability);
out.maps = {
  regions: regions, quantile: batch.quantile, cap: batch.cap,
  panels: batch.panels.map(function (panel) { return panel.samples.map(function (s) { return s.cells; }); })
};

// the web's ZIP files from the desktop's top_maps.json (same cells, same order)
if (request.topMaps) {
  const t = request.topMaps;
  const histogram = new Map(t.histogram.map(function (entry) { return [entry[0], entry[1]]; }));
  const quantile = globalThis.Hyb2Batch.histogramQuantile(histogram, request.probability);
  const desktopBatch = {
    panels: t.regions.map(function (region, k) {
      return { region: region, samples: t.samples.map(function (s, j) {
        return { id: s.id, label: s.label, condition: s.condition, rnaX: s.rna_x, rnaY: s.rna_y, cells: t.panels[k][j] };
      }) };
    }),
    probability: request.probability, quantile: quantile, cap: Math.max(1, Math.ceil(quantile)), binSize: 10
  };
  out.files = globalThis.Hyb2Batch.mapFiles(desktopBatch, { labels: request.labels, datasets: [], summary: { parameters: {} } });
}
process.stdout.write(JSON.stringify(out));
}
