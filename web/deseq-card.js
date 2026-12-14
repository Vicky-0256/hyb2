// Compare page: the differential contact test (DESeq2 Wald test, deseq.js in
// deseq.worker.js) and panel A of a comparison figure, the "differential
// coverage map": significant 10-nt cells, red = higher in condition A
// (condition one), blue = higher in condition B, opacity by -log10 padj as
// HYB2 Desktop's cmpSignificantCells (desktop/app/views/compare.go).
//
// Self-contained so it merges easily: analysis-pages.js calls renderCard,
// analysis-ui.js forwards actions / changes and calls draw after render,
// report-page.js calls reportSection.  State lives in
// state.comparison.deseq.
(function () {
  "use strict";

  const RED = [230, 75, 53];
  const BLUE = [77, 187, 213];
  // exports keep the white publication palette; on screen the map takes the
  // site theme (screenColours), as the arc map does
  const PRINT = { background: "#ffffff", ink: "#222222", muted: "#6b7280", line: "#c7ced6", selection: "#111111", red: RED, blue: BLUE };
  const BIN = 10;
  const PADJ_FULL = 20; // −log10 padj at which a cell is fully opaque
  const BOTTOM_SPACE = 104;
  const TABLE_ROWS = 60;
  const REPORT_CELLS = 20000;
  const VALIDATION = "Checked with R's default median-of-ratios size factors, not the target-RNA library sizes the test now uses: on the ZIKV virion comparison (ZAFR_REP1/2 vs ZILM_REP2/3, 1,038,539 tested 10-nt cells) it matches R DESeq2 1.46: the same 83,023 significant cells (20,660 up / 62,363 down) and 668 / 1,725 merged interactions at padj < 0.05 (one interaction is an exactly tied neighbour of R's pick, because ties are merged in table order); against HYB2 Desktop's numpy port, log2 fold changes agree to 2e-9 and padj to 3e-7 (relative) over every tested cell. On smaller inputs the gap can be wider (1-in-10 subsamples of the same files: padj within 0.3%, one cell on either side of 0.05), because the browser's Math.log is not always correctly rounded and the desktop's is.";

  // the next step after a failed run
  const RETRY = "Check the samples and the three fields above, then press Run differential test again; if it fails again, export the HYB2 count table from the page's Export menu and run DESeq2 in R or HYB2 Desktop";

  let worker = null;
  let runToken = 0;

  function defaults() {
    return { minCount: "2", radius: "100", padjCutoff: "0.05", show: "both", rnaByDataset: {}, excluded: {}, status: "idle", progress: "",
      error: "", result: null, selected: null };
  }

  function ensure(comparison) {
    if (!comparison.deseq) {
      comparison.deseq = defaults();
    }
    return comparison.deseq;
  }

  // ---- inputs

  // datasets in the test: assigned to A or B and not left out in the card
  function assignedDatasets(comparison) {
    const excluded = comparison.deseq && comparison.deseq.excluded || {};
    return (comparison.datasets || []).filter(function (dataset) {
      return dataset && (dataset.condition === "A" || dataset.condition === "B") && !excluded[dataset.id];
    });
  }

  // Empty or repeated condition / dataset labels make the test's checkboxes,
  // panels and exports ambiguous ("SAME (ZASI)" twice). Returns one message
  // per problem, [] when every label is set and unique.
  function labelIssues(comparison) {
    const issues = [];
    const key = function (text) { return String(text == null ? "" : text).trim().toLowerCase(); };
    const labelA = comparison.conditionALabel;
    const labelB = comparison.conditionBLabel;
    if (typeof labelA === "string" && !labelA.trim()) issues.push("The Condition A label is empty.");
    if (typeof labelB === "string" && !labelB.trim()) issues.push("The Condition B label is empty.");
    if (key(labelA) && key(labelA) === key(labelB)) issues.push("Condition A and Condition B have the same label (" + String(labelA).trim() + ").");
    const seen = Object.create(null);
    assignedDatasets(comparison).forEach(function (dataset) {
      if (typeof dataset.label === "string" && !dataset.label.trim()) {
        issues.push("The sample " + (dataset.fileName || dataset.id) + " has an empty label.");
        return;
      }
      const name = key(dataset.label || dataset.fileName || dataset.id);
      (seen[name] = seen[name] || []).push(dataset);
    });
    Object.keys(seen).forEach(function (name) {
      const group = seen[name];
      if (group.length > 1) {
        issues.push(group.length + " samples have the label " + String(group[0].label || group[0].fileName).trim() + " (" + group.map(function (dataset) { return dataset.fileName || dataset.id; }).join(", ") + ").");
      }
    });
    return issues;
  }

  function hasUnassigned(comparison) {
    return (comparison.datasets || []).some(function (dataset) { return !dataset.condition; });
  }

  function fingerprint(dataset) {
    return String(dataset.sha256 || "").trim().toLowerCase() || String(dataset.summary && dataset.summary.sha256 || "").trim().toLowerCase();
  }

  function eligibility(comparison) {
    const assigned = assignedDatasets(comparison);
    const nA = assigned.filter(function (dataset) { return dataset.condition === "A"; }).length;
    const nB = assigned.length - nA;
    const labels = labelIssues(comparison);
    const seen = new Map();
    const duplicate = assigned.find(function (dataset) {
      const hash = fingerprint(dataset);
      if (!hash) return false;
      if (seen.has(hash)) return true;
      seen.set(hash, dataset.label || dataset.fileName || dataset.id);
      return false;
    });
    let reason = "";
    if (comparison.loading) {
      reason = "Finish parsing the selected files first.";
    } else if (hasUnassigned(comparison)) {
      reason = "Assign every sample to Condition A or B.";
    } else if (duplicate) {
      reason = seen.get(fingerprint(duplicate)) + " and " + (duplicate.label || duplicate.fileName || duplicate.id) +
        " have identical file contents (same SHA-256). Uncheck one; they are not independent samples.";
    } else if (labels.length) {
      reason = "Give every condition and sample its own label: " + labels[0];
    } else if (!comparison.rnaX || !comparison.rnaY) {
      reason = "Choose RNA X and RNA Y above.";
    } else if (!nA || !nB) {
      reason = "Assign samples to both conditions.";
    } else if (assigned.length < 3) {
      reason = "The test needs at least three samples (two replicates in one condition); " + assigned.length + " are assigned.";
    } else if (nA < 2 && nB < 2) {
      reason = "At least one condition needs two or more replicates.";
    }
    return { ok: !reason, reason: reason, nA: nA, nB: nB, assigned: assigned };
  }

  // One condition has a single replicate. The run is allowed, as in DESeq2:
  // with m samples and two coefficients the dispersion is still estimable
  // from m - 2 residual degrees of freedom, but only the replicated condition
  // informs it. Returns the caveat shown with such a run (card, Report,
  // exports), or "" when both conditions are replicated.
  function replicateCaveat(nA, nB, labelA, labelB) {
    if (nA < 1 || nB < 1 || nA + nB < 3 || (nA > 1 && nB > 1)) {
      return "";
    }
    const single = nA === 1 ? labelA : labelB;
    const other = nA === 1 ? labelB : labelA;
    return single + " has one replicate (" + nA + " + " + nB + "). The test still runs, as DESeq2 does with one unreplicated condition, but the noise is estimated from the " +
      Math.max(nA, nB) + " " + other + " replicates alone and " + single + " is assumed to vary as much. Expect few or no significant cells; a real difference cannot be told from one unusual sample. " +
      "Treat this result as exploratory and add a second " + single + " replicate before reporting it.";
  }

  // The caveat of a finished run, from the datasets it used.
  function resultCaveat(result) {
    const datasets = result && Array.isArray(result.datasets) ? result.datasets : [];
    const nA = datasets.filter(function (dataset) { return dataset.condition === "A"; }).length;
    const labels = result && result.labels || {};
    return replicateCaveat(nA, datasets.length - nA, labels.A || "Condition A", labels.B || "Condition B");
  }

  function similarity(left, right) {
    let prefix = 0;
    while (prefix < left.length && prefix < right.length && left[prefix] === right[prefix]) {
      prefix += 1;
    }
    let suffix = 0;
    while (suffix < left.length - prefix && suffix < right.length - prefix &&
      left[left.length - 1 - suffix] === right[right.length - 1 - suffix]) {
      suffix += 1;
    }
    return prefix + suffix;
  }

  // RNA pair used for each dataset.  A homodimer map (RNA X = RNA Y) may use
  // another RNA in a dataset that lacks it (another strain's genome, as in
  // ZAFR vs ZILM): the closest name is proposed and can be changed.
  function rnaPlan(comparison) {
    const deseq = ensure(comparison);
    const homodimer = comparison.rnaX && comparison.rnaX === comparison.rnaY;
    return assignedDatasets(comparison).map(function (dataset) {
      const names = dataset.summary && dataset.summary.rnaNames || [];
      const has = names.indexOf(comparison.rnaX) >= 0 && names.indexOf(comparison.rnaY) >= 0;
      if (!homodimer) {
        return { dataset: dataset, rnaX: comparison.rnaX, rnaY: comparison.rnaY, options: [], substituted: false, missing: !has && names.length > 0 };
      }
      let rna = comparison.rnaX;
      let substituted = false;
      if (!has && names.length) {
        const chosen = deseq.rnaByDataset[dataset.id];
        rna = chosen && names.indexOf(chosen) >= 0 ? chosen : names.slice().sort(function (left, right) {
          return similarity(right, comparison.rnaX) - similarity(left, comparison.rnaX) || left.localeCompare(right);
        })[0];
        substituted = true;
      }
      return { dataset: dataset, rnaX: rna, rnaY: rna, options: has ? [] : names, substituted: substituted, missing: false };
    });
  }

  // an empty or non-numeric field is NaN (Number("") would be 0)
  function fieldNumber(value) {
    const text = String(value == null ? "" : value).trim();
    return text && Number.isFinite(Number(text)) ? Number(text) : NaN;
  }

  function parameters(deseq) {
    const minCount = fieldNumber(deseq.minCount);
    const radius = fieldNumber(deseq.radius);
    const padjCutoff = fieldNumber(deseq.padjCutoff);
    const errors = [];
    if (!Number.isInteger(minCount) || minCount < 0) {
      errors.push("Min count must be a non-negative integer: enter a whole number ≥ 0 in \u201cTest cells with total count above\u201d, such as 2.");
    }
    if (!Number.isInteger(radius) || radius < 0) {
      errors.push("Merge range must be a non-negative integer (nt): enter a whole number ≥ 0 in \u201cMerge range (nt)\u201d, such as 100.");
    }
    if (!(padjCutoff > 0 && padjCutoff <= 1)) {
      errors.push("The padj cutoff must be between 0 and 1: enter a number above 0 and at most 1 in \u201cSignificant if padj below\u201d, such as 0.05.");
    }
    return { minCount: minCount, radius: radius, padjCutoff: padjCutoff, alpha: 0.01, binSize: BIN, errors: errors };
  }

  function inputKey(comparison) {
    if (hasUnassigned(comparison)) return null;
    const deseq = ensure(comparison);
    return JSON.stringify([rnaPlan(comparison).map(function (plan) {
      return [plan.dataset.id, plan.dataset.condition, plan.rnaX, plan.rnaY, plan.dataset.summary && plan.dataset.summary.validRecords,
        fingerprint(plan.dataset), plan.dataset.label, plan.dataset.fileName];
    }), comparison.rnaX, comparison.rnaY, comparison.conditionALabel, comparison.conditionBLabel,
    deseq.minCount, deseq.radius, deseq.padjCutoff, "hyb-target-rna"]);
  }

  // ---- formatting

  // Keep the map, legend and exports tied to the run even while edits are pending.
  function resultView(comparison, result) {
    return Object.assign({}, comparison, {
      rnaX: result.rna ? result.rna.x : comparison.rnaX,
      rnaY: result.rna ? result.rna.y : comparison.rnaY,
      conditionALabel: result.labels ? result.labels.A : comparison.conditionALabel,
      conditionBLabel: result.labels ? result.labels.B : comparison.conditionBLabel
    });
  }

  function esc(value) {
    return String(value == null ? "" : value).replace(/[&<>"']/g, function (ch) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#039;" }[ch];
    });
  }

  const integerFormat = new Intl.NumberFormat("en-US");
  const percentFormat = new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 0 });
  const fixedFormats = {};

  function num(value) {
    return integerFormat.format(Number(value || 0));
  }

  // How the size factors were made, and the library sizes they came from;
  // results saved before target-RNA library sizes used median-of-ratios.
  function normalizationRows(s, separator) {
    return [
      ["Normalization", s.normalization || "median-of-ratios"],
      ["Target-RNA library sizes", s.librarySizes ? s.librarySizes.map(num).join(separator) : "Not supplied"]
    ];
  }

  function padjText(value) {
    if (!Number.isFinite(value)) {
      return "NA";
    }
    return value < 1e-3 ? value.toExponential(2) : value.toPrecision(3);
  }

  function fixed(value, digits) {
    if (!Number.isFinite(value)) {
      return "NA";
    }
    fixedFormats[digits] = fixedFormats[digits] || new Intl.NumberFormat("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
    return fixedFormats[digits].format(value);
  }

  // "1.2 s" with a non-breaking space before the unit
  function seconds(ms) {
    return fixed(Number(ms || 0) / 1000, 1) + "\u00a0s";
  }

  // ---- card

  function renderCard(state) {
    const comparison = state.comparison || {};
    const deseq = ensure(comparison);
    const check = eligibility(comparison);
    const plan = rnaPlan(comparison);
    const labelA = comparison.conditionALabel || "Condition A";
    const labelB = comparison.conditionBLabel || "Condition B";
    const result = deseq.result;
    const running = deseq.status === "running";
    const stale = result && result.inputKey !== inputKey(comparison);
    // the help of each field is shown under the grid (one line per field) and
    // read with it through aria-describedby
    const field = function (label, key, value) {
      return '<label class="control-field"><span>' + esc(label) + '</span><input type="number" name="deseq-' + key + '" autocomplete="off" value="' + esc(value) + '" data-feature="deseq-control" data-key="' + key + '"' +
        (key === "padjCutoff" ? ' inputmode="decimal" min="0" max="1" step="0.01"' : ' inputmode="numeric" min="0" step="1"') + ' aria-describedby="deseq-help-' + key + '"></label>';
    };
    const help = function (key, label, text) {
      return '<span id="deseq-help-' + key + '"><strong>' + esc(label) + ":</strong> " + esc(text) + "</span>";
    };
    const out = [
      '<section class="data-card deseq-card" id="deseq-card">',
      '<div class="card-title-row"><div><h2>A · Differential test (DESeq2 Wald test)</h2><span class="card-note">Which contacts differ between ' +
        esc(labelA) + ' and ' + esc(labelB) + '? The test uses 10-nt cells above the count threshold and merges significant neighbours into interactions.</span></div><span class="card-kicker">' +
        num(check.nA) + ' + ' + num(check.nB) + ' replicates</span></div>',
      '<div class="comparison-control-grid">',
      field("Test cells with total count above", "minCount", deseq.minCount),
      field("Merge range (nt)", "radius", deseq.radius),
      field("Significant if padj below", "padjCutoff", deseq.padjCutoff),
      '</div>',
      '<p class="card-note deseq-field-help">' + [
        help("minCount", "Total count", "sum across all included samples."),
        help("radius", "Merge range", "merge significant cells into a stronger cell in the same direction if both axes are within range."),
        help("padjCutoff", "padj", "adjusted p-value. Independent filtering uses α = 0.01.")
      ].join(" ") + "</p>",
      '<div class="deseq-include"><span class="card-note">Samples in the test:</span>' + (comparison.datasets || []).map(function (dataset) {
        // a dataset with no condition is left out by assignedDatasets
        const assigned = dataset.condition === "A" || dataset.condition === "B";
        const on = assigned && !(deseq.excluded || {})[dataset.id];
        return '<label class="deseq-include-item"><input type="checkbox" data-feature="deseq-include" data-dataset-id="' + esc(dataset.id) + '"' + (on ? " checked" : "") + (assigned ? "" : " disabled") + "> " +
          esc(dataset.label || dataset.fileName || dataset.id) + " <span class=\"card-note\">(" + esc(!assigned ? "not in the test" : dataset.condition === "A" ? labelA : labelB) + ")</span></label>";
      }).join("") + "</div>"
    ];
    const substituted = plan.filter(function (item) { return item.substituted; });
    if (substituted.length) {
      out.push('<div class="deseq-rna-map"><p class="card-note">These samples have no ' + esc(comparison.rnaX) + '; their homodimer map uses another RNA (another strain\'s genome, compared on its own coordinates):</p>');
      substituted.forEach(function (item) {
        out.push('<label class="control-field"><span>' + esc(item.dataset.label || item.dataset.fileName || item.dataset.id) + '</span><select data-feature="deseq-rna" data-dataset-id="' + esc(item.dataset.id) + '">' +
          item.options.map(function (name) { return '<option value="' + esc(name) + '"' + (name === item.rnaX ? " selected" : "") + ">" + esc(name) + "</option>"; }).join("") + "</select></label>");
      });
      out.push("</div>");
    }
    plan.filter(function (item) { return item.missing; }).forEach(function (item) {
      out.push('<p class="notice notice-warning">' + esc(item.dataset.label || item.dataset.fileName) + " has no " + esc(comparison.rnaX) + " × " + esc(comparison.rnaY) + " records; it contributes zero counts.</p>");
    });
    const params = parameters(deseq);
    params.errors.forEach(function (message) { out.push('<p class="notice notice-error">' + esc(message) + "</p>"); });
    labelIssues(comparison).forEach(function (message) { out.push('<p class="notice notice-error" data-deseq-label-issue>' + esc(message) + " The test needs a distinct label for each condition and sample.</p>"); });
    // said before the run; a current result repeats it beside its numbers
    const caveat = check.ok ? replicateCaveat(check.nA, check.nB, labelA, labelB) : "";
    if (caveat && !(result && !stale)) {
      out.push('<p class="notice notice-warning" data-deseq-caveat>' + esc(caveat) + "</p>");
    }
    out.push('<div class="control-actions">' +
      (running
        // aria-disabled, not disabled: the Run button pressed from the
        // keyboard becomes this one and keeps focus while the test runs
        ? '<button class="button" type="button" aria-disabled="true" data-focus-key="deseq-run">Running…</button><button class="quiet-button" type="button" data-feature-action="deseq-cancel" data-focus-key="deseq-run">Cancel</button>'
        : '<button class="button" type="button" data-feature-action="deseq-run" data-focus-key="deseq-run"' + (check.ok && !params.errors.length ? "" : " disabled") + ">Run differential test</button>") +
      '<span class="control-hint" data-deseq-progress aria-live="polite">' + esc(running ? deseq.progress || "Starting…" : (check.ok ? "" : check.reason)) + "</span></div>");
    if (deseq.error) {
      out.push('<p class="notice notice-error">' + esc(deseq.error) + "</p>");
    }
    if (result) {
      const view = resultView(comparison, result);
      out.push(renderResult(view, deseq, result, stale, view.conditionALabel || labelA, view.conditionBLabel || labelB));
    }
    const methodOpen = window.Hyb2OpenSections && window.Hyb2OpenSections["deseq-method"] ? " open" : "";
    out.push('<details class="comparison-note-details deseq-method" data-open-key="deseq-method"' + methodOpen + '><summary>Method and check against R</summary><p class="card-note">DESeq2 1.46 Wald test with size factors from each sample\'s target-RNA library size (its records with either arm on RNA X) over their geometric mean; Cox-Reid gene-wise dispersions, a parametric trend with local fallback, MAP shrinkage, Cook\'s filtering with three or more replicates, outlier replacement and refit with seven or more, independent filtering at alpha 0.01 and Benjamini-Hochberg. Significant cells are then merged by padj with hyb2_compare\'s greedy merge (Total count and Merge range are its -m and -r). Checked against R DESeq2 1.46 with R\'s median-of-ratios size factors: on the ZIKV virion comparison it finds the same 83,023 significant cells and the same counts of merged interactions (668 / 1,725) at padj &lt; 0.05.</p></details>');
    out.push("</section>");
    return out.join("");
  }

  function shownRows(result, show) {
    return result.interactions.filter(function (row) {
      return show === "both" || (show === "up" ? row.direction === "up" : row.direction === "down");
    });
  }

  // The map's text equivalent (canvas aria-describedby): the shown range and
  // what it holds. Updated in place when the view is zoomed or panned.
  function mapSummary(comparison, deseq, result, labelA, labelB) {
    const show = deseq.show || "both";
    const full = mapLength(result);
    const view = mapViews.get(result) || { x: 0, y: 0, span: full };
    const inView = function (x, y) { return x >= view.x && x < view.x + view.span && y >= view.y && y < view.y + view.span; };
    let up = 0;
    let down = 0;
    eachCell(result, show, function (x, y, colour) {
      if (inView(x, y)) {
        if (colour === RED) { up += 1; } else { down += 1; }
      }
    });
    const merged = shownRows(result, show).filter(function (row) { return inView(row.x, row.y); }).length;
    const range = function (start) { return num(start) + "–" + num(start + view.span) + "\u00a0nt"; };
    return (view.span < full ? "Zoomed to " : "Showing ") + (comparison.rnaX || "RNA X") + " " + range(view.x) + " (arm 1) × " +
      (comparison.rnaY || comparison.rnaX || "RNA Y") + " " + range(view.y) + " (arm 2)" + (view.span < full ? " of " + num(full) + "\u00a0nt" : "") + ": " +
      num(up + down) + " significant cells (" + num(up) + " higher in " + labelA + ", " + num(down) + " higher in " + labelB + "), " +
      num(merged) + " merged interactions.";
  }

  function renderResult(comparison, deseq, result, stale, labelA, labelB) {
    const s = result.summary;
    const show = deseq.show || "both";
    const rows = shownRows(result, show).slice().sort(function (left, right) { return left.padj - right.padj; });
    const selected = deseq.selected;
    const out = [];
    if (stale) {
      out.push('<p class="notice notice-warning">Samples, conditions or parameters changed after this result was computed; run the test again to update it.</p>');
    }
    if (resultCaveat(result)) {
      out.push('<p class="notice notice-warning" data-deseq-caveat>' + esc(resultCaveat(result)) + "</p>");
    }
    out.push('<dl class="selection-stats deseq-stats">' + [
      ["Cells tested", num(s.cellsTested) + " of " + num(s.cellsTotal) + " (the rest have a total count of " + num(s.parameters.minCount) + " or less)"],
      ["Significant (padj < " + s.parameters.padjCutoff + ")", num(s.significant) + " cells"],
      ["Higher in " + labelA, num(s.significantUp) + " cells · " + num(s.interactionsUp) + " interactions"],
      ["Higher in " + labelB, num(s.significantDown) + " cells · " + num(s.interactionsDown) + " interactions"]
    ].concat(normalizationRows(s, " · "), [
      ["Size factors", s.sizeFactors.map(function (value) { return fixed(value, 4); }).join(" · ")],
      ["Run time", seconds(s.timings.workerMs || s.timings.totalMs)]
    ]).map(function (entry) { return "<div><dt>" + esc(entry[0]) + "</dt><dd>" + esc(entry[1]) + "</dd></div>"; }).join("") + "</dl>");
    out.push('<div class="card-title-row deseq-panel-title"><div><h3>A · Differential coverage map</h3><span class="card-note">Significant 10-nt cells (padj &lt; ' + esc(s.parameters.padjCutoff) +
      '). Vermilion: higher in ' + esc(labelA) + '. Cyan: higher in ' + esc(labelB) + '. Opacity increases with −log₁₀(padj), up to 20. Select a cell to inspect its merged interaction.</span></div>' +
      '<label class="control-field deseq-show"><span>Show</span><select data-feature="deseq-control" data-key="show">' +
      [["both", "Both directions"], ["up", "Higher in " + labelA], ["down", "Higher in " + labelB]].map(function (option) {
        return '<option value="' + option[0] + '"' + (option[0] === show ? " selected" : "") + ">" + esc(option[1]) + "</option>";
      }).join("") + "</select></label></div>");
    out.push('<div class="inline-actions">' + [["in", "Zoom in"], ["out", "Zoom out"], ["reset", "Reset zoom"]].map(function (item) {
      return '<button class="quiet-button" type="button" data-feature-action="deseq-zoom" data-zoom="' + item[0] + '">' + item[1] + '</button>';
    }).join("") + '<span class="card-note" id="deseq-map-keys">Ctrl/⌘&nbsp;+&nbsp;scroll to zoom · drag to pan · double-click to reset; focused map: arrow keys pan, +&nbsp;/&nbsp;− zoom, 0 resets, Enter picks the interaction nearest the centre</span></div>');
    out.push('<div class="canvas-wrap deseq-canvas-wrap"><canvas id="deseq-panel-canvas" class="deseq-canvas" width="640" height="640" tabindex="0" role="img" aria-label="Differential coverage map" aria-describedby="deseq-map-summary deseq-map-keys"></canvas></div>');
    out.push('<p class="card-note deseq-map-summary" id="deseq-map-summary" aria-live="polite">' + esc(mapSummary(comparison, deseq, result, labelA, labelB)) + "</p>");
    // K2: the card's downloads sit in one Export menu; "Use in arc map" is an action
    out.push('<div class="inline-actions"><button class="button" type="button" data-feature-action="deseq-use-arcmap">Use in arc map</button>' +
      '<details class="export-menu card-export-menu"><summary class="button button-secondary">Export</summary><div class="export-menu-list" role="menu">' +
      '<button class="export-menu-item" type="button" role="menuitem" data-feature-action="deseq-download-svg">Download map SVG</button>' +
      '<button class="export-menu-item" type="button" role="menuitem" data-feature-action="deseq-download-png">Download map PNG</button>' +
      '<button class="export-menu-item" type="button" role="menuitem" data-feature-action="deseq-export-interactions">Export interactions TSV</button>' +
      '<button class="export-menu-item" type="button" role="menuitem" data-feature-action="deseq-export-significant">Export significant cells TSV</button>' +
      '</div></details></div>');
    if (window.Hyb2Batch) out.push(window.Hyb2Batch.renderMaps(comparison, stale));
    out.push('<p class="card-note">Select a cell in the effect map to check each sample’s count. One replicate can drive a significant result, especially at low counts.</p>');
    if (deseq.arcMapFed && !stale) {
      out.push('<p class="card-note">The arc map (C) now draws these merged interactions, and panels D to G follow from it. Each uses its own padj cutoff (0.01 by default), so they can show fewer interactions than this table.</p>');
    }
    const listed = Math.min(rows.length, Math.max(TABLE_ROWS, Number(deseq.tableRows) || TABLE_ROWS));
    out.push('<div class="card-title-row"><h3>Merged interactions</h3><span class="card-note">' + num(rows.length) + " shown by padj" +
      (rows.length > listed ? " (first " + num(listed) + " listed; the TSV has all)" : "") + "</span></div>");
    if (!rows.length) {
      out.push('<p class="card-note">No significant interaction in this direction.</p>');
    } else {
      out.push('<div class="data-table-wrap deseq-table"><table class="data-table"><thead class="nowrap"><tr><th>Higher in</th><th class="num">Arm 1 <span class="unit">x, nt</span></th><th class="num">Arm 2 <span class="unit">y, nt</span></th><th class="num">log2 ' + esc(labelA) + '/' + esc(labelB) + '</th><th class="num">padj</th><th class="num">Mean count <span class="unit">normalised</span></th></tr></thead><tbody>' +
        rows.slice(0, listed).map(function (row) {
          const key = row.direction + ":" + row.x + ":" + row.y;
          return '<tr class="' + (selected === key ? "is-selected" : "") + '" data-feature-action="deseq-select" data-key="' + esc(key) + '" tabindex="0"><td>' +
            esc(row.direction === "up" ? labelA : labelB) + '</td><td class="num">' + num(row.x) + "–" + num(row.x + BIN - 1) + '</td><td class="num">' + num(row.y) + "–" + num(row.y + BIN - 1) +
            '</td><td class="num">' + fixed(row.log2FoldChange, 2) + '</td><td class="num">' + padjText(row.padj) + '</td><td class="num">' + fixed(row.baseMean, 1) + "</td></tr>";
        }).join("") + "</tbody></table></div>");
      if (rows.length > listed) {
        out.push('<div class="inline-actions"><button class="quiet-button" type="button" data-feature-action="deseq-table-more">Show ' +
          num(Math.min(TABLE_ROWS, rows.length - listed)) + " more</button><span class=\"card-note\">" + num(rows.length - listed) + " not listed yet</span></div>");
      }
    }
    return out.join("");
  }

  // ---- drawing (canvas and SVG share the geometry)

  function mapLength(result) {
    return Math.max(BIN, (result.summary.maxCoordinate || 0) + BIN);
  }

  function niceStep(span) {
    let step = Math.pow(10, Math.floor(Math.log10(Math.max(span, 1) / 5)));
    [1, 2, 5, 10].some(function (m) {
      if (span / (step * m) <= 6) {
        step *= m;
        return true;
      }
      return false;
    });
    return step;
  }

  const mapViews = new WeakMap();
  function changeMapView(result, factor, fx, fy, dx, dy) {
    const full = mapLength(result), old = mapViews.get(result) || { x: 0, y: 0, span: full };
    const span = Math.max(BIN, Math.min(full, Math.round(old.span * factor / BIN) * BIN));
    const clamp = function (value) { return Math.max(0, Math.min(full - span, Math.round(value / BIN) * BIN)); };
    const view = { x: clamp(old.x + (old.span - span) * fx + dx * old.span), y: clamp(old.y + (old.span - span) * fy + dy * old.span), span: span };
    mapViews.set(result, view);
    return view;
  }

  function geometry(width, height, length, view) {
    const xStart = view ? view.x : 0, yStart = view ? view.y : 0;
    length = view ? view.span : length;
    const left = 58;
    const top = 40;
    // below the map: tick labels, the axis title and the colour bar
    const size = Math.max(60, Math.min(width - left - 16, height - top - BOTTOM_SPACE));
    return {
      left: left, top: top, size: size, length: length, xStart: xStart, yStart: yStart,
      contains: function (x, y) { return x >= xStart && x < xStart + length && y >= yStart && y < yStart + length; },
      x: function (v) { return left + (v - xStart) / length * size; },
      y: function (v) { return top + (1 - (v - yStart) / length) * size; },
      cell: Math.max(0.6, BIN / length * size)
    };
  }

  function screenColours() {
    if (typeof document === "undefined" || typeof getComputedStyle !== "function") {
      return PRINT;
    }
    const style = getComputedStyle(document.documentElement);
    const token = function (name, fallback) { return style.getPropertyValue(name).trim() || fallback; };
    return {
      background: token("--surface-subtle", PRINT.background), ink: token("--ink", PRINT.ink), muted: token("--muted", PRINT.muted),
      line: token("--line-strong", PRINT.line), selection: token("--ink", PRINT.selection),
      red: RED, blue: BLUE
    };
  }

  function rgbOf(colour) {
    const hex = /^#([0-9a-f]{6})$/i.exec(colour);
    if (hex) {
      return [0, 2, 4].map(function (i) { return parseInt(hex[1].slice(i, i + 2), 16); });
    }
    const parts = /rgba?\(([^)]+)\)/.exec(colour);
    return parts ? parts[1].split(",").slice(0, 3).map(Number) : [255, 255, 255];
  }

  // cells to draw, least significant first (as Desktop: strongest on top)
  function eachCell(result, show, visit, colours) {
    const c = colours || PRINT;
    const s = result.significant;
    for (let i = s.x.length - 1; i >= 0; i -= 1) {
      const lfc = s.log2FoldChange[i];
      if (!(lfc > 0) && !(lfc < 0)) {
        continue;
      }
      if ((show === "up" && lfc < 0) || (show === "down" && lfc > 0)) {
        continue;
      }
      const padj = s.padj[i] > 0 ? Math.max(s.padj[i], 1e-300) : 1e-300;
      const strength = Math.min(1, -Math.log10(padj) / 20);
      visit(s.x[i], s.y[i], lfc > 0 ? c.red : c.blue, 0.2 + 0.8 * strength);
    }
  }

  // Long condition names: the title is cut with an ellipsis to the canvas.
  function fitTitle(context, text, room) {
    if (typeof context.measureText !== "function" || context.measureText(text).width <= room) {
      return text;
    }
    let cut = text.length;
    while (cut > 1 && context.measureText(text.slice(0, cut) + "\u2026").width > room) {
      cut -= 1;
    }
    return text.slice(0, cut) + "\u2026";
  }

  function drawPanel(context, width, height, comparison, result, show, selectedRow, colours) {
    const palette = colours || PRINT;
    const g = geometry(width, height, mapLength(result), mapViews.get(result));
    context.fillStyle = palette.background;
    context.fillRect(0, 0, width, height);
    context.fillStyle = palette.ink;
    context.font = "600 13px Inter, Arial, sans-serif";
    context.textAlign = "left";
    const title = "Differential coverage map · " + (comparison.conditionALabel || "Condition A") + " vs " + (comparison.conditionBLabel || "Condition B");
    context.fillText(fitTitle(context, title, width - g.left - 8), g.left, 20);
    context.strokeStyle = palette.line;
    context.lineWidth = 1;
    context.strokeRect(g.left - 0.5, g.top - 0.5, g.size + 1, g.size + 1);
    eachCell(result, show, function (x, y, colour, alpha) {
      if (!g.contains(x, y)) { return; }
      context.fillStyle = "rgba(" + colour[0] + "," + colour[1] + "," + colour[2] + "," + alpha.toFixed(3) + ")";
      context.fillRect(g.x(x), g.y(y + BIN), g.cell, g.cell);
    }, palette);
    if (selectedRow && g.contains(selectedRow.x, selectedRow.y)) {
      const r = Number(comparison.deseq && comparison.deseq.radius) || 0;
      context.strokeStyle = palette.selection;
      context.lineWidth = 1.5;
      const x0 = g.x(Math.max(0, selectedRow.x - r));
      const y0 = g.y(selectedRow.y + BIN + r);
      context.strokeRect(x0, y0, g.x(selectedRow.x + BIN + r) - x0, g.y(Math.max(0, selectedRow.y - r)) - y0);
    }
    axes(g, function (kind, a, b, c, d, text, anchor) {
      if (kind === "line") {
        context.strokeStyle = palette.line;
        context.beginPath();
        context.moveTo(a, b);
        context.lineTo(c, d);
        context.stroke();
      } else {
        context.fillStyle = palette.muted;
        context.font = "11px Inter, Arial, sans-serif";
        context.textAlign = anchor;
        if (kind === "vtext") {
          context.save();
          context.translate(a, b);
          context.rotate(-Math.PI / 2);
          context.fillText(text, 0, 0);
          context.restore();
        } else {
          context.fillText(text, a, b);
        }
      }
    }, comparison);
    if (legendKit()) {
      legendKit().legend.drawCanvas(context, legendOptions(g, comparison, palette));
    }
  }

  // axis ticks and labels through a small drawing callback
  function axes(g, draw, comparison) {
    const step = niceStep(g.length);
    for (let v = Math.ceil(g.xStart / step) * step; v <= g.xStart + g.length; v += step) {
      draw("line", g.x(v), g.top + g.size, g.x(v), g.top + g.size + 5);
      draw("text", g.x(v), g.top + g.size + 18, 0, 0, String(v), "center");
    }
    for (let v = Math.ceil(g.yStart / step) * step; v <= g.yStart + g.length; v += step) {
      draw("line", g.left - 5, g.y(v), g.left, g.y(v));
      draw("text", g.left - 8, g.y(v) + 4, 0, 0, String(v), "right");
    }
    draw("text", g.left + g.size / 2, g.top + g.size + 36, 0, 0, (comparison.rnaX || "RNA X") + " position (nt, arm 1)", "center");
    draw("vtext", 13, g.top + g.size / 2, 0, 0, (comparison.rnaY || comparison.rnaX || "RNA Y") + " position (nt, arm 2)", "center");
    const labelA = comparison.conditionALabel || "Condition A";
    const labelB = comparison.conditionBLabel || "Condition B";
    if (!legendKit()) {
      draw("text", g.left, g.top + g.size + 54, 0, 0, "Vermilion: higher in " + labelA + "   Cyan: higher in " + labelB + "   Opacity: 0.2 at padj 1, full at 1e-20", "left");
    }
  }

  function legendKit() {
    return typeof window !== "undefined" && window.Hyb2UiKit && window.Hyb2UiKit.legend ? window.Hyb2UiKit : null;
  }

  // K1 colour bar: signed −log10 padj, the colour giving the direction and
  // the opacity the strength, as the cells are drawn (over the background)
  function legendOptions(g, comparison, colours) {
    const c = colours || PRINT;
    const base = rgbOf(c.background);
    const tint = function (colour, alpha) {
      return "rgb(" + colour.map(function (v, i) { return Math.round(base[i] + (v - base[i]) * alpha); }).join(",") + ")";
    };
    return {
      kind: "diverging",
      min: -PADJ_FULL,
      max: PADJ_FULL,
      ticks: [-PADJ_FULL, -PADJ_FULL / 2, 0, PADJ_FULL / 2, PADJ_FULL],
      colorAt: function (t) {
        const signed = 2 * t - 1;
        const strength = Math.abs(signed);
        return strength < 1e-6 ? "rgb(" + base.join(",") + ")" : tint(signed > 0 ? c.red : c.blue, 0.2 + 0.8 * strength);
      },
      format: function (value) { return (Math.abs(value) >= PADJ_FULL ? "≥ " : "") + Math.abs(value); },
      title: "−log10 padj (opacity); colour: direction",
      lowLabel: "Higher in " + (comparison.conditionBLabel || "Condition B"),
      highLabel: "Higher in " + (comparison.conditionALabel || "Condition A"),
      orientation: "horizontal",
      x: g.left,
      y: g.top + g.size + 46,
      width: Math.min(280, g.size),
      height: 10,
      ink: c.ink,
      muted: c.muted,
      font: "Inter, Arial, sans-serif"
    };
  }

  function draw(state, api) {
    const canvas = typeof document !== "undefined" && document.getElementById("deseq-panel-canvas");
    const deseq = state.comparison && state.comparison.deseq;
    if (!canvas || !deseq || !deseq.result) {
      return;
    }
    const comparison = resultView(state.comparison, deseq.result);
    const rect = canvas.getBoundingClientRect();
    const dpr = Math.max(1, Math.min(2, window.devicePixelRatio || 1));
    const width = Math.max(280, Math.round(rect.width || 640));
    const height = Math.max(280, Math.round(rect.height || 640));
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    const context = canvas.getContext("2d");
    context.setTransform(dpr, 0, 0, dpr, 0, 0);
    drawPanel(context, width, height, comparison, deseq.result, deseq.show || "both", selectedInteraction(deseq), screenColours());
    let drag = null;
    const point = function (event) {
      const box = canvas.getBoundingClientRect(), g = geometry(width, height, mapLength(deseq.result), mapViews.get(deseq.result));
      return { x: event.clientX - box.left, y: event.clientY - box.top, g: g };
    };
    const redraw = function () {
      drawPanel(context, width, height, comparison, deseq.result, deseq.show || "both", selectedInteraction(deseq), screenColours());
      const summary = document.getElementById("deseq-map-summary");
      if (summary) {
        summary.textContent = mapSummary(comparison, deseq, deseq.result, comparison.conditionALabel || "Condition A", comparison.conditionBLabel || "Condition B");
      }
    };
    // pick the merged interaction nearest a map position (nt), within the
    // merge range the shown result was computed with, not the live input
    const pick = function (x, y, g) {
      const rows = shownRows(deseq.result, deseq.show || "both");
      let best = null;
      let bestDistance = Infinity;
      rows.forEach(function (row) {
        const d = Math.max(Math.abs(row.x + BIN / 2 - x), Math.abs(row.y + BIN / 2 - y));
        if (d < bestDistance) {
          bestDistance = d;
          best = row;
        }
      });
      const parameters = deseq.result.summary && deseq.result.summary.parameters || {};
      const range = Number(parameters.range);
      if (best && bestDistance <= Math.max(Number.isFinite(range) ? range : Number(deseq.radius) || 0, 10, 4 * g.length / g.size)) {
        deseq.selected = best.direction + ":" + best.x + ":" + best.y;
        if (api) {
          api.render();
        }
        return true;
      }
      return false;
    };
    // A plain wheel scrolls the page; Ctrl/⌘ + wheel (or a wheel over the
    // focused map) zooms, as on the other maps.
    canvas.onwheel = function (event) {
      if (!event.ctrlKey && !event.metaKey && document.activeElement !== canvas) { return; }
      const p = point(event), fx = (p.x - p.g.left) / p.g.size, fy = 1 - (p.y - p.g.top) / p.g.size;
      if (fx < 0 || fx > 1 || fy < 0 || fy > 1) { return; }
      event.preventDefault();
      changeMapView(deseq.result, event.deltaY > 0 ? 1.35 : .74, fx, fy, 0, 0);
      redraw();
    };
    canvas.onpointerdown = function (event) {
      if (event.button !== 0) { return; }
      const p = point(event);
      if (p.x < p.g.left || p.x > p.g.left + p.g.size || p.y < p.g.top || p.y > p.g.top + p.g.size) { return; }
      drag = { x: p.x, y: p.y, moved: false, view: mapViews.get(deseq.result) };
      canvas.setPointerCapture(event.pointerId);
    };
    canvas.onpointermove = function (event) {
      if (!drag) { return; }
      const p = point(event);
      if (Math.hypot(p.x - drag.x, p.y - drag.y) < 4) { return; }
      if (drag.view) { mapViews.set(deseq.result, drag.view); } else { mapViews.delete(deseq.result); }
      changeMapView(deseq.result, 1, .5, .5, (drag.x - p.x) / p.g.size, (p.y - drag.y) / p.g.size);
      drag.moved = true;
      redraw();
    };
    canvas.onpointercancel = function () { drag = null; };
    canvas.ondblclick = function () { mapViews.delete(deseq.result); redraw(); };
    canvas.onpointerup = function (event) {
      const moved = drag && drag.moved;
      drag = null;
      if (canvas.hasPointerCapture(event.pointerId)) { canvas.releasePointerCapture(event.pointerId); }
      if (moved) { return; }
      const box = canvas.getBoundingClientRect();
      const g = geometry(width, height, mapLength(deseq.result), mapViews.get(deseq.result));
      const x = g.xStart + (event.clientX - box.left - g.left) / g.size * g.length;
      const y = g.yStart + (1 - (event.clientY - box.top - g.top) / g.size) * g.length;
      if (!g.contains(x, y)) { return; }
      pick(x, y, g);
    };
    // keyboard: arrows pan a tenth of the view, + / − zoom about the centre,
    // 0 resets, Enter / Space picks the interaction nearest the centre
    canvas.onkeydown = function (event) {
      if (event.altKey || event.ctrlKey || event.metaKey) { return; }
      const pan = { ArrowLeft: [-0.1, 0], ArrowRight: [0.1, 0], ArrowUp: [0, 0.1], ArrowDown: [0, -0.1] }[event.key];
      if (pan) {
        changeMapView(deseq.result, 1, .5, .5, pan[0], pan[1]);
      } else if (event.key === "+" || event.key === "=") {
        changeMapView(deseq.result, .5, .5, .5, 0, 0);
      } else if (event.key === "-" || event.key === "_") {
        changeMapView(deseq.result, 2, .5, .5, 0, 0);
      } else if (event.key === "0") {
        mapViews.delete(deseq.result);
      } else if (event.key === "Enter" || event.key === " ") {
        event.preventDefault();
        const g = geometry(width, height, mapLength(deseq.result), mapViews.get(deseq.result));
        if (!pick(g.xStart + g.length / 2, g.yStart + g.length / 2, g) && api && api.showToast) {
          api.showToast("No merged interaction near the centre of the map. Pan with the arrow keys or zoom out with −, then press Enter again.");
        }
        return;
      } else {
        return;
      }
      event.preventDefault();
      redraw();
    };
  }

  function selectedInteraction(deseq) {
    if (!deseq.selected || !deseq.result) {
      return null;
    }
    return deseq.result.interactions.find(function (row) { return row.direction + ":" + row.x + ":" + row.y === deseq.selected; }) || null;
  }

  function panelSvg(config, options) {
    const deseq = config.deseq;
    const result = deseq.result;
    const comparison = resultView(config, result);
    const opts = options || {};
    const width = opts.width || 760;
    const height = opts.height || 820;
    const show = opts.show || deseq.show || "both";
    const g = geometry(width, height, mapLength(result), mapViews.get(result));
    const parts = [];
    const xml = function (text) { return esc(text); };
    parts.push('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ' + width + " " + height + '" width="' + width + '" height="' + height +
      '" font-family="Inter, Arial, sans-serif" font-size="11" role="img" aria-label="Differential coverage map">');
    parts.push('<rect width="100%" height="100%" fill="#ffffff"/>');
    // P1: long condition labels ran the title past the SVG's right edge; a
    // title wider than the room left is fitted to it (about 7 px a character)
    const title = "Differential coverage map · " + (comparison.conditionALabel || "Condition A") + " vs " + (comparison.conditionBLabel || "Condition B");
    const titleRoom = width - g.left - 12;
    const titleFit = title.length * 7 > titleRoom ? ' textLength="' + titleRoom + '" lengthAdjust="spacingAndGlyphs"' : "";
    parts.push('<text x="' + g.left + '" y="20" font-size="' + (titleFit ? 12 : 13) + '" font-weight="600" fill="#222222"' + titleFit + ">" + xml(title) + "</text>");
    parts.push('<rect x="' + (g.left - 0.5) + '" y="' + (g.top - 0.5) + '" width="' + (g.size + 1) + '" height="' + (g.size + 1) + '" fill="none" stroke="#c7ced6"/>');
    const cells = [];
    eachCell(result, show, function (x, y, colour, alpha) {
      if (g.contains(x, y)) { cells.push([x, y, colour, alpha]); }
    });
    const limit = opts.maxCells || Infinity;
    const start = Math.max(0, cells.length - limit); // the most significant are last
    const w = g.cell.toFixed(2);
    const groups = { red: [], blue: [] };
    for (let k = start; k < cells.length; k += 1) {
      const c = cells[k];
      groups[c[2] === RED ? "red" : "blue"].push('<rect x="' + g.x(c[0]).toFixed(2) + '" y="' + g.y(c[1] + BIN).toFixed(2) + '" width="' + w + '" height="' + w + '" fill-opacity="' + c[3].toFixed(3) + '"/>');
    }
    // keep the drawing order (weakest first) within each colour
    parts.push('<g fill="rgb(' + BLUE.join(",") + ')">' + groups.blue.join("") + "</g>");
    parts.push('<g fill="rgb(' + RED.join(",") + ')">' + groups.red.join("") + "</g>");
    axes(g, function (kind, a, b, c, d, text, anchor) {
      if (kind === "line") {
        parts.push('<line x1="' + a.toFixed(1) + '" y1="' + b.toFixed(1) + '" x2="' + c.toFixed(1) + '" y2="' + d.toFixed(1) + '" stroke="#c7ced6"/>');
      } else {
        const place = kind === "vtext" ? ' transform="translate(' + a.toFixed(1) + " " + b.toFixed(1) + ') rotate(-90)"' : ' x="' + a.toFixed(1) + '" y="' + b.toFixed(1) + '"';
        parts.push("<text" + place + ' text-anchor="' + (anchor === "center" ? "middle" : (anchor === "right" ? "end" : "start")) + '" fill="#6b7280">' + xml(text) + "</text>");
      }
    }, comparison);
    if (legendKit()) {
      parts.push(legendKit().legend.svg(legendOptions(g, comparison)));
    }
    parts.push("</svg>");
    return { svg: parts.join(""), drawn: cells.length - start, total: cells.length };
  }

  // ---- run

  // The target-RNA library size: one per record with an arm on rna, not per
  // arm or covered cell (as the desktop's differential.rna_library_sizes).
  function librarySize(arms, rna) {
    let size = 0;
    for (let row = 0; arms && arms.rnaOne && row < arms.rnaOne.length; row += 1) {
      if (arms.rnaOne[row] === rna || arms.rnaTwo[row] === rna) size += 1;
    }
    return size;
  }

  function collectArms(arms, plan) {
    const total = arms && Array.isArray(arms.index) ? arms.index.length : (arms && arms.rnaOne ? arms.rnaOne.length : 0);
    const out = new Int32Array(total * 4);
    let k = 0;
    for (let row = 0; row < total; row += 1) {
      const one = arms.rnaOne[row];
      const two = arms.rnaTwo[row];
      const forward = one === plan.rnaX && two === plan.rnaY;
      const reverse = plan.rnaX !== plan.rnaY && one === plan.rnaY && two === plan.rnaX;
      if (!forward && !reverse) continue;
      // Validate before assigning to Int32Array: 2^32 + 11 otherwise becomes
      // 11, passes a later sign check, and silently moves the contact.
      for (const value of [arms.oneStart[row], arms.oneEnd[row], arms.twoStart[row], arms.twoEnd[row]]) {
        if (!Number.isInteger(value) || value < 1 || value > 2147483647) {
          throw new Error("comparison arm coordinates must be integers from 1 to 2147483647");
        }
      }
      if (forward) {
        out[k] = arms.oneStart[row]; out[k + 1] = arms.oneEnd[row]; out[k + 2] = arms.twoStart[row]; out[k + 3] = arms.twoEnd[row];
        k += 4;
      } else {
        out[k] = arms.twoStart[row]; out[k + 1] = arms.twoEnd[row]; out[k + 2] = arms.oneStart[row]; out[k + 3] = arms.oneEnd[row];
        k += 4;
      }
    }
    return out.slice(0, k);
  }

  function setProgress(deseq, text) {
    deseq.progress = text;
    const node = typeof document !== "undefined" && document.querySelector("[data-deseq-progress]");
    if (node) {
      node.textContent = text;
    }
  }

  function stopWorker() {
    if (worker) {
      worker.terminate();
      worker = null;
    }
  }

  // Abandon any run in progress: the worker is terminated and a pending
  // arms read, worker message or no-Worker timer finishing later is ignored.
  // With the card's state, a running card goes back to idle.
  function stop(deseq) {
    runToken += 1;
    stopWorker();
    if (deseq && deseq.status === "running") {
      deseq.status = "idle";
      deseq.progress = "";
    }
  }

  function run(state, api) {
    const comparison = state.comparison;
    const deseq = ensure(comparison);
    const check = eligibility(comparison);
    const params = parameters(deseq);
    if (!check.ok || params.errors.length) {
      api.showToast(check.reason || params.errors[0]);
      return;
    }
    if (typeof api.getArms !== "function") {
      deseq.error = "This view cannot read the samples' interaction arms. Reload the page, load the files again on the Data page and run the test again.";
      api.render();
      return;
    }
    stopWorker();
    const token = ++runToken;
    // Neither the arms read nor worker completion may consult live sample metadata.
    const plan = rnaPlan(comparison).map(function (item) {
      const dataset = item.dataset;
      return { rnaX: item.rnaX, rnaY: item.rnaY, dataset: { id: dataset.id, condition: dataset.condition,
        label: dataset.label, fileName: dataset.fileName, sha256: fingerprint(dataset) || null } };
    });
    const rna = { x: comparison.rnaX, y: comparison.rnaY };
    const key = inputKey(comparison);
    const labels = { A: comparison.conditionALabel || "Condition A", B: comparison.conditionBLabel || "Condition B" };
    const started = Date.now();
    deseq.status = "running";
    deseq.error = "";
    deseq.progress = "Reading interaction arms…";
    api.render();
    Promise.all(plan.map(function (item) {
      // every record on RNA X: collectArms keeps the X × Y ones, librarySize counts all
      return Promise.resolve(api.getArms({ datasetIds: [item.dataset.id] }, { rna: item.rnaX }));
    })).then(function (list) {
      if (token !== runToken) {
        return;
      }
      const samples = plan.map(function (item, index) {
        return { name: item.dataset.label || item.dataset.fileName || item.dataset.id, arms: collectArms(list[index], item) };
      });
      const records = samples.map(function (sample) { return sample.arms.length / 4; });
      const librarySizes = plan.map(function (item, index) { return librarySize(list[index], item.rnaX); });
      const empty = plan.filter(function (item, index) { return !librarySizes[index]; });
      if (empty.length) {
        stopWorker();
        deseq.status = "error";
        deseq.error = "Differential test not run: " + empty.map(function (item) {
          return (item.dataset.label || item.dataset.fileName || item.dataset.id) + " has no records on " + item.rnaX;
        }).join("; ") + ". Its target-RNA library size is zero, so size factors cannot be computed; leave it out of the test or choose another RNA.";
        api.render();
        return;
      }
      const conditionOne = plan.map(function (item) { return item.dataset.condition === "A"; });
      const options = { minCount: params.minCount, radius: params.radius, padjCutoff: params.padjCutoff, alpha: params.alpha, binSize: BIN,
        librarySizes: librarySizes, normalization: "hyb-target-rna" };
      const finish = function (result) {
        if (token !== runToken) {
          return;
        }
        stopWorker();
        result.inputKey = key;
        result.labels = labels;
        result.datasets = plan.map(function (item, index) {
          return { id: item.dataset.id, label: item.dataset.label || "", fileName: item.dataset.fileName || "", condition: item.dataset.condition,
            sha256: item.dataset.sha256, rnaX: item.rnaX, rnaY: item.rnaY, records: records[index] };
        });
        result.rna = rna;
        result.elapsedMs = Date.now() - started;
        result.completedAt = new Date().toISOString();
        deseq.result = result;
        deseq.status = "done";
        deseq.selected = null;
        deseq.tableRows = TABLE_ROWS;
        deseq.progress = "";
        // Show completed HYB comparison results without requiring structures.
        // Preserve a manually imported interaction table.
        deseq.arcMapFed = false;
        if (window.Hyb2ArcMap && state.comparison === comparison && comparison.deseq === deseq && key === inputKey(comparison) &&
            (!state.arcMap || !state.arcMap.interactions || state.arcMap.interactions.source === "comparison")) {
          useInArcMap(state, result);
          deseq.arcMapFed = true;
        }
        api.render();
      };
      const fail = function (message) {
        if (token !== runToken) {
          return;
        }
        stopWorker();
        deseq.status = "error";
        deseq.error = "Differential test failed: " + String(message).replace(/\.$/, "") + ". " + RETRY;
        api.render();
      };
      const transfer = samples.map(function (sample) { return sample.arms.buffer; });
      if (typeof Worker === "undefined") {
        setTimeout(function () {
          if (token !== runToken) {
            return;
          }
          try {
            const D = window.Hyb2Deseq;
            finish(D.compare(samples.map(function (sample) { return { name: sample.name, cells: D.binArms(sample.arms, BIN) }; }), conditionOne, options));
          } catch (error) {
            fail(error.message || String(error));
          }
        }, 30);
        return;
      }
      worker = new Worker((window.HYB2_ASSET_BASE || "./") + "deseq.worker.js?build=" + encodeURIComponent(window.HYB2_BUILD && window.HYB2_BUILD.commit || "local"));
      worker.onmessage = function (event) {
        const message = event.data || {};
        if (message.type === "progress") {
          setProgress(deseq, message.detail + (message.fraction != null && message.fraction > 0 ? " · " + percentFormat.format(Math.round(100 * message.fraction) / 100) : "") +
            " · " + seconds(Date.now() - started));
        } else if (message.type === "done") {
          finish(message.result);
        } else if (message.type === "error") {
          fail(message.message);
        }
      };
      worker.onerror = function (event) {
        fail(event && event.message ? event.message : "the worker stopped");
      };
      worker.postMessage({ samples: samples, conditionOne: conditionOne, options: options }, transfer);
      setProgress(deseq, "Binning " + num(records.reduce(function (a, b) { return a + b; }, 0)) + " records…");
    }).catch(function (error) {
      if (token === runToken) {
        deseq.status = "error";
        deseq.error = "Differential test failed: " + (error && error.message ? error.message : String(error)) + ". " + RETRY;
        api.render();
      }
    });
  }

  // ---- actions

  function handleChange(state, element, api) {
    const feature = element.dataset.feature;
    if (feature !== "deseq-control" && feature !== "deseq-rna" && feature !== "deseq-include") {
      return false;
    }
    const deseq = ensure(state.comparison);
    if (feature === "deseq-include") {
      deseq.excluded = Object.assign({}, deseq.excluded);
      if (element.checked) {
        delete deseq.excluded[element.dataset.datasetId];
      } else {
        deseq.excluded[element.dataset.datasetId] = true;
      }
    } else if (feature === "deseq-rna") {
      deseq.rnaByDataset = Object.assign({}, deseq.rnaByDataset);
      deseq.rnaByDataset[element.dataset.datasetId] = element.value;
    } else if (["minCount", "radius", "padjCutoff", "show"].indexOf(element.dataset.key) >= 0) {
      deseq[element.dataset.key] = element.value;
    }
    api.render();
    return true;
  }

  function handleInput(state, element) {
    if (element.dataset.feature !== "deseq-control" || element.dataset.key === "show") {
      return false;
    }
    ensure(state.comparison)[element.dataset.key] = element.value;
    return true;
  }

  function handleAction(state, action, element, api) {
    if (action === "deseq-zoom") {
      const result = state.comparison && state.comparison.deseq && state.comparison.deseq.result;
      if (result) {
        if (element.dataset.zoom === "reset") { mapViews.delete(result); }
        else { changeMapView(result, element.dataset.zoom === "in" ? .5 : 2, .5, .5, 0, 0); }
        api.render();
      }
      return true;
    }

    if (!action || action.indexOf("deseq-") !== 0 || !state.comparison) {
      return false;
    }
    const comparison = state.comparison;
    const deseq = ensure(comparison);
    const result = deseq.result;
    const base = "hyb2-differential";
    if (action === "deseq-run") {
      run(state, api);
    } else if (action === "deseq-cancel") {
      stop();
      deseq.status = "idle";
      deseq.progress = "";
      api.render();
    } else if (!result) {
      api.showToast("Run the differential test first.");
    } else if (action === "deseq-table-more") {
      deseq.tableRows = Math.max(TABLE_ROWS, Number(deseq.tableRows) || TABLE_ROWS) + TABLE_ROWS;
      api.render();
    } else if (action === "deseq-select") {
      deseq.selected = deseq.selected === element.dataset.key ? null : element.dataset.key;
      api.render();
    } else if (action === "deseq-export-interactions") {
      api.download(base + "-interactions.tsv", window.Hyb2Deseq.interactionsToTsv(result.interactions), "text/tab-separated-values");
      api.showToast("Interactions TSV downloaded.");
    } else if (action === "deseq-export-significant") {
      api.download(base + "-significant.tsv", window.Hyb2Deseq.significantToTsv(result.significant), "text/tab-separated-values");
      api.showToast("Significant cells TSV downloaded.");
    } else if (action === "deseq-download-svg") {
      api.download(base + "-map.svg", panelSvg(comparison).svg, "image/svg+xml");
      api.showToast("Differential coverage map SVG downloaded.");
    } else if (action === "deseq-download-png") {
      const canvas = document.createElement("canvas");
      canvas.width = 1600;
      canvas.height = 1640;
      const context = canvas.getContext("2d");
      context.scale(2, 2);
      drawPanel(context, 800, 820, resultView(comparison, result), result, deseq.show || "both", null);
      canvas.toBlob(function (blob) {
        if (blob) {
          api.downloadBlob(base + "-map.png", blob);
          api.showToast("Differential coverage map PNG downloaded.");
        } else {
          api.showToast("This browser could not create the PNG. Try the SVG export instead.");
        }
      }, "image/png");
    } else if (action === "deseq-use-arcmap") {
      if (!window.Hyb2ArcMap) {
        return true;
      }
      useInArcMap(state, result);
      api.render();
      api.showToast("The arc map now draws the " + num(result.interactions.length) + " merged interactions (its own padj filter, " +
        state.arcMap.padj + ", applies).");
      const card = document.querySelector(".arcmap-card");
      if (card && typeof card.scrollIntoView === "function") {
        card.scrollIntoView({ block: "start", behavior: "smooth" });
      }
    } else {
      return false;
    }
    return true;
  }

  // the arc map (and through it the region and folding-energy cards) draws
  // the merged interactions of this result
  function useInArcMap(state, result) {
    state.arcMap = state.arcMap || window.Hyb2ArcMap.defaultState();
    // a table file still being read must not replace these interactions
    if (window.Hyb2ArcMap.cancelLoad) {
      window.Hyb2ArcMap.cancelLoad(state.arcMap, "interactions");
    }
    state.arcMap.interactions = window.Hyb2Deseq.arcMapInteractions(result.interactions,
      "Differential test · " + result.labels.A + " vs " + result.labels.B);
    state.arcMap.interactions.source = "comparison";
    state.arcMap.showStructures = false;
    state.arcMap.errors = Object.assign({}, state.arcMap.errors, { interactions: "" });
    state.arcMap.labelOne = result.labels.A;
    state.arcMap.labelTwo = result.labels.B;
  }

  // ---- reproducibility (parameters JSON, report)

  function parametersReport(comparison) {
    const deseq = comparison && comparison.deseq;
    if (!deseq) {
      return null;
    }
    const params = parameters(deseq);
    const result = deseq.result;
    return {
      method: "DESeq2 1.46 Wald test, condition A (condition_one) vs B, JavaScript port of HYB2 Desktop's numpy port (hyb2analysis.deseq); hyb2_compare interaction merge",
      validation: VALIDATION,
      parameters: { minCount: params.minCount, mergeRange: params.radius, padjCutoff: params.padjCutoff, independentFilteringAlpha: 0.01, binSize: BIN, measure: "record-count",
        normalization: "hyb-target-rna" },
      result: result ? {
        current: result.inputKey === inputKey(comparison),
        completedAt: result.completedAt || null,
        labels: result.labels,
        rna: result.rna,
        datasets: result.datasets,
        // set when one condition had a single replicate (see replicateCaveat)
        caveat: resultCaveat(result) || null,
        summary: result.summary
      } : null
    };
  }

  function reportSection(comparison, helpers) {
    const deseq = comparison && comparison.deseq;
    const result = deseq && deseq.result;
    const h = helpers;
    if (!result) {
      return '<div class="report-subsection"><h3>Differential test (DESeq2)</h3><div class="report-empty">The differential test was not run in this session.</div></div>';
    }
    const s = result.summary;
    const labelA = result.labels.A;
    const labelB = result.labels.B;
    const panel = panelSvg(comparison, { maxCells: REPORT_CELLS, show: "both", width: 640, height: 660 });
    const top = result.interactions.slice().sort(function (left, right) { return left.padj - right.padj; }).slice(0, h.maxRows || 12);
    return [
      resultCaveat(result) ? '<p class="notice notice-warning" data-deseq-caveat>' + h.escape(resultCaveat(result)) + "</p>" : "",
      '<div class="report-grid report-analysis-grid">',
      '<div class="report-subsection"><h3>Differential test (DESeq2 Wald test)</h3>' + h.definitionList([
        ["Datasets", result.datasets.map(function (d) { return (d.label || d.fileName) + " (" + (d.condition === "A" ? labelA : labelB) + ")"; }).join(", ")],
        ["Min count · merge range · padj", s.parameters.minCount + " · " + s.parameters.range + "\u00a0nt · " + s.parameters.padjCutoff],
        ["Cells tested", h.formatNumber(s.cellsTested) + " of " + h.formatNumber(s.cellsTotal)],
        ["Significant cells", h.formatNumber(s.significant) + " (" + h.formatNumber(s.significantUp) + " higher in " + labelA + ", " + h.formatNumber(s.significantDown) + " higher in " + labelB + ")"],
        ["Merged interactions", h.formatNumber(s.interactionsUp) + " higher in " + labelA + ", " + h.formatNumber(s.interactionsDown) + " higher in " + labelB]
      ].concat(normalizationRows(s, ", "), [
        ["Size factors", s.sizeFactors.map(function (v) { return fixed(v, 4); }).join(", ")],
        ["Current inputs", result.inputKey === inputKey(comparison) ? "Yes" : "No (inputs changed after the run)"]
      ])) + "</div>",
      '<div class="report-subsection"><h3>Strongest merged interactions</h3>' + h.table(["Higher in", { label: "x", num: true }, { label: "y", num: true }, { label: "log2 A/B", num: true }, { label: "padj", num: true }], top.map(function (row) {
        return [h.escape(row.direction === "up" ? labelA : labelB), h.formatNumber(row.x), h.formatNumber(row.y), fixed(row.log2FoldChange, 2), padjText(row.padj)];
      })) + "</div>",
      "</div>",
      '<div class="report-visual-wrap"><div class="report-subsection-heading"><h3>A · Differential coverage map</h3><span class="report-note-inline">Vermilion: higher in ' + h.escape(labelA) + ". Cyan: higher in " + h.escape(labelB) + ". Opacity increases with −log₁₀(padj).</span></div>" +
        h.visualBlock(panel.svg, panel.drawn < panel.total ? "Showing the " + h.formatNumber(panel.drawn) + " most significant of " + h.formatNumber(panel.total) + " cells for printing; the page's SVG export has all." : "") + "</div>",
      '<p class="report-note">The differential test is a JavaScript port of HYB2 Desktop\'s numpy port of the DESeq2 1.46 Wald test, run in this browser. ' + h.escape(VALIDATION) + "</p>"
    ].join("");
  }

  window.Hyb2DeseqCard = {
    renderCard: renderCard,
    draw: draw,
    handleAction: handleAction,
    handleChange: handleChange,
    handleInput: handleInput,
    run: run,
    stop: stop,
    panelSvg: panelSvg,
    parameters: parametersReport,
    reportSection: reportSection,
    eligibility: eligibility,
    labelIssues: labelIssues,
    replicateCaveat: replicateCaveat,
    resultCaveat: resultCaveat,
    rnaPlan: rnaPlan,
    inputKey: inputKey,
    librarySize: librarySize,
    collectArms: collectArms
  };
})();
