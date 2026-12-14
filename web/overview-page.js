(function () {
  "use strict";

  const numberFormatter = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
  const percentFormatter = new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 1 });
  // Chimera pattern shares sit in one list: always one decimal ("1.0%",
  // "55.5%", "0.9%"), never "1%" beside "55.5%".
  const shareFormatter = new Intl.NumberFormat("en-US", { style: "percent", minimumFractionDigits: 1, maximumFractionDigits: 1 });

  function render(state, conditions, samples) {
    const summary = state.summary;
    const validPercentage = summary.validRecords + summary.invalidRecords
      ? summary.validRecords / (summary.validRecords + summary.invalidRecords)
      : 0;
    const dgPercentage = summary.validRecords ? summary.withDg / summary.validRecords : 0;
    const rawReadValue = summary.rawReadCountRecords ? format(summary.rawReadInteractions) : "—";
    const rawReadDescription = summary.rawReadCountRecords
      ? readCoverage(summary.rawReadCountRecords, summary.validRecords)
      : "No HYB2 collapsed-read counts found in sequence IDs";

    return [
      '      <div class="page-heading">',
      "        <div>",
      "          <h1>Overview</h1>",
      '          <p><span class="mono">' + escape(summary.fileName) + "</span> · " + format(summary.validRecords) + " valid records</p>",
      "        </div>",
      '        <div class="inline-actions heading-export"><details class="export-menu"><summary class="button button-secondary">Export</summary><div class="export-menu-list" role="menu"><button class="export-menu-item" type="button" role="menuitem" data-action="download-summary">Summary · JSON</button><button class="export-menu-item" type="button" role="menuitem" data-action="download-rna-counts">RNA counts · CSV</button><button class="export-menu-item" type="button" role="menuitem" data-action="download-rna-pairs">RNA pairs · CSV</button></div></details></div>',
      "      </div>",
      conditions || "",
      renderReferenceStatus(state),
      '      <section class="metric-grid" aria-label="Sample summary">',
      renderMetric("HYB records", format(summary.validRecords), "One valid tab-delimited record per row"),
      renderMetric("Source reads", rawReadValue, rawReadDescription),
      renderMetric("Unique RNAs", format(summary.uniqueRNAs), "Distinct RNA names across both arms"),
      renderMetric("RNA pairs", format(summary.uniquePairs), "A–B and B–A count as one pair"),
      "      </section>",
      renderPerDataset(state, samples),
      summary.ambiguousColumn16Records ? '<section class="notice notice-warning"><strong>Legacy column 16 detected.</strong> ' + format(summary.ambiguousColumn16Records) + ' 16-column rows contain a positive integer in column 16 without a chimera-type column. They are treated as legacy cluster support, following the bundled HYB2 merge format. If these rows are instead truncated standard 17-column records, add column 17 before analysis.</section>' : "",
      '      <section class="overview-grid">',
      renderTopRnas(summary.rnaCounts, summary.rnaRecordCounts),
      renderInteractionTypes(summary),
      renderTopPairs(summary.pairCounts),
      "      </section>",
      '      <section class="data-card">',
      '        <div class="card-title-row"><h2>Data quality</h2><span class="card-kicker">Local validation</span></div>',
      '        <div class="quality-grid">',
      renderQualityStat(percentFormatter.format(validPercentage), "valid data rows"),
      summary.withDg
        ? renderQualityStat(percentFormatter.format(dgPercentage), "of records include ΔG")
        : renderQualityStat("Not provided", "ΔG values in the selection", "quality-stat--absent"),
      renderQualityStat(format(summary.homodimerRecords), "homodimer-proxy records (same RNA, overlap ≥ 5)"),
      renderQualityStat(format(summary.invalidRecords), "invalid rows skipped"),
      "        </div>",
      "      </section>"
    ].join("");
  }

  function readCoverage(known, total) {
    return (known < total ? "Known subtotal: " : "Known: ") + format(known) + " of " + format(total) + " records";
  }

  function sourceReads(value, known, total) {
    if (value == null || known === 0) return "—";
    return format(value) + (known < total ? " (" + readCoverage(known, total) + ")" : "");
  }

  // Every loaded dataset with its own counts, which of them this page merges,
  // and each condition's datasets added up (as the desktop's per-sample table).
  function renderPerDataset(state, samples) {
    const datasets = samples || state.datasets || [];
    if (datasets.length < 2) {
      return "";
    }
    const analysed = (state.selection && state.selection.datasetIds) || [];
    const comparison = state.comparison || {};
    const conditionName = function (condition) {
      if (samples) return samples.find(d => d.condition === condition).conditionLabel || "Unassigned";
      return condition === "A" ? (comparison.conditionALabel || "Condition A") : condition === "B" ? (comparison.conditionBLabel || "Condition B") : "Unassigned";
    };
    const cell = function (value) { return value == null ? "—" : format(value); };
    const row = function (name, condition, item, included, total) {
      return "<tr" + (total ? ' class="per-dataset-total"' : "") + "><th scope=\"row\">" + escape(name) + "</th><td>" + escape(condition) + "</td><td>" + cell(item.validRecords) +
        "</td><td>" + sourceReads(item.rawReadInteractions, item.rawReadCountRecords, item.validRecords) + "</td><td>" + cell(item.uniqueRNAs) + "</td><td>" + cell(item.uniquePairs) + "</td><td>" + included + "</td></tr>";
    };
    const sum = function (list, field) {
      return list.some(function (item) { return item[field] == null; }) ? null : list.reduce(function (total, item) { return total + (Number(item[field]) || 0); }, 0);
    };
    const rows = datasets.map(function (dataset) {
      return row(dataset.label || dataset.fileName || dataset.id, conditionName(dataset.condition), dataset, analysed.indexOf(dataset.id) !== -1 ? "Yes" : "No", false);
    });
    new Set(datasets.map(d => d.condition).filter(Boolean)).forEach(function (condition) {
      const members = datasets.filter(function (dataset) { return dataset.condition === condition; });
      if (members.length > 1) {
        const known = members.filter(function (item) { return item.rawReadInteractions != null && item.rawReadCountRecords !== 0; });
        rows.push(row(conditionName(condition) + " · " + members.length + " merged", conditionName(condition),
          { validRecords: sum(members, "validRecords"), rawReadInteractions: known.length ? sum(known, "rawReadInteractions") : null,
            rawReadCountRecords: sum(known, "rawReadCountRecords"), uniqueRNAs: null, uniquePairs: null },
          members.every(function (dataset) { return analysed.indexOf(dataset.id) !== -1; }) ? "Yes"
            : members.some(function (dataset) { return analysed.indexOf(dataset.id) !== -1; }) ? "Partly" : "No", true));
      }
    });
    return [
      '      <section class="data-card per-dataset-card">',
      '        <div class="card-title-row"><h2>Per-sample summary</h2><span class="card-kicker">' + format(analysed.length) + " of " + format(datasets.length) + " samples selected</span></div>",
      '        <p class="card-note">Change the Overview selection in Data. Condition totals include all replicates. Unique RNAs and pairs are not summed.</p>',
      '        <div class="table-scroll"><table class="data-table per-dataset-table"><thead><tr><th scope="col">Sample</th><th scope="col">Condition</th><th scope="col">HYB records</th><th scope="col">Source reads</th><th scope="col">RNAs</th><th scope="col">RNA pairs</th><th scope="col">Selected</th></tr></thead><tbody>',
      rows.join(""),
      "        </tbody></table></div>",
      "      </section>"
    ].join("");
  }

  function renderReferenceStatus(state) {
    // state.reference is DatasetInfo.reference from DataProvider.listDatasets().
    if (state.reference) {
      // The mapping also covers RNAs of datasets outside the analysis scope.
      const mapping = state.reference.mapping || {};
      const mapped = (state.summary.rnaNames || []).filter(function (rna) { return mapping[rna]; }).length;
      return [
        '      <section class="overview-callout overview-callout--compact" aria-label="Reference FASTA status">',
        '        <p class="overview-callout-line"><strong>Reference sequences loaded</strong><span>' + format(state.reference.sequenceCount) + (state.reference.sequenceCount === 1 ? " FASTA sequence · " : " FASTA sequences · ") + format(mapped) + " of " + format(state.summary.rnaNames.length) + " HYB RNA names matched.</span></p>",
        '        <button class="quiet-button" type="button" data-action="open-files" data-open-section="data-mapping">Review mapping</button>',
        "      </section>"
      ].join("");
    }

    return [
      '      <section class="overview-callout" aria-label="Reference FASTA status">',
      "        <div>",
      "          <h2>Reference sequences are not loaded</h2>",
      "          <p>Interactions and contact maps work without them; add a FASTA to extract reference regions and prepare structure input.</p>",
      "        </div>",
      '        <button class="quiet-button" type="button" data-feature-action="choose-fasta">Add reference FASTA</button>',
      "      </section>"
    ].join("");
  }

  function renderMetric(label, value, description) {
    return [
      '        <article class="metric-card">',
      '          <span class="metric-label">' + escape(label) + "</span>",
      '          <strong class="metric-value num">' + escape(value) + "</strong>",
      '          <span class="metric-description">' + escape(description) + "</span>",
      "        </article>"
    ].join("");
  }

  function renderTopRnas(rnaCounts, counts) {
    const items = counts ? Object.keys(counts).sort((a, b) => counts[b] - counts[a] || a.localeCompare(b))
      .slice(0, 5).map(name => ({ name, support: counts[name] })) : rnaCounts || [];
    const maximum = items.length ? items[0].support || 1 : 1;
    return [
      '        <section class="data-card overview-top-rnas">',
      '          <div class="card-title-row"><h2>Top interacting RNAs</h2><span class="card-kicker">' + (counts ? 'HYB records' : 'Cluster support, per arm') + '</span></div>',
      counts ? '<p class="card-note">Select an RNA to view its interactions. Each record counts once per RNA.</p>' : '          <p class="card-note">Both arms contribute, so a record on one RNA counts twice.</p>',
      items.length ? '          <div class="bar-list">' + items.slice(0, 5).map(function (item) {
        return [
          '            <div class="bar-row">',
          '              <button class="bar-name" type="button" data-action="explore-rna" data-rna="' + attribute(item.name) + '" title="' + attribute(item.name) + '">' + escape(item.name) + "</button>",
          '              <span class="bar-track"><span class="bar-fill" style="width:' + Math.max(3, (item.support / maximum) * 100) + '%"></span></span>',
          '              <span class="bar-value num">' + format(item.support) + "</span>",
          "            </div>"
        ].join("");
      }).join("") + "          </div>" : '          <p class="empty-inline">No RNA has interaction support in this file.</p>',
      "        </section>"
    ].join("");
  }

  function renderInteractionTypes(summary) {
    const types = summary.chimeraTypes || [];
    const total = summary.validRecords || 1;
    return [
      '        <section class="data-card overview-types">',
      '          <div class="card-title-row"><h2>Chimera patterns</h2><span class="card-kicker">HYB arm relationships</span></div>',
      types.length
        ? '          <div class="type-split">' + types.slice(0, 4).map(function (item) { return renderType(item.name, item.records / total, item.records); }).join("") + "          </div>"
        : '          <p class="empty-inline">No chimera patterns were found in the valid records.</p>',
      window.Hyb2ChimeraTypes ? window.Hyb2ChimeraTypes.guide() : "",
      '          <a class="quiet-button overview-types-link" href="#/workspace/interactions" data-action="navigate" data-page="interactions">View interactions</a>',
      "        </section>"
    ].join("");
  }

  function renderType(label, fraction, count) {
    return [
      '            <div class="type-item">',
      // the type's HYB2 code over its name, in the name's grid cell; a value
      // with no code of its own (Unclassified, a custom type) once
      "              <strong>" + (window.Hyb2ChimeraTypes && window.Hyb2ChimeraTypes.code(label) !== window.Hyb2ChimeraTypes.label(label)
        ? '<span class="chimera-code">' + escape(window.Hyb2ChimeraTypes.code(label)) + "</span>" : "") +
        escape(window.Hyb2ChimeraTypes ? window.Hyb2ChimeraTypes.label(label) : label) + "</strong>",
      window.Hyb2ChimeraTypes ? window.Hyb2ChimeraTypes.diagram(label) : "",
      '              <span class="type-value num">' + format(count) + " records · " + shareFormatter.format(fraction) + "</span>",
      '              <div class="type-meter"><span style="width:' + (fraction * 100) + '%"></span></div>',
      "            </div>"
    ].join("");
  }

  function renderTopPairs(pairCounts) {
    const items = pairCounts || [];
    if (!items.length) {
      return [
        '      <section class="data-card overview-top-pairs">',
        '        <div class="card-title-row"><h2>Top RNA pairs</h2><span class="card-kicker">Normalised pairs</span></div>',
        '        <p class="empty-inline">No RNA pairs were found in the valid records.</p>',
        "      </section>"
      ].join("");
    }
    return [
      '      <section class="data-card overview-top-pairs">',
      '        <div class="card-title-row"><h2>Top RNA pairs</h2><span class="card-kicker">Normalised pairs</span></div>',
      '        <div class="data-table-wrap">',
      '          <table class="data-table overview-pairs-table">',
      '            <thead class="nowrap"><tr><th scope="col">RNA 1</th><th scope="col">RNA 2</th><th scope="col" class="num">HYB records</th><th scope="col" class="num">Source reads</th><th scope="col" class="num">Cluster support</th></tr></thead>',
      "            <tbody>",
      items.slice(0, 6).map(function (item) {
        return '<tr><td class="cell-truncate" title="' + attribute(item.rnaOne) + '">' + escape(item.rnaOne) + '</td><td class="cell-truncate" title="' + attribute(item.rnaTwo) + '">' + escape(item.rnaTwo) + '</td><td class="num">' + format(item.records) + '</td><td class="num">' + sourceReads(item.rawReads, item.rawReadCountRecords, item.records) + '</td><td class="num">' + format(item.support) + "</td></tr>";
      }).join(""),
      "            </tbody>",
      "          </table>",
      "        </div>",
      "      </section>"
    ].join("");
  }

  function renderQualityStat(value, label, modifier) {
    return '<div class="quality-stat' + (modifier ? " " + modifier : "") + '"><strong class="num">' + escape(value) + "</strong><span>" + escape(label) + "</span></div>";
  }

  function renderValidation(state) {
    const summary = state.summary;
    const notices = [];
    if (summary.invalidRecords > 0) {
      notices.push('<p class="notice notice-warning">' + format(summary.invalidRecords) + " invalid rows were skipped. The file remains usable with its valid records.</p>");
    } else {
      notices.push('<p class="notice">No invalid rows were found.</p>');
    }
    if (summary.ambiguousColumn16Records) {
      notices.push('<p class="notice notice-warning">' + format(summary.ambiguousColumn16Records) + ' rows use a positive-integer legacy column 16. They are interpreted as legacy cluster counts; the input has no column 17 type for those rows.</p>');
    }
    if (summary.errorSampleTruncated) {
      notices.push('<p class="notice notice-warning">The download lists the first ' + format(summary.errorSampleCount) + ' invalid rows. The total includes ' + format(summary.omittedErrorCount) + ' more.</p>');
    }

    return [
      '      <div class="page-heading">',
      "        <div>",
      "          <h1>Import check</h1>",
      "          <p>Check valid, skipped and invalid rows.</p>",
      "        </div>",
      "      </div>",
      '      <section class="validation-card">',
      "        <h2>" + escape((summary.datasetIds || []).length > 1 ? summary.datasetIds.length + " samples are ready (counts added up)" : summary.fileName + " is ready") + "</h2>",
      '        <p class="validation-intro">Each row needs at least 15 tab-separated fields. Both arms need an RNA name and coordinates starting at 1.</p>',
      '        <div class="metric-grid validation-summary">',
      renderValidationItem(summary.validRecords, "Valid records"),
      renderValidationItem(summary.skippedCommentLines, "Skipped comment lines"),
      renderValidationItem(summary.skippedBlankLines, "Skipped blank lines"),
      renderValidationItem(summary.invalidRecords, "Invalid records"),
      renderValidationItem(summary.canonicalRecords || 0, "17- or 18-column records"),
      renderValidationItem(summary.overlapScoreRecords || 0, "Records with overlap score"),
      renderValidationItem(summary.rawReadCountRecords || 0, "IDs with collapsed-read count"),
      renderValidationItem(summary.homodimerRecords || 0, "Homodimer-proxy records"),
      "        </div>",
      renderValidationPerDataset(state),
      notices.join(""),
      '        <div class="validation-actions">',
      '          <a class="button" href="#/workspace/overview" data-action="navigate" data-page="overview">Continue with ' + format(summary.validRecords) + " valid records</a>",
      summary.invalidRecords ? '<button class="button button-secondary" type="button" data-action="download-validation">' + (summary.errorSampleTruncated ? "Download first invalid rows" : "Download validation report") + '</button>' : "",
      "        </div>",
      "      </section>"
    ].join("");
  }

  // Merged datasets: each file's own parse result, so a bad file stands out.
  function renderValidationPerDataset(state) {
    const datasets = state.datasets || [];
    const analysed = (state.selection && state.selection.datasetIds) || [];
    const shown = datasets.filter(function (dataset) { return analysed.indexOf(dataset.id) !== -1; });
    if (shown.length < 2) {
      return "";
    }
    const cell = function (value) { return value == null ? "—" : format(value); };
    return [
      '        <div class="table-scroll"><table class="data-table per-dataset-table"><thead><tr><th scope="col">File</th><th scope="col">Sample</th><th scope="col">Valid records</th><th scope="col">Invalid rows</th><th scope="col">Homodimer-proxy</th></tr></thead><tbody>',
      shown.map(function (dataset) {
        return "<tr><th scope=\"row\">" + escape(dataset.fileName || dataset.id) + "</th><td>" + escape(dataset.label || "") + "</td><td>" + cell(dataset.validRecords) +
          "</td><td>" + cell(dataset.invalidRecords) + "</td><td>" + cell(dataset.homodimerRecords) + "</td></tr>";
      }).join(""),
      "        </tbody></table></div>"
    ].join("");
  }

  function renderValidationItem(value, label) {
    return '<div class="validation-item"><strong class="num">' + format(value) + "</strong><span>" + escape(label) + "</span></div>";
  }

  function renderMethods() {
    return [
      '      <div class="page-heading"><div><h1>Methods</h1><p>How each result is computed.</p></div></div>',
      '      <section class="data-card reference-notes">',
      '        <div class="card-title-row"><h2>Records, source reads and cluster support</h2></div>',
      '        <p class="notice">Each valid HYB row counts as one record. Cluster support is 1 unless a legacy 16-column row gives a positive integer or <code>count_total</code> in column 16. Source reads come from collapsed read IDs, not cluster support. They never weight Contact map or Viewpoint.</p>',
      '        <div class="card-title-row"><h2>Chimera type and homodimer proxy</h2></div>',
      '        <p class="notice">Overlap score and chimera type come from columns 16–17, or 17–18 in sam2hyb output with an empty column 16. If the type is missing, HYB2 infers Type_1–Type_13 or Intermolecular from the arms using <code>hyb_chim_types.awk</code> rules. The homodimer filter requires both arms on the same RNA and an overlap score ≥ 5, regardless of type.</p>',
      '        <div class="card-title-row"><h2>RNA pairs and Contact map</h2></div>',
      '        <p class="notice">Overview groups A–B and B–A as one pair. In Contact map, Original arms keeps the raw arm order. Normalised pairs swaps reversed arms to match the X and Y RNAs without mirroring same-RNA contacts or rescaling counts.</p>',
      '        <p class="notice">Each record adds 1 or its cluster support to every combination of bins touched by the two arms. The bin key is <code>floor(position / bin size) × bin size</code>. With 10-nt bins, key 0 covers positions 1–9 and key 10 covers 10–19. Exports stop at the RNA length. Log1p changes only the colour scale.</p>',
      '        <div class="card-title-row"><h2>Viewpoint</h2></div>',
      '        <p class="notice">Each arm adds 1 or its cluster support to every nucleotide it covers. Viewpoint shows coverage per nucleotide or the mean coverage within each bin.</p>',
      '        <div class="card-title-row"><h2>Compare</h2></div>',
      '        <p class="notice">Raw counts are records or support units per bin. Per-million normalisation divides each sample’s counts by its total records or support and multiplies by one million. The effect map compares replicate means: log₂((A + p) / (B + p)), with p = 0.5 for raw counts or 1 for normalised counts. Similarity shows the smaller raw total where both conditions meet the minimum.</p>',
      '        <p class="notice">The maps are descriptive. The differential test uses a JavaScript port of the DESeq2 Wald test on 10-nt bins. Compare exports the HYB2 raw count table and two-column sample names table.</p>',
      '        <div class="card-title-row"><h2>RNA structure</h2></div>',
      '        <p class="notice">Folds guided by chimeric reads use reference regions. CPLfold (one region) and CPLcofold (two) run in Python via Pyodide. They predict nested and pseudoknotted structures using a bonus matrix built from all eligible records in the selected regions. Sequence-only folds also accept a record (one region) or pasted sequences. They use ViennaRNA WebAssembly: minimum free energy with optional required pairs for one region, RNAcofold for two.</p>',
      '        <p class="notice">CPLfold and CPLcofold start at a 75 nt limit. Select <strong>Check browser capacity</strong> to estimate a safe limit up to 500 nt. This browser remembers the limit for each set of folding settings across visits if local storage is available. COMRADES and IRIS require HYB2 Desktop or the command line.</p>',
      "      </section>"
    ].join("");
  }

  function renderFileFormat() {
    const rows = [
      ["1", "Read ID. For collapsed IDs, HYB2 reads the final underscore-separated field if it contains only digits, otherwise the second field. Only positive integer counts contribute to source reads."],
      ["2", "Hybrid sequence"],
      ["3", "ΔG (free energy, if available)"],
      ["4", "Arm 1 RNA"],
      ["5–6", "Arm 1 read start / end"],
      ["7–8", "Arm 1 RNA start / end"],
      ["9", "Arm 1 e-value"],
      ["10", "Arm 2 RNA"],
      ["11–12", "Arm 2 read start / end"],
      ["13–14", "Arm 2 RNA start / end"],
      ["15", "Arm 2 e-value"],
      ["16", "Overlap score in 17-column HYB2; empty in 18-column sam2hyb"],
      ["17", "Chimera type in 17-column HYB2; overlap score in 18-column sam2hyb"],
      ["18", "Chimera type in sam2hyb when column 16 is empty"]
    ];

    const desktop = desktopKit();
    const rawReads = desktop ? desktop.cta("raw-reads") : "";

    return [
      '      <div class="page-heading"><div><h1>File format</h1><p>The tab-separated .hyb layouts HYB2 reads.</p></div></div>',
      rawReads ? '      <section class="data-card format-raw-reads"><div class="card-title-row"><h2>From raw reads to .hyb</h2></div><p class="notice">' + rawReads + "</p></section>" : "",
      '      <section class="data-card">',
      '        <div class="card-title-row"><h2>Tab-separated fields</h2></div>',
      '        <p class="notice">HYB2 skips blank lines and lines starting with #. Each row needs at least 15 fields and both RNA names. RNA coordinates start at 1 and include both endpoints. Start must not exceed end.</p>',
      '        <div class="data-table-wrap"><table class="data-table"><thead><tr><th scope="col">Column</th><th scope="col">Field</th></tr></thead><tbody>',
      rows.map(function (row) { return "<tr><td>" + row[0] + "</td><td>" + row[1] + "</td></tr>"; }).join(""),
      "        </tbody></table></div>",
      '        <p class="notice"><strong>Legacy 16-column files:</strong> HYB2 treats a positive integer or <code>count_total=…</code> in column 16 as cluster support. If a positive integer is an overlap score, include column 17, even if empty.</p>',
      "      </section>"
    ].join("");
  }

  function renderPrivacy() {
    const desktop = desktopKit();
    return [
      '      <div class="page-heading"><div><h1>Privacy</h1><p>HYB2 Web Lite processes files in this tab. No uploads, cloud saves or analytics.</p></div></div>',
      '      <section class="data-card reference-notes">',
      '        <div class="card-title-row"><h2>What this browser keeps</h2></div>',
      '        <div class="notice">Refresh or choose Start over to clear files and results from this tab. Your browser remembers only display settings and folding limits. Clear this site’s data to remove them.</div>',
      '        <div class="card-title-row"><h2>Optional public lookups</h2><span class="card-kicker">Off by default</span></div>',
      '        <div class="notice">In RNA structure → Related research, confirm the public identifier and species before selecting Look up. EBI Search (RNAcentral) receives the identifier and any selected species. Europe PMC receives only the identifier. Files, file names, sequences and structures stay local.</div>',
      desktop ? '        <div class="card-title-row"><h2>' + escape(desktop.name) + '</h2></div><div class="notice privacy-desktop">' + escape(desktop.name) + " also processes your data only on your computer: it works offline, and reads, .hyb files and results stay on disk.</div>" : "",
      "      </section>"
    ].join("");
  }

  // K9 (Hyb2UiKit.desktop), or null in tests that load this page without
  // ui-kit.js
  function desktopKit() {
    return (window.Hyb2UiKit && window.Hyb2UiKit.desktop) || null;
  }

  function format(value) {
    return numberFormatter.format(value || 0);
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

  window.Hyb2Overview = {
    render: render,
    renderValidation: renderValidation,
    renderMethods: renderMethods,
    renderFileFormat: renderFileFormat,
    renderPrivacy: renderPrivacy
  };
}());
