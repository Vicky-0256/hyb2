(function () {
  "use strict";

  const REPORT_VERSION = "0.5.0";
  const MAX_TABLE_ROWS = 12;
  const MAX_DATASET_ROWS = 15;
  const MAX_VISUAL_CELLS = 4200;
  const SIMILARITY_GREY_PANEL = "#ebebeb"; // ggplot2 theme_grey panel
  const MAX_VISUAL_BINS = 180;
  const numberFormatter = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });

  function render(state) {
    noteExportFocus();
    const context = getReportContext(state || {});
    return [
      '<article class="report-page" data-report-page>',
      renderHero(context),
      renderExportPanel(context, state),
      renderContents(context),
      part("objects", "1", "Analysis objects and status"),
      renderSummary(context),
      renderStatus(context, state),
      part("results", "2", "Main results"),
      renderKeyResults(context),
      part("figures", "3", "Figures and data"),
      when(context, ["interactions"], renderInteractions),
      when(context, ["contact_map"], renderContactMap),
      when(context, ["viewpoint"], renderViewpoint),
      when(context, ["region"], renderRegion),
      when(context, ["comparison", "differential_test", "arc_map", "region_structures", "folding_energy"], renderComparison),
      when(context, ["structure"], renderStructure),
      part("methods", "4", "Methods and sources"),
      renderSource(context),
      renderValidation(context),
      renderFileFormat(),
      renderMethods(),
      when(context, ["literature_search"], renderExternalSources),
      part("limitations", "5", "Limitations and warnings"),
      renderLimitations(context),
      '</article>'
    ].join("");
  }

  function afterRender(state) {
    if (typeof document === "undefined") {
      return;
    }
    settleExportPanel(state);
    announceExport(state);
    measureContents();
    const target = document.querySelector("[data-report-structure-diagram]");
    if (!target || !window.Hyb2StructureUI || typeof window.Hyb2StructureUI.buildStructureDiagram !== "function") {
      return;
    }
    const result = state && state.structure && state.structure.result;
    if (!result) {
      return;
    }
    try {
      const diagram = window.Hyb2StructureUI.buildStructureDiagram(result, null, "arc");
      if (typeof target.replaceChildren === "function") {
        target.replaceChildren(diagram);
      } else {
        while (target.firstChild) {
          target.removeChild(target.firstChild);
        }
        target.appendChild(diagram);
      }
    } catch (error) {
      target.textContent = "The printable structure diagram is unavailable. Use the RNA structure page SVG export.";
    }
  }

  // ---- The sticky Contents panel is one line on a phone, two on a desktop
  // and three beside the sidebar on a tablet, so its height is measured, not
  // assumed: report.css stops a Contents jump (scroll-margin-top of each
  // part heading) just below the panel. The height goes on the article's
  // parent, which the offline HTML copy does not take with it; that copy
  // keeps the stylesheet's own figure.
  let contentsObserver = null;

  function measureContents() {
    if (contentsObserver) {
      contentsObserver.disconnect();
      contentsObserver = null;
    }
    const page = document.querySelector("[data-report-page]");
    const contents = page && typeof page.querySelector === "function" ? page.querySelector(".report-contents") : null;
    const host = page ? page.parentNode : null;
    if (!contents || !host || !host.style || typeof host.style.setProperty !== "function") {
      return;
    }
    const apply = function () {
      const height = Math.ceil(contents.offsetHeight || 0);
      if (height > 0) {
        host.style.setProperty("--report-contents-now", height + "px");
        // P3: report.css's scroll-padding on <html> (the scroller) reads it
        // too, so Tab does not leave a focused control under the panel
        if (document.documentElement && document.documentElement.style) {
          document.documentElement.style.setProperty("--report-contents-now", height + "px");
        }
      }
    };
    apply();
    if (typeof ResizeObserver === "function") {
      contentsObserver = new ResizeObserver(apply);
      contentsObserver.observe(contents);
    }
  }

  // ---- The export panel opens between the hero and the contents, below the
  // fold on a phone, and app.js redraws the whole page for every report
  // action, which leaves focus on <body>. So the panel is brought into view
  // and focused when it opens, a redraw keeps focus on the control that had
  // it, and Close gives focus back to the Export button.
  let exportShown = null;    // the state.reportExport the reader was taken to
  let exportFocus = null;    // the panel control that had focus before this redraw
  let exportClosing = false; // the last click was the panel's Close

  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    // capture phase: app.js closes the panel and redraws in the bubble phase
    document.addEventListener("click", function (event) {
      exportClosing = !!(event.target && event.target.closest && event.target.closest('[data-action="report-export-close"]'));
    }, true);
  }

  // One live region, outside the re-rendered page, says how the export is
  // going (the panel itself is redrawn on every render, so a live region in
  // it would not be announced reliably). Errors are role="alert" in the panel.
  function announceExport(state) {
    const exp = state && state.reportExport || null;
    if (typeof document.querySelector !== "function" || typeof document.createElement !== "function") return;
    let live = document.querySelector("[data-report-export-live]");
    if (!live && document.body && typeof document.body.appendChild === "function") {
      live = document.createElement("div");
      if (!live || typeof live.setAttribute !== "function") return;
      live.className = "visually-hidden";
      live.setAttribute("role", "status");
      live.setAttribute("aria-live", "polite");
      live.setAttribute("data-report-export-live", "");
      document.body.appendChild(live);
    }
    if (!live || typeof live.setAttribute !== "function") return;
    const name = exp && EXPORT_TEXT[exp.audience] ? EXPORT_TEXT[exp.audience][0] : "";
    const text = !exp || exp.audience === "people" ? ""
      : exp.status === "preparing" ? "Preparing the " + name + " export…"
      : exp.status === "ready" ? name + " export ready: " + formatNumber((exp.list || []).length) + " files."
      : "";
    if (live.textContent !== text) live.textContent = text;
  }

  // render() runs while the page it replaces is still in the document
  function noteExportFocus() {
    exportFocus = null;
    const node = typeof document !== "undefined" ? document.activeElement : null;
    if (node && typeof node.closest === "function" && node.closest("[data-report-export-panel]")) {
      exportFocus = { action: node.getAttribute("data-action") || "", path: node.getAttribute("data-path") || "" };
    }
  }

  // whether the first `lead` pixels of a node are on screen, below the header
  function inView(node, lead) {
    const top = node.getBoundingClientRect().top;
    const header = parseFloat(window.getComputedStyle(node).scrollMarginTop) || 0;
    return top >= header - 1 && top + lead <= window.innerHeight;
  }

  function settleExportPanel(state) {
    const exp = state && state.reportExport || null;
    const panel = exp ? document.querySelector("[data-report-export-panel]") : null;
    const focusLost = !document.activeElement || document.activeElement === document.body;
    if (!panel) {
      const opener = exportShown && exportClosing && focusLost ? document.querySelector(".report-export-menu > summary") : null;
      exportShown = null;
      exportClosing = false;
      if (opener) {
        opener.focus({ preventScroll: true });
        if (!inView(opener, opener.offsetHeight)) {
          opener.scrollIntoView({ block: "center", behavior: "instant" });
        }
      }
      return;
    }
    const title = panel.querySelector("[data-report-export-title]") || panel;
    if (exp !== exportShown) {
      exportShown = exp;
      // In view means its heading, description and buttons: 260 px, of a
      // panel that is still preparing too, since its buttons come with the
      // files. Instant: that redraw would cancel a smooth scroll.
      if (!inView(panel, exp.status === "preparing" ? 260 : Math.min(panel.offsetHeight, 260))) {
        panel.scrollIntoView({ block: "start", behavior: "instant" });
      }
      title.focus({ preventScroll: true });
      return;
    }
    if (exportFocus && focusLost) {
      const again = exportFocus.action ? Array.prototype.filter.call(panel.querySelectorAll("[data-action]"), function (node) {
        return node.getAttribute("data-action") === exportFocus.action && (node.getAttribute("data-path") || "") === exportFocus.path && !node.disabled;
      })[0] : null;
      (again || title).focus({ preventScroll: true });
    }
  }

  function getReportContext(state) {
    const source = state || {};
    const reportState = Object.assign({}, source);
    reportState.summary = source.summary || {};
    reportState.filters = Object.assign({}, source.filters || {});
    ["contact", "viewpoint", "region", "comparison", "structure"].forEach(function (key) {
      reportState[key] = source[key] ? Object.assign({}, source[key]) : source[key];
    });

    // Every analysis result below was fetched through the DataProvider by
    // page-data.js (the report route prefetches each page's data); the report
    // never reads HYB rows or files itself.
    const prepared = source.view && source.view.report || null;
    const derived = { contact: false, viewpoint: false, region: false, comparison: false };

    if (reportState.contact && !reportState.contact.matrix && reportState.contact.rnaX && reportState.contact.rnaY) {
      reportState.contact.matrix = { ready: false, reason: "Contact map is still being prepared for the report snapshot.", cells: [] };
    }
    if (reportState.viewpoint && !reportState.viewpoint.results) {
      reportState.viewpoint.results = { ready: false, bins: [], records: [], reason: "Viewpoint is still being prepared for the report snapshot." };
    }
    if (reportState.region && !reportState.region.results) {
      reportState.region.results = { records: [], partners: [], profile: [], support: 0, reason: "Region explorer is still being prepared for the report snapshot." };
    }
    if (reportState.comparison && !reportState.comparison.result) {
      reportState.comparison.result = { ready: false, cells: [], conservedCells: [], reason: reportState.comparison.loading ? "Finish parsing the selected files before generating or exporting a comparison." : "Comparison is still being prepared for the report snapshot." };
    }

    const generatedAt = new Date().toISOString();
    // the result record (results.js) gives every status and key number the
    // report shows, and the exports read the same record
    const record = window.Hyb2Results ? safeCall(function () { return window.Hyb2Results.build(source, { generatedAt: generatedAt }); }, null) : null;
    const fullRecord = record && record.scope.kind === "selected_results"
      ? safeCall(function () { return window.Hyb2Results.build(source, { generatedAt: generatedAt, ignoreSelection: true }); }, record)
      : record;
    return {
      state: reportState,
      record: record,
      fullRecord: fullRecord,
      filteredTotal: prepared ? number(prepared.filteredTotal) : 0,
      filteredRecords: prepared && Array.isArray(prepared.filteredSample) ? prepared.filteredSample : [],
      partnerCounts: prepared && Array.isArray(prepared.partnerCounts) ? prepared.partnerCounts : [],
      derived: derived,
      generatedAt: generatedAt
    };
  }

  function renderHero(context) {
    const summary = context.state.summary || {};
    const fileName = summary.fileName || "Untitled HYB file";
    const scope = context.record && context.record.scope;
    // Source already names the files here. Keep the standalone export description intact.
    const scopeNote = scope && scope.kind === "session_snapshot"
      ? scope.description.replace(" (" + fileName + ")", "") : scope && scope.description;
    return [
      '<header class="report-hero">',
      '  <div class="report-hero-top">',
      '    <div class="report-identity">',
      '      <span class="report-logo-wrap report-logo-light"><img src="' + (window.HYB2_ASSET_BASE || "./") + 'assets/hyb2-logo.png" alt="HYB2" width="147" height="67"></span>',
      '      <span class="report-logo-wrap report-logo-dark"><img src="' + (window.HYB2_ASSET_BASE || "./") + 'assets/hyb2-logo-dark.png" alt="HYB2" width="147" height="67"></span>',
      '      <span><span class="report-product">HYB2 Web Lite</span><span class="report-document-label">Consolidated analysis report</span></span>',
      "    </div>",
      '    <div class="report-actions" role="group" aria-label="Report actions">',
      '      <button class="button" type="button" data-action="print-report">Print / Save PDF</button>',
      '      <details class="export-menu report-export-menu">',
      '        <summary class="button button-secondary">Export</summary>',
      '        <div class="export-menu-list" role="menu" aria-label="Export the report">',
      '          <button class="export-menu-item" type="button" role="menuitem" data-action="report-export" data-audience="people">' + escape(EXPORT_TEXT.people[0]) + '<small>' + escape(EXPORT_TEXT.people[2]) + "</small></button>",
      '          <button class="export-menu-item" type="button" role="menuitem" data-action="report-export" data-audience="package">Result package<small>' + escape(EXPORT_TEXT.package[2]) + "</small></button>",
      "        </div>",
      "      </details>",
      "    </div>",
      "  </div>",
      '  <div class="report-hero-copy">',
      '    <span class="report-kicker">Local session snapshot</span>',
      '    <h1>Analysis report</h1>',
      '    <p class="report-lede">Review results, selected intervals and settings for this session.</p>',
      '    <div class="report-hero-meta"><span><strong>Scope</strong> ' + escape(context.record ? context.record.scope.label : "Session report") + '</span><span><strong>Source</strong> <code>' + escape(fileName) + '</code></span><span><strong>Generated</strong> ' + timeTag(context.generatedAt) + '</span><span><strong>Version</strong> <code>HYB2 Web Lite ' + escape(REPORT_VERSION) + (window.HYB2_BUILD && window.HYB2_BUILD.commit ? " · " + escape(String(window.HYB2_BUILD.commit).slice(0, 12)) : "") + '</code></span>' + (context.record ? '<span><strong>Run</strong> <code>' + escape(context.record.run.id) + "</code></span>" : "") + '<span class="report-status is-ready">Processed locally</span></div>',
      scopeNote ? '    <p class="report-scope-note">' + escape(pageText(scopeNote)) + "</p>" : "",
      "  </div>",
      '  <p class="report-print-note">In the print dialog, choose <strong>Save as PDF</strong>. Nothing is uploaded.</p>',
      "</header>"
    ].join("");
  }

  function conditionName(state, dataset) {
    if (state.sampleGroups) return String(state.sampleGroups[dataset.id] || "").trim() || "Unassigned";
    const comparison = state.comparison || {};
    const condition = dataset.condition;
    return condition === "A" ? (comparison.conditionALabel || "Condition A")
      : condition === "B" ? (comparison.conditionBLabel || "Condition B") : "Unassigned";
  }

  function reportSamples(state, ids, recordedLabels) {
    const comparison = state.comparison || {};
    const datasets = new Map([...(state.datasets || []), ...(comparison.datasets || [])].map(d => [d.id, d]));
    return (ids || []).map(function (id, index) {
      const d = datasets.get(id);
      const label = recordedLabels?.[index] || d?.label || d?.fileName;
      const sample = label && label !== id ? label + " [" + id + "]" : id;
      if (!d && !state.sampleGroups) return sample;
      return sample + " (" + conditionName(state, d || { id }) + ")";
    }).join(", ");
  }

  function renderSummary(context) {
    const summary = context.state.summary || {};
    const ids = summary.datasetIds?.length ? summary.datasetIds : context.state.selection?.datasetIds;
    const totalRows = number(summary.validRecords) + number(summary.invalidRecords);
    const validRatio = totalRows ? number(summary.validRecords) / totalRows : 0;
    const fasta = context.state.reference;
    const mapped = fasta ? mappedFastaCount(fasta, summary.rnaNames) : 0;
    const fastaCount = fasta ? referenceSequenceCount(fasta) : 0;
    const fastaValue = fasta ? formatNumber(fastaCount) + (fastaCount === 1 ? " sequence" : " sequences") : "Optional / not loaded";
    const fastaDetail = fasta ? formatNumber(mapped) + " mapped HYB RNA names" : "Required for reference-based structure";
    return section(
      "summary",
      "Executive summary",
      "Session snapshot",
      '<span class="report-status is-ready">Ready</span>',
      [
        '<div class="report-callout"><strong>Summary samples</strong><span>' + escape(reportSamples(context.state, ids) || summary.fileName || "Not recorded") + '. Counts cover all RNAs in these samples. Compare and RNA structure use their own inputs.</span></div>',
        '<div class="report-metric-grid">',
        metric("Valid HYB records", formatNumber(summary.validRecords), "Rows available for analysis · R01"),
        metric("Valid ratio", formatPercent(validRatio), formatNumber(summary.invalidRecords) + " invalid rows skipped · R02"),
        metric("Unique RNAs", formatNumber(summary.uniqueRNAs), "Distinct names across both arms · R03"),
        metric("RNA pairs", formatNumber(summary.uniquePairs), "Normalised pair identities · R04"),
        metric("Cluster support", formatNumber(summary.supportInteractions), "Support units retained from HYB metadata · R05"),
        included(context, "reference") ? metric("Reference FASTA", fastaValue, fastaDetail + (fasta ? " · R07, R08" : "")) : "",
        "</div>",
        '<div class="report-grid report-analysis-grid report-summary-breakdown">',
        '<div class="report-subsection"><h3>Top interacting RNAs</h3>' + renderTopRnaTable(summary.rnaCounts) + dataNote(context, "tables/top_rnas.tsv") + '</div>',
        '<div class="report-subsection"><h3>Top RNA pairs</h3>' + renderTopPairTable(summary.pairCounts) + dataNote(context, "tables/top_rna_pairs.tsv") + '</div>',
        "</div>",
        '<div class="report-callout"><strong>Report scope</strong><span>Tables and visuals are shortened for printing; each page\'s exports hold the complete data.</span></div>'
      ].join("")
    );
  }

  // What the researcher should check before reporting, for this session
  // only: each item appears when its analysis or data condition applies.
  function renderReviewChecks(context) {
    const state = context.state;
    const summary = state.summary || {};
    const items = [];
    items.push("Parsing results for " + (summary.fileName || "the loaded HYB file") + ": " + formatNumber(summary.validRecords || 0) +
      ((summary.validRecords || 0) === 1 ? " valid record (R01; " : " valid records (R01; ") + formatNumber(summary.invalidRecords || 0) + ((summary.invalidRecords || 0) === 1 ? " invalid row skipped, R02)." : " invalid rows skipped, R02)."));
    const inferred = summary.inferredChimeraTypeRecords || 0;
    if (inferred) {
      items.push((inferred === 1 ? "The chimera type of 1 record (R06) was" : "Chimera types of " + formatNumber(inferred) + " records (R06) were") + " inferred by HYB2 because the file has no type column; check them before reporting type proportions.");
    }
    if (summary.ambiguousColumn16Records) {
      items.push(formatNumber(summary.ambiguousColumn16Records) + (summary.ambiguousColumn16Records === 1 ? " row has" : " rows have") + " a legacy column 16 that may hold a raw-read count or cluster support; confirm how the file was produced.");
    }
    if (included(context, "reference")) {
      const names = (summary.rnaNames || []).length;
      const reference = state.reference || state.fasta;
      if (!reference) {
        items.push("No reference FASTA was loaded: RNA coordinates are not checked against a sequence.");
      } else if (mappedFastaCount(reference, summary.rnaNames) < names) {
        items.push("Only " + formatNumber(mappedFastaCount(reference, summary.rnaNames)) + " of " + formatNumber(names) + " HYB RNA names matched the reference FASTA (R08); coordinates of the others are not checked.");
      }
    }
    const test = recordStep(context, "differential_test");
    if (test && (test.status === "ok" || test.status === "no_result")) {
      items.push("Check the differential test (S08) against R before reporting adjusted p-values.");
    }
    const structure = state.structure || {};
    if (included(context, "structure") && structure.result && structure.result.sequence) {
      items.push(structureGuidedByReads(structure.result)
        ? "The RNA structure (S12) is a computational prediction guided by chimeric reads; support key helices with independent evidence (for example probing or mutation) before stating them."
        : "The RNA structure (S12) is a computational prediction from the sequence alone; no HYB evidence guided it. Support key helices with independent evidence (for example probing or mutation) before stating them.");
    }
    if (context.record && context.record.evidence.length) {
      items.push("External sources (S13, E ids) include AI-generated literature summaries whose citations are not verified; read the cited papers before relying on them.");
    }
    return section(
      "review",
      "Before you report these results",
      "Researcher checks for this session",
      '<span class="report-status is-pending">' + formatNumber(items.length) + (items.length === 1 ? " check" : " checks") + "</span>",
      '<ul class="report-review-list">' + items.map(function (item) { return "<li>" + escape(item) + "</li>"; }).join("") + "</ul>"
    );
  }

  function renderSource(context) {
    const state = context.state;
    const summary = state.summary || {};
    const fasta = state.reference;
    const fastaMapped = mappedFastaCount(fasta, summary.rnaNames);
    const sourceHyb = sourceHybMetadata(state);
    const sourceFasta = sourceFastaMetadata(state);
    return section(
      "source",
      "Source and provenance",
      "Input files",
      '<span class="report-status is-ready">Local only</span>',
      [
        '<div class="report-grid report-source-grid">',
        '<div class="report-subsection"><h3>HYB input</h3>' + definitionList([
          ["File", sourceHyb.fileName, true],
          ["Size", formatBytes(sourceHyb.fileSize)],
          ["SHA-256", sourceHyb.datasets ? "Per file, listed below" : sourceHyb.sha256 || sourceHyb.sha256Status, !sourceHyb.datasets],
          ["Valid records", formatNumber(summary.validRecords)]
        ]) + (sourceHyb.datasets ? '<ul class="report-dataset-files">' + sourceHyb.datasets.map(function (dataset) {
          const sample = (dataset.label || dataset.fileName) + " (" + conditionName(state, dataset) + ")";
          return '<li><strong>' + escape(sample) + '</strong> <span class="is-mono">' + escape(dataset.fileName) + "</span> · " + escape(formatBytes(dataset.fileSize)) + " · " + escape(formatNumber(dataset.validRecords)) + ' records · SHA-256 <span class="is-mono">' + escape(dataset.sha256 || dataset.sha256Status) + "</span></li>";
        }).join("") + "</ul>" : "") + '</div>',
        included(context, "reference") ? '<div class="report-subsection"><h3>Reference FASTA</h3>' + definitionList([
          ["File", sourceFasta ? sourceFasta.fileName : "Not loaded", !!sourceFasta],
          ["Size", sourceFasta ? formatBytes(sourceFasta.fileSize) : "Optional"],
          ["SHA-256", sourceFasta ? (sourceFasta.sha256 || sourceFasta.sha256Status) : "Not available", !!sourceFasta],
          ["Mapped names", sourceFasta ? formatNumber(fastaMapped) + " / " + formatNumber((summary.rnaNames || []).length) : "0"]
        ]) + '</div>' : "",
        '<div class="report-subsection"><h3>Build context</h3>' + definitionList([
          ["Application", "HYB2 Web Lite"],
          ["Version", REPORT_VERSION, true],
          ["Build commit", window.HYB2_BUILD && window.HYB2_BUILD.commit || "Local development build", true],
          ["Processing", "Browser-local; no server upload"]
        ]) + '</div>',
        "</div>",
        included(context, "reference") ? '<p class="report-note" data-cites="S02"><span class="report-cite">S02</span> ' + (fasta ? "The loaded FASTA provides region sequences, reference-based RNA structure and full-reference Viewpoint." : "No FASTA was loaded, so reference-based RNA structure and full-reference Viewpoint were unavailable.") + '</p>' : ""
      ].join("")
    );
  }

  function renderValidation(context) {
    const summary = context.state.summary || {};
    const errors = Array.isArray(summary.errors) ? summary.errors.slice(0, MAX_TABLE_ROWS) : [];
    const errorRows = errors.map(function (item) {
      const file = item.fileName || (!item.datasetId ? summary.fileName : "");
      return [escape(item.datasetId || "—"), escape(file || "—"), formatNumber(item.line), escape(item.error || "Invalid row"), '<code>' + escape(truncateText(item.content || "", 120)) + '</code>'];
    });
    const status = number(summary.invalidRecords) ? '<span class="report-status is-warning">Review needed</span>' : '<span class="report-status is-ready">Passed</span>';
    return section(
      "validation",
      "Validation",
      "Parser and data quality",
      status,
      [
        '<div class="report-metric-grid report-metric-grid--compact">',
        metric("Valid records", formatNumber(summary.validRecords), "Retained"),
        metric("Invalid records", formatNumber(summary.invalidRecords), "Skipped"),
        metric("Blank lines", formatNumber(summary.skippedBlankLines), "Ignored"),
        metric("Comment lines", formatNumber(summary.skippedCommentLines), "Ignored"),
        metric("With ΔG", formatNumber(summary.withDg), "Valid records with ΔG"),
        metric("Overlap score", formatNumber(summary.overlapScoreRecords), "Column 16 (HYB2) or 17 (sam2hyb)"),
        metric("Source reads", summary.rawReadCountRecords && summary.rawReadInteractions != null ? formatNumber(summary.rawReadInteractions) : "—",
          "Known subtotal: " + formatNumber(summary.rawReadCountRecords || 0) + " of " + formatNumber(summary.validRecords) + " records"),
        metric("Homodimer proxy", formatNumber(summary.homodimerRecords), "Same RNA and overlap score >= 5"),
        "</div>",
        summary.ambiguousColumn16Records ? '<div class="report-callout report-callout--warning"><strong>Legacy column 16 detected</strong><span>' + formatNumber(summary.ambiguousColumn16Records) + ' rows were interpreted as legacy cluster support because no column 17 chimera type was present.</span></div>' : "",
        summary.errorSampleTruncated ? '<p class="report-note" data-cites="S01 R02"><span class="report-cite">S01, R02</span> The browser retained the first ' + formatNumber(summary.errorSampleCount) + ' validation details and omitted ' + formatNumber(summary.omittedErrorCount) + ' additional error details from memory. The complete invalid-row count remains ' + formatNumber(summary.invalidRecords) + '.</p>' : "",
        errors.length ? '<div class="report-table-wrap">' + table(["Dataset ID", long("File"), num("Line"), "Error", "Content sample"], errorRows) + '</div>' : '<div class="report-empty is-ready">No invalid row details were retained.</div>'
      ].join("")
    );
  }

  function renderTopRnaTable(items) {
    const rows = (Array.isArray(items) ? items : []).slice(0, 8).map(function (item) {
      return [escape(item.name || ""), formatNumber(item.records), formatNumber(item.support)];
    });
    // per-arm tallies (a record with both arms on one RNA counts twice), as the Overview card
    return rows.length ? table([long("RNA"), num("Records", "per arm"), num("Support", "per arm")], rows) : '<div class="report-empty">No RNA summary is available.</div>';
  }

  function renderTopPairTable(items) {
    const rows = (Array.isArray(items) ? items : []).slice(0, 8).map(function (item) {
      return [escape(item.rnaOne || ""), escape(item.rnaTwo || ""), formatNumber(item.records), formatNumber(item.support)];
    });
    return rows.length ? table([long("RNA 1"), long("RNA 2"), num("Records"), num("Support")], rows) : '<div class="report-empty">No RNA-pair summary is available.</div>';
  }

  function renderInteractions(context) {
    const state = context.state;
    const filters = state.filters || {};
    const records = context.filteredRecords || [];
    const total = number(context.filteredTotal);
    const partners = context.partnerCounts || [];
    const rows = boundedItems(records, MAX_TABLE_ROWS, sortRecords).map(function (record) {
      return [
        truncatedCode(record.id || "", 34),
        escape((record.rnaOne || "") + " ↔ " + (record.rnaTwo || "")),
        '<code>' + escape(range(record.rnaOneStart, record.rnaOneEnd)) + '</code>',
        '<code>' + escape(range(record.rnaTwoStart, record.rnaTwoEnd)) + '</code>',
        escape(window.Hyb2ChimeraTypes ? window.Hyb2ChimeraTypes.label(record.chimeraType) : record.chimeraType || "Unknown"),
        formatNumber(record.supportCount),
        record.dg == null || !String(record.dg).trim() ? "-" : formatNumber(record.dg)
      ];
    });
    const filterEntries = [];
    if (filters.rna) filterEntries.push(["RNA", filters.rna]);
    if (filters.partner) filterEntries.push(["Partner", filters.partner]);
    if (filters.type && filters.type !== "all") filterEntries.push(["Class", filters.type]);
    if (filters.chimeraType && filters.chimeraType !== "all") filterEntries.push(["Chimera type", filters.chimeraType]);
    if (filters.minSupport && filters.minSupport !== "1") filterEntries.push(["Minimum support", filters.minSupport]);
    if (filters.search) filterEntries.push(["Search", filters.search]);
    const partnerRows = partners.slice(0, 10).map(function (item) {
      return [escape(item.name), formatNumber(item.records), formatNumber(item.support)];
    });
    return section(
      "interactions",
      "Interactions",
      "Filtered record view",
      stepBadge(context, "interactions", formatNumber(total) + (total === 1 ? " match" : " matches")),
      [
        '<div class="report-grid report-analysis-grid">',
        '<div class="report-subsection"><h3>Current filters</h3>' + (filterEntries.length ? definitionList(filterEntries) : '<div class="report-empty">No additional filters; all valid records are included.</div>') + '</div>',
        '<div class="report-subsection"><h3>Selected RNA partners</h3>' + (filters.rna && partnerRows.length ? table([long("Partner"), num("Records"), num("Support")], partnerRows) : '<div class="report-empty">Choose an RNA on the Interactions page to populate partner counts.</div>') + '</div>',
        "</div>",
        '<div class="report-subsection report-subsection--table"><div class="report-subsection-heading"><h3>Top matching records</h3><span class="report-note-inline">Showing ' + formatNumber(Math.min(total, MAX_TABLE_ROWS)) + ' of ' + formatNumber(total) + '</span></div>',
        rows.length ? table(["Sequence ID", long("RNA pair"), num("RNA 1 interval"), num("RNA 2 interval"), "Chimera type", num("Support"), num("dG", "kcal/mol")], rows) : '<div class="report-empty">No records match the current filter state.</div>',
        dataNote(context, "tables/interactions.tsv"),
        "</div>"
      ].join("")
    );
  }

  function renderFileFormat() {
    const rows = [
      ["1", "Sequence / read ID"],
      ["2", "Hybrid sequence"],
      ["3", "dG"],
      ["4", "Arm 1 RNA"],
      ["5-6", "Arm 1 read start / end"],
      ["7-8", "Arm 1 RNA start / end"],
      ["9", "Arm 1 e-value"],
      ["10", "Arm 2 RNA"],
      ["11-12", "Arm 2 read start / end"],
      ["13-14", "Arm 2 RNA start / end"],
      ["15", "Arm 2 e-value"],
      ["16", "Overlap score in 17-column HYB2; empty in 18-column sam2hyb; legacy cluster support in 16-column files"],
      ["17", "Chimera type in 17-column HYB2; overlap score in 18-column sam2hyb"],
      ["18", "Chimera type in 18-column sam2hyb with an empty column 16"]
    ];
    return section(
      "file-format",
      "HYB file format",
      "Input layout",
      '<span class="report-status is-ready">Reference</span>',
      '<div class="report-subsection report-subsection--table"><p class="report-note" data-cites="S01"><span class="report-cite">S01</span> The parser accepts the HYB record layout below. Collapsed source-read counts are retained as provenance and are not reused as contact map or Viewpoint weights.</p>' + table(["Column", "Field"], rows.map(function (row) { return [escape(row[0]), escape(row[1])]; })) + '</div>'
    );
  }

  function axisReferences(context, ...axes) {
    const fasta = context.state.reference;
    if (!included(context, "reference") || !fasta || !fasta.mapping) return null;
    const names = [...new Set(axes.flatMap(pair => [pair.rnaX, pair.rnaY]).filter(Boolean))];
    return names.length ? ["Current FASTA mapping", names.map(function (name) {
      const id = Object.prototype.hasOwnProperty.call(fasta.mapping, name) && fasta.mapping[name];
      return name + " → " + (id || "unmatched");
    }).join(", ")] : null;
  }

  // which datasets the Contact Map read: the merged scope or one dataset
  function contactDataLabel(state) {
    const data = typeof window !== "undefined" && window.Hyb2Data;
    const ids = data && typeof data.contactDataset === "function" && state.datasets?.length
      ? data.contactDataset(state).ids
      : state.contact?.datasetId ? [state.contact.datasetId] : state.selection?.datasetIds || state.summary?.datasetIds;
    return reportSamples(state, ids) || state.summary?.fileName || "Not recorded";
  }

  function renderContactMap(context) {
    const state = context.state;
    const contact = state.contact || {};
    const matrix = contact.matrix;
    const params = parameterSnapshot("contactParameters", state, {
      rnaX: contact.rnaX || "",
      rnaY: contact.rnaY || "",
      binSize: number(contact.binSize, 10),
      measure: contact.measure || "records",
      orientation: contact.orientation || "normalised",
      chimeraType: contact.chimeraType || "all",
      homodimerSubset: contact.homodimer || "all"
    });
    const ready = !!(matrix && matrix.ready !== false && Array.isArray(matrix.cells) && matrix.cells.length);
    const status = stepBadge(context, "contact_map");
    // a dragged region (xEnd and yEnd are its last bins), or a cell
    const region = contact.selection && contact.selection.xEnd != null ? contact.selection : null;
    const selectedCell = region ? null : findMatrixCell(matrix, contact.selection);
    const visual = ready ? visualBlock(renderHeatmap(matrix, contact), matrix.cells.length > MAX_VISUAL_CELLS ? "Inline heatmap capped at " + formatNumber(MAX_VISUAL_CELLS) + " cells for printing." : "") : "";
    return section(
      "contact-map",
      "Contact map",
      "RNA pair bin accumulation",
      status,
      [
        '<div class="report-grid report-analysis-grid">',
        '<div class="report-subsection"><h3>Parameters</h3>' + definitionList([
          ["Map data", contactDataLabel(state)], axisReferences(context, contact)
        ]) + parameterList(params.parameters) + '</div>',
        '<div class="report-subsection"><h3>Result</h3>' + (ready ? definitionList([
          ["Cells · R10", formatNumber(matrix.cells.length)],
          ["Records used · R11", formatNumber(matrix.recordsUsed)],
          ["Total support", formatNumber(matrix.totalSupport)],
          ["Bin contributions", formatNumber(matrix.cellContributions)],
          ["Display cap", formatNumber(matrix.cap)],
          region
            ? ["Selected region", range(region.x, region.xEnd + number(matrix.binSize, 1) - 1) + " x " + range(region.y, region.yEnd + number(matrix.binSize, 1) - 1)]
            : ["Selected cell", selectedCell ? range(selectedCell.x, selectedCell.x + number(matrix.binSize, 1) - 1) + " x " + range(selectedCell.y, selectedCell.y + number(matrix.binSize, 1) - 1) : "None"]
        ]) : '<div class="report-empty">' + escape(matrix && matrix.reason || "Generate a contact map in the workspace to include it here.") + '</div>') + '</div>',
        "</div>",
        ready ? '<div class="report-visual-wrap"><div class="report-subsection-heading"><h3>Printable heatmap</h3><span class="report-note-inline">' + escape(contact.rnaX || "RNA X") + ' x ' + escape(contact.rnaY || "RNA Y") + ' · ' + escape(contactPaletteName(contact)) + '</span></div>' + visual + dataNote(context, "tables/contact_map_cells.tsv") + '</div>' : "",
        matrix && matrix.resourceBudget ? '<p class="report-note" data-cites="S04 R12"><span class="report-cite">S04, R12</span> Adaptive browser budget: up to ' + formatNumber(matrix.maximumCells) + ' cells and ' + formatNumber(matrix.maximumBinContributions) + ' bin contributions for this device profile.</p>' : ""
      ].join("")
    );
  }

  function renderViewpoint(context) {
    const state = context.state;
    const viewpoint = state.viewpoint || {};
    const results = viewpoint.results;
    const ready = !!(results && results.ready && Array.isArray(results.bins) && results.bins.length);
    const params = parameterSnapshot("viewpointParameters", state, {
      rna: viewpoint.rna || "",
      partner: viewpoint.partner || "All partners",
      rangeMode: viewpoint.rangeMode || "coordinates",
      start: viewpoint.start || "",
      end: viewpoint.end || "",
      binSize: viewpoint.binSize || "1",
      measure: viewpoint.measure || "records"
    });
    return section(
      "viewpoint",
      "Viewpoint",
      "Interaction-arm coverage",
      stepBadge(context, "viewpoint"),
      [
        '<div class="report-grid report-analysis-grid">',
        '<div class="report-subsection"><h3>Parameters</h3>' + parameterList(params.parameters) + '</div>',
        '<div class="report-subsection"><h3>Result</h3>' + (ready ? definitionList([
          ["Effective range", range(results.start, results.end)],
          ["Resolution", formatNumber(results.binSize) + " nt"],
          ["Matching records · R13", formatNumber((results.records || []).length)],
          ["Mapped arms", formatNumber(results.armContributions)],
          ["Maximum coverage · R14", formatNumber(results.max)],
          ["Total coverage", formatNumber(results.totalCoverage)]
        ]) : '<div class="report-empty">' + escape(results && results.reason || "Generate Viewpoint coverage from the workspace to include its result here.") + '</div>') + '</div>',
        "</div>",
        ready ? '<div class="report-visual-wrap"><div class="report-subsection-heading"><h3>Printable coverage profile</h3><span class="report-note-inline">' + escape(results.rna || viewpoint.rna || "RNA") + '</span></div>' + visualBlock(renderCoverageSvg(results.bins, results.max, "#3C5488", viewpoint.selection && viewpoint.selection.start, results.rna || viewpoint.rna, viewpoint.measure === "support" ? "Cluster support" : "Records"), results.bins.length > MAX_VISUAL_BINS ? "Coverage bars downsampled to " + formatNumber(MAX_VISUAL_BINS) + " buckets for printing." : "") + dataNote(context, "tables/viewpoint_bins.tsv") + '</div>' : "",
        results && results.binSizeAdjusted ? '<p class="report-note" data-cites="S05"><span class="report-cite">S05</span> The requested resolution was adjusted to ' + formatNumber(results.binSize) + ' nt to keep the browser profile within its maximum bin count.</p>' : ""
      ].join("")
    );
  }

  function renderRegion(context) {
    const state = context.state;
    const region = state.region || {};
    const results = region.results;
    const ready = !!(results && (Array.isArray(results.records) || Array.isArray(results.profile)) && region.rna);
    const params = parameterSnapshot("regionParameters", state, {
      rna: region.rna || "",
      start: region.start || "",
      end: region.end || "",
      partner: region.partner || "All partners",
      partnerStart: region.partnerStart || "",
      partnerEnd: region.partnerEnd || "",
      overlap: region.overlap || "any"
    });
    const partnerRows = results && Array.isArray(results.partners) ? results.partners.slice(0, 10).map(function (item) {
      return [escape(item.name), formatNumber(item.records), formatNumber(item.support)];
    }) : [];
    const recordRows = results && Array.isArray(results.records) ? boundedItems(results.records, MAX_TABLE_ROWS, sortRecords).map(function (record) {
      return [truncatedCode(record.id || "", 34), escape(record.rnaOne || ""), escape(range(record.rnaOneStart, record.rnaOneEnd)), escape(record.rnaTwo || ""), escape(range(record.rnaTwoStart, record.rnaTwoEnd)), formatNumber(record.supportCount)];
    }) : [];
    return section(
      "region",
      "Region explorer",
      "Inclusive coordinate overlap",
      stepBadge(context, "region"),
      [
        '<div class="report-grid report-analysis-grid">',
        '<div class="report-subsection"><h3>Parameters</h3>' + parameterList(params.parameters) + '</div>',
        '<div class="report-subsection"><h3>Result</h3>' + (results && results.invalid ? '<div class="report-empty">' + escape(results.reason) + '</div>' : results ? definitionList([
          ["Matching records · R15", formatNumber((results.records || []).length)],
          ["Cluster support · R16", formatNumber(results.support)],
          ["Partner RNAs · R17", formatNumber((results.partners || []).length)],
          ["Profile resolution", formatNumber(results.profileBinSize) + " nt"]
        ]) : '<div class="report-empty">Explore a region from the workspace to include its result here.</div>') + '</div>',
        "</div>",
        results && results.profile && results.profile.length ? '<div class="report-visual-wrap"><div class="report-subsection-heading"><h3>Printable region profile</h3><span class="report-note-inline">' + escape(region.rna || "RNA") + '</span></div>' + visualBlock(renderCoverageSvg(results.profile, maxSeriesValue(results.profile), "#3C5488", null, region.rna, "Arm support"), results.profile.length > MAX_VISUAL_BINS ? "Profile bars downsampled to " + formatNumber(MAX_VISUAL_BINS) + " buckets for printing." : "") + dataNote(context, "tables/region_profile.tsv") + '</div>' : "",
        '<div class="report-grid report-region-tables">',
        '<div class="report-subsection"><h3>Top partners</h3>' + (partnerRows.length ? table([long("Partner"), num("Records"), num("Support")], partnerRows) : '<div class="report-empty">No partner records are available for this region.</div>') + dataNote(context, "tables/region_partners.tsv") + '</div>',
        '<div class="report-subsection"><h3>Matching record sample</h3>' + (recordRows.length ? table(["Sequence ID", long("RNA 1"), num("Region 1"), long("RNA 2"), num("Region 2"), num("Support")], recordRows) : '<div class="report-empty">No matching records are available for this region.</div>') + '</div>',
        "</div>",
        results && results.records && results.records.length > MAX_TABLE_ROWS ? '<p class="report-note" data-cites="S06 R15"><span class="report-cite">S06, R15</span> Showing the first ' + formatNumber(MAX_TABLE_ROWS) + ' matching records. The Region explorer export contains all matches.</p>' : ""
      ].join("")
    );
  }

  function renderComparison(context) {
    const state = context.state;
    const comparison = state.comparison || {};
    const result = comparison.result;
    const showMaps = included(context, "comparison");
    const mapStep = recordStep(context, "comparison");
    const ready = !!(showMaps && result && result.ready && Array.isArray(result.cells) && result.cells.length);
    const datasets = Array.isArray(comparison.datasets) ? comparison.datasets : [];
    const params = parameterSnapshot("comparisonParameters", state, {
      conditionALabel: comparison.conditionALabel || "Condition A",
      conditionBLabel: comparison.conditionBLabel || "Condition B",
      rnaX: comparison.rnaX || "",
      rnaY: comparison.rnaY || "",
      binSize: comparison.binSize || "",
      measure: comparison.measure || "records",
      normalise: comparison.normalise || "library",
      similarityMinimum: comparison.similarityMinimum || "1",
      similarityPanel: comparison.similarityPanel === "grey" ? "grey" : "white"
    });
    const sampleAxes = mapStep?.parameters?.samples || [];
    const datasetRows = datasets.slice(0, MAX_DATASET_ROWS).map(function (dataset, index) {
      const summary = dataset.summary || {};
      const condition = conditionName(state, dataset);
      const pair = sampleAxes[index] || comparison;
      return [escape(dataset.fileName || "Dataset"), escape(dataset.label || ""), escape(condition), escape(pair.rnaX || "—"), escape(pair.rnaY || "—"), formatNumber(summary.validRecords), formatNumber(summary.supportInteractions)];
    });
    const selected = result && comparison.selection ? findComparisonCell(result, comparison.selection) : null;
    const selectedDetail = selected ? definitionList([
      [comparison.conditionALabel || "Condition A", formatNumber(selected.conditionA)],
      [comparison.conditionBLabel || "Condition B", formatNumber(selected.conditionB)],
      ["Log₂ ratio of mean counts", formatNumber(selected.effect)],
      ["Samples present", formatNumber(selected.presentDatasets)],
      ["Similarity", formatNumber(selected.similarity)],
      ["Coordinates", range(selected.x, selected.x + number(result.binSize, 1) - 1) + " x " + range(selected.y, selected.y + number(result.binSize, 1) - 1)]
    ]) : '<div class="report-empty">No comparison bin is selected.</div>';
    return section(
      "comparison",
      "Compare",
      "Multi-sample analysis",
      showMaps ? stepBadge(context, "comparison") : "",
      [
        showMaps ? [
        '<div class="report-subsection report-subsection--table"><div class="report-subsection-heading"><h3>Samples and conditions</h3><span class="report-note-inline">' + formatNumber(datasets.length) + (datasets.length === 1 ? ' sample' : ' samples') + '</span></div>',
        datasetRows.length ? table([long("File"), "Label", "Condition", long("RNA X"), long("RNA Y"), num("Valid records"), num("Support")], datasetRows) : '<div class="report-empty">Add a second sample to set up a comparison.</div>',
        datasets.length > MAX_DATASET_ROWS ? '<p class="report-note" data-cites="S07"><span class="report-cite">S07</span> Only the first ' + formatNumber(MAX_DATASET_ROWS) + ' samples are shown in the printable report.</p>' : "",
        "</div>",
        '<div class="report-grid report-analysis-grid">',
        '<div class="report-subsection"><h3>Parameters</h3>' + parameterList(params.parameters) + '</div>',
        '<div class="report-subsection"><h3>Result</h3>' + (ready ? definitionList([
          ["Condition A datasets · R18", formatNumber((result.groupA || []).length)],
          ["Compare A samples", reportSamples(state, (result.groupA || []).map(d => d.id))],
          ["Condition B datasets · R19", formatNumber((result.groupB || []).length)],
          ["Compare B samples", reportSamples(state, (result.groupB || []).map(d => d.id))],
          axisReferences(context, ...(sampleAxes.length ? sampleAxes : [comparison])),
          ["Comparable bins · R20", formatNumber(result.cells.length)],
          ["Similarity bins · R21", formatNumber((result.conservedCells || []).length)],
          ["Selected bin", selected ? "Included below" : "None"]
        ]) : '<div class="report-empty">' + escape(result && result.reason || "Update the comparison from the workspace to include its result here.") + '</div>') + '</div>',
        "</div>",
        ].join("") : "",
        // K6, in the Compare page's order: A the differential test, then the
        // maps (B and the descriptive effect map), then panels C to G
        included(context, "differential_test") ? '<div class="report-subsection-heading report-step-heading"><h3>A · Differential test</h3>' + stepBadge(context, "differential_test") + "</div>" : "",
        window.Hyb2DeseqCard && included(context, "differential_test") ? String(window.Hyb2DeseqCard.reportSection(comparison, { escape: escape, formatNumber: formatNumber, table: table, definitionList: definitionList, visualBlock: visualBlock, maxRows: MAX_TABLE_ROWS }) || "")
          .split('<p class="report-note">').join('<p class="report-note" data-cites="S08"><span class="report-cite">S08</span> ') : "",
        included(context, "differential_test") ? resultRefs(context, "differential_test") : "",
        included(context, "differential_test") ? dataNote(context, "tables/differential_interactions.tsv") + dataNote(context, "tables/differential_significant_cells.tsv") : "",
        ready ? '<div class="report-visual-pair"><div class="report-visual-wrap"><div class="report-subsection-heading"><h3>Log₂ ratio of mean counts</h3><span class="report-note-inline">Descriptive, not a test · vermilion = higher in ' + escape(comparison.conditionALabel || "A") + '; cyan = higher in ' + escape(comparison.conditionBLabel || "B") + '</span></div>' + visualBlock(renderComparisonMapSvg(result, comparison, "effect"), result.cells.length > MAX_VISUAL_CELLS ? "Effect map capped at " + formatNumber(MAX_VISUAL_CELLS) + " cells for printing." : "") + '</div><div class="report-visual-wrap"><div class="report-subsection-heading"><h3>B · Similarity heatmap</h3><span class="report-note-inline">Smaller raw total across conditions (' + (comparison.measure === "support" ? "cluster support units" : "records") + ')</span></div>' + visualBlock(renderComparisonMapSvg(result, comparison, "conserved"), (result.conservedCells || []).length > MAX_VISUAL_CELLS ? "Similarity map capped at " + formatNumber(MAX_VISUAL_CELLS) + " cells for printing." : "") + '</div></div>' + dataNote(context, "tables/compare_cells.tsv") : "",
        ready && mapStep ? '<p class="report-note" data-cites="S07"><span class="report-cite">S07</span> ' + escape(window.Hyb2Results.comparisonText(mapStep.parameters).note) + '</p>' : "",
        ready ? '<div class="report-subsection"><h3>Selected comparison bin</h3>' + selectedDetail + '</div>' : "",
        renderFigurePanels(context)
      ].join("")
    );
  }

  function renderStructure(context) {
    const state = context.state;
    const structure = window.Hyb2Results && typeof window.Hyb2Results.structureSetup === "function"
      ? window.Hyb2Results.structureSetup(state.structure || {}) : state.structure || {};
    const result = structure.result;
    const sequenceInfo = !result && window.Hyb2Pages && typeof window.Hyb2Pages.getStructureSequence === "function"
      ? safeCall(function () { return window.Hyb2Pages.getStructureSequence(state); }, null)
      : null;
    const ready = !!(result && result.sequence);
    const cplfold = result && (result.engine === "CPLfold" || result.engine === "CPLcofold");
    const pk = structure.engine === "cplfold" ? globalThis.Hyb2CplfoldSettings.formTopology(structure) : null;
    const scoredCandidates = cplfold && result.candidates?.some(c => c.comradesScore != null);
    const candidateRows = cplfold && Array.isArray(result.candidates) ? result.candidates.slice(0, MAX_TABLE_ROWS).map(function (candidate, index) {
      return [formatNumber(index + 1), escape(candidate.type || ""), escape(candidate.topology || "nested"), candidate.energy == null ? "-" : formatEnergy(candidate.energy), formatNumber((candidate.pairs || []).length), formatNumber(candidate.crossingPairs || 0), ...(scoredCandidates ? [candidate.comradesScore == null ? "–" : formatNumber(candidate.comradesScore)] : []), '<code>' + escape(truncateText(candidate.dotBracketWithBreak || candidate.dotBracket || "", 90)) + '</code>'];
    }) : [];
    const structureReportData = ready && window.Hyb2StructureUI && typeof window.Hyb2StructureUI.structureReport === "function"
      ? safeCall(function () { return window.Hyb2StructureUI.structureReport(state, result); }, null)
      : null;
    const source = ready ? (structureReportData && structureReportData.source || {}) : {};
    const prediction = ready ? (structureReportData && structureReportData.prediction || {}) : {};
    // A two-region fold (CPLcofold or RNAcofold strands A and B) lists both
    // regions; before a result exists the Setup shows the algorithm and the
    // regions currently chosen (analysis-data.js structureSteps).
    const steps = !ready && window.Hyb2Data && typeof window.Hyb2Data.structureSteps === "function"
      ? window.Hyb2Data.structureSteps(structure) : null;
    const fromReference = !structure.source || structure.source === "reference";
    const regions = ready ? (window.Hyb2Results && window.Hyb2Results.structureRegions ? window.Hyb2Results.structureRegions(result) : null)
      : ((steps ? steps.regions === "two" : structure.engine === "cplfold" && structure.cplfoldMode === "cofold") && structure.source === "reference"
        ? [{ rna: structure.rna, start: structure.start, end: structure.end }, { rna: structure.secondRna, start: structure.secondStart, end: structure.secondEnd }] : null);
    const plannedEngine = steps
      ? { cplfold: "CPLfold", cplcofold: "CPLcofold", vienna: "ViennaRNA MFE", rnacofold: "RNAcofold" }[steps.algorithm]
      : (structure.engine === "cplfold" ? (structure.cplfoldMode === "cofold" ? "CPLcofold" : "CPLfold") : "ViennaRNA WebAssembly");
    return section(
      "structure",
      "RNA structure",
      "Secondary-structure prediction",
      stepBadge(context, "structure"),
      [
        '<div class="report-grid report-analysis-grid">',
        '<div class="report-subsection"><h3>Setup</h3>' + definitionList([
          // ViennaRNA runs RNAcofold for two sequence-only regions
          ["Engine", result && result.engine ? result.engine + (result.algorithm === "RNAcofold" ? " · RNAcofold" : "") : plannedEngine],
          ["Source", structure.source || "Not selected"],
          // a pasted sequence or a HYB record has no reference RNA and range
          regions ? ["Region 1 RNA", regions[0].rna || "-", true] : ["RNA", fromReference && structure.rna || "-", true],
          regions ? ["Region 1 range", range(regions[0].start, regions[0].end)] : ["Range", fromReference && structure.start && structure.end ? range(structure.start, structure.end) : "-"],
          regions ? ["Region 2 RNA", regions[1].rna || "-", true] : null,
          regions ? ["Region 2 range", range(regions[1].start, regions[1].end)] : null,
          fromReference ? axisReferences(context, { rnaX: regions ? regions[0].rna : structure.rna, rnaY: regions && regions[1].rna }) : null,
          ["Constraint mode", structure.constraintMode || "none"],
          ["HYB evidence", ready ? structureEvidenceLabel(result) : "-"],
          ready && structureGuidedByReads(result) ? ["Structure evidence samples", reportSamples(state, result.evidenceDatasetIds, result.evidenceDatasets) || (result.evidenceDatasets || []).join(", ") || "Not recorded"] : null,
          ["Pseudoknot search", structure.engine === "cplfold" ? (pk === null ? "Invalid setting" : pk ? "Allowed" : "Disabled") : "Outside ViennaRNA mode"]
        ]) + '</div>',
        '<div class="report-subsection"><h3>Result</h3>' + (ready ? definitionList([
          ["Prepared sequence · R37", formatNumber(result.sequence.length) + " nt"],
          ["Energy · R38", formatEnergy(result.energy, result.energyUnit || "kcal/mol")],
          ["Topology", prediction.topology || result.topology || "nested"],
          ["Base pairs · R39", formatNumber((result.pairs || []).length)],
          ["Crossing pairs · R40", formatNumber(result.crossingPairs || 0)],
          result.comradesScore != null ? ["COMRADES score", formatNumber(result.comradesScore)] : null,
          ["Selected candidate", cplfold ? formatNumber(number(result.selectedCandidate, 0) + 1) : "MFE"]
        ]) : '<div class="report-empty">' + escape(sequenceInfo && sequenceInfo.error || "Run a structure prediction from the workspace to include its result here.") + '</div>') + '</div>',
        "</div>",
        ready ? '<div class="report-structure-result"><div class="report-subsection-heading"><h3>Printable secondary-structure view</h3><span class="report-note-inline">Arc layout used for the report snapshot</span></div><div class="report-structure-diagram" data-report-structure-diagram></div><p class="report-note" data-cites="S12"><span class="report-cite">S12</span> The report uses a stable Arc layout so it prints consistently. Use the RNA structure page SVG/PNG controls to export the folded or matrix view.</p>' + dataNote(context, "results/structure_prediction.json") + dataNote(context, "results/structure_prediction.dbn") + '</div>' : "",
        ready ? '<div class="report-grid report-analysis-grid">' : "",
        ready ? '<div class="report-subsection"><h3>Sequence</h3><pre class="report-sequence"><code>' + escape(truncateText(result.displaySequence || result.sequence || "", 1400)) + '</code></pre>' + fullValue(result.displaySequence || result.sequence || "", 1400, "sequence") + '<p class="report-note" data-cites="S12 R37"><span class="report-cite">S12, R37</span> The complete prepared sequence remains available through the RNA structure page FASTA export.</p></div>' : "",
        ready ? '<div class="report-subsection"><h3>Dot-bracket</h3><pre class="report-sequence"><code>' + escape(truncateText(result.dotBracketWithBreak || result.dotBracket || "", 1400)) + '</code></pre>' + fullValue(result.dotBracketWithBreak || result.dotBracket || "", 1400, "dot-bracket") + '<p class="report-note" data-cites="S12"><span class="report-cite">S12</span> Selected candidate: ' + escape(prediction.structureType || result.structureType || "MFE") + '; view the complete notation through the DBN export.</p></div>' : "",
        ready && result.cutpoint ? '<p class="report-note">Two RNA strands; &amp; marks the break after nucleotide ' + formatNumber(result.cutpoint) + '. Pair coordinates exclude this separator. ' + (result.energyMetadata && result.energyMetadata.energy_kind === "heuristic" ? 'Pseudoknot energies use an experimental ranking heuristic; they are not validated binding free energies.' : '') + '</p>' : "",
        ready ? "</div>" : "",
        cplfold && candidateRows.length ? '<div class="report-subsection report-subsection--table"><div class="report-subsection-heading"><h3>CPLfold candidates</h3><span class="report-note-inline">Showing ' + formatNumber(Math.min(result.candidates.length, MAX_TABLE_ROWS)) + ' of ' + formatNumber(result.candidates.length) + '</span></div>' + table([num("Rank"), "Type", "Topology", num("Energy", "kcal/mol"), num("Pairs"), num("Crossing"), ...(scoredCandidates ? [num("COMRADES score")] : []), "Dot-bracket"], candidateRows) + '</div>' : "",
        ready && cplfold ? '<p class="report-note" data-cites="S12"><span class="report-cite">S12</span> CPLfold candidates preserve the selected pseudoknot setting' + (structureGuidedByReads(result) ? ' and HYB bonus-matrix provenance. The complete candidate and bonus-matrix exports remain' : '. No HYB evidence guided this fold (sequence only). The complete candidate export remains') + ' available from the RNA structure page.</p>' : ""
      ].join("")
    );
  }

  // Cards the researcher added from Related research, bound to the current
  // structure result. Background material only: nothing here changes a
  // method, parameter or number in this report.
  function renderExternalSources(context) {
    const cards = window.Hyb2Evidence ? safeCall(function () { return window.Hyb2Evidence.reportCards(context.state); }, []) : [];
    const reviewLabel = { unreviewed: "Not reviewed", reviewed: "Reviewed", rejected: "Rejected" };
    return section(
      "external-sources",
      "External sources and researcher notes",
      "Public databases",
      stepBadge(context, "literature_search", cards.length ? formatNumber(cards.length) + " added" : null),
      cards.length ? cards.map(function (card, index) {
        const evidenceId = "E" + String(index + 1).padStart(2, "0");
        const cite = '<p class="report-note" data-cites="S13 ' + evidenceId + '"><span class="report-cite">S13, ' + evidenceId + "</span> ";
        const text = window.Hyb2Evidence.statusLine(card);
        const entries = (card.entries || []).map(function (entry) {
          return card.content_kind === "database_metadata"
            ? "<li><strong>" + escape(entry.id) + "</strong> " + escape(entry.description) + (entry.hasLitSumm ? " <em>(RNAcentral AI literature summary available; not included)</em>" : "") + "</li>"
            : "<li>" + escape(entry.title) + (entry.year ? " (" + escape(entry.year) + ")" : "") + (entry.pmid ? " · PMID " + escape(entry.pmid) : "") + "</li>";
        }).join("");
        return [
          '<div class="report-subsection report-evidence-card">',
          "<h3><code>" + evidenceId + "</code> " + escape(card.source_provider) + " · <code>" + escape(card.query_identifier) + "</code></h3>",
          definitionList([
            ["Query", card.query_identifier + (card.taxon ? " · taxon " + card.taxon : ""), true],
            ["Retrieved", card.retrieved_at ? formatTimestamp(card.retrieved_at) : "-"],
            ["Status", (window.Hyb2Evidence.STATUS_TEXT[card.status] || card.status)],
            ["Bound to", card.binding && card.binding.rna ? card.binding.rna + " " + range(card.binding.start, card.binding.end) : (card.binding && card.binding.source || "-"), true],
            ["Structure digest", card.binding && card.binding.resultDigest || "No result yet", true],
            ["Review", reviewLabel[card.review && card.review.state] || "Not reviewed"],
            card.review && card.review.note ? ["Researcher note", card.review.note] : null
          ]),
          cite + escape(text) + "</p>",
          entries ? "<ul>" + entries + "</ul>" : "",
          cite + '<strong>' + (card.content_kind === "database_metadata" ? "External database record — background only, not a validation of this structure." : "Literature index — a mention is not evidence for this structure.") + "</strong> Citations not verified.</p>",
          "</div>"
        ].join("");
      }).join("") : '<div class="report-empty">No external sources were added. Related research on the RNA structure page is off by default, and each card is added to the report by hand.</div>'
    );
  }

  function renderMethods() {
    return section(
      "methods",
      "Methods and privacy",
      "Interpretation notes",
      '<span class="report-status is-ready">Documented</span>',
      [
        '<div class="report-grid report-analysis-grid">',
        '<div class="report-subsection"><h3>Analysis semantics</h3><p>Contact map adds the selected records into inclusive coordinate bins. Viewpoint and Region explorer use inclusive RNA coordinates. Compare\'s descriptive maps do not establish statistical significance.</p></div>',
        '<div class="report-subsection"><h3>RNA structure</h3><p>ViennaRNA runs in a dedicated WebAssembly worker. CPLfold runs as pure Python in Pyodide and can search pseudoknot candidates. HYB-guided CPLfold exports retain the bonus matrix as a separate input.</p></div>',
        '<div class="report-subsection"><h3>Privacy</h3><p>HYB2 Web Lite runs entirely in this browser tab. Nothing you load is uploaded, and results are kept in this tab\'s memory only.</p></div>',
        "</div>",
        '<div class="report-callout"><strong>Reproducibility boundary</strong><span>This consolidated document is a readable snapshot. Use the page-level parameter reports and raw exports when a complete machine-readable analysis package is required.</span></div>'
      ].join("")
    );
  }


  // ---- result record: badges, results at a glance, figure panels, export

  const STATUS_BADGE = {
    ok: ["is-ready", "Completed"],
    no_result: ["is-pending", "No result"],
    not_run: ["is-pending", "Not run"],
    running: ["is-pending", "Running…"],
    pending: ["is-pending", "Preparing…"],
    failed: ["is-warning", "Failed"],
    stale: ["is-warning", "Inputs changed"]
  };

  // status codes stay in data-status, Markdown and JSON; the page shows words
  const RESULT_STATUS_TEXT = { not_available: "No value" };

  function statusLabel(code) {
    const badge = STATUS_BADGE[code];
    return badge ? badge[1] : RESULT_STATUS_TEXT[code] || humanize(code);
  }

  // text from the result record shown on the page: no raw status codes
  function pageText(text) {
    return String(text == null ? "" : text).replace(/\b(not_run|no_result|not_available)\b/g, function (code) {
      return statusLabel(code).toLowerCase();
    });
  }

  function recordStep(context, key) {
    const record = context.record;
    return record ? record.steps.find(function (step) { return step.key === key; }) || null : null;
  }

  // the status chip of a section, from the result record's step status
  function stepBadge(context, key, okLabel) {
    const step = recordStep(context, key);
    if (!step) {
      return '<span class="report-status is-pending">Configured</span>';
    }
    const badge = STATUS_BADGE[step.status] || ["is-pending", statusLabel(step.status)];
    const label = step.status === "ok" && okLabel ? okLabel : badge[1];
    return '<span class="report-status ' + badge[0] + '" data-step="' + escape(step.id) + '" data-status="' + escape(step.status) + '" title="' + escape(step.id + " · " + pageText(step.detail || step.statusText)) + '">' + escape(label) + "</span>";
  }

  // a part heading of the report (1 to 5), also the table of contents' anchors
  const PARTS = [["objects", "1", "Analysis objects and status"], ["results", "2", "Main results"], ["figures", "3", "Figures and data"],
    ["methods", "4", "Methods and sources"], ["limitations", "5", "Limitations and warnings"]];

  function part(id, number, title) {
    return '<h2 class="report-part" id="report-part-' + id + '"><span>' + escape(number) + "</span> " + escape(title) + "</h2>";
  }

  function renderContents(context) {
    const record = context.record;
    const steps = record ? record.steps : [];
    const done = steps.filter(function (step) { return step.status === "ok" || step.status === "no_result"; }).length;
    return '<nav class="report-contents" aria-label="Report contents"><strong>Contents</strong><ol>' + PARTS.map(function (p) {
      return '<li><span>' + escape(p[1]) + '</span><a href="#report-part-' + p[0] + '" data-action="report-jump" data-target="report-part-' + p[0] + '">' + escape(p[2]) + "</a></li>";
    }).join("") + "</ol>" + (record ? '<span class="report-note-inline">' + formatNumber(done) + " of " + formatNumber(steps.length) + " steps completed · " +
      formatNumber(record.warnings.length) + (record.warnings.length === 1 ? " warning" : " warnings") + "</span>" : "") + "</nav>";
  }

  // a step is in the report unless a selected-results report left it out
  function included(context, key) {
    const record = context.record;
    return !record || record.scope.kind !== "selected_results" || record.steps.some(function (step) { return step.key === key; });
  }

  function when(context, keys, render) {
    return keys.some(function (key) { return included(context, key); }) ? render(context) : "";
  }

  // "Data: T05 tables/x.tsv" under a chart or table: its file in the Result package
  const FULL_ONLY = { "tables/interactions.tsv": "every filtered record (built when you download it)" };
  function dataNote(context, file) {
    const record = context.record;
    const t = record ? record.tables.find(function (item) { return item.file === file; }) : null;
    const st = record ? record.structures.find(function (item) { return item.file === file; }) : null;
    if (!t && !st && !FULL_ONLY[file]) {
      return "";
    }
    const label = t ? t.id + " " + file : file;
    const detail = t ? t.scope : st ? st.title : FULL_ONLY[file];
    return '<p class="report-data-note">Data: <code>' + escape(label) + "</code> · " + escape(detail) + "</p>";
  }

  // "R22 Cells tested 4,321 · R23 ..." for a step
  function resultRefs(context, key) {
    const step = recordStep(context, key);
    if (!step) {
      return "";
    }
    const items = context.record.results.filter(function (r) { return r.step === step.id; });
    return items.length ? '<p class="report-data-note">Results: ' + items.map(function (r) {
      return "<code>" + escape(r.id) + "</code> " + escape(r.label) + ' <span data-result-ref="' + escape(r.id) + '">' + escape(window.Hyb2Results.formatValue(r)) + "</span>";
    }).join(" · ") + "</p>" : "";
  }

  function renderStatus(context, state) {
    const record = context.record;
    if (!record) {
      return "";
    }
    const purpose = state && typeof state.reportPurpose === "string" ? state.reportPurpose : "";
    const full = context.fullRecord || record;
    const selected = record.scope.kind === "selected_results";
    const done = record.steps.filter(function (step) { return step.status === "ok" || step.status === "no_result"; }).length;
    const stepRows = full.steps.map(function (step) {
      const kept = !selected || record.steps.some(function (item) { return item.id === step.id; });
      // the label only widens the 13 px box's tap area on a touch screen
      // (report.css .report-tick); the box keeps its own aria-label
      const box = '<label class="report-tick"><input class="report-select" type="checkbox" data-action="report-select" data-step="' + escape(step.key) + '"' + (kept ? " checked" : "") +
        (step.key === "parse" ? " disabled" : "") + ' aria-label="Include ' + escape(step.id + " " + step.title) + ' in the report"></label>';
      if (!kept) {
        return [box + ' <code>' + escape(step.id) + "</code>", escape(step.title) + ' <em class="report-left-out">left out</em>', "—", "—", "—", "—"];
      }
      return [box + ' <code>' + escape(step.id) + "</code>", escape(step.title), stepBadge(context, step.key),
        escape(step.scope || "—"), step.completedAt ? timeTag(step.completedAt) : escape(step.status === "ok" || step.status === "no_result" ? "from current inputs" : "—"), escape(pageText(step.detail || ""))];
    });
    return section(
      "status",
      "Analysis status",
      "Steps, scope and purpose",
      '<span class="report-status is-ready">' + formatNumber(done) + " of " + formatNumber(record.steps.length) + " steps completed</span>",
      [
        '<label class="report-purpose"><span>Purpose of this analysis (optional, included in exports)</span>' +
          '<textarea id="report-purpose" name="report-purpose" rows="2" maxlength="1000" autocomplete="off" placeholder="e.g. Which ZIKV genome contacts differ between the African and Asian lineages…">' + escape(purpose) + "</textarea></label>",
        purpose.trim() ? '<p class="report-purpose-print"><strong>Purpose:</strong> ' + escape(purpose.trim()) + "</p>" : "",
        '<p class="report-note">Untick a step to exclude it from the report and all exports. Step IDs match the ZIP. A dash (—) means no result, not zero.</p>',
        selected ? '<p class="notice notice-warning report-selected-note">Selected results report: ' + escape(record.scope.omittedSteps.join(", ")) + ' left out. <button class="quiet-button" type="button" data-action="report-select-all">Include every step</button></p>' : "",
        '<div class="report-subsection report-subsection--table">' + table(["Id", "Step", "Status", "Scope", "Completed", "Detail"], stepRows) + "</div>"
      ].join("")
    );
  }

  function renderKeyResults(context) {
    const record = context.record;
    if (!record) {
      return "";
    }
    const resultRows = record.results.map(function (result) {
      return ['<code>' + escape(result.id) + "</code>", '<code>' + escape(result.step) + "</code>", escape(result.label),
        '<span data-result="' + escape(result.id) + '">' + escape(window.Hyb2Results.formatValue(result)) + "</span>", escape(result.unit), escape(statusLabel(result.status)),
        '<span title="' + escape(window.Hyb2Results.NATURE_TEXT[result.nature] || "") + '">' + escape(result.nature.replace(/_/g, " ")) + "</span>"];
    });
    const tableRows = record.tables.map(function (t) {
      return ['<code>' + escape(t.id) + "</code>", '<code>' + escape(t.step) + "</code>", escape(t.title), escape(t.scope),
        "<code>" + escape(t.file) + "</code>"];
    });
    return section(
      "results-index",
      "Results at a glance",
      "Every result with its id, value, unit and status",
      '<span class="report-status is-ready">' + formatNumber(record.results.filter(function (r) { return r.value !== null; }).length) + " of " + formatNumber(record.results.length) + " with a value</span>",
      [
        '<p class="report-note">The numbers in the sections below carry the same ids (for example "Cells · R10"). Each result covers its step\'s scope in Analysis status.</p>',
        '<details class="report-details" open data-open-key="report-results"><summary>Results (' + formatNumber(record.results.length) + ")</summary>" + table(["Id", "Step", "Result", num("Value"), "Unit", "Status", "Nature"], resultRows) + "</details>",
        tableRows.length ? '<details class="report-details" data-open-key="report-tables"><summary>Data tables (' + formatNumber(tableRows.length) + ")</summary>" + table(["Id", "Step", "Table", "Scope", "File"], tableRows) + "</details>" : ""
      ].join("")
    );
  }

  function renderLimitations(context) {
    const record = context.record;
    return [
      renderReviewChecks(context),
      record ? section(
        "limitations",
        "Warnings and limitations",
        "From the result record",
        '<span class="report-status ' + (record.warnings.length ? "is-warning" : "is-ready") + '">' + formatNumber(record.warnings.length) + (record.warnings.length === 1 ? " warning" : " warnings") + "</span>",
        [
          '<div class="report-subsection"><h3>Warnings</h3>' + (record.warnings.length ? '<ul class="report-review-list">' + record.warnings.map(function (w) {
            return "<li><code>" + escape(w.id) + "</code> (" + escape(w.step) + ") " + escape(pageText(w.text)) + "</li>";
          }).join("") + "</ul>" : '<div class="report-empty is-ready">No warnings for this session.</div>') + "</div>",
          '<div class="report-subsection"><h3>Limitations</h3><ul class="report-review-list">' + record.limitations.map(function (text) { return "<li>" + escape(pageText(text)) + "</li>"; }).join("") + "</ul></div>"
        ].join("")
      ) : ""
    ].join("");
  }

  // panels C to G of the Compare figure, each with the table behind it
  function renderFigurePanels(context) {
    const record = context.record;
    if (!record) {
      return "";
    }
    // K6 panel names, as on the Compare page
    const keys = [["arc_map", "C · Arc map"], ["region_structures", "D, E · Region structures"], ["folding_energy", "F, G · Folding energy"]];
    return keys.filter(function (pair) { return included(context, pair[0]); }).map(function (pair) {
      const step = recordStep(context, pair[0]);
      const figures = record.figures.filter(function (f) { return f.step === step.id; });
      const tables = record.tables.filter(function (t) { return t.step === step.id; });
      const body = figures.map(function (f) {
        const svg = safeCall(f.svg, "");
        // the panel heading already names a figure titled like its panel
        const heading = f.title === pair[1] ? '<span class="report-note-inline">' + escape(f.id + " · " + f.file) + "</span>" : "<h3>" + escape(f.title) + '</h3><span class="report-note-inline">' + escape(f.id) + "</span>";
        return svg ? '<div class="report-visual-wrap"><div class="report-subsection-heading">' + heading + "</div>" + visualBlock(svg, "") + "</div>" : "";
      }).join("");
      const data = tables.length ? '<p class="report-data-note">Data: ' + tables.map(function (t) {
        return "<code>" + escape(t.id + " " + t.file) + "</code>";
      }).join(" · ") + "</p>" : "";
      return '<div class="report-subsection report-figure-panel"><div class="report-subsection-heading report-step-heading"><h3>' + escape(pair[1]) + "</h3>" + stepBadge(context, pair[0]) + "</div>" +
        (body || '<div class="report-empty">' + escape(pageText(step.detail || step.statusText)) + "</div>") + resultRefs(context, pair[0]) + data + "</div>";
    }).join("");
  }

  // [menu label, panel description, one-line menu summary]
  const EXPORT_TEXT = {
    people: ["Offline report", "Save tables, figures and open sections in one offline HTML file. For PDF, choose Print / Save PDF.",
      "Offline HTML to read or archive"],
    package: ["Result package", "The ZIP includes full tables, structures, SVG figures, evidence, provenance, a data dictionary, a JSON summary and a report template.",
      "One ZIP with the full tables, structures and figures"]
  };

  function renderExportPanel(context, state) {
    const exp = state && state.reportExport;
    if (!exp || !EXPORT_TEXT[exp.audience]) {
      return "";
    }
    const text = EXPORT_TEXT[exp.audience];
    const out = ['<section class="report-export-panel" aria-label="Export ' + escape(text[0]) + '" data-report-export-panel>',
      // focused when the panel opens (settleExportPanel). No id: app.js would
      // then put focus back by id after a redraw, and scroll the page to it
      '<div class="report-subsection-heading"><h2 tabindex="-1" data-report-export-title>Export · ' + escape(text[0]) + '</h2><button class="quiet-button" type="button" data-action="report-export-close">Close</button></div>',
      '<p class="report-note">' + escape(text[1]) + "</p>"];
    // a step still being prepared would be exported as pending, not as a result
    if (context.record && context.record.scope.kind === "selected_results") {
      out.push('<p class="notice notice-warning">Selected results report: only the ticked steps are exported (' + escape(context.record.scope.omittedSteps.join(", ")) + " left out), and every file says so.</p>");
    }
    const waiting = context.record ? context.record.steps.filter(function (step) { return step.status === "pending" || step.status === "running"; }) : [];
    if (waiting.length) {
      out.push('<p class="notice notice-warning" data-export-waiting>Still being prepared: ' + escape(waiting.map(function (step) { return step.id + " " + step.title; }).join("; ")) +
        ". These steps are exported as " + escape(waiting.map(function (step) { return statusLabel(step.status).replace("…", "").toLowerCase(); }).filter(function (v, i, a) { return a.indexOf(v) === i; }).join(" or ")) + ", without results; open the export again when they finish to include their results.</p>");
    }
    if (exp.audience === "people") {
      out.push('<div class="report-export-actions"><button class="button" type="button" data-action="report-export-html">Download offline HTML</button></div>');
    } else if (exp.status === "preparing") {
      out.push('<p class="report-note">Preparing the files in this tab…</p>');
    } else if (exp.status === "error") {
      out.push('<p class="notice notice-error" role="alert">' + escape(exp.error || "The export could not be prepared.") + " Close this panel and choose the export again; if it fails again, reload the page and retry.</p>");
    } else if (exp.status === "ready") {
      out.push('<div class="report-export-actions"><button class="button" type="button" data-action="report-export-zip">Download all (about ' + escape(formatBytes(packageSize(context, exp.list), 3)) + ", ZIP)</button></div>");
      out.push(table(["Include", "File", "Contents and fields", num("Size")], exp.list.map(function (f) {
        const box = '<label class="report-tick"><input type="checkbox" data-action="report-export-toggle" data-path="' + escape(f.path) + '"' + (f.excluded ? "" : " checked") + (f.required ? " disabled" : "") +
          ' aria-label="Include ' + escape(f.path) + '"></label>';
        const fields = f.fields && f.fields.length ? '<details class="report-fields"><summary>' + formatNumber(f.fields.length) + (f.fields.length === 1 ? " field" : " fields") + "</summary><code>" +
          f.fields.map(escape).join("</code> <code>") + "</code></details>" : "";
        return [box, "<code>" + escape(f.path) + "</code>" + (f.excluded ? ' <em class="report-left-out">left out</em>' : ""), escape(f.description) + fields, escape(formatBytes(f.bytes))];
      })));
      out.push(exp.list.some(function (f) { return f.excluded; }) ? '<p class="report-note">README.md and manifest.json always list excluded files. The data dictionary covers only included tables.</p>' : "");
      out.push('<p class="report-note">The ZIP includes file names and available SHA-256 hashes, but excludes input files and local paths. Nothing is uploaded.</p>');
    }
    out.push("</section>");
    return out.join("");
  }

  // The size of the ZIP before it is built: the files kept, manifest.json
  // (written at download time, when each file is hashed) and the ZIP's own
  // records. app.js downloads it as zip(files, "hyb2-result").
  function packageSize(context, list) {
    const kept = list.filter(function (f) { return !f.excluded && f.path !== "manifest.json"; });
    const content = kept.reduce(function (sum, f) { return sum + f.bytes; }, 0);
    if (!context.record || !window.Hyb2Results || typeof window.Hyb2Results.packageBytes !== "function") {
      return content;
    }
    const left = list.filter(function (f) { return f.excluded; }).map(function (f) { return f.path; });
    return safeCall(function () { return window.Hyb2Results.packageBytes(kept, context.record, "hyb2-result", left); }, content);
  }

  function section(id, title, kicker, status, body) {
    return [
      '<section class="report-section report-section--' + id + '" id="report-' + id + '">',
      '  <div class="report-section-heading"><div><span class="report-kicker">' + escape(kicker) + '</span><h2>' + escape(title) + '</h2></div>' + status + '</div>',
      '  <div class="report-section-body">', body, "</div>",
      "</section>"
    ].join("");
  }

  function metric(label, value, detail) {
    return '<article class="report-metric"><span class="report-metric-label">' + escape(label) + '</span><strong class="report-metric-value">' + escape(value) + '</strong><span class="report-metric-detail">' + escape(detail) + '</span></article>';
  }

  function definitionList(entries) {
    return '<dl class="report-definition-list">' + entries.filter(Boolean).map(function (entry) {
      const value = entry[1] == null || entry[1] === "" ? "-" : entry[1];
      return '<div><dt>' + escape(entry[0]) + '</dt><dd' + (entry[2] ? ' class="is-mono"' : "") + '>' + escape(value) + '</dd></div>';
    }).join("") + "</dl>";
  }

  function parameterList(parameters) {
    if (!parameters || typeof parameters !== "object") {
      return '<div class="report-empty">No parameter snapshot is available.</div>';
    }
    const entries = Object.keys(parameters).filter(function (key) {
      return parameters[key] !== undefined && parameters[key] !== null && parameters[key] !== "";
    }).map(function (key) {
      return [humanize(key), formatParameter(parameters[key]), isMonoParameter(key)];
    });
    return entries.length ? definitionList(entries) : '<div class="report-empty">No parameter values were set.</div>';
  }

  // K3 column kinds for table(): a header is a plain label, or
  // num(label, unit) for a right-aligned tabular number column, or
  // long(label) for a name that stays on one line, cut with an ellipsis and
  // given its full text as a title (print shows it in full).
  function num(label, unit) {
    return { label: label, num: true, unit: unit || "" };
  }

  function long(label) {
    return { label: label, truncate: true };
  }

  function table(headers, rows) {
    // Wide tables scroll inside their own box on screen instead of widening
    // the page; print styles let them flow at full width.
    const columns = headers.map(function (header) { return typeof header === "string" ? { label: header } : header; });
    // the long-name columns share 60% of the width (names get the most room)
    const longColumns = columns.filter(function (column) { return column.truncate; }).length;
    return '<div class="report-table-scroll"><table class="report-table"><thead><tr>' + columns.map(function (column) {
      return '<th scope="col"' + (column.num ? ' class="num"' : "") + (column.truncate ? ' style="width:' + Math.round(60 / longColumns) + '%"' : "") + '>' + (column.hidden ? '<span class="visually-hidden">' + escape(column.label) + "</span>" : escape(column.label)) + (column.unit ? ' <span class="unit">' + escape(column.unit) + "</span>" : "") + '</th>';
    }).join("") + '</tr></thead><tbody>' + rows.map(function (row) {
      return '<tr>' + row.map(function (cell, index) {
        const column = columns[index] || {};
        if (column.truncate) {
          // cells are escaped markup: their text, tags removed, is a safe title
          return '<td class="cell-truncate" title="' + String(cell).replace(/<[^>]*>/g, "") + '">' + cell + '</td>';
        }
        return '<td' + (column.num ? ' class="num"' : "") + '>' + cell + '</td>';
      }).join("") + '</tr>';
    }).join("") + '</tbody></table></div>';
  }

  function visualBlock(svg, note) {
    return '<div class="report-visual">' + svg + (note ? '<p class="report-note-inline">' + escape(note) + '</p>' : "") + '</div>';
  }

  // ---- printable figures: light like every SVG export (K4), with axis
  // ticks and titles (K5) and a colour bar (K1) drawn into the SVG itself.
  // Without ui-kit.js (the node checks) the axes keep their two end ticks
  // and the colour bar is left out.
  const FIGURE_INK = "#132c47";
  const FIGURE_MUTED = "#5b6c80";
  const FIGURE_LINE = "#c2d3db";
  const FIGURE_GRID = "#e6eef2";
  const FIGURE_FONT = "ui-sans-serif, system-ui, -apple-system, &quot;Segoe UI&quot;, sans-serif";
  const MAP_LEFT_PAD = 26; // room left of the plot for the rotated y-axis title

  function uiKit() {
    return typeof window !== "undefined" && window.Hyb2UiKit ? window.Hyb2UiKit : null;
  }

  // nice ticks (K5) with both ends
  function axisTicks(min, max, target) {
    const kit = uiKit();
    return kit ? kit.niceTicks(min, max, target || 5) : (min === max ? [min] : [min, max]);
  }

  function axisText(x, y, anchor, text, extra) {
    return '<text x="' + fixed(x) + '" y="' + fixed(y) + '" text-anchor="' + anchor + '" font-family="' + FIGURE_FONT + '" font-size="10" fill="' + FIGURE_MUTED + '"' + (extra || "") + ">" + escape(text) + "</text>";
  }

  // x axis below a plot: ticks over [lo, hi], position(v) -> x
  function xAxisSvg(plot, lo, hi, position, title) {
    const bottom = plot.top + plot.height;
    const ticks = axisTicks(lo, hi, 6).map(function (value, index, all) {
      const x = position(value);
      const anchor = all.length > 1 && index === 0 ? "start" : all.length > 1 && index === all.length - 1 ? "end" : "middle";
      return '<line x1="' + fixed(x) + '" x2="' + fixed(x) + '" y1="' + bottom + '" y2="' + (bottom + 4) + '" stroke="' + FIGURE_MUTED + '" stroke-width="0.75"></line>' + axisText(x, bottom + 15, anchor, formatNumber(value));
    }).join("");
    return ticks + '<text x="' + fixed(plot.left + plot.width / 2) + '" y="' + (bottom + 32) + '" text-anchor="middle" font-family="' + FIGURE_FONT + '" font-size="11" font-weight="600" fill="' + FIGURE_INK + '">' + escape(title) + "</text>";
  }

  // y axis left of a plot; grid lines across it when asked
  function yAxisSvg(plot, lo, hi, position, title, grid) {
    const ticks = axisTicks(lo, hi, 5).map(function (value) {
      const y = position(value);
      return (grid ? '<line x1="' + plot.left + '" x2="' + (plot.left + plot.width) + '" y1="' + fixed(y) + '" y2="' + fixed(y) + '" stroke="' + FIGURE_GRID + '" stroke-width="0.75"></line>' : "") +
        '<line x1="' + (plot.left - 4) + '" x2="' + plot.left + '" y1="' + fixed(y) + '" y2="' + fixed(y) + '" stroke="' + FIGURE_MUTED + '" stroke-width="0.75"></line>' + axisText(plot.left - 6, y + 3.5, "end", formatNumber(value));
    }).join("");
    const middle = plot.top + plot.height / 2;
    const x = plot.titleX;
    return ticks + '<text x="' + x + '" y="' + fixed(middle) + '" transform="rotate(-90 ' + x + " " + fixed(middle) + ')" text-anchor="middle" font-family="' + FIGURE_FONT + '" font-size="11" font-weight="600" fill="' + FIGURE_INK + '">' + escape(title) + "</text>";
  }

  // K1 colour bar under the plot, right-aligned
  function legendSvg(plot, opts) {
    const kit = uiKit();
    if (!kit) {
      return "";
    }
    const width = 240;
    return kit.legend.svg(Object.assign({ orientation: "horizontal", x: plot.left + plot.width - width, y: plot.top + plot.height + 44, width: width, height: 10, ink: FIGURE_INK, muted: FIGURE_MUTED }, opts));
  }

  function positionTitle(rna) {
    return (rna || "RNA") + " position (nt)";
  }

  // a binned map's frame: background, axes over inclusive nt coordinates
  // (y grows upwards from (0, 0) at the bottom left, as on the page), and
  // the colour bar
  function mapFrame(plot, extent, titles, legend) {
    const xSpan = Math.max(1, extent.xEnd - extent.xStart);
    const ySpan = Math.max(1, extent.yEnd - extent.yStart);
    return xAxisSvg(plot, extent.xStart, extent.xEnd - 1, function (v) { return plot.left + (v - extent.xStart) / xSpan * plot.width; }, titles[0]) +
      yAxisSvg(plot, extent.yStart, extent.yEnd - 1, function (v) { return plot.top + plot.height - (v - extent.yStart) / ySpan * plot.height; }, titles[1], false) +
      legendSvg(plot, legend);
  }

  const MAP_HEIGHT = 430;

  function mapSvgOpen(className, label, title) {
    return '<svg class="report-svg ' + className + '" viewBox="' + (-MAP_LEFT_PAD) + " 0 " + (760 + MAP_LEFT_PAD) + " " + MAP_HEIGHT + '" role="img" aria-label="' + escape(label) + '">' +
      "<title>" + escape(title) + "</title>" +
      '<rect x="' + (-MAP_LEFT_PAD) + '" y="0" width="' + (760 + MAP_LEFT_PAD) + '" height="' + MAP_HEIGHT + '" fill="#ffffff"></rect>';
  }

  // the Contact Map page's colour-bar title: "Record count (linear)",
  // "Cluster support (log1p)"
  function contactMeasureTitle(contact) {
    return (contact && contact.measure === "support" ? "Cluster support" : "Record count") + (contact && contact.scale === "log" ? " (log1p)" : " (linear)");
  }

  // colour bar of the contact map over display values (linear or log1p);
  // the top tick reads "≥ cap" when the cap clips the largest value
  function contactLegend(cap, contact, displayMax) {
    const top = Math.max(cap, 1e-9);
    const clipped = number(displayMax) > cap;
    return {
      kind: "sequential",
      colorAt: function (t) { return brandHeatColor(t, contact); },
      min: 0,
      max: top,
      ticks: axisTicks(0, top, 4),
      format: function (value) { return (clipped && value === top ? "\u2265 " : "") + formatNumber(value); },
      title: contactMeasureTitle(contact)
    };
  }

  function renderHeatmap(matrix, contact) {
    const cells = Array.isArray(matrix.cells) ? matrix.cells : [];
    if (!cells.length) {
      return '<div class="report-empty">No contact-map cells were generated.</div>';
    }
    const shown = boundedItems(cells, MAX_VISUAL_CELLS, function (left, right) {
      return visualCellValue(right, contact) - visualCellValue(left, contact) || sortCells(left, right);
    });
    const binSize = Math.max(1, number(matrix.binSize, 1));
    const xStart = extrema(cells, "x", "min");
    const yStart = extrema(cells, "y", "min");
    const xEnd = extrema(cells, "x", "max") + binSize;
    const yEnd = extrema(cells, "y", "max") + binSize;
    const plotLeft = 58;
    const plotTop = 28;
    const plotWidth = 650;
    const plotHeight = 300;
    const cap = Math.max(0, number(matrix.cap, number(matrix.max, 0)));
    const selected = contact && contact.selection;
    const rects = shown.map(function (cell) {
      const x = plotLeft + ((number(cell.x) - xStart) / Math.max(1, xEnd - xStart)) * plotWidth;
      const y = plotTop + ((yEnd - number(cell.y) - binSize) / Math.max(1, yEnd - yStart)) * plotHeight;
      const width = Math.max(1, binSize / Math.max(1, xEnd - xStart) * plotWidth + 0.5);
      const height = Math.max(1, binSize / Math.max(1, yEnd - yStart) * plotHeight + 0.5);
      const ratio = cap ? Math.max(0, Math.min(1, visualCellValue(cell, contact) / cap)) : 0;
      const isSelected = selected && number(selected.x) === number(cell.x) && number(selected.y) === number(cell.y);
      return '<rect x="' + fixed(x) + '" y="' + fixed(y) + '" width="' + fixed(width) + '" height="' + fixed(height) + '" fill="' + brandHeatColor(ratio, contact) + '"' + (isSelected ? ' stroke="#222222" stroke-width="2"' : "") + '><title>' + escape(range(cell.x, number(cell.x) + binSize - 1) + " x " + range(cell.y, number(cell.y) + binSize - 1) + "; value " + formatNumber(cell.value)) + '</title></rect>';
    }).join("");
    const plot = { left: plotLeft, top: plotTop, width: plotWidth, height: plotHeight, titleX: -12 };
    const svg = [
      mapSvgOpen("report-heatmap-svg", "Printable contact map", "Contact map for " + (contact && contact.rnaX || "RNA X") + " and " + (contact && contact.rnaY || "RNA Y")),
      '<rect x="' + plotLeft + '" y="' + plotTop + '" width="' + plotWidth + '" height="' + plotHeight + '" fill="' + (contact && contact.palette === "greys-inverted" ? "#000000" : "#ffffff") + '" stroke="' + FIGURE_LINE + '"></rect>',
      rects,
      mapFrame(plot, { xStart: xStart, xEnd: xEnd, yStart: yStart, yEnd: yEnd }, [positionTitle(contact && contact.rnaX), positionTitle(contact && contact.rnaY)], contactLegend(cap, contact, matrix.max)),
      '</svg>'
    ].join("");
    return contact && contact.palette === "monochrome"
      ? svg.replaceAll(FIGURE_INK, "#222222").replaceAll(FIGURE_MUTED, "#666666").replaceAll(FIGURE_LINE, "#cccccc").replaceAll(FIGURE_GRID, "#eeeeee")
      : svg;
  }

  function renderCoverageSvg(items, maximum, color, selectedStart, rna, measure) {
    const bins = downsample(items || [], MAX_VISUAL_BINS);
    if (!bins.length) {
      return '<div class="report-empty">No coverage bins were generated.</div>';
    }
    const plot = { left: 68, top: 14, width: 672, height: 150, titleX: 14 };
    const maxValue = Math.max(0, number(maximum, maxSeriesValue(bins)));
    const barWidth = plot.width / bins.length;
    const first = number(bins[0].start);
    const last = number(bins[bins.length - 1].end);
    const span = Math.max(1, last - first + 1);
    const bars = bins.map(function (bin, index) {
      const value = Math.max(0, number(bin.value));
      const height = maxValue ? value / maxValue * plot.height : 0;
      const selected = selectedStart != null && number(selectedStart) >= number(bin.start) && number(selectedStart) <= number(bin.end);
      return '<rect x="' + fixed(plot.left + index * barWidth) + '" y="' + fixed(plot.top + plot.height - height) + '" width="' + fixed(Math.max(1, barWidth - 0.5)) + '" height="' + fixed(height) + '" fill="' + (selected ? "#E64B35" : color) + '"><title>' + escape(range(bin.start, bin.end) + "; value " + formatNumber(value)) + '</title></rect>';
    }).join("");
    return [
      '<svg class="report-svg report-coverage-svg" viewBox="0 0 760 212" role="img" aria-label="Printable coverage profile">',
      '<title>RNA interaction coverage profile</title>',
      '<rect x="0" y="0" width="760" height="212" fill="#ffffff"></rect>',
      maxValue ? yAxisSvg(plot, 0, maxValue, function (v) { return plot.top + plot.height - v / maxValue * plot.height; }, measure || "Coverage", true) : "",
      bars,
      '<line x1="' + plot.left + '" y1="' + (plot.top + plot.height) + '" x2="' + (plot.left + plot.width) + '" y2="' + (plot.top + plot.height) + '" stroke="' + FIGURE_LINE + '"></line>',
      xAxisSvg(plot, first, last, function (v) { return plot.left + (v - first + 0.5) / span * plot.width; }, positionTitle(rna)),
      '</svg>'
    ].join("");
  }

  function renderComparisonMapSvg(result, comparison, mode) {
    const source = mode === "conserved" ? (result.conservedCells || []) : (result.cells || []);
    if (!source.length) {
      return '<div class="report-empty">No bins are available for this comparison view.</div>';
    }
    const shown = boundedItems(source, MAX_VISUAL_CELLS, mode === "conserved" ? sortConservedCells : sortEffectCells);
    const binSize = Math.max(1, number(result.binSize, 1));
    const xStart = extrema(source, "x", "min");
    const yStart = extrema(source, "y", "min");
    const xEnd = extrema(source, "x", "max") + binSize;
    const yEnd = extrema(source, "y", "max") + binSize;
    const plotLeft = 52;
    const plotTop = 24;
    const plotWidth = 650;
    const plotHeight = 300;
    const cap = Math.max(0.25, number(result.effectCap, 1));
    const selected = comparison.selection;
    const rects = shown.map(function (cell) {
      const x = plotLeft + ((number(cell.x) - xStart) / Math.max(1, xEnd - xStart)) * plotWidth;
      const y = plotTop + ((yEnd - number(cell.y) - binSize) / Math.max(1, yEnd - yStart)) * plotHeight;
      const width = Math.max(1, binSize / Math.max(1, xEnd - xStart) * plotWidth + 0.5);
      const height = Math.max(1, binSize / Math.max(1, yEnd - yStart) * plotHeight + 0.5);
      const ratio = mode === "conserved"
        ? conservedRatio(cell.similarity, result)
        : number(cell.effect) / cap;
      const fill = mode === "conserved" ? conservedColor(ratio) : effectColor(ratio);
      const isSelected = selected && number(selected.x) === number(cell.x) && number(selected.y) === number(cell.y);
      return '<rect x="' + fixed(x) + '" y="' + fixed(y) + '" width="' + fixed(width) + '" height="' + fixed(height) + '" fill="' + fill + '"' + (isSelected ? ' stroke="#132c47" stroke-width="2"' : "") + '><title>' + escape(range(cell.x, number(cell.x) + binSize - 1) + " x " + range(cell.y, number(cell.y) + binSize - 1) + (mode === "conserved" ? "; similarity " + formatNumber(cell.similarity) : "; effect " + formatNumber(cell.effect))) + '</title></rect>';
    }).join("");
    const plot = { left: plotLeft, top: plotTop, width: plotWidth, height: plotHeight, titleX: -12 };
    return [
      mapSvgOpen("report-heatmap-svg", "Printable comparison map", mode === "conserved" ? "Similarity heatmap" : "Log₂ ratio of mean counts"),
      '<rect x="' + plotLeft + '" y="' + plotTop + '" width="' + plotWidth + '" height="' + plotHeight + '" fill="' + (mode !== "conserved" ? "#f7fafb" : comparison.similarityPanel === "grey" ? SIMILARITY_GREY_PANEL : "#ffffff") + '" stroke="' + FIGURE_LINE + '"></rect>',
      rects,
      mapFrame(plot, { xStart: xStart, xEnd: xEnd, yStart: yStart, yEnd: yEnd }, [positionTitle(comparison.rnaX), positionTitle(comparison.rnaY)],
        mode === "conserved" ? similarityLegend(result, comparison) : effectLegend(cap, comparison)),
      '</svg>'
    ].join("");
  }

  // diverging: negative (cyan) = higher in B, positive (vermilion) = higher in A
  function effectLegend(cap, comparison) {
    return {
      kind: "diverging",
      colorAt: function (t) { return effectColor(t * 2 - 1); },
      min: -cap,
      max: cap,
      ticks: [-cap, -cap / 2, 0, cap / 2, cap],
      title: "Log₂ ratio of mean counts (" + (comparison.conditionALabel || "A") + " / " + (comparison.conditionBLabel || "B") + ")",
      lowLabel: "Higher in " + (comparison.conditionBLabel || "B"),
      highLabel: "Higher in " + (comparison.conditionALabel || "A")
    };
  }

  // white at the smallest plotted count, teal (#00A087) at the 95% quantile cap
  function similarityLegend(result, comparison) {
    const cap = Math.max(1, number(result && result.similarityCap, 1));
    const floor = Math.min(cap, similarityFloorOf(result));
    const title = "min(" + (comparison.conditionALabel || "A") + ", " + (comparison.conditionBLabel || "B") + ") raw count";
    if (!(cap > floor) || !Number.isFinite(floor)) {
      // a single plotted value: one colour, the midpoint of the ramp
      return { kind: "sequential", colorAt: function () { return conservedColor(0.5); }, min: cap - 0.5, max: cap + 0.5, ticks: [cap], title: title };
    }
    return { kind: "sequential", colorAt: conservedColor, min: floor, max: cap, title: title, highLabel: "95th percentile" };
  }

  function parameterSnapshot(name, state, fallback) {
    if (window.Hyb2UI && typeof window.Hyb2UI[name] === "function") {
      const result = safeCall(function () { return window.Hyb2UI[name](state); }, null);
      if (result) {
        return result;
      }
    }
    return { parameters: fallback || {} };
  }

  function sourceHybMetadata(state) {
    if (window.Hyb2UI && typeof window.Hyb2UI.sourceHyb === "function") {
      return window.Hyb2UI.sourceHyb(state);
    }
    const summary = state.summary || {};
    return {
      fileName: summary.fileName || "",
      fileSize: summary.fileSize == null ? null : summary.fileSize,
      sha256: summary.sha256 || null,
      sha256Status: summary.sha256 ? "available" : (summary.sha256Unavailable ? "unavailable" : "pending")
    };
  }

  // state.reference is DatasetInfo.reference from DataProvider.listDatasets().
  function sourceFastaMetadata(state) {
    const fasta = state.reference;
    if (!fasta) {
      return null;
    }
    return {
      fileName: fasta.fileName || "",
      fileSize: fasta.fileSize == null ? null : fasta.fileSize,
      sha256: fasta.sha256 || null,
      sha256Status: fasta.sha256 ? "available" : (fasta.sha256Unavailable ? "unavailable" : "pending"),
      sequenceCount: referenceSequenceCount(fasta),
      mappedRnas: mappedFastaCount(fasta, (state.summary || {}).rnaNames)
    };
  }

  function referenceSequenceCount(reference) {
    if (!reference) {
      return 0;
    }
    if (Number.isFinite(Number(reference.sequenceCount))) {
      return Number(reference.sequenceCount);
    }
    return Array.isArray(reference.sequences) ? reference.sequences.length : 0;
  }

  function findMatrixCell(matrix, selection) {
    if (!matrix || !selection) {
      return null;
    }
    if (matrix.cellMap && matrix.cellMap[selection.x + ":" + selection.y]) {
      return matrix.cellMap[selection.x + ":" + selection.y];
    }
    return (matrix.cells || []).find(function (cell) { return number(cell.x) === number(selection.x) && number(cell.y) === number(selection.y); }) || null;
  }

  function findComparisonCell(result, selection) {
    if (!result || !selection) {
      return null;
    }
    if (typeof result.cellLookup === "function") {
      return result.cellLookup(selection.x, selection.y);
    }
    if (result.cellMap && result.cellMap[selection.x + ":" + selection.y]) {
      return result.cellMap[selection.x + ":" + selection.y];
    }
    return (result.cells || []).find(function (cell) { return number(cell.x) === number(selection.x) && number(cell.y) === number(selection.y); }) || null;
  }

  function downsample(items, maximum) {
    const source = Array.isArray(items) ? items : [];
    if (source.length <= maximum) {
      return source;
    }
    const step = Math.ceil(source.length / maximum);
    const output = [];
    for (let index = 0; index < source.length; index += step) {
      const group = source.slice(index, index + step);
      output.push({
        start: group[0].start,
        end: group[group.length - 1].end,
        value: group.reduce(function (total, item) { return total + number(item.value); }, 0) / group.length
      });
    }
    return output;
  }

  function boundedItems(items, maximum, sorter) {
    const source = Array.isArray(items) ? items : [];
    if (source.length <= maximum * 8) {
      return source.slice().sort(sorter).slice(0, maximum);
    }
    const step = Math.max(1, Math.ceil(source.length / (maximum * 4)));
    const sampled = [];
    for (let index = 0; index < source.length && sampled.length < maximum * 4; index += step) {
      sampled.push(source[index]);
    }
    return sampled.sort(sorter).slice(0, maximum);
  }

  function extrema(items, key, direction) {
    const values = Array.isArray(items) ? items : [];
    if (!values.length) {
      return 0;
    }
    return values.reduce(function (current, item) {
      const value = number(item && item[key]);
      return direction === "max" ? Math.max(current, value) : Math.min(current, value);
    }, direction === "max" ? -Infinity : Infinity);
  }

  function maxSeriesValue(items) {
    return (items || []).reduce(function (maximum, item) { return Math.max(maximum, number(item.value)); }, 0);
  }

  function visualCellValue(cell, contact) {
    const value = number(cell && cell.value);
    return contact && contact.scale === "log" ? Math.log1p(Math.max(0, value)) : value;
  }

  function sortRecords(left, right) {
    return number(right.supportCount) - number(left.supportCount) || number(right.rawReadCount) - number(left.rawReadCount) || String(left.id || "").localeCompare(String(right.id || ""));
  }

  function sortCells(left, right) {
    return number(right.value) - number(left.value) || number(left.x) - number(right.x) || number(left.y) - number(right.y);
  }

  function sortEffectCells(left, right) {
    return Math.abs(number(right.effect)) - Math.abs(number(left.effect)) || number(left.x) - number(right.x) || number(left.y) - number(right.y);
  }

  function sortConservedCells(left, right) {
    return number(right.similarity) - number(left.similarity) || number(left.x) - number(right.x) || number(left.y) - number(right.y);
  }

  // the Contact Map's colour style, as named on that page
  function contactPaletteName(contact) {
    const palettes = typeof window !== "undefined" && window.Hyb2UI && window.Hyb2UI.contactPalettes || [];
    const match = palettes.find(function (palette) { return palette.value === (contact && contact.palette); });
    return match ? match.kicker : (contact && contact.palette === "monochrome" ? "White and black" : "Mint–navy sequential");
  }

  // the Contact Map's "Mint–navy sequential" scale in its light (export)
  // form from analysis-ui.js (K4), with an identical standalone fallback
  function brandHeatColor(ratio, contact) {
    const value = Math.max(0, Math.min(1, number(ratio)));
    if (contact && contact.palette === "monochrome") {
      const grey = Math.round(255 * (1 - Math.round(value * 1023) / 1023));
      return "rgb(" + [grey, grey, grey].join(", ") + ")";
    }
    if (typeof window !== "undefined" && window.Hyb2UI && typeof window.Hyb2UI.viridis === "function") {
      return window.Hyb2UI.viridis(value, "light", contact && contact.palette);
    }
    const stops = [[145, 209, 194], [77, 187, 213], [0, 160, 135], [60, 84, 136]].map(srgbToLab);
    const scaled = Math.round(value * 1023) / 1023 * (stops.length - 1);
    const at = Math.min(stops.length - 2, Math.floor(scaled));
    const t = scaled - at;
    const rgb = labToSrgb([0, 1, 2].map(function (channel) {
      return stops[at][channel] + (stops[at + 1][channel] - stops[at][channel]) * t;
    }));
    return "rgb(" + rgb.join(", ") + ")";
  }

  // similarity_heatmap.R: counts capped at the 95% quantile, then
  // the reference figure presents that range in white–teal (#00A087),
  // so white is the smallest plotted count (not zero) and teal (#00A087) the cap.
  // A single-valued range maps to the midpoint, like scales::rescale().
  function conservedRatio(similarity, result) {
    const cap = Math.max(1, number(result && result.similarityCap, 1));
    const floor = Math.min(cap, similarityFloorOf(result));
    if (!(cap > floor)) {
      return 0.5;
    }
    return Math.max(0, Math.min(1, (Math.min(number(similarity), cap) - floor) / (cap - floor)));
  }

  function similarityFloorOf(result) {
    const floor = number(result && result.similarityFloor);
    if (floor > 0) {
      return floor;
    }
    return ((result && result.conservedCells) || []).reduce(function (minimum, cell) {
      const value = number(cell.similarity);
      return value > 0 && value < minimum ? value : minimum;
    }, Infinity);
  }

  // scales::pal_seq_gradient interpolates in CIELAB (farver, D65 white).
  function conservedColor(ratio) {
    const from = srgbToLab(hexRgb("#ffffff"));
    const to = srgbToLab(hexRgb("#00A087"));
    const t = Math.max(0, Math.min(1, number(ratio)));
    const rgb = labToSrgb([from[0] + (to[0] - from[0]) * t, from[1] + (to[1] - from[1]) * t, from[2] + (to[2] - from[2]) * t]);
    return "rgb(" + rgb[0] + ", " + rgb[1] + ", " + rgb[2] + ")";
  }

  const LAB_WHITE = [0.95047, 1, 1.08883];

  function srgbToLab(rgb) {
    const linear = rgb.map(function (channel) {
      const value = channel / 255;
      return value <= 0.04045 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4);
    });
    const xyz = [
      0.4124564 * linear[0] + 0.3575761 * linear[1] + 0.1804375 * linear[2],
      0.2126729 * linear[0] + 0.7151522 * linear[1] + 0.0721750 * linear[2],
      0.0193339 * linear[0] + 0.1191920 * linear[1] + 0.9503041 * linear[2]
    ].map(function (value, index) {
      const t = value / LAB_WHITE[index];
      return t > 216 / 24389 ? Math.cbrt(t) : (24389 / 27 * t + 16) / 116;
    });
    return [116 * xyz[1] - 16, 500 * (xyz[0] - xyz[1]), 200 * (xyz[1] - xyz[2])];
  }

  function labToSrgb(lab) {
    const fy = (lab[0] + 16) / 116;
    const xyz = [fy + lab[1] / 500, fy, fy - lab[2] / 200].map(function (value, index) {
      const cube = value * value * value;
      return LAB_WHITE[index] * (cube > 216 / 24389 ? cube : (116 * value - 16) / (24389 / 27));
    });
    return [
      3.2404542 * xyz[0] - 1.5371385 * xyz[1] - 0.4985314 * xyz[2],
      -0.9692660 * xyz[0] + 1.8760108 * xyz[1] + 0.0415560 * xyz[2],
      0.0556434 * xyz[0] - 0.2040259 * xyz[1] + 1.0572252 * xyz[2]
    ].map(function (value) {
      const encoded = value <= 0.0031308 ? 12.92 * value : 1.055 * Math.pow(value, 1 / 2.4) - 0.055;
      return Math.max(0, Math.min(255, Math.round(encoded * 255)));
    });
  }

  function effectColor(value) {
    const bounded = Math.max(-1, Math.min(1, number(value)));
    return bounded >= 0
      ? interpolateColor("#f5f8fa", "#E64B35", bounded)
      : interpolateColor("#f5f8fa", "#4DBBD5", Math.abs(bounded));
  }

  function interpolateColor(from, to, ratio) {
    const first = hexRgb(from);
    const second = hexRgb(to);
    const t = Math.max(0, Math.min(1, number(ratio)));
    return "rgb(" + Math.round(first[0] + (second[0] - first[0]) * t) + ", " + Math.round(first[1] + (second[1] - first[1]) * t) + ", " + Math.round(first[2] + (second[2] - first[2]) * t) + ")";
  }

  function hexRgb(value) {
    const hex = String(value || "#000000").replace("#", "");
    return [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16)];
  }

  // Matched names among `names` (the analysed RNAs) when given: the mapping
  // also holds RNAs of datasets outside the analysis scope.
  // Whether chimeric reads shaped a structure result, and how: one rule for
  // the page and the exported files (results.js).
  function structureGuidedByReads(result) {
    return Boolean(window.Hyb2Results && window.Hyb2Results.structureGuidedByReads(result));
  }

  function structureEvidenceLabel(result) {
    return window.Hyb2Results ? window.Hyb2Results.structureEvidenceLabel(result) : "-";
  }

  function mappedFastaCount(fasta, names) {
    if (!fasta || !fasta.mapping) return 0;
    return (names || Object.keys(fasta.mapping)).filter(function (key) { return fasta.mapping[key]; }).length;
  }

  // a key as a sentence-case label: "conditionALabel" → "Condition A label",
  // "rnaX" → "RNA X", "not_run" → "Not run"
  function humanize(value) {
    const text = String(value || "").replace(/_/g, " ")
      .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
      .replace(/([A-Z])([A-Z][a-z])/g, "$1 $2")
      .replace(/\b[A-Z](?=[a-z])/g, function (letter) { return letter.toLowerCase(); })
      .replace(/\brna\b/gi, "RNA");
    return text.charAt(0).toUpperCase() + text.slice(1);
  }

  function isMonoParameter(key) {
    return /rna|start|end|bin|cap|coordinate|range|hash|reference|mode/i.test(String(key || ""));
  }

  function formatParameter(value) {
    if (value === true) return "Yes";
    if (value === false) return "No";
    if (value && typeof value === "object") {
      return JSON.stringify(value);
    }
    return String(value == null || value === "" ? "-" : value);
  }

  // Energies as the RNA Structure page and the DBN/CT files show them:
  // two decimals, ASCII minus ("-25.50").
  function formatEnergy(value, unit) {
    if (value == null || !String(value).trim()) return "-";
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed.toFixed(2) + (unit ? " " + unit : "") : "-";
  }

  function formatNumber(value, fallback) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? numberFormatter.format(parsed) : (fallback == null ? "-" : String(fallback));
  }

  function formatPercent(value) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed)) return "-";
    return new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 1 }).format(parsed);
  }

  // digits: significant digits of a rounded size ("about 847 KB")
  function formatBytes(value, digits) {
    const bytes = Number(value);
    if (!Number.isFinite(bytes) || bytes <= 0) return "-";
    const units = ["B", "KB", "MB", "GB"];
    const index = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
    const formatter = digits ? new Intl.NumberFormat("en-US", { maximumSignificantDigits: digits }) : numberFormatter;
    return formatter.format(bytes / Math.pow(1024, index)) + " " + units[index];
  }

  // page display only, in the viewer's local time: "16 Oct 2026, 23:54 (UTC+1)".
  // The result record and every export keep generatedAt / completedAt as ISO.
  const TIMESTAMP_FORMAT = new Intl.DateTimeFormat("en-US", {
    day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZoneName: "shortOffset"
  });
  function formatTimestamp(value) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
      return "Local time";
    }
    const parts = {};
    TIMESTAMP_FORMAT.formatToParts(date).forEach(function (part) { parts[part.type] = part.value; });
    const zone = String(parts.timeZoneName || "GMT").replace(/^GMT([+-]0)?$/, "GMT").replace(/^GMT/, "UTC").replace("-", "\u2212");
    return parts.day + " " + parts.month + " " + parts.year + ", " + parts.hour + ":" + parts.minute + " (" + zone + ")";
  }

  // a <time> element: readable text, the ISO value in datetime and title
  function timeTag(value) {
    const date = new Date(value);
    const iso = Number.isNaN(date.getTime()) ? "" : date.toISOString();
    return iso ? '<time datetime="' + escape(iso) + '" title="' + escape(iso) + '">' + escape(formatTimestamp(value)) + "</time>" : escape(formatTimestamp(value));
  }

  function range(start, end) {
    if (start == null || end == null || start === "" || end === "") return "-";
    return String(start) + "-" + String(end);
  }

  function number(value, fallback) {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : (fallback == null ? 0 : fallback);
  }

  function fixed(value) {
    return number(value).toFixed(2);
  }

  function truncateText(value, maximum) {
    const text = String(value == null ? "" : value);
    if (text.length <= maximum) return text;
    const head = Math.ceil(maximum * 0.62);
    const tail = Math.max(1, maximum - head - 18);
    return text.slice(0, head) + " … " + text.slice(-tail);
  }

  // a shortened id in <code>, its full value in the title
  function truncatedCode(value, maximum) {
    const text = String(value == null ? "" : value);
    return "<code" + (text.length > maximum ? ' title="' + escape(text) + '"' : "") + ">" + escape(truncateText(text, maximum)) + "</code>";
  }

  // the whole of a shortened sequence, folded away under the short one
  function fullValue(value, maximum, label) {
    const text = String(value == null ? "" : value);
    if (text.length <= maximum) return "";
    return '<details class="report-full-value"><summary>Show the full ' + escape(label) + " (" + formatNumber(text.length) + " characters)</summary><pre class=\"report-sequence\"><code>" + escape(text) + "</code></pre></details>";
  }

  function safeCall(callback, fallback) {
    try {
      return callback();
    } catch (error) {
      return fallback;
    }
  }

  function escape(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#039;");
  }

  window.Hyb2Report = {
    render: render,
    afterRender: afterRender
  };
}());
