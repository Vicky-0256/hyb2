import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
const repository = path.resolve(scriptDirectory, "..", "..");
const runtimeDirectory = path.join(repository, "web", "vendor", "pyodide-cplfold");

[
  "pyodide.mjs",
  "pyodide.asm.js",
  "pyodide.asm.wasm",
  "python_stdlib.zip",
  "pyodide-lock.json",
  "numpy-2.2.5-cp313-cp313-pyemscripten_2025_0_wasm32.whl",
  "build-manifest.json",
  "Pyodide-LICENSE.txt",
  "CPLfold-LICENSE.txt",
  "CPLfold-THIRD_PARTY_NOTICES.md",
  "CPLfold-GPL-3.0-or-later.txt",
  "CPLfold-GPL-2.0-or-later.txt",
  "CPLfold-LinearFold-LICENSE.txt"
].forEach(function (name) {
  assert.ok(fs.statSync(path.join(runtimeDirectory, name)).size > 0, name + " must be built before the smoke test");
});

const manifest = JSON.parse(fs.readFileSync(path.join(runtimeDirectory, "build-manifest.json"), "utf8"));
assert.ok(manifest.assets && Object.keys(manifest.assets).length >= 11, "build must record all shipped asset hashes");
for (const [filename, digest] of Object.entries(manifest.assets)) {
  // Single file names, plus the one hash-named directory of the ViennaRNA wheel.
  assert.match(filename, /^(?:viennarna-[a-f0-9]{16}\/)?[A-Za-z0-9_][A-Za-z0-9_.-]*$/,
    "asset paths must be single file names or viennarna-<hash>/<wheel>");
  assert.ok(!filename.split("/").includes(".."), filename + " must stay inside the runtime directory");
  assert.match(digest, /^[a-f0-9]{64}$/);
  assert.equal(createHash("sha256").update(fs.readFileSync(path.join(runtimeDirectory, filename))).digest("hex"), digest, filename + " hash mismatch");
}
assert.equal(manifest.pyodide, "0.29.4");
assert.equal(manifest.python, "3.13.2");
assert.equal(manifest.numpy, "2.2.5");
assert.equal(manifest.cplfoldRevision, "24bab52");
assert.equal(manifest.bridgeVersion, "8");
assert.match(manifest.cplfoldArchiveFile, /^cplfold-python-[a-f0-9]{64}\.zip$/);
const archivePath = path.join(runtimeDirectory, manifest.cplfoldArchiveFile);
assert.ok(fs.statSync(archivePath).size > 0);
const archiveBytes = fs.readFileSync(archivePath);
assert.equal(createHash("sha256").update(archiveBytes).digest("hex"), manifest.cplfoldArchiveSha256);

const moduleUrl = pathToFileURL(path.join(runtimeDirectory, "pyodide.mjs")).href;
// Offline: in Node, Pyodide retries a package file it cannot read locally
// from cdnUrl (packageBaseUrl, else the jsDelivr CDN).  Pin packageBaseUrl to
// the runtime directory, as the worker does, and refuse any http(s) fetch so
// a missing file fails here instead of being downloaded.
const nativeFetch = globalThis.fetch;
const networkRequests = [];
globalThis.fetch = async function (input) {
  const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  networkRequests.push(href);
  throw new TypeError("verify-cplfold-pyodide blocks network access: " + href);
};
const { loadPyodide } = await import(moduleUrl);
const pyodide = await loadPyodide({ indexURL: runtimeDirectory + path.sep, packageBaseUrl: runtimeDirectory + path.sep });
await pyodide.loadPackage("numpy");

pyodide.FS.writeFile("/tmp/cplfold-python.zip", archiveBytes);
pyodide.runPython([
  "import pathlib, sys, zipfile",
  "target = pathlib.Path('/opt/hyb2-cplfold')",
  "target.mkdir(parents=True, exist_ok=True)",
  "with zipfile.ZipFile('/tmp/cplfold-python.zip') as bundle:",
  "    bundle.extractall(target)",
  "sys.path.insert(0, str(target / 'cplfold'))"
].join("\n"));

const bridge = pyodide.pyimport("cplfold_web");
const matrixContract = JSON.parse(String(pyodide.runPython([
  "import json, math, numpy as np",
  "from cplfold_web import build_hyb_bonus_matrix",
  "matrix, summary = build_hyb_bonus_matrix(28, [(3, 8, 20, 25)])",
  "json.dumps({'symmetric': bool(np.allclose(matrix, matrix.T)), 'maximum': summary['maximumBonus'], 'rows': summary['inputRecords']})"
].join("\n"))));
assert.equal(matrixContract.symmetric, true);
assert.equal(matrixContract.rows, 1);
assert.ok(Math.abs(matrixContract.maximum - Math.log(2)) < 1e-6,
  "discrete Gaussian vectors must be peak-normalised before the original log1p transform");

// The shipped Python (not just the checkout) must keep the IRIS Gaussian
// support's weak cells, duplicate blocks and asymmetric arm lengths. The
// reference: the upper-triangle cells of the IRIS support matrix for these
// arms as the browser IRIS engine computed it, before it left the web app
// (rows [i, first j, values], 1-based, 14 significant digits; the desktop's
// iris.support_matrix agrees within 4e-14).
const GAUSSIAN_40 = [
  [1, 21, [2.0977025596372e-7, 0.0000047051393308347, 0.000062842168261783, 0.00049969997990436, 0.0023643899317108, 0.0066537044706738, 0.011148700360819, 0.011148700422011, 0.0066537047378831, 0.0023643905181927, 0.00049970074142583, 0.000062842756162564, 0.0000047054094913838, 2.098441787342e-7]],
  [2, 21, [0.0000016683863541963, 0.000037421261336843, 0.00049969997990593, 0.0039674282531383, 0.018652158648035, 0.051734440725206, 0.085412484310631, 0.08541248896776, 0.051734461663849, 0.018652205947492, 0.0039674904618674, 0.00049974815133233, 0.000037443406705895, 0.0000016744460776569]],
  [3, 20, [2.0977025596379e-7, 0.0000079015092676913, 0.00017721596485769, 0.0023643899318334, 0.018652158651725, 0.08541248365216, 0.22431459646508, 0.3522713044553, 0.35227147853969, 0.22431545653682, 0.085414643379865, 0.018655150986233, 0.0023667369482547, 0.00017829679867836, 0.0000081973016471554, 2.5796575342748e-7]],
  [4, 20, [5.9158934589972e-7, 0.000022283502283857, 0.00049969997996952, 0.0066537044750108, 0.051734440890781, 0.22431459900343, 0.53601093430228, 0.78433363556491, 0.78433692041483, 0.53602923895857, 0.22436923286133, 0.051818585006831, 0.0067216307420898, 0.00053110586048221, 0.000030881109858804, 0.000001992481471053, 1.4527211556823e-7]],
  [5, 20, [9.9347859906033e-7, 0.000037421261345285, 0.00083902306659531, 0.011148700443642, 0.085412487697405, 0.3522713661334, 0.78433406993475, 1.0986203711115, 1.0986618927669, 0.78458120077608, 0.35310309662047, 0.086819735714183, 0.012318487287135, 0.0013822895099859, 0.00018622060865794, 0.000025240588741652, 0.0000023682779278027, 1.3606774926928e-7]],
  [6, 20, [9.9347859940207e-7, 0.000037421261424287, 0.00083902307746223, 0.011148701325308, 0.085412527654025, 0.3522722555227, 0.78434406321127, 1.0986955893403, 1.0991234282405, 0.78688823166702, 0.36081169543711, 0.099822579739524, 0.023140281066721, 0.006424234839987, 0.0015699995463228, 0.00025087443283797, 0.000024262839382566, 0.0000014010407992727]],
  [7, 20, [5.915893482204e-7, 0.000022283502820343, 0.00049970005378789, 0.0066537104890607, 0.051734721515286, 0.22432146292384, 0.53609791988344, 0.78503281929215, 0.78862038473337, 0.55593960652267, 0.28241935546828, 0.13986606382411, 0.07839153553112, 0.03430791587256, 0.009391642261563, 0.0015332262764939, 0.00014881426609188, 0.0000085978871987781, 2.9579521019625e-7]],
  [8, 20, [2.0977026445276e-7, 0.0000079015112301628, 0.00017721623496931, 0.0023644120255408, 0.018653219691419, 0.085441332644128, 0.22474908524064, 0.35620471953067, 0.37617202039047, 0.32005026600241, 0.30953431874161, 0.31730015349478, 0.24372335941042, 0.11859120789761, 0.033832470197029, 0.0055900953848608, 0.0005437256393365, 0.000031421608989322, 0.0000010810255558637]],
  [9, 21, [0.0000016683906250741, 0.000037421849252569, 0.00049974815133233, 0.0039697715102208, 0.018719274802032, 0.05285772755983, 0.096550549213073, 0.15189360912713, 0.28270984330514, 0.47890126448814, 0.5741631643341, 0.46748318502435, 0.24189584314778, 0.072201415710125, 0.012125251250144, 0.0011828944575014, 0.000068379731956623, 0.0000023525724696574]],
  [10, 21, [2.0977579057263e-7, 0.0000047059012316699, 0.000062904620555378, 0.00050274713784555, 0.0024527925833948, 0.0081761839426869, 0.026661110325196, 0.10276846005463, 0.30841326709803, 0.57325709855359, 0.6933970617624, 0.57195732716935, 0.30350048927597, 0.092600976690544, 0.015684969479138, 0.0015326356810473, 0.000088611908943633, 0.0000030486809911029]],
  [11, 22, [3.5286319148233e-7, 0.0000047533346116418, 0.000039773745735028, 0.00024558357372989, 0.0016820031429022, 0.012954122846353, 0.072980467198622, 0.24225882731793, 0.46728103503977, 0.5719429782889, 0.4671729061454, 0.24186673790676, 0.072199878146803, 0.012125207903486, 0.0011828937647112, 0.000068379725427702, 0.0000023525724330569]],
  [12, 23, [2.3191644914029e-7, 0.0000027494099315052, 0.0000393228387678, 0.00056599371463461, 0.0056270994520893, 0.033861008168224, 0.11845357821024, 0.2418726652763, 0.30349824744559, 0.24186662601739, 0.11843379746494, 0.033824832161293, 0.0055898868024108, 0.00054372232525446, 0.000031421577775898, 0.0000010810253808903]],
  [13, 24, [3.4008709874851e-7, 0.0000088075676139656, 0.00014939641659138, 0.0015336275502695, 0.0093705507822829, 0.033825403397961, 0.072200058693937, 0.092600825847985, 0.072199868716319, 0.033824831887462, 0.0093695665870865, 0.0015326355936369, 0.00014880491527811, 0.0000085977991616299, 2.9579471669646e-7]],
  [14, 25, [0.0000014042091275968, 0.000024256486217694, 0.00024989690406745, 0.0015326512746238, 0.0055898960840066, 0.012125210767773, 0.015684964686124, 0.012125207578538, 0.0055898867904801, 0.0015326355934376, 0.00024988120246723, 0.000024247134231457, 0.000001400892953909]],
  [15, 25, [1.3595112088417e-7, 0.0000023526604704806, 0.00002424728207332, 0.00014880506309389, 0.00054372241295087, 0.0011828937893078, 0.0015326355997255, 0.0011828937589553, 0.00054372232502277, 0.00014880491527308, 0.000024247134231407, 0.0000023525724327102, 1.3591990371741e-7]],
  [16, 26, [1.3592039721769e-7, 0.0000014008937826609, 0.0000085977999903035, 0.000031421578266617, 0.000068379725540634, 0.000088611908151897, 0.000068379725370303, 0.00003142157777348, 0.0000085977991615719, 0.0000014008929539083, 1.3591990371741e-7]],
  [17, 28, [2.9579471946238e-7, 0.000001081025382522, 0.0000023525724332932, 0.0000030486809865806, 0.0000023525724327246, 0.0000010810253808759, 2.957947166961e-7]]
];
const repeated = { oneStart: 1, oneEnd: 9, twoStart: 23, twoEnd: 31 };
const arms = [repeated, repeated, { oneStart: 7, oneEnd: 12, twoStart: 27, twoEnd: 34 }];
const irisMatrix = new Float64Array(40 * 40);
for (const [i, first, values] of GAUSSIAN_40) values.forEach((value, k) => { irisMatrix[(i - 1) * 40 + first - 1 + k] = value; });
const gaussian = JSON.parse(String(bridge.bonus_matrix_json(JSON.stringify({
  sequence: "A".repeat(40), evidenceMode: "hyb-blocks", supportKernel: "gaussian", evidenceArms: arms
}))));
const entries = new Map(gaussian.evidence.bonusEntries.map(({ one, two, value }) => [(one - 1) * 40 + two - 1, value]));
assert.ok(irisMatrix[20] > 2 ** -23 && irisMatrix[20] < 1e-6, "fixture includes a previously lost tail cell");
for (let i = 0; i < 40; i++) for (let j = i + 1; j < 40; j++) {
  const k = i * 40 + j;
  assert.equal(entries.has(k), irisMatrix[k] > 0, `Gaussian support mask at (${i + 1},${j + 1})`);
  if (entries.has(k)) assert.ok(Math.abs(entries.get(k) - irisMatrix[k]) < 1e-12, `Gaussian value at (${i + 1},${j + 1})`);
}

// These contract checks name the Gaussian: the default RNAduplex support
// needs ViennaRNA's Python module, which is loaded and checked further down.
const exportContract = JSON.parse(String(bridge.bonus_matrix_json(JSON.stringify({
  sequence: "GGCGCGGCACCGUCCGCGGAACAAACGG",
  evidenceMode: "hyb-blocks",
  supportKernel: "gaussian",
  evidenceArms: [{ oneStart: 3, oneEnd: 8, twoStart: 20, twoEnd: 25 }]
}))));
assert.equal(exportContract.bridgeVersion, "8");
assert.equal(exportContract.evidence.inputRecords, 1);
assert.ok(exportContract.evidence.bonusEntries.length > 0);
assert.ok(exportContract.evidence.bonusEntries.every(function (entry) { return entry.one < entry.two; }));

const extendedExport = JSON.parse(String(bridge.bonus_matrix_json(JSON.stringify({
  sequence: "A".repeat(501),
  evidenceMode: "hyb-blocks",
  supportKernel: "gaussian",
  evidenceArms: [{ oneStart: 3, oneEnd: 8, twoStart: 493, twoEnd: 498 }]
}))));
assert.equal(extendedExport.sequence.length, 501);
assert.equal(extendedExport.evidence.inputRecords, 1);

const result = JSON.parse(String(bridge.fold_json(JSON.stringify({
  sequence: "GGCGCGGCACCGUCCGCGGAACAAACGG",
  beamSize: 20,
  maxPhase1: 2,
  energyDelta: 5,
  energyModel: "DP09",
  alpha: 0.5,
  beta: 0,
  allowPseudoknot: true,
  evidenceMode: "hyb-blocks",
  supportKernel: "gaussian",
  evidenceArms: [
    { oneStart: 3, oneEnd: 8, twoStart: 20, twoEnd: 25 },
    { oneStart: 4, oneEnd: 9, twoStart: 19, twoEnd: 24 }
  ]
}))));

assert.equal(result.engine, "CPLfold");
assert.equal(result.engineVersion, "24bab52");
assert.equal(result.bridgeVersion, "8");
assert.equal(result.allowPseudoknot, true);
assert.equal(result.dotBracket, "..(((((..[[[[)))))......]]]]");
assert.equal(result.topology, "pseudoknotted");
assert.equal(result.structureType, "pseudoknot");
assert.equal(result.evidence.inputRecords, 2);
assert.equal(result.evidence.source, "hyb-block-intervals");
assert.ok(result.evidence.bonusEntries.length > 0);
assert.equal(result.evidence.nonzeroUpperTriangleCells, result.evidence.bonusEntries.length);
assert.ok(result.evidence.bonusEntries.every(function (entry) { return entry.one < entry.two; }));
assert.ok(result.pairs.some(function (pair) { return pair.layer === "primary"; }));
assert.ok(result.pairs.some(function (pair) { return pair.layer === "pseudoknot-1"; }));
assert.ok(result.candidates.length >= 2);
assert.equal(result.constraintMode, "none");
assert.equal(result.constraintSource, "none");
assert.equal(result.evidenceMode, "hyb-blocks");
assert.equal(result.evidenceSource, "hyb-block-bonus-matrix");

// Precomputed RNAduplex counts let us check the saturating transform before
// loading ViennaRNA. The browser normally computes the pairs in Pyodide below.
const duplexExport = JSON.parse(String(bridge.bonus_matrix_json(JSON.stringify({
  sequence: "GGCGCGGCACCGUCCGCGGAACAAACGG",
  evidenceMode: "hyb-blocks",
  supportKernel: "duplex",
  evidenceArms: [{ oneStart: 3, oneEnd: 8, twoStart: 20, twoEnd: 25 }],
  evidencePairs: [[3, 25, 2], [4, 24, 4], [5, 23, 10]]
}))));
assert.equal(duplexExport.evidence.supportKernel, "duplex");
assert.deepEqual(duplexExport.evidence.cij, { supportedPairs: 3, observations: 16, maximumCount: 10,
  preview: [{ one: 5, two: 23, count: 10 }, { one: 4, two: 24, count: 4 }, { one: 3, two: 25, count: 2 }] });
assert.deepEqual(duplexExport.evidence.bonusEntries.map(entry => entry.count), [2, 4, 10]);
assert.ok(Math.abs(duplexExport.evidence.saturatingQ - 16 / 3) < 1e-6);
const duplexValues = Object.fromEntries(duplexExport.evidence.bonusEntries.map(function (entry) { return [entry.one + "," + entry.two, entry.value]; }));
[[3, 25, 2], [4, 24, 4], [5, 23, 10]].forEach(function ([i, j, c]) {
  assert.ok(Math.abs(duplexValues[i + "," + j] - 3.6 * c / (c + 16 / 3)) < 1e-5, "saturated duplex bonus at " + i + "," + j);
});
assert.throws(function () {
  bridge.bonus_matrix_json(JSON.stringify({
    sequence: "GGCGCGGCACCGUCCGCGGAACAAACGG", evidenceMode: "hyb-blocks", supportKernel: "duplex",
    evidenceArms: [{ oneStart: 3, oneEnd: 8, twoStart: 20, twoEnd: 25 }]
  }));
}, /evidencePairs/);

// With ViennaRNA's own Python module (scripts/build/build-vienna-pyodide.sh) the
// browser computes the duplex pairs itself, exactly as the desktop does: the
// expected values are the native runtime's for the same request.
assert.equal(manifest.viennarna, "2.7.2");
const lock = JSON.parse(fs.readFileSync(path.join(runtimeDirectory, "pyodide-lock.json"), "utf8"));
// The wheel is content-addressed (viennarna-<first 16 hex of its SHA-256>/),
// so a cached old wheel can never meet a new lock after a deploy.
const viennaFile = lock.packages.viennarna.file_name;
const viennaMatch = /^viennarna-([a-f0-9]{16})\/(viennarna-2\.7\.2-cp313-cp313-pyemscripten_2025_0_wasm32\.whl)$/.exec(viennaFile);
assert.ok(viennaMatch, "the lock must name the hash-named ViennaRNA wheel, not " + viennaFile);
const viennaDigest = createHash("sha256").update(fs.readFileSync(path.join(runtimeDirectory, viennaFile))).digest("hex");
assert.equal(viennaDigest.slice(0, 16), viennaMatch[1], "the wheel directory must be named after the wheel's SHA-256");
assert.equal(lock.packages.viennarna.sha256, viennaDigest);
assert.equal(manifest.assets[viennaFile], viennaDigest);
assert.deepEqual(fs.readdirSync(runtimeDirectory).filter(function (name) { return name.startsWith("viennarna-"); }),
  [viennaFile.split("/")[0]], "stale ViennaRNA wheels or directories must be removed");
await pyodide.loadPackage("viennarna");
const vienna = JSON.parse(String(pyodide.runPython([
  "import RNA, json",
  "d = RNA.duplexfold('GGGAAACCCUUUGGG', 'CCCAAAGGGUUUCCC')",
  "n = RNA.duplexfold('AAAA', 'AAAA')",
  "s, e = RNA.cofold('GGGGGG&CCCCCC')",
  "json.dumps([RNA.__version__, d.structure, round(d.energy, 2), n.structure, s, round(e, 2)])"
].join("\n"))));
assert.deepEqual(vienna, ["2.7.2", "(((((((((((((((&)))))))))))))))", -28.1, ".&.", "(((((())))))", -12.4]);
const browserDuplex = JSON.parse(String(bridge.bonus_matrix_json(JSON.stringify({
  sequence: "GGCGCGGCACCGUCCGCGGAACAAACGG",
  evidenceMode: "hyb-blocks",
  supportKernel: "duplex",
  evidenceArms: [
    { oneStart: 3, oneEnd: 8, twoStart: 20, twoEnd: 25 },
    { oneStart: 4, oneEnd: 9, twoStart: 19, twoEnd: 24 },
    { oneStart: 1, oneEnd: 10, twoStart: 15, twoEnd: 28 }
  ]
}))));
assert.equal(browserDuplex.evidence.pairCounter, "ViennaRNA 2.7.2 RNAduplex, 37 C");
assert.equal(browserDuplex.evidence.duplexesWithPairs, 3);
assert.ok(Math.abs(browserDuplex.evidence.saturatingQ - 1.2) < 1e-9);
assert.deepEqual(browserDuplex.evidence.bonusEntries.map(function (entry) {
  return [entry.one, entry.two, Math.round(entry.value * 1e6) / 1e6];
}), [[3, 18, 1.636364], [4, 17, 1.636364], [5, 16, 1.636364], [6, 15, 1.636364], [6, 22, 2.25]]);
assert.deepEqual(browserDuplex.evidence.bonusEntries.map(entry => entry.count), [1, 1, 1, 1, 2]);
assert.deepEqual(browserDuplex.evidence.cij.preview[0], { one: 6, two: 22, count: 2 });
// A request that names no kernel gets the default RNAduplex support: CGCGG
// (3-7) and CCGCG (14-18) pair fully, each pair counted once, so q = 1 and
// B = 3.6 * 1 / (1 + 1).
const defaultExport = JSON.parse(String(bridge.bonus_matrix_json(JSON.stringify({
  sequence: "GGCGCGGCACCGUCCGCGGAACAAACGG",
  evidenceMode: "hyb-blocks",
  evidenceArms: [{ oneStart: 3, oneEnd: 7, twoStart: 14, twoEnd: 18 }]
}))));
assert.equal(defaultExport.evidence.supportKernel, "duplex");
assert.equal(defaultExport.evidence.pairCounter, "ViennaRNA 2.7.2 RNAduplex, 37 C");
assert.deepEqual(defaultExport.evidence.bonusEntries.map(function (entry) {
  return [entry.one, entry.two, Math.round(entry.value * 1e6) / 1e6];
}), [[3, 18, 1.8], [4, 17, 1.8], [5, 16, 1.8], [6, 15, 1.8], [7, 14, 1.8]]);
assert.deepEqual(defaultExport.evidence.cij, { supportedPairs: 5, observations: 5, maximumCount: 1,
  preview: [3, 4, 5, 6, 7].map(one => ({ one, two: 21 - one, count: 1 })) });

const zeroCij = JSON.parse(String(bridge.fold_json(JSON.stringify({
  sequence: "A".repeat(20), allowPseudoknot: false, evidenceMode: "hyb-blocks",
  evidenceArms: [{ oneStart: 1, oneEnd: 4, twoStart: 10, twoEnd: 14 }]
}))));
assert.deepEqual(zeroCij.evidence.cij, { supportedPairs: 0, observations: 0, maximumCount: 0, preview: [] });
assert.deepEqual(zeroCij.evidence.bonusEntries, []);
assert.equal(zeroCij.comradesScore, 0);

assert.throws(function () {
  bridge.fold_json(JSON.stringify({
    sequence: "A".repeat(76),
    evidenceMode: "none"
  }));
}, /limited to 75 nt/);

const extendedResult = JSON.parse(String(bridge.fold_json(JSON.stringify({
  sequence: "GGCGCGGCACCGUCCGCGGAACAAACGG" + "GCAU".repeat(12),
  maxSequenceLength: 125,
  beamSize: 1,
  maxPhase1: 1,
  energyDelta: 0,
  energyModel: "DP09",
  alpha: 0,
  beta: 0,
  allowPseudoknot: true,
  evidenceMode: "none"
}))));
assert.equal(extendedResult.sequence.length, 76);
assert.equal(extendedResult.maxSequenceLength, 125);

const pseudoknotFreeResult = JSON.parse(String(bridge.fold_json(JSON.stringify({
  sequence: "GGCGCGGCACCGUCCGCGGAACAAACGG",
  beamSize: 20,
  maxPhase1: 2,
  energyDelta: 5,
  energyModel: "DP09",
  alpha: 0.5,
  beta: 0.5,
  allowPseudoknot: false,
  evidenceMode: "hyb-blocks",
  evidenceArms: [
    { oneStart: 3, oneEnd: 8, twoStart: 20, twoEnd: 25 },
    { oneStart: 4, oneEnd: 9, twoStart: 19, twoEnd: 24 }
  ]
}))));
assert.equal(pseudoknotFreeResult.allowPseudoknot, false);
assert.equal(pseudoknotFreeResult.parameters.allowPseudoknot, false);
assert.equal(pseudoknotFreeResult.crossingPairs, 0);
assert.ok(pseudoknotFreeResult.candidates.every(function (candidate) {
  return candidate.type !== "pseudoknot" && candidate.crossingPairs === 0;
}));

assert.throws(function () {
  bridge.fold_json(JSON.stringify({
    sequence: "A".repeat(501),
    maxSequenceLength: 500,
    evidenceMode: "none"
  }));
}, /hard safety ceiling of 500 nt/);

bridge.destroy();
assert.deepEqual(networkRequests, [], "the Pyodide smoke test must not touch the network");
globalThis.fetch = nativeFetch;
process.stdout.write("cplfold-pyodide-smoke: ok\n");
