/*
 * ViennaRNA MFE and RNAcofold worker (Sequence only, one region or two).
 *
 * The generated Emscripten module is deliberately loaded only inside this
 * worker. RNA sequence data and the dynamic-programming computation never
 * leave the browser tab or block the main rendering thread.
 */

"use strict";

const BUILD_QUERY = self.location && self.location.search ? self.location.search : "";
function withBuildQuery(href) {
  if (!BUILD_QUERY) return href;
  const url = new URL(href);
  if (!url.search) url.search = BUILD_QUERY;
  return url.href;
}

importScripts(withBuildQuery(new URL("./support-kernels.js", self.location.href).href));
const MAX_SEQUENCE_LENGTH = 3000;
const ENGINE_DIRECTORY = new URL("./vendor/viennarna/", self.location.href).href;
const ENGINE_GLUE_URL = withBuildQuery(new URL("vienna-rna.js", ENGINE_DIRECTORY).href);

let enginePromise = null;

self.onmessage = async function (event) {
  const message = event.data || {};

  try {
    if (message.type === "cofold") {
      await runCofold(message);
      return;
    }
    if (message.type !== "fold") {
      return;
    }

    const sequence = readViennaSequence(message.sequence);
    const { temperature, minimumLoop } = readViennaParameters(message, globalThis.Hyb2EngineParameters.vienna);
    const constraints = normaliseConstraints(message.constraints, sequence, minimumLoop);
    self.postMessage({ type: "progress", stage: "Loading ViennaRNA folding engine", percent: 7 });
    const engine = await getEngine();
    self.postMessage({
      type: "progress",
      stage: constraints.length ? "Preparing constrained thermodynamic MFE calculation" : "Preparing thermodynamic MFE calculation",
      percent: 28
    });

    /* Yield once so the progress state can paint before the synchronous C call. */
    await yieldToEventLoop();
    self.postMessage({ type: "progress", stage: "Calculating minimum-free-energy structure", percent: 45 });

    const startedAt = Date.now();
    const result = foldWithVienna(engine, sequence, temperature, minimumLoop, constraints);
    result.elapsedMs = Date.now() - startedAt;

    self.postMessage({ type: "progress", stage: "Preparing dot-bracket result", percent: 92 });
    self.postMessage({ type: "complete", result: result });
  } catch (error) {
    self.postMessage({
      type: "error",
      message: error && error.message ? error.message : "ViennaRNA WebAssembly could not finish the structure prediction."
    });
  }
};

async function getEngine() {
  if (!enginePromise) {
    enginePromise = initialiseEngine().catch(function (error) {
      enginePromise = null;
      throw error;
    });
  }
  return enginePromise;
}

async function initialiseEngine() {
  if (typeof WebAssembly !== "object") {
    throw new Error("This browser does not provide WebAssembly, which is required for ViennaRNA MFE folding.");
  }

  try {
    importScripts(ENGINE_GLUE_URL);
  } catch (error) {
    throw new Error("ViennaRNA WebAssembly assets are missing at " + ENGINE_GLUE_URL + ". Build the static site with scripts/build/build-vienna-wasm.sh or deploy through the Pages workflow.");
  }

  const factory = self.createHyb2Vienna;
  if (typeof factory !== "function") {
    throw new Error("The ViennaRNA WebAssembly loader did not expose the expected folding module.");
  }

  let module;
  try {
    module = await factory({
      locateFile: function (file) {
        return withBuildQuery(new URL(file, ENGINE_DIRECTORY).href);
      },
      print: function () {},
      printErr: function () {},
      noInitialRun: true
    });
  } catch (error) {
    throw new Error("ViennaRNA WebAssembly assets were found but could not initialise in this browser. Check the generated .wasm file and browser console.");
  }

  ["_hyb2_vienna_mfe", "_hyb2_vienna_mfe_constrained", "_hyb2_vienna_cofold", "_hyb2_vienna_version", "_malloc", "_free", "lengthBytesUTF8", "stringToUTF8", "UTF8ToString"].forEach(function (key) {
    if (typeof module[key] !== "function") {
      throw new Error("ViennaRNA WebAssembly is missing required folding API " + key + ".");
    }
  });

  return module;
}

// Sequence only, two regions: strands A and B folded together as
// `RNAcofold --noconv --noPS` does (the dimer MFE, with pairs within and
// between the strands). The result has CPLcofold's two-strand form: the
// compact A+B sequence and dot-bracket, the cutpoint after strand A, the
// "&" forms and each pair's strand positions.
async function runCofold(message) {
  const strands = [message.sequenceA, message.sequenceB].map(function (input, index) {
    const sequence = globalThis.Hyb2FoldText.readSequence(input, index ? "RNA B" : "RNA A");
    if (!sequence) {
      throw new Error("RNAcofold needs two non-empty RNA strands (RNA A and RNA B).");
    }
    return sequence;
  });
  const [sequenceA, sequenceB] = strands;
  const sequence = sequenceA + sequenceB;
  if (sequence.length > MAX_SEQUENCE_LENGTH) {
    throw new Error("ViennaRNA WebAssembly supports up to " + MAX_SEQUENCE_LENGTH + " nt in both strands together in HYB2 Web Lite.");
  }
  const { temperature, minimumLoop } = readViennaParameters(message, globalThis.Hyb2EngineParameters.vienna);
  postProgress("Loading ViennaRNA RNAcofold engine", 7);
  const engine = await getEngine();
  postProgress("Calculating the two-strand minimum-free-energy structure", 45);
  /* Yield once so the progress state can paint before the synchronous C call. */
  await yieldToEventLoop();

  const startedAt = Date.now();
  const folded = cofoldWithVienna(engine, sequenceA, sequenceB, temperature, minimumLoop);
  const cutpoint = sequenceA.length;
  const strandPosition = function (position) {
    return position <= cutpoint ? ["A", position] : ["B", position - cutpoint];
  };
  const pairs = folded.pairs.map(function (pair) {
    const [leftStrand, leftStrandPosition] = strandPosition(pair.left);
    const [rightStrand, rightStrandPosition] = strandPosition(pair.right);
    return Object.assign(pair, { leftStrand, leftStrandPosition, rightStrand, rightStrandPosition,
      intermolecular: pair.left <= cutpoint && pair.right > cutpoint });
  });
  const version = engine.UTF8ToString(engine._hyb2_vienna_version());
  self.postMessage({ type: "complete", result: {
    algorithm: "RNAcofold",
    model: "Turner 2004 nearest-neighbour energy parameters; minimum-free-energy structure of the two-strand dimer, as RNAcofold --noconv --noPS; non-pseudoknotted",
    engine: "ViennaRNA",
    engineVersion: version || "2.7.2",
    temperature: temperature,
    minimumLoop: minimumLoop,
    energy: folded.energy,
    energyUnit: "kcal/mol",
    sequence: sequence,
    displaySequence: sequenceA + "&" + sequenceB,
    cutpoint: cutpoint,
    strandLengths: [sequenceA.length, sequenceB.length],
    dotBracket: folded.dotBracket,
    dotBracketWithBreak: folded.dotBracket.slice(0, cutpoint) + "&" + folded.dotBracket.slice(cutpoint),
    pairs: pairs,
    intermolecularPairs: pairs.filter(function (pair) { return pair.intermolecular; }).length,
    unpaired: sequence.length - pairs.length * 2,
    constraintMode: "none",
    constraintCount: 0,
    constraints: [],
    elapsedMs: Date.now() - startedAt
  } });
}

function cofoldWithVienna(engine, sequenceOne, sequenceTwo, temperature, minimumLoop) {
  // Every buffer is freed in finally, so a failed later allocation does not
  // leak the earlier ones.
  let onePointer = 0;
  let twoPointer = 0;
  let structurePointer = 0;
  try {
    onePointer = allocateString(engine, sequenceOne);
    twoPointer = allocateString(engine, sequenceTwo);
    const structureBytes = sequenceOne.length + sequenceTwo.length + 1;
    structurePointer = engine._malloc(structureBytes);
    if (!structurePointer) {
      throw new Error("ViennaRNA WebAssembly could not allocate enough memory for RNAcofold.");
    }
    const energy = engine._hyb2_vienna_cofold(
      onePointer,
      twoPointer,
      temperature,
      minimumLoop,
      structurePointer,
      structureBytes
    );
    const dotBracket = engine.UTF8ToString(structurePointer);
    const combined = sequenceOne + sequenceTwo;
    if (!Number.isFinite(energy) || dotBracket.length !== combined.length || !/^[.()]+$/.test(dotBracket)) {
      throw new Error("ViennaRNA RNAcofold returned an invalid two-strand structure.");
    }
    return {
      energy: Number(energy),
      dotBracket: dotBracket,
      pairs: dotBracketPairs(combined, dotBracket)
    };
  } finally {
    if (structurePointer) engine._free(structurePointer);
    if (twoPointer) engine._free(twoPointer);
    if (onePointer) engine._free(onePointer);
  }
}

function allocateString(engine, value) {
  const bytes = engine.lengthBytesUTF8(value) + 1;
  const pointer = engine._malloc(bytes);
  if (!pointer) {
    throw new Error("ViennaRNA WebAssembly could not allocate RNA sequence memory.");
  }
  engine.stringToUTF8(value, pointer, bytes);
  return pointer;
}

function postProgress(stage, percent, details) {
  self.postMessage({
    type: "progress",
    stage: stage,
    percent: Math.max(0, Math.min(99, Number(percent) || 0)),
    details: details || null
  });
}

function foldWithVienna(engine, sequence, temperature, minimumLoop, constraints) {
  const sequenceBytes = engine.lengthBytesUTF8(sequence) + 1;
  const structureBytes = sequence.length + 1;
  const constraintBytes = constraints.length * 2 * Uint32Array.BYTES_PER_ELEMENT;
  const sequencePointer = engine._malloc(sequenceBytes);
  const structurePointer = engine._malloc(structureBytes);
  const constraintPointer = constraintBytes ? engine._malloc(constraintBytes) : 0;

  if (!sequencePointer || !structurePointer || (constraintBytes && !constraintPointer)) {
    if (sequencePointer) {
      engine._free(sequencePointer);
    }
    if (structurePointer) {
      engine._free(structurePointer);
    }
    if (constraintPointer) {
      engine._free(constraintPointer);
    }
    throw new Error("ViennaRNA WebAssembly could not allocate enough browser memory for this sequence.");
  }

  try {
    engine.stringToUTF8(sequence, sequencePointer, sequenceBytes);
    if (constraints.length) {
      writeConstraintBuffer(engine, constraintPointer, constraints);
    }

    const energy = constraints.length
      ? engine._hyb2_vienna_mfe_constrained(
          sequencePointer,
          temperature,
          minimumLoop,
          constraintPointer,
          constraints.length,
          structurePointer,
          structureBytes
        )
      : engine._hyb2_vienna_mfe(sequencePointer, temperature, minimumLoop, structurePointer, structureBytes);

    if (!Number.isFinite(energy)) {
      throw new Error(constraints.length
        ? "ViennaRNA could not calculate an MFE structure that satisfies all requested base-pair constraints."
        : "ViennaRNA could not calculate an MFE structure for this sequence and parameter set.");
    }
    const dotBracket = engine.UTF8ToString(structurePointer);
    if (dotBracket.length !== sequence.length || !/^[.()]+$/.test(dotBracket)) {
      throw new Error("ViennaRNA returned an invalid dot-bracket structure.");
    }

    const pairs = dotBracketPairs(sequence, dotBracket);
    assertConstraintsPresent(pairs, constraints);
    const version = engine.UTF8ToString(engine._hyb2_vienna_version());

    return {
      algorithm: constraints.length ? "ViennaRNA constrained global MFE" : "ViennaRNA global MFE",
      model: constraints.length
        ? "Turner 2004 nearest-neighbour energy parameters; global non-pseudoknotted secondary structure with caller-supplied hard base-pair constraints"
        : "Turner 2004 nearest-neighbour energy parameters; global non-pseudoknotted secondary structure",
      engine: "ViennaRNA",
      engineVersion: version || "2.7.2",
      temperature: temperature,
      minimumLoop: minimumLoop,
      energy: Number(energy),
      energyUnit: "kcal/mol",
      pairs: pairs,
      dotBracket: dotBracket,
      unpaired: sequence.length - pairs.length * 2,
      constraintMode: constraints.length ? "hard-base-pairs" : "none",
      constraintCount: constraints.length,
      constraints: constraints.map(function (constraint) {
        return { left: constraint.left, right: constraint.right };
      })
    };
  } finally {
    if (constraintPointer) {
      engine._free(constraintPointer);
    }
    engine._free(structurePointer);
    engine._free(sequencePointer);
  }
}

function writeConstraintBuffer(engine, pointer, constraints) {
  if (!engine.HEAPU32 || typeof engine.HEAPU32.set !== "function") {
    throw new Error("ViennaRNA WebAssembly does not expose the memory view required for base-pair constraints.");
  }

  const flat = new Uint32Array(constraints.length * 2);
  constraints.forEach(function (constraint, index) {
    flat[index * 2] = constraint.left;
    flat[index * 2 + 1] = constraint.right;
  });
  engine.HEAPU32.set(flat, pointer >>> 2);
}

function assertConstraintsPresent(pairs, constraints) {
  const observed = new Set(pairs.map(function (pair) { return pair.left + ":" + pair.right; }));
  constraints.forEach(function (constraint) {
    if (!observed.has(constraint.left + ":" + constraint.right)) {
      throw new Error("ViennaRNA returned a structure that does not contain every requested base-pair constraint.");
    }
  });
}

function dotBracketPairs(sequence, dotBracket) {
  const stack = [];
  const pairs = [];

  for (let index = 0; index < dotBracket.length; index += 1) {
    const symbol = dotBracket.charAt(index);
    if (symbol === "(") {
      stack.push(index);
      continue;
    }
    if (symbol === ")") {
      const left = stack.pop();
      if (left === undefined) {
        throw new Error("ViennaRNA returned an unmatched closing base pair.");
      }
      const right = index;
      const leftBase = sequence.charAt(left);
      const rightBase = sequence.charAt(right);
      pairs.push({
        left: left + 1,
        right: right + 1,
        leftBase: leftBase,
        rightBase: rightBase,
        type: leftBase + "–" + rightBase
      });
    }
  }

  if (stack.length) {
    throw new Error("ViennaRNA returned an unmatched opening base pair.");
  }

  return pairs.sort(function (first, second) { return first.left - second.left; });
}

function readViennaSequence(input) {
  const sequence = globalThis.Hyb2FoldText.readSequence(input);
  if (!sequence) {
    throw new Error("Choose a non-empty RNA sequence first.");
  }
  if (sequence.length > MAX_SEQUENCE_LENGTH) {
    throw new Error("ViennaRNA WebAssembly supports sequences up to " + MAX_SEQUENCE_LENGTH + " nt in HYB2 Web Lite.");
  }
  return sequence;
}

function normaliseConstraints(value, sequence, minimumLoop) {
  if (value === undefined || value === null) {
    return [];
  }
  if (!Array.isArray(value)) {
    throw new Error("Base-pair constraints must be supplied as an array of {left, right} coordinates.");
  }
  if (value.length > Math.floor(sequence.length / 2)) {
    throw new Error("There cannot be more base-pair constraints than half the sequence length.");
  }

  const endpoints = new Set();
  const constraints = value.map(function (item, index) {
    if (!item || typeof item !== "object" || Array.isArray(item) ||
        !Number.isInteger(item.left) || !Number.isInteger(item.right)) {
      throw new Error("Constraint " + (index + 1) + " must contain integer left and right coordinates.");
    }

    const left = item.left;
    const right = item.right;
    if (left < 1 || right < 1 || left >= right || right > sequence.length) {
      throw new Error("Constraint " + (index + 1) + " must use 1-based coordinates with 1 <= left < right <= sequence length.");
    }
    if (right - left - 1 < minimumLoop) {
      throw new Error("Constraint " + (index + 1) + " violates the selected minimum loop size.");
    }
    if (endpoints.has(left) || endpoints.has(right)) {
      throw new Error("Constraint " + (index + 1) + " reuses a nucleotide that already has a constrained partner.");
    }

    const bases = sequence.charAt(left - 1) + sequence.charAt(right - 1);
    if (!["AU", "UA", "CG", "GC", "GU", "UG"].includes(bases)) {
      throw new Error("Constraint " + (index + 1) + " is not an A-U, G-C or G-U base pair.");
    }

    endpoints.add(left);
    endpoints.add(right);
    return { left: left, right: right };
  }).sort(function (first, second) {
    return first.left - second.left;
  });

  for (let first = 0; first < constraints.length; first += 1) {
    for (let second = first + 1; second < constraints.length; second += 1) {
      if (constraints[first].left < constraints[second].left &&
          constraints[second].left < constraints[first].right &&
          constraints[first].right < constraints[second].right) {
        throw new Error("Base-pair constraints must not cross because the MFE result is non-pseudoknotted dot-bracket.");
      }
    }
  }

  return constraints;
}

function readViennaParameters(message, { ranges, defaults }) {
  const temperature = Object.hasOwn(message, "temperature") ? message.temperature : defaults.temperature;
  const [minTemp, maxTemp] = ranges.temperature;
  if (!Number.isFinite(temperature) || temperature < minTemp || temperature > maxTemp) {
    throw new Error(`Folding temperature must be a number from ${minTemp} to ${maxTemp} °C.`);
  }
  const minimumLoop = Object.hasOwn(message, "minimumLoop") ? message.minimumLoop : defaults.minLoopSize;
  const [minLoop, maxLoop] = ranges.minLoopSize;
  if (!Number.isInteger(minimumLoop) || minimumLoop < minLoop || minimumLoop > maxLoop) {
    throw new Error(`Minimum hairpin loop must be a whole number from ${minLoop} to ${maxLoop}.`);
  }
  return { temperature, minimumLoop };
}

function yieldToEventLoop() {
  return new Promise(function (resolve) { setTimeout(resolve, 0); });
}
