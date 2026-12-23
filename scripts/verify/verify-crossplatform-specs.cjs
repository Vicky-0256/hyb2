#!/usr/bin/env node
"use strict";

/**
 * Cross-platform contract verifier:
 *  1. spec/similarity_scale.json -> CLI/Pipeline (compare_svg.py), Web Lite, Desktop Go
 *  2. spec/bridge_operations.json -> Desktop Go (service.go) <-> Python bridge (bridge.py AST)
 *  3. jsconfig.json -> valid root-level zero-build type-check configuration (not inside web/)
 */

const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.resolve(__dirname, "..", "..");

function readJson(relPath) {
  return JSON.parse(fs.readFileSync(path.join(ROOT, relPath), "utf8"));
}

function readText(relPath) {
  return fs.readFileSync(path.join(ROOT, relPath), "utf8").replace(/\r\n/g, "\n");
}

function findPython() {
  const candidates = [];
  if (process.env.PYTHON) candidates.push(process.env.PYTHON);
  candidates.push("python3", "python");
  for (const bin of candidates) {
    try {
      execFileSync(bin, ["--version"], { stdio: "ignore" });
      return bin;
    } catch {
      // try next candidate
    }
  }
  throw new Error("No Python interpreter found (tried PYTHON, python3, python)");
}

const PYTHON_BIN = findPython();

function extractGoStringSlice(source, varName) {
  const re = new RegExp(`var\\s+${varName}\\s*=\\s*\\[\\]string\\{([\\s\\S]*?)\\n\\}`);
  const match = source.match(re);
  assert.ok(match, `Could not find Go slice var ${varName} in desktop/app/core/service.go`);
  const items = [];
  for (const line of match[1].split("\n")) {
    const trimmed = line.replace(/\/\/.*$/, "").trim();
    const m = trimmed.match(/^"([^"]+)",?$/);
    if (m) items.push(m[1]);
  }
  return items;
}

// Reference JS D65 CIELAB implementation (matches Web Lite)
function srgbToLab(rgb) {
  const lin = rgb.map((ch) => {
    const v = ch / 255;
    return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  });
  const [r, g, b] = lin;
  const x = (0.4124564 * r + 0.3575761 * g + 0.1804375 * b) / 0.95047;
  const y = (0.2126729 * r + 0.7151522 * g + 0.0721750 * b) / 1.0;
  const z = (0.0193339 * r + 0.1191920 * g + 0.9503041 * b) / 1.08883;
  const f = (t) => (t > 216 / 24389 ? Math.cbrt(t) : ((24389 / 27) * t + 16) / 116);
  const fx = f(x);
  const fy = f(y);
  const fz = f(z);
  return [116 * fy - 16, 500 * (fx - fy), 200 * (fy - fz)];
}

function labToSrgb(L, a, b) {
  const fy = (L + 16) / 116;
  const fx = fy + a / 500;
  const fz = fy - b / 200;
  const finv = (t) => (t > 6 / 29 ? t * t * t : 3 * (6 / 29) * (6 / 29) * (t - 4 / 29));
  const x = 0.95047 * finv(fx);
  const y = 1.0 * finv(fy);
  const z = 1.08883 * finv(fz);
  const lin = [
    3.2404542 * x - 1.5371385 * y - 0.4985314 * z,
    -0.9692660 * x + 1.8760108 * y + 0.0415560 * z,
    0.0556434 * x - 0.2040259 * y + 1.0572252 * z,
  ];
  return lin.map((c) => {
    const clamped = Math.max(0, Math.min(1, c));
    const v = clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * Math.pow(clamped, 1 / 2.4) - 0.055;
    return Math.max(0, Math.min(255, Math.round(v * 255)));
  });
}

function rgbToHex(rgb) {
  return "#" + rgb.map((v) => v.toString(16).padStart(2, "0")).join("");
}

function verifySimilarityScale() {
  const spec = readJson("spec/similarity_scale.json");
  assert.equal(spec.color_space, "CIELAB");
  assert.equal(spec.white_point, "D65");
  assert.deepEqual(spec.low_color.rgb, [255, 255, 255]);
  assert.deepEqual(spec.high_color.rgb, [0, 160, 135]);
  assert.equal(spec.high_color.hex.toLowerCase(), "#00a087");

  const fromLab = srgbToLab(spec.low_color.rgb);
  const toLab = srgbToLab(spec.high_color.rgb);
  for (const vec of spec.golden_vectors) {
    const rgb = labToSrgb(
      fromLab[0] + (toLab[0] - fromLab[0]) * vec.t,
      fromLab[1] + (toLab[1] - fromLab[1]) * vec.t,
      fromLab[2] + (toLab[2] - fromLab[2]) * vec.t
    );
    assert.deepEqual(rgb, vec.rgb, `JS CIELAB mismatch at t=${vec.t}`);
    assert.equal(rgbToHex(rgb), vec.hex.toLowerCase(), `JS hex mismatch at t=${vec.t}`);
  }

  // Web Lite checks
  const analysisUi = readText("web/analysis-ui.js");
  assert.ok(analysisUi.includes("srgbToLab([255, 255, 255])"), "web/analysis-ui.js missing white low_color anchor");
  assert.ok(analysisUi.includes("srgbToLab([0, 160, 135])"), "web/analysis-ui.js missing #00A087 high_color anchor");

  const reportPage = readText("web/report-page.js");
  assert.ok(reportPage.includes('hexRgb("#ffffff")'), "web/report-page.js missing #ffffff low_color anchor");
  assert.ok(reportPage.includes('hexRgb("#00A087")'), "web/report-page.js missing #00A087 high_color anchor");

  // Desktop Go checks
  const goSim = readText("desktop/app/views/compare_similarity.go");
  assert.ok(goSim.includes("ui.RGB(0, 160, 135)"), "compare_similarity.go missing #00A087 teal anchor");
  assert.ok(goSim.includes("ui.RGB(255, 255, 255)"), "compare_similarity.go missing white anchor");
  assert.ok(goSim.includes("0.95047") && goSim.includes("1.08883"), "compare_similarity.go missing D65 white point");

  // CLI / Pipeline Python check (executes compare_svg._cielab_color directly)
  const pyCheck = `
import json, sys
sys.path.insert(0, ${JSON.stringify(path.join(ROOT, "pipeline"))})
from hyb2analysis.compare_svg import SIMILARITY_HIGH_COLOR, _cielab_color
spec = json.load(open(${JSON.stringify(path.join(ROOT, "spec/similarity_scale.json"))}, encoding="utf-8"))
assert tuple(spec["high_color"]["rgb"]) == SIMILARITY_HIGH_COLOR, (spec["high_color"]["rgb"], SIMILARITY_HIGH_COLOR)
low = tuple(spec["low_color"]["rgb"])
high = tuple(spec["high_color"]["rgb"])
for vec in spec["golden_vectors"]:
    got = _cielab_color(low, high, vec["t"])
    assert got == vec["hex"].lower(), f"Python CIELAB mismatch at t={vec['t']}: {got} != {vec['hex']}"
print("python-ok")
`;
  const pyOut = execFileSync(PYTHON_BIN, ["-c", pyCheck], { encoding: "utf8" }).trim();
  assert.equal(pyOut, "python-ok");
}

function extractBridgeDispatchedOps() {
  const pyAstCheck = `
import ast, json
tree = ast.parse(open(${JSON.stringify(path.join(ROOT, "desktop/runtime/bridge.py"))}, encoding="utf-8").read())
ops = set()

def add_strings(node):
    if isinstance(node, ast.Constant) and isinstance(node.value, str):
        ops.add(node.value)
    elif isinstance(node, (ast.Set, ast.Tuple, ast.List)):
        for elt in node.elts:
            add_strings(elt)

for node in ast.walk(tree):
    if isinstance(node, ast.Assign):
        for target in node.targets:
            if isinstance(target, ast.Name) and target.id == "_ANALYSIS_OPS":
                add_strings(node.value)
    elif isinstance(node, ast.Compare) and len(node.ops) == 1 and len(node.comparators) == 1:
        if isinstance(node.left, ast.Name) and node.left.id == "operation":
            if isinstance(node.ops[0], (ast.Eq, ast.In)):
                add_strings(node.comparators[0])

print(json.dumps(sorted(ops)))
`;
  return new Set(JSON.parse(execFileSync(PYTHON_BIN, ["-c", pyAstCheck], { encoding: "utf8" }).trim()));
}

function verifyBridgeOperations() {
  const spec = readJson("spec/bridge_operations.json");
  const serviceGo = readText("desktop/app/core/service.go");

  const goProjectOps = extractGoStringSlice(serviceGo, "ProjectOperations");
  const goComputeProjectOps = extractGoStringSlice(serviceGo, "ComputeProjectOperations");
  const goAnalysisOps = extractGoStringSlice(serviceGo, "AnalysisOperations");

  assert.deepEqual(goProjectOps, spec.project_operations, "Go ProjectOperations diverged from spec/bridge_operations.json");
  assert.deepEqual(goComputeProjectOps, spec.compute_project_operations, "Go ComputeProjectOperations diverged from spec/bridge_operations.json");
  assert.deepEqual(goAnalysisOps, spec.analysis_operations, "Go AnalysisOperations diverged from spec/bridge_operations.json");

  // Ensure every compute project op is in project_operations
  const projectSet = new Set(spec.project_operations);
  for (const op of spec.compute_project_operations) {
    assert.ok(projectSet.has(op), `ComputeProjectOperations entry ${op} is not in ProjectOperations`);
  }

  // Ensure Service.ProjectOp routes through projectOpLane
  assert.ok(
    serviceGo.includes("return s.call(projectOpLane(operation), request)"),
    "Service.ProjectOp must route via projectOpLane(operation)"
  );

  // Ensure every operation listed in the spec is actually dispatched in desktop/runtime/bridge.py AST
  const dispatchedOps = extractBridgeDispatchedOps();
  const allOps = [
    ...spec.project_operations,
    ...spec.analysis_operations,
    ...spec.lifecycle_operations,
  ];
  for (const op of allOps) {
    assert.ok(
      dispatchedOps.has(op),
      `Operation "${op}" from spec/bridge_operations.json is not dispatched in desktop/runtime/bridge.py`
    );
  }
}

function verifyWebJsConfig() {
  assert.equal(
    fs.existsSync(path.join(ROOT, "web/jsconfig.json")),
    false,
    "web/jsconfig.json must stay at repository root so it is not deployed to GitHub Pages"
  );
  const cfg = readJson("jsconfig.json");
  assert.equal(cfg.compilerOptions && cfg.compilerOptions.checkJs, true, "jsconfig.json must enable checkJs");
  assert.equal(cfg.compilerOptions && cfg.compilerOptions.noEmit, true, "jsconfig.json must keep noEmit: true");
  assert.ok(Array.isArray(cfg.include) && cfg.include.includes("web/*.js"), "jsconfig.json must include web/*.js");
}

verifySimilarityScale();
verifyBridgeOperations();
verifyWebJsConfig();
console.log("PASS verify-crossplatform-specs (similarity_scale, bridge_operations, jsconfig)");
