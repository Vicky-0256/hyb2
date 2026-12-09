"use strict";

/*
 * Exercise the browser Worker protocol against the generated Emscripten module
 * in Node's worker_threads runtime. This is intentionally separate from the
 * native-module smoke test: it proves that the site-level message boundary,
 * asset lookup, and result serialization all remain compatible.
 */

const assert = require("node:assert/strict");
const { Worker } = require("node:worker_threads");
const path = require("node:path");
const fs = require("node:fs");

const workerSource = path.resolve(__dirname, "..", "..", "web", "structure.worker.js");
const shimSource = `
  const { parentPort } = require("node:worker_threads");
  const fs = require("node:fs");
  const vm = require("node:vm");
  const { fileURLToPath, pathToFileURL } = require("node:url");
  const workerSource = ${JSON.stringify(workerSource)};

  global.self = global;
  global.self.location = { href: pathToFileURL(workerSource).href };
  global.self.postMessage = function (message) { parentPort.postMessage(message); };
  global.require = require;
  global.importScripts = function () {
    for (const url of arguments) {
      const filename = url.startsWith("file:") ? fileURLToPath(url) : url;
      vm.runInThisContext(fs.readFileSync(filename, "utf8"), { filename });
    }
  };

  vm.runInThisContext(fs.readFileSync(workerSource, "utf8"), { filename: workerSource });
  parentPort.on("message", function (data) { global.self.onmessage({ data }); });
`;

// cofoldWithVienna frees every allocated buffer when a later allocation fails.
function verifyCofoldAllocationCleanup() {
  const vm = require("node:vm");
  const sandbox = { URL, self: { location: { href: "file:///web/structure.worker.js" } } };
  vm.createContext(sandbox);
  sandbox.importScripts = url => vm.runInContext(fs.readFileSync(path.join(path.dirname(workerSource), path.basename(url)), "utf8"), sandbox);
  vm.runInContext(fs.readFileSync(workerSource, "utf8") + "\nself.cofoldWithVienna = cofoldWithVienna;", sandbox, { filename: workerSource });
  for (const failAt of [2, 3]) {
    let next = 0;
    const live = new Set();
    const engine = {
      lengthBytesUTF8: (value) => value.length,
      stringToUTF8: function () {},
      _malloc: function () { next += 1; if (next === failAt) return 0; live.add(next * 16); return next * 16; },
      _free: function (pointer) { assert.ok(live.delete(pointer), "freed an unallocated pointer"); }
    };
    assert.throws(() => sandbox.self.cofoldWithVienna(engine, "GGG", "CCC", 37, 3), /could not allocate/);
    assert.equal(live.size, 0, "allocation " + failAt + " failing must not leak earlier buffers");
  }
  process.stdout.write("structure-worker-cofold-allocation-cleanup: ok\n");
}

async function verifyFoldAlphabet() {
  const worker = new Worker(shimSource + '\nHyb2FoldText.alphabet = "ACG";', { eval: true });
  try {
    const response = await waitForTerminal(worker, [], {type: "fold", sequence: "GGGGtAAACCCC"});
    assert.equal(response.type, "error");
    assert.match(response.message, /unsupported symbols: U/);
  } finally {
    await worker.terminate();
  }
}

async function verifyFoldParameters(worker, hasEngine) {
  const request = {type: "fold", sequence: "G".repeat(12) + "A".repeat(14) + "C".repeat(12)};
  for (const [key, invalid, diagnostic] of [
    ["temperature", [101, -1, NaN, "37", null, false, undefined], /Folding temperature.*0 to 100/],
    ["minimumLoop", [13, -1, 3.5, "3", null, false, undefined], /Minimum hairpin loop.*0 to 12/]
  ]) {
    for (const value of invalid) {
      const messages = [];
      const reply = await waitForTerminal(worker, messages, {...request, [key]: value});
      const label = `${key}=${String(value)}`;
      assert.deepEqual(messages.map(message => message.type), ["error"], label);
      assert.match(reply.message, diagnostic, label);
    }
  }
  if (!hasEngine) return;
  for (const [parameters, expected] of [
    [{}, [37, 3]], [{temperature: 0, minimumLoop: 12}, [0, 12]],
    [{temperature: 100, minimumLoop: 0}, [100, 0]], [{temperature: 24.5}, [24.5, 3]]
  ]) {
    const reply = await waitForTerminal(worker, [], {...request, ...parameters});
    assert.equal(reply.type, "complete", reply.message);
    assert.deepEqual([reply.result.temperature, reply.result.minimumLoop], expected);
  }
}

async function verifyCatalogDefaults(hasEngine) {
  const worker = new Worker(shimSource + `
    Object.assign(Hyb2EngineParameters.vienna.defaults, {temperature: 26.5, minLoopSize: 4});`, {eval: true});
  try {
    const reply = await waitForTerminal(worker, [], {type: "fold", sequence: "GGGG" + "A".repeat(12) + "C".repeat(8)});
    if (!hasEngine) {
      assert.equal(reply.type, "error");
      assert.match(reply.message, /ViennaRNA WebAssembly assets are missing/);
      return;
    }
    assert.equal(reply.type, "complete", reply.message);
    assert.deepEqual([reply.result.temperature, reply.result.minimumLoop], [26.5, 4]);
  } finally {
    await worker.terminate();
  }
}

// Sequence only, two regions: the "cofold" request folds strands A and B as
// `RNAcofold --noconv --noPS` does. The structure and energies expected are
// that command's output (ViennaRNA 2.7.2) for these strands at 37 and 25 °C.
async function verifyRnacofold(worker) {
  const sequenceA = "GGGAGACUUCGGUCUCCAAUGCCAGUAC", sequenceB = "GUACUGGCAUUGGAAAGGCUUCGGCCUUUC";
  const expected = ".((((((....))))))(((((((((((&))))))))))).(((((((....)))))))";
  for (const [temperature, energy] of [[37, "-36.30"], [25, "-45.28"], [undefined, "-36.30"]]) {
    const request = { type: "cofold", sequenceA, sequenceB };
    if (temperature !== undefined) Object.assign(request, { temperature, minimumLoop: 3 }); // else the catalog defaults
    const reply = await waitForTerminal(worker, [], request);
    assert.equal(reply.type, "complete", reply.message);
    const result = reply.result;
    assert.deepEqual([result.engine, result.algorithm, result.engineVersion], ["ViennaRNA", "RNAcofold", "2.7.2"]);
    assert.equal(result.dotBracketWithBreak, expected);
    assert.equal(result.dotBracket, expected.replace("&", ""));
    assert.equal(result.energy.toFixed(2), energy);
    assert.deepEqual([result.sequence, result.displaySequence, result.cutpoint, result.strandLengths],
      [sequenceA + sequenceB, sequenceA + "&" + sequenceB, 28, [28, 30]]);
    assert.deepEqual([result.temperature, result.minimumLoop, result.constraintMode, result.constraintCount], [temperature ?? 37, 3, "none", 0]);
    // 11 pairs join the strands; a hairpin closes within each
    assert.deepEqual([result.pairs.length, result.intermolecularPairs, result.unpaired], [24, 11, 10]);
    for (const pair of result.pairs) {
      const strand = position => position <= 28 ? ["A", position] : ["B", position - 28];
      assert.deepEqual([pair.leftStrand, pair.leftStrandPosition], strand(pair.left));
      assert.deepEqual([pair.rightStrand, pair.rightStrandPosition], strand(pair.right));
      assert.equal(pair.intermolecular, pair.left <= 28 && pair.right > 28);
      assert.equal(pair.leftBase + pair.rightBase, result.sequence[pair.left - 1] + result.sequence[pair.right - 1]);
    }
  }
  for (const [request, issue] of [[{ sequenceA: "", sequenceB }, /two non-empty RNA strands/],
    [{ sequenceA, sequenceB: "GGN" }, /RNA B contains unsupported symbols: N/],
    [{ sequenceA: "G".repeat(1500), sequenceB: "C".repeat(1501) }, /up to 3000 nt in both strands/],
    [{ sequenceA, sequenceB, temperature: 200 }, /Folding temperature/]]) {
    const reply = await waitForTerminal(worker, [], { type: "cofold", ...request });
    assert.equal(reply.type, "error");
    assert.match(reply.message, issue);
  }
  process.stdout.write("structure-worker-rnacofold: ok\n");
}

async function main() {
  verifyCofoldAllocationCleanup();
  await verifyFoldAlphabet();
  const generatedAsset = path.resolve(__dirname, "..", "..", "web", "vendor", "viennarna", "vienna-rna.js");
  const hasEngine = fs.existsSync(generatedAsset);
  await verifyCatalogDefaults(hasEngine);
  const worker = new Worker(shimSource, { eval: true });
  const messages = [];

  try {
    await verifyFoldParameters(worker, hasEngine);
    if (!hasEngine) {
      const missing = await waitForTerminal(worker, [], {
        type: "fold",
        sequence: "GCGCUUCGCC",
        temperature: 37,
        minimumLoop: 3
      });
      assert.equal(missing.type, "error");
      assert.match(missing.message, /ViennaRNA WebAssembly assets are missing/);
      process.stdout.write("structure-worker-assets-missing: diagnostic ok\n");
      return;
    }

    const unconstrainedMessage = await waitForTerminal(worker, messages, {
      type: "fold",
      sequence: "GCGCUUCGCC",
      temperature: 37,
      minimumLoop: 3
    });
    assert.equal(unconstrainedMessage.type, "complete", unconstrainedMessage.message);
    const result = unconstrainedMessage.result;
    assert.equal(result.engine, "ViennaRNA");
    assert.equal(result.engineVersion, "2.7.2");
    assert.equal(Number.isFinite(result.energy), true);
    assert.equal(result.dotBracket.length, 10);
    assert.match(result.dotBracket, /^[.()]+$/);
    assert.equal(result.pairs.length * 2 + result.unpaired, 10);
    assert.equal(result.constraintMode, "none");
    assert.equal(result.constraintCount, 0);
    assert.deepEqual(result.constraints, []);
    assert.equal(hasPair(result, 4, 8), false,
      "The constrained integration pair should differ from the unconstrained MFE");

    const constrainedMessage = await waitForTerminal(worker, messages, {
      type: "fold",
      sequence: "GCGCUUCGCC",
      temperature: 37,
      minimumLoop: 3,
      constraints: [{ left: 3, right: 9 }, { left: 4, right: 8 }]
    });
    assert.equal(constrainedMessage.type, "complete", constrainedMessage.message);
    const constrained = constrainedMessage.result;
    assert.equal(Number.isFinite(constrained.energy), true);
    assert.equal(constrained.constraintMode, "hard-base-pairs");
    assert.equal(constrained.constraintCount, 2);
    assert.deepEqual(constrained.constraints, [{ left: 3, right: 9 }, { left: 4, right: 8 }]);
    assert.equal(hasPair(constrained, 3, 9), true,
      "Expected the Worker result to contain the first requested hard-constrained pair");
    assert.equal(hasPair(constrained, 4, 8), true,
      "Expected the Worker result to contain the second requested hard-constrained pair");

    const conflictingMessage = await waitForTerminal(worker, messages, {
      type: "fold",
      sequence: "GCGCUUCGCC",
      temperature: 37,
      minimumLoop: 3,
      constraints: [{ left: 3, right: 9 }, { left: 3, right: 10 }]
    });
    assert.equal(conflictingMessage.type, "error");
    assert.match(conflictingMessage.message, /reuses a nucleotide/);

    const crossingMessage = await waitForTerminal(worker, messages, {
      type: "fold",
      sequence: "GCGCUUCGCC",
      temperature: 37,
      minimumLoop: 3,
      constraints: [{ left: 1, right: 7 }, { left: 3, right: 9 }]
    });
    assert.equal(crossingMessage.type, "error");
    assert.match(crossingMessage.message, /must not cross/);

    await verifyRnacofold(worker);

    assert.ok(messages.some(function (message) { return message.type === "progress"; }));
    process.stdout.write("structure-worker-integration: ok\n");
  } finally {
    await worker.terminate();
  }
}

function hasPair(result, left, right) {
  return result.pairs.some(function (pair) {
    return pair.left === left && pair.right === right;
  });
}

function waitForTerminal(worker, messages, request, timeoutMs = 30000) {
  return new Promise(function (resolve, reject) {
    const timeout = setTimeout(function () {
      reject(new Error("Timed out waiting for the ViennaRNA structure worker result."));
    }, timeoutMs);

    function cleanup() {
      clearTimeout(timeout);
      worker.off("message", onMessage);
      worker.off("error", onError);
    }

    function onMessage(message) {
      messages.push(message);
      if (message.type === "error" || message.type === "complete") {
        cleanup();
        resolve(message);
      }
    }

    function onError(error) {
      cleanup();
      reject(error);
    }

    worker.on("message", onMessage);
    worker.on("error", onError);
    worker.postMessage(request);
  });
}

main().catch(function (error) {
  process.stderr.write((error && error.stack) || String(error));
  process.stderr.write("\n");
  process.exitCode = 1;
});
