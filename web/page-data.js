/*
 * Page data layer: the only place where analysis pages meet a DataProvider.
 *
 * Page renderers stay synchronous and read prepared view data from `state`.
 * ensure(pageId, onEach) compares each page task's query key with what is
 * already loaded and asynchronously fetches what is missing through the
 * provider; onEach(name) is called as each task lands, so a page that reads
 * several slots (the Report page) can draw them as they arrive:
 *
 *   state.summary / state.datasets / state.reference   listDatasets + getSummary
 *   state.view.interactions {total, offset, rows, partners}   queryHybrids + getTopInteractions
 *   state.view.selectedRecord                          queryHybrids({ indices })
 *   state.contact.matrix                               getContactBins
 *   state.view.contactRegion                           queryHybrids({ cell }) of a dragged region
 *   state.viewpoint.results                            getArms (+ reference length)
 *   state.region.results, state.view.regionReference   queryHybrids({ region }) + getSequence
 *   state.comparison.datasets / .result                listDatasets + getContactBins per dataset
 *   state.view.structureEvidence / structureRecords    getSequence + getArms / queryHybrids
 *   state.view.report                                  queryHybrids(top rows) + getTopInteractions
 *
 * Handlers keep invalidating results the way they always did (for example
 * `state.contact.matrix = null`); a missing slot or a changed key triggers a
 * fetch on the next render.
 */
(function (root) {
  "use strict";

  const INTERACTION_WINDOW = 400;
  const INTERACTION_MARGIN = 100;
  const STRUCTURE_RECORD_CHOICES = 500;
  const REPORT_TABLE_ROWS = 12;
  const CONTACT_MAX_CELLS = 250000;
  const YIELD_AFTER_CELLS = 50000;
  // the page creates comparison cells for about this long between yields
  const COMPARISON_STEP_MS = 12;
  const COMPARISON_CELLS_PER_CHECK = 4000;
  const PAGE_IDS = ["overview", "interactions", "contact-map", "viewpoint", "region", "compare", "structure", "report"];

  function providerApi() {
    return root.Hyb2Provider;
  }

  function data() {
    return root.Hyb2Data;
  }

  function stableKey(value) {
    return JSON.stringify(value === undefined ? null : value);
  }

  function pick(source, keys) {
    const result = {};
    keys.forEach(function (key) {
      result[key] = source && source[key] !== undefined ? source[key] : null;
    });
    return result;
  }

  function errorMessage(error, fallback) {
    return error && error.message ? error.message : fallback;
  }

  function freshView() {
    return {
      keys: Object.create(null),
      errors: Object.create(null),
      loading: Object.create(null),
      interactions: null,
      selectedRecord: null,
      regionReference: undefined,
      structureEvidence: null,
      structureRecords: null,
      structureSelectedRecord: null,
      report: null,
      contactBins: null,
      contactRegion: null
    };
  }

  // Default page state for a freshly selected dataset, used when the caller
  // sets initialiseOnSelection (the desktop parity tests). The website shell
  // performs the equivalent initialisation after parsing.
  function initialisePageState(state, summary) {
    const hyb2Data = data();
    state.filters = hyb2Data.defaultInteractionFilters();
    state.interactionScrollTop = 0;
    state.selectedRecordIndex = null;
    state.contact = hyb2Data.defaultContactState(summary);
    state.region = hyb2Data.defaultRegionState(summary, null);
    state.viewpoint = hyb2Data.defaultViewpointState(summary, null);
    state.comparison = hyb2Data.defaultComparisonState(null, null);
    const pair = summary && summary.pairCounts && summary.pairCounts[0];
    state.comparison.rnaX = pair ? pair.rnaOne : "";
    state.comparison.rnaY = pair ? pair.rnaTwo : "";
    state.structure = hyb2Data.defaultStructureState();
    state.structure.rna = state.region.rna;
    state.structure.start = state.region.start;
    state.structure.end = state.region.end;
    // a default region (capped to browser CPLfold's capacity until edited)
    state.structure.defaultRegionEnd = state.region.end;
    const secondRna = pair ? pair.rnaTwo : state.region.rna;
    const secondExtent = hyb2Data.getRnaExtent(null, secondRna, summary);
    state.structure.secondRna = secondRna;
    state.structure.secondStart = secondExtent ? secondExtent.min : state.region.start;
    state.structure.secondEnd = secondExtent ? Math.min(secondExtent.max, secondExtent.min + 200) : state.region.end;
  }

  function referenceFor(datasets, selection) {
    const ids = selection && selection.datasetIds ? selection.datasetIds : [];
    for (let index = 0; index < ids.length; index += 1) {
      const dataset = (datasets || []).find(function (item) { return item.id === ids[index]; });
      if (dataset && dataset.reference) {
        return dataset.reference;
      }
    }
    return null;
  }

  // Mapped reference length for an RNA in the current selection, or null.
  // The primary dataset's reference, else any loaded dataset's (a comparison
  // replicate on another genome).
  function referenceLength(state, rna) {
    const references = [state.reference].concat((state.datasets || []).map(function (dataset) { return dataset.reference; }));
    for (let index = 0; index < references.length; index += 1) {
      const mapped = references[index] && references[index].mapped && references[index].mapped[rna];
      if (mapped && Number.isSafeInteger(mapped.length)) {
        return mapped.length;
      }
    }
    return null;
  }

  // Last valid coordinate of an RNA for a typed range (null when no mapped
  // reference gives its length), and the pair of them for the Region Explorer.
  function coordinateLimit(state, rna) {
    const extents = state.summary && state.summary.rnaExtents || {};
    return data().coordinateLimit(referenceLength(state, rna), extents[rna] || null);
  }

  function regionLimits(state, region) {
    return { limit: coordinateLimit(state, region.rna), partnerLimit: region.partner ? coordinateLimit(state, region.partner) : null };
  }

  // The datasets whose HYB rows are RNA Structure evidence. "all": the
  // selection, then every other loaded dataset with rows on the folded RNAs
  // (so each lineage of a comparison brings all its replicates); "scope":
  // the analysis scope only; a dataset id ("primary" included): that dataset.
  function structureEvidenceIds(state, sel, rnas) {
    const selected = (sel && sel.datasetIds || []).slice();
    const choice = state.structure && state.structure.evidenceDatasets || "all";
    if (choice === "scope") {
      return selected;
    }
    if (choice !== "all" && (state.datasets || []).some(function (dataset) { return dataset.id === choice; })) {
      return [choice];
    }
    const onRnas = function (id) {
      const dataset = (state.datasets || []).find(function (item) { return item.id === id; });
      return !!dataset && (dataset.rnaNames || []).some(function (rna) { return rnas.indexOf(rna) !== -1; });
    };
    // Selected datasets first, then the others; only those with rows on the folded RNAs.
    const ids = selected.concat((state.datasets || []).map(function (dataset) { return dataset.id; })
      .filter(function (id) { return selected.indexOf(id) === -1; })).filter(onRnas);
    return ids.length ? ids : selected;
  }

  function hasReference(state, rna) {
    return referenceLength(state, rna) !== null;
  }

  function syncComparisonDatasets(state) {
    const comparison = state.comparison;
    if (!comparison) {
      return;
    }
    const excluded = comparison.excludedDatasetIds || {};
    const previous = Object.create(null);
    (comparison.datasets || []).forEach(function (dataset) { previous[dataset.id] = dataset; });
    const next = (state.datasets || []).filter(function (dataset) {
      const name = state.sampleGroups && state.sampleGroups[dataset.id];
      return !excluded[dataset.id] && (!name || state.compareGroups.includes(name));
    }).map(function (dataset) {
      const prior = previous[dataset.id];
      const group = state.sampleGroups && state.sampleGroups[dataset.id];
      return {
        id: dataset.id,
        fileName: dataset.fileName,
        fileSize: dataset.fileSize,
        sha256: dataset.sha256 || null,
        sha256Unavailable: !!dataset.sha256Unavailable,
        summary: {
          fileName: dataset.fileName,
          fileSize: dataset.fileSize,
          validRecords: dataset.validRecords,
          supportInteractions: dataset.supportInteractions,
          rnaNames: dataset.rnaNames || []
        },
        condition: state.sampleGroups ? (group ? (group === state.compareGroups[0] ? "A" : "B") : null)
          : prior ? prior.condition : (dataset.condition || (dataset.primary ? "A" : null)),
        label: prior ? prior.label : (dataset.label || data().datasetLabel(dataset.fileName, dataset.primary ? "Primary" : ""))
      };
    });
    const changed = stableKey(next.map(function (dataset) { return [dataset.id, dataset.condition, dataset.label, dataset.summary.validRecords]; })) !==
      stableKey((comparison.datasets || []).map(function (dataset) { return [dataset.id, dataset.condition, dataset.label, dataset.summary && dataset.summary.validRecords]; }));
    comparison.datasets = next;
    if (changed) {
      comparison.result = null;
      comparison.selection = null;
    }
  }

  // lets the page paint between long synchronous steps
  function yieldToEventLoop() {
    return new Promise(function (resolve) {
      if (typeof root.setTimeout === "function") {
        root.setTimeout(resolve, 0);
      } else {
        resolve();
      }
    });
  }

  function now() {
    return root.performance && typeof root.performance.now === "function" ? root.performance.now() : Date.now();
  }

  // yields to the event loop through a message (not throttled to 1 s in a
  // background tab, as nested timers are)
  function yieldToTask() {
    if (typeof root.MessageChannel !== "function") {
      return yieldToEventLoop();
    }
    return new Promise(function (resolve) {
      const channel = new root.MessageChannel();
      channel.port1.onmessage = function () {
        channel.port1.close();
        resolve();
      };
      channel.port2.postMessage(null);
    });
  }

  function comparisonWorkerUrl() {
    return (root.HYB2_ASSET_BASE || "./") + "comparison.worker.js?build=" + encodeURIComponent(root.HYB2_BUILD && root.HYB2_BUILD.commit || "local");
  }

  function abortError() {
    const error = new Error("The comparison was superseded.");
    error.name = "AbortError";
    return error;
  }

  // comparison.progress = { stage, fraction } while a comparison is built;
  // the Compare page's placeholder shows it (and is updated in place here,
  // without a full render)
  function setComparisonProgress(comparison, stage, fraction) {
    comparison.progress = stage ? { stage: stage, fraction: Math.max(0, Math.min(1, fraction || 0)) } : null;
    const doc = root.document;
    const nodes = doc && typeof doc.querySelectorAll === "function" ? Array.from(doc.querySelectorAll("[data-comparison-progress]")) : [];
    const progress = comparison.progress;
    const percent = progress ? Math.round(100 * progress.fraction) : 0;
    nodes.forEach(function (node) {
      node.hidden = !progress;
      if (!progress) {
        return;
      }
      const label = node.querySelector("[data-comparison-progress-label]");
      const bar = node.querySelector(".progress-bar");
      if (label) label.textContent = stage + " · " + percent + "%";
      if (bar) {
        bar.setAttribute("aria-valuenow", String(percent));
        if (bar.firstElementChild) bar.firstElementChild.style.width = percent + "%";
      }
    });
  }

  // contact bins as typed arrays, for transfer to the worker
  function transferableBins(bins) {
    const source = bins || {};
    return {
      ready: source.ready,
      reason: source.reason,
      x: Float64Array.from(source.x || []),
      y: Float64Array.from(source.y || []),
      count: Float64Array.from(source.count || [])
    };
  }

  function createController(options) {
    const settings = options || {};
    const state = settings.state;
    const onUpdate = typeof settings.onUpdate === "function" ? settings.onUpdate : function () {};
    let provider = null;
    let unsubscribe = null;
    let epoch = 0;
    let metaEpoch = 0;
    let destroyed = false;
    let notifyScheduled = false;
    const pending = Object.create(null);
    // the comparison being built in comparison.worker.js; a newer run, a
    // changed provider or destroy() cancels it
    let comparisonJob = null;
    let comparisonWorkerFailed = false;

    if (!state.view) {
      state.view = freshView();
    }

    function view() {
      if (!state.view) {
        state.view = freshView();
      }
      return state.view;
    }

    function selection() {
      return state.selection || { datasetIds: [] };
    }

    function hasSelection() {
      return !!(provider && state.selection && state.selection.datasetIds && state.selection.datasetIds.length);
    }

    function scheduleNotify(reason) {
      if (notifyScheduled || destroyed) {
        return;
      }
      notifyScheduled = true;
      Promise.resolve().then(function () {
        notifyScheduled = false;
        if (!destroyed) {
          onUpdate(reason);
        }
      });
    }

    function setProvider(next) {
      if (unsubscribe) {
        unsubscribe();
        unsubscribe = null;
      }
      provider = next || null;
      if (provider && typeof provider.subscribe === "function") {
        unsubscribe = provider.subscribe(function (detail) {
          if (detail && detail.metadataOnly) {
            metaEpoch += 1;
          } else {
            epoch += 1;
          }
          scheduleNotify("provider");
        });
      }
      invalidate();
    }

    function invalidate() {
      epoch += 1;
      Object.keys(pending).forEach(function (name) { delete pending[name]; });
      cancelComparisonJob();
    }

    function baseKey() {
      return epoch + "|" + providerApi().selectionKey(selection());
    }

    // ---- Task definitions ----

    function baseTask() {
      const sel = selection();
      return {
        name: "base",
        key: baseKey() + "|" + metaEpoch,
        present: function () { return !!state.summary || !!view().errors.base; },
        fetch: function () {
          return Promise.all([provider.listDatasets(), provider.getSummary(sel)]).then(function (results) {
            return { datasets: results[0], summary: results[1] };
          });
        },
        apply: function (value) {
          const firstLoad = !state.summary;
          state.datasets = value.datasets || [];
          state.reference = referenceFor(state.datasets, sel);
          if (state.summary !== value.summary) {
            state.summary = value.summary;
          }
          if ((firstLoad || !state.filters) && settings.initialiseOnSelection) {
            initialisePageState(state, state.summary);
          }
          syncComparisonDatasets(state);
        },
        fallback: function (error) {
          view().errors.base = errorMessage(error, "The analysis data could not be loaded.");
        }
      };
    }

    function interactionTasks() {
      const sel = selection();
      const filters = Object.assign({}, state.filters || data().defaultInteractionFilters());
      const tasks = [{
        name: "interactions",
        key: baseKey() + "|" + stableKey(filters),
        present: function () { return !!view().interactions; },
        fetch: function () {
          const rowHeight = state.density === "compact" ? 38 : 46;
          const start = Math.max(0, Math.floor((state.interactionScrollTop || 0) / rowHeight) - INTERACTION_MARGIN);
          const page = provider.queryHybrids(sel, { filters: filters, offset: start, limit: INTERACTION_WINDOW });
          const partners = filters.rna
            ? provider.getTopInteractions(sel, { by: "partner", rna: filters.rna, filters: filters, countMode: filters.countMode })
            : Promise.resolve({ total: 0, rows: [] });
          return Promise.all([page, partners]).then(function (results) {
            return {
              total: results[0].total,
              offset: results[0].offset || 0,
              rows: results[0].rows || [],
              partners: results[1].rows || [],
              filtersKey: stableKey(filters)
            };
          });
        },
        apply: function (value) { view().interactions = value; },
        fallback: function (error) {
          view().interactions = { total: 0, offset: 0, rows: [], partners: [], error: errorMessage(error, "Interactions could not be loaded.") };
        }
      }];
      const selectedIndex = state.selectedRecordIndex;
      if (selectedIndex !== null && selectedIndex !== undefined && !Number.isNaN(Number(selectedIndex))) {
        tasks.push(recordByIndexTask("selectedRecord", Number(selectedIndex)));
      }
      // The binding-energy panel estimates its run for the records it would
      // fold. With "Records matching the Interactions filters" these are the
      // primary file's matches (the run's own query), not the scope's.
      const energy = state.hybEnergySettings;
      if (energy && energy.records === "filtered") {
        const primary = (state.datasets || []).find(function (dataset) { return dataset.primary; });
        const ids = primary ? [primary.id] : sel.datasetIds;
        const countKey = stableKey(ids) + "|" + stableKey(filters);
        tasks.push({
          name: "energySelection",
          key: epoch + "|" + countKey,
          present: function () { return !!view().energySelection; },
          fetch: function () {
            const query = { filters: filters, offset: 0, limit: 1 };
            return provider.queryHybrids({ datasetIds: ids }, query).then(function (result) {
              return { key: countKey, total: result.total };
            });
          },
          apply: function (value) { view().energySelection = value; },
          fallback: function () { view().energySelection = { key: countKey, total: null }; }
        });
      }
      return tasks;
    }

    function recordByIndexTask(name, index) {
      const sel = selection();
      return {
        name: name,
        key: baseKey() + "|" + index,
        present: function () { return !!view()[name] && view()[name].index === index; },
        fetch: function () {
          return provider.queryHybrids(sel, { indices: [index] }).then(function (result) {
            return { index: index, record: result.rows && result.rows[0] || null };
          });
        },
        apply: function (value) { view()[name] = value; },
        fallback: function () { view()[name] = { index: index, record: null }; }
      };
    }

    function contactTasks() {
      const contact = state.contact;
      // The header's scope merged, or the one dataset picked on the page.
      const chosen = contact ? data().contactDataset(state) : null;
      if (!contact || !contact.rnaX || !contact.rnaY) {
        return [];
      }
      const sel = chosen && chosen.ids && chosen.ids.length ? { datasetIds: chosen.ids } : selection();
      const query = pick(contact, ["rnaX", "rnaY", "binSize", "measure", "orientation", "chimeraType", "homodimer"]);
      // Providers double the bin size until the map fits (a 10.8 kb genome
      // at 10 nt would otherwise be ~1.2 M cells).
      query.maxCells = CONTACT_MAX_CELLS;
      const queryKey = baseKey() + "|" + stableKey(sel.datasetIds) + "|" + stableKey(query);
      const display = pick(contact, ["colourCap", "customCap", "scale"]);
      const tasks = [{
        name: "contact",
        key: queryKey + "|" + stableKey(display),
        // A stale map (Generate, or a control change) is refetched even when
        // the query key is unchanged.
        present: function () { return !!state.contact && !!state.contact.matrix && !state.contact.matrixStale; },
        fetch: function () {
          const cached = view().contactBins;
          const bins = cached && cached.key === queryKey
            ? Promise.resolve(cached.bins)
            : provider.getContactBins(sel, query).then(function (result) {
              view().contactBins = { key: queryKey, bins: result };
              return result;
            });
          return bins.then(function (result) {
            return data().contactMatrixFromBins(result, contact);
          });
        },
        apply: function (matrix) { contact.matrix = matrix; contact.matrixStale = false; },
        fallback: function (error) {
          contact.matrixStale = false;
          contact.matrix = data().contactMatrixFromBins({ ready: false, limitExceeded: true, reason: errorMessage(error, "The contact map could not be loaded."), binSize: contact.binSize }, contact);
        }
      }];
      // A dragged region's totals count each record once: summing its cells
      // would count a record once per bin pair its arms cover.
      const region = contact.selection;
      if (region && region.xEnd != null && contact.matrix) {
        const cell = Object.assign(pick(contact, ["rnaX", "rnaY", "orientation", "chimeraType", "homodimer"]),
          pick(region, ["x", "y", "xEnd", "yEnd"]), { binSize: contact.matrix.binSize });
        tasks.push({
          name: "contactRegion",
          key: queryKey + "|" + stableKey(cell),
          present: function () { return !!view().contactRegion; },
          fetch: function () {
            return provider.queryHybrids(sel, { cell: cell, limit: null }).then(function (result) {
              const support = (result.rows || []).reduce(function (total, row) { return total + (Number(row.supportCount) || 0); }, 0);
              return { region: region, records: result.total, support: support };
            });
          },
          apply: function (value) { view().contactRegion = value; },
          fallback: function (error) {
            view().contactRegion = { region: region, error: errorMessage(error, "The region's records could not be counted.") };
          }
        });
      }
      return tasks;
    }

    function viewpointTasks() {
      const viewpoint = state.viewpoint;
      if (!viewpoint) {
        return [];
      }
      const sel = selection();
      const params = pick(viewpoint, ["rna", "partner", "chimeraType", "homodimer", "rangeMode", "start", "end", "binSize", "measure"]);
      const length = referenceLength(state, viewpoint.rna);
      return [{
        name: "viewpoint",
        key: baseKey() + "|" + stableKey(params) + "|" + length,
        present: function () { return !!state.viewpoint && !!state.viewpoint.results; },
        fetch: function () {
          const extents = state.summary && state.summary.rnaExtents || {};
          const context = { extent: extents[viewpoint.rna] || null, referenceLength: length };
          const range = data().viewpointRange(viewpoint, context);
          if (!range) {
            return Promise.resolve(data().viewpointResultsFromRecords(viewpoint, [], context));
          }
          return provider.getArms(sel, {
            rna: viewpoint.rna,
            partner: viewpoint.partner || "",
            chimeraType: viewpoint.chimeraType || "all",
            homodimer: viewpoint.homodimer || "all",
            start: range.start,
            end: range.end
          }).then(function (arms) {
            return data().viewpointResultsFromRecords(viewpoint, providerApi().armsToRecords(arms), context);
          });
        },
        apply: function (results) { viewpoint.results = results; },
        fallback: function (error) {
          viewpoint.results = { ready: false, bins: [], records: [], reason: errorMessage(error, "Viewpoint could not be loaded.") };
        }
      }];
    }

    function regionTasks() {
      const region = state.region;
      if (!region) {
        return [];
      }
      const sel = selection();
      // A partner range has no meaning without a partner RNA (coordinates are
      // per RNA), so it is never kept or sent without one.
      if (!region.partner && (region.partnerStart || region.partnerEnd)) {
        region.partnerStart = "";
        region.partnerEnd = "";
      }
      const params = pick(region, ["rna", "start", "end", "partner", "partnerStart", "partnerEnd", "overlap"]);
      const contact = region.contactSelection;
      const rowsSelection = contact && contact.datasetIds.length ? { datasetIds: contact.datasetIds } : sel;
      const limits = regionLimits(state, region);
      const tasks = [{
        name: "region",
        key: baseKey() + "|" + stableKey([params, contact]) + "|" + limits.limit + "|" + limits.partnerLimit,
        present: function () { return !!state.region && !!state.region.results; },
        fetch: function () {
          // An unusable or out-of-range request is not sent; the page says why.
          const issue = data().regionRangeIssue(params, limits);
          if (issue) {
            return Promise.resolve(Object.assign(data().regionResultsFromRecords([], {}), { invalid: true, reason: issue }));
          }
          if (!data().regionQuery(params)) {
            return Promise.resolve(data().regionResultsFromRecords([], params));
          }
          return provider.queryHybrids(rowsSelection, { region: params, limit: null }).then(function (result) {
            // Providers return either arm for a Region. Apply the map's
            // restrictions before aggregation without changing the wire query.
            if (contact) {
              const selected = Object.assign({}, params, { contactSelection: contact });
              return data().regionResultsFromRecords(data().filterRegionRecords(result.rows, selected), selected);
            }
            return data().regionResultsFromRecords(result.rows || [], params);
          });
        },
        apply: function (results) { region.results = results; },
        fallback: function (error) {
          region.results = Object.assign(data().regionResultsFromRecords([], params), { reason: errorMessage(error, "Region results could not be loaded.") });
        }
      }];
      if (region.rna) {
        const referenceParams = pick(region, ["rna", "start", "end"]);
        tasks.push({
          name: "regionReference",
          key: baseKey() + "|" + metaEpoch + "|" + stableKey(referenceParams) + "|" + referenceLength(state, region.rna),
          present: function () { return view().regionReference !== undefined; },
          fetch: function () {
            if (!hasReference(state, region.rna)) {
              return Promise.resolve(null);
            }
            return provider.getSequence(sel, referenceParams);
          },
          apply: function (sequence) {
            view().regionReference = sequence ? {
              id: sequence.referenceId,
              header: sequence.header,
              rna: sequence.rna,
              start: sequence.start,
              end: sequence.end,
              sequence: sequence.sequence,
              params: referenceParams
            } : null;
          },
          fallback: function () { view().regionReference = null; }
        });
      }
      return tasks;
    }

    function comparisonTasks() {
      const comparison = state.comparison;
      if (!comparison || comparison.loading) {
        return [];
      }
      const params = pick(comparison, ["rnaX", "rnaY", "binSize", "measure", "normalise", "similarityMinimum"]);
      const datasets = (comparison.datasets || []).map(function (dataset) {
        return [dataset.id, dataset.condition, dataset.label];
      });
      // each dataset's RNA pair (another strain's genome may stand in, see
      // comparisonRnaPlan in analysis-data.js)
      const pairs = data().comparisonRnaPlan(comparison).map(function (item) {
        return [item.dataset.id, item.rnaX, item.rnaY];
      });
      return [{
        name: "comparison",
        key: baseKey() + "|" + stableKey(params) + "|" + stableKey(datasets) + "|" + stableKey(pairs),
        present: function () { return !!state.comparison && !!state.comparison.result; },
        fetch: function () {
          const assigned = (comparison.datasets || []).filter(function (dataset) {
            return dataset.condition === "A" || dataset.condition === "B";
          });
          const hasA = assigned.some(function (dataset) { return dataset.condition === "A"; });
          const hasB = assigned.some(function (dataset) { return dataset.condition === "B"; });
          if (assigned.length !== datasets.length || !comparison.rnaX || !comparison.rnaY || !hasA || !hasB) {
            return Promise.resolve(data().buildComparisonResults(comparison));
          }
          if (typeof root.Worker === "function" && !comparisonWorkerFailed) {
            return comparisonInWorker(comparison).catch(function (error) {
              if (error && error.workerUnavailable) {
                comparisonWorkerFailed = true;
                return comparisonInThread(comparison, assigned);
              }
              throw error;
            });
          }
          return comparisonInThread(comparison, assigned);
        },
        apply: function (result) { comparison.result = result; },
        fallback: function (error) {
          comparison.result = { ready: false, reason: errorMessage(error, "The comparison could not be loaded."), groupA: [], groupB: [], cells: [], conservedCells: [] };
        }
      }];
    }

    // Without workers (node, or when comparison.worker.js cannot load).
    function comparisonInThread(comparison, assigned) {
      // No maxCells here: every dataset must share one bin size.  One
      // dataset at a time, yielding after large ones, so whole-genome
      // maps do not hold the page for all datasets at once.
      const binsList = [];
      return assigned.reduce(function (chain, dataset) {
        return chain.then(function () {
          return provider.getContactBins({ datasetIds: [dataset.id] }, data().comparisonContactQuery(comparison, dataset));
        }).then(function (bins) {
          binsList.push(bins);
          const more = binsList.length < assigned.length;
          return more && bins.x && bins.x.length > YIELD_AFTER_CELLS ? yieldToEventLoop() : null;
        });
      }, Promise.resolve()).then(function () {
        const byId = Object.create(null);
        assigned.forEach(function (dataset, index) { byId[dataset.id] = binsList[index]; });
        return data().buildComparisonResults(Object.assign({}, comparison, {
          datasets: (comparison.datasets || []).map(function (dataset) {
            return byId[dataset.id] ? Object.assign({}, dataset, { contactBins: byId[dataset.id] }) : dataset;
          })
        }));
      });
    }

    function cancelComparisonJob() {
      const job = comparisonJob;
      comparisonJob = null;
      if (!job) {
        return;
      }
      if (job.worker) {
        retireWorker(job.worker, job.answered);
        job.worker = null;
      }
      if (job.reject) {
        job.reject(abortError());
      }
    }

    // A superseded worker that has not answered yet is still loading its
    // scripts: stopping it then cancels those downloads (they show up as
    // aborted requests). It is stopped at its first message instead, or
    // after a few seconds if it never sends one.
    function retireWorker(worker, answered) {
      if (answered) {
        worker.terminate();
        return;
      }
      const stopNow = function () {
        root.clearTimeout(timer);
        worker.onmessage = null;
        worker.onerror = null;
        worker.terminate();
      };
      const timer = root.setTimeout(stopNow, 5000);
      worker.onmessage = stopNow;
      worker.onerror = stopNow;
    }

    // The comparison through comparison.worker.js: each dataset's packed
    // records (getContactRecords) or contact bins go to the worker, which
    // bins and combines them; the cell objects are then created here in
    // steps between frames.  The result equals buildComparisonResults().
    function comparisonInWorker(comparison) {
      cancelComparisonJob();
      setComparisonProgress(comparison, null);
      // Validation can throw before a worker is started. Never leave an old
      // progress indicator or job attached to the new selection.
      const prepared = data().prepareComparison(comparison, function () { return true; });
      if (!prepared.ready) return Promise.resolve(prepared.result);
      const job = { worker: null, reject: null };
      comparisonJob = job;
      const current = function () { return comparisonJob === job && !destroyed; };
      const checkCurrent = function (value) {
        if (!current()) {
          throw abortError();
        }
        return value;
      };
      // every assigned dataset gets bins from the provider (as comparisonInThread)
      const datasets = prepared.allDatasets;
      const sources = [];
      setComparisonProgress(comparison, "Reading samples…", 0);
      return datasets.reduce(function (chain, dataset, index) {
        return chain.then(checkCurrent).then(function () {
          const selection = { datasetIds: [dataset.id] };
          const packed = typeof provider.getContactRecords === "function" ? provider.getContactRecords(selection) : null;
          return Promise.resolve(packed).then(function (records) {
            if (records) {
              return { label: dataset.label || dataset.fileName || dataset.id, records: records };
            }
            return provider.getContactBins(selection, prepared.input.datasets[index].query).then(function (bins) {
              return { label: dataset.label || dataset.fileName || dataset.id, bins: transferableBins(bins) };
            });
          }).then(function (source) {
            sources.push(source);
            setComparisonProgress(comparison, "Reading samples…", .1 * sources.length / datasets.length);
          });
        });
      }, Promise.resolve()).then(checkCurrent).then(function () {
        return new Promise(function (resolve, reject) {
          let worker;
          try {
            worker = new root.Worker(comparisonWorkerUrl());
          } catch (error) {
            reject(Object.assign(new Error("comparison.worker.js could not start."), { workerUnavailable: true }));
            return;
          }
          let answered = false;
          job.worker = worker;
          job.reject = reject;
          const stop = function () {
            worker.terminate();
            if (job.worker === worker) {
              job.worker = null;
              job.reject = null;
            }
          };
          worker.onmessage = function (event) {
            const message = event.data || {};
            answered = true;
            job.answered = true;
            if (!current()) {
              return;
            }
            if (message.type === "progress") {
              const total = Math.max(1, message.total || 1);
              setComparisonProgress(comparison, message.stage, .1 + .7 * (message.done || 0) / total);
            } else if (message.type === "done") {
              stop();
              resolve(message.packed);
            } else if (message.type === "error") {
              stop();
              reject(new Error(message.message || "The comparison worker failed."));
            }
          };
          worker.onerror = function (event) {
            if (event && typeof event.preventDefault === "function") {
              event.preventDefault();
            }
            stop();
            // a worker that never answered did not load: build on the page
            reject(answered
              ? new Error(event && event.message ? event.message : "The comparison worker stopped.")
              : Object.assign(new Error("comparison.worker.js could not load."), { workerUnavailable: true }));
          };
          const transfer = [];
          sources.forEach(function (source) {
            if (source.bins) {
              transfer.push(source.bins.x.buffer, source.bins.y.buffer, source.bins.count.buffer);
            }
          });
          // packed records stay cached in the provider: copied, not transferred
          worker.postMessage({ input: prepared.input, budget: data().getContactResourceBudget(), sources: sources }, transfer);
        });
      }).then(function (packed) {
        checkCurrent();
        const builder = data().comparisonResultBuilder(comparison, prepared, packed);
        const step = function () {
          checkCurrent();
          const until = now() + COMPARISON_STEP_MS;
          let done = false;
          do {
            done = builder.step(COMPARISON_CELLS_PER_CHECK);
          } while (!done && now() < until);
          if (done) {
            return builder.result;
          }
          setComparisonProgress(comparison, "Preparing " + new Intl.NumberFormat("en-US").format(builder.total) + " cells…", .8 + .2 * builder.done / builder.total);
          return yieldToTask().then(step);
        };
        return step();
      }).then(function (result) {
        if (comparisonJob === job) {
          comparisonJob = null;
        }
        setComparisonProgress(comparison, null);
        return result;
      }, function (error) {
        if (comparisonJob === job) {
          comparisonJob = null;
          setComparisonProgress(comparison, null);
        }
        throw error;
      });
    }

    function structureTasks() {
      const structure = state.structure;
      if (!structure) {
        return [];
      }
      const sel = selection();
      const tasks = [];
      if (structure.source === "reference") {
        // The form's steps, as the page reads them: a form saved while the
        // browser offered COMRADES or IRIS loads CPLfold's or CPLcofold's evidence.
        const steps = data().structureSteps(structure);
        const guided = steps.evidence === "guided";
        const rnas = [structure.rna, structure.secondRna].filter(function (rna, index, list) {
          return rna && list.indexOf(rna) === index;
        });
        const lengths = rnas.map(function (rna) { return referenceLength(state, rna); });
        // The RNAs folded: region 2's only in a two-region layout.
        const paired = steps.regions === "two";
        const foldedRnas = paired ? rnas : [structure.rna];
        const evidenceIds = guided ? structureEvidenceIds(state, sel, foldedRnas) : [];
        const evidenceLabels = evidenceIds.map(function (id) {
          const dataset = (state.datasets || []).find(function (item) { return item.id === id; });
          return dataset ? dataset.label || dataset.fileName || id : id;
        });
        tasks.push({
          name: "structureEvidence",
          key: baseKey() + "|" + stableKey(rnas) + "|" + stableKey(lengths) + "|" + stableKey(state.reference && state.reference.mapping) + "|" + guided + "|" + stableKey(evidenceIds),
          present: function () { return !!view().structureEvidence; },
          fetch: function () {
            const sequences = Promise.all(rnas.map(function (rna) {
              return hasReference(state, rna) ? provider.getSequence(sel, { rna: rna }) : Promise.resolve(null);
            }));
            const arms = guided ? provider.getArms(evidenceIds.length ? { datasetIds: evidenceIds } : sel, {}) : Promise.resolve(null);
            return Promise.all([sequences, arms]).then(function (results) {
              const fasta = { sequences: [], mapping: Object.create(null) }; // RNA names such as "__proto__"
              results[0].forEach(function (sequence, index) {
                if (!sequence) {
                  return;
                }
                if (!fasta.sequences.some(function (entry) { return entry.id === sequence.referenceId; })) {
                  fasta.sequences.push({ id: sequence.referenceId, header: sequence.header, sequence: sequence.sequence });
                }
                fasta.mapping[rnas[index]] = sequence.referenceId;
              });
              return {
                fasta: state.reference ? fasta : null,
                records: results[1] ? providerApi().armsToRecords(results[1]) : null,
                guided: guided,
                rnas: rnas,
                datasets: evidenceLabels,
                datasetIds: evidenceIds
              };
            });
          },
          apply: function (value) { view().structureEvidence = value; },
          fallback: function (error) {
            view().structureEvidence = { fasta: null, records: null, guided: guided, rnas: rnas, error: errorMessage(error, "Reference evidence could not be loaded.") };
          }
        });
      }
      if (structure.source === "record") {
        tasks.push({
          name: "structureRecords",
          key: baseKey(),
          present: function () { return !!view().structureRecords; },
          fetch: function () {
            return provider.queryHybrids(sel, { limit: STRUCTURE_RECORD_CHOICES }).then(function (result) {
              return result.rows || [];
            });
          },
          apply: function (rows) { view().structureRecords = rows; },
          fallback: function () { view().structureRecords = []; }
        });
        if (structure.selectedRecordIndex !== null && structure.selectedRecordIndex !== undefined) {
          tasks.push(recordByIndexTask("structureSelectedRecord", Number(structure.selectedRecordIndex)));
        }
      }
      return tasks;
    }

    function reportTasks() {
      const sel = selection();
      const filters = Object.assign({}, state.filters || data().defaultInteractionFilters());
      return [{
        name: "report",
        key: baseKey() + "|" + stableKey(filters),
        present: function () { return !!view().report; },
        fetch: function () {
          const rows = provider.queryHybrids(sel, { filters: filters, sort: "support", limit: REPORT_TABLE_ROWS });
          const partners = filters.rna
            ? provider.getTopInteractions(sel, { by: "partner", rna: filters.rna, filters: filters, countMode: filters.countMode || "support" })
            : Promise.resolve({ rows: [] });
          return Promise.all([rows, partners]).then(function (results) {
            return {
              filteredTotal: results[0].total,
              filteredSample: results[0].rows || [],
              partnerCounts: results[1].rows || []
            };
          });
        },
        apply: function (value) { view().report = value; },
        fallback: function () { view().report = { filteredTotal: 0, filteredSample: [], partnerCounts: [] }; }
      }].concat(contactTasks(), viewpointTasks(), regionTasks(), comparisonTasks(), structureTasks());
    }

    function pageTasks(pageId) {
      if (pageId === "interactions") return interactionTasks();
      if (pageId === "contact-map") return contactTasks();
      if (pageId === "viewpoint") return viewpointTasks();
      if (pageId === "region") return regionTasks();
      if (pageId === "compare") return comparisonTasks();
      if (pageId === "structure") return structureTasks();
      if (pageId === "report") return reportTasks();
      return [];
    }

    // ---- Execution ----

    function run(task) {
      const current = pending[task.name];
      if (current && current.key === task.key) {
        return current.promise;
      }
      const record = { key: task.key, promise: null };
      pending[task.name] = record;
      view().loading[task.name] = true;
      record.promise = Promise.resolve().then(task.fetch).then(function (value) {
        if (destroyed || pending[task.name] !== record) {
          return false;
        }
        delete pending[task.name];
        delete view().loading[task.name];
        delete view().errors[task.name];
        task.apply(value);
        view().keys[task.name] = task.key;
        return true;
      }, function (error) {
        if (destroyed || pending[task.name] !== record) {
          return false;
        }
        delete pending[task.name];
        delete view().loading[task.name];
        view().errors[task.name] = errorMessage(error, "Data could not be loaded.");
        task.fallback(error);
        view().keys[task.name] = task.key;
        return true;
      });
      return record.promise;
    }

    // Returns null when the page's data is current, otherwise a Promise that
    // resolves (true when something was applied) once the fetches settle.
    function ensure(pageId, onEach) {
      if (destroyed || !hasSelection()) {
        return null;
      }
      const base = baseTask();
      const tasks = [base];
      if (state.summary) {
        pageTasks(pageId).forEach(function (task) { if (task) tasks.push(task); });
      }
      const stale = tasks.filter(function (task) {
        return !(view().keys[task.name] === task.key && task.present());
      });
      if (!stale.length) {
        return null;
      }
      return Promise.all(stale.map(function (task) {
        const promise = run(task);
        if (typeof onEach === "function" && stale.length > 1) {
          promise.then(function (applied) {
            if (applied) {
              onEach(task.name);
            }
          });
        }
        return promise;
      })).then(function (results) {
        return results.some(Boolean);
      });
    }

    function isLoading(name) {
      return !!view().loading[name];
    }

    // options.keepState: the website shell has already initialised summary
    // and page state for this selection; only (re)bind the data layer.
    function setSelection(next, options) {
      const normalised = providerApi().normaliseSelection(next);
      const changed = !providerApi().sameSelection(normalised, selection());
      state.selection = normalised;
      if (changed && state.region && state.region.contactSelection) {
        state.region.contactSelection = null;
        state.region.results = null;
      }
      if (options && options.keepState) {
        state.view = freshView();
        invalidate();
        return Promise.resolve(false);
      }
      if (changed) {
        state.summary = null;
        state.datasets = [];
        state.reference = null;
        state.filters = null;
        state.view = freshView();
        invalidate();
      }
      return ensure(null) || Promise.resolve(false);
    }

    function loadInteractionWindow(start) {
      const interactions = view().interactions;
      if (!hasSelection() || !interactions || interactions.error) {
        return Promise.resolve(false);
      }
      const filters = Object.assign({}, state.filters || data().defaultInteractionFilters());
      const key = view().keys.interactions;
      const offset = Math.max(0, Math.floor(start) - INTERACTION_MARGIN);
      const token = {};
      view().interactionWindowToken = token;
      return provider.queryHybrids(selection(), { filters: filters, offset: offset, limit: INTERACTION_WINDOW }).then(function (page) {
        if (destroyed || view().interactionWindowToken !== token || view().keys.interactions !== key || view().interactions !== interactions) {
          return false;
        }
        interactions.offset = page.offset || offset;
        interactions.rows = page.rows || [];
        interactions.total = page.total;
        return true;
      });
    }

    // query.datasetIds reads those datasets instead of the header's scope
    // (the Contact Map's one dataset).
    function queryHybrids(query) {
      if (!hasSelection()) {
        return Promise.resolve({ total: 0, offset: 0, rows: [] });
      }
      const options = Object.assign({}, query || {});
      const ids = Array.isArray(options.datasetIds) && options.datasetIds.length ? options.datasetIds : null;
      delete options.datasetIds;
      return provider.queryHybrids(ids ? { datasetIds: ids } : selection(), options);
    }

    function findRecord(index) {
      const target = String(index);
      const current = view();
      const candidates = [];
      if (current.selectedRecord && current.selectedRecord.record) candidates.push(current.selectedRecord.record);
      if (current.structureSelectedRecord && current.structureSelectedRecord.record) candidates.push(current.structureSelectedRecord.record);
      const lists = [current.interactions && current.interactions.rows, current.structureRecords, current.report && current.report.filteredSample];
      lists.forEach(function (list) { if (Array.isArray(list)) Array.prototype.push.apply(candidates, list); });
      return candidates.find(function (record) { return record && String(record.index) === target; }) || null;
    }

    function destroy() {
      destroyed = true;
      cancelComparisonJob();
      if (unsubscribe) {
        unsubscribe();
        unsubscribe = null;
      }
      Object.keys(pending).forEach(function (name) { delete pending[name]; });
    }

    return {
      setProvider: setProvider,
      getProvider: function () { return provider; },
      setSelection: setSelection,
      ensure: ensure,
      invalidate: function () { invalidate(); scheduleNotify("invalidate"); },
      isLoading: isLoading,
      loadInteractionWindow: loadInteractionWindow,
      queryHybrids: queryHybrids,
      findRecord: findRecord,
      destroy: destroy
    };
  }

  root.Hyb2PageData = {
    PAGE_IDS: PAGE_IDS,
    INTERACTION_WINDOW: INTERACTION_WINDOW,
    createController: createController,
    initialisePageState: initialisePageState,
    freshView: freshView,
    referenceLength: referenceLength,
    coordinateLimit: coordinateLimit,
    regionLimits: regionLimits,
    hasReference: hasReference,
    syncComparisonDatasets: syncComparisonDatasets
  };
}(typeof window !== "undefined" ? window : globalThis));
