(function () {
  "use strict";

  const formatNumber = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
  // the collapsed base-pair list draws at most this many rows (a long
  // fold has thousands; the dot-bracket and exports hold all of them)
  const BASE_PAIR_LIST_LIMIT = 500;
  // long tables (100+ rows): the browser skips their layout while off screen
  const LONG_TABLE_STYLE = ' style="content-visibility:auto;contain-intrinsic-size:auto 480px"';
  // fixed-precision figures (energies, weights, seconds) in the same locale
  const fixedFormatters = {};
  function formatFixed(value, digits) {
    if (!fixedFormatters[digits]) {
      fixedFormatters[digits] = new Intl.NumberFormat("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
    }
    return fixedFormatters[digits].format(value);
  }

  function chimeraLabel(value) {
    return window.Hyb2ChimeraTypes ? window.Hyb2ChimeraTypes.label(value) : value;
  }

  // The label as a table cell shows it, in full on two lines
  // ("Separated ·" / "5′ arm first"): it breaks after the "·", never
  // before it and never inside "5′ arm".
  function chimeraCellHtml(value) {
    return escape(chimeraLabel(value)).replace(/ ·/g, "\u00a0·").replace(/([53]′) arm/g, "$1\u00a0arm");
  }

  function renderInteractions(state) {
    const filters = state.filters || window.Hyb2Data.defaultInteractionFilters();
    const rnas = state.summary.rnaNames || [];
    const chimeraTypes = state.summary.chimeraTypes || [];
    // Rows and partner counts come from DataProvider.queryHybrids /
    // getTopInteractions via page-data.js; null while loading.
    const interactions = state.view && state.view.interactions || null;
    const partners = filters.rna && interactions ? interactions.partners || [] : [];
    const selectedRecord = findRecord(state, state.selectedRecordIndex);
    const armIssue = interactionArmIssue(filters, state);

    return [
      '<div class="page-heading">',
      "<div><h1>Interactions</h1><p>Filter, inspect, and export local HYB records.</p></div>",
      '<div class="inline-actions heading-export"><details class="export-menu"><summary class="button button-secondary">Export</summary><div class="export-menu-list" role="menu"><button class="export-menu-item" type="button" role="menuitem" data-feature-action="export-filtered-csv">Filtered records · CSV</button><button class="export-menu-item" type="button" role="menuitem" data-feature-action="export-filtered-hyb">Filtered records · HYB</button><button class="export-menu-item" type="button" role="menuitem" data-feature-action="interactions-export-params">Parameters · JSON</button></div></details></div>',
      "</div>",
      '<section class="analysis-controls data-card">',
      '<div class="control-grid control-grid-wide">',
      renderSelectControl("RNA", "rna", filters.rna, [{ value: "", label: "All RNAs" }].concat(rnas.map(function (rna) { return { value: rna, label: rna }; })), "interaction-filter"),
      renderSelectControl("Partner", "partner", filters.partner, partnerOptions(rnas, filters.rna), "interaction-filter"),
      renderSelectControl("Interaction type", "type", filters.type, [
        { value: "all", label: "All" },
        { value: "intra", label: "Intra-RNA" },
        { value: "inter", label: "Inter-RNA" },
        { value: "homodimer", label: "Homodimer proxy (overlap ≥ 5)" }
      ], "interaction-filter"),
      renderSelectControl("Count mode", "countMode", filters.countMode, [
        { value: "support", label: "Cluster support" },
        { value: "records", label: "Records" }
      ], "interaction-filter"),
      renderSelectControl("Chimera pattern", "chimeraType", filters.chimeraType, [{ value: "all", label: "All chimera patterns" }].concat(chimeraTypes.map(function (item) { return { value: item.name, label: chimeraLabel(item.name) }; })), "interaction-filter", { wide: true }),
      renderTextControl("Search", "search", filters.search, "Search ID or RNA…", "interaction-filter", "search", { title: "Matches an RNA name, sequence ID or hybrid sequence", full: true }),
      "</div>",
      '<details class="advanced-filters" data-open-key="interactions-advanced"' + openAttr("interactions-advanced") + '><summary>Advanced filters</summary>',
      '<div class="control-grid advanced-grid">',
      renderTextControl("Arm 1 start", "armOneStart", filters.armOneStart, "Any", "interaction-filter", "number", { min: 1, step: 1 }),
      renderTextControl("Arm 1 end", "armOneEnd", filters.armOneEnd, "Any", "interaction-filter", "number", { min: 1, step: 1 }),
      renderTextControl("Arm 2 start", "armTwoStart", filters.armTwoStart, "Any", "interaction-filter", "number", { min: 1, step: 1 }),
      renderTextControl("Arm 2 end", "armTwoEnd", filters.armTwoEnd, "Any", "interaction-filter", "number", { min: 1, step: 1 }),
      renderTextControl("Maximum e-value", "maxEvalue", filters.maxEvalue, "Any", "interaction-filter", "number", { min: 0 }),
      renderTextControl("Minimum dG", "minDg", filters.minDg, "Any", "interaction-filter", "number"),
      renderTextControl("Maximum dG", "maxDg", filters.maxDg, "Any", "interaction-filter", "number"),
      renderTextControl("Minimum support", "minSupport", filters.minSupport, "1", "interaction-filter", "number"),
      "</div></details>",
      armIssue ? '<p class="notice notice-warning" data-range-issue="interactions">' + escape(armIssue) + " No record can match until this is corrected.</p>" : "",
      "</section>",
      window.Hyb2Batch ? window.Hyb2Batch.renderEnergy(state) : "",
      filters.rna ? renderPartnerPanel(partners, filters, !interactions) : renderChooseRnaPanel(),
      renderInteractionTable(interactions, state),
      selectedRecord ? renderRecordDrawer(selectedRecord, state) : ""
    ].join("");
  }

  // Why the Arm 1 / Arm 2 coordinate filters, the e-value cap or the dG range match nothing,
  // or "". An arm can lie on any RNA the RNA / Partner choice allows, so its
  // upper bound is the longest mapped length among those RNAs (none when one
  // of them has no mapped length).
  function interactionArmIssue(filters, state) {
    const issue = window.Hyb2Data.coordinateRangeIssue;
    if (typeof issue !== "function") {
      return "";
    }
    const bound = interactionCoordinateBound(filters, state);
    const settings = function (start, end) {
      return bound ? { start: start, end: end, limit: bound.limit, rna: bound.rna } : { start: start, end: end };
    };
    const minDg = window.Hyb2Data.numberOrNull(filters.minDg);
    const maxDg = window.Hyb2Data.numberOrNull(filters.maxDg);
    const maxEvalue = window.Hyb2Data.numberOrNull(filters.maxEvalue);
    return issue(filters.armOneStart, filters.armOneEnd, settings("Arm 1 start", "Arm 1 end")) ||
      issue(filters.armTwoStart, filters.armTwoEnd, settings("Arm 2 start", "Arm 2 end")) ||
      (maxEvalue !== null && maxEvalue < 0
        ? "Maximum e-value " + maxEvalue + " is below 0, and an e-value is never negative. Enter 0 or more, or clear the field."
        : "") ||
      (minDg !== null && maxDg !== null && minDg > maxDg
        ? "Minimum dG " + minDg + " is greater than Maximum dG " + maxDg + ". Enter a Minimum dG at or below the Maximum dG (more negative is more stable)."
        : "");
  }

  // { limit, rna } for the arm filters: the longest mapped RNA that an arm
  // can lie on, or null when a candidate RNA has no mapped length.
  function interactionCoordinateBound(filters, state) {
    const pageData = window.Hyb2PageData;
    if (!pageData || typeof pageData.coordinateLimit !== "function" || !state) {
      return null;
    }
    const candidates = filters.rna && filters.partner ? [filters.rna, filters.partner]
      : filters.rna && filters.type === "intra" ? [filters.rna]
      : (state.summary && state.summary.rnaNames || []);
    let best = null;
    for (let index = 0; index < candidates.length; index += 1) {
      const limit = pageData.coordinateLimit(state, candidates[index]);
      if (!Number.isSafeInteger(limit)) {
        return null;
      }
      if (!best || limit > best.limit) {
        best = { limit: limit, name: candidates[index] };
      }
    }
    if (!best) {
      return null;
    }
    const unique = candidates.filter(function (name, index) { return candidates.indexOf(name) === index; });
    return { limit: best.limit, rna: unique.length === 1 ? best.name : "the longest RNA these filters allow, " + best.name };
  }

  function renderPartnerPanel(partners, filters, loading) {
    const maximum = partners.length ? (filters.countMode === "records" ? partners[0].records : partners[0].support) : 1;
    const measure = filters.countMode === "records" ? "Records" : "Cluster support";

    return [
      '<section class="data-card partner-card">',
      '<div class="card-title-row"><div><h2>' + escape(filters.rna) + ' interaction partners</h2><span class="card-note">Click a partner to refine the table.</span></div><span class="card-kicker">' + measure + "</span></div>",
      partners.length ? '<div class="bar-list">' + partners.slice(0, 10).map(function (partner) {
        const value = filters.countMode === "records" ? partner.records : partner.support;
        return [
          '<button class="bar-row bar-row-button" type="button" data-feature-action="select-partner" data-partner="' + attribute(partner.name) + '">',
          '<span class="bar-name" title="' + attribute(partner.name) + '">' + escape(partner.name) + "</span>",
          '<span class="bar-track"><span class="bar-fill" style="width:' + Math.max(3, (value / maximum) * 100) + '%"></span></span>',
          '<span class="bar-value">' + format(value) + "</span>",
          "</button>"
        ].join("");
      }).join("") + "</div>" : (loading ? '<p class="empty-inline">Loading partners…</p>' : '<p class="empty-inline">No records match the current filters.</p>'),
      "</section>"
    ].join("");
  }

  function renderChooseRnaPanel() {
    // No card until an RNA is chosen: one hint line under the filter bar.
    return '<p class="partner-hint">Choose an RNA in the filter bar to see its interaction partners.</p>';
  }

  // With several datasets merged, rows name the dataset they come from
  // (renderVirtualRows is also called on scroll, without the state).
  let rowDatasetLabels = null;

  function renderInteractionTable(interactions, state) {
    const scope = (state.selection && state.selection.datasetIds) || [];
    rowDatasetLabels = scope.length > 1 ? (state.datasets || []).reduce(function (labels, dataset) {
      labels[dataset.id] = dataset.label || dataset.fileName || dataset.id;
      return labels;
    }, {}) : null;
    const rowHeight = state.density === "compact" ? 38 : 46;
    // Initial row window only; the table height comes from CSS and
    // bindVirtualTable re-windows rows from the real clientHeight.
    const viewportHeight = 960;
    const total = interactions ? interactions.total : 0;
    const view = interactionTableWindow(total, rowHeight, state.interactionScrollTop || 0, viewportHeight);
    const rows = interactionWindow(interactions, view.start, view.count);
    const note = !interactions
      ? "Loading matching records…"
      : interactions.error
      ? interactions.error
      : format(total) + " matching record" + (total === 1 ? "" : "s") + " · virtualised rows";
    const titleRow = '<div class="card-title-row"><div><h2>Records</h2><span class="card-note">' + escape(note) + "</span></div><span class=\"card-kicker\">" + (state.shell === false ? "Project data" : "Local memory") + "</span></div>";
    // Nothing matched: one plain line instead of an empty table.
    if (interactions && !interactions.error && total === 0) {
      return '<section class="data-card interaction-table-card">' + titleRow +
        '<p class="empty-inline interaction-empty">No records match the current filters. ' +
        (interactionArmIssue(state.filters || {}, state) ? "Correct the range named in the notice above to see records." :"Change or clear a filter above to see records.") + "</p></section>";
    }

    return [
      '<section class="data-card interaction-table-card">',
      titleRow,
      '<div class="virtual-table-frame">',
      '<div class="virtual-table-head" role="row"><span>' + (rowDatasetLabels ? "Sequence ID · dataset" : "Sequence ID") + '</span><span>RNA 1</span><span class="num">Region 1 <span class="unit">(nt)</span></span><span>RNA 2</span><span class="num">Region 2 <span class="unit">(nt)</span></span><span>Chimera type</span><span class="num" title="Cluster support: records merged into this one">Support</span><span class="num">ΔG <span class="unit">(kcal/mol)</span></span></div>',
      '<div class="virtual-table" data-virtual-table role="region" aria-label="Interaction records" tabindex="0">',
      '<div class="virtual-table-spacer" style="height:' + view.spacer + 'px"></div>',
      '<div class="virtual-table-rows" data-virtual-rows style="transform:translateY(' + view.offset + 'px)">',
      renderVirtualRows(rows || []),
      "</div></div>",
      "</div>",
      "</section>"
    ].join("");
  }

  // Which records a scroll position shows. Same scheme as the Compare table
  // (comparisonTableWindow): the spacer is capped below the browser's
  // tallest layout box and the scroll position maps linearly onto all
  // records, so the last record stays reachable past ~33.5M px (Chrome,
  // Safari) or ~17.9M px (Firefox).
  function interactionTableWindow(total, rowHeight, scrollTop, viewportHeight) {
    const margin = 4;
    const content = Math.max(0, total) * rowHeight;
    const spacer = Math.min(content, comparisonMaxScrollHeight());
    const viewport = Math.max(1, viewportHeight);
    const maxScroll = Math.max(0, spacer - viewport);
    const top = Math.max(0, Math.min(maxScroll, scrollTop || 0));
    const virtualTop = spacer < content && maxScroll > 0 ? top * (content - viewport) / maxScroll : top;
    const first = Math.floor(virtualTop / rowHeight);
    const start = Math.max(0, Math.min(Math.max(0, total - 1), first - margin));
    const count = Math.max(0, Math.min(total - start, Math.ceil(viewport / rowHeight) + 2 * margin));
    return {
      spacer: spacer,
      start: start,
      count: count,
      offset: top + start * rowHeight - virtualTop
    };
  }

  // Rows [start, start + count) from the loaded queryHybrids window, or null
  // when that range has not been fetched yet.
  function interactionWindow(interactions, start, count) {
    if (!interactions || !Array.isArray(interactions.rows)) {
      return [];
    }
    const end = Math.min(interactions.total, start + count);
    const offset = interactions.offset || 0;
    if (start < offset || end > offset + interactions.rows.length) {
      return null;
    }
    return interactions.rows.slice(start - offset, Math.max(start - offset, end - offset));
  }

  function renderVirtualRows(records) {
    return records.map(function (record) {
      return [
        '<button class="virtual-row" type="button" data-feature-action="open-record" data-record-index="' + record.index + '" role="row">',
        rowDatasetLabels && record.datasetId
          ? '<span class="cell-with-dataset" title="' + attribute(record.id + " · " + (rowDatasetLabels[record.datasetId] || record.datasetId)) + '">' + escape(record.id) + '<small class="row-dataset">' + escape(rowDatasetLabels[record.datasetId] || record.datasetId) + "</small></span>"
          : '<span title="' + attribute(record.id) + '">' + escape(record.id) + "</span>",
        '<span class="cell-truncate" title="' + attribute(record.rnaOne) + '">' + escape(record.rnaOne) + "</span>",
        '<span class="num">' + range(record.rnaOneStart, record.rnaOneEnd) + "</span>",
        '<span class="cell-truncate" title="' + attribute(record.rnaTwo) + '">' + escape(record.rnaTwo) + "</span>",
        '<span class="num">' + range(record.rnaTwoStart, record.rnaTwoEnd) + "</span>",
        '<span class="chimera-cell" title="' + attribute(chimeraLabel(record.chimeraType)) + '">' + chimeraCellHtml(record.chimeraType) + "</span>",
        '<span class="num">' + format(record.supportCount) + "</span>",
        '<span class="num">' + (record.dg === null ? "—" : format(record.dg)) + "</span>",
        "</button>"
      ].join("");
    }).join("");
  }

  // A merged row's dataset and file, so its source line can be found.
  function recordDatasetDetail(record, state) {
    if (!record || !record.datasetId) {
      return "";
    }
    const dataset = ((state && state.datasets) || []).find(function (item) { return item.id === record.datasetId; });
    const name = dataset ? (dataset.label || dataset.id) + (dataset.fileName ? " · " + dataset.fileName : "") : record.datasetId;
    return '<div><dt>Dataset</dt><dd>' + escape(name) + "</dd></div>";
  }

  function renderRecordDrawer(record, state) {
    return [
      '<aside class="record-drawer" aria-label="Interaction record details">',
      '<div class="drawer-heading"><div><span class="drawer-kicker">Interaction record</span><h2>' + escape(record.id) + "</h2></div>",
      '<button class="icon-button" type="button" data-feature-action="close-record" aria-label="Close record details">×</button></div>',
      '<div class="drawer-section"><span class="detail-label">Sequence</span><code class="sequence-preview">' + escape(truncate(record.sequence, 180)) + "</code></div>",
      renderArmDetails("Arm 1", record.rnaOne, record.rnaOneStart, record.rnaOneEnd, record.rnaOneReadStart, record.rnaOneReadEnd, record.rnaOneEvalue),
      renderArmDetails("Arm 2", record.rnaTwo, record.rnaTwoStart, record.rnaTwoEnd, record.rnaTwoReadStart, record.rnaTwoReadEnd, record.rnaTwoEvalue),
      '<dl class="detail-grid"><div><dt>ΔG (kcal/mol)</dt><dd>' + (record.dg === null ? "—" : format(record.dg)) + '</dd></div><div><dt>Cluster support</dt><dd>' + format(record.supportCount) + '</dd></div><div><dt>Source reads</dt><dd>' + (record.rawReadCount === null ? "—" : format(record.rawReadCount)) + '</dd></div><div><dt>Overlap score</dt><dd>' + (record.overlapScore === null ? "—" : format(record.overlapScore)) + '</dd></div><div><dt>Homodimer proxy</dt><dd>' + (record.isHomodimer ? "Yes (overlap ≥ 5)" : "No") + '</dd></div><div><dt>Chimera pattern</dt><dd>' + escape(chimeraLabel(record.chimeraType)) + '</dd></div><div><dt>Type source</dt><dd>' + escape(record.chimeraTypeSource === "column_17" ? "Column 17" : "Inferred from arms") + '</dd></div>' + recordDatasetDetail(record, state) + '<div><dt>Source line</dt><dd>' + format(record.lineNumber) + "</dd></div></dl>",
      '<div class="drawer-actions">',
      '<button class="button button-secondary" type="button" data-feature-action="record-contact" data-record-index="' + record.index + '">Open in Contact Map</button>',
      '<button class="button button-secondary" type="button" data-feature-action="record-region" data-record-index="' + record.index + '" data-arm="1">Explore RNA 1 region</button>',
      '<button class="button button-secondary" type="button" data-feature-action="record-region" data-record-index="' + record.index + '" data-arm="2">Explore RNA 2 region</button>',
      '<button class="button button-secondary" type="button" data-feature-action="record-fold" data-record-index="' + record.index + '">Fold sequence</button>',
      '<button class="button button-secondary" type="button" data-feature-action="copy-record" data-record-index="' + record.index + '">Copy record</button>',
      "</div></aside>"
    ].join("");
  }

  function renderArmDetails(label, rna, start, end, readStart, readEnd, evalue) {
    return [
      '<section class="drawer-section"><h3>' + label + "</h3>",
      '<dl class="detail-list"><div><dt>RNA</dt><dd>' + escape(rna) + "</dd></div>",
      "<div><dt>RNA coordinates</dt><dd>" + range(start, end) + "</dd></div>",
      "<div><dt>Read coordinates</dt><dd>" + nullableRange(readStart, readEnd) + "</dd></div>",
      "<div><dt>E-value</dt><dd>" + formatEvalue(evalue) + "</dd></div></dl></section>"
    ].join("");
  }

  // The Contact Map's colour styles (analysis-ui.js), with the two original
  // ones when that module is not loaded.
  function contactPaletteOptions() {
    return window.Hyb2UI && window.Hyb2UI.contactPalettes ? window.Hyb2UI.contactPalettes : [
      { value: "colour", label: "Mint–navy (follows theme)", kicker: "Mint–navy sequential" },
      { value: "monochrome", label: "White and black", kicker: "White and black" }
    ];
  }

  function contactPaletteOption(value) {
    const options = contactPaletteOptions();
    return options.find(function (option) { return option.value === value; }) || options[0];
  }

  // How the map is drawn, in a toolbar on the map card: changes apply at
  // once, keep the zoom and the selected cell, and recolour the binned data
  // without rebuilding it.
  function renderContactDisplay(contact) {
    return [
      '<div class="contact-display-bar" role="group" aria-labelledby="contact-display-heading">',
      '<span class="contact-display-title" id="contact-display-heading">Display</span>',
      '<div class="contact-display-grid">',
      renderSelectControl("Colour style", "palette", contact.palette || "colour", contactPaletteOptions(), "contact-control"),
      renderSelectControl("Scale", "scale", contact.scale, [
        { value: "linear", label: "Linear" },
        { value: "log", label: "Log1p" }
      ], "contact-control"),
      renderSelectControl("Colour cap", "colourCap", contact.colourCap, [
        { value: "90", label: "90th percentile" },
        { value: "95", label: "95th percentile" },
        { value: "99", label: "99th percentile" },
        { value: "max", label: "Maximum" },
        { value: "custom", label: "Custom" }
      ], "contact-control"),
      contact.colourCap === "custom" ? renderTextControl("Custom cap", "customCap", contact.customCap, "Value", "contact-control", "number") : "",
      "</div>",
      '<p class="card-note">Applies at once and keeps the zoom; exports use these settings.</p>',
      "</div>"
    ].join("");
  }

  // datasets in the header's scope that the Contact Map can merge
  function contactScopeSize(state) {
    const ids = (state.selection && state.selection.datasetIds) || [];
    return (state.datasets || []).filter(function (dataset) { return ids.indexOf(dataset.id) !== -1; }).length;
  }

  function renderContactMap(state) {
    const contact = state.contact;
    const chosen = window.Hyb2Data.contactDataset(state);
    const rnas = chosen.rnas;
    const datasets = state.datasets || [];
    const chimeraTypes = state.summary.chimeraTypes || [];
    // contact.matrix is built from DataProvider.getContactBins by page-data.js.
    // While a rebuild is in flight the previous map stays on screen, dimmed
    // (matrixStale), or a placeholder is shown on first entry.
    const hasPair = !!(contact.rnaX && contact.rnaY);
    const matrix = hasPair ? contact.matrix || null : null;
    const building = hasPair && (!matrix || !!contact.matrixStale);
    const budgetHint = matrix && matrix.resourceBudget
      ? "Adaptive browser budget: up to " + format(matrix.resourceBudget.maximumCells) + " cells / " + format(matrix.resourceBudget.maximumBinContributions) + " bin contributions. "
      : "";
    const selection = contact.selection;
    // A cell's records/support equal the rows whose arms cover that bin pair.
    const selectedCell = selection && matrix && matrix.cellMap
      ? matrix.cellMap[selection.x + ":" + selection.y] || { records: 0, support: 0 }
      : { records: 0, support: 0 };

    return [
      '<div class="page-heading page-heading--menu">',
      "<div><h1>Contact map</h1><p>Fixed-width binning mirrors the current HYB2 coverage accumulation rule.</p></div>",
      '<div class="inline-actions">' + renderExportMenu([
        '<button class="export-menu-item" type="button" role="menuitem" data-feature-action="contact-download-svg">Map · SVG (vector)</button>',
        '<button class="export-menu-item" type="button" role="menuitem" data-feature-action="contact-download-pdf">Map · PDF</button>',
        '<button class="export-menu-item" type="button" role="menuitem" data-feature-action="contact-download-png">Map · PNG</button>',
        '<button class="export-menu-item" type="button" role="menuitem" data-feature-action="contact-download-png-print">Map · PNG, print resolution</button>',
        '<button class="export-menu-item" type="button" role="menuitem" data-feature-action="contact-export-tsv">Contact cells · TSV</button>',
        '<button class="export-menu-item" type="button" role="menuitem" data-feature-action="contact-export-matrix">Matrix · CSV (bins × bins)</button>',
        '<button class="export-menu-item" type="button" role="menuitem" data-feature-action="contact-export-params">Parameters · JSON</button>'
      ]) + "</div>",
      "</div>",
      '<section class="analysis-controls data-card" aria-labelledby="contact-data-heading">',
      '<h2 class="control-section-title" id="contact-data-heading">Data</h2>',
      '<div class="contact-control-grid">',
      datasets.length > 1 ? renderSelectControl("Dataset", "datasetId", chosen.id, (contactScopeSize(state) > 1 ? [{
        value: "", label: "All " + contactScopeSize(state) + " datasets in scope merged"
      }] : []).concat(datasets.map(function (dataset) {
        return { value: dataset.id, label: dataset.label || dataset.fileName || dataset.id };
      })), "contact-control") : "",
      renderSelectControl("RNA X", "rnaX", contact.rnaX, rnas.map(function (rna) { return { value: rna, label: rna }; }), "contact-control"),
      renderSelectControl("RNA Y", "rnaY", contact.rnaY, rnas.map(function (rna) { return { value: rna, label: rna }; }), "contact-control"),
      renderSelectControl("Bin size", "binSize", String(contact.binSize), effectiveOptions([
        { value: "5", label: "5 nt" },
        { value: "10", label: "10 nt" },
        { value: "25", label: "25 nt" },
        { value: "50", label: "50 nt" },
        { value: "100", label: "100 nt" }
      ], contact.binSize, matrix && !building && matrix.binSizeAdjusted ? matrix.binSize : null), "contact-control"),
      renderSelectControl("Measure", "measure", contact.measure, [
        { value: "records", label: "Record count" },
        { value: "support", label: "Cluster support" }
      ], "contact-control"),
      renderSelectControl("Orientation", "orientation", contact.orientation, [
        { value: "normalised", label: "Normalised pairs" },
        { value: "original", label: "Original arms (no swap)" }
      ], "contact-control"),
      renderSelectControl("Chimera pattern", "chimeraType", contact.chimeraType, [{ value: "all", label: "All chimera patterns" }].concat(chimeraTypes.map(function (item) { return { value: item.name, label: chimeraLabel(item.name) }; })), "contact-control", { wide: true }),
      renderSelectControl("Homodimer subset", "homodimer", contact.homodimer || "all", [
        { value: "all", label: "All records" },
        { value: "only", label: "Overlap score ≥ 5" },
        { value: "exclude", label: "Exclude homodimer proxy" }
      ], "contact-control"),
      "</div>",
      datasets.length > 1 && chosen.label ? '<p class="card-note" data-contact-scope>Map data: ' + escape(chosen.merged
        ? chosen.label + " (" + chosen.datasets.map(function (dataset) { return dataset.label || dataset.fileName || dataset.id; }).join(", ") + ")"
        : chosen.label + " only") + "</p>" : "",
      '<div class="control-actions"><button class="button" type="button" data-feature-action="generate-contact">Generate</button><button class="quiet-button" type="button" data-feature-action="reset-contact">Reset map</button><span class="control-hint">' + escape(budgetHint) + 'Drag across the map to zoom to a region, or select a cell to zoom one step. Double-click the map, or Reset zoom above it, to return to the full extent.</span></div>',
      "</section>",
      matrix && matrix.binSizeAdjusted ? '<p class="notice notice-warning">Requested ' + format(matrix.requestedBinSize || contact.binSize) + " nt bins; the map uses " + format(matrix.binSize) + ' nt so it stays within the cell budget.</p>' : "",
      matrix && matrix.cells.length ? [
        '<section class="contact-workbench' + (building ? " is-updating" : "") + '"' + (building ? ' aria-busy="true"' : "") + '>',
        '<div class="contact-navigator contact-workbench-main" aria-label="Interactive contact map">',
        renderContactStage("overview", "Contact map", "Drag to select a region (on a touch screen, start the drag sideways: an up or down swipe scrolls the page). Select a cell to zoom and inspect it.", contact.overviewSelection, contact, matrix, renderContactDisplay(contact)),
        building ? '<div class="contact-updating" role="status"><span></span>Updating map…</div>' : "",
        "</div>",
        '<aside class="contact-workbench-side">',
        renderContactSelection(contact, matrix, selectedCell, state),
        '<div class="heatmap-card data-card">',
        '<div class="heatmap-topline"><span class="card-kicker">' + escape(contactPaletteOption(contact.palette).kicker) + ' · ' + escape(contact.scale === "log" ? "log1p display" : "linear display") + '</span><span class="heatmap-tooltip">Image exports use the currently visible extent.</span></div>',
        '<div class="heatmap-axis"><span>' + escape(contact.rnaX) + " · X axis</span><span>" + escape(contact.rnaY) + " · Y axis</span></div>",
        '<div class="heatmap-footer"><button class="quiet-button" type="button" data-feature-action="toggle-contact-data">' + (contact.showDataTable ? "Hide data table" : "Open data table") + "</button></div>",
        "</div>",
        "</aside>",
        "</section>",
        contact.showDataTable ? '<section class="data-card contact-data-card">' + renderContactDataTable(matrix) + "</section>" : ""
      ].join("") : (building ? renderContactBuilding() : renderNoContactData(contact, matrix)),
      "      <section class=\"method-note\"><strong>Method</strong><span>Each RNA arm covers every fixed-width bin between its start and end coordinates. The chosen measure is added to each bin pair: one per row for record count, or legacy cluster support when count metadata exists. Standard HYB2 overlap scores are preserved as annotations; overlap ≥ 5 is available separately as the original homodimer proxy. Bins are keyed as in HYB2 contact.txt (floor(position / bin size) × bin size, so the first bin is 0 and holds positions 1 to bin size − 1); exports clamp the last bin's end to the RNA length.</span></section>"
    ].join("");
  }

  // K2 export menu around its item buttons (written out in full at each call
  // so every data-feature-action stays greppable in this source)
  function renderExportMenu(items) {
    return '<details class="export-menu"><summary class="button button-secondary">Export</summary><div class="export-menu-list" role="menu">' + items.join("") + "</div></details>";
  }

  // B6: when the data layer widened the bins, the selected option says so
  // ("10 nt · using 20 nt"), so the control and the plot never disagree
  function effectiveOptions(options, requested, used) {
    if (used === null || used === undefined || Number(used) === Number(requested)) {
      return options;
    }
    return options.map(function (option) {
      return String(option.value) === String(requested)
        ? { value: option.value, label: option.label + " · using " + format(used) + " nt" }
        : option;
    });
  }

  function renderContactStage(stage, title, instruction, selection, contact, matrix, toolbar) {
    const unlocked = stage === "overview" || (stage === "zoom" && contact.overviewSelection) || (stage === "detail" && contact.zoomSelection);
    const rangeText = selection
      ? escape(contact.rnaX) + ":" + range(selection.x, selection.x + matrix.binSize - 1) + " × " + escape(contact.rnaY) + ":" + range(selection.y, selection.y + matrix.binSize - 1)
      : "Waiting for selection";
    const stageLabel = contact.overviewView ? "Zoomed extent" : "Full extent";

    return [
      '<article class="contact-stage data-card contact-stage-' + stage + '">',
      '<div class="contact-stage-heading"><div><span class="drawer-kicker">' + title + '</span><h2>' + stageLabel + '</h2></div><div class="contact-stage-heading-actions"><span class="card-kicker">' + rangeText + "</span><button class=\"quiet-button\" type=\"button\" data-feature-action=\"reset-contact-zoom\">Reset zoom</button></div></div>",
      toolbar || "",
      '<p class="contact-stage-note">' + instruction + "</p>",
      unlocked
        ? '<div class="canvas-wrap contact-stage-canvas-wrap"><canvas id="contact-' + stage + '-canvas" class="contact-canvas contact-stage-canvas" width="1040" height="640" tabindex="0" data-contact-stage="' + stage + '" aria-label="' + title + ' contact map. ' + instruction + '"></canvas></div><span class="heatmap-tooltip" data-contact-tooltip="' + stage + '">Hover or tap a cell for coordinates and counts.</span>'
        : '<div class="contact-stage-placeholder"><span>Selection needed</span><p>' + (stage === "zoom" ? "Choose a cell in the overview map to open this local map." : "Choose a cell in the local map to open this detailed map.") + "</p></div>",
      "</article>"
    ].join("");
  }

  function renderContactSelection(contact, matrix, cell, state) {
    if (!contact.selection) {
      return [
        '<aside class="selection-card data-card"><span class="drawer-kicker">Selected region</span><h2>Select a heatmap cell</h2>',
        "<p>Hover or tap to inspect a bin. Select a cell to load its local record summary and continue into the Region Explorer.</p>",
        '<dl class="selection-stats"><div><dt>Records in map</dt><dd>' + format(matrix.recordsUsed) + "</dd></div><div><dt>Cluster support</dt><dd>" + format(matrix.totalSupport) + "</dd></div></dl></aside>"
      ].join("");
    }

    const selection = contact.selection;
    return [
      '<aside class="selection-card data-card"><span class="drawer-kicker">Selected region</span>',
      "<h2>" + escape(contact.rnaX) + ":" + range(selection.x, selection.x + matrix.binSize - 1) + "</h2>",
      "<h2>" + escape(contact.rnaY) + ":" + range(selection.y, selection.y + matrix.binSize - 1) + "</h2>",
      '<dl class="selection-stats"><div><dt>Records</dt><dd>' + format(cell.records) + "</dd></div><div><dt>Cluster support</dt><dd>" + format(cell.support) + "</dd></div></dl>",
      '<button class="button" type="button" data-feature-action="contact-explore-region">Explore region</button>',
      renderFoldRequestButton(state, "contact-map"),
      '<button class="quiet-button" type="button" data-feature-action="contact-export-selected">Export records</button>',
      "</aside>"
    ].join("");
  }

  function renderContactDataTable(matrix) {
    return [
      '<div class="contact-data-table data-table-wrap"' + LONG_TABLE_STYLE + '><table class="data-table"><thead class="nowrap"><tr><th class="num">X position <span class="unit">(nt)</span></th><th class="num">Y position <span class="unit">(nt)</span></th><th class="num">Records</th><th class="num">Cluster support</th></tr></thead><tbody>',
      matrix.cells.slice().sort(function (left, right) { return right.value - left.value; }).slice(0, 100).map(function (cell) {
        return '<tr><td class="num">' + range(cell.x, cell.x + matrix.binSize - 1) + '</td><td class="num">' + range(cell.y, cell.y + matrix.binSize - 1) + '</td><td class="num">' + format(cell.records) + '</td><td class="num">' + format(cell.support) + "</td></tr>";
      }).join(""),
      "</tbody></table></div>"
    ].join("");
  }

  function renderContactBuilding() {
    return [
      '<section class="contact-workbench is-building" aria-busy="true">',
      '<div class="contact-navigator contact-workbench-main"><article class="contact-stage data-card contact-stage-overview">',
      '<div class="contact-stage-heading"><div><span class="drawer-kicker">Contact map</span><h2>Building map…</h2></div></div>',
      '<p class="contact-stage-note">Binning interaction arms locally in this tab.</p>',
      '<div class="canvas-wrap contact-stage-canvas-wrap contact-building-surface"><div class="contact-updating" role="status"><span></span>Building map…</div></div>',
      "</article></div>",
      '<aside class="contact-workbench-side"><aside class="selection-card data-card"><span class="drawer-kicker">Selected region</span><h2>Select a heatmap cell</h2><p>The map is being prepared.</p></aside></aside>',
      "</section>"
    ].join("");
  }

  // Embedded hosts (mount with shell:false and onRequestFold) route "fold this
  // region" themselves; the standalone website keeps its existing actions.
  function renderFoldRequestButton(state, source) {
    if (!state || !state.canRequestFold) {
      return "";
    }
    return '<button class="button button-secondary" type="button" data-feature-action="request-fold" data-source="' + attribute(source) + '">Fold this region</button>';
  }

  function renderNoContactData(contact, matrix) {
    const limited = matrix && matrix.limitExceeded && matrix.reason;
    const loading = !matrix && contact.rnaX && contact.rnaY;
    const message = limited
      ? matrix.reason
      : loading
      ? "Preparing the contact map…"
      : contact.rnaX && contact.rnaY
      ? "No interactions were found for the selected RNA pair."
      : "Choose two RNAs to generate a contact map.";
    const budgetNote = matrix && matrix.resourceBudget
      ? "Adaptive browser budget: up to " + format(matrix.resourceBudget.maximumCells) + " cells and " + format(matrix.resourceBudget.maximumBinContributions) + " bin contributions, estimated from browser memory and a short local performance probe."
      : "Contact map calculations stay local and are generated from the HYB records currently loaded in this tab.";
    return [
      '<section class="placeholder-card contact-empty"><div class="placeholder-inner"><span class="placeholder-label">' + (limited ? "Contact map limit" : "Contact map") + "</span><h2>" + escape(message) + "</h2>",
      "<p>" + escape(budgetNote) + "</p></div></section>"
    ].join("");
  }

  function renderViewpoint(state) {
    const viewpoint = state.viewpoint;
    const rnas = state.summary.rnaNames || [];
    const chimeraTypes = state.summary.chimeraTypes || [];
    const mappedReference = hasMappedReference(state, viewpoint.rna);
    if (viewpoint.rangeMode === "reference" && !mappedReference) {
      viewpoint.rangeMode = "coordinates";
      viewpoint.results = null;
    }
    // viewpoint.results is computed from DataProvider.getArms by page-data.js.
    const loading = !viewpoint.results;
    const results = viewpoint.results || { ready: false, bins: [], records: [] };
    const selected = viewpoint.selection && results.ready
      ? results.bins.find(function (bin) { return bin.start === viewpoint.selection.start; })
      : null;
    // Why the typed Start/End cannot be used, said beside the fields.
    const rangeIssue = window.Hyb2Data.viewpointRangeIssue(viewpoint, {
      extent: state.summary.rnaExtents && state.summary.rnaExtents[viewpoint.rna] || null,
      referenceLength: window.Hyb2PageData ? window.Hyb2PageData.referenceLength(state, viewpoint.rna) : null
    });

    return [
      '<div class="page-heading page-heading--menu">',
      '<div><h1>Viewpoint</h1><p>Map interaction abundance across a selected interval or the complete mapped reference.</p></div>',
      '<div class="inline-actions">' + renderExportMenu([
        '<button class="export-menu-item" type="button" role="menuitem" data-feature-action="viewpoint-download-svg">Plot · SVG</button>',
        '<button class="export-menu-item" type="button" role="menuitem" data-feature-action="viewpoint-download-png">Plot · PNG</button>',
        '<button class="export-menu-item" type="button" role="menuitem" data-feature-action="viewpoint-export-tsv">Coverage bins · TSV</button>',
        '<button class="export-menu-item" type="button" role="menuitem" data-feature-action="viewpoint-export-params">Parameters · JSON</button>'
      ]) + "</div>",
      '</div>',
      '<section class="analysis-controls data-card">',
      '<div class="viewpoint-control-grid">',
      renderSelectControl("Anchor RNA", "rna", viewpoint.rna, rnas.map(function (rna) { return { value: rna, label: rna }; }), "viewpoint-control"),
      renderSelectControl("Partner", "partner", viewpoint.partner, partnerOptions(rnas, viewpoint.rna), "viewpoint-control"),
      // B10: the range mode and its Start and End stay together on one row
      '<div class="viewpoint-range-group" role="group" aria-label="Coordinate range">',
      renderSelectControl("Coordinate range", "rangeMode", viewpoint.rangeMode || "coordinates", mappedReference ? [
        { value: "coordinates", label: "Selected coordinates" },
        { value: "reference", label: "Full mapped reference" }
      ] : [{ value: "coordinates", label: "Selected coordinates" }], "viewpoint-control"),
      renderTextControl("Start", "start", viewpoint.start, "Observed start", "viewpoint-control", "number", { min: 1, step: 1 }),
      renderTextControl("End", "end", viewpoint.end, "Observed end", "viewpoint-control", "number", { min: 1, step: 1 }),
      '</div>',
      renderSelectControl("Resolution", "binSize", viewpoint.binSize, effectiveOptions([
        { value: "1", label: "1 nt (legacy viewpoint)" },
        { value: "5", label: "5 nt mean" },
        { value: "10", label: "10 nt mean" },
        { value: "25", label: "25 nt mean" },
        { value: "50", label: "50 nt mean" },
        { value: "100", label: "100 nt mean" }
      ], viewpoint.binSize, results.ready && results.binSizeAdjusted ? results.binSize : null), "viewpoint-control"),
      renderSelectControl("Measure", "measure", viewpoint.measure, [
        { value: "records", label: "Record count" },
        { value: "support", label: "Cluster support" }
      ], "viewpoint-control"),
      renderSelectControl("Chimera pattern", "chimeraType", viewpoint.chimeraType, [{ value: "all", label: "All chimera patterns" }].concat(chimeraTypes.map(function (item) { return { value: item.name, label: chimeraLabel(item.name) }; })), "viewpoint-control", { wide: true }),
      renderSelectControl("Homodimer subset", "homodimer", viewpoint.homodimer || "all", [
        { value: "all", label: "All records" },
        { value: "only", label: "Overlap score ≥ 5" },
        { value: "exclude", label: "Exclude homodimer proxy" }
      ], "viewpoint-control"),
      '</div>',
      rangeIssue ? '<p class="notice notice-warning" data-range-issue="viewpoint">' + escape(rangeIssue) + "</p>" : "",
      '<div class="control-actions"><button class="button" type="button" data-feature-action="generate-viewpoint">Generate</button><button class="quiet-button" type="button" data-feature-action="reset-viewpoint-selection">Reset selection</button><span class="control-hint">' + (viewpoint.rangeMode === "reference" ? "The full mapped reference uses coordinates 1 through its FASTA length; Start and End are ignored." : "At 1 nt resolution, each plotted value is the number of overlapping interaction arms, matching the legacy viewpoint interpretation.") + '</span></div>',
      '</section>',
      results.ready ? [
        '<section class="viewpoint-layout">',
        '<section class="viewpoint-card data-card">',
        '<div class="card-title-row"><div><h2>' + escape(results.rna) + ' interaction coverage</h2><span class="card-note">' + format(results.records.length) + ' matching records · ' + format(results.armContributions) + ' mapped arms</span></div><span class="card-kicker">' + escape(viewpoint.measure === "support" ? "Cluster support" : "Records") + '</span></div>',
        results.binSizeAdjusted ? '<p class="notice notice-warning">Requested ' + format(viewpoint.binSize) + " nt resolution; the plot uses " + format(results.binSize) + ' nt to keep this browser-local plot responsive.</p>' : '',
        '<div class="canvas-wrap viewpoint-canvas-wrap"><canvas id="viewpoint-canvas" class="viewpoint-canvas" width="1040" height="300" tabindex="0" aria-label="Viewpoint graph. Select a bar, or use the left and right arrow keys, to choose a nucleotide interval."></canvas></div>',
        '<div class="heatmap-footer"><button class="quiet-button" type="button" data-feature-action="toggle-viewpoint-data">' + (viewpoint.showDataTable ? "Hide data table" : "Open data table") + "</button></div>",
        viewpoint.showDataTable ? renderViewpointDataTable(results) : '',
        '</section>',
        renderViewpointSelection(viewpoint, results, selected),
        '</section>'
      ].join("") : '<section class="placeholder-card"><div class="placeholder-inner"><span class="placeholder-label">Viewpoint</span><h2>' + (rangeIssue ? "Correct Start and End above to draw the viewpoint." : loading ? "Preparing the viewpoint…" : escape(results.reason || "Choose an RNA and coordinate range to start.")) + '</h2><p>The graph uses local HYB arm coordinates; a reference FASTA is optional.</p></div></section>',
      '<section class="method-note"><strong>Method</strong><span>Each matching arm contributes across all of its inclusive RNA coordinates. One-nucleotide bins reproduce the original HYB2 viewpoint count; larger bins display mean coverage per nucleotide. A mapped FASTA can extend the graph across the complete reference, including zero-coverage positions.</span></section>'
    ].join("");
  }

  function renderViewpointSelection(viewpoint, results, selected) {
    if (!selected) {
      return '<aside class="selection-card data-card"><span class="drawer-kicker">Selected interval</span><h2>Select a viewpoint bar</h2><p>Select a plotted interval to send its coordinates to Region Explorer.</p><dl class="selection-stats"><div><dt>Maximum coverage</dt><dd>' + format(results.max) + '</dd></div><div><dt>Resolution</dt><dd>' + format(results.binSize) + ' nt</dd></div></dl></aside>';
    }

    return [
      '<aside class="selection-card data-card"><span class="drawer-kicker">Selected interval</span>',
      '<h2>' + escape(results.rna) + ':' + range(selected.start, selected.end) + '</h2>',
      '<dl class="selection-stats"><div><dt>Mean coverage</dt><dd>' + format(selected.value) + '</dd></div><div><dt>Mapped arms</dt><dd>' + format(results.armContributions) + '</dd></div></dl>',
      '<button class="button" type="button" data-feature-action="viewpoint-explore-region">Explore region</button>',
      '</aside>'
    ].join("");
  }

  function renderViewpointDataTable(results) {
    return [
      '<div class="contact-data-table data-table-wrap"' + LONG_TABLE_STYLE + '><table class="data-table"><thead class="nowrap"><tr><th class="num">Start <span class="unit">(nt)</span></th><th class="num">End <span class="unit">(nt)</span></th><th class="num">Mean interaction coverage</th></tr></thead><tbody>',
      results.bins.slice().sort(function (left, right) { return right.value - left.value; }).slice(0, 150).map(function (bin) {
        return '<tr><td class="num">' + format(bin.start) + '</td><td class="num">' + format(bin.end) + '</td><td class="num">' + format(bin.value) + '</td></tr>';
      }).join(""),
      '</tbody></table></div>'
    ].join("");
  }

  function renderComparison(state) {
    const comparison = state.comparison;
    const rnas = comparisonRnaNames(comparison);
    const normalisationUnit = comparison.measure === "support" ? "support units" : "HYB records";
    const comparisonValueDescription = (comparison.normalise === "library" ? "per-million-normalised " : "raw ") +
      (comparison.measure === "support" ? "cluster-support units" : "record counts");
    // comparison.result is built from per-dataset DataProvider.getContactBins
    // by page-data.js; datasets come from DataProvider.listDatasets().
    const result = comparison.loading
      ? { ready: false, reason: "Finish parsing the selected local datasets before generating or exporting a comparison.", groupA: [], groupB: [], cells: [], conservedCells: [] }
      : (comparison.result || { ready: false, reason: "Preparing the comparison…", groupA: [], groupB: [], cells: [], conservedCells: [] });
    const canAddDatasets = state.shell !== false;
    const groupA = result.groupA || [];
    const groupB = result.groupB || [];
    const selected = comparison.selection && result.ready ? window.Hyb2Data.comparisonCellAt(result, comparison.selection.x, comparison.selection.y) : null;

    return [
      '<div class="page-heading">',
      '<div><h1>Compare</h1><p>Compare multiple local HYB datasets: the DESeq2 differential test, contact-map effect sizes and the HYB2 similarity heatmap.</p></div>',
      '<div class="inline-actions compare-heading-actions">' + (canAddDatasets ? '<button class="button" type="button" data-feature-action="choose-comparison-files">Add HYB datasets</button>' : '') + renderCompareExportMenu() + '</div>',
      '</div>',
      // neutral information: the first sentence, the rest on request (on a
      // phone the whole note folds to its title line)
      '<section class="comparison-note compare-note notice"><details class="compare-note-more" data-open-key="compare-note"' + openAttr("compare-note") + '><summary><strong>What this page can and cannot tell you</strong><span class="compare-note-lead">Only the <b>differential test</b> (panel A) says whether a contact differs between ' + escape(comparison.conditionALabel) + ' and ' + escape(comparison.conditionBLabel) + '.</span><span class="compare-note-toggle" aria-hidden="true"></span></summary>' +
        '<div class="compare-note-body"><span>It uses the replicates to estimate noise and reports an adjusted p-value (padj) for every 10-nt cell. Use at least two biological replicates per condition; with one condition unreplicated it still runs, with a warning, and the result is exploratory. The effect map and similarity heatmap only describe the counts; they are not tests. Positions are nucleotides on each dataset\'s own RNA, so different strains are compared by position, not by alignment.</span><details class="comparison-note-details" data-open-key="compare-tech"' + openAttr("compare-tech") + '><summary>How the test was checked</summary><span>The test is a JavaScript port of HYB2 Desktop\'s port of DESeq2 1.46, not R itself. On the ZIKV virion comparison it finds the same significant cells and merged-interaction counts as R, with log2 fold changes and padj within 1e-6 (relative) of HYB2 Desktop. For R, use the files under Export at the top of the page.</span></details></div></details></section>',
      renderCompareNav(),
      '<section class="data-card comparison-datasets" id="compare-sec-datasets">',
      canAddDatasets
        ? '<div class="card-title-row"><div><h2>Datasets and conditions</h2><span class="card-note">The primary file is included as the first local dataset. Add one or more HYB files, then assign each to Condition A or B: added files start in Condition B.</span></div><span class="card-kicker">' + format((comparison.datasets || []).length) + ((comparison.datasets || []).length === 1 ? ' local file' : ' local files') + '</span></div>'
        : '<div class="card-title-row"><div><h2>Datasets and conditions</h2><span class="card-note">Assign each project dataset to Condition A or B.</span></div><span class="card-kicker">' + format((comparison.datasets || []).length) + ' datasets</span></div>',
      comparison.loading ? '<p class="notice">Parsing ' + escape(comparison.loading.fileName) + ' locally (' + format(comparison.loading.completed + 1) + ' of ' + format(comparison.loading.total) + ')…</p>' : '',
      comparison.error ? '<p class="notice notice-error">' + escape(comparison.error) + '</p>' : '',
      renderComparisonDatasetTable(comparison),
      renderComparisonRnaPairs(comparison),
      '<div class="inline-actions">' + (canAddDatasets ? '<button class="quiet-button" type="button" data-feature-action="choose-comparison-files">Add datasets</button>' : '') + '<span class="card-note">For the original DESeq2 workflow, use at least two biological replicates per condition.</span></div>',
      '</section>',
      // the main question comes first: the DESeq2 test bins its own 10-nt
      // cells, independent of the map settings below
      window.Hyb2DeseqCard ? window.Hyb2DeseqCard.renderCard(state) : "",
      '<section class="analysis-controls data-card" id="compare-sec-maps">',
      '<div class="card-title-row"><div><h2>Map settings</h2><span class="card-note">These settings change the effect map, the similarity heatmap and their exports. The differential test above bins its own 10-nt cells and is not affected by Bin size, Measure or Normalisation.</span></div></div>',
      '<div class="comparison-control-grid">',
      renderTextControl("Condition A label", "conditionALabel", comparison.conditionALabel, "Condition A", "comparison-control"),
      renderTextControl("Condition B label", "conditionBLabel", comparison.conditionBLabel, "Condition B", "comparison-control"),
      renderSelectControl("RNA X", "rnaX", comparison.rnaX, rnas.map(function (rna) { return { value: rna, label: rna }; }), "comparison-control", { wide: true }),
      renderSelectControl("RNA Y", "rnaY", comparison.rnaY, rnas.map(function (rna) { return { value: rna, label: rna }; }), "comparison-control", { wide: true }),
      renderSelectControl("Bin size", "binSize", comparison.binSize, [
        { value: "5", label: "5 nt" }, { value: "10", label: "10 nt" }, { value: "25", label: "25 nt" }, { value: "50", label: "50 nt" }, { value: "100", label: "100 nt" }
      ], "comparison-control"),
      renderSelectControl("Measure", "measure", comparison.measure, [
        { value: "records", label: "Record count" }, { value: "support", label: "Cluster support" }
      ], "comparison-control"),
      renderSelectControl("Normalisation", "normalise", comparison.normalise, [
        { value: "library", label: "Per million " + normalisationUnit }, { value: "none", label: "Raw mean count" }
      ], "comparison-control"),
      renderSelectControl("Similarity minimum", "similarityMinimum", comparison.similarityMinimum || "1", [
        { value: "1", label: "Every shared bin (HYB2 default)" }, { value: "2", label: "≥ 2 per condition" }, { value: "5", label: "≥ 5 per condition" },
        { value: "10", label: "≥ 10 per condition" }, { value: "20", label: "≥ 20 per condition" }, { value: "30", label: "≥ 30 per condition" }, { value: "50", label: "≥ 50 per condition" }
      ], "comparison-control"),
      // display only: bins at the smallest count are white, as in R, and
      // vanish on R's white panel; the grey panel (ggplot's theme_grey) shows them
      renderSelectControl("Similarity panel", "similarityPanel", comparison.similarityPanel || "white", [
        { value: "white", label: "White (as similarity_heatmap.R)" }, { value: "grey", label: "Light grey (shows bins at the minimum)" }
      ], "comparison-display"),
      '</div>',
      // the exports are in the page heading's Export menu (K2)
      '<div class="control-actions"><button class="button" type="button" data-feature-action="generate-comparison">Update comparison</button><span class="card-note">Map images, tables and the files for R are under Export at the top of the page.</span></div>',
      // a rerun keeps the previous maps on screen: the progress shows here
      comparison.result ? renderComparisonProgress(comparison.progress) : "",
      '</section>',
      result.ready ? [
        '<section class="comparison-summary data-card"><dl class="selection-stats"><div><dt>' + escape(comparison.conditionALabel) + ' datasets</dt><dd>' + format(groupA.length) + '</dd></div><div><dt>' + escape(comparison.conditionBLabel) + ' datasets</dt><dd>' + format(groupB.length) + '</dd></div><div><dt>Comparable bins</dt><dd>' + format(result.cells.length) + '</dd></div><div><dt>Similarity bins</dt><dd>' + format(result.conservedCells.length) + '</dd></div></dl></section>',
        '<section class="comparison-map-grid">',
        renderComparisonMap("effect", "Descriptive · Mean log2 effect", comparison.conditionALabel + ' enriched → vermilion · ' + comparison.conditionBLabel + ' enriched → cyan. Descriptive, not a test: bins with few records give strong colours by chance, so use the differential test (A) to judge a difference.', result),
        renderComparisonMap("conserved", "B · Similarity heatmap", "Bins in both conditions" + (result.similarityMinimum > 1 ? " (≥ " + format(result.similarityMinimum) + " each)" : "") + "; the smaller raw count, white at the smallest (" + format(result.similarityFloor) + ") to green at the 95% quantile cap (" + format(result.similarityCap) + ")" + (comparison.similarityPanel === "grey" ? " on a grey panel." : "; on R's white panel the smallest bins do not show (choose the grey panel to see them)."), result),
        '</section>',
        renderComparisonSelection(selected, comparison, result, state),
        comparison.showDataTable ? renderComparisonDataTable(result, comparison, state) : ''
      ].join("") : '<section class="placeholder-card"><div class="placeholder-inner"><span class="placeholder-label">Comparison</span><h2>' + escape(result.reason || "Add datasets to compare") + '</h2>' + (!comparison.loading && !comparison.result ? renderComparisonProgress(comparison.progress || { stage: "Starting", fraction: 0 }) : "") + '<p>All input files remain in tab memory and are parsed by local browser workers.</p></div></section>',
      // the arc map works from its own files, with or without a comparison here
      window.Hyb2ArcMap ? window.Hyb2ArcMap.renderCard(state.arcMap || window.Hyb2ArcMap.defaultState(), escape) : "",
      window.Hyb2ArcMap && window.Hyb2RegionPanels ? window.Hyb2RegionPanels.renderCard(state.arcMap, state.regionPanels, escape) : "",
      window.Hyb2ArcMap && window.Hyb2FoldingEnergy ? window.Hyb2FoldingEnergy.renderCard(state.arcMap, state.regionPanels, state.foldingEnergy, escape) : "",
      '<section class="method-note"><strong>Method</strong><span>For each dataset, HYB arms are accumulated into fixed contact bins. Each condition uses the mean of its dataset-level counts, optionally scaled per million ' + normalisationUnit + '. The effect map reports log2((A + pseudocount) / (B + pseudocount)); it is a descriptive effect size, not a significance test. The similarity heatmap follows HYB2 plot_similarity_map and similarity_heatmap.R: each condition\'s datasets are summed into one raw contact map (as if their .hyb files were concatenated), bins below the similarity minimum are dropped from each map, and a bin present in both maps shows the smaller count.</span></section>'
    ].join("");
  }

  // K2: every Compare download in one menu; the actions keep their names
  // (written out: verify-ui-contract.cjs looks for each data-feature-action)
  function renderCompareExportMenu() {
    const item = '<button class="export-menu-item" type="button" role="menuitem" ';
    return '<details class="export-menu"><summary class="button button-secondary">Export</summary><div class="export-menu-list" role="menu">' +
      item + 'data-feature-action="comparison-download-svg">Effect map · SVG</button>' +
      item + 'data-feature-action="comparison-download-png">Effect map · PNG</button>' +
      item + 'data-feature-action="comparison-export-tsv">Comparison bins · TSV</button>' +
      item + 'data-feature-action="comparison-export-params">Parameters · JSON</button>' +
      item + 'data-feature-action="comparison-export-deseq-counts">HYB2 count table · TSV<small>For R</small></button>' +
      item + 'data-feature-action="comparison-export-hyb2-names">HYB2 names.table<small>The headerless HYB2 names.table (sample, condition), as HYB2\'s DESeq_run.R reads it</small></button>' +
      item + 'data-feature-action="comparison-export-deseq-metadata">Extended metadata · TSV<small>Extended metadata has a header and provenance columns, for audit or your own R workflow</small></button>' +
      '</div></details>';
  }

  // in-page navigation: buttons, not links, so the hash route is untouched
  // (analysis-ui.js comparison-jump scrolls; bindCompareNav highlights)
  function renderCompareNav() {
    const items = [["compare-sec-datasets", "Datasets"]];
    if (window.Hyb2DeseqCard) { items.push(["deseq-card", "Differential test (A)"]); }
    items.push(["compare-sec-maps", "Maps (B)"]);
    if (window.Hyb2ArcMap) {
      items.push(["arcmap-card", "Arc map (C)"]);
      if (window.Hyb2RegionPanels) { items.push(["region-panels-card", "Regions (D, E)"]); }
      if (window.Hyb2FoldingEnergy) { items.push(["folding-energy-card", "Energy (F, G)"]); }
    }
    return '<nav class="compare-subnav" aria-label="Compare page sections"><div class="compare-subnav-list">' + items.map(function (item) {
      return '<button class="compare-subnav-item" type="button" data-feature-action="comparison-jump" data-target="' + item[0] + '">' + escape(item[1]) + '</button>';
    }).join("") + '</div></nav>';
  }

  function renderComparisonDatasetTable(comparison) {
    const datasets = comparison.datasets || [];
    return [
      // K3: numbers right-aligned, long file names cut with a title; Primary
      // is a badge in the same column as Remove
      '<div class="data-table-wrap comparison-dataset-table"><table class="data-table"><thead class="nowrap"><tr><th class="compare-dataset-name">Dataset</th><th>Label</th><th>Condition</th><th class="num">Valid records</th><th class="num">Support</th><th class="compare-dataset-action" aria-label="Role"></th></tr></thead><tbody>',
      datasets.map(function (dataset) {
        return '<tr><td class="cell-truncate" title="' + attribute(dataset.fileName) + '">' + escape(dataset.fileName) + '</td><td><input type="text" name="dataset-label" autocomplete="off" spellcheck="false" value="' + attribute(dataset.label || "") + '" data-feature="comparison-dataset" data-key="label" data-dataset-id="' + attribute(dataset.id) + '" aria-label="' + attribute("Label for " + (dataset.fileName || dataset.id)) + '"></td><td><select data-feature="comparison-dataset" data-key="condition" data-dataset-id="' + attribute(dataset.id) + '" name="dataset-condition" aria-label="' + attribute("Condition for " + (dataset.fileName || dataset.id)) + '"><option value="A"' + (dataset.condition === "A" ? " selected" : "") + '>Condition A</option><option value="B"' + (dataset.condition === "B" ? " selected" : "") + '>Condition B</option></select></td><td class="num">' + format(dataset.summary.validRecords) + '</td><td class="num">' + format(dataset.summary.supportInteractions) + '</td><td class="compare-dataset-action">' + (dataset.id === "primary" ? '<span class="compare-badge" title="The file loaded on the Data page; it cannot be removed here">Primary</span>' : '<button class="quiet-button" type="button" data-feature-action="remove-comparison-dataset" data-dataset-id="' + attribute(dataset.id) + '" aria-label="' + attribute("Remove " + (dataset.fileName || dataset.id)) + '">Remove</button>') + '</td></tr>';
      }).join(""),
      '</tbody></table></div>',
      // empty or repeated labels: the differential test card blocks its run
      window.Hyb2DeseqCard && typeof window.Hyb2DeseqCard.labelIssues === "function"
        ? window.Hyb2DeseqCard.labelIssues(comparison).map(function (message) { return '<p class="notice notice-warning" data-compare-label-issue>' + escape(message) + "</p>"; }).join("")
        : ""
    ].join("");
  }

  // datasets that use their own genome for a homodimer comparison (another
  // strain); the same rule as the differential test card
  function renderComparisonRnaPairs(comparison) {
    const substituted = window.Hyb2Data.comparisonRnaPlan(comparison).filter(function (item) { return item.substituted; });
    if (!substituted.length) {
      return "";
    }
    // one sentence per substitute RNA, naming every dataset that uses it
    const groups = [];
    substituted.forEach(function (item) {
      const name = item.dataset.label || item.dataset.fileName || item.dataset.id;
      const group = groups.find(function (entry) { return entry.rna === item.rnaX; });
      if (group) { group.names.push(name); } else { groups.push({ rna: item.rnaX, names: [name] }); }
    });
    return '<p class="notice comparison-rna-note"><strong>Compared by position.</strong> ' + groups.map(function (group) {
      return escape(group.names.join(" and ")) + (group.names.length === 1 ? " has" : " have") + " no " + escape(comparison.rnaX) + " records and " + (group.names.length === 1 ? "uses its" : "use their") + " own " + escape(group.rna) + ".";
    }).join(" ") + ' Bins are matched by nucleotide position, not by sequence alignment, as bin/hyb2_compare does. You can choose another RNA for each dataset in the differential test below.</p>';
  }

  function renderComparisonMap(kind, title, note, result) {
    return [
      '<section class="comparison-map-card data-card">',
      '<div class="card-title-row"><div><h2>' + escape(title) + '</h2><span class="card-note">' + escape(note) + '</span></div><span class="card-kicker">' + format(kind === "effect" ? result.cells.length : result.conservedCells.length) + ' bins</span></div>',
      '<div class="inline-actions">' + [["in", "Zoom in"], ["out", "Zoom out"], ["reset", "Reset zoom"]].map(function (item) {
        return '<button class="quiet-button" type="button" data-feature-action="comparison-zoom" data-kind="' + kind + '" data-zoom="' + item[0] + '">' + item[1] + '</button>';
      }).join("") + '<span class="card-note">Ctrl/⌘ + scroll to zoom · drag or Shift + arrows to pan · Escape or double-click to reset</span></div>',
      '<div class="canvas-wrap comparison-canvas-wrap"><canvas id="comparison-' + kind + '-canvas" class="comparison-canvas" width="720" height="520" data-comparison-map="' + kind + '" tabindex="0" aria-label="' + escape(title) + ' map"></canvas></div>',
      '</section>'
    ].join("");
  }

  function renderComparisonSelection(selected, comparison, result, state) {
    if (!selected) {
      return '<section class="selection-card data-card comparison-selection"><span class="drawer-kicker">Selected comparison bin</span><h2>Select a cell in either map</h2><p>Inspect the two condition means and open the selected coordinates in Region Explorer.</p><button class="quiet-button" type="button" data-feature-action="toggle-comparison-data">' + (comparison.showDataTable ? "Hide comparison data table" : "Open comparison data table") + '</button></section>';
    }
    return [
      '<section class="selection-card data-card comparison-selection"><span class="drawer-kicker">Selected comparison bin</span>',
      '<h2>' + range(selected.x, selected.x + result.binSize - 1) + ' × ' + range(selected.y, selected.y + result.binSize - 1) + '</h2>',
      '<dl class="selection-stats"><div><dt>' + escape(comparison.conditionALabel) + ' mean</dt><dd>' + format(selected.conditionA) + '</dd></div><div><dt>' + escape(comparison.conditionBLabel) + ' mean</dt><dd>' + format(selected.conditionB) + '</dd></div><div><dt>Log2 effect</dt><dd>' + format(selected.effect) + '</dd></div><div><dt>Datasets present</dt><dd>' + format(selected.presentDatasets) + '</dd></div><div><dt>Similarity</dt><dd>' + format(selected.similarity) + '</dd></div></dl>',
      renderComparisonDatasetValues(selected, comparison),
      '<div class="inline-actions"><button class="button" type="button" data-feature-action="comparison-explore-region">Explore RNA X region</button>' + renderFoldRequestButton(state, "compare") + '<button class="quiet-button" type="button" data-feature-action="comparison-export-selected">Export dataset values</button><button class="quiet-button" type="button" data-feature-action="toggle-comparison-data">' + (comparison.showDataTable ? "Hide data table" : "Open data table") + '</button></div>',
      '</section>'
    ].join("");
  }

  function renderComparisonDatasetValues(selected, comparison) {
    const present = Object.create(null);
    (selected.datasets || []).forEach(function (item) { present[item.id] = item; });
    const rawLabel = comparison.measure === "support" ? "Raw support" : "Raw records";
    const analysisLabel = comparison.normalise === "library" ? "Per million" : "Analysis value";
    return [
      '<div class="data-table-wrap"><table class="data-table"><thead class="nowrap"><tr><th>Dataset</th><th>Condition</th><th class="num">' + rawLabel + '</th><th class="num">' + analysisLabel + '</th></tr></thead><tbody>',
      (comparison.datasets || []).map(function (dataset) {
        const item = present[dataset.id];
        const conditionLabel = dataset.condition === "A" ? comparison.conditionALabel : comparison.conditionBLabel;
        return '<tr><td>' + escape(dataset.label || dataset.fileName || dataset.id) + '</td><td>' + escape(conditionLabel) + '</td><td class="num">' + format(item ? item.rawValue : 0) + '</td><td class="num">' + format(item ? item.value : 0) + '</td></tr>';
      }).join(""),
      '</tbody></table></div>'
    ].join("");
  }

  // stage and bar of a comparison being built (page-data.js updates them in place)
  function renderComparisonProgress(progress) {
    const percent = Math.round(100 * (progress && progress.fraction || 0));
    return '<div class="comparison-progress" data-comparison-progress' + (progress ? "" : " hidden") + '><p class="card-note" data-comparison-progress-label aria-live="polite">' +
      escape((progress && progress.stage || "Starting") + " · " + percent + "%") + '</p>' +
      '<div class="progress-bar" role="progressbar" aria-label="Comparison progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="' + percent + '"><span style="width:' + percent + '%"></span></div></div>';
  }

  const COMPARISON_TABLE_SORTS = [
    { value: "effect", label: "Largest |log2 effect|" },
    { value: "similarity", label: "Largest similarity" },
    { value: "position", label: "Position (X, then Y)" }
  ];
  // Fixed row heights of the comparison virtual table; .comparison-row in
  // fix-compare.css must use exactly these heights (rows sit at index * height).
  const COMPARISON_ROW_HEIGHT = 36;
  const COMPARISON_ROW_HEIGHT_COMPACT = 30;
  const COMPARISON_ROW_MARGIN = 6;
  let comparisonScrollLimit = 0;

  function comparisonRowHeight(density) {
    return density === "compact" ? COMPARISON_ROW_HEIGHT_COMPACT : COMPARISON_ROW_HEIGHT;
  }

  // The tallest scroll spacer this browser lays out (Chrome and Safari stop
  // near 33.5 million px, Firefox near 17.9 million), measured once.
  function comparisonMaxScrollHeight() {
    if (comparisonScrollLimit) {
      return comparisonScrollLimit;
    }
    let measured = 0;
    try {
      const probe = document.createElement("div");
      probe.style.cssText = "position:absolute;visibility:hidden;width:1px;height:100000000px;top:0;left:0";
      document.body.appendChild(probe);
      measured = probe.getBoundingClientRect().height;
      probe.remove();
    } catch (error) {
      measured = 0;
    }
    // stay a little under the limit so the rows below the spacer still lay out
    comparisonScrollLimit = measured > 1000000 ? Math.floor(measured * 0.98) : 15000000;
    return comparisonScrollLimit;
  }

  // Which rows a scroll position shows. The spacer is rows x row height; only
  // when that is taller than the browser can lay out is it capped, and the
  // scroll position then maps linearly onto the full row range (rows keep
  // their fixed height and stay contiguous inside the window).
  function comparisonTableWindow(total, rowHeight, scrollTop, viewportHeight) {
    const content = total * rowHeight;
    const spacer = Math.min(content, comparisonMaxScrollHeight());
    const viewport = Math.max(1, viewportHeight);
    const maxScroll = Math.max(0, spacer - viewport);
    const top = Math.max(0, Math.min(maxScroll, scrollTop || 0));
    const virtualTop = spacer < content && maxScroll > 0 ? top * (content - viewport) / maxScroll : top;
    const first = Math.floor(virtualTop / rowHeight);
    const start = Math.max(0, first - COMPARISON_ROW_MARGIN);
    const count = Math.max(0, Math.min(total - start, Math.ceil(viewport / rowHeight) + 2 * COMPARISON_ROW_MARGIN + 1));
    return {
      spacer: spacer,
      start: start,
      count: count,
      first: Math.min(total, first),
      last: Math.min(total, Math.ceil((virtualTop + viewport) / rowHeight)),
      offset: top + start * rowHeight - virtualTop
    };
  }

  function comparisonTableSort(comparison) {
    return COMPARISON_TABLE_SORTS.some(function (item) { return item.value === comparison.tableSort; }) ? comparison.tableSort : "effect";
  }

  function comparisonTableNote(view, total) {
    return 'Bins ' + format(total ? view.first + 1 : 0) + '–' + format(view.last) + ' of ' + format(total);
  }

  // The bins of result.cells in the chosen order, virtually scrolled: the
  // order is computed once per result and sort key (Hyb2Data.comparisonOrder)
  // and a render only touches the rows in the window; bindComparisonTable
  // (analysis-ui.js) re-windows them on scroll.
  function renderComparisonDataTable(result, comparison, state) {
    const sort = comparisonTableSort(comparison);
    const total = result.cells.length;
    const rowHeight = comparisonRowHeight(state && state.density);
    const view = comparisonTableWindow(total, rowHeight, comparison.tableScrollTop || 0, 640);
    const rows = window.Hyb2Data.comparisonOrderedCells(result, sort, view.start, view.count);
    return [
      '<section class="data-card comparison-table-card"><div class="card-title-row"><h2>Comparison bins</h2><button class="quiet-button" type="button" data-feature-action="toggle-comparison-data">Hide data table</button></div>',
      '<div class="inline-actions comparison-table-controls">',
      renderSelectControl("Sort bins by", "tableSort", sort, COMPARISON_TABLE_SORTS, "comparison-table"),
      '<span class="card-note" data-comparison-table-note aria-live="polite">' + comparisonTableNote(view, total) + '</span>',
      '</div>',
      '<div class="virtual-table-frame comparison-table-frame">',
      '<div class="comparison-table-head" role="row"><span class="num">X interval</span><span class="num">Y interval</span><span class="num">' + escape(comparison.conditionALabel) + ' mean</span><span class="num">' + escape(comparison.conditionBLabel) + ' mean</span><span class="num">Log2 effect</span><span class="num">Datasets present</span><span class="num">Similarity</span></div>',
      '<div class="virtual-table comparison-virtual-table" data-comparison-table role="region" aria-label="Comparison bins" tabindex="0">',
      // the spacer clips the rows, so rows past its end never stretch the scroll range
      '<div class="comparison-table-spacer" data-comparison-spacer style="height:' + view.spacer + 'px">',
      '<div class="comparison-table-rows" data-comparison-rows style="transform:translateY(' + view.offset + 'px)">',
      renderComparisonRows(rows, result, comparison.selection),
      '</div></div></div></div></section>'
    ].join("");
  }

  // One button per bin; a click selects the bin as a click on either map does.
  function renderComparisonRows(cells, result, selection) {
    return cells.map(function (cell) {
      const selected = !!selection && selection.x === cell.x && selection.y === cell.y;
      return '<button class="comparison-row' + (selected ? ' is-selected' : '') + '" type="button" role="row" data-feature-action="comparison-select-bin" data-x="' + cell.x + '" data-y="' + cell.y + '" aria-pressed="' + selected + '">' +
        '<span class="num">' + range(cell.x, cell.x + result.binSize - 1) + '</span><span class="num">' + range(cell.y, cell.y + result.binSize - 1) + '</span><span class="num">' + format(cell.conditionA) + '</span><span class="num">' + format(cell.conditionB) + '</span><span class="num">' + format(cell.effect) + '</span><span class="num">' + format(cell.presentDatasets) + '</span><span class="num">' + format(cell.similarity) + '</span></button>';
    }).join("");
  }

  function comparisonRnaNames(comparison) {
    const names = Object.create(null);
    (comparison.datasets || []).forEach(function (dataset) {
      (dataset.summary.rnaNames || []).forEach(function (name) { names[name] = true; });
    });
    return Object.keys(names).sort(function (left, right) { return left.localeCompare(right); });
  }

  function renderRegion(state) {
    const region = state.region;
    const rnas = state.summary.rnaNames || [];
    // region.results (DataProvider.queryHybrids({ region })) and the reference
    // slice (DataProvider.getSequence) are prepared by page-data.js.
    const loading = !region.results;
    const results = region.results || { records: [], support: 0, partners: [], profile: [], profileBinSize: 1 };
    const fastaRegion = regionReference(state);
    const partnerOptions = [{ value: "", label: "All partners" }].concat(rnas.map(function (rna) { return { value: rna, label: rna }; }));
    // An unusable typed range is said beside the fields and nothing is drawn
    // for it; a failed query shows its reason the same way.
    const rangeIssue = window.Hyb2Data.regionRangeIssue(region, window.Hyb2PageData ? window.Hyb2PageData.regionLimits(state, region) : null);
    const rangeNotice = rangeIssue || (!loading && results.reason) || "";
    const partnerRangeReason = "Choose a Partner RNA first: Partner start and Partner end are coordinates on that RNA.";

    return [
      '<div class="page-heading"><div><h1>Region explorer</h1><p>Find interactions that overlap a chosen RNA region.</p></div></div>',
      '<section class="analysis-controls data-card">',
      '<div class="region-control-grid">',
      // B11: anchor, its coordinates and the overlap rule on the first row,
      // the optional partner and its coordinates on the second
      renderSelectControl("Anchor RNA", "rna", region.rna, rnas.map(function (rna) { return { value: rna, label: rna }; }), "region-control"),
      renderTextControl("Start", "start", region.start, "Start", "region-control", "number", { min: 1, step: 1 }),
      renderTextControl("End", "end", region.end, "End", "region-control", "number", { min: 1, step: 1 }),
      renderSelectControl("Overlap rule", "overlap", region.overlap, [
        { value: "any", label: "Any overlap" },
        { value: "contained", label: "Fully contained" }
      ], "region-control"),
      renderSelectControl("Partner", "partner", region.partner, partnerOptions, "region-control"),
      // A partner range belongs to one RNA: both fields wait for a Partner RNA.
      renderTextControl("Partner start", "partnerStart", region.partner ? region.partnerStart : "", region.partner ? "Optional" : "Needs a Partner RNA", "region-control", "number", region.partner ? { min: 1, step: 1 } : { min: 1, step: 1, disabled: true, title: partnerRangeReason }),
      renderTextControl("Partner end", "partnerEnd", region.partner ? region.partnerEnd : "", region.partner ? "Optional" : "Needs a Partner RNA", "region-control", "number", region.partner ? { min: 1, step: 1 } : { min: 1, step: 1, disabled: true, title: partnerRangeReason }),
      "</div>",
      rangeNotice ? '<p class="notice notice-warning" data-range-issue="region">' + escape(rangeNotice) + "</p>" : "",
      '<div class="control-actions"><button class="button" type="button" data-feature-action="explore-region">Explore</button>' + renderFoldRequestButton(state, "region") + '<span class="control-hint">Coordinates remain inclusive, matching the HYB record display.</span></div>',
      "</section>",
      region.rna && region.start !== "" && region.end !== "" && !rangeIssue ? [
        '<section class="region-results">',
        '<div class="region-summary data-card"><div class="card-title-row"><div><h2>' + escape(region.rna) + ":" + range(region.start, region.end) + '</h2><span class="card-note">' + (loading ? "Loading matching records…" : format(results.records.length) + " matching records · profile bins " + format(results.profileBinSize) + " nt") + (region.partner && region.partnerStart !== "" && region.partnerEnd !== "" ? " · " + escape(region.partner) + ":" + range(region.partnerStart, region.partnerEnd) : "") + '</span></div><span class="card-kicker">Local</span></div>',
        results.profileBinSizeAdjusted ? '<p class="notice notice-warning">The profile resolution was increased to ' + format(results.profileBinSize) + ' nt per bin to keep this browser-local plot responsive.</p>' : '',
        // B11: Top partners sit inside the summary card, beside the profile
        '<div class="region-summary-body"><div class="region-profile-block">',
        '<dl class="region-totals"><div><dt>Cluster support</dt><dd>' + format(results.support) + "</dd></div><div><dt>Partner RNAs</dt><dd>" + format(results.partners.length) + "</dd></div></dl>",
        '<div class="canvas-wrap region-canvas-wrap"><canvas id="region-profile-canvas" class="region-profile-canvas" width="960" height="210" aria-label="Interaction support position profile"></canvas></div>',
        "</div>",
        renderRegionPartners(results),
        "</div></div>",
        renderReferencePanel(fastaRegion, region, state),
        renderRegionRecords(results.records, region.showAllRecords),
        "</section>"
      ].join("") : renderEmptyRegion(rangeIssue)
    ].join("");
  }

  function renderRegionPartners(results) {
    const max = results.partners.length ? results.partners[0].support : 1;
    return [
      '<section class="region-partners"><div class="card-title-row"><h3>Top partners</h3><span class="card-kicker">Cluster support</span></div>',
      results.partners.length ? '<div class="bar-list">' + results.partners.slice(0, 8).map(function (partner) {
        return '<div class="bar-row"><span class="bar-name" title="' + attribute(partner.name) + '">' + escape(partner.name) + '</span><span class="bar-track"><span class="bar-fill" style="width:' + Math.max(3, (partner.support / max) * 100) + '%"></span></span><span class="bar-value">' + format(partner.support) + "</span></div>";
      }).join("") + "</div>" : '<p class="empty-inline">No matching interactions.</p>',
      "</section>"
    ].join("");
  }

  function renderReferencePanel(reference, region, state) {
    if (!reference) {
      // A loaded FASTA without this RNA (another genome's) is added to, not replaced.
      const loaded = !!(state && state.fasta);
      return [
        '<section class="reference-panel data-card"><div><span class="drawer-kicker">Reference sequence unavailable</span><h2>' + (loaded ? "The loaded FASTA has no sequence for " + escape(region && region.rna || "this RNA") + "." : "Add a reference FASTA to extract this region.") + "</h2>",
        "<p>" + (loaded
          ? "Add the FASTA that holds it (it joins " + escape(state.fasta.fileName || "the loaded reference") + "), or match the name to a loaded sequence in the Data panel. Observed HYB coordinates remain available meanwhile."
          : "Observed HYB coordinates remain available without a FASTA, but they do not provide the full reference sequence.") + "</p></div>",
        (state && state.shell === false ? "" : '<button class="button" type="button" data-feature-action="' + (loaded ? "add-fasta" : "choose-fasta") + '">' + (loaded ? "Add FASTA" : "Add reference FASTA") + "</button>") + "</section>"
      ].join("");
    }

    // a partner range is sent as region 2, for any algorithm (analysis-ui.js region-send-structure)
    const pairedRegions = state && !state.canRequestFold && state.structure && getRegionPartner(region);
    return [
      '<section class="reference-panel data-card"><div><span class="drawer-kicker">Reference sequence</span><h2>' + escape(reference.id) + ":" + range(reference.start, reference.end) + "</h2>",
      renderGroupedSequence(reference.sequence, reference.start),
      "</div>",
      '<div class="inline-actions"><button class="button button-secondary" type="button" data-feature-action="copy-region-sequence">Copy sequence</button><button class="button button-secondary" type="button" data-feature-action="region-send-structure">' + (pairedRegions ? "Send both regions to RNA Structure" : "Send to RNA Structure") + '</button><button class="button button-secondary" type="button" data-feature-action="region-download-fasta">Download FASTA</button></div></section>'
    ].join("");
  }

  // B11: the reference in groups of 10 nt, 50 nt per line, each line led by
  // its first coordinate; the first 300 nt are shown (Copy takes them all)
  const SEQUENCE_PREVIEW = 300;
  function renderGroupedSequence(sequence, start) {
    const text = String(sequence || "");
    const value = /[\uD800-\uDBFF]/.test(text) ? Array.from(text) : text;
    const shown = value.slice(0, SEQUENCE_PREVIEW);
    const first = Number(start) || 1;
    const lines = [];
    for (let offset = 0; offset < shown.length; offset += 50) {
      const groups = [];
      for (let group = offset; group < Math.min(shown.length, offset + 50); group += 10) {
        const bases = shown.slice(group, Math.min(group + 10, offset + 50));
        groups.push(escape(typeof bases === "string" ? bases : bases.join("")));
      }
      lines.push('<span class="sequence-line"><span class="sequence-position" aria-hidden="true">' + format(first + offset) + "</span>" + groups.join(" ") + "</span>");
    }
    return '<code class="reference-sequence reference-sequence--grouped">' + lines.join("") + "</code>" +
      (value.length > shown.length ? '<p class="table-note">Showing the first ' + format(shown.length) + " of " + format(value.length) + " nt. Copy sequence and Download FASTA use the whole region.</p>" : "");
  }

  function renderRegionRecords(records, showAll) {
    const limit = showAll ? 100 : 20;
    return [
      '<section class="data-card region-records"><div class="card-title-row"><h2>Matching records</h2><div class="inline-actions">' + renderExportMenu([
        '<button class="export-menu-item" type="button" role="menuitem" data-feature-action="region-export-csv">Records · CSV</button>',
        '<button class="export-menu-item" type="button" role="menuitem" data-feature-action="region-export-hyb">Records · HYB</button>',
        '<button class="export-menu-item" type="button" role="menuitem" data-feature-action="region-export-params">Parameters · JSON</button>'
      ]) + "</div></div>",
      // K3: coordinates and counts right-aligned, long RNA names truncated
      // with their full name in title, headers on one line
      '<div class="data-table-wrap"><table class="data-table region-records-table"><thead class="nowrap"><tr><th>Sequence ID</th><th>RNA 1</th><th class="num">Region 1 <span class="unit">(nt)</span></th><th>RNA 2</th><th class="num">Region 2 <span class="unit">(nt)</span></th><th>Chimera type</th><th class="num">Support</th></tr></thead><tbody>',
      records.slice(0, limit).map(function (record) {
        return '<tr><td class="cell-truncate" title="' + attribute(record.id) + '">' + escape(record.id) + '</td><td class="cell-truncate" title="' + attribute(record.rnaOne) + '">' + escape(record.rnaOne) + '</td><td class="num">' + range(record.rnaOneStart, record.rnaOneEnd) + '</td><td class="cell-truncate" title="' + attribute(record.rnaTwo) + '">' + escape(record.rnaTwo) + '</td><td class="num">' + range(record.rnaTwoStart, record.rnaTwoEnd) + '</td><td class="chimera-cell" title="' + attribute(chimeraLabel(record.chimeraType)) + '">' + chimeraCellHtml(record.chimeraType) + '</td><td class="num">' + format(record.supportCount) + "</td></tr>";
      }).join(""),
      "</tbody></table></div>",
      records.length > 20 ? '<div class="table-more"><button class="quiet-button" type="button" data-feature-action="region-toggle-records">' + (showAll ? "Show fewer records" : "Show " + format(Math.min(records.length, 100)) + " records") + '</button>' + (records.length > 100 && showAll ? '<span class="table-note">Showing the first 100 of ' + format(records.length) + " matching records. Export includes all local matches.</span>" : '<span class="table-note">Showing ' + format(Math.min(limit, records.length)) + " of " + format(records.length) + ". Export includes all local matches.</span>") + "</div>" : "",
      "</section>"
    ].join("");
  }

  function renderEmptyRegion(rangeIssue) {
    return '<section class="placeholder-card"><div class="placeholder-inner"><span class="placeholder-label">Region explorer</span><h2>' + (rangeIssue ? "Correct the coordinates above to explore a region." : "Choose an RNA region to start.") + '</h2><p>All calculations use only the records opened in this browser session.</p></div></section>';
  }

  // RNA Structure, top to bottom: what this browser can fold (①), the setup
  // (②, folded to one summary line once a result arrives) and the result (③).
  // The RNAs RNA Structure can fold: the primary dataset's, then those of
  // every other loaded dataset with a mapped reference (the other lineage of
  // a comparison).
  function structureRnaNames(state) {
    const names = (state.summary.rnaNames || []).slice();
    (state.datasets || []).forEach(function (dataset) {
      const mapped = (dataset.reference && dataset.reference.mapped) || {};
      (dataset.rnaNames || []).forEach(function (rna) {
        if (mapped[rna] && names.indexOf(rna) === -1) names.push(rna);
      });
    });
    return names;
  }

  // Which datasets supplied the HYB evidence, and the choice between all
  // loaded datasets on the folded RNAs, the analysis scope or one dataset.
  // The loaded datasets, set by renderStructure for the setup panels below.
  let structureDatasets = [];

  function renderEvidenceDatasets(structure, sequenceInfo) {
    const names = sequenceInfo && sequenceInfo.evidenceDatasets || [];
    const datasets = structureDatasets;
    // The folded RNAs: region 2's only in a two-region layout (as page-data).
    const cplfold = structure.engine === "cplfold";
    const paired = (cplfold && structure.cplfoldMode === "cofold") || (!cplfold && structure.engine !== "iris" && structure.evidenceLayout === "paired");
    const rnas = (paired ? [structure.rna, structure.secondRna] : [structure.rna]).filter(Boolean);
    const value = structure.evidenceDatasets || "all";
    const options = [
      { value: "all", label: "All loaded datasets on these RNAs" },
      { value: "scope", label: "Analysis scope (Datasets analysed) only" }
    ];
    if (datasets.length > 1) {
      datasets.forEach(function (dataset) {
        const onRnas = (dataset.rnaNames || []).some(function (rna) { return rnas.indexOf(rna) !== -1; });
        options.push({ value: dataset.id, label: (dataset.label || dataset.fileName || dataset.id) + (onRnas ? "" : " · no rows on these RNAs") });
      });
    }
    return renderSelectControl("HYB evidence from", "evidenceDatasets", value, options, "structure-control") + (names.length ? '<p class="card-note">Evidence rows from ' + escape(names.join(" + ")) + ".</p>" : "");
  }

  function renderStructure(state) {
    const structure = state.structure;
    structureDatasets = state.datasets || [];
    const rnas = structureRnaNames(state);
    // A form saved or set before the three setup steps opens as its steps
    // read (analysis-data.js structureSteps): never in a state they cannot show.
    window.Hyb2Data.normaliseStructureSetup(structure);
    // The default region is capped before anything is derived from it: this
    // draw may be the only one (the page's data can already be loaded, as
    // after the Report), so the sequence must be the capped region's.
    syncStoredCplfoldCapacity(structure);
    capDefaultStructureRegion(structure);
    const sequenceInfo = getStructureSequence(state);
    const steps = window.Hyb2Data.structureSteps(structure);
    const cplfold = structure.engine === "cplfold";
    const cofold = cplfold && structure.cplfoldMode === "cofold";
    const iris = structure.engine === "iris";
    const rnacofold = steps.algorithm === "rnacofold";
    // CPLcofold and RNAcofold fold the two regions as strands A and B
    const twoStrands = cofold || rnacofold;
    // A guided fold reads a reference region; a HYB record is one strand.
    const sourceOptions = [{ value: "reference", label: "Reference region" }].concat(steps.evidence === "guided" ? [] : [
      steps.regions === "one" ? { value: "record", label: "HYB record sequence" } : null,
      { value: "paste", label: "Paste sequence" }
    ].filter(Boolean));
    const algorithmLabels = {
      cplfold: "CPLfold · Hyb2",
      cplcofold: "CPLcofold · Hyb2",
      comrades: "COMRADES · for comparison",
      iris: "IRIS · for comparison",
      vienna: "ViennaRNA MFE",
      rnacofold: "RNAcofold"
    };
    const algorithmOptions = window.Hyb2Data.structureAlgorithms(steps.evidence, steps.regions).map(function (value) {
      return { value: value, label: algorithmLabels[value] };
    });
    // Each preset sets the three steps (guided; CPLfold for one region,
    // CPLcofold for two) and stays set when another algorithm is chosen for
    // its regions, so its labels name no algorithm. Custom leaves them alone.
    const workflowOptions = [
      { value: "custom", label: "Custom" },
      { value: "short-intramolecular", label: "Intramolecular · one region" },
      { value: "long-intramolecular", label: "Intramolecular · two regions of one RNA" },
      { value: "intermolecular", label: "Intermolecular · two RNAs" },
      { value: "homodimer", label: "Homodimer · the same region twice (overlap ≥ 5)" }
    ];
    const constraintModeOptions = [
      { value: "none", label: "Plain MFE" },
      { value: "manual-hard-base-pairs", label: "Manual hard base pairs (expert)" }
    ];
    const manualConstraintMode = !cplfold && !iris && structure.constraintMode === "manual-hard-base-pairs";
    const guidedConstraintMode = !cplfold && !iris && structure.constraintMode === "hyb-guided";
    const thermo = globalThis.Hyb2EngineParameters[guidedConstraintMode ? "comrades" : "vienna"];
    const { temperature = thermo.defaults.temperature, minimumLoop = thermo.defaults.minLoopSize,
      randomFoldCount = globalThis.Hyb2EngineParameters.comrades.defaults.randomFoldCount } = structure;
    const selectableRecords = ((state.view && state.view.structureRecords) || []).slice(0, 500);
    const selectedStructureRecord = findRecord(state, structure.selectedRecordIndex);
    if (selectedStructureRecord && !selectableRecords.some(function (record) { return record.index === selectedStructureRecord.index; })) {
      selectableRecords.push(selectedStructureRecord);
    }
    const result = structure.result;
    const length = sequenceInfo.sequence ? sequenceInfo.sequence.length : 0;
    const lengthNotice = structureLengthNotice(length, structure.allowLarge, iris ? "iris" : cplfold ? "cplfold" : "viennarna", structure, sequenceInfo.cutpoint);
    const running = structure.status === "running";
    const capacityRunning = running && structure.operation === "capacity";
    const largeEnsembleNeedsConsent = guidedConstraintMode && Number(randomFoldCount) > 100 && !structure.allowLargeEnsemble;
    const cplfoldLengthUnavailable = cplfold && cplfoldCannotRun(length, structure);
    const irisIssue = iris && (length > 300 ? "IRIS browser limit is 300 nt; select a smaller region." : (!sequenceInfo.assembly || !sequenceInfo.assembly.evidenceArms.length) ? "IRIS requires HYB evidence inside the selected reference region." : "");
    const unavailable = !!irisIssue || !sequenceInfo.sequence || !!sequenceInfo.error ||
      (cplfold ? cplfoldLengthUnavailable : (length > 3000 || (length > 2000 && !structure.allowLarge))) ||
      largeEnsembleNeedsConsent;
    // Why the Predict button is disabled, said next to it.
    const unavailableReason = !unavailable ? "" :
      sequenceInfo.error ? sequenceInfo.error :
      !sequenceInfo.sequence ? "Choose an RNA and region, a HYB record or paste a sequence first." :
      irisIssue ? irisIssue :
      cplfold && cplfoldLengthUnavailable ? cplfoldRunReason(length, structure) :
      !cplfold && !iris && length > 3000 ? "The browser folds at most 3,000 nt with ViennaRNA; choose a shorter region." :
      !cplfold && !iris && length > 2000 && !structure.allowLarge ? "Tick the large-fold confirmation under Options to fold more than 2,000 nt." :
      largeEnsembleNeedsConsent ? "Confirm the large ensemble under Options (more than 100 random folds) to run it." : "";
    const needsMeasure = cplfold && !cplfoldNativeAvailable(structure) && cplfoldLengthUnavailable &&
      length <= cplfoldCapacity(structure).hardCeiling && !capacityRunning;
    const methodBadge = {
      cplfold: "CPLfold · Hyb2", cplcofold: "CPLcofold · Hyb2",
      comrades: "COMRADES(ViennaRNA) · for comparison", iris: "IRIS · for comparison",
      vienna: manualConstraintMode ? "ViennaRNA MFE · hard pairs" : "ViennaRNA MFE", rnacofold: "RNAcofold · ViennaRNA"
    }[steps.algorithm] + (cplfold && cplfoldNativeAvailable(structure) ? " · Desktop runtime" : cplfold ? " · Browser (Pyodide)" : " · Browser");
    const actionLabel = iris ? "Predict IRIS ensemble" : cplfold
      ? (cofold ? "Predict CPLcofold candidates" : "Predict CPLfold candidates")
      : guidedConstraintMode
      ? "Run COMRADES ensemble"
      : rnacofold ? "Predict RNAcofold structure"
      : (manualConstraintMode ? "Predict constrained MFE" : "Predict MFE structure");
    const setupOpen = !result || (window.Hyb2OpenSections && window.Hyb2OpenSections["structure-setup"] === true);

    const sequenceColumn = [
      // Pasting needs no HYB evidence: Sequence source offers it only with Sequence only.
      twoStrands ? '<p class="card-note">Choose two regions of the same RNA or of different RNAs' + (steps.evidence === "guided" ? "; to paste two sequences instead, set Evidence to Sequence only." : ", or set Sequence source to Paste sequence to enter two sequences.") + " " + (cofold ? "CPLcofold" : "RNAcofold") + ' folds them as separate 5′→3′ strands A and B. Only their combined length is folded; the reference sequence between them is excluded.</p>' : "",
      renderSelectControl("Sequence source", "source", structure.source, sourceOptions, "structure-control"),
      structure.source === "reference" ? [
        renderSelectControl(twoStrands ? "Region 1 RNA (strand A)" : guidedConstraintMode && steps.regions === "two" ? "Region 1 RNA" : "RNA", "rna", structure.rna, rnas.map(function (rna) { return { value: rna, label: rna }; }), "structure-control"),
        '<div class="control-grid">' + renderTextControl(twoStrands ? "Region 1 start" : "Start", "start", structure.start, "Start", "structure-control", "number", { min: 1, step: 1 }) + renderTextControl(twoStrands ? "Region 1 end" : "End", "end", structure.end, "End", "structure-control", "number", { min: 1, step: 1 }) + "</div>"
      ].join("") : "",
      structure.source === "record" ? renderSelectControl("HYB record", "selectedRecordIndex", String(structure.selectedRecordIndex === null ? "" : structure.selectedRecordIndex), [{ value: "", label: "Choose a loaded record" }].concat(selectableRecords.map(function (record) { return { value: String(record.index), label: record.id + " · " + record.rnaOne + "–" + record.rnaTwo }; })), "structure-control") : "",
      structure.source === "record" ? '<div class="notice notice-warning"><strong>Hybrid-read sequence</strong> This is the chimeric sequence stored in the selected HYB record. It is not necessarily a complete reference RNA or genomic region.</div>' : "",
      structure.source === "paste" ? '<label class="control-field"><span>' + (twoStrands ? "RNA A sequence" : "Paste RNA sequence") + '</span><textarea class="sequence-textarea" rows="6" name="pastedSequence" spellcheck="false" autocomplete="off" autocapitalize="off" data-feature="structure-control" data-key="pastedSequence" placeholder="ACGU…">' + escape(structure.pastedSequence || "") + "</textarea></label>" : "",
      twoStrands && structure.source === "reference" ? [
        renderSelectControl("Region 2 RNA (strand B)", "secondRna", structure.secondRna, rnas.map(function (rna) { return { value: rna, label: rna }; }), "structure-control"),
        '<div class="control-grid">' + renderTextControl("Region 2 start", "secondStart", structure.secondStart, "Start", "structure-control", "number", { min: 1, step: 1 }) + renderTextControl("Region 2 end", "secondEnd", structure.secondEnd, "End", "structure-control", "number", { min: 1, step: 1 }) + '</div>'
      ].join("") : "",
      twoStrands && structure.source === "paste" ? '<label class="control-field"><span>RNA B sequence</span><textarea class="sequence-textarea" rows="4" name="cplfoldSequenceTwo" spellcheck="false" autocomplete="off" autocapitalize="off" data-feature="structure-control" data-key="cplfoldSequenceTwo" placeholder="ACGU…">' + escape(structure.cplfoldSequenceTwo || "") + '</textarea><small>The first box is RNA A. Alternatively paste A&amp;B there and leave RNA B empty.</small></label>' : "",
      guidedConstraintMode ? renderGuidedStructureSetup(structure, rnas, sequenceInfo, "sequence") : "",
      sequenceInfo.error ? '<div class="notice notice-warning">' + escape(sequenceInfo.error) + "</div>" : "",
      renderStructureLengthBar(length, iris ? "iris" : cplfold ? "cplfold" : "viennarna", structure, lengthNotice),
      renderStructurePreparation(sequenceInfo, structure)
    ].join("");

    // The three setup steps (analysis-data.js structureSteps): Evidence,
    // Regions, then the Algorithm those two offer.
    const methodColumn = [
      renderSelectControl("Folding workflow", "workflow", structure.workflow || "custom", workflowOptions, "structure-control"),
      renderSelectControl("Evidence", "stepEvidence", steps.evidence, [
        { value: "guided", label: "Guided by HYB chimeras" },
        { value: "sequence", label: "Sequence only" }
      ], "structure-control"),
      // syncDefaultStructureEvidence chose sequence only: say so, with the way back
      structure.evidenceFallback && steps.evidence === "sequence" ? '<div class="notice structure-evidence-fallback" role="note"><span>No HYB row lies fully inside the default region (' + range(structure.start, structure.end) + '), so this fold uses the sequence only. Set a region that holds HYB rows to use them.</span><button class="quiet-button" type="button" data-feature-action="structure-use-hyb-evidence">Switch back to HYB evidence</button></div>' : "",
      renderSelectControl("Regions", "stepRegions", steps.regions, [
        { value: "one", label: "One region" },
        { value: "two", label: "Two regions" }
      ], "structure-control"),
      renderSelectControl("Algorithm", "stepAlgorithm", steps.algorithm, algorithmOptions, "structure-control"),
      steps.algorithm === "vienna" ? renderSelectControl("Folding mode", "constraintMode", structure.constraintMode || "none", constraintModeOptions, "structure-control") : "",
      cplfold ? renderCplfoldSetup(structure, sequenceInfo, "method") : "",
      iris ? '<p class="card-note">IRIS redistributes HYB evidence, generates constrained structures, then selects a weighted ensemble. Uses one reference region; no files leave this browser. <a href="https://github.com/JY-Zhou/IRIS" target="_blank" rel="noopener noreferrer">IRIS source</a> · <a href="./vendor/iris/LICENSE" target="_blank" rel="noopener noreferrer">Licence</a></p>' : renderStructureAbout(structure, cplfold, guidedConstraintMode, manualConstraintMode, length)
    ].join("");

    const optionsColumn = [
      iris ? renderIrisSetup(structure) : "",
      !cplfold && !iris ? '<div class="control-grid structure-thermo-grid"><label class="control-field"><span>Temperature</span><input type="number" ' + rangeAttributes(thermo.ranges.temperature) + ' step="0.1" value="' + attribute(temperature) + '" data-feature="structure-control" data-key="temperature" aria-label="Folding temperature in degrees Celsius"><small>°C</small></label><label class="control-field"><span>Minimum hairpin loop</span><input type="number" ' + rangeAttributes(thermo.ranges.minLoopSize) + ' value="' + attribute(minimumLoop) + '" data-feature="structure-control" data-key="minimumLoop" aria-label="Minimum unpaired bases in a hairpin loop"><small>unpaired bases</small></label></div>' : "",
      cplfold ? renderCplfoldSetup(structure, sequenceInfo, "options") : "",
      guidedConstraintMode ? renderGuidedStructureSetup(structure, rnas, sequenceInfo, "options") : "",
      manualConstraintMode ? '<div class="structure-constraint-editor"><label class="control-field" for="structure-constraint-text"><span>Manual hard base pairs</span><textarea id="structure-constraint-text" class="sequence-textarea" name="constraintText" rows="5" maxlength="20000" spellcheck="false" autocapitalize="off" autocomplete="off" data-feature="structure-control" data-key="constraintText" aria-describedby="structure-constraint-help" placeholder="4-18\n7-15…">' + escape(structure.constraintText || "") + '</textarea><small id="structure-constraint-help">One 1-based i-j pair per line, relative to the prepared sequence shown here. Pairs must be canonical, non-crossing, use each nucleotide once, and satisfy the minimum loop size.</small></label></div>' : "",
      !cplfold && !iris && length > 2000 && length <= 3000 ? '<label class="structure-large-consent"><input type="checkbox" data-feature="structure-control" data-key="allowLarge"' + (structure.allowLarge ? " checked" : "") + '><span>Fold anyway: a fold this large may use substantial browser memory.</span></label>' : ""
    ].join("");

    return [
      '<div class="page-heading structure-page-heading"><div><h1>RNA structure</h1><p>Fold one region or two in this browser: guided by the HYB chimeras with CPLfold or CPLcofold (COMRADES and IRIS for comparison), or from the sequence alone with ViennaRNA MFE or RNAcofold.</p></div>' + (result ? renderStructureExportMenu(result) : "") + "</div>",
      iris ? '<p class="card-note">IRIS browser adaptation · up to 300 nt and 2,000 evidence rows · 37 °C · nested structures</p>' : renderStructureCapacityStrip(structure),
      '<details class="structure-setup-panel data-card" data-open-key="structure-setup"' + (setupOpen ? " open" : "") + (result ? ' data-has-result="true"' : "") + ">",
      '<summary class="structure-setup-summary"><span class="structure-setup-title">Setup</span><span class="structure-setup-line">' + escape(structureSetupSummary(structure, sequenceInfo, length, guidedConstraintMode, manualConstraintMode)) + '</span>' + (result ? '<span class="structure-setup-edit" aria-hidden="true">Edit setup</span>' : "") + "</summary>",
      '<div class="structure-setup-body">',
      result ? '<p class="structure-reset-note" role="note">Changing any setting below clears the current result.</p>' : "",
      '<div class="structure-setup-grid">',
      '<section class="structure-setup-col" aria-labelledby="structure-col-sequence"><h2 class="structure-col-title" id="structure-col-sequence">Sequence</h2>' + sequenceColumn + "</section>",
      '<section class="structure-setup-col" aria-labelledby="structure-col-method"><div class="structure-col-heading"><h2 class="structure-col-title" id="structure-col-method">Method</h2><span class="method-badge">' + methodBadge + "</span></div>" + methodColumn + "</section>",
      '<section class="structure-setup-col" aria-labelledby="structure-col-options"><h2 class="structure-col-title" id="structure-col-options">Options</h2>' + (optionsColumn || '<p class="card-note">No further options for this method.</p>') + "</section>",
      "</div>",
      '<div class="structure-run-bar">',
      running && !capacityRunning ? renderStructureProgress(structure) : "",
      running && !capacityRunning
        ? '<button class="button button-secondary" type="button" data-feature-action="cancel-structure" data-focus-key="structure-run">' + (structure.operation === "bonus-matrix" ? "Cancel input export" : "Cancel prediction") + "</button>"
        : '<button class="button" type="button" data-feature-action="predict-structure" data-focus-key="structure-run"' + (unavailable || capacityRunning ? " disabled" : "") + ">" + actionLabel + "</button>",
      capacityRunning ? '<p class="structure-run-reason" role="note">Wait for the capacity test above to finish.</p>' : "",
      !running && unavailableReason ? '<p class="structure-run-reason" role="note">Cannot run yet: ' + escape(unavailableReason) + "</p>" : "",
      iris && sequenceInfo.irisDiagnostics && !running && unavailable ? renderIrisRecovery(sequenceInfo.irisDiagnostics) : "",
      needsMeasure && !running ? '<button class="button button-secondary structure-run-measure" type="button" data-feature-action="probe-cplfold-capacity">Measure this browser</button>' : "",
      !running && !unavailableReason && lengthNotice && !result ? '<p class="structure-run-note" role="note">' + escape(lengthNotice) + "</p>" : "",
      "</div>",
      "</div>",
      "</details>",
      structure.status === "error" ? '<div class="notice notice-error structure-error">' + escape(structure.message || (cplfold ? "Browser CPLfold could not finish the structure prediction." : "ViennaRNA WebAssembly could not finish the structure prediction.")) + "</div>" : "",
      result ? renderStructureResult(result, structure.selectedNucleotide, structure.viewMode, !!structure.editorEnabled, sequenceInfo) : "",
      window.Hyb2Evidence ? window.Hyb2Evidence.renderPanel(state) : ""
    ].join("");
  }

  // Which datasets supplied this fold's HYB evidence, and a notice when the
  // evidence now selected (header scope or "HYB evidence from") differs.
  function renderResultEvidence(result, sequenceInfo) {
    const used = result.evidenceDatasets || [];
    if (!used.length) {
      // a CPLfold result that no HYB row guided says so under its title
      return isCplfoldResult(result) && !(result.evidence && result.evidence.source === "hyb-block-intervals")
        ? '<p class="card-note structure-result-evidence">Sequence only: no HYB evidence guided this fold.</p>'
        : "";
    }
    const usedIds = (result.evidenceDatasetIds || []).join(",");
    const current = sequenceInfo && sequenceInfo.evidenceDatasetIds;
    const changed = !!current && current.length > 0 && !!usedIds && current.join(",") !== usedIds;
    return '<p class="card-note structure-result-evidence">HYB evidence from ' + escape(used.join(" + ")) + ".</p>" +
      (changed ? '<p class="notice notice-warning">The HYB evidence has changed since this fold: it would now come from ' + escape((sequenceInfo.evidenceDatasets || []).join(" + ")) + ". Run again to update the structure.</p>" : "");
  }

  // A HYB-guided fold's label is built by comrades-analysis.js as
  // "RNA:1-75" (plain digits and a hyphen; it also heads the DBN and CT
  // exports, which stay as they are), a sequence-only fold's here as
  // "RNA:1–75". On the page both read like every other range.
  function displaySequenceLabel(label) {
    return String(label || "").replace(/:(\d+)-(\d+)(?= \+ |$)/g, function (match, start, end) {
      return ":" + range(Number(start), Number(end));
    });
  }

  // One line under the setup's title: what will run (or ran) on what.
  function structureSetupSummary(structure, sequenceInfo, length, guidedConstraintMode, manualConstraintMode) {
    const cplfold = structure.engine === "cplfold";
    const steps = window.Hyb2Data.structureSteps(structure);
    const parts = [{ cplfold: "CPLfold", cplcofold: "CPLcofold", comrades: "COMRADES(ViennaRNA)", iris: "IRIS ensemble",
      vienna: manualConstraintMode ? "ViennaRNA MFE · hard pairs" : "ViennaRNA MFE", rnacofold: "RNAcofold" }[steps.algorithm]];
    parts.push(sequenceInfo.label ? truncate(displaySequenceLabel(sequenceInfo.label), 60) : "no sequence yet");
    if (length) {
      parts.push(format(length) + " nt");
    }
    if (steps.evidence === "sequence") {
      parts.push("sequence only");
    }
    if (cplfold) {
      const assembly = sequenceInfo.assembly;
      parts.push("HYB evidence (" + countLabel(assembly ? assembly.eligibleRecordCount : 0, "row") + ")");
      const pk = globalThis.Hyb2CplfoldSettings.formTopology(structure);
      parts.push(pk === null ? "choose a structure topology" : pk ? "pseudoknots allowed" : "secondary only");
      parts.push("beam " + profileValue(structure.cplfoldBeam, cplfoldCatalog(structure).defaults.beamSize));
    } else {
      const { temperature = globalThis.Hyb2EngineParameters[guidedConstraintMode ? "comrades" : "vienna"].defaults.temperature } = structure;
      parts.push((structure.engine === "iris" ? "37" : temperature) + " °C");
    }
    if ((sequenceInfo.evidenceDatasets || []).length) {
      parts.push("evidence " + sequenceInfo.evidenceDatasets.join(" + "));
    }
    return parts.join(" · ");
  }

  // Run-bar reason when CPLfold cannot fold this length yet; the length bar
  // above gives the full sentence.
  function cplfoldRunReason(length, structure) {
    if (cplfoldNativeAvailable(structure)) {
      return format(length) + " nt is above the " + format(cplfoldNativeMaxLength()) + " nt desktop CPLfold limit.";
    }
    const capacity = cplfoldCapacity(structure);
    if (length > capacity.hardCeiling) {
      return format(length) + " nt is above the " + format(capacity.hardCeiling) + " nt browser maximum; choose a shorter region.";
    }
    if (capacity.status === "probing") {
      return "wait for the capacity test to finish.";
    }
    if (cplfoldCapacityState(structure).state === "stale") {
      return "CPLfold settings changed; measure this browser again for " + format(length) + " nt.";
    }
    if (capacity.status !== "ready") {
      return format(length) + " nt is above the " + format(capacity.baselineLength) + " nt baseline; measure this browser first.";
    }
    return format(length) + " nt is above the " + format(capacity.recommendedLength) + " nt measured for these settings; choose a shorter region or measure again.";
  }

  // The CPLfold capacity as the page shows it:
  // native | untested | probing | ready | stale | error | cancelled.
  // "stored" marks a value read back from this browser's storage.
  function cplfoldCapacityState(structure) {
    if (cplfoldNativeAvailable(structure)) {
      return { state: "native", capacity: cplfoldCapacity(structure) };
    }
    const capacity = cplfoldCapacity(structure);
    const key = cplfoldProfileKey(structure);
    const raw = structure && structure.cplfoldCapacity || {};
    if (capacity.status === "probing") {
      return { state: "probing", capacity: capacity };
    }
    if (capacity.status === "ready" && capacity.profileKey === key) {
      return { state: "ready", capacity: capacity, stored: raw.restored === true, testedAt: raw.testedAt || "" };
    }
    const others = Object.keys(readCapacityStore()).filter(function (profile) { return profile !== key; });
    if (capacity.status === "ready" || others.length) {
      const previous = capacity.status === "ready" ? capacity.recommendedLength : readCapacityStore()[others[0]].recommendedLength;
      return { state: "stale", capacity: capacity, previous: positiveInteger(previous, 0) };
    }
    if (capacity.status === "error" || capacity.status === "cancelled") {
      return { state: capacity.status, capacity: capacity };
    }
    return { state: "untested", capacity: capacity };
  }

  // ① What this browser can fold. One line until there is something to say
  // (a measurement, stored or new); the test never starts by itself because
  // it downloads ~15 MB and can use a minute of CPU.
  function renderStructureCapacityStrip(structure) {
    const view = cplfoldCapacityState(structure);
    const capacity = view.capacity;
    const cplfold = structure.engine === "cplfold";
    const busy = structure.status === "running";
    const measureButton = function (label, primary) {
      return '<button class="button ' + (primary ? "" : "button-secondary ") + 'button-compact" type="button" data-feature-action="probe-cplfold-capacity" title="One-time ~15 MB download · up to 60 s"' + (busy ? " disabled" : "") + ">" + label + "</button>";
    };
    if (view.state === "native") {
      const desktop = window.Hyb2Desktop || {};
      const accelerated = !!(desktop.capabilities && desktop.capabilities.numbaJit === true);
      return '<section class="structure-capacity-strip is-compact" aria-label="What this computer can fold"><p class="capacity-line"><strong>Desktop runtime · up to ' + format(cplfoldNativeMaxLength()) + ' nt · no test needed</strong><span class="capacity-hint">Bundled NumPy/CPLfold' + (accelerated ? " + Numba JIT; the first run may compile and cache its kernels." : "; Numba acceleration is unavailable.") + "</span></p></section>";
    }
    if (view.state === "untested" || view.state === "probing") {
      const probing = view.state === "probing";
      const progress = Math.max(0, Math.min(100, Number(structure.progress) || 0));
      return [
        '<section class="structure-capacity-strip is-compact" aria-label="What this browser can fold" aria-live="polite">',
        '<div class="capacity-line">',
        probing
          ? '<strong>Measuring this browser…</strong><span class="capacity-hint">' + escape(structure.message || "Running a " + format(capacity.probeLength || 75) + " nt CPLfold fold.") + '</span><span class="progress-bar capacity-progress" role="progressbar" aria-label="CPLfold browser capacity test progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="' + progress + '"><span style="width:' + progress + '%"></span></span><button class="button button-secondary button-compact" type="button" data-feature-action="cancel-structure">Cancel capacity test</button>'
          : '<strong>How long can this browser fold?</strong><span class="capacity-hint">ViennaRNA up to 2,000 nt · CPLfold Baseline ' + format(capacity.baselineLength) + " nt, up to " + format(capacity.hardCeiling) + " nt after a one-time test</span>" + measureButton("Test", cplfold),
        "</div>",
        "</section>"
      ].join("");
    }
    let cplfoldText = "";
    let cplfoldNote = "";
    let button = measureButton("Measure again", false);
    if (view.state === "ready") {
      cplfoldText = view.stored
        ? "Last measured: " + format(capacity.recommendedLength) + " nt on this browser"
        : "✓ Up to " + format(capacity.recommendedLength) + " nt on this browser";
      cplfoldNote = "current CPLfold settings" + (view.stored && view.testedAt ? " · measured " + formatShortDate(view.testedAt) : (capacity.foldElapsedMs ? " · " + format(capacity.probeLength) + " nt in " + formatDuration(capacity.foldElapsedMs) : ""));
    } else if (view.state === "stale") {
      cplfoldText = "Settings changed — measure again";
      cplfoldNote = (view.previous ? "Last measured " + format(view.previous) + " nt with other settings. " : "") + "Baseline " + format(capacity.baselineLength) + " nt until then.";
      button = measureButton("Measure again", cplfold);
    } else {
      cplfoldText = view.state === "error" ? "The capacity test did not finish" : "Capacity test cancelled";
      cplfoldNote = (capacity.message ? capacity.message + " " : "") + "Baseline " + format(capacity.baselineLength) + " nt remains.";
      button = measureButton("Try again", cplfold);
    }
    const desktopCta = window.Hyb2UiKit && window.Hyb2UiKit.desktop ? window.Hyb2UiKit.desktop.cta("long-fold") : "";
    return [
      '<section class="structure-capacity-strip is-expanded" aria-label="What this browser can fold" aria-live="polite">',
      '<h2 class="capacity-title visually-hidden">What this browser can fold</h2>',
      '<div class="capacity-row' + (!cplfold ? " is-current" : "") + '"><span class="capacity-engine">ViennaRNA</span><span class="capacity-value">up to 2,000 nt · 3,000 with confirmation · no test needed</span></div>',
      '<div class="capacity-row capacity-row-cplfold is-' + view.state + (cplfold ? " is-current" : "") + '"><span class="capacity-engine">CPLfold</span><span class="capacity-value"><strong>' + escape(cplfoldText) + "</strong><small>" + escape(cplfoldNote) + "</small></span>" + button + "</div>",
      '<div class="capacity-row capacity-row-longer"><span class="capacity-engine">Longer RNA?</span><span class="capacity-value">' + (desktopCta ? desktopCta + '<small>or the command line: <a href="./local-cplfold.html" target="_blank" rel="noopener">Run longer sequences locally ↗</a></small>' : '<a href="./local-cplfold.html" target="_blank" rel="noopener">Run longer sequences locally ↗</a>') + "</span></div>",
      "</section>"
    ].join("");
  }

  function formatShortDate(value) {
    const date = new Date(value);
    return Number.isFinite(date.getTime())
      ? date.toLocaleDateString("en-US", { day: "numeric", month: "short", year: "numeric" })
      : "earlier";
  }

  // E2: the one place that sets the sequence length against the current
  // engine's limit; the warning sentence appears only when it blocks or warns.
  function renderStructureLengthBar(length, engine, structure, notice) {
    if (!length) {
      return "";
    }
    let limit = 2000;
    let limitLabel = "ViennaRNA in this browser";
    let tone = "ok";
    let footnote = "";
    if (engine === "iris") {
      limit = 300; limitLabel = "IRIS in this browser"; tone = length > limit ? "over" : "ok";
    } else if (engine === "cplfold" && cplfoldNativeAvailable(structure)) {
      limit = cplfoldNativeMaxLength();
      limitLabel = "desktop CPLfold";
      tone = length > limit ? "over" : "ok";
    } else if (engine === "cplfold") {
      const capacity = cplfoldCapacity(structure);
      const fresh = capacity.status === "ready" && capacity.profileKey === cplfoldProfileKey(structure);
      footnote = cplfoldLimitSentence(capacity);
      if (length > capacity.hardCeiling) {
        limit = capacity.hardCeiling;
        limitLabel = "browser maximum";
        tone = "over";
      } else if (fresh) {
        limit = capacity.recommendedLength;
        limitLabel = "measured on this browser";
        tone = length > limit ? "warn" : "ok";
      } else {
        limit = capacity.baselineLength;
        // Measurements are kept per CPLfold settings: say when this browser
        // has one for other settings, so a mode change does not look like a loss.
        limitLabel = Object.keys(readCapacityStore()).length
          ? "not measured for these settings yet (other settings were)"
          : "before the capacity test";
        tone = length > limit ? "warn" : "ok";
      }
    } else if (length > 2000) {
      limit = 3000;
      limitLabel = "with the large-fold confirmation";
      tone = length > 3000 ? "over" : "warn";
    }
    const percent = Math.max(2, Math.min(100, (length / Math.max(1, limit)) * 100));
    const desktopCta = engine === "cplfold" && tone === "over" && !cplfoldNativeAvailable(structure) && window.Hyb2UiKit && window.Hyb2UiKit.desktop
      ? window.Hyb2UiKit.desktop.cta("long-fold") : "";
    return [
      '<div class="structure-length-bar is-' + tone + '">',
      '<div class="structure-length-figures"><strong>' + format(length) + ' nt</strong><span>limit ' + format(limit) + " nt · " + escape(limitLabel) + "</span></div>",
      '<div class="structure-length-track" role="meter" aria-label="Sequence length against the current limit" aria-valuemin="0" aria-valuemax="' + limit + '" aria-valuenow="' + Math.min(length, limit) + '" aria-valuetext="' + format(length) + " of " + format(limit) + ' nt"><span style="width:' + percent.toFixed(1) + '%"></span></div>',
      tone !== "ok" && notice ? '<p class="structure-length-notice">' + escape(notice) + "</p>" : "",
      desktopCta ? '<p class="structure-length-desktop">' + desktopCta + "</p>" : "",
      footnote && tone === "ok" ? '<small class="structure-length-footnote">CPLfold: ' + escape(footnote) + ".</small>" : "",
      "</div>"
    ].join("");
  }

  // "About this method ▸": the long explanations, one fold per method;
  // length is the prepared sequence's, for the local command.
  function renderStructureAbout(structure, cplfold, guidedConstraintMode, manualConstraintMode, length) {
    const allowPseudoknot = cplfold && globalThis.Hyb2CplfoldSettings.formTopology(structure);
    const guided = structure.cplfoldEvidence === "hyb-blocks";
    const cofold = cplfold && structure.cplfoldMode === "cofold";
    if (allowPseudoknot === null) return '<p class="card-note">Choose a structure topology before folding or downloading local inputs.</p>';
    let localRun = "";
    if (cplfold) {
      try {
        localRun = 'Run <code>' + escape(cplfoldLocalCommand(structure, guided, length)) + '</code> locally.';
      } catch (error) {
        localRun = escape(error.message);
      }
    }
    const status = cofold
      ? '<div class="fold-status fold-status-cplfold"><strong>CPLcofold · two RNA molecules</strong><p>Nested candidates use Turner cofold energies at 37 °C. Optional pseudoknot search uses experimental Turner/' + escape(cplfoldCatalog(structure).models.map(option => option.value).sort().join(" or ")) + ' ranking scores, not validated binding free energies. In guided mode, the two arms of a read can map to the same strand or to different strands.</p></div>'
      : cplfold
      ? '<div class="fold-status fold-status-cplfold"><strong>Pure-Python CPLfold mode</strong><p>' + (allowPseudoknot ? "LinearFold generates phase-1 candidates; a second constrained phase searches for crossing base pairs, and CPLfold/HotKnots energy models rank nested and pseudoknotted structures." : "LinearFold generates phase-1 secondary-structure candidates and skips the constrained Phase 2 pseudoknot search; Turner 2004 energies rank the candidates.") + " The computation runs in a dedicated Pyodide worker.</p></div>"
      : guidedConstraintMode
      ? '<div class="fold-status fold-status-evidence"><strong>COMRADES(ViennaRNA)</strong><p>Each eligible HYB row supplies RNAduplex pairs between its arms. Base-pair frequencies are merged into ranked stems with weak ends trimmed, fitted greedily as hard constraints, then optionally re-fitted in seeded random orders.</p></div>'
      : manualConstraintMode
      ? '<div class="fold-status fold-status-constraints"><strong>Manual hard-pair mode</strong><p>ViennaRNA will enforce the pairs you enter before calculating the MFE. HYB2 Web Lite does not infer these pairs from HYB or RNAcofold evidence.</p></div>'
      : structure.cplfoldMode === "cofold"
      ? '<div class="fold-status fold-status-mfe"><strong>RNAcofold · two RNA strands</strong><p>ViennaRNA RNAcofold folds strands A and B together, as <code>RNAcofold --noconv --noPS</code> does: the minimum-free-energy structure of the dimer, with pairs within and between the strands. It runs in a dedicated WebAssembly worker.</p></div>'
      : '<div class="fold-status fold-status-mfe"><strong>ViennaRNA MFE</strong><p>Folds the sequence alone, without base-pair constraints, in the deployed ViennaRNA WebAssembly engine in a dedicated worker.</p></div>';
    const scope = cplfold
      ? '<p>The browser runs pure-Python CPLfold without Numba JIT: ' + escape(cplfoldLimitSentence(cplfoldCapacity(structure))) + '. The capacity test estimates a session-specific recommendation; a 500 nt hard safety ceiling remains. The selected read-support kernel sets the folding bonus. For longer or Numba-accelerated runs, Download local inputs exports the prepared FASTA and the sparse <code>cplfold-bonus-matrix.tsv</code>. ' + localRun + ' CPLfold\'s own code is GPL-3.0-or-later; its LinearFold-derived parser keeps LinearFold\'s terms (see the repository\'s third-party notices).</p><p class="cplfold-runtime-note">CPLfold uses its bundled 37 °C Vienna-mode and pseudoknot energy tables; the ViennaRNA temperature control does not apply. First use loads about 15 MB of same-origin Pyodide and NumPy assets. Results and candidates remain in this tab.</p>' + renderCplfoldLocalCta(guided)
      : guidedConstraintMode
      ? "<p>HYB2 COMRADES variant: RNAduplex supplies the evidence; ViennaRNA fits the final structure with ranked F-stem constraints and seeded random orders. Scoring and evidence colouring are unchanged. Original COMRADES used RNAcofold evidence. Pseudoknotted hard constraints are outside ViennaRNA dot-bracket output. COMRADES(mfold) runs in HYB2 Desktop.</p>"
      : "<p>Sequence only folds without HYB evidence, as the control for the guided folds. To use the HYB chimeras, set Evidence to Guided by HYB chimeras: CPLfold or CPLcofold, with COMRADES and IRIS for comparison.</p>";
    return [
      '<details class="structure-about" data-open-key="structure-about"' + openAttr("structure-about") + ">",
      "<summary>About this method</summary>",
      '<p class="card-note legacy-workflow-note">Each Folding workflow preset sets Evidence, Regions and Algorithm. One region folds with CPLfold; two regions of one RNA, two RNAs and homodimer (the same region twice, HYB rows with overlap score ≥ 5) fold with CPLcofold. Choose COMRADES as the Algorithm afterwards to compare on the same regions. CPLcofold and RNAcofold fold two regions as two strands, with no reference sequence or spacer between them; COMRADES joins them with the original 100 nt spacer.</p>',
      status,
      '<div class="structure-about-scope">' + scope + "</div>",
      "</details>"
    ].join("");
  }

  // part "method": the evidence; part "options": topology and the advanced numbers.
  function renderIrisRecovery(diagnostics) {
    const c = diagnostics.counts, region = diagnostics.suggestion;
    return '<p class="card-note">HYB evidence: ' + format(c.total) + ' loaded; ' + format(c.sameRna) + ' with both arms on this RNA; ' + format(c.forward) + ' with forward coordinates; ' + format(c.contained) + ' fully inside this region.</p>' +
      (region ? '<button class="button button-secondary" type="button" data-feature-action="use-iris-evidence-region">Use nearby HYB-supported region ' + escape(region.rna + ':' + region.start + '-' + region.end) + '</button><p class="card-note">Changes the interval only. Review it, then run IRIS. Having HYB evidence does not guarantee enough candidate structures for an ensemble.</p>' : '<p class="card-note">Choose another RNA or dataset containing a complete arm pair within 300 nt. Two separated regions are not supported by browser IRIS.</p>');
  }

  function rangeAttributes([min, max]) {
    return 'min="' + attribute(min) + '" max="' + attribute(max) + '"';
  }

  function numberBounds([min, max], step) {
    return { min, max, step };
  }

  function inRange([min, max]) {
    return option => Number(option.value) >= min && Number(option.value) <= max;
  }

  function numericPresets(defaultValue, range, labels) {
    return Object.entries({ ...labels, [defaultValue]: "browser default" })
      .map(([value, label]) => ({ value, label: value + " · " + label })).filter(inRange(range));
  }

  function renderIrisSetup(structure) {
    const {ranges, defaults} = globalThis.Hyb2EngineParameters.iris;
    // Like the native picker, show hundredths, below the exclusive upper bound.
    const [lower, upper] = ranges.fraction;
    const fraction = numberBounds([lower, (Math.ceil(upper * 100) - 1) / 100], 0.05);
    return '<div class="control-grid">' +
      renderTextControl("Ensemble size K", "irisK", structure.irisK || defaults.K, defaults.K, "structure-control", "number", numberBounds(ranges.K, 1)) +
      renderTextControl("Candidate count C", "irisC", structure.irisC || defaults.C, defaults.C, "structure-control", "number", numberBounds([Math.max(ranges.C[0], Number(structure.irisK) || defaults.K), ranges.C[1]], 1)) +
      renderTextControl("Support quantile", "irisFraction", structure.irisFraction ?? defaults.fraction, defaults.fraction, "structure-control", "number", fraction) +
      renderTextControl("Stem lengths", "irisKRange", structure.irisKRange || defaults.kRange, defaults.kRange, "structure-control") +
      '</div><p class="card-note">K selects ' + ranges.K.join('–') + ' representative structures. C retains up to ' + ranges.C[1] + ' candidates; higher values increase work. All compatible single- and double-stem constraints are considered within the browser limits.</p>';
  }

  function renderIrisEnsemble(result) {
    return '<div class="structure-constraint-summary"><strong>IRIS weighted ensemble</strong><span>Select a member to update every structure view. Weights describe the fitted mixture, not confidence.</span></div>' +
      '<div class="iris-ensemble-scroll"><table class="iris-ensemble-table"><thead><tr><th scope="col" class="num">Member</th><th scope="col" class="num">Weight</th><th scope="col" class="num">Energy (kcal/mol)</th><th scope="col">View</th></tr></thead><tbody>' +
      (result.candidates || []).map(function(c,i) {return '<tr><td class="num">'+(i+1)+'</td><td class="num">'+formatFixed(Number(c.weight*100),1)+'%</td><td class="num">'+formatFixed(Number(c.energy),2)+'</td><td><button class="button button-secondary" data-feature-action="select-iris-candidate" data-candidate-index="'+i+'" aria-pressed="'+(i===result.selectedCandidate)+'">'+(i===result.selectedCandidate?'Selected':'View member '+(i+1))+'</button></td></tr>';}).join('') +
      '</tbody></table></div><p class="card-note">Ensemble mean energy: '+formatFixed(Number(result.ensemble.meanEnergy),2)+' kcal/mol · '+format(result.ensemble.candidateCount)+' candidates · '+countLabel(result.ensemble.testedEnsembles,"ensemble")+' tested</p>';
  }

  function cplfoldKernelOption(kernel) {
    return globalThis.Hyb2SupportKernels.options.find(option => option.value === kernel);
  }

  function cplfoldCatalog(structure) {
    return globalThis.Hyb2EngineParameters[structure && structure.cplfoldMode === "cofold" ? "cplcofold" : "cplfold"];
  }

  function renderCplfoldSetup(structure, sequenceInfo, part) {
    const guided = structure.cplfoldEvidence === "hyb-blocks";
    const allowPseudoknot = globalThis.Hyb2CplfoldSettings.formTopology(structure);
    const assembly = sequenceInfo.assembly;
    if (part === "method") {
      return [
        '<section class="guided-fold-controls cplfold-controls" aria-label="CPLfold setup">',
        // CPLfold and CPLcofold are always guided: a sequence-only fold is ViennaRNA's
        guided ? '<p class="card-note"><strong>Read support (B_ij):</strong> ' + escape(cplfoldReadSupportNote()) + "</p>" : "",
        guided ? '<div class="guided-input-summary' + (assembly && assembly.eligibleRecordCount ? "" : " is-empty") + '"><strong>' + format(assembly ? assembly.eligibleRecordCount : 0) + ' eligible HYB row' + (assembly && assembly.eligibleRecordCount === 1 ? "" : "s") + '</strong><span>overlap_score and collapsed raw-read count are not weights · ' + (structure.cplfoldMode === "cofold" ? "two RNA regions; each read arm maps to one strand" : "single reference region") + '</span></div>' : "",
        guided ? renderEvidenceDatasets(structure, sequenceInfo) : "",
        guided && structure.cplfoldMode === "cofold" && structure.workflow === "homodimer" && structure.homodimerOnly ? '<p class="card-note">Homodimer filter active: only HYB rows marked as homodimers (overlap score ≥ 5) contribute. Choose another workflow or Custom to include all eligible rows.</p>' : "",
        "</section>"
      ].join("");
    }
    const { ranges, defaults, models, defaultModel } = cplfoldCatalog(structure);
    const model = String(structure.cplfoldEnergyModel || defaultModel).toUpperCase();
    const validModel = models.some(option => option.value === model);
    return [
      renderCplfoldTopologyControl(allowPseudoknot),
      '<details class="structure-advanced" data-open-key="cplfold-advanced"' + openAttr("cplfold-advanced") + '>',
      '<summary>Advanced settings <span class="structure-advanced-values">' + escape(cplfoldAdvancedSummary(structure)) + '</span></summary>',
      '<p class="card-note">Defaults suit most RNAs. Evidence alpha sets how strongly HYB evidence pulls bases together (0 = energy only); beam and phase-1 candidates trade speed for a broader search; the energy window keeps candidates within that many kcal/mol of the best.</p>',
      '<div class="control-grid">',
      renderSelectControl("Beam size", "cplfoldBeam", String(structure.cplfoldBeam ?? defaults.beamSize),
        numericPresets(defaults.beamSize, ranges.beamSize, { 20: "fastest", 100: "faster" }), "structure-control"),
      renderSelectControl("Phase-1 candidates", "cplfoldMaxPhase1", String(structure.cplfoldMaxPhase1 ?? defaults.maxPhase1),
        numericPresets(defaults.maxPhase1, ranges.maxPhase1, { 1: "quickest", 5: "broader search" }), "structure-control"),
      "</div>",
      '<div class="control-grid">' + renderTextControl("Energy window", "cplfoldEnergyDelta", structure.cplfoldEnergyDelta ?? defaults.energyDelta, defaults.energyDelta, "structure-control", "number", numberBounds(ranges.energyDelta, 0.5)) + renderSelectControl("Energy model", "cplfoldEnergyModel", validModel ? model : "", validModel ? models : [{value: "", label: "Choose a supported model", disabled: true}, ...models], "structure-control") + "</div>",
      '<div class="control-grid">' + renderTextControl("Evidence alpha", "cplfoldAlpha", structure.cplfoldAlpha ?? defaults.alpha, defaults.alpha, "structure-control", "number", numberBounds(ranges.alpha, 0.05)) + renderTextControl("Pseudoknot beta", "cplfoldBeta", structure.cplfoldBeta ?? defaults.beta, defaults.beta, "structure-control", "number", numberBounds(ranges.beta, 0.05)) + "</div>",
      '</details>'
    ].join("");
  }

  // Saved results name their kernel; the catalog gives its result label and
  // transform. A retired kernel no longer in the catalog is listed here.
  const LEGACY_KERNELS = Object.freeze({ rnacofold: { resultLabel: "RNAcofold pairs", bonus: "log1p_hyb_bonus" } });

  function cplfoldResultKernel(kernel) {
    return cplfoldKernelOption(kernel) || (Object.hasOwn(LEGACY_KERNELS, kernel) ? LEGACY_KERNELS[kernel] : null);
  }

  function cplfoldKernelLabel(kernel) {
    const option = cplfoldResultKernel(kernel || "gaussian"); // historical results omitted the Gaussian kernel
    return option ? option.resultLabel : kernel;
  }

  function cplfoldBonusKind(evidence) {
    if (evidence?.source !== "hyb-block-intervals") return "none";
    if (Number.isFinite(evidence.saturatingQ)) return "saturating_hyb_bonus";
    return cplfoldResultKernel(evidence.supportKernel || "gaussian")?.bonus || "hyb_bonus";
  }

  function cplfoldBonusLabel(evidence, pairDetail) {
    const kind = cplfoldBonusKind(evidence);
    if (kind === "saturating_hyb_bonus") return pairDetail ? "saturating pair bonus" : "saturating bonus";
    return kind === "log1p_hyb_bonus" ? "log1p bonus" : "HYB bonus";
  }

  // What CPLfold and CPLcofold add to B_ij: always the catalog's kernel, the
  // RNAduplex pairs between read arms, without arm-internal pairing.
  function cplfoldReadSupportNote() {
    return "RNAduplex pairs between the two arms of each read at 37 °C, with no arm-internal pairing. Each observed pair contributes once per eligible HYB row." +
      " The raw count C for each pair gives the saturating bonus B = 3.6 C / (C + q), where q is the count at half the maximum bonus. Each endpoint of a predicted pair adds min(C, " + window.Hyb2Comrades.scoreCapLabel() + ") to the COMRADES score. The cap does not affect the bonus or drawing colours.";
  }

  // The one way the page states the browser CPLfold limit.
  function cplfoldLimitSentence(capacity) {
    return format(capacity.baselineLength) + " nt before the capacity test, up to " + format(capacity.hardCeiling) + " nt after it";
  }

  // "beam 200 · 1 candidate · ±5 kcal/mol · DP09 · alpha 0.5 · beta 0 · defaults"
  function cplfoldAdvancedSummary(structure) {
    const { defaults: d, defaultModel } = cplfoldCatalog(structure);
    const values = {
      beam: structure.cplfoldBeam ?? d.beamSize, phase1: structure.cplfoldMaxPhase1 ?? d.maxPhase1,
      delta: structure.cplfoldEnergyDelta ?? d.energyDelta, model: structure.cplfoldEnergyModel || defaultModel,
      alpha: structure.cplfoldAlpha ?? d.alpha, beta: structure.cplfoldBeta ?? d.beta
    };
    const defaults = Number(values.beam) === d.beamSize && Number(values.phase1) === d.maxPhase1 && Number(values.delta) === d.energyDelta &&
      values.model === defaultModel && Number(values.alpha) === globalThis.Hyb2EngineParameters.cplfold.defaults.alpha && Number(values.beta) === d.beta;
    return "beam " + values.beam + " · " + values.phase1 + (Number(values.phase1) === 1 ? " candidate" : " candidates") + " · ±" + values.delta + " kcal/mol · " + values.model +
      " · alpha " + values.alpha + " · beta " + values.beta + (defaults ? " · defaults" : " · changed");
  }

  function renderCplfoldTopologyControl(allowPseudoknot) {
    const options = [
      {
        value: "true",
        title: "Allow pseudoknots",
        description: "Run Phase 2 to search for crossing base pairs.",
        selected: allowPseudoknot
      },
      {
        value: "false",
        title: "Secondary structure only",
        description: "Run Phase 1 candidates and skip pseudoknot search.",
        selected: allowPseudoknot === false
      }
    ];
    return '<fieldset class="cplfold-topology-control" aria-describedby="cplfold-topology-help"><legend>Structure topology</legend><div class="cplfold-topology-options" role="radiogroup" aria-label="CPLfold pseudoknot mode">' + options.map(function (option) {
      return '<label class="cplfold-topology-option' + (option.selected ? ' is-selected' : '') + '"><input type="radio" name="cplfold-topology" value="' + option.value + '" data-feature="structure-control" data-key="cplfoldAllowPseudoknot"' + (option.selected ? " checked" : "") + '><span><strong>' + option.title + '</strong><small>' + option.description + '</small></span></label>';
    }).join("") + '</div><p id="cplfold-topology-help" class="cplfold-topology-help">CPLfold is the browser engine that can search crossing pairs. ViennaRNA remains pseudoknot-free.</p></fieldset>';
  }

  function cplfoldLocalCommand(structure, guided, length) {
    return globalThis.Hyb2CplfoldSettings.localCommand(structure, guided, length);
  }

  function formatCplfoldCommand(command) {
    const tokens = String(command || "").trim().split(/\s+/).filter(Boolean);
    if (!tokens.length) {
      return "";
    }

    const lines = [tokens.shift()];
    while (tokens.length) {
      const option = tokens.shift();
      const value = tokens.length && tokens[0].indexOf("-") !== 0 ? tokens.shift() : "";
      lines.push("  " + option + (value ? " " + value : ""));
    }
    return lines.join(" \\\n");
  }

  function renderCplfoldLocalCta(guided) {
    return [
      '<div class="cplfold-local-cta">',
      '<div><strong>Run longer sequences locally</strong><span>' + (guided ? "Download the prepared FASTA and bonus matrix, then run bin/cplfold on your own machine." : "Download the prepared FASTA, then run bin/cplfold on your own machine.") + '</span></div>',
      '<a class="button button-secondary" href="./local-cplfold.html" target="_blank" rel="noopener">Open local run guide</a>',
      "</div>"
    ].join("");
  }

  // part "sequence": the second region of a paired layout; part "options":
  // stem constraints and the randomised ensemble.
  function renderGuidedStructureSetup(structure, rnas, sequenceInfo, part) {
    const paired = structure.evidenceLayout === "paired";
    const assembly = sequenceInfo.assembly;
    const { ranges, defaults } = globalThis.Hyb2EngineParameters.comrades;
    const { randomFoldCount = defaults.randomFoldCount, constraintLimit = defaults.constraintLimit } = structure;
    if (part === "sequence") {
      return [
        '<section class="guided-fold-controls" aria-label="HYB-guided reference layout">',
        // Two regions (the Regions step): joined by the original spacer
        paired ? [
          renderSelectControl("Region 2 RNA", "secondRna", structure.secondRna, rnas.map(function (rna) { return { value: rna, label: rna }; }), "structure-control"),
          '<div class="control-grid">' + renderTextControl("Region 2 start", "secondStart", structure.secondStart, "Start", "structure-control", "number", { min: 1, step: 1 }) + renderTextControl("Region 2 end", "secondEnd", structure.secondEnd, "End", "structure-control", "number", { min: 1, step: 1 }) + "</div>",
          '<p class="card-note">COMRADES joins region 1 and region 2 with the original 100 nt spacer and folds them as one sequence.</p>',
          '<label class="structure-check"><input type="checkbox" data-feature="structure-control" data-key="homodimerOnly"' + (structure.homodimerOnly ? " checked" : "") + '><span>Use only the original homodimer proxy (same RNA and HYB overlap score ≥ 5)</span></label>'
        ].join("") : "",
        renderEvidenceDatasets(structure, sequenceInfo),
        assembly ? '<div class="guided-input-summary' + (assembly.eligibleRecordCount ? "" : " is-empty") + '"><strong>' + format(assembly.eligibleRecordCount) + ' eligible HYB row' + (assembly.eligibleRecordCount === 1 ? "" : "s") + '</strong><span>from ' + format(assembly.inputRecordCount) + " loaded rows · " + format(assembly.skipped.antisense) + " antisense · " + format(assembly.skipped.outsideSelectedRegions) + " outside layout" + (assembly.homodimerOnly ? " · homodimer filter active" : "") + "</span></div>" : "",
        "</section>"
      ].join("");
    }
    return [
      '<section class="guided-fold-controls" aria-label="HYB-guided folding options">',
      '<div class="control-grid">' + renderSelectControl("Folding program", "foldProgram", structure.foldProgram === "mfold" ? "mfold" : "viennarna", [
        { value: "viennarna", label: "ViennaRNA · in this browser" },
        { value: "mfold", label: "mfold 3.6 · HYB2 Desktop" }
      ], "structure-control") + "</div>",
      structure.foldProgram === "mfold" ? '<p class="card-note structure-mfold-note">mfold 3.6 cannot run in a browser. It applies the ranked stems as forced base pairs (the hybrid-ss-min of OligoArrayAux ignores them) at 37 °C with minimum loop 3. Run COMRADES(mfold) in HYB2 Desktop (Structure › COMRADES settings › Folding program › mfold 3.6). Install mfold with <code>conda create -n mfold -c conda-forge -c bioconda mfold</code>. Choose ViennaRNA to fold here.</p>' : "",
      '<div class="control-grid"><label class="control-field"><span>Ranked stem constraints</span><input type="number" ' + rangeAttributes(ranges.constraintLimit) + ' step="1" value="' + attribute(constraintLimit) + '" data-feature="structure-control" data-key="constraintLimit"><small>Default: ' + format(defaults.constraintLimit) + '</small></label>',
      renderSelectControl("Randomised folds", "randomFoldCount", String(randomFoldCount),
        Object.entries({ [defaults.randomFoldCount]: "default", 0: "ranked fold only", 10: "quick ensemble", 100: "extended ensemble", 1000: "original cluster scale" })
          .map(([value, label]) => ({ value, label: format(Number(value)) + " · " + label })).filter(inRange(ranges.randomFoldCount)), "structure-control") + "</div>",
      randomFoldCount > 0 ? '<label class="control-field"><span>Randomisation seed</span><input type="text" name="randomSeed" maxlength="128" spellcheck="false" autocomplete="off" autocapitalize="off" value="' + attribute(structure.randomSeed || "HYB2-Web") + '" data-feature="structure-control" data-key="randomSeed"><small>Seeded Fisher–Yates ordering makes the browser ensemble reproducible.</small></label>' : "",
      randomFoldCount > 100 ? '<label class="structure-large-consent"><input type="checkbox" data-feature="structure-control" data-key="allowLargeEnsemble"' + (structure.allowLargeEnsemble ? " checked" : "") + '><span>Run anyway: 1,000 serial browser folds may take a long time; Cancel stops the worker at once.</span></label>' : "",
      "</section>"
    ].join("");
  }

  function renderStructureProgress(structure) {
    const progress = Math.max(0, Math.min(100, Number(structure.progress) || 0));
    const cplfold = structure.engine === "cplfold";
    const capacity = structure.operation === "capacity";
    const bonusMatrixExport = structure.operation === "bonus-matrix";
    return [
      '<div class="structure-progress" role="status" aria-live="polite">',
      '<div><strong>' + (capacity ? "Measuring browser capacity…" : (bonusMatrixExport ? "Preparing local inputs…" : "Predicting locally…")) + '</strong><span>' + escape(structure.message || (capacity ? "Preparing the local CPLfold capacity test…" : (bonusMatrixExport ? "Preparing the CPLfold bonus matrix…" : (cplfold ? "Preparing CPLfold calculation…" : "Preparing ViennaRNA MFE calculation…")))) + "</span></div>",
      '<div class="progress-bar" role="progressbar" aria-label="' + (capacity ? "CPLfold browser capacity test" : (bonusMatrixExport ? "CPLfold local input export" : (cplfold ? "CPLfold" : "ViennaRNA") + ' structure prediction')) + ' progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="' + progress + '"><span style="width:' + progress + '%"></span></div>',
      "</div>"
    ].join("");
  }

  // "Preview sequence ▸" in the Sequence column: the prepared sequence and
  // its pre-run copy and downloads.
  function renderStructurePreparation(sequenceInfo, structure) {
    if (!sequenceInfo.sequence) {
      return '<div class="structure-placeholder"><span class="placeholder-label">Waiting for a sequence</span><p>Reference regions require a mapped FASTA. A HYB sequence can be selected from a record, or you can paste A, C, G and U directly.</p></div>';
    }

    // An invalid sequence (unsupported characters, several records, too
    // short) cannot be copied or exported as fold input.
    const off = sequenceInfo.invalidSequence ? " disabled" : "";
    return [
      sequenceInfo.note ? '<p class="card-note structure-sequence-note" role="note">' + escape(sequenceInfo.note) + "</p>" : "",
      '<details class="structure-preview" data-open-key="structure-preview"' + openAttr("structure-preview") + ">",
      "<summary>Preview sequence" + (sequenceInfo.label ? ' <span class="structure-preview-label">' + escape(truncate(displaySequenceLabel(sequenceInfo.label), 48)) + "</span>" : "") + "</summary>",
      sequenceInfo.assembly ? renderAssemblyPreview(sequenceInfo.assembly, structure) : '<p class="card-note">No HYB evidence in this input.</p>',
      sequenceInfo.cutpoint ? '<p class="card-note">RNA A: 1–' + format(sequenceInfo.cutpoint) + ' · RNA B: ' + format(sequenceInfo.cutpoint + 1) + '–' + format(sequenceInfo.sequence.length) + ' · chain break after A (coordinates exclude &amp;).</p>' : "",
      renderAlignedSequence(sequenceInfo.sequence, null, null, "structure-sequence", sequenceInfo.cutpoint),
      '<div class="sequence-actions"><button class="button button-secondary" type="button" data-feature-action="copy-structure-sequence"' + off + '>Copy sequence</button><button class="button button-secondary" type="button" data-feature-action="structure-download-fasta"' + off + '>Download FASTA</button>' +
        (structure && structure.engine === "cplfold" ? '<button class="button button-secondary" type="button" data-feature-action="download-local-cplfold-input"' + LOCAL_INPUT_ATTRS + off + ">Download local inputs</button>" : "") + "</div>",
      off ? '<p class="card-note structure-sequence-disabled" role="note">Copy sequence and Download FASTA are off until the sequence is fixed. ' + escape(sequenceInfo.error) + "</p>" : "",
      "</details>"
    ].join("");
  }

  const LOCAL_INPUT_ATTRS = ' aria-label="Download local CPLfold inputs" title="Download the prepared FASTA and the HYB bonus matrix for local folding"';

  // K2 export menu in the page heading, shown once a result exists; items
  // are [attributes, label] grouped under a heading.
  function renderStructureExportMenu(result) {
    const cplfold = isCplfoldResult(result);
    const guided = result.constraintMode === "hyb-guided";
    const cplfoldHasEvidence = cplfold && result.evidence && result.evidence.source === "hyb-block-intervals";
    const groups = [
      ["Structure", [
        ['data-feature-action="download-structure-dot-bracket"', "Download DBN"],
        ['data-feature-action="download-structure-ct"', "Download CT"],
        ['data-feature-action="download-structure-pairs"', "Download base pairs"],
        ['data-feature-action="download-structure-svg"', "Download SVG"],
        ['data-feature-action="download-structure-png"', "Download PNG"],
        ['data-feature-action="download-structure-varna"', "Download VARNA command"]
      ]],
      cplfold ? ["CPLfold", [
        ['data-feature-action="download-cplfold-candidates"', "Download candidates"],
        cplfoldHasEvidence ? ['data-feature-action="download-cplfold-evidence"', "Download bonus matrix"] : null,
        cplfoldHasEvidence && result.evidence.cij ? ['data-feature-action="download-cplfold-cij"', "Download input Cij"] : null,
        ['data-feature-action="download-local-cplfold-input"' + LOCAL_INPUT_ATTRS, "Download local inputs"]
      ]] : null,
      result.engine === "IRIS" ? ["IRIS", [['data-feature-action="download-iris-ensemble"', "Download weighted ensemble"]]] : null,
      guided ? ["COMRADES", [
        result.evidence && Array.isArray(result.evidence.scoredEvidencePairs) ? ['data-feature-action="download-structure-scored-evidence"', "Download all scored evidence pairs"] : null,
        ['data-feature-action="download-structure-evidence"', "Download constraint shortlist"],
        ['data-feature-action="download-structure-constraints"', "Download constraints"],
        ['data-feature-action="download-structure-ensemble"', "Download ensemble"]
      ]] : null,
      ["Report", [
        ['data-feature-action="download-structure-report"', "Download report"]
      ]]
    ];
    return '<details class="export-menu structure-export-menu"><summary class="button button-secondary">Export</summary><div class="export-menu-list" role="menu">' +
      groups.filter(Boolean).map(function (group) {
        return '<span class="export-menu-heading" role="presentation">' + group[0] + "</span>" + group[1].filter(Boolean).map(function (item) {
          return '<button class="export-menu-item" type="button" role="menuitem" ' + item[0] + ">" + item[1] + "</button>";
        }).join("");
      }).join("") + "</div></details>";
  }

  function renderAssemblyPreview(assembly, structure) {
    let use = "";
    if (structure.engine === "iris") {
      use = "IRIS will redistribute arm support with a Gaussian before fitting an ensemble.";
    } else if (structure.engine === "cplfold" && structure.cplfoldEvidence === "hyb-blocks") {
      use = (structure.cplfoldMode === "cofold" ? "CPLcofold" : "CPLfold") + " will build its bonus matrix from RNAduplex pairs between read arms, with no arm-internal pairing.";
    } else if (structure.engine !== "cplfold" && structure.constraintMode === "hyb-guided") {
      use = "HYB2's COMRADES variant will use RNAduplex pairs between read arms to rank stem constraints.";
    }
    const evidence = !use ? "No HYB evidence in this input." : assembly.eligibleRecordCount
      ? countLabel(assembly.eligibleRecordCount, "eligible HYB row") + ". " + use
      : "No eligible HYB rows in the selected region layout.";
    return [
      '<section class="assembly-preview"><span class="drawer-kicker">Prepared reference layout</span><div class="assembly-segments">',
      (assembly.segments || []).map(function (segment) {
        return '<span><strong>' + escape(segment.rna) + "</strong> " + range(segment.referenceStart, segment.referenceEnd) + " → prepared " + range(segment.preparedStart, segment.preparedEnd) + "</span>";
      }).join(assembly.linker ? '<span class="assembly-linker">100 nt A/U spacer</span>' : ""),
      '</div><p>' + escape(evidence) + "</p></section>"
    ].join("");
  }

  // ③ Result, full width: diagram on the left, summary on the right (one
  // column below 1200 px, diagram first), then sequence/dot-bracket.
  function renderStructureResult(result, selectedNucleotide, viewMode, editing, sequenceInfo) {
    const pairs = result.pairs || [];
    const cplfold = isCplfoldResult(result);
    const rawCounts = cplfold && result.comradesPairCounts;
    const allowPseudoknot = resultAllowsPseudoknot(result);
    const constraintCount = Math.max(0, Number(result.constraintCount) || 0);
    const manualConstrained = result.constraintMode === "hard-base-pairs" && constraintCount > 0;
    const guided = result.constraintMode === "hyb-guided";
    const requestedPairs = new Set((result.constraints || []).map(function (pair) {
      return pair.left + ":" + pair.right;
    }));
    const activeView = result.cutpoint ? (viewMode === "matrix" ? "matrix" : "arc") : structureViewMode(viewMode);
    const inspectorInstruction = activeView === "folded"
      ? "Drag the molecule to adjust the layout; scroll or pinch to zoom and pan."
      : (result.sequence.length <= 700
        ? "Select a nucleotide marker to inspect it."
        : "Select a point along the sequence baseline, or focus it and use the arrow keys, to inspect a nucleotide.");
    const candidateCount = (result.candidates || []).length;
    const modeNote = result.engine === "IRIS" ? renderIrisEnsemble(result) : cplfold
      ? '<div class="structure-constraint-summary structure-cplfold-summary"><strong>' + escape(allowPseudoknot ? (result.topology === "pseudoknotted" ? "Pseudoknot candidate" : "Nested candidate") : "Pseudoknot search disabled") + '</strong><span>' + (allowPseudoknot ? escape(result.engine) + " ranked " + countLabel(candidateCount, "unique candidate") + ". Parentheses show phase-1 pairs; square brackets show the crossing phase-2 layer." : escape(result.engine) + " ranked " + countLabel(candidateCount, "phase-1 secondary-structure candidate") + ". No crossing Phase 2 layer was generated. Only Phase 1 secondary structures are ranked; beta is ignored.") + "</span></div>"
      : guided
      ? '<div class="structure-constraint-summary structure-evidence-summary"><strong>HYB-evidence-selected structure</strong><span>The selected ensemble member maximises the recorded COMRADES support score. Supported arcs are coloured by ' + escape(window.Hyb2Comrades.evidenceModel(result)) + ' evidence; fitted hard-pair arcs remain thicker.</span></div>'
      : (manualConstrained ? '<div class="structure-constraint-summary"><strong>Manual hard-pair result</strong><span>ViennaRNA enforced ' + format(constraintCount) + " user-entered pair" + (constraintCount === 1 ? "" : "s") + ". These pairs were not generated from HYB interaction evidence.</span></div>" : "");
    return [
      '<section class="structure-result-panel data-card" aria-labelledby="structure-result-heading">',
      '<div class="card-title-row structure-result-title"><h2 id="structure-result-heading" tabindex="-1">Structure result</h2><span class="card-note">' + escape(displaySequenceLabel(result.label)) + " · " + format(result.sequence.length) + " nt</span></div>",
      renderResultEvidence(result, sequenceInfo),
      result.cutpoint ? '<p class="card-note"><strong>' + (cplfold ? "CPLcofold" : "RNAcofold") + ' · two RNA molecules</strong> · A ' + format(result.cutpoint) + ' nt + B ' + format(result.sequence.length - result.cutpoint) + ' nt. Chain break after position ' + format(result.cutpoint) + '; coordinates exclude &amp;. Arc view shows the separate backbones.</p>' : "",
      result.energyMetadata && result.energyMetadata.energy_kind === "heuristic" ? '<p class="notice notice-warning">Experimental pseudoknot energy (' + escape(result.energyMetadata.energy_model || "Turner/DP") + '). This ranking score is not a validated binding free energy.</p>' : "",
      '<p class="visually-hidden" data-structure-announce aria-live="polite"></p>',
      '<div class="structure-result-grid">',
      '<div class="structure-result-main">' + renderStructureDiagramPanel(result, activeView, cplfold, allowPseudoknot, guided, manualConstrained, inspectorInstruction, editing) + "</div>",
      '<div class="structure-result-side">',
      '<section class="structure-result-summary" aria-label="' + (cplfold ? (allowPseudoknot ? "CPLfold pseudoknot candidate result" : "CPLfold pseudoknot-free result") : result.engine === "IRIS" ? "IRIS ensemble member result" : "ViennaRNA secondary-structure result") + '">',
      '<div class="structure-metric"><span>' + (result.engine === "IRIS" || cplfold ? "Energy" : "MFE") + '</span><strong>' + formatEnergy(result.energy) + '</strong><small>kcal/mol' + (cplfold ? " · " + escape(result.energyMetadata && result.energyMetadata.energy_model || (allowPseudoknot ? result.parameters && result.parameters.energyModel || "DP09" : "Turner 2004")) : "") + '</small></div>',
      '<div class="structure-metric"><span>Base pairs</span><strong>' + format(pairs.length) + "</strong><small>" + (cplfold ? escape(result.topology || "nested") + " topology" : "non-crossing pairs") + "</small></div>",
      '<div class="structure-metric"><span>Unpaired bases</span><strong>' + format(result.unpaired) + "</strong><small>of " + format(result.sequence.length) + " nt</small></div>",
      cplfold
        ? '<div class="structure-metric"><span>Candidate</span><strong>#' + format((Number(result.selectedCandidate) || 0) + 1) + '</strong><small>' + escape(result.structureType === "pseudoknot" && allowPseudoknot ? "phase 1 + crossing phase 2" : (allowPseudoknot ? "phase 1 nested" : "phase 1 secondary")) + '</small></div>'
        : '<div class="structure-metric"><span>Constraint mode</span><strong>' + (result.engine === "IRIS" ? "IRIS ensemble" : guided ? "HYB-guided" : (manualConstrained ? "Manual hard" : "None")) + "</strong><small>" + format(constraintCount) + " enforced pair" + (constraintCount === 1 ? "" : "s") + "</small></div>",
      guided || rawCounts ? '<div class="structure-metric"><span>COMRADES score</span><strong>' + format(result.comradesScore) + '</strong><small>' + (rawCounts ? window.Hyb2Comrades.pairCountSource(result) + " counts" : format(result.matchedEvidencePairs || 0) + " supported structure pairs") + (rawCounts || result.evidence?.scoringVersion === "all-pairs-capped-v1" ? " · up to " + window.Hyb2Comrades.scoreCapLabel() + " per paired endpoint" : " · scoring version not recorded") + "</small></div>" : "",
      cplfold && Number(result.effectiveEnergy) !== Number(result.energy) ? '<div class="structure-metric"><span>Effective energy</span><strong>' + formatEnergy(result.effectiveEnergy) + '</strong><small>kcal/mol · beta-adjusted rank</small></div>' : "",
      '<div class="structure-metric"><span>Elapsed</span><strong>' + format(result.elapsedMs) + " ms</strong><small>" + (cplfold ? (Number(result.runtimeLoadMs) > 0 ? "runtime load " + format(result.runtimeLoadMs) + " ms · " : "") + (Number.isFinite(Number(result.foldElapsedMs)) && result.foldElapsedMs !== null ? "fold " + format(result.foldElapsedMs) + " ms" : "local fold") : "local worker") + "</small></div>",
      "</section>",
      modeNote,
      cplfold ? renderCplfoldCandidates(result) : "",
      cplfold ? renderCplfoldCij(result) : "",
      renderNucleotideInspector(result, selectedNucleotide, activeView),
      renderStructureComputed(result, cplfold, guided),
      "</div>",
      "</div>",
      '<section class="structure-alignment" aria-label="Sequence and dot-bracket"><div class="structure-alignment-heading"><span class="drawer-kicker">Sequence / dot-bracket</span><button class="button button-secondary button-compact" type="button" data-feature-action="copy-structure-dot-bracket">Copy dot-bracket</button></div>' + renderAlignedSequence(result.sequence, result.dotBracket, selectedNucleotide, "structure-output-code", result.cutpoint) + "</section>",
      '<details class="base-pair-details"><summary>Base-pair list (' + format(pairs.length) + ")</summary>" + (pairs.length ? '<ol class="base-pair-list">' + pairs.slice(0, BASE_PAIR_LIST_LIMIT).map(function (pair, index) {
        const isHardConstraint = requestedPairs.has(pair.left + ":" + pair.right);
        const evidenceLabel = rawCounts ? " · raw count " + format(rawCounts[index]) + " · bonus " + formatEvidence(pair.bonusSupport) :
          (guided || cplfold) && Number(pair.evidenceSupport) > 0 ? " · evidence " + formatEvidence(pair.evidenceSupport) : "";
        const pairLabel = cplfold ? escape(pair.layer || "primary") : (isHardConstraint ? "Hard pair" : "MFE pair");
        return '<li' + (isHardConstraint ? ' class="hard-constraint-pair"' : "") + "><span>" + format(pair.left) + " " + escape(pair.leftBase) + "</span><span>" + escape(pair.type) + "</span><span>" + format(pair.right) + " " + escape(pair.rightBase) + "</span><span>" + pairLabel + evidenceLabel + "</span></li>";
      }).join("") + "</ol>" + (pairs.length > BASE_PAIR_LIST_LIMIT ? '<p class="table-note">Showing the first ' + format(BASE_PAIR_LIST_LIMIT) + " of " + format(pairs.length) + " base pairs. Copy the dot-bracket or use Export for all of them.</p>" : "") : '<p class="empty-inline">The selected predictor did not place any base pairs.</p>') + "</details>",
      "</section>"
    ].join("");
  }

  // E10: sequence with its dot-bracket underneath, 50 a line in groups of
  // 10, each line led by its position; the inspected nucleotide is marked.
  // Without a dot-bracket it is the plain sequence preview.
  // A two-strand result marks its chain break with & after the last base of
  // strand A, on both rows so they stay aligned; positions exclude the &.
  function renderAlignedSequence(sequence, dotBracket, selectedNucleotide, className, cutpoint) {
    const text = String(sequence || "");
    const pairsText = dotBracket ? String(dotBracket) : "";
    const selected = Number(selectedNucleotide);
    const cut = Number(cutpoint) > 0 && Number(cutpoint) < text.length ? Number(cutpoint) : 0;
    const mark = function (line, start) {
      const groups = [];
      for (let index = start; index < Math.min(line.length, start + 50); index += 10) {
        let group = "";
        for (let position = index; position < Math.min(index + 10, start + 50, line.length); position += 1) {
          const character = escape(line.charAt(position));
          group += position + 1 === selected ? "<mark>" + character + "</mark>" : character;
          if (cut && position + 1 === cut) group += '<span class="seq-break" title="Chain break: strand A ends at ' + cut + ', strand B starts at ' + (cut + 1) + '">&amp;</span>';
        }
        groups.push(group);
      }
      return groups.join(" ");
    };
    const lines = [];
    for (let start = 0; start < text.length; start += 50) {
      lines.push('<span class="seq-line"><span class="seq-pos" aria-hidden="true">' + (start + 1) + '</span><span class="seq-text">' + mark(text, start) + "</span></span>");
      if (pairsText) {
        lines.push('<span class="seq-line seq-line-pairs"><span class="seq-pos" aria-hidden="true"></span><span class="seq-text">' + mark(pairsText, start) + "</span></span>");
      }
    }
    return '<code class="' + className + ' sequence-blocks' + (pairsText ? " sequence-aligned" : "") + '" style="--seq-pos-ch:' + String(Math.max(1, text.length)).length + '">' + lines.join("") + "</code>";
  }

  // "How this was computed ▸": the pipeline steps, the bonus matrix, the
  // COMRADES ensemble and stem tables, and the method's scope.
  function renderStructureComputed(result, cplfold, guided) {
    const body = guided ? renderComradesResult(result) : (cplfold ? renderCplfoldStages(result) : "");
    const scope = result.engine === "IRIS" ? result.model + ". " + (result.warnings || []).join(" ") : cplfold
      ? "CPLfold ran in this browser without its compiled core; see About this method in the setup for the limits and the local run."
      : guided
      ? (window.Hyb2Comrades.evidenceModel(result) === "RNAduplex"
        ? "HYB2 COMRADES variant: RNAduplex evidence supplies ranked F-stem constraints and support scores; ViennaRNA fits the final structure. It does not reproduce the original RNAcofold evidence model."
        : "This reproduces the ViennaRNA path after a HYB file: RNAcofold evidence, ranked F-stem constraints, iterative compatibility fitting, seeded randomised folds, COMRADES scoring, and evidence colouring.")
      : result.algorithm === "RNAcofold"
      ? "ViennaRNA RNAcofold fold of strands A and B in a local WebAssembly worker, as RNAcofold --noconv --noPS: the sequence only, no HYB evidence."
      : "ViennaRNA minimum-free-energy fold in a local WebAssembly worker" + (Number(result.constraintCount) > 0 ? ", with the hard pairs you entered." : ", without base-pair constraints.");
    return '<details class="structure-computed" data-open-key="structure-computed"' + openAttr("structure-computed") + "><summary>How this was computed</summary>" + body + '<p class="card-note">' + escape(scope) + "</p></details>";
  }

  function structureViewMode(value) {
    return ["folded", "arc", "radial", "circular", "matrix"].indexOf(value) > -1 ? value : "folded";
  }

  function structureViewCopy(viewMode, cplfold, allowPseudoknot, guided, manualConstrained, algorithm) {
    const descriptions = {
      folded: "The RNA backbone is laid out as a folded molecule: paired bases form stem rungs while unpaired bases open into hairpin and internal loops.",
      arc: cplfold
        ? (allowPseudoknot ? "Arc layers distinguish nested phase-1 pairs from crossing pseudoknot pairs; opacity reflects pair support when enabled." : "The arc diagram shows the pseudoknot-free Phase-1 candidate; opacity reflects pair support when enabled.")
        : (guided ? "Arc colour intensity shows aggregated arm-pair evidence; fitted constraint arcs are thicker." : (manualConstrained ? "Manual hard-pair arcs are thicker and marked in the base-pair list; all other arcs minimise free energy around them." : (algorithm === "RNAcofold" ? "Each arc represents an RNAcofold MFE base pair; A | B marks where strand A ends." : "Each arc represents a ViennaRNA MFE base pair."))),
      radial: "Pairs are drawn from the sequence perimeter toward the centre so long-range contacts and nested depth can be compared at a glance.",
      circular: "The sequence runs around a circular backbone; chords make long-range and crossing contacts easy to scan.",
      matrix: "The symmetric contact matrix places each base pair at its two sequence coordinates; mirrored points preserve the full interaction map."
    };
    return descriptions[structureViewMode(viewMode)];
  }

  function renderStructureDiagramPanel(result, viewMode, cplfold, allowPseudoknot, guided, manualConstrained, inspectorInstruction, editing) {
    const activeView = result.cutpoint ? (viewMode === "matrix" ? "matrix" : "arc") : structureViewMode(viewMode);
    const titles = {
      folded: "Folded RNA structure",
      arc: "Arc diagram",
      radial: "Radial diagram",
      circular: "Circular contact view",
      matrix: "Base-pair matrix"
    };
    const labels = {
      folded: "Folded RNA secondary-structure diagram",
      arc: "RNA secondary-structure arc diagram",
      radial: "RNA secondary-structure radial diagram",
      circular: "RNA secondary-structure circular diagram",
      matrix: "RNA secondary-structure base-pair matrix"
    };
    const options = [
      ["folded", "Folded"],
      ["arc", "Arc"],
      ["radial", "Radial"],
      ["circular", "Circular"],
      ["matrix", "Matrix"]
    ].filter(function (option) { return !result.cutpoint || option[0] === "arc" || option[0] === "matrix"; });
    if (result.cutpoint) editing = false;
    // title and view switch share the first row; the explanation follows
    return '<section class="structure-diagram-panel"><div class="structure-diagram-heading"><div class="structure-diagram-title"><h3>' + (editing ? "Drawing editor" : titles[activeView]) + '</h3></div><div class="structure-view-toolbar"><span class="structure-view-label">View</span><div class="structure-view-options" role="group" aria-label="RNA structure visualization view">' + options.map(function (option) {
      const active = option[0] === activeView && !editing;
      return '<button class="structure-view-option' + (active ? " is-active" : '') + '" type="button" data-feature-action="set-structure-view" data-view-mode="' + option[0] + '" aria-pressed="' + (active ? "true" : "false") + '">' + option[1] + "</button>";
    }).join("") + (window.Hyb2StructureEditor ? '<button class="structure-view-option' + (editing ? " is-active" : "") + '" type="button" data-feature-action="toggle-structure-editor" aria-pressed="' + (editing ? "true" : "false") + '">' + (editing ? "Close editor" : "Edit drawing") + '</button>' : '') + '</div></div><p class="structure-diagram-copy"><span class="method-badge">' + escape(result.algorithm || (cplfold ? "CPLfold" : "ViennaRNA MFE")) + '</span> ' + (editing ? "Edit a copy of this prediction: layout, colours, labels and pairs. The prediction and its exports stay unchanged." : structureViewCopy(activeView, cplfold, allowPseudoknot, guided, manualConstrained, result.algorithm) + " " + inspectorInstruction) + '</p></div><div class="structure-diagram" role="group" data-structure-diagram data-view-mode="' + activeView + '" aria-label="' + labels[activeView] + '"></div></section>';
  }

  // E9: five columns that fit the side column; the dot-bracket is the row's
  // title. Rows are buttons (Enter or Space selects).
  function renderCplfoldCandidates(result) {
    const candidates = result.candidates || [];
    return [
      '<section class="cplfold-candidates" aria-label="CPLfold candidate structures">',
      '<div class="candidate-table-intro"><strong>Select a candidate structure</strong><span>Select any row to update the RNA visualization and all result details below.</span></div>',
      '<div class="data-table-wrap"><table class="data-table compact-table cplfold-candidate-table"><thead><tr><th class="num">Rank</th><th>Topology</th><th class="num">Energy</th><th class="num">Pairs</th><th>Status</th></tr></thead><tbody>',
      candidates.map(function (candidate, index) {
        const selected = index === Number(result.selectedCandidate || 0);
        return '<tr class="cplfold-candidate-row' + (selected ? ' is-selected' : "") + '" data-feature-action="select-cplfold-candidate" data-candidate-index="' + index + '" tabindex="0" role="button" aria-pressed="' + (selected ? "true" : "false") + '" aria-label="View CPLfold candidate ' + format(index + 1) + '" title="' + attribute(candidate.dotBracket) + (Number(candidate.effectiveEnergy) !== Number(candidate.energy) ? " · effective " + formatEnergy(candidate.effectiveEnergy) : "") + '"><td class="num">#' + format(index + 1) + '</td><td><span class="candidate-type candidate-type-' + attribute(candidate.type) + '">' + escape(candidate.topology) + '</span></td><td class="num">' + formatEnergy(candidate.energy) + '</td><td class="num">' + format((candidate.pairs || []).length) + '</td><td><span class="candidate-view-state">' + (selected ? "Visualized" : "View structure") + '</span></td></tr>';
      }).join(""),
      "</tbody></table></div>",
      "</section>"
    ].join("");
  }

  function renderCplfoldStages(result) {
    const candidates = result.candidates || [];
    const evidence = result.evidence || {};
    const maximumBonus = Number(evidence.maximumBonus) || 0;
    const allowPseudoknot = resultAllowsPseudoknot(result);
    return [
      '<section class="comrades-result cplfold-result" aria-label="CPLfold candidate search result">',
      '<div class="comrades-stage-grid">',
      '<div><span>1 · HYB blocks</span><strong>' + countLabel(evidence.inputRecords, "row") + '</strong><small>' + (evidence.source === "hyb-block-intervals" ? format(evidence.uniqueBlocks) + " unique prepared interval blocks" : "sequence-only run") + '</small></div>',
      '<div><span>2 · Bonus matrix</span><strong>' + format(evidence.nonzeroUpperTriangleCells || 0) + ' upper-triangle cells</strong><small>' + (evidence.source === "hyb-block-intervals" ? 'maximum ' + cplfoldBonusLabel(evidence, false) + ' ' + formatEvidence(maximumBonus) + " · " + escape(cplfoldKernelLabel(evidence.supportKernel)) : "No HYB bonus") + '</small></div>',
      '<div><span>3 · ' + (allowPseudoknot ? "Two-phase search" : "Secondary search") + '</span><strong>' + countLabel(candidates.length, "candidate") + '</strong><small>' + (allowPseudoknot ? "beam " + format(result.parameters && result.parameters.beamSize) + ' · ΔE ' + formatEvidence(result.parameters && result.parameters.energyDelta) : "Phase 2 skipped · beta ignored") + '</small></div>',
      '<div><span>4 · Selected topology</span><strong>' + escape(result.topology || "nested") + '</strong><small>' + (allowPseudoknot ? format(result.crossingPairs || 0) + ' base pairs participate in crossings' : "pseudoknot-free candidate") + '</small></div>',
      "</div>",
      evidence.source === "hyb-block-intervals" ? renderCplfoldBonusMap(result) : "",
      "</section>"
    ].join("");
  }

  function renderCplfoldCij(result) {
    const evidence = result.evidence || {};
    if (evidence.source !== "hyb-block-intervals" || !["comrades", "duplex"].includes(evidence.supportKernel)) return "";
    const cij = evidence.cij;
    const title = '<section class="structure-cij" data-structure-cij aria-label="Cij used for this prediction"><div class="card-title-row"><h3>Cij used for this prediction</h3>';
    if (!cij) return title + '</div><p class="card-note">Cij was not recorded for this prediction. Run it again to view the input counts.</p></section>';
    let html = title + '<button class="button button-secondary button-compact" type="button" data-feature-action="download-cplfold-cij">Cij TSV</button></div>' +
      '<p class="card-note">' + escape(cplfoldKernelLabel(evidence.supportKernel)) + ' · ' + countLabel(evidence.inputRecords, "HYB row") +
      '. Saved input counts; changing candidates does not change Cij.</p>' +
      '<p><strong>' + format(cij.supportedPairs) + ' supported pairs</strong> · ' + format(cij.observations) + ' pair observations · maximum Cij <strong>' + format(cij.maximumCount) + '</strong></p>';
    if (!cij.supportedPairs) return html + '<p class="card-note">No cross-arm support was found. Cij is 0 for all pairs.</p></section>';
    html += '<p class="card-note">These counts build B = ' + formatEvidence(evidence.saturatingScale) + ' × Cij / (Cij + q), q = ' + formatEvidence(evidence.saturatingQ) +
      '. One observation per HYB row, not read multiplicity. Cij is not ΔG or the candidate score.</p>' +
      '<p class="card-note">Top ' + format(cij.preview.length) + ' of ' + format(cij.supportedPairs) + ' input pairs. Positions are 1-based in this prepared sequence' +
      (result.cutpoint ? ' (compact A+B; &amp; has no coordinate)' : '') + '. TSV contains all nonzero counts.</p>' +
      '<div class="data-table-wrap"><table class="data-table compact-table"><thead><tr><th scope="col" class="num">Position i</th><th scope="col" class="num">Position j</th><th scope="col" class="num">Cij</th></tr></thead><tbody>';
    cij.preview.forEach(function (pair) {
      html += '<tr><td class="num">' + format(pair.one) + '</td><td class="num">' + format(pair.two) + '</td><td class="num">' + format(pair.count) + '</td></tr>';
    });
    return html + '</tbody></table></div></section>';
  }

  // E12: label above the map, map ≥ 220 px square, low → high legend (K1).
  function renderCplfoldBonusMap(result) {
    const evidence = result.evidence || {};
    const entries = evidence.bonusEntries || [];
    const scale = cplfoldBonusLabel(evidence, true);
    const length = Math.max(1, result.sequence.length);
    const maximum = Math.max(1e-12, Number(evidence.maximumBonus) || 0);
    const size = 240;
    const inset = 22;
    const span = size - inset - 8;
    const cell = Math.max(1.25, span / length);
    const marks = entries.map(function (entry) {
      const opacity = Math.max(0.08, Math.min(1, Number(entry.value) / maximum));
      const x = inset + ((Number(entry.one) - 1) / length) * span;
      const y = inset + ((Number(entry.two) - 1) / length) * span;
      return '<rect x="' + x.toFixed(2) + '" y="' + y.toFixed(2) + '" width="' + cell.toFixed(2) + '" height="' + cell.toFixed(2) + '" rx="0.7" fill="currentColor" opacity="' + opacity.toFixed(3) + '"><title>' + format(entry.one) + ' ↔ ' + format(entry.two) + ' · bonus ' + formatEvidence(entry.value) + "</title></rect>";
    }).join("");
    const legend = window.Hyb2UiKit && window.Hyb2UiKit.legend ? window.Hyb2UiKit.legend.html({
      kind: "sequential",
      colorAt: function (t) { return "rgba(156, 5, 248, " + Math.max(0.08, t).toFixed(3) + ")"; },
      min: 0,
      max: maximum,
      title: scale,
      lowLabel: "low",
      highLabel: "high"
    }) : "";
    return '<div class="cplfold-bonus-visual"><div class="cplfold-bonus-label"><span class="drawer-kicker">HYB-derived CPLfold bonus matrix</span><p>Upper triangle · prepared-sequence coordinates · colour intensity is ' + scale + '.</p></div><svg viewBox="0 0 ' + size + " " + size + '" role="img" aria-label="CPLfold HYB bonus matrix"><line x1="' + inset + '" y1="' + inset + '" x2="' + (inset + span) + '" y2="' + (inset + span) + '" stroke="currentColor" opacity="0.18"/><g>' + marks + '</g><text x="' + inset + '" y="14">1</text><text x="' + (inset + span) + '" y="14" text-anchor="end">' + length + '</text><text x="4" y="' + (inset + span) + '">' + length + "</text></svg>" + legend + "</div>";
  }

  function renderComradesResult(result) {
    const evidence = result.evidence || {};
    const pairModel = escape(window.Hyb2Comrades.evidenceModel(result));
    const randomisation = result.randomisation || {};
    const constraints = result.acceptedStemConstraints || [];
    const structures = (randomisation.structures || []).slice().sort(function (left, right) {
      return right.comradesScore - left.comradesScore || left.energy - right.energy || left.run - right.run;
    });
    const maximumScore = structures.length ? Math.max(1, structures[0].comradesScore) : 1;
    return [
      '<section class="comrades-result" aria-label="HYB-guided evidence workflow result">',
      '<div class="comrades-stage-grid">',
      '<div><span>1 · ' + pairModel + ' evidence</span><strong>' + countLabel(evidence.uniqueBasePairs, "unique pair") + '</strong><small>' + countLabel(evidence.inputRecords, "eligible HYB row") + "; one observation per row</small></div>",
      '<div><span>2 · Ranked stems</span><strong>' + countLabel((evidence.rankedStems || []).length, "stem") + '</strong><small>Top ' + format(evidence.requestedStemConstraints || 0) + " sent to compatibility fitting</small></div>",
      '<div><span>3 · Accepted constraints</span><strong>' + countLabel(constraints.length, "stem") + '</strong><small>' + countLabel(result.constraintCount, "enforced base pair") + "</small></div>",
      '<div><span>4 · Structure ensemble</span><strong>' + countLabel((randomisation.completedFolds || 0) + 1, "structure") + '</strong><small>ranked fold + ' + countLabel(randomisation.completedFolds, "seeded random order") + "</small></div>",
      "</div>",
      structures.length ? '<div class="ensemble-bars" aria-label="Top COMRADES structure scores">' + structures.slice(0, 12).map(function (entry, index) {
        const width = Math.max(2, (entry.comradesScore / maximumScore) * 100);
        return '<div class="ensemble-bar-row"' + (entry.run === randomisation.selectedRun ? ' data-selected="true"' : "") + '><span>#' + (index + 1) + " · " + (entry.randomised ? "random " + entry.run : "ranked") + '</span><span class="ensemble-bar-track"><span style="width:' + width.toFixed(2) + '%"></span></span><strong>' + format(entry.comradesScore) + "</strong></div>";
      }).join("") + "</div>" : "",
      '<details class="base-pair-details"><summary>Accepted stem constraints (' + format(constraints.length) + ")</summary>" + (constraints.length ? '<div class="data-table-wrap"><table class="data-table compact-table"><thead><tr><th>Rank</th><th>F constraint</th><th>Length</th><th>Evidence support</th></tr></thead><tbody>' + constraints.slice(0, 75).map(function (constraint) {
        return "<tr><td>" + format(constraint.rank) + "</td><td><code>F " + format(constraint.left) + " " + format(constraint.right) + " " + format(constraint.length) + "</code></td><td>" + format(constraint.length) + "</td><td>" + format(constraint.support) + "</td></tr>";
      }).join("") + "</tbody></table></div>" : '<p class="empty-inline">No evidence stem was compatible with this sequence.</p>') + "</details>",
      Array.isArray(evidence.scoredEvidencePairs) ? '<p class="card-note">Scores use all ' + format(evidence.scoredEvidencePairs.length) + ' distinct pairs (both arm orientations combined). Only the constraint shortlist is used to build stems.</p>' : '<p class="card-note">The complete scored evidence set was not recorded in this result.</p>',
      '<details class="base-pair-details"><summary>' + pairModel + ' constraint shortlist (' + format((evidence.selectedBasePairs || []).length) + ")</summary>" + ((evidence.selectedBasePairs || []).length ? '<div class="data-table-wrap"><table class="data-table compact-table"><thead><tr><th>Prepared arm 1</th><th>Prepared arm 2</th><th>HYB-row observations</th></tr></thead><tbody>' + evidence.selectedBasePairs.slice(0, 100).map(function (pair) {
        return "<tr><td>" + format(pair.one) + "</td><td>" + format(pair.two) + "</td><td>" + format(pair.count) + "</td></tr>";
      }).join("") + "</tbody></table></div>" : '<p class="empty-inline">No ' + pairModel + ' evidence pairs were retained.</p>') + "</details>",
      "</section>"
    ].join("");
  }

  function renderNucleotideInspector(result, selectedNucleotide, activeView) {
    const cplfold = isCplfoldResult(result);
    const position = Number(selectedNucleotide);
    if (!Number.isInteger(position) || position < 1 || position > result.sequence.length) {
      // the folded drawing is dragged and zoomed; its bases cannot be picked
      if (activeView === "folded") {
        return '<section class="structure-nucleotide-inspector"><span class="drawer-kicker">Nucleotide inspector</span><p>To inspect a base and its pairing partner, switch to the Arc, Radial, Circular or Matrix view and click a marker there.</p></section>';
      }
      return '<section class="structure-nucleotide-inspector"><span class="drawer-kicker">Nucleotide inspector</span><p>' + (result.sequence.length <= 700 ? "Select a marker" : "Select a point or use the arrow keys along the sequence baseline") + ' to inspect a base and its ' + (result.engine === "IRIS" || cplfold ? "selected-candidate" : "MFE") + ' pairing partner.</p></section>';
    }
    const pair = (result.pairs || []).find(function (entry) { return entry.left === position || entry.right === position; });
    const base = result.sequence.charAt(position - 1);
    if (!pair) {
      return '<section class="structure-nucleotide-inspector"><span class="drawer-kicker">Nucleotide ' + format(position) + '</span><strong>' + escape(base) + '</strong><p>Unpaired in this ' + (result.engine === "IRIS" ? "IRIS ensemble member" : cplfold ? "CPLfold candidate" : result.algorithm === "RNAcofold" ? "RNAcofold structure" : "ViennaRNA MFE structure") + '.</p></section>';
    }
    const partner = pair.left === position ? pair.right : pair.left;
    const partnerBase = pair.left === position ? pair.rightBase : pair.leftBase;
    return '<section class="structure-nucleotide-inspector"><span class="drawer-kicker">Nucleotide ' + format(position) + '</span><strong>' + escape(base) + '</strong><p>Paired with ' + format(partner) + " " + escape(partnerBase) + " · " + escape(pair.type) + (cplfold ? " · " + escape(pair.layer || "primary") + " layer" : "") + "</p></section>";
  }

  // The checks of a preset's two regions, for each algorithm that folds
  // them. Coordinates are compared once both regions are ranges (blank or
  // reversed bounds are left to the range checks).
  function workflowRegionIssue(structure) {
    const workflow = structure.workflow;
    if (workflow === "intermolecular" && structure.rna === structure.secondRna) {
      return "Choose different RNAs for the intermolecular preset, or use the two-regions-of-the-same-RNA preset.";
    }
    if ((workflow === "long-intramolecular" || workflow === "homodimer") && structure.rna !== structure.secondRna) {
      return "This preset requires two regions of the same RNA; choose Custom for different RNAs.";
    }
    if (workflow === "homodimer" &&
        (Number(structure.start) !== Number(structure.secondStart) || Number(structure.end) !== Number(structure.secondEnd))) {
      return "The homodimer preset requires two copies of the same region; choose Custom for different coordinates.";
    }
    const [start, end, secondStart, secondEnd] = [structure.start, structure.end, structure.secondStart, structure.secondEnd]
      .map(function (value) { return String(value ?? "").trim() === "" ? NaN : Number(value); });
    // one molecule cannot hold the shared positions in both strands
    if (workflow === "long-intramolecular" && start <= end && secondStart <= secondEnd &&
        Math.max(start, secondStart) <= Math.min(end, secondEnd)) {
      return "This preset requires two regions that do not overlap; choose Custom for overlapping regions.";
    }
    return "";
  }

  // Two regions as strands A and B: CPLcofold (guided by the HYB rows) or
  // RNAcofold (the sequence only).
  function getCofoldSequence(state) {
    const structure = state.structure;
    const guided = structure.engine === "cplfold" && structure.cplfoldEvidence === "hyb-blocks";
    const algorithm = guided ? "CPLcofold" : "RNAcofold";
    const cofoldNotes = [];
    try {
      let first, second, assembly = null, label = "Pasted RNA A + RNA B";
      if (structure.source === "reference") {
        if (!state.reference) throw new Error("Reference FASTA required for two RNA regions.");
        const presetIssue = workflowRegionIssue(structure);
        if (presetIssue) throw new Error(presetIssue);
        const evidence = state.view && state.view.structureEvidence;
        if (!evidence || evidence.guided !== guided || [structure.rna, structure.secondRna].some(function (rna) { return rna && (evidence.rnas || []).indexOf(rna) === -1; })) {
          return { sequence: "", label: "", error: "Loading both reference RNA sequences and HYB evidence…", loading: true };
        }
        if (evidence.error) throw new Error(evidence.error);
        const rangeIssue = structureRegionIssue(evidence.fasta, [
          { rna: structure.rna, start: structure.start, end: structure.end, startName: "Region 1 start", endName: "Region 1 end" },
          { rna: structure.secondRna, start: structure.secondStart, end: structure.secondEnd, startName: "Region 2 start", endName: "Region 2 end" }
        ], true);
        if (rangeIssue) throw new Error(rangeIssue);
        if (!window.Hyb2Comrades) throw new Error("The reference-region preparation module is unavailable.");
        assembly = window.Hyb2Comrades.prepareReferenceAssembly(guided ? evidence.records || [] : [], evidence.fasta, {
          regions: [{ rna: structure.rna, start: structure.start, end: structure.end },
            { rna: structure.secondRna, start: structure.secondStart, end: structure.secondEnd }],
          cofold: true,
          homodimerOnly: guided && structure.workflow === "homodimer" && !!structure.homodimerOnly
        });
        first = assembly.sequence.slice(0, assembly.segments[0].preparedEnd);
        second = assembly.sequence.slice(assembly.segments[1].preparedStart - 1);
        label = assembly.label;
      } else if (structure.source === "paste") {
        // Same reading as a single pasted sequence: FASTA headers skipped,
        // position numbers and spaces removed. One record per box: a second
        // strand goes in the RNA B box or after "&".
        const boxes = [["RNA A", structure.pastedSequence], ["RNA B", structure.cplfoldSequenceTwo]].map(function (box) {
          const normalised = window.Hyb2Data.normaliseFoldSequence(box[1]);
          if (normalised.records > 1) {
            throw new Error("The " + box[0] + " box has " + normalised.records + " FASTA records (lines starting with >). Put one strand in each box, or both as A&B in the RNA A box with RNA B empty.");
          }
          const invalid = normalised.invalid.filter(base => !(box[0] === "RNA A" && base === "&"));
          if (invalid.length) throw new Error(box[0] + " contains unsupported characters: " + invalid.join(", "));
          if (normalised.removedNumbers && normalised.sequence) {
            cofoldNotes.push("Position numbers and spaces were removed from the " + box[0] + " sequence lines (GenBank/EMBL style).");
          }
          return normalised.sequence;
        });
        first = boxes[0];
        second = boxes[1];
        if (first.indexOf("&") !== -1) {
          const strands = first.split("&");
          if (strands.length !== 2 || second) throw new Error("Use RNA A and RNA B separately, or one A&B input with the RNA B box empty.");
          first = strands[0]; second = strands[1];
        }
      } else {
        throw new Error(algorithm + " requires two reference regions or two pasted RNA strands; a chimeric HYB record is not a two-molecule input.");
      }
      const minimum = globalThis.Hyb2FoldText.minSequenceNt;
      if (first.length < minimum || second.length < minimum) {
        throw new Error(`${algorithm} requires at least ${minimum} nt in each RNA A and RNA B sequence.`);
      }
      return {
        sequence: first + second, displaySequence: first + "&" + second,
        cutpoint: first.length, strandLengths: [first.length, second.length], label: label,
        note: cofoldNotes.join(" "),
        sourceRna: assembly ? assembly.segments[0].rna : "",
        sourceStart: assembly ? assembly.segments[0].referenceStart : null,
        sourceEnd: assembly ? assembly.segments[0].referenceEnd : null,
        sourceSegments: assembly ? assembly.segments : null, assembly: assembly,
        evidenceDatasets: guided && state.view && state.view.structureEvidence ? state.view.structureEvidence.datasets || [] : [],
        evidenceDatasetIds: guided && state.view && state.view.structureEvidence ? state.view.structureEvidence.datasetIds || [] : [],
        error: guided && (!assembly || !assembly.evidenceArms.length) ? "No eligible forward-strand HYB rows are fully contained in the two RNA regions." : ""
      };
    } catch (error) {
      return { sequence: "", label: "", error: error.message || "Invalid two-RNA input." };
    }
  }

  // Why typed RNA Structure coordinates cannot be used, or "", in the
  // wording of the Region and Viewpoint pages (coordinateRangeIssue): whole
  // numbers from 1 to each RNA's mapped length, start not after end.
  // regions: [{ rna, start, end, startName, endName }]; required: both
  // fields must be filled (HYB-guided and two-region layouts).
  function structureRegionIssue(fasta, regions, required) {
    const check = window.Hyb2Data && window.Hyb2Data.coordinateRangeIssue;
    if (typeof check !== "function") {
      return "";
    }
    for (let index = 0; index < regions.length; index += 1) {
      const region = regions[index];
      let entry;
      try { entry = globalThis.Hyb2FoldText.findFastaEntry(fasta, region.rna); }
      catch (error) { return error.message; }
      const limit = entry ? globalThis.Hyb2FoldText.reference(entry).length : null;
      const issue = check(region.start, region.end, { start: region.startName, end: region.endName, limit: limit, rna: region.rna });
      if (issue) {
        return issue;
      }
      // Convert only after the shared boundary has checked the original types.
      const start = String(region.start ?? "").trim(), end = String(region.end ?? "").trim();
      // Structure fields may be omitted or cleared, but explicit null is not
      // a coordinate (the shared range API uses null for open-ended queries).
      if (region.start === null || region.end === null || (required && (!start || !end))) {
        return "Enter " + region.startName + " and " + region.endName + (limit ? ": whole numbers from 1 to " + limit.toLocaleString("en-US") + "." : ".");
      }
      // Two regions define separate fragments; two blank bounds request the whole RNA.
      if (entry) {
        const nt = (Number(end) || limit) - (Number(start) || 1) + 1;
        const explicitWindow = regions.length === 1 && (start || end);
        const minimum = explicitWindow ? globalThis.Hyb2FoldText.minWindowNt : globalThis.Hyb2FoldText.minSequenceNt;
        const label = regions.length === 2 ? `reference fragment ${index + 1}` : explicitWindow ? "reference window" : "reference sequence";
        if (nt < minimum) return `The ${label} is ${nt} nt; select at least ${minimum} nt.`;
      }
    }
    return "";
  }

  function getStructureSequence(state) {
    const structure = state.structure;
    const cplfoldGuided = structure.engine === "iris" || (structure.engine === "cplfold" && structure.cplfoldEvidence === "hyb-blocks");
    if (structure.status === "running" && structure.runningSequenceInfo) {
      return structure.runningSequenceInfo;
    }
    const steps = window.Hyb2Data.structureSteps(structure);
    if (steps.algorithm === "cplcofold" || steps.algorithm === "rnacofold") {
      return getCofoldSequence(state);
    }
    if (structure.source === "reference") {
      if (!state.reference) {
        return { sequence: "", label: "", error: "No reference FASTA is loaded: add one in the Data panel" + (steps.evidence === "guided" ? ", or set Evidence to Sequence only to fold a HYB record or a pasted sequence." : ", or set Sequence source to a HYB record or a pasted sequence.") };
      }
      // Reference sequences (DataProvider.getSequence) and, for HYB-guided
      // modes, every row's arms (DataProvider.getArms) are prefetched by
      // page-data.js into state.view.structureEvidence.
      const guidedEvidence = (structure.engine !== "cplfold" && structure.constraintMode === "hyb-guided") || cplfoldGuided;
      const evidence = state.view && state.view.structureEvidence;
      const neededRnas = [structure.rna].concat(!cplfoldGuided && structure.evidenceLayout === "paired" ? [structure.secondRna] : []);
      if (!evidence || evidence.guided !== guidedEvidence || neededRnas.some(function (rna) { return rna && (evidence.rnas || []).indexOf(rna) === -1; })) {
        return { sequence: "", label: "", error: "Loading the reference sequence and HYB evidence…", loading: true };
      }
      if (evidence.error) {
        return { sequence: "", label: "", error: evidence.error };
      }
      const referenceFasta = evidence.fasta || { sequences: [], mapping: Object.create(null) };
      // Typed coordinates are checked first, with the Region and Viewpoint
      // pages' wording; plain folding may leave Start or End blank.
      const twoRegions = !cplfoldGuided && guidedEvidence && structure.evidenceLayout === "paired";
      const rangeIssue = structureRegionIssue(referenceFasta, [
        { rna: structure.rna, start: structure.start, end: structure.end, startName: "Start", endName: "End" }
      ].concat(twoRegions ? [
        { rna: structure.secondRna, start: structure.secondStart, end: structure.secondEnd, startName: "Region 2 start", endName: "Region 2 end" }
      ] : []), guidedEvidence);
      if (rangeIssue) {
        return { sequence: "", label: "", error: rangeIssue };
      }
      if (guidedEvidence) {
        if (!window.Hyb2Comrades) {
          return { sequence: "", label: "", error: "The HYB-guided evidence module is unavailable." };
        }
        try {
          // COMRADES of a preset's two regions keeps the preset's checks
          const presetIssue = twoRegions ? workflowRegionIssue(structure) : "";
          if (presetIssue) throw new Error(presetIssue);
          const regions = [{ rna: structure.rna, start: structure.start, end: structure.end }];
          if (!cplfoldGuided && structure.evidenceLayout === "paired") {
            regions.push({ rna: structure.secondRna, start: structure.secondStart, end: structure.secondEnd });
          }
          const assembly = window.Hyb2Comrades.prepareReferenceAssembly(evidence.records || [], referenceFasta, {
            regions: regions,
            homodimerOnly: !cplfoldGuided && structure.evidenceLayout === "paired" && !!structure.homodimerOnly
          });
          const irisDiagnostics = structure.engine === "iris" ? window.Hyb2Comrades.diagnoseIrisRegion(
            evidence.records || [], regions[0],
            globalThis.Hyb2FoldText.reference(globalThis.Hyb2FoldText.findFastaEntry(referenceFasta, structure.rna)).length
          ) : null;
          return {
            sequence: assembly.sequence,
            label: assembly.label,
            sourceRna: assembly.segments[0].rna,
            sourceStart: assembly.segments[0].referenceStart,
            sourceEnd: assembly.segments[0].referenceEnd,
            sourceSegments: assembly.segments,
            assembly: assembly,
            irisDiagnostics: irisDiagnostics,
            evidenceDatasets: evidence.datasets || [],
            evidenceDatasetIds: evidence.datasetIds || [],
            error: assembly.evidenceArms.length
              ? ""
              : (irisDiagnostics && irisDiagnostics.message || "No forward-strand HYB rows are fully contained in the selected region layout.")
          };
        } catch (error) {
          return { sequence: "", label: "", error: error && error.message ? error.message : (cplfoldGuided ? "The CPLfold HYB reference region is invalid." : "The HYB-guided reference layout is invalid.") };
        }
      }
      const entry = window.Hyb2Data.findFastaEntry(referenceFasta, structure.rna);
      if (!entry) {
        return { sequence: "", label: "", error: "Choose a mapped RNA and valid reference coordinates." };
      }
      const reference = globalThis.Hyb2FoldText.reference(entry);
      const start = Number(structure.start) || 1, end = Number(structure.end) || reference.length;
      try {
        return { sequence: reference.window(start, end), label: structure.rna + ":" + start + "-" + end,
          sourceRna: structure.rna, sourceStart: start, sourceEnd: end, error: "" };
      } catch (error) {
        return { sequence: "", label: "", invalidSequence: true, error: error.message };
      }
    }

    if (structure.source === "record") {
      const record = findRecord(state, structure.selectedRecordIndex);
      if (!record) {
        return { sequence: "", label: "", error: "Choose a HYB record sequence." };
      }
      const normalised = window.Hyb2Data.normaliseFoldSequence(record.sequence, false);
      const minimum = globalThis.Hyb2FoldText.minSequenceNt;
      const issue = normalised.invalid.length ? "Unsupported characters: " + normalised.invalid.join(", ")
        : normalised.sequence.length < minimum ? `The HYB record sequence is ${normalised.sequence.length} nt; select at least ${minimum} nt.` : "";
      return {
        sequence: normalised.sequence,
        label: record.id + " · HYB record sequence",
        invalidSequence: !!issue,
        error: issue
      };
    }

    const normalised = window.Hyb2Data.normaliseFoldSequence(structure.pastedSequence);
    const issue = pastedSequenceIssue(normalised);
    return {
      sequence: normalised.sequence,
      label: normalised.sequence ? "Pasted sequence" : "",
      note: pastedSequenceNote(normalised),
      invalidSequence: !!issue,
      error: issue
    };
  }

  // Why a pasted single sequence cannot be folded, or "". Several FASTA
  // records are refused rather than joined or cut to the first: folding a
  // record the user did not choose would look like a valid result.
  function pastedSequenceIssue(normalised) {
    if (normalised.records > 1) {
      return "The pasted text has " + normalised.records + " FASTA records (lines starting with >). RNA Structure folds one sequence: paste only the record to fold.";
    }
    if (normalised.invalid.length) {
      return "Only A, C, G and U are accepted (T is read as U). Unsupported characters: " + normalised.invalid.join(", ");
    }
    const minimum = globalThis.Hyb2FoldText.minPastedNt;
    if (normalised.sequence.length < minimum) {
      return `The pasted sequence is ${normalised.sequence.length} nt. Paste at least ${minimum} nt.`;
    }
    return "";
  }

  function pastedSequenceNote(normalised) {
    return normalised.removedNumbers && normalised.sequence
      ? "Position numbers and spaces were removed from the pasted sequence lines (GenBank/EMBL style); " + format(normalised.sequence.length) + " nt remain."
      : "";
  }

  // The HYB fingerprint line(s) of the Data drawer. A merged scope has no
  // single file to hash (its summary never gets a digest), so each of its
  // files is listed with its own SHA-256.
  function hybFingerprints(state) {
    const text = function (sha256, unavailable) { return sha256 || (unavailable ? "Unavailable" : "Calculating locally…"); };
    const source = window.Hyb2UI && typeof window.Hyb2UI.sourceHyb === "function" ? window.Hyb2UI.sourceHyb(state) : null;
    if (source && Array.isArray(source.datasets) && source.datasets.length) {
      return source.datasets.map(function (dataset) {
        return '<span>HYB SHA-256 · ' + escape(dataset.fileName || dataset.label || dataset.id) + ': <code class="mono hash-value">' + escape(text(dataset.sha256, dataset.sha256Status === "unavailable")) + "</code></span>";
      }).join("");
    }
    return '<span>HYB SHA-256: <code class="mono hash-value">' + escape(text(state.summary.sha256, state.summary.sha256Unavailable)) + "</code></span>";
  }

  // Body of the Data drawer (app.js adds the title and the Start over
  // section): the loaded files first, then name matching and
  // reproducibility folded unless they need attention.
  function getFilesDialogBody(state) {
    const fasta = state.fasta;
    const buildCommit = window.HYB2_BUILD && window.HYB2_BUILD.commit;
    const rnaCount = (state.summary.rnaNames || []).length;
    const matchedCount = fasta ? Object.keys(fasta.mapping || {}).filter(function (key) { return fasta.mapping[key]; }).length : 0;
    const unmatched = fasta ? Math.max(0, rnaCount - matchedCount) : 0;
    const files = [
      '<div class="files-section"><span class="drawer-kicker">Interaction data</span><strong>' + escape((state.primarySummary || state.summary).fileName) + "</strong><span>" + formatBytes((state.primarySummary || state.summary).fileSize) + " · " + format((state.primarySummary || state.summary).validRecords) + ' valid records</span><div class="inline-actions"><button class="quiet-button" type="button" data-feature-action="replace-hyb">Replace</button><button class="quiet-button" type="button" data-feature-action="clear-hyb">Remove</button></div></div>',
      '<div class="files-section"><span class="drawer-kicker">Reference sequences</span>',
      fasta ? '<strong>' + escape(fasta.fileName) + "</strong><span>" + format(fasta.sequences.length) + (fasta.sequences.length === 1 ? " sequence" : " sequences") + "</span>" + (fasta.unsupportedSequenceEntries ? '<span class="notice notice-warning">' + format(fasta.unsupportedSequenceEntries) + " FASTA record" + (fasta.unsupportedSequenceEntries === 1 ? " contains" : "s contain") + " unsupported symbol" + ((fasta.unsupportedCharacters || []).length === 1 ? "" : "s") + " (" + escape((fasta.unsupportedCharacters || []).join(", ")) + "). Symbols were preserved so coordinates did not shift; affected regions cannot be folded.</span>" : "") : "<strong>No reference loaded</strong><span>Optional. Add a FASTA to see sequences, extract regions and predict structures.</span>",
      '<div class="inline-actions">' + (fasta ? '<button class="quiet-button" type="button" data-feature-action="add-fasta" title="Add another genome\'s FASTA to this reference">Add FASTA</button>' : "") + '<button class="quiet-button" type="button" data-feature-action="choose-fasta">' + (fasta ? "Replace" : "Add reference FASTA") + "</button>" + (fasta ? '<button class="quiet-button" type="button" data-feature-action="remove-fasta">Remove</button>' : "") + "</div></div>",
      renderCompareFiles(state)
    ].join("");
    const parts = ['<section class="drawer-section"><h3>Loaded files</h3>' + files + "</section>"];
    if (fasta) {
      parts.push(drawerFold("data-mapping", "Name matching",
        unmatched ? format(unmatched) + " of " + format(rnaCount) + " RNA names have no reference sequence" : "All " + format(rnaCount) + (rnaCount === 1 ? " RNA name matches" : " RNA names match") + " a reference sequence",
        unmatched > 0, renderFastaMapping(state), unmatched > 0));
    }
    parts.push(drawerFold("data-reproducibility", "Reproducibility", "Versions and file fingerprints for your methods section", false,
      '<div class="files-section"><span>App version: <code class="mono">0.5.0</code></span><span>Git commit: <code class="mono hash-value">' + escape(buildCommit || "Local development build") + '</code></span>' + hybFingerprints(state) + (fasta ? '<span>FASTA SHA-256: <code class="mono hash-value">' + escape(fasta.sha256 || (fasta.sha256Unavailable ? "Unavailable" : "Calculating locally…")) + "</code></span>" : "") + "</div>"));
    return parts.join("");
  }

  // A folded drawer section; `fallbackOpen` applies until the user toggles it.
  function drawerFold(key, title, summary, fallbackOpen, body, attention) {
    const remembered = window.Hyb2OpenSections && key in window.Hyb2OpenSections ? window.Hyb2OpenSections[key] : fallbackOpen;
    return '<details class="drawer-section drawer-fold' + (attention ? " needs-attention" : "") + '" data-open-key="' + key + '"' + (remembered ? " open" : "") + '><summary><span class="drawer-fold-title">' + escape(title) + '</span><span class="drawer-fold-summary">' + escape(summary) + "</span></summary>" + body + "</details>";
  }

  // The other Compare datasets and the arc map files (the example loads
  // three replicates, two folds and a gene track besides the primary file).
  function renderCompareFiles(state) {
    const comparison = state.comparison || {};
    const datasets = comparison.datasets || [];
    const others = datasets.filter(function (dataset) { return dataset.id !== "primary"; });
    const primary = datasets.filter(function (dataset) { return dataset.id === "primary"; })[0];
    const arc = state.arcMap || {};
    const arcFiles = [["Structure A", arc.a], ["Structure B", arc.b], ["Gene track", arc.annotation]].filter(function (item) { return item[1] && item[1].name; });
    if (!others.length && !arcFiles.length) {
      return "";
    }
    const conditionLabel = function (condition) {
      const label = condition === "B" ? comparison.conditionBLabel : comparison.conditionALabel;
      return "condition " + (condition === "B" ? "B" : "A") + (label ? " (" + label + ")" : "");
    };
    const parts = [];
    if (others.length) {
      parts.push('<div class="files-section"><span class="drawer-kicker">Compare datasets</span>');
      others.forEach(function (dataset) {
        const summary = dataset.summary || {};
        parts.push("<strong>" + escape(dataset.fileName) + "</strong><span>" + escape((dataset.label ? dataset.label + " · " : "") + conditionLabel(dataset.condition)) + (Number.isFinite(summary.validRecords) ? " · " + format(summary.validRecords) + " valid records" : "") + "</span>");
      });
      parts.push("<span>" + (primary ? "The interaction data above is " + escape(conditionLabel(primary.condition)) + ". " : "") + "Add, relabel or reassign datasets on the Compare page.</span></div>");
    }
    if (arcFiles.length) {
      parts.push('<div class="files-section"><span class="drawer-kicker">Arc map files</span>');
      arcFiles.forEach(function (item) {
        parts.push("<strong>" + escape(item[1].name) + "</strong><span>" + escape(item[0]) + "</span>");
      });
      parts.push("</div>");
    }
    return parts.join("");
  }

  function renderFastaMapping(state) {
    const fasta = state.fasta;
    const rnas = state.summary.rnaNames || [];
    const editorRna = fasta.mappingEditorRna == null
      ? rnas.find(function (rna) { return !fasta.mapping[rna]; }) || rnas[0] || ""
      : fasta.mappingEditorRna;
    if (fasta.mappingEditorRna == null) {
      fasta.mappingEditorRna = editorRna;
      fasta.mappingEditorReference = fasta.mapping[editorRna] || "";
    }
    const editorReference = fasta.mappingEditorReference == null
      ? fasta.mapping[editorRna] || ""
      : fasta.mappingEditorReference;
    const preview = rnas.slice(0, 100);
    return [
      '<div class="fasta-mapping">',
      '<p class="card-note">RNA names match the IDs used by the HYB2 pipeline. If any FASTA header contains a pipe (|), HYB2 rewrites IDs across the whole reference. To override a match, pick the RNA and apply the original FASTA ID you want.</p>',
      '<div class="control-grid"><label class="control-field"><span>HYB RNA</span><input type="search" name="mappingEditorRna" autocomplete="off" spellcheck="false" list="fasta-rna-suggestions" value="' + attribute(editorRna) + '" data-feature="fasta-mapping-editor" data-key="mappingEditorRna"><datalist id="fasta-rna-suggestions">' + rnas.slice(0, 500).map(function (rna) { return '<option value="' + attribute(rna) + '"></option>'; }).join("") + '</datalist></label>',
      '<label class="control-field"><span>FASTA reference ID</span><input type="search" name="mappingEditorReference" autocomplete="off" spellcheck="false" list="fasta-reference-suggestions" value="' + attribute(editorReference) + '" data-feature="fasta-mapping-editor" data-key="mappingEditorReference"><datalist id="fasta-reference-suggestions">' + fasta.sequences.slice(0, 500).map(function (entry) { return '<option value="' + attribute(entry.id) + '">' + escape(entry.header || entry.id) + '</option>'; }).join("") + '</datalist></label></div>',
      '<div class="inline-actions"><button class="button button-secondary" type="button" data-feature-action="apply-fasta-mapping">Apply mapping</button><button class="quiet-button" type="button" data-feature-action="remove-current-fasta-mapping">Mark as not matched</button><button class="quiet-button" type="button" data-feature-action="export-fasta-mapping">Export matches</button></div>',
      '<div class="mapping-rows"' + LONG_TABLE_STYLE + '>' + preview.map(function (rna) {
        const mapped = fasta.mapping[rna] || "Not matched";
        return '<div class="mapping-row"><span title="' + attribute(rna) + '">' + escape(rna) + '</span><span title="' + attribute(mapped) + '">' + escape(mapped) + '</span><button class="quiet-button" type="button" data-feature-action="edit-fasta-mapping" data-rna="' + attribute(rna) + '">Edit</button></div>';
      }).join("") + "</div>",
      rnas.length > preview.length ? '<p class="table-note">Showing the first ' + format(preview.length) + " of " + format(rnas.length) + " RNA mappings. Enter any exact RNA name above to edit it.</p>" : "",
      "</div>"
    ].join("");
  }

  // " open" when the section with this key was left open (see app.js).
  function openAttr(key) {
    return window.Hyb2OpenSections && window.Hyb2OpenSections[key] ? " open" : "";
  }

  // K8: extra is optional, e.g. { wide: true } to span two grid columns.
  // The select (or datalist input) carries the current choice's full text
  // as its title, so a label cut off by the field width can still be read.
  function renderSelectControl(label, key, value, options, feature, extra) {
    const available = options || [];
    const fieldClass = "control-field" + (extra && extra.wide ? " control-field--wide" : "");
    if (available.length > 750) {
      const selected = available.find(function (option) {
        return String(option.value) === String(value);
      });
      const suggestions = available.slice(0, 750);
      if (selected && !suggestions.some(function (option) { return String(option.value) === String(selected.value); })) {
        suggestions.push(selected);
      }
      const listId = "options-" + String(feature + "-" + key).replace(/[^a-z0-9_-]/gi, "-");
      return [
        '<label class="' + fieldClass + '"><span>' + escape(label) + "</span>",
        '<input type="search" list="' + attribute(listId) + '" value="' + attribute(value) + '"' + (selected ? ' title="' + attribute(selected.label) + '"' : "") + ' data-feature="' + attribute(feature) + '" data-key="' + attribute(key) + '" autocomplete="off">',
        '<datalist id="' + attribute(listId) + '">' + suggestions.map(function (option) {
          return '<option value="' + attribute(option.value) + '">' + escape(option.label) + "</option>";
        }).join("") + "</datalist>",
        '<small>Type an exact value. Showing ' + format(suggestions.length) + " of " + format(available.length) + " suggestions.</small></label>"
      ].join("");
    }
    const current = available.find(function (option) {
      return String(option.value) === String(value);
    }) || available[0];
    return [
      '<label class="' + fieldClass + '"><span>' + escape(label) + "</span>",
      '<select' + (current ? ' title="' + attribute(current.label) + '"' : "") + ' data-feature="' + attribute(feature) + '" data-key="' + attribute(key) + '">',
      available.map(function (option) {
        return '<option value="' + attribute(option.value) + '"' + (String(option.value) === String(value) ? " selected" : "") + (option.disabled ? " disabled" : "") + ">" + escape(option.label) + "</option>";
      }).join(""),
      "</select></label>"
    ].join("");
  }

  function renderTextControl(label, key, value, placeholder, feature, type, options) {
    const settings = options || {};
    const numericAttributes = (settings.min === undefined ? "" : ' min="' + attribute(settings.min) + '"') +
      (settings.max === undefined ? "" : ' max="' + attribute(settings.max) + '"') +
      (settings.step === undefined ? "" : ' step="' + attribute(settings.step) + '"') +
      (settings.title === undefined ? "" : ' title="' + attribute(settings.title) + '"') +
      (settings.disabled ? " disabled" : "");
    // number fields: the numeric keypad on touch devices (whole numbers
    // when the step is 1, otherwise decimals and a minus sign)
    const inputMode = type === "number" ? ' inputmode="' + (Number(settings.step) === 1 && Number(settings.min) >= 0 ? "numeric" : "decimal") + '"' : "";
    return [
      '<label class="control-field' + (settings.wide ? " control-field--wide" : "") + (settings.full ? " control-field--full" : "") + '"><span>' + escape(label) + "</span>",
      '<input type="' + (type || "text") + '" name="' + attribute(feature + "-" + key) + '" autocomplete="off"' + (type === "number" ? "" : ' spellcheck="false"') + inputMode + ' value="' + attribute(value) + '" placeholder="' + attribute(placeholder) + '" data-feature="' + attribute(feature) + '" data-key="' + attribute(key) + '"' + numericAttributes + '>',
      "</label>"
    ].join("");
  }

  function partnerOptions(rnas, selectedRna) {
    const list = [{ value: "", label: "All partners" }];
    rnas.forEach(function (rna) {
      if (!selectedRna || rna !== selectedRna || true) {
        list.push({ value: rna, label: rna });
      }
    });
    return list;
  }

  // Looks a row up among the rows the page-data layer has already fetched
  // (open record, interaction window, structure choices, report sample).
  function findRecord(state, index) {
    if (index === null || index === undefined || index === "") {
      return null;
    }
    const target = String(index);
    const loaded = state && state.view || {};
    const singles = [loaded.selectedRecord, loaded.structureSelectedRecord];
    for (let item = 0; item < singles.length; item += 1) {
      if (singles[item] && singles[item].record && String(singles[item].record.index) === target) {
        return singles[item].record;
      }
    }
    const lists = [loaded.interactions && loaded.interactions.rows, loaded.structureRecords, loaded.report && loaded.report.filteredSample];
    for (let list = 0; list < lists.length; list += 1) {
      const match = Array.isArray(lists[list]) ? lists[list].find(function (record) { return String(record.index) === target; }) : null;
      if (match) {
        return match;
      }
    }
    return null;
  }

  function hasMappedReference(state, rna) {
    const reference = state && state.reference;
    return !!(reference && reference.mapped && rna && reference.mapped[rna]);
  }

  function regionReference(state) {
    const reference = state.view && state.view.regionReference;
    const region = state.region || {};
    if (!reference || !reference.params) {
      return null;
    }
    const params = reference.params;
    return params.rna === region.rna && String(params.start) === String(region.start) && String(params.end) === String(region.end)
      ? reference
      : null;
  }

  function getRegionPartner(region) {
    const start = Number(region && region.partnerStart);
    const end = Number(region && region.partnerEnd);
    return region && region.partner && Number.isSafeInteger(start) && Number.isSafeInteger(end) && start >= 1 && end >= start
      ? { rna: region.partner, start: start, end: end } : null;
  }

  function cplfoldCapacity(structure) {
    if (cplfoldNativeAvailable(structure)) {
      return {
        status: "native",
        mode: "desktop-native",
        baselineLength: 0,
        hardCeiling: cplfoldNativeMaxLength(),
        recommendedLength: cplfoldNativeMaxLength(),
        probeLength: 0,
        foldElapsedMs: null,
        profileKey: "desktop-native",
        message: "Using the desktop bundled NumPy/CPLfold runtime. Browser capacity measurement is not required."
      };
    }
    const raw = structure && structure.cplfoldCapacity && typeof structure.cplfoldCapacity === "object"
      ? structure.cplfoldCapacity
      : {};
    const baseline = Math.min(500, positiveInteger(raw.baselineLength, 75));
    const hardCeiling = Math.max(baseline, Math.min(500, positiveInteger(raw.hardCeiling, 500)));
    return {
      status: ["unknown", "probing", "ready", "error", "cancelled"].indexOf(raw.status) === -1 ? "unknown" : raw.status,
      baselineLength: baseline,
      hardCeiling: hardCeiling,
      recommendedLength: Math.max(baseline, Math.min(hardCeiling, positiveInteger(raw.recommendedLength, baseline))),
      probeLength: positiveInteger(raw.probeLength, baseline),
      foldElapsedMs: Number(raw.foldElapsedMs),
      profileKey: String(raw.profileKey || ""),
      message: String(raw.message || "")
    };
  }

  function positiveInteger(value, fallback) {
    const parsed = Number(value);
    return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
  }

  function cplfoldNativeAvailable(structure) {
    return !!(window.Hyb2Desktop && window.Hyb2Desktop.enabled && window.Hyb2Desktop.capabilities && window.Hyb2Desktop.capabilities.cplfoldNative === true &&
      (!(structure && structure.cplfoldMode === "cofold") || window.Hyb2Desktop.capabilities.cplcofoldNative === true));
  }

  // Native ceiling from the desktop runtime detector; 500 nt (the browser
  // ceiling) when the detector did not report one.
  function cplfoldNativeMaxLength() {
    const limits = window.Hyb2Desktop && window.Hyb2Desktop.limits;
    return positiveInteger(limits && limits.cplfoldMaxLength, 500);
  }

  function isCplfoldResult(result) {
    return !!result && (result.engine === "CPLfold" || result.engine === "CPLcofold");
  }

  function resultAllowsPseudoknot(result) {
    return !!result && result.allowPseudoknot !== false &&
      !(result.parameters && result.parameters.allowPseudoknot === false);
  }

  function cplfoldProfileKey(structure) {
    return globalThis.Hyb2CplfoldSettings.profileKey(structure);
  }

  // The measured CPLfold limit is kept in this browser (localStorage) per
  // CPLfold settings, so a later visit shows it without testing again.
  // Every access is guarded: storage can be missing, full or blocked.
  const CAPACITY_STORE_KEY = "hyb2.cplfoldCapacity.v1";

  function browserCapacityKey() {
    const agent = String(window.navigator && window.navigator.userAgent || "unknown");
    let hash = 0x811c9dc5;
    for (let index = 0; index < agent.length; index += 1) {
      hash ^= agent.charCodeAt(index);
      hash = Math.imul(hash, 0x01000193) >>> 0;
    }
    return hash.toString(16);
  }

  function readCapacityStore() {
    try {
      const all = JSON.parse(window.localStorage.getItem(CAPACITY_STORE_KEY) || "{}");
      const mine = all && all[browserCapacityKey()];
      return mine && typeof mine === "object" ? mine : {};
    } catch (error) {
      return {};
    }
  }

  function writeCapacityEntry(profileKey, entry) {
    try {
      const all = JSON.parse(window.localStorage.getItem(CAPACITY_STORE_KEY) || "{}") || {};
      const browser = browserCapacityKey();
      const mine = all[browser] && typeof all[browser] === "object" ? all[browser] : {};
      mine[profileKey] = entry;
      // keep the twelve most recent settings
      Object.keys(mine).sort(function (left, right) {
        return String(mine[right].testedAt || "").localeCompare(String(mine[left].testedAt || ""));
      }).slice(12).forEach(function (key) { delete mine[key]; });
      all[browser] = mine;
      window.localStorage.setItem(CAPACITY_STORE_KEY, JSON.stringify(all));
    } catch (error) {
      // storage unavailable: the measurement lasts for this session only
    }
  }

  // Saves a new measurement, or puts back the stored one for the current
  // settings so the controller's length gate uses it (it reads
  // structure.cplfoldCapacity). A running test is left alone.
  // A default region (not one the user set: defaultRegionEnd is cleared on
  // edits) is kept within what browser CPLfold can fold now, so the default
  // setup runs; it grows back towards its default end when capacity allows.
  function capDefaultStructureRegion(structure) {
    if (!structure || structure.defaultRegionEnd == null || structure.engine !== "cplfold" || structure.cplfoldMode === "cofold" ||
        cplfoldNativeAvailable(structure)) {
      return;
    }
    const start = Number(structure.start);
    const defaultEnd = Number(structure.defaultRegionEnd);
    if (!Number.isFinite(start) || !Number.isFinite(defaultEnd)) {
      return;
    }
    const capacity = cplfoldCapacity(structure);
    const allowed = capacity.status === "ready" && capacity.profileKey === cplfoldProfileKey(structure) ? capacity.recommendedLength : capacity.baselineLength;
    const end = Math.min(defaultEnd, start + Math.max(1, allowed) - 1);
    if (Number(structure.end) !== end) {
      structure.end = end;
      structure.result = null;
    }
  }

  // The untouched default setup must be runnable. Its default is Evidence
  // guided by the HYB chimeras, one region, CPLfold; when the default region
  // (not one the user set) holds no eligible HYB row, Evidence becomes
  // Sequence only (ViennaRNA MFE) and the setup says so
  // (structure.evidenceFallback, drawn under the Evidence step). That is a
  // default too: it returns to the HYB evidence when the region or the
  // loaded datasets change, and is then checked again. Evidence the user
  // picked (structure.evidenceChosen: any change of the Evidence step not
  // made here, a preset included), a "HYB evidence from" choice and a region
  // the user set are left alone, so those keep the disabled Predict and its
  // reason; so is a setup that holds a result. Call it with the page's data
  // current (app.js render): it returns true when the evidence changed and
  // other data is needed.
  function syncDefaultStructureEvidence(state) {
    const structure = state && state.structure;
    if (!structure || structure.status === "running") {
      return false;
    }
    const steps = window.Hyb2Data.structureSteps(structure);
    // the values evidenceSeen has always held
    const mode = steps.evidence === "sequence" ? "none" : "hyb-blocks";
    if (structure.evidenceSeen !== undefined && structure.evidenceSeen !== mode) {
      structure.evidenceChosen = true;
      delete structure.evidenceFallback;
    }
    structure.evidenceSeen = mode;
    if (structure.evidenceChosen || structure.result) {
      return false;
    }
    syncStoredCplfoldCapacity(structure);
    capDefaultStructureRegion(structure);
    const defaultRegion = structure.source === "reference" && structure.defaultRegionEnd != null &&
      (structure.evidenceDatasets || "all") === "all";
    const signature = [structure.rna, structure.start, structure.end,
      (state.datasets || []).map(function (dataset) { return dataset && dataset.id; }).join(",")].join("|");
    if (structure.evidenceFallback) {
      // Regions and Algorithm may change under the fallback; the region may not
      if (defaultRegion && structure.evidenceFallback === signature) {
        return false;
      }
      delete structure.evidenceFallback;
      if (mode !== "none" || structure.source !== "reference") {
        return false;
      }
      window.Hyb2Data.setStructureSteps(structure, { evidence: "guided" });
      structure.evidenceSeen = "hyb-blocks";
      return true;
    }
    if (!defaultRegion || steps.evidence !== "guided" || steps.algorithm !== "cplfold") {
      return false;
    }
    // rows were found for this region and this evidence before
    const checked = signature + "|" + (state.view && state.view.keys && state.view.keys.structureEvidence || "");
    if (structure.evidenceChecked === checked) {
      return false;
    }
    const info = getStructureSequence(state);
    if (!info || info.loading || !info.assembly) {
      return false;
    }
    if (info.assembly.evidenceArms.length) {
      structure.evidenceChecked = checked;
      return false;
    }
    window.Hyb2Data.setStructureSteps(structure, { evidence: "sequence" });
    structure.evidenceSeen = "none";
    structure.evidenceFallback = signature;
    return true;
  }

  function syncStoredCplfoldCapacity(structure) {
    if (!structure || cplfoldNativeAvailable(structure)) {
      return;
    }
    if (!structure.cplfoldCapacity || typeof structure.cplfoldCapacity !== "object") {
      structure.cplfoldCapacity = {};
    }
    const capacity = structure.cplfoldCapacity;
    if (capacity.status === "probing") {
      return;
    }
    const key = cplfoldProfileKey(structure);
    const stored = readCapacityStore()[key];
    if (capacity.status === "ready" && capacity.profileKey === key) {
      if (capacity.testedAt && (!stored || stored.testedAt !== capacity.testedAt)) {
        capacity.restored = false;
        writeCapacityEntry(key, {
          recommendedLength: capacity.recommendedLength,
          probeLength: capacity.probeLength,
          foldElapsedMs: capacity.foldElapsedMs,
          testedAt: capacity.testedAt
        });
      }
      return;
    }
    const recommended = stored && positiveInteger(stored.recommendedLength, 0);
    if (recommended) {
      Object.assign(capacity, {
        status: "ready",
        profileKey: key,
        recommendedLength: recommended,
        probeLength: positiveInteger(stored.probeLength, 75),
        foldElapsedMs: Number(stored.foldElapsedMs) || null,
        testedAt: String(stored.testedAt || ""),
        restored: true,
        message: ""
      });
    }
  }

  function profileValue(value, fallback) {
    return value === undefined || value === null || value === "" ? fallback : String(value);
  }

  function cplfoldCannotRun(length, structure) {
    if (cplfoldNativeAvailable(structure)) {
      return length > cplfoldNativeMaxLength();
    }
    const capacity = cplfoldCapacity(structure);
    if (length > capacity.hardCeiling || length <= capacity.baselineLength) {
      return length > capacity.hardCeiling;
    }
    return capacity.status !== "ready" ||
      capacity.profileKey !== cplfoldProfileKey(structure) ||
      length > capacity.recommendedLength;
  }

  function formatDuration(value) {
    const milliseconds = Number(value);
    if (!Number.isFinite(milliseconds) || milliseconds < 0) {
      return "an unknown time";
    }
    if (milliseconds < 1000) {
      return Math.round(milliseconds) + " ms";
    }
    return formatFixed(milliseconds / 1000, 1) + "\u00a0s";
  }

  function structureLengthNotice(length, allowLarge, engine, structure, cutpoint) {
    if (engine === "iris") return "IRIS uses one reference region with HYB evidence (up to 300 nt).";
    if (engine === "cplfold") {
      if (cplfoldNativeAvailable(structure)) {
        if (length > cplfoldNativeMaxLength()) {
          return "Desktop CPLfold is limited to " + format(cplfoldNativeMaxLength()) + " nt by the bundled runtime. Select a shorter region.";
        }
        return "Using the desktop bundled NumPy/CPLfold runtime (up to " + format(cplfoldNativeMaxLength()) + " nt); no browser capacity test is required.";
      }
      const capacity = cplfoldCapacity(structure);
      if (length > capacity.hardCeiling) {
        return "This " + format(length) + " nt sequence is too long for the browser, which folds " + cplfoldLimitSentence(capacity) + ". Select a shorter region or run CPLfold locally.";
      }
      if (length > capacity.baselineLength && capacity.status === "probing") {
        return "The browser CPLfold capacity test is running. Wait for it to finish before predicting this " + format(length) + " nt sequence.";
      }
      if (length > capacity.baselineLength && capacity.status !== "ready") {
        return "This " + format(length) + " nt sequence needs the capacity test first. The browser folds " + cplfoldLimitSentence(capacity) + ".";
      }
      if (length > capacity.baselineLength && capacity.profileKey !== cplfoldProfileKey(structure)) {
        return "CPLfold settings changed after the last browser capacity test. Measure capacity again before predicting this sequence.";
      }
      if (length > capacity.recommendedLength) {
        return "This browser capacity test recommends up to " + format(capacity.recommendedLength) + " nt for the current settings. Select a shorter region, reduce the search settings, or retest this browser.";
      }
      if (length > 50) {
        const cofoldSearch = structure && structure.cplfoldMode === "cofold";
        const strands = cofoldSearch && cutpoint > 0 && cutpoint < length ? " (A " + format(cutpoint) + " + B " + format(length - cutpoint) + " nt)" : "";
        return "This " + format(length) + " nt " + (cofoldSearch ? "CPLcofold" : "CPLfold") + " search" + strands + " may take tens of seconds in Pyodide. It runs in a worker and can be cancelled safely.";
      }
      return "";
    }
    if (length > 3000) {
      return "HYB2 Web Lite supports ViennaRNA browser folding up to 3,000 nt. Reduce this region before predicting.";
    }
    if (length > 2000 && !allowLarge) {
      return "This region contains " + format(length) + " nt. Browser folding can consume substantial memory; review and enable the large-region option to continue.";
    }
    if (length > 1000) {
      return "This " + format(length) + " nt sequence may take noticeably longer. ViennaRNA runs in a dedicated worker so the interface remains responsive.";
    }
    if (length > 500) {
      return "This " + format(length) + " nt sequence may take a moment to fold in the local ViennaRNA worker.";
    }
    return "";
  }


  function range(start, end) {
    return format(start) + "–" + format(end);
  }

  function nullableRange(start, end) {
    return start === null || end === null ? "—" : range(start, end);
  }

  function truncate(value, length) {
    const string = String(value || "");
    return string.length > length ? string.slice(0, length) + "…" : string;
  }


  function format(value) {
    return formatNumber.format(value || 0);
  }

  // E-values span many orders of magnitude; the two-decimal formatter above
  // would print 2.6e-32 as 0. Small values keep scientific notation, others
  // their full precision.
  function formatEvalue(value) {
    if (value === null || value === undefined || !Number.isFinite(Number(value))) {
      return "—";
    }
    const number = Number(value);
    return number !== 0 && Math.abs(number) < 1e-3 ? number.toExponential() : String(number);
  }

  function countLabel(value, noun) {
    const count = Math.max(0, Number(value) || 0);
    return format(count) + " " + noun + (count === 1 ? "" : "s");
  }

  function formatEnergy(value) {
    return Number.isFinite(Number(value)) ? formatFixed(Number(value), 2) : "—";
  }

  function formatEvidence(value) {
    return Number.isFinite(Number(value)) ? formatFixed(Number(value), 3) : "—";
  }

  function formatBytes(bytes) {
    if (!bytes) {
      return "0 B";
    }
    const units = ["B", "KB", "MB", "GB"];
    const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
    return formatNumber.format(bytes / Math.pow(1024, index)) + " " + units[index];
  }

  function escape(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#039;");
  }

  function attribute(value) {
    return escape(value).replace(/`/g, "&#096;");
  }

  window.Hyb2Pages = {
    capDefaultStructureRegion: capDefaultStructureRegion,
    syncDefaultStructureEvidence: syncDefaultStructureEvidence,
    renderInteractions: renderInteractions,
    renderContactMap: renderContactMap,
    renderViewpoint: renderViewpoint,
    renderRegion: renderRegion,
    renderComparison: renderComparison,
    renderComparisonDataTable: renderComparisonDataTable,
    renderComparisonRows: renderComparisonRows,
    comparisonTableWindow: comparisonTableWindow,
    comparisonTableSort: comparisonTableSort,
    comparisonTableNote: comparisonTableNote,
    comparisonRowHeight: comparisonRowHeight,
    renderStructure: renderStructure,
    renderStructureResult: renderStructureResult,
    renderStructureExportMenu: renderStructureExportMenu,
    renderVirtualRows: renderVirtualRows,
    getStructureSequence: getStructureSequence,
    cplfoldLocalCommand: cplfoldLocalCommand,
    cplfoldBonusKind: cplfoldBonusKind,
    getFilesDialogBody: getFilesDialogBody,
    findRecord: findRecord,
    hasMappedReference: hasMappedReference,
    regionReference: regionReference,
    getRegionPartner: getRegionPartner,
    interactionWindow: interactionWindow,
    interactionTableWindow: interactionTableWindow
  };
}());
