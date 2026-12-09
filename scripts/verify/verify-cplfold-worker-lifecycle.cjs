"use strict";

// Structure controller: one long-lived browser CPLfold worker (Pyodide loads
// once) and the capacity timeout starting after the runtime is ready.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const repository = path.resolve(__dirname, "..", "..");
const workers = [];
function FakeWorker(url, options) {
  this.url = url;
  this.options = options || null;
  this.messages = [];
  this.terminated = false;
  workers.push(this);
}
FakeWorker.prototype.postMessage = function (message) { this.messages.push(message); };
FakeWorker.prototype.terminate = function () { this.terminated = true; };

const timers = [];
const window = {
  setTimeout: function (callback, ms) { timers.push({ callback: callback, ms: ms, cleared: false }); return timers.length; },
  clearTimeout: function (id) { if (timers[id - 1]) timers[id - 1].cleared = true; },
  Hyb2Pages: {
    getStructureSequence: function (state) {
      return { sequence: state.sequence, label: "test", assembly: state.assembly, sourceSegments: null, evidenceDatasets: [], evidenceDatasetIds: [] };
    }
  }
};
const context = vm.createContext({ Worker: FakeWorker, window: window, Promise: Promise });
vm.runInContext(fs.readFileSync(path.join(repository, "web", "support-kernels.js"), "utf8"), context);
vm.runInContext(fs.readFileSync(path.join(repository, "web", "structure-controller.js"), "utf8"), context, { filename: "structure-controller.js" });
const S = window.Hyb2Structure;

function cplfoldState() {
  return {
    sequence: "GGCGCGGCACCGUCCGCGGAACAAACGG",
    structureWorker: null,
    structure: {
      engine: "cplfold", cplfoldEvidence: "none", cplfoldBeam: "20", cplfoldMaxPhase1: "3",
      cplfoldEnergyDelta: "5", cplfoldEnergyModel: "DP09", cplfoldAlpha: "0.5", cplfoldBeta: "0",
      status: "idle", runId: 0, result: null
    }
  };
}
const toasts = [];
const api = { render: function () {}, showToast: function (message) { toasts.push(message); } };
const complete = { type: "complete", result: { engine: "CPLfold", sequence: "GGCGCGGCACCGUCCGCGGAACAAACGG", dotBracket: "............................", pairs: [], candidates: [] } };

// Predictions and capacity probes share one worker; finishing does not terminate it.
const state = cplfoldState();
assert.equal(S.predict(state, api), true);
assert.equal(workers.length, 1);
const first = workers[0];
assert.equal(first.messages.at(-1).type, "cplfold");
first.onmessage({ data: complete });
assert.equal(state.structure.status, "complete");
assert.equal(first.terminated, false, "a finished prediction keeps the CPLfold runtime");
assert.equal(state.structure.result.runId, state.structure.runId, "results carry their run id for the drawing session");
assert.equal(S.predict(state, api), true);
assert.equal(workers.length, 1, "a second prediction reuses the loaded worker");
first.onmessage({ data: complete });

// The 60 s probe budget starts when the worker reports its runtime ready.
assert.equal(S.probeCplfoldCapacity(state, api), true);
assert.equal(workers.length, 1, "the capacity probe reuses the loaded worker");
assert.equal(first.messages.at(-1).type, "cplfold-capacity");
assert.equal(timers.length, 0, "no timeout runs while Pyodide and NumPy load");
first.onmessage({ data: { type: "progress", percent: 5, stage: "Loading", phase: "runtime" } });
assert.equal(timers.length, 0);
first.onmessage({ data: { type: "runtime-ready", operation: "capacity", runtimeLoadMs: 70000 } });
assert.equal(timers.length, 1);
assert.equal(timers[0].ms, 60000);
first.onmessage({ data: { type: "capacity-complete", sample: { length: 75, foldElapsedMs: 2000, elapsedMs: 2100 }, elapsedMs: 2100, runtimeLoadMs: 70000 } });
assert.equal(timers[0].cleared, true);
assert.equal(state.structure.cplfoldCapacity.status, "ready");
assert.equal(state.structure.cplfoldCapacity.elapsedMs, 2100, "elapsedMs excludes the runtime load");
assert.equal(first.terminated, false);

// A timed-out probe cannot be interrupted inside Pyodide: the worker is replaced.
assert.equal(S.probeCplfoldCapacity(state, api), true);
first.onmessage({ data: { type: "runtime-ready", operation: "capacity", runtimeLoadMs: 0 } });
timers.at(-1).callback();
assert.equal(first.terminated, true);
assert.equal(state.structure.cplfoldCapacity.status, "error");
assert.equal(S.predict(state, api), true);
assert.equal(workers.length, 2, "the next request starts a fresh worker");
const second = workers[1];

// Cancel terminates the running worker; errors do too.
S.cancel(state);
assert.equal(second.terminated, true);
assert.equal(S.predict(state, api), true);
const third = workers[2];
third.onmessage({ data: { type: "error", message: "boom" } });
assert.equal(third.terminated, true);
assert.equal(state.structure.status, "error");
assert.equal(S.predict(state, api), true);
assert.equal(workers.length, 4);
workers[3].onerror();
assert.equal(workers[3].terminated, true);

// Bonus-matrix exports reuse the same worker.
assert.equal(S.predict(state, api), true);
const fifth = workers[4];
fifth.onmessage({ data: complete });
const prepared = { sequence: state.sequence, assembly: { evidenceArms: [{ oneStart: 3, oneEnd: 8, twoStart: 20, twoEnd: 25 }] } };
const prediction = state.structure.result;
let exported = null;
assert.equal(S.downloadCplfoldBonusMatrix(state, api, prepared, function (result) { exported = result; }), true);
assert.equal(workers.length, 5);
assert.equal(fifth.messages.at(-1).type, "cplfold-bonus-matrix");
const matrixRequests = fifth.messages.length;
assert.equal(S.downloadCplfoldBonusMatrix(state, api, prepared), false, "a second export cannot replace an active request");
assert.equal(fifth.messages.length, matrixRequests);
fifth.onmessage({ data: { type: "bonus-matrix-complete", result: { ok: true } } });
fifth.onmessage({ data: { type: "bonus-matrix-complete", result: { stale: true } } });
assert.deepEqual(exported, { ok: true }, "completion releases the request; late replies cannot download again");
assert.equal(state.structure.result, prediction);
assert.equal(state.structure.status, "complete");
assert.equal(state.structureWorker, null);
assert.equal(fifth.terminated, false);

// A guided result publishes at once: the fold's own RNAduplex counts score and
// colour it, so no second worker scores it afterwards.
const guided = cplfoldState();
guided.structure.cplfoldEvidence = "hyb-blocks";
guided.assembly = prepared.assembly;
assert.equal(S.predict(guided, api), true);
assert.equal(fifth.messages.at(-1).supportKernel, "duplex");
const counted = { pairs: [], comradesPairCounts: [], comradesScore: 0 };
fifth.onmessage({ data: { type: "complete", result: { ...complete.result, ...counted, candidates: [counted],
  evidence: { supportKernel: "duplex", source: "hyb-block-intervals" } } } });
assert.equal(guided.structure.status, "complete");
assert.equal(guided.structureWorker, null);
assert.equal(workers.length, 5, "no scoring worker");

// Workspace teardown releases an idle runtime, unlike ordinary cancellation.
S.cancel(state);
assert.equal(fifth.terminated, false);
S.terminate(state);
assert.equal(fifth.terminated, true, "unmount must release the idle Pyodide worker");
const remounted = cplfoldState();
assert.equal(S.predict(remounted, api), true);
const fresh = remounted.structureWorker;
assert.notEqual(fresh, fifth);
S.terminate(remounted);
assert.equal(fresh.terminated, true, "unmount must stop a running prediction's runtime");

process.stdout.write("cplfold-worker-lifecycle: ok\n");
