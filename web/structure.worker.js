/*
 * ViennaRNA MFE and HYB-guided COMRADES worker.
 *
 * The generated Emscripten module is deliberately loaded only inside this
 * worker. RNA sequence data and the dynamic-programming computation never
 * leave the browser tab or block the main rendering thread.
 */

"use strict";

importScripts(new URL("./support-kernels.js", self.location.href).href);
importScripts(new URL("./folding-energy.js", self.location.href).href);
const MAX_SEQUENCE_LENGTH = 3000;
const MAX_EVIDENCE_RECORDS = 50000;
const ENGINE_DIRECTORY = new URL("./vendor/viennarna/", self.location.href).href;
const ENGINE_GLUE_URL = new URL("vienna-rna.js", ENGINE_DIRECTORY).href;
const COMRADES_CORE_URL = new URL("./comrades-analysis.js", self.location.href).href;

let enginePromise = null;

self.onmessage = async function (event) {
  const message = event.data || {};

  try {
    if (message.type === "iris-fold") {
      if (!self.Hyb2Iris) importScripts(new URL("./iris-core.js", self.location.href).href);
      const started = Date.now();
      const result = await self.Hyb2Iris.run(message, async function(sequence, constraints) {
        await yieldToEventLoop();
        return foldWithVienna(await getEngine(), sequence, 37, 3, constraints);
      }, function(stage, percent) { postProgress(stage, percent); });
      result.comradesEvidence = await comradesSupportEvidence(message.evidenceArms, message.sequence, 92, 7, message.evidenceEngine);
      result.elapsedMs = Date.now() - started;
      self.postMessage({type: "complete", result: result});
      return;
    }
    if (message.type === "comrades-evidence") {
      postProgress("Loading ViennaRNA evidence engine", 2, { phase: "engine" });
      self.postMessage({ type: "complete", evidence: await comradesSupportEvidence(message.evidenceArms, message.sequence, 5, 90, message.evidenceEngine) });
      return;
    }
    if (message.type === "comrades-fold") {
      await runComradesFold(message);
      return;
    }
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
    enginePromise = initialiseEngine();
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
        return new URL(file, ENGINE_DIRECTORY).href;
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

async function runComradesFold(message) {
  const sequence = readViennaSequence(message.sequence);
  const settings = globalThis.Hyb2EngineParameters.comrades;
  const { temperature, minimumLoop } = readViennaParameters(message, settings);
  const pairModel = evidenceModel(message.evidenceEngine);
  const evidenceArms = normaliseEvidenceArms(message.evidenceArms);
  const randomFoldCount = boundedInteger(message, settings, "randomFoldCount", "Random-fold count");
  const constraintLimit = boundedInteger(message, settings, "constraintLimit", "Constraint count");
  const seed = String(message.seed || "HYB2-Web").slice(0, 128);

  if (!evidenceArms.length) {
    throw new Error("No forward-strand HYB records are fully contained in the selected reference region layout.");
  }

  const comrades = getComradesCore();
  postProgress("Loading ViennaRNA " + pairModel + " engine", 4, { phase: "engine" });
  const engine = await getEngine();
  const startedAt = Date.now();
  const { mappedPairs, cofoldsWithIntermolecularPairs, eligibleEvidence } =
    await collectComradesEvidence(engine, comrades, evidenceArms, sequence.length, temperature, minimumLoop, 8, 30, pairModel);
  // Rank only the strongest 1,001 pairs for constraints. Score every fold
  // against all in-range observations, including pairs outside that shortlist.
  const selectedEvidence = eligibleEvidence.slice(0, comrades.originalEvidenceLimit);
  const pairSupport = comrades.indexPairSupport(eligibleEvidence);
  const stems = comrades.mergeTouchingStems(selectedEvidence);
  const stemConstraints = comrades.stemsToConstraints(stems, constraintLimit);
  if (!selectedEvidence.length || !stemConstraints.length) {
    throw new Error(pairModel + " did not produce a non-overlapping base-pair stem that can constrain the selected reference sequence.");
  }

  postProgress("Fitting ranked HYB-evidence constraints", 40, {
    phase: "ranked-constraints",
    evidencePairs: selectedEvidence.length,
    stems: stems.length,
    constraints: stemConstraints.length
  });
  const deterministic = await fitConstraintOrder(
    engine,
    comrades,
    sequence,
    stemConstraints,
    temperature,
    minimumLoop,
    function (completed, total) {
      postProgress("Fitting ranked constraint " + completed + " / " + total, 40 + Math.round((completed / total) * 18), {
        phase: "ranked-constraints", completed: completed, total: total
      });
    }
  );
  const candidates = [annotateComradesCandidate(deterministic, comrades, pairSupport, 0, false)];
  await yieldToEventLoop();

  for (let run = 1; run <= randomFoldCount; run += 1) {
    const shuffled = comrades.seededShuffle(stemConstraints, seed + ":" + run);
    const fitted = await fitConstraintOrder(engine, comrades, sequence, shuffled, temperature, minimumLoop);
    candidates.push(annotateComradesCandidate(fitted, comrades, pairSupport, run, true));
    postProgress("Randomised fold " + run + " / " + randomFoldCount, 60 + Math.round((run / Math.max(1, randomFoldCount)) * 32), {
      phase: "randomised-folds", completed: run, total: randomFoldCount
    });
    await yieldToEventLoop();
  }

  candidates.sort(compareCandidates);
  const best = candidates[0];
  const result = best.result;
  result.elapsedMs = Date.now() - startedAt;
  result.algorithm = "COMRADES(ViennaRNA)";
  result.model = pairModel + " evidence frequencies; ranked stem constraints fitted greedily with ViennaRNA 2.7.2 global MFE; non-pseudoknotted structures";
  result.constraintMode = "hyb-guided";
  result.constraintSource = pairModel === "RNAduplex" ? "hyb-rna-duplex-evidence" : "hyb-rna-cofold-evidence";
  result.constraints = comrades.flattenConstraintPairs(best.accepted);
  result.constraintCount = result.constraints.length;
  result.acceptedStemConstraints = best.accepted.map(constraintSummary);
  result.rejectedStemConstraints = best.rejected;
  result.evidence = {
    source: result.constraintSource,
    pairModel: pairModel,
    inputRecords: evidenceArms.length,
    cofoldsWithIntermolecularPairs: cofoldsWithIntermolecularPairs,
    mappedPairObservations: mappedPairs.length,
    uniqueBasePairs: eligibleEvidence.length,
    // indexPairSupport sums both arm orientations before the endpoint cap.
    // Save the exact scorer input, not just the ranked, oriented shortlist.
    scoringVersion: "all-pairs-capped-v1",
    scoredEvidencePairs: Array.from(pairSupport, function ([key, count]) {
      const [one, two] = key.split(":").map(Number);
      return { one, two, count };
    }),
    selectedBasePairs: selectedEvidence,
    rankedStems: stems,
    requestedStemConstraints: stemConstraints.length,
    evidenceLimit: comrades.originalEvidenceLimit,
    evidenceWeight: "one per eligible HYB row"
  };
  result.randomisation = {
    requestedFolds: randomFoldCount,
    completedFolds: randomFoldCount,
    seed: seed,
    includesRankedDeterministicFold: true,
    selectedRun: best.run,
    selectedRunWasRandomised: best.randomised,
    structures: candidates.map(candidateSummary)
  };

  postProgress("Preparing COMRADES evidence and ensemble result", 97, { phase: "complete" });
  self.postMessage({ type: "complete", result: result });
}

function evidenceModel(engine = "rnaduplex") {
  if (engine !== "rnaduplex" && engine !== "rnacofold") {
    throw new Error("evidenceEngine must be rnaduplex or rnacofold");
  }
  return engine === "rnaduplex" ? "RNAduplex" : "RNAcofold";
}

// COMRADES evidence: RNAduplex (or explicit RNAcofold) folds the arms; the
// intermolecular pairs are mapped back to the reference and counted once per
// record. Keep the complete, ranked evidence inside the prepared sequence.
async function collectComradesEvidence(engine, comrades, evidenceArms, sequenceLength, temperature, minimumLoop, startPercent, spanPercent, pairModel) {
  const mappedPairs = [];
  let cofoldsWithIntermolecularPairs = 0;
  for (let index = 0; index < evidenceArms.length; index += 1) {
    const job = evidenceArms[index];
    let pairs;
    if (pairModel === "RNAduplex") {
      const offsets = [];
      self.Hyb2FoldingEnergy.duplex(engine, job.sequenceOne, job.sequenceTwo, temperature, offsets);
      pairs = offsets.map(([left, right]) => ({left, right: job.sequenceOne.length + right}));
    } else {
      pairs = cofoldWithVienna(engine, job.sequenceOne, job.sequenceTwo, temperature, minimumLoop).pairs;
    }
    const mapped = comrades.mapCofoldPairs(job, pairs);
    if (mapped.length) {
      cofoldsWithIntermolecularPairs += 1;
      mappedPairs.push.apply(mappedPairs, mapped);
    }
    if (index === evidenceArms.length - 1 || index % Math.max(1, Math.floor(evidenceArms.length / 80)) === 0) {
      postProgress(
        pairModel + " evidence " + (index + 1) + " / " + evidenceArms.length,
        startPercent + Math.round(((index + 1) / evidenceArms.length) * spanPercent),
        { phase: pairModel === "RNAduplex" ? "rna-duplex" : "rna-cofold", completed: index + 1, total: evidenceArms.length }
      );
      await yieldToEventLoop();
    }
  }
  const eligibleEvidence = comrades.aggregateEvidence(mappedPairs).filter(function (entry) {
    return entry.one <= sequenceLength && entry.two <= sequenceLength;
  });
  return { mappedPairs, cofoldsWithIntermolecularPairs, eligibleEvidence };
}

// The per-base support of IRIS and CPLfold results is scored the COMRADES way,
// against the same arm-pair evidence a COMRADES(ViennaRNA) run would use.
// Prepared arm sequences are slices of the prepared sequence, so arms that
// carry only coordinates are completed from it.
function preparedComradesArms(evidenceArms, prepared) {
  return normaliseEvidenceArms((Array.isArray(evidenceArms) ? evidenceArms : []).map(function (arm) {
    return Object.assign({}, arm, {
      sequenceOne: arm.sequenceOne || prepared.slice(Number(arm.oneStart) - 1, Number(arm.oneEnd)),
      sequenceTwo: arm.sequenceTwo || prepared.slice(Number(arm.twoStart) - 1, Number(arm.twoEnd))
    });
  }));
}

async function comradesSupportEvidence(evidenceArms, sequence, startPercent, spanPercent, evidenceEngine) {
  const pairModel = evidenceModel(evidenceEngine);
  const prepared = globalThis.Hyb2FoldText.readSequence(sequence);
  if (!prepared) throw new Error("COMRADES support scoring needs the prepared sequence.");
  const arms = preparedComradesArms(evidenceArms, prepared);
  const found = await collectComradesEvidence(await getEngine(), getComradesCore(), arms, prepared.length, 37, 3, startPercent, spanPercent, pairModel);
  return {
    pairModel: pairModel,
    source: pairModel === "RNAduplex" ? "hyb-rna-duplex-evidence" : "hyb-rna-cofold-evidence",
    pairs: found.eligibleEvidence.map(function (entry) { return { one: entry.one, two: entry.two, count: entry.count }; }),
    inputRecords: arms.length,
    cofoldsWithIntermolecularPairs: found.cofoldsWithIntermolecularPairs,
    temperature: 37,
    minimumLoop: 3
  };
}

function getComradesCore() {
  if (!self.Hyb2Comrades) {
    try {
      importScripts(COMRADES_CORE_URL);
    } catch (error) {
      throw new Error("The HYB-guided evidence module could not be loaded.");
    }
  }
  if (!self.Hyb2Comrades) {
    throw new Error("The HYB-guided evidence module did not expose its analysis API.");
  }
  return self.Hyb2Comrades;
}

function normaliseEvidenceArms(value) {
  if (!Array.isArray(value)) {
    throw new Error("HYB-guided folding requires prepared RNA arm records.");
  }
  if (value.length > MAX_EVIDENCE_RECORDS) {
    throw new Error("This region contains more than " + MAX_EVIDENCE_RECORDS + " eligible HYB rows. Select a smaller region before running arm-pair evidence generation.");
  }
  return value.map(function (job, index) {
    const sequenceOne = String(job && job.sequenceOne || "").toUpperCase();
    const sequenceTwo = String(job && job.sequenceTwo || "").toUpperCase();
    const oneStart = Number(job && job.oneStart);
    const twoStart = Number(job && job.twoStart);
    if (!sequenceOne || !sequenceTwo || Array.from(sequenceOne + sequenceTwo).some(base => !globalThis.Hyb2FoldText.alphabet.includes(base))) {
      throw new Error("Prepared HYB arm " + (index + 1) + " contains an invalid RNA sequence.");
    }
    if (sequenceOne.length + sequenceTwo.length > MAX_SEQUENCE_LENGTH) {
      throw new Error("Prepared HYB arm " + (index + 1) + " is too long for browser arm-pair evidence generation.");
    }
    if (!Number.isSafeInteger(oneStart) || !Number.isSafeInteger(twoStart) || oneStart < 1 || twoStart < 1) {
      throw new Error("Prepared HYB arm " + (index + 1) + " has invalid reference coordinates.");
    }
    return {
      recordId: String(job.recordId || ""),
      recordIndex: Number(job.recordIndex),
      sequenceOne: sequenceOne,
      sequenceTwo: sequenceTwo,
      oneStart: oneStart,
      oneEnd: oneStart + sequenceOne.length - 1,
      twoStart: twoStart,
      twoEnd: twoStart + sequenceTwo.length - 1,
      reversedFromHyb: !!job.reversedFromHyb
    };
  });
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

async function fitConstraintOrder(engine, comrades, sequence, orderedConstraints, temperature, minimumLoop, progress) {
  const accepted = [];
  const rejected = [];
  let result = null;
  for (let index = 0; index < orderedConstraints.length; index += 1) {
    const candidate = orderedConstraints[index];
    const proposed = accepted.concat([candidate]);
    const validation = comrades.validateConstraintSet(proposed, sequence, minimumLoop);
    if (!validation.valid) {
      rejected.push({ id: candidate.id, rank: candidate.rank, reason: validation.reason });
    } else {
      try {
        result = foldWithVienna(engine, sequence, temperature, minimumLoop, validation.pairs);
        accepted.push(candidate);
      } catch (error) {
        rejected.push({ id: candidate.id, rank: candidate.rank, reason: "vienna-incompatible" });
      }
    }
    if (progress) {
      progress(index + 1, orderedConstraints.length);
    }
    if (index % 5 === 0) {
      await yieldToEventLoop();
    }
  }
  if (!result) {
    result = foldWithVienna(engine, sequence, temperature, minimumLoop, []);
  }
  return { result: result, accepted: accepted, rejected: rejected };
}

function annotateComradesCandidate(fitted, comrades, evidence, run, randomised) {
  const score = comrades.scoreStructurePairs(fitted.result.pairs, evidence, fitted.result.dotBracket.length);
  // Match native COMRADES energy precision before ranking and exporting candidates.
  fitted.result.energy = Number(fitted.result.energy.toFixed(2));
  fitted.result.pairs = score.pairs;
  fitted.result.nucleotideSupport = score.nucleotideSupport;
  fitted.result.maximumNucleotideSupport = score.maximumNucleotideSupport;
  fitted.result.matchedEvidencePairs = score.matchedPairs;
  fitted.result.matchedPairSupport = score.matchedPairSupport;
  fitted.result.comradesScore = score.comradesScore;
  return {
    result: fitted.result,
    accepted: fitted.accepted,
    rejected: fitted.rejected,
    run: run,
    randomised: randomised
  };
}

function compareCandidates(left, right) {
  return right.result.comradesScore - left.result.comradesScore ||
    right.result.matchedEvidencePairs - left.result.matchedEvidencePairs ||
    left.result.energy - right.result.energy ||
    left.run - right.run;
}

function constraintSummary(constraint) {
  return {
    id: constraint.id,
    rank: constraint.rank,
    left: constraint.left,
    right: constraint.right,
    length: constraint.length,
    support: constraint.support
  };
}

function candidateSummary(candidate) {
  return {
    run: candidate.run,
    randomised: candidate.randomised,
    energy: candidate.result.energy,
    comradesScore: candidate.result.comradesScore,
    matchedEvidencePairs: candidate.result.matchedEvidencePairs,
    acceptedStemConstraints: candidate.accepted.map(function (constraint) { return constraint.id; }),
    rejectedStemConstraints: candidate.rejected.length,
    dotBracket: candidate.result.dotBracket
  };
}

function postProgress(stage, percent, details) {
  self.postMessage({
    type: "progress",
    stage: stage,
    percent: Math.max(0, Math.min(99, Number(percent) || 0)),
    details: details || null
  });
}

function boundedInteger(message, { ranges, defaults }, key, label) {
  const [minimum, maximum] = ranges[key];
  const value = Object.hasOwn(message, key) ? message[key] : defaults[key];
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new Error(label + " must be a whole number from " + minimum + " to " + maximum + ".");
  }
  return value;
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
