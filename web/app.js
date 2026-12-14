/*
 * HYB2 Web Lite application controller.
 *
 * The website, auto-mounted on #app: landing page, uploads, sidebar
 * navigation, hash routing and help pages. Parsed files are registered in a
 * BrowserProvider (data-provider.js).
 *
 * Analysis pages read their data exclusively through the DataProvider via
 * page-data.js; only this shell reads files.
 */
(function () {
  "use strict";

  let app = null;
  const numberFormatter = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2 });
  const percentFormatter = new Intl.NumberFormat("en-US", { style: "percent", maximumFractionDigits: 1 });
  // The included example (example.js): files are fetched only when it is used.
  const example = window.Hyb2Example || null;

  // the address K9's Desktop links point at (see syncRoute)
  const DESKTOP_HASH = "#hyb2-desktop";
  // the route before the last hash change, put back after #hyb2-desktop
  let lastRouteHash = "";
  // a workspace address met before any data was loaded (see syncRoute)
  let pendingRouteHash = "";
  // where focus goes when the Desktop drawer closes: the link that opened it
  let desktopReturnSelector = null;
  let renderedDialog = null;

  const state = {
    activePage: "landing",
    analysisEntered: false,
    dialog: null,
    file: null,
    summary: null,
    records: [],
    fasta: null,
    filters: null,
    interactionScrollTop: 0,
    selectedRecordIndex: null,
    contact: null,
    region: null,
    viewpoint: null,
    comparison: null,
    structure: null,
    worker: null,
    structureWorker: null,
    comparisonParsers: new Set(),
    comparisonLoadSession: null,
    parseSession: null,
    fastaLoadSession: null,
    exampleLoadSession: null,
    // the example's second stage (replicates, arc map files) after the
    // primary HYB is parsed: { stage, done, total, error, ready }
    exampleSetup: null,
    landingFastaFile: null,
    // a raw-read file dropped where a HYB file goes: { name, kind } (A17)
    rawReads: null,
    loading: null,
    error: null,
    // dark by default; the theme button switches, and a restored session
    // keeps the visitor's choice
    theme: "light",
    density: "comfortable",
    toastTimer: null,
    pointerActionPending: false,
    pendingCommittedInputRender: false,
    // Provider-facing view model (see page-data.js).
    selection: null,
    datasets: [],
    reference: null,
    view: null
  };
  const PRIMARY_DATASET_ID = "primary";
  let provider = null;
  let pageData = null;
  let renderedPage = null;
  let dataWaitToken = 0;
  let committedInputRenderTimer = null;
  let pointerSelect = null;
  // the select a key was pressed on since it took focus (its list may be open)
  let keyedSelect = null;
  // Display settings remembered in this browser (restoreDisplayPreferences)
  const DISPLAY_KEYS = { theme: "hyb2-web-theme", density: "hyb2-web-density" };
  const DISPLAY_VALUES = { theme: ["light", "dark"], density: ["comfortable", "compact"] };
  // actions pressed while the page's data catches up with an edit, run in
  // order once it is current
  let actionsAwaitingData = [];
  // a clipboard write started in the click, waiting for its text (copyText)
  let clipboardSlot = null;
  // the control render() must leave mounted, set by redrawKeepingFocus()
  let renderKeep = null;
  // the nav button pressed from the keyboard, focused again on its page
  let pendingNavFocus = null;
  // the text field in focus and the value it last held committed
  let typedEntry = null;
  // the field whose uncommitted text a redraw has already shown on the page
  let typingShown = null;
  let typingRedrawTimer = null;

  const analysisPages = [
    { id: "overview", label: "Overview", shortLabel: "OV" },
    { id: "interactions", label: "Interactions", shortLabel: "IX" },
    { id: "contact-map", label: "Contact map", shortLabel: "CM" },
    { id: "viewpoint", label: "Viewpoint", shortLabel: "VP" },
    { id: "region", label: "Region explorer", shortLabel: "RX" },
    { id: "compare", label: "Compare", shortLabel: "CP" },
    { id: "structure", label: "RNA structure", shortLabel: "RS" }
  ];
  const reportPage = { id: "report", label: "Report", shortLabel: "RP" };
  const workspacePages = analysisPages.concat([reportPage]);

  // Folded sections (<details data-open-key>) keep their open state across
  // renders, which replace the whole page.
  window.Hyb2OpenSections = window.Hyb2OpenSections || Object.create(null);
  function handleSectionToggle(event) {
    const target = event.target;
    if (target && target.matches && target.matches("details[data-open-key]")) {
      window.Hyb2OpenSections[target.dataset.openKey] = target.open;
    }
  }

  const hostEvents = [
    ["pointerdown", handlePointerDown],
    ["click", handleClick],
    ["click", finishPointerAction],
    ["pointercancel", finishPointerAction],
    ["input", handleInput],
    ["change", handleChange],
    ["focusin", handleControlFocusIn],
    ["focusout", handleControlFocusOut],
    ["keydown", handleKeydown],
    ["dragover", handleDragOver],
    ["dragleave", handleDragLeave],
    ["drop", handleDrop]
  ];

  // ---- Mounting -----------------------------------------------------------

  // data-provider.js and page-data.js are listed in index.html before this file.
  function dependenciesReady() {
    return !!(window.Hyb2Provider && window.Hyb2PageData);
  }

  function unmount() {
    if (!app) {
      return;
    }
    clearCommittedInputRender();
    state.pointerActionPending = false;
    terminateParserWorker();
    if (window.Hyb2Structure) window.Hyb2Structure.terminate(state);
    cancelComparisonLoads();
    stopAnalysisWorkers();
    hostEvents.forEach(function (entry) { app.removeEventListener(entry[0], entry[1]); });
    app.removeEventListener("toggle", handleSectionToggle, true);
    window.removeEventListener("hashchange", handleHashChange);
    window.removeEventListener("hyb2:motion-change", handleMotionChange);
    window.removeEventListener("beforeunload", handleBeforeUnload);
    if (pageData) {
      pageData.destroy();
    }
    app.innerHTML = "";
    app.classList.remove("is-refreshing-data");
    app = null;
    pageData = null;
    provider = null;
    renderedPage = null;
  }

  function resetDataState() {
    state.referenceOnly = false;
    state.file = null;
    state.summary = null;
    state.records = [];
    state.primarySummary = null;
    state.fasta = null;
    state.filters = null;
    state.interactionScrollTop = 0;
    state.selectedRecordIndex = null;
    state.contact = null;
    state.region = null;
    state.viewpoint = null;
    state.comparison = null;
    resetAnalysisModules();
    state.structure = null;
    state.loading = null;
    state.error = null;
    state.dialog = null;
    state.selection = null;
    state.datasets = [];
    state.reference = null;
    state.view = window.Hyb2PageData.freshView();
  }

  // Mounts the website on `host` (a second mount replaces the first), with
  // its parsed files registered in a new BrowserProvider.
  function mount(host) {
    if (!host || typeof host.addEventListener !== "function") {
      throw new Error("Hyb2Web.mount needs a host element.");
    }
    if (!dependenciesReady()) {
      throw new Error("Load data-provider.js and page-data.js before mounting.");
    }
    unmount();
    app = host;
    provider = new window.Hyb2Provider.BrowserProvider();
    resetDataState();
    state.analysisEntered = false;
    state.activePage = "landing";
    restoreDisplayPreferences();
    pageData = window.Hyb2PageData.createController({
      state: state,
      onUpdate: function () { redrawKeepingFocus(); }
    });
    pageData.setProvider(provider);
    app.addEventListener("toggle", handleSectionToggle, true);
    app.addEventListener("pointerdown", handlePointerDown);
    app.addEventListener("click", handleClick);
    app.addEventListener("click", finishPointerAction);
    app.addEventListener("pointercancel", finishPointerAction);
    app.addEventListener("input", handleInput);
    app.addEventListener("change", handleChange);
    app.addEventListener("focusin", handleControlFocusIn);
    app.addEventListener("focusout", handleControlFocusOut);
    app.addEventListener("keydown", handleKeydown);
    app.addEventListener("dragover", handleDragOver);
    app.addEventListener("dragleave", handleDragLeave);
    app.addEventListener("drop", handleDrop);
    window.addEventListener("hashchange", handleHashChange);
    window.addEventListener("hyb2:motion-change", handleMotionChange);
    window.addEventListener("resize", function () { revealActiveMobileNav(); });
    // the website keeps files and results only in tab memory
    window.addEventListener("beforeunload", handleBeforeUnload);
    syncRoute();
    render();
  }

  // Hyb2Confirm asks before a destructive action: it shows a dialog with
  // title, body (plain text), confirmLabel and optional cancelLabel, and calls onConfirm when the
  // user confirms. Cancel, Escape or a click outside close it and do nothing.
  let pendingConfirm = null;
  window.Hyb2Confirm = function (options) {
    pendingConfirm = options;
    state.dialog = "confirm";
    render();
  };

  // the scripts/verify checks mount the website on a stand-in host
  window.Hyb2Web = { mount: mount };

  // Website auto-mount on #app.
  (function autoMount() {
    const host = document.getElementById("app");
    if (!host) {
      return;
    }
    if (!dependenciesReady()) {
      host.textContent = "HYB2 analysis could not start: missing scripts";
      return;
    }
    mount(host);
  }());

  function syncRoute() {
    if (window.location.hash === "#main-content") {
      restoreRouteHash(lastRouteHash);
      return;
    }
    // #hyb2-desktop (a K9 Desktop link that reached the URL: opened in a new
    // tab, pasted, or clicked before a handler could stop it) is not a page:
    // open the Desktop drawer and put the previous address back, so the
    // routing below keeps the current page.
    if (window.location.hash === DESKTOP_HASH) {
      if (desktopEntriesShown()) {
        state.dialog = "desktop";
      }
      restoreRouteHash(lastRouteHash);
    }
    lastRouteHash = window.location.hash;
    const hash = window.location.hash.replace(/^#\/?/, "");
    const parts = hash.split("?");
    const route = parts[0];
    const query = new URLSearchParams(parts[1] || "");

    if (!state.summary || !state.analysisEntered) {
      state.activePage = "landing";
      // a reload loses the tab's data: a page address left in the URL would
      // name a page that is not shown. A workspace address (a reload, a
      // shared link) is kept for when the data is loaded again: Enter
      // analysis opens it, with its settings checked against that data.
      if (route && route !== "landing") {
        if (route.indexOf("workspace/") === 0) {
          pendingRouteHash = "#/" + hash;
        }
        restoreRouteHash("");
        lastRouteHash = "";
      }
      return;
    }

    if (state.referenceOnly && !["workspace/structure", "methods", "privacy", "file-format"].includes(route)) {
      state.activePage = "structure";
      lastRouteHash = "#/workspace/structure";
      restoreRouteHash(lastRouteHash);
      return;
    }
    if (!route || route === "workspace/overview") {
      state.activePage = "overview";
      return;
    }

    if (route.indexOf("workspace/") === 0) {
      const candidate = route.slice("workspace/".length);
      state.activePage = workspacePages.some(function (page) { return page.id === candidate; })
        ? candidate
        : "overview";
      if (state.activePage !== candidate) {
        restoreRouteHash("#/workspace/overview");
        lastRouteHash = "#/workspace/overview";
      }
      // A link carrying page settings (?rna=, ?partner=, ?type=, ...; Back
      // and Forward, a shared link) sets them; the plain page link
      // (sidebar, palette) keeps the ones already chosen.
      applyRouteQuery(state.activePage, query);
      return;
    }

    state.activePage = ["methods", "file-format", "privacy", "validation"].indexOf(route) > -1
      ? route
      : "overview";
    if (state.activePage !== route) {
      restoreRouteHash("#/workspace/overview");
      lastRouteHash = "#/workspace/overview";
    }
  }

  function openDesktopDrawer() {
    if (desktopEntriesShown()) {
      state.dialog = "desktop";
      render();
    }
  }

  function restoreRouteHash(hash) {
    try {
      window.history.replaceState(null, "", hash && hash !== DESKTOP_HASH ? hash : window.location.pathname + window.location.search);
    } catch (error) {
      // a sandboxed page may refuse to rewrite its URL
    }
  }

  // Files and results live only in this tab: closing or reloading it with
  // a HYB file, a FASTA or a parse in progress asks first. The empty
  // landing page leaves without a prompt.
  function hasUnsavedSession() {
    return !!(state.summary || state.fasta || state.loading || state.fastaLoadSession);
  }

  function handleBeforeUnload(event) {
    if (!hasUnsavedSession()) {
      return undefined;
    }
    event.preventDefault();
    // older browsers show the prompt only when returnValue is set
    event.returnValue = "";
    return "";
  }

  function handleMotionChange() {
    if (state.dialog === "display") renderKeepingDrawerFocus();
  }

  function handleHashChange() {
    const previousPage = state.activePage;
    // Back or Forward while a drawer is open leaves the drawer: it belongs
    // to the page it was opened on
    if (state.dialog && window.location.hash !== DESKTOP_HASH && window.location.hash !== "#main-content") {
      state.dialog = null;
    }
    syncRoute();
    render();
    if (previousPage !== state.activePage) {
      window.scrollTo(0, 0);
    }
  }

  // Starts any DataProvider fetches the visible page needs. Returns a Promise
  // while data is loading, otherwise null.
  function requestPageData() {
    if (!pageData) {
      return null;
    }
    if (!(state.summary && state.analysisEntered)) {
      return null;
    }
    const page = state.analysisEntered ? state.activePage : null;
    // the Report page reads every page's data: draw each part as it lands
    // instead of waiting for the slowest (the whole comparison)
    return pageData.ensure(page, page === "report" ? schedulePartialRender : null);
  }

  let partialRenderFrame = 0;
  function schedulePartialRender() {
    if (partialRenderFrame || state.activePage !== "report") {
      return;
    }
    partialRenderFrame = window.requestAnimationFrame(function () {
      partialRenderFrame = 0;
      if (state.activePage === "report") {
        redrawKeepingFocus({ immediate: true });
      }
    });
  }

  // A redraw that was not asked for by the control in focus: after a field
  // was committed, or when the page's data arrived. The control being used
  // stays mounted and the page is redrawn around it (swapAround): a field
  // being typed in keeps its text, caret and pending change, and a select in
  // use keeps its open list. Without such a control, or when the new page has
  // no matching place for it, the page is replaced and focus moves to the
  // new control with the same identity.
  function redrawKeepingFocus(options) {
    if (!app) {
      return;
    }
    const active = document.activeElement;
    const focused = focusIdentity(active);
    const select = selectInUse();
    const keep = select || (focused && isTextEntry(active) ? active : null);
    rememberOpenSections();
    const openMenus = openUnkeyedSections();
    const keeping = keep ? { node: keep, identity: focusIdentity(keep), required: !!select, kept: false } : null;
    renderKeep = keeping;
    const shownPage = renderedPage;
    try {
      render(options);
    } finally {
      renderKeep = null;
    }
    // a page that arrived with its data took focus itself (settleFocus)
    if (renderedPage !== shownPage) {
      typingShown = null;
      return;
    }
    reopenUnkeyedSections(openMenus);
    if (select) {
      // the select itself was left as it is: it is redrawn after its change
      // or when focus leaves it (handleChange, handleControlFocusOut)
      state.pendingCommittedInputRender = true;
      return;
    }
    if (focused && !(keeping && keeping.kept && keep === active)) {
      restoreFocus(focused, null);
    }
    // Pages read a field's text as it is typed, so this redraw may show
    // lengths and counts for half a number, or for the old one when typing
    // starts after it. Once the page was redrawn around a field, it follows
    // the typing in that field (handleInput) instead of waiting for it to
    // be left.
    typingShown = focused && isTextEntry(active) && document.activeElement === active ? active : null;
  }

  // RNA Structure's setup line, length and run check read the typed region
  // directly, so they follow typing there from the first key. Other pages
  // query their data on commit.
  function followTyping(element) {
    const live = element && element.dataset && element.dataset.feature === "structure-control";
    if (typingShown !== element && !live) {
      return;
    }
    if (typingRedrawTimer !== null) window.clearTimeout(typingRedrawTimer);
    typingRedrawTimer = window.setTimeout(function () {
      typingRedrawTimer = null;
      if (app && (typingShown === element || live) && document.activeElement === element && app.contains(element)) {
        redrawKeepingFocus();
      }
    }, 350);
  }

  // A drawer redrawn by one of its own controls (Display: theme, motion,
  // density) keeps focus on that control's place; the control may have
  // changed its action, so it is found by position in the page.
  function renderKeepingDrawerFocus() {
    const active = document.activeElement;
    const inDrawer = app && active && app.contains(active) && typeof active.closest === "function" && active.closest("[data-dialog]");
    const identity = inDrawer ? { tag: active.tagName, path: elementPath(active), id: active.id || "" } : null;
    render();
    if (!identity || (document.activeElement && document.activeElement !== document.body && app.contains(document.activeElement))) {
      return;
    }
    const again = (identity.id && document.getElementById(identity.id)) || findPlainControl(document, { tag: identity.tag, path: identity.path });
    if (again && typeof again.focus === "function") {
      again.focus({ preventScroll: true });
    }
  }

  // A press that opens or closes a section is followed by its toggle event
  // only a task later; a redraw in between would draw the section as it was.
  function rememberOpenSections() {
    if (!app || typeof app.querySelectorAll !== "function" || !window.Hyb2OpenSections) {
      return;
    }
    Array.from(app.querySelectorAll("details[data-open-key]")).forEach(function (section) {
      if (section.dataset.openKey) {
        window.Hyb2OpenSections[section.dataset.openKey] = section.open;
      }
    });
  }

  // Puts `markup` on the page. With a control to keep (redrawKeepingFocus)
  // the page is drawn around it. Returns false, with the page as it was,
  // when that control is a select in use and cannot be drawn around: the
  // page then waits for the select.
  function writePage(markup) {
    if (renderKeep && swapAround(app, markup, renderKeep)) {
      renderKeep.kept = true;
      announceRedraw();
      return true;
    }
    if (renderKeep && renderKeep.required) {
      return false;
    }
    const before = document.activeElement;
    const pressed = before && before !== document.body && app.contains(before) ? focusIdentity(before) : null;
    // a drawer's own controls are found again by renderKeepingDrawerFocus
    if (pressed && typeof before.closest === "function" && before.closest("[data-dialog]")) pressed.inDrawer = true;
    const lost = !before || before === document.body || !!pressed;
    app.innerHTML = markup;
    settleFocus(pressed, lost);
    return true;
  }

  // Replacing the page drops the control in focus to the document, and the
  // next Tab would start again at the brand link. On another page focus goes
  // to the nav button that was pressed (it keeps its place in the sidebar)
  // or to the page's main region, as after the command palette. On the same
  // page it goes to the control that replaced the one in focus. A drawer
  // opening or closing is left to interaction.js, which returns focus.
  function settleFocus(pressed, lost) {
    const active = document.activeElement;
    if (!lost || (active && active !== document.body && active.isConnected)) {
      return;
    }
    const pageNow = state.summary && state.analysisEntered ? state.activePage : null;
    const nav = pendingNavFocus;
    if (pageNow !== renderedPage) {
      pendingNavFocus = null;
      if (state.dialog) {
        return;
      }
      const navButton = nav && nav.page === pageNow
        ? app.querySelector(nav.place + ' [data-action="navigate"][data-page="' + nav.page + '"]')
        : null;
      const target = navButton && navButton.getClientRects().length ? navButton : document.getElementById("main-content");
      if (target && typeof target.focus === "function") {
        target.focus({ preventScroll: true });
      }
      return;
    }
    if (pressed && !pressed.inDrawer && (state.dialog || null) === (renderedDialog || null)) {
      restoreFocus(pressed, null, { preventScroll: true });
    }
  }

  // A redraw around a kept control leaves #app's own children in place, so
  // the render hooks that watch them (interaction.js decorate: header
  // Search button, sidebar key hints; motion.js) are told by this event.
  function announceRedraw() {
    if (typeof app.dispatchEvent === "function" && typeof window.CustomEvent === "function") {
      app.dispatchEvent(new window.CustomEvent("hyb2:redrawn"));
    }
  }

  // Menus and other sections without a data-open-key are not part of the
  // page's stored state: a redraw the user did not ask for draws them closed.
  // The open ones are found again by their class and position.
  function unkeyedSections() {
    return app && typeof app.querySelectorAll === "function"
      ? Array.from(app.querySelectorAll("details:not([data-open-key])"))
      : [];
  }

  function openUnkeyedSections() {
    const sections = unkeyedSections();
    return sections.map(function (section, index) {
      return section.open ? { index: index, className: section.className, count: sections.length } : null;
    }).filter(Boolean);
  }

  function reopenUnkeyedSections(open) {
    if (!open.length) {
      return;
    }
    const sections = unkeyedSections();
    open.forEach(function (entry) {
      const section = sections[entry.index];
      if (section && sections.length === entry.count && section.className === entry.className && !section.open) {
        section.open = true;
      }
    });
  }

  function syncAttributes(element, twin) {
    Array.from(element.attributes).forEach(function (attribute) {
      if (!twin.hasAttribute(attribute.name)) element.removeAttribute(attribute.name);
    });
    Array.from(twin.attributes).forEach(function (attribute) {
      if (element.getAttribute(attribute.name) !== attribute.value) element.setAttribute(attribute.name, attribute.value);
    });
  }

  // Draws `markup` in `host` without detaching keeping.node: the node and its
  // ancestors stay (the ancestors take the new attributes) and everything
  // beside them is replaced. Detaching a field fires its change and blur
  // events and drops its caret; detaching a select closes its list. Returns
  // false, with the page untouched, when the new page has no control of the
  // same identity at the same depth, or holds another value for a field the
  // user has not edited.
  function swapAround(host, markup, keeping) {
    const keep = keeping.node;
    if (!keep || typeof document.createElement !== "function" || typeof host.contains !== "function" || !host.contains(keep)) {
      return false;
    }
    const template = document.createElement("template");
    template.innerHTML = markup;
    const fresh = template.content;
    const twin = fresh ? findControl(fresh, keeping.identity) : null;
    if (!twin || twin.tagName !== keep.tagName || twin.type !== keep.type) {
      return false;
    }
    if (isTextEntry(keep) && !keeping.identity.dirty && keep.value !== twin.value) {
      return false;
    }
    const kept = [];
    const twins = [];
    for (let node = keep; node && node !== host; node = node.parentNode) kept.push(node);
    for (let node = twin; node && node !== fresh; node = node.parentNode) twins.push(node);
    if (kept.length !== twins.length || kept.some(function (node, index) { return node.tagName !== twins[index].tagName; })) {
      return false;
    }
    let parent = host;
    let freshParent = fresh;
    for (let index = kept.length - 1; index >= 0; index -= 1) {
      const stay = kept[index];
      const stayTwin = twins[index];
      while (parent.firstChild !== stay) parent.removeChild(parent.firstChild);
      while (parent.lastChild !== stay) parent.removeChild(parent.lastChild);
      while (freshParent.firstChild !== stayTwin) parent.insertBefore(freshParent.firstChild, stay);
      while (stayTwin.nextSibling) parent.appendChild(stayTwin.nextSibling);
      // a select in use is left exactly as it is
      if (index > 0 || isTextEntry(stay)) syncAttributes(stay, stayTwin);
      parent = stay;
      freshParent = stayTwin;
    }
    return true;
  }

  // options.immediate: draw now with the data on hand (and again when the
  // rest arrives), for changes that only concern the page itself, such as
  // the Report page's step selection and export panel
  function render(options) {
    if (!app) {
      return;
    }
    const token = ++dataWaitToken;
    updateRouteQuery();
    let pendingData = requestPageData();
    // RNA Structure's untouched default setup is settled once its data is
    // current (analysis-pages.js syncDefaultStructureEvidence). A changed
    // evidence mode needs other data, asked for at once. The Report shows
    // the same setup, so it is settled there as well.
    if (!pendingData && (state.activePage === "structure" || state.activePage === "report") && state.analysisEntered && state.summary && state.structure &&
        window.Hyb2Pages && window.Hyb2Pages.syncDefaultStructureEvidence && window.Hyb2Pages.syncDefaultStructureEvidence(state)) {
      pendingData = requestPageData();
    }
    if (pendingData) {
      pendingData.then(function () {
        if (token !== dataWaitToken) {
          return;
        }
        redrawKeepingFocus();
      });
      // Keep the current page on screen while its data refreshes instead of
      // flashing placeholders (provider calls are async even in the browser).
      if (renderedPage && renderedPage === state.activePage && !(options && options.immediate)) {
        app.classList.add("is-refreshing-data");
        refreshHeaderScope();
        return;
      }
    }
    app.classList.remove("is-refreshing-data");
    const workspaceOpen = !!state.summary && state.analysisEntered;
    const previousNav = typeof app.querySelector === "function" ? app.querySelector(".mobile-nav") : null;
    const navScrollLeft = previousNav ? previousNav.scrollLeft : 0;
    const previousPage = renderedPage;
    // the theme is set first: cards that read theme colours while building
    // their markup (the arc map) must see the new one
    document.documentElement.dataset.theme = state.theme;
    if (!writePage(workspaceOpen ? renderWorkspace() : renderLanding())) {
      return;
    }
    renderedPage = workspaceOpen ? state.activePage : null;
    announceStatus();
    if (workspaceOpen) {
      revealActiveMobileNav(navScrollLeft, previousPage !== renderedPage);
    }
    app.dataset.density = state.density;
    const themeColor = document.querySelector('meta[name="theme-color"]');
    if (themeColor) {
      themeColor.setAttribute("content", state.theme === "dark" ? "#132c47" : "#f3f7f8");
    }
    document.title = workspaceOpen
      ? pageTitle(state.activePage) + " · HYB2 Web Lite"
      : "HYB2 Web Lite";

    if (workspaceOpen && window.Hyb2UI) {
      window.Hyb2UI.afterRender(state, featureApi());
    }
    if (workspaceOpen && state.activePage === "report" && window.Hyb2Report && typeof window.Hyb2Report.afterRender === "function") {
      window.Hyb2Report.afterRender(state, featureApi());
    }
    returnFocusFromDesktopDrawer();
  }

  // interaction.js gives focus back to the first control with the opener's
  // action, which for several Desktop links (or a header entry hidden on
  // phones) is not the one that was used: a frame later, focus that one.
  function returnFocusFromDesktopDrawer() {
    const closed = renderedDialog === "desktop" && state.dialog !== "desktop";
    renderedDialog = state.dialog;
    if (!closed || !desktopReturnSelector) {
      return;
    }
    const selector = desktopReturnSelector;
    desktopReturnSelector = null;
    if (typeof window.requestAnimationFrame !== "function") {
      return;
    }
    window.requestAnimationFrame(function () {
      const target = app && app.querySelector(selector);
      if (target && target.getClientRects().length && !target.closest("[data-dialog]")) {
        target.focus({ preventScroll: true });
      }
    });
  }

  function renderLanding() {
    return [
      '<div class="landing">',
      '  <header class="landing-header">',
      renderBrand(),
      '    <div class="header-actions">',
      '      <button class="local-chip" type="button" data-action="open-privacy" title="What stays on this device">Local only</button>',
      desktopEntriesShown() ? '      <button class="text-button desktop-entry" type="button" data-action="open-desktop">Desktop app</button>' : "",
      '      <button class="text-button" type="button" data-action="open-help">Help</button>',
      renderDisplayButton(),
      "    </div>",
      "  </header>",
      '  <main id="main-content" tabindex="-1" class="landing-main">',
      '    <section class="landing-copy" aria-labelledby="landing-title">',
      '      <span class="eyebrow" data-scramble>RNA–RNA interaction analysis · HYB files</span>',
      '      <h1 id="landing-title" aria-label="HYB2 Web Lite. Explore locally."><span class="headline-line" aria-hidden="true"><span class="headline-inner">HYB2 Web Lite.</span></span><span class="headline-line headline-accent" aria-hidden="true"><span class="headline-inner">Explore locally.</span></span></h1>',
      '      <p class="landing-lede">Inspect RNA–RNA interactions, validate records, compare conditions and fold RNA structures, all in this browser tab.</p>',
      '      <ul class="promise-list">',
      "        <li>No account needed</li>",
      "        <li>Built for HYB-format interaction records</li>",
      "      </ul>",
      '      <figure class="hero-stage" data-hero-stage aria-label="Illustrative arc diagram: many chimeric reads below the sequence, the structure predicted from them above">',
      '        <figcaption class="hero-stage-caption"><span class="hero-stage-live">Illustrative</span><span>Predicted structure above · chimeric reads below</span></figcaption>',
      '        <div class="hero-stage-canvas" data-hero-canvas></div>',
      '        <div class="hero-stage-hud" aria-hidden="true"><span>Chimeric reads <strong data-hero-reads>0</strong></span><span data-hero-probe>Hover the sequence</span></div>',
      "      </figure>",
      "    </section>",
      '    <section class="landing-panel" aria-label="Open a HYB file">',
      renderFilePanel(),
      "    </section>",
      renderWaysToRun(),
      "  </main>",
      renderDialog(),
      renderToast(),
      "</div>"
    ].join("");
  }

  // What the first rejected line looked like, for the parse error.
  function describeParseProblem(problem) {
    const content = String(problem.content || "");
    const columns = content ? content.split("\t").length : 0;
    let text = "Line " + problem.line + ": " + problem.error;
    if (/tab-separated columns/.test(problem.error || "")) {
      text += " (found " + columns + (columns === 1 ? " column" : " columns") + (content.indexOf("\t") === -1 ? "; no tab characters" : "") + ")";
    }
    return text + ".";
  }

  // the parse-error hint; renderFilePanel adds the raw-reads sentence (A16)
  function hybFormatHint() {
    return "A HYB line has 15 or more tab-separated columns: read ID, sequence, ΔG, then name and coordinates of each arm, as written by the hyb pipeline or HYB2 Desktop.";
  }

  // One sentence wherever raw reads come up (drop zone, parse error, Help):
  // K9's "raw-reads" link to the Desktop drawer.
  function rawReadsSentenceHtml() {
    const kit = desktopKit();
    if (!kit) {
      return "Raw FASTQ, FASTA or SAM reads need HYB2 Desktop first; it turns them into .hyb files.";
    }
    return kit.cta("raw-reads");
  }

  // K9 (web/ui-kit.js) holds every fact about HYB2 Desktop; some tests load
  // the pages without the kit, and then no Desktop entry is drawn.
  function desktopKit() {
    return window.Hyb2UiKit && window.Hyb2UiKit.desktop || null;
  }

  function desktopEntriesShown() {
    return !!desktopKit();
  }

  function formatNt(value) {
    return Number(value).toLocaleString("en-US") + " nt";
  }

  // "Two ways to run HYB2": Web and HYB2 Desktop side by side, one row
  // per question (where to start, pipeline, analysis, CPLfold, install, data).
  // Replaces the Desktop and Browser capabilities cards under the hero.
  function renderWaysToRun() {
    if (!desktopEntriesShown()) {
      return "";
    }
    const kit = desktopKit();
    const row = function (label, value) {
      return '<p class="ways-row"><span class="ways-label">' + escapeHtml(label) + '</span><span class="ways-value">' + value + "</span></p>";
    };
    const canChoose = !state.loading && !state.error && !state.summary && !state.rawReads;
    return [
      '<section class="landing-ways" aria-labelledby="landing-ways-title">',
      '  <h2 id="landing-ways-title" class="landing-ways-title">Two ways to run HYB2</h2>',
      '  <div class="ways-grid">',
      '    <section class="ways-col ways-web" aria-labelledby="ways-web-title">',
      '      <header class="ways-head"><h3 id="ways-web-title">HYB2 Web Lite</h3><span class="ways-where">in this browser</span></header>',
      row("Start from", ".hyb or .hyb.gz files"),
      row("Pipeline", '<span aria-hidden="true">—</span><span class="visually-hidden">None; it reads finished .hyb files</span>'),
      row("Analysis", "All analysis pages"),
      row("CPLfold", "Up to " + formatNt(kit.limits.webCplfoldNt) + " after a capacity test"),
      row("Install", "None"),
      row("Data", "Stays in this browser tab"),
      '      <div class="ways-actions">',
      canChoose ? '        <button class="button" type="button" data-action="choose-hyb">Choose HYB file</button>' : "",
      renderBrowserCheck(),
      "      </div>",
      "    </section>",
      '    <section class="ways-col ways-desktop" aria-labelledby="ways-desktop-title">',
      '      <header class="ways-head"><h3 id="ways-desktop-title">' + escapeHtml(kit.name) + '</h3><span class="ways-where">on your computer</span></header>',
      row("Start from", "Raw reads: FASTQ, FASTA or SAM, plus a reference"),
      row("Pipeline", "Bowtie2 mapping → hybrid calling → QC → .hyb"),
      row("Analysis", "The same pages, saved as projects on disk"),
      row("CPLfold", "Set by memory, " + kit.limits.cplfoldText + "; native, no capacity test"),
      row("Install", kit.downloadsAvailable ? "An installer, below" : "An installer, not public yet"),
      row("Data", "Stays on this computer, works offline"),
      '      <div class="ways-actions">',
      renderDesktopDownloads(),
      "      </div>",
      "    </section>",
      "  </div>",
      "</section>"
    ].join("");
  }

  // The four browser checks that used to be the "Browser capabilities" card.
  function renderBrowserCheck() {
    const hasFiles = typeof window.File !== "undefined" && typeof window.FileReader !== "undefined";
    const hasWorker = typeof window.Worker !== "undefined";
    const hasWasm = typeof window.WebAssembly !== "undefined";
    const supported = [hasFiles, hasWorker, hasWasm, hasWorker && hasWasm].filter(Boolean).length;
    const status = function (ready, label, supportedLabel) {
      return '<li class="web-capability-item"><span class="web-capability-dot' + (ready ? ' is-ready' : '') + '" aria-hidden="true"></span><span>' + label + '</span><strong>' + (ready ? (supportedLabel || 'Supported') : 'Unavailable') + '</strong></li>';
    };
    return [
      '<details class="ways-browser-check" data-open-key="landing-browser-check"' + (window.Hyb2OpenSections && window.Hyb2OpenSections["landing-browser-check"] ? " open" : "") + ">",
      '<summary>Browser check <span class="ways-check-chip">' + (supported === 4 ? "all 4 supported" : supported + " of 4 supported") + "</span></summary>",
      '<ul class="web-capability-list">',
      status(hasFiles, 'File reading'),
      status(hasWorker, 'Background parsing workers'),
      status(hasWasm, 'ViennaRNA WebAssembly folding', 'Load on first run'),
      status(hasWorker && hasWasm, 'CPLfold Pyodide worker', 'Load on first run'),
      '</ul>',
      '<p class="web-capability-note">Folding engines load and are checked when first used; CPLfold capacity is measured on the RNA structure page.</p>',
      "</details>"
    ].join("");
  }

  // Where to get HYB2 Desktop (A14). With the installers public (K9
  // downloadsAvailable): one "Download for <this system>" button, the other
  // systems as plain links (Linux .deb and .tar.gz together), the systems
  // without an installer, a first-launch note for the unsigned app,
  // checksums and release notes. While they are not public, it says so,
  // lists the planned installers and links nowhere.
  function renderDesktopDownloads(options) {
    const kit = desktopKit();
    const settings = options || {};
    const platforms = kit.downloadsAvailable
      ? kit.platforms.filter(function (item) { return kit.downloadUrl(item); })
      : kit.platforms;
    const groups = [
      { os: "mac", name: "macOS" },
      { os: "windows", name: "Windows" },
      { os: "linux", name: "Linux" }
    ].map(function (group) {
      group.platforms = platforms.filter(function (item) { return item.os === group.os; });
      return group;
    }).filter(function (group) { return group.platforms.length; });

    if (!kit.downloadsAvailable) {
      const planned = groups.map(function (group) {
        return group.platforms.length > 1
          ? group.name + " (" + group.platforms.map(function (item) { return item.label.split(" · ").pop(); }).join(", ") + ")"
          : group.platforms[0].label;
      });
      return [
        '<div class="desktop-downloads is-unavailable">',
        '<p class="desktop-downloads-status"><strong>' + escapeHtml(kit.notAvailable) + "</strong>" + (settings.tagline === false ? "" : " " + escapeHtml(kit.tagline)) + "</p>",
        '<p class="desktop-downloads-planned">Installers planned for ' + escapeHtml(planned.join(", ")) + ". " + escapeHtml(kit.unavailable) + "</p>",
        "</div>"
      ].join("");
    }

    const mine = kit.detectPlatform();
    const checksums = kit.checksumsUrl();
    const notes = kit.releaseNotesUrl();
    const link = function (item, primary) {
      return '<a class="' + (primary ? "button desktop-download-primary" : "desktop-download-link") + '" href="' + escapeAttribute(kit.downloadUrl(item)) +
        '" data-platform="' + escapeAttribute(item.id) + '"' + (primary ? "" : ' aria-label="Download for ' + escapeAttribute(item.label) + '"') + ">" +
        (primary ? "Download for " + escapeHtml(item.label) : escapeHtml(item.label.split(" · ").pop())) + "</a>";
    };
    let choices;
    if (mine) {
      const others = groups.map(function (group) {
        const items = group.platforms.filter(function (item) { return item.id !== mine.id; });
        return items.length ? '<span class="desktop-download-group"><span>' + escapeHtml(group.name) + "</span> " + items.map(function (item) { return link(item); }).join(" ") + "</span>" : "";
      }).filter(Boolean);
      choices = link(mine, true) +
        (others.length ? '<p class="desktop-download-others">Download for another system: ' + others.join('<span aria-hidden="true"> · </span>') + "</p>" : "");
    } else if (groups.length) {
      choices = '<div class="desktop-download-groups">' + groups.map(function (group) {
        return '<div class="desktop-download-group"><span>' + escapeHtml(group.name) + "</span>" +
          group.platforms.map(function (item) {
            return '<a class="button button-secondary button-compact desktop-download-link" href="' + escapeAttribute(kit.downloadUrl(item)) + '" data-platform="' + escapeAttribute(item.id) + '" aria-label="Download for ' + escapeAttribute(item.label) + '">Download ' +
              escapeHtml(group.os === "linux" ? item.label.split(" · ").pop() : "") + "</a>";
          }).join("") + "</div>";
      }).join("") + "</div>";
    } else {
      choices = '<p class="desktop-downloads-status">' +
        (notes ? "No installers are available for this release." : "No desktop releases have been published yet.") + "</p>";
    }
    const versions = desktopVersions(kit);
    const meta = [];
    if (checksums) meta.push('<a href="' + escapeAttribute(checksums) + '">Checksums (' + escapeHtml(kit.checksumsFile) + ")</a>");
    if (notes) meta.push('<a href="' + escapeAttribute(notes) + '">Release notes</a>');
    meta.push('<a href="' + escapeAttribute(kit.releasesUrl) + '">All releases</a>');
    return [
      '<div class="desktop-downloads">',
      versions.latest,
      choices,
      groups.length ? '<p class="desktop-download-unavailable">' + escapeHtml(kit.unavailable) + "</p>" : "",
      desktopFirstLaunch(platforms, checksums),
      '<p class="desktop-download-meta">' + meta.join('<span aria-hidden="true"> · </span>') + "</p>",
      versions.earlier,
      "</div>"
    ].join("");
  }

  function desktopFirstLaunch(platforms, checksums) {
    if (!platforms.length) return "";
    const hasMac = platforms.some(function (item) { return item.os === "mac"; });
    const hasWindows = platforms.some(function (item) { return item.os === "windows"; });
    const linuxInstall = platforms.filter(function (item) { return item.os === "linux"; }).map(function (item) {
      return item.id === "linux-deb" ? "install the .deb with <code>sudo apt install ./" + escapeHtml(item.file) + "</code>" :
        "unpack the .tar.gz and run <code>./hyb2-desktop</code> inside it";
    });
    return [
      '<details class="desktop-first-launch" data-open-key="desktop-first-launch"' + (window.Hyb2OpenSections && window.Hyb2OpenSections["desktop-first-launch"] ? " open" : "") + ">",
      "<summary>First launch (unsigned app)</summary>",
      hasMac || hasWindows ? "<p>HYB2 Desktop is not yet signed with an Apple or Microsoft developer certificate, so macOS and Windows warn the first time it opens." +
        (checksums ? " You can verify the download using the checksums below." : "") + "</p>" : "",
      hasMac ? "<p><strong>macOS:</strong> drag HYB2 Desktop to Applications and open it once; when macOS says it cannot verify the app, choose Done. Then, in System Settings → Privacy &amp; Security, scroll down, choose Open Anyway next to HYB2 Desktop and confirm with your password; later launches open normally. Or run <code>xattr -dr com.apple.quarantine \"/Applications/HYB2 Desktop.app\"</code> in Terminal.</p>" : "",
      hasWindows ? "<p><strong>Windows:</strong> if the browser holds the download, choose Keep. When SmartScreen shows “Windows protected your PC”, choose More info → Run anyway.</p>" : "",
      linuxInstall.length ? "<p><strong>Linux:</strong> " + linuxInstall.join(", or ") + ".</p>" : "",
      "</details>"
    ].join("");
  }

  // The latest version, over the downloads, and the earlier versions
  // (web/releases.js, written when the site is deployed), each with the
  // installers it has, in a closed <details> under them.
  function desktopVersions(kit) {
    const releases = kit.releases();
    if (!releases.length) {
      return { latest: "", earlier: "" };
    }
    const date = function (release) {
      const parsed = release.published ? new Date(release.published + "T00:00:00Z") : null;
      return parsed && !isNaN(parsed) ? parsed.toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" }) : "";
    };
    const versionLine = function (release) {
      const files = kit.platforms.filter(function (item) { return release.files.indexOf(item.file) !== -1; });
      const links = files.map(function (item) {
        return '<a class="desktop-download-link" href="' + escapeAttribute(kit.releaseDownloadUrl(release.tag, item)) + '" data-platform="' + escapeAttribute(item.id) +
          '" aria-label="Download ' + escapeAttribute(release.tag) + " for " + escapeAttribute(item.label) + '">' + escapeHtml(item.label) + "</a>";
      });
      links.push('<a class="desktop-download-link" href="' + escapeAttribute(kit.releaseNotesUrl(release)) + '">Release notes</a>');
      return '<li><span class="desktop-version-name">' + escapeHtml(release.tag) + "</span>" +
        (date(release) ? ' <span class="desktop-version-date">' + escapeHtml(date(release)) + "</span>" : "") +
        '<span class="desktop-version-links">' + links.join('<span aria-hidden="true"> · </span>') + "</span></li>";
    };
    const latest = releases[0];
    const earlier = releases.slice(1);
    return {
      latest: '<p class="desktop-download-version">Latest version <strong>' + escapeHtml(latest.tag) + "</strong>" + (date(latest) ? ", " + escapeHtml(date(latest)) : "") + "</p>",
      earlier: earlier.length ? '<details class="desktop-versions" data-open-key="desktop-versions"' + (window.Hyb2OpenSections && window.Hyb2OpenSections["desktop-versions"] ? " open" : "") + ">" +
        "<summary>Earlier versions (" + earlier.length + ")</summary>" +
        '<ul class="desktop-version-list">' + earlier.map(versionLine).join("") + "</ul></details>" : ""
    };
  }

  function renderBrand() {
    const logoAsset = state.theme === "dark"
      ? (window.HYB2_ASSET_BASE || "./") + "assets/hyb2-logo-dark.png"
      : (window.HYB2_ASSET_BASE || "./") + "assets/hyb2-logo.png";
    return [
      '<a class="brand" href="#/" aria-label="HYB2 Web Lite home">',
      '  <span class="brand-mark"><img src="' + logoAsset + '" alt="HYB2" width="147" height="67"></span>',
      "  <span>",
      '    <span class="brand-name">Web</span>',
      '    <span class="brand-subtitle">Lite</span>',
      "  </span>",
      "</a>"
    ].join("");
  }

  function renderFilePanel() {
    if (state.loading) {
      return renderLoadingPanel();
    }

    if (state.error) {
      const error = state.error;
      return [
        '<div class="file-card"><div class="file-card-inner load-state">',
        '  <div class="parse-error" role="alert"><strong>' + escapeHtml(error.title) + "</strong><br>" +
          (error.fileName ? escapeHtml(error.fileName) + ": " : "") + escapeHtml(error.message) +
          (error.detail ? '<span class="parse-error-detail">' + escapeHtml(error.detail) + "</span>" : "") + "</div>",
        error.hint ? '  <p class="parse-error-hint">' + escapeHtml(error.hint) + (error.rawReadsHint && rawReadsSentenceHtml() ? " " + rawReadsSentenceHtml() : "") + "</p>" : "",
        '  <div class="dialog-actions load-error-actions">',
        '    <button class="quiet-button" type="button" data-action="reload-page">Reload page</button>',
        error.source === "example"
          ? '    <button class="button button-secondary" type="button" data-action="reset-file">Choose a file instead</button>' +
            '    <button class="button" type="button" data-action="load-example">Try again</button>'
          : '    <button class="button button-secondary" type="button" data-action="load-example">Try the example instead</button>' +
            '    <button class="button" type="button" data-action="reset-file">Choose another file</button>',
        "  </div>",
        "</div></div>"
      ].join("");
    }

    if (state.rawReads && !state.analysisEntered) {
      return renderRawReadsPanel();
    }

    if (state.summary && !state.analysisEntered) {
      return renderPreparedFilePanel();
    }

    const landingFastaFile = state.landingFastaFile;
    return [
      '<div class="file-card"><div class="file-card-inner">',
      '  <div class="file-card-header">',
      "    <div>",
      "      <h2>Start with interaction data</h2>",
      "      <p>Choose one HYB file; a reference FASTA is optional.</p>",
      "    </div>",
      "  </div>",
      '  <input id="hyb-file-input" class="visually-hidden" type="file" tabindex="-1" accept=".hyb,.txt,.gz,text/plain" aria-label="Choose a HYB file">',
      '  <input id="fasta-file-input" class="visually-hidden" type="file" tabindex="-1" accept=".fa,.fasta,.fna,.fas,text/plain" multiple aria-label="Choose an optional reference FASTA file">',
      '  <div class="dropzone" data-dropzone tabindex="0" aria-label="HYB input drop zone" aria-describedby="file-input-hint">',
      '    <div class="dropzone-content">',
      '      <span class="dropzone-kicker">HYB input</span>',
      '      <h3 class="dropzone-title">Drop a .hyb file here</h3>',
      '      <p class="dropzone-copy">or choose a file from this device</p>',
      '      <button class="button" type="button" data-action="choose-hyb">Choose HYB file</button>',
      '      <span id="file-input-hint" class="dropzone-hint">Accepts .hyb and tab-delimited .txt files (hyb pipeline output, 15+ columns per line), also gzip-compressed (.gz).</span>',
      rawReadsSentenceHtml() ? '      <p class="dropzone-desktop">' + rawReadsSentenceHtml() + "</p>" : "",
      "    </div>",
      "  </div>",
      renderExampleStrip(),
      '  <section class="reference-upload" aria-labelledby="reference-upload-title">',
      '    <div class="reference-upload-copy">',
      '      <span class="reference-upload-kicker">Optional reference</span>',
      '      <h3 id="reference-upload-title">Add a FASTA for RNA structure</h3>',
      '      <p>Fold a sequence on its own, or add a reference to your HYB data.</p>',
      "    </div>",
      '    <div class="reference-upload-actions">',
      '      <span class="reference-file-name' + (landingFastaFile ? "" : " is-empty") + '" title="' + escapeAttribute(landingFastaFile ? landingFastaFile.name : "No FASTA selected") + '">' + escapeHtml(landingFastaFile ? landingFastaFile.name : "No FASTA selected") + "</span>",
      '      <button class="button button-secondary button-compact" type="button" data-action="choose-fasta">' + (landingFastaFile ? "Replace FASTA" : "Choose FASTA") + "</button>",
      landingFastaFile ? '      <button class="button button-compact" type="button" data-action="fold-fasta">Open RNA structure</button><button class="quiet-button" type="button" data-action="remove-landing-fasta">Remove</button>' : "",
      "    </div>",
      "  </section>",
      '  <p class="privacy-note">Files are read and processed in this browser tab; nothing you load is uploaded.</p>',
      '  <p class="card-footnote">Recommended working size: up to 50&nbsp;MB. Larger files load in a background worker, so the page stays responsive.</p>',
      "</div></div>"
    ].join("");
  }

  function renderExampleStrip() {
    if (!example) {
      return "";
    }
    return [
      '  <section class="example-strip" aria-labelledby="example-title">',
      '    <div class="example-line">',
      '      <p id="example-title" class="example-line-copy"><strong>No data yet?</strong> Try the ZIKV virion example, ZAFR vs ZASI.</p>',
      '      <button class="button button-secondary" type="button" data-action="load-example">Try example</button>',
      "    </div>",
      '    <details class="example-more" data-open-key="landing-example"' + (window.Hyb2OpenSections && window.Hyb2OpenSections["landing-example"] ? " open" : "") + '>',
      '      <summary>What the example contains</summary>',
      '      <span class="example-badge">1-in-10 subset · 4 replicates</span>',
      '      <p class="example-copy">ZIKV virion RNA of the African lineage (ZAFR, replicates 1 and 2) and the Asian lineage (ZASI = ZILM, French Polynesian isolate, replicates 2 and 3): every 10th record of each replicate .hyb (133,457 records, 6.9&nbsp;MB compressed), each on its own genome. The primary file is ZAFR replicate 1; Compare gets all four replicates (10&#8209;nt bins, similarity minimum 10) and an arc map with CPLfold pseudoknot-free genome folds of both lineages and the NC_035889 gene track. Because the data are a subset, the results reproduce the method, not the published numbers.</p>',
      '      <div class="example-files" aria-label="Included example files">',
      example.downloads.map(function (item) {
        return '        <div class="example-file"><span class="example-file-kind">' + escapeHtml(item.kind) + '</span><code title="' + escapeAttribute(item.note) + '">' + escapeHtml(item.file) +
          '</code><a class="example-file-link" href="' + escapeAttribute(example.url(item.file)) + '" download aria-label="Download ' + escapeAttribute(item.file) + '">Download</a></div>';
      }).join(""),
      "      </div>",
      '      <p class="example-note">Fetched only when you start it; decompressed and parsed in this tab.</p>',
      "    </details>",
      "  </section>"
    ].join("");
  }

  function renderExampleSetup() {
    const setup = state.exampleSetup;
    if (!setup) {
      return "";
    }
    const text = setup.error
      ? "Example comparison setup stopped: " + setup.error
      : (setup.ready
        ? "Compare page ready: " + example.labels.A + " vs " + example.labels.B + ", two replicates each. Overview and Contact map start with " + example.labels.A + ". The original ZILM files are labelled ZASI."
        : setup.stage + (setup.total ? " (" + formatNumber(setup.done) + " of " + formatNumber(setup.total) + ")" : "") + "…");
    return '  <p class="prepared-file-note example-setup' + (setup.error ? " is-error" : "") + '" aria-live="polite"><strong>Example.</strong> ' + escapeHtml(text) + "</p>" +
      (setup.error
        ? '  <div class="load-error-actions example-setup-actions"><button class="quiet-button" type="button" data-action="reload-page">Reload page</button><button class="button button-secondary" type="button" data-action="load-example">Load the example again</button></div>'
        : "");
  }

  // The example's other files (replicates for Compare, arc map files) as
  // rows under the primary HYB and FASTA, so the list shows the whole
  // comparison and not only the primary dataset.
  function renderExampleFileRows() {
    const setup = state.exampleSetup;
    if (!example || !setup) {
      return "";
    }
    const datasets = state.comparison && state.comparison.datasets || [];
    const parsing = setup.stage === "Parsing the other replicates";
    const status = function (index) {
      if (setup.ready) {
        return '<span class="prepared-file-status is-ready">Ready</span>';
      }
      if (setup.error) {
        return '<span class="prepared-file-status is-error">Stopped</span>';
      }
      if (index !== undefined && !parsing) {
        return '<span class="prepared-file-status is-loading">' + (index < setup.done ? "Downloaded" : "Downloading…") + "</span>";
      }
      if (index !== undefined) {
        return '<span class="prepared-file-status is-loading">Parsing…</span>';
      }
      // the arc map files are loaded before the replicates are parsed
      return parsing
        ? '<span class="prepared-file-status is-ready">Ready</span>'
        : '<span class="prepared-file-status is-loading">Downloading…</span>';
    };
    const row = function (kind, file, detail, statusMarkup) {
      return [
        '    <div class="prepared-file-row prepared-file-row-example">',
        '      <span class="prepared-file-kind' + (kind === "HYB" ? " prepared-file-kind-hyb" : " prepared-file-kind-structure") + '">' + escapeHtml(kind) + "</span>",
        '      <div class="prepared-file-details"><strong title="' + escapeAttribute(file) + '">' + escapeHtml(file) + "</strong><span>" + escapeHtml(detail) + "</span></div>",
        "      " + statusMarkup,
        "    </div>"
      ].join("");
    };
    const rows = example.replicates.map(function (item, index) {
      const dataset = datasets.find(function (entry) { return entry.fileName === item.file; });
      const records = dataset && dataset.summary ? dataset.summary.validRecords : item.records;
      return row("HYB", item.file, item.label + " · Compare, condition " + item.condition + " (" + example.labels[item.condition] + ") · " + formatNumber(records) + " records", status(index));
    });
    [
      { file: example.arcMap.a, detail: "Arc map structure A · CPLfold genome fold, " + example.labels.A },
      { file: example.arcMap.b, detail: "Arc map structure B · CPLfold genome fold, " + example.labels.B },
      { file: example.arcMap.annotation, detail: "Arc map gene track · GenBank" }
    ].forEach(function (item) {
      rows.push(row(item.file.split(".").pop().toUpperCase(), item.file, item.detail, status()));
    });
    // Folded to one line: the review step stays short enough for Enter
    // analysis and the primary files to fit the first screen.
    const count = rows.length;
    const summaryStatus = setup.ready
      ? '<span class="prepared-file-status is-ready">Ready</span>'
      : (setup.error
        ? '<span class="prepared-file-status is-error">Stopped</span>'
        : '<span class="prepared-file-status is-loading">' + (parsing ? "Parsing…" : "Downloading…") + "</span>");
    const openKey = "prepared-example-files";
    return [
      '  <details class="prepared-file-list prepared-file-list-example" data-open-key="' + openKey + '"' + (window.Hyb2OpenSections && window.Hyb2OpenSections[openKey] ? " open" : "") + ' aria-label="Example files for the Compare page">',
      '    <summary class="prepared-file-row prepared-file-summary">',
      '      <span class="prepared-file-kind prepared-file-kind-structure">+' + count + "</span>",
      '      <div class="prepared-file-details"><strong>' + count + " files " + (setup.ready ? "loaded" : "loading") + " for Compare</strong><span>Example comparison " + escapeHtml(example.labels.A) + " vs " + escapeHtml(example.labels.B) + " · " + example.replicates.length + " more replicates, 2 arc map structures, gene track</span></div>",
      "      " + summaryStatus,
      "    </summary>",
      rows.join(""),
      "  </details>"
    ].join("");
  }

  function renderPreparedFilePanel() {
    const summary = state.primarySummary || state.summary || {};
    const fasta = state.fasta;
    const fastaLoad = state.fastaLoadSession;
    const loadingFile = fastaLoad && fastaLoad.file;
    const fastaFileName = loadingFile && loadingFile.name || (fasta && fasta.fileName) || "No FASTA selected";
    const mappedCount = fasta
      ? Object.keys(fasta.mapping || {}).filter(function (rna) { return fasta.mapping[rna]; }).length
      : 0;
    const sequenceCount = fasta && Array.isArray(fasta.sequences) ? fasta.sequences.length : 0;
    const fastaStatus = fastaLoad
      ? (fasta ? "Updating…" : "Reading…")
      : (fasta ? "Ready" : "Optional");
    const fastaDetail = fastaLoad
      ? "It keeps loading if you enter analysis now."
      : (fasta ? formatNumber(sequenceCount) + " sequence" + (sequenceCount === 1 ? "" : "s") + " · " + formatNumber(mappedCount) + " RNA mapping" + (mappedCount === 1 ? "" : "s") : "Needed for region sequences, reference-based RNA structure and full-reference Viewpoint.");
    return [
      '<div class="file-card"><div class="file-card-inner prepared-file-card">',
      '  <div class="file-card-header">',
      "    <div>",
      '      <span class="file-card-kicker">Step 1 complete</span>',
      '      <h2>Review files before analysis</h2>',
      '      <p>Check the HYB file and reference below.</p>',
      "    </div>",
      '    <span class="status-chip">Files ready</span>',
      "  </div>",
      '  <section class="prepared-next-step" aria-label="Enter analysis workspace">',
      '    <div><span class="file-card-kicker">Step 2</span><strong>Open the analysis workspace</strong><span>Start with Overview to check counts and data quality.</span></div>',
      '    <button class="button" type="button" data-action="enter-analysis">Enter analysis</button>',
      "  </section>",
      '  <section class="prepared-file-list" aria-label="Files ready for analysis">',
      '    <div class="prepared-file-row">',
      '      <span class="prepared-file-kind prepared-file-kind-hyb">HYB</span>',
      '      <div class="prepared-file-details"><strong title="' + escapeAttribute(summary.fileName || "HYB file") + '">' + escapeHtml(summary.fileName || "HYB file") + '</strong><span>' + (example && state.exampleSetup ? escapeHtml("Primary sample, condition " + example.primary.condition + " (" + example.labels[example.primary.condition] + ")") + " · " : "") + formatBytes(summary.fileSize) + " · " + formatNumber(summary.validRecords) + ' valid records</span></div>',
      '      <span class="prepared-file-status is-ready">Ready</span>',
      "    </div>",
      '    <div class="prepared-file-row prepared-file-row-reference">',
      '      <span class="prepared-file-kind prepared-file-kind-fasta">FASTA</span>',
      '      <div class="prepared-file-details"><strong' + (fasta || loadingFile ? "" : ' class="is-empty"') + ' title="' + escapeAttribute(fastaFileName) + '">' + escapeHtml(fastaFileName) + '</strong><span>' + escapeHtml(fastaDetail) + '</span></div>',
      '      <span class="prepared-file-status' + (fastaLoad ? " is-loading" : (fasta ? " is-ready" : " is-optional")) + '">' + fastaStatus + '</span>',
      (fasta && !fastaLoad ? '      <button class="button button-secondary button-compact" type="button" data-action="add-fasta" title="Add another genome\'s FASTA to this reference">Add FASTA</button>' : "") +
      '      <button class="button button-secondary button-compact" type="button" data-action="choose-fasta">' + (fasta || fastaLoad ? "Replace FASTA" : "Add FASTA") + '</button>',
      "    </div>",
      "  </section>",
      renderExampleFileRows(),
      '  <p class="prepared-file-note"><strong>FASTA is optional.</strong> Interactions and Contact map work without it. Select one FASTA per genome now or add it later in Data.</p>',
      renderExampleSetup(),
      '  <div class="prepared-file-actions"><button class="button button-secondary" type="button" data-action="reset-file">Choose another HYB</button></div>',
      '  <input id="fasta-file-input" class="visually-hidden" type="file" tabindex="-1" accept=".fa,.fasta,.fna,.fas,text/plain" multiple aria-label="Choose an optional reference FASTA file">',
      '  <p class="privacy-note">Files are read and processed in this browser tab; nothing you load is uploaded.</p>',
      "</div></div>"
    ].join("");
  }

  // The parse stage and a range notice (Interactions, Viewpoint, Region
  // explorer coordinates) are announced from one region outside #app
  // (index.html #hyb2-live-status): the page is redrawn on every change, and
  // a live region or alert drawn with it would be a new node each time,
  // announced again on every keystroke. Only a changed text is announced,
  // not every record count.
  function announceStatus() {
    if (typeof document === "undefined" || typeof document.getElementById !== "function") {
      return;
    }
    const rangeIssue = app && typeof app.querySelector === "function" ? app.querySelector("[data-range-issue]") : null;
    const text = state.loading && state.loading.stage
      ? state.loading.stage + "…"
      : (rangeIssue ? String(rangeIssue.textContent || "") : "");
    let region = document.getElementById("hyb2-live-status");
    if (!region) {
      if (!text || typeof document.createElement !== "function" || !document.body) {
        return;
      }
      region = document.createElement("div");
      region.id = "hyb2-live-status";
      region.className = "visually-hidden";
      region.setAttribute("role", "status");
      region.setAttribute("aria-live", "polite");
      document.body.appendChild(region);
    }
    if (region.textContent !== text) {
      region.textContent = text;
    }
  }

  function renderLoadingPanel() {
    const load = state.loading;
    const percent = Math.max(0, Math.min(100, load.percent || 0));
    const stages = [
      "Loading example files",
      "Reading file",
      "Detecting format",
      "Parsing HYB records",
      "Building summary"
    ];
    const stageIndex = load.stage === "Loading example files" ? 0 : load.stage === "Reading file" ? 1 : load.stage === "Detecting format" ? 2 : load.stage === "Building summary" ? 4 : 3;

    return [
      '<div class="file-card"><div class="file-card-inner load-state">',
      '  <p class="load-file-name" title="' + escapeAttribute(load.fileName) + '">' + escapeHtml(load.fileName) + "</p>",
      '  <p class="load-status">' + escapeHtml(load.stage) + "… · " + formatNumber(load.parsedRecords || 0) + " valid records found</p>",
      '  <div class="progress-bar" role="progressbar" aria-label="HYB parsing progress" aria-valuemin="0" aria-valuemax="100" aria-valuenow="' + percent + '"><span style="width:' + percent + '%"></span></div>',
      '  <ol class="parse-steps">',
      stages.map(function (stage, index) {
        const className = index < stageIndex ? " is-complete" : index === stageIndex ? " is-current" : "";
        return '<li class="parse-step' + className + '">' + stage + "</li>";
      }).join(""),
      "  </ol>",
      '  <p class="card-footnote" aria-live="polite">' + (load.totalBytes ? formatBytes(load.processedBytes || 0) + " of " + formatBytes(load.totalBytes || 0) + " read" : "Preparing the included example") + "</p>",
      "</div></div>"
    ].join("");
  }

  function renderWorkspace() {
    return [
      '<div class="workspace">',
      renderWorkspaceHeader(),
      renderSidebar(),
      '  <main id="main-content" tabindex="-1" class="workspace-main">',
      '    <div class="content-wrap">',
      renderPage(),
      "    </div>",
      "  </main>",
      renderMobileNav(),
      renderDialog(),
      '  <input id="hyb-file-input" class="visually-hidden" type="file" tabindex="-1" accept=".hyb,.txt,.gz,text/plain" aria-label="Replace HYB file">',
      '  <input id="comparison-file-input" class="visually-hidden" type="file" tabindex="-1" accept=".hyb,.txt,.gz,text/plain" multiple aria-label="Add HYB files for comparison">',
      '  <input id="fasta-file-input" class="visually-hidden" type="file" tabindex="-1" accept=".fa,.fasta,.fna,.fas,text/plain" multiple aria-label="Choose a reference FASTA file">',
      renderToast(),
      "</div>"
    ].join("");
  }

  function renderWorkspaceHeader() {
    const summary = state.summary;
    const scopePicker = renderHeaderDatasets();
    return [
      '  <header class="workspace-header">',
      '    <div class="workspace-header-left">',
      renderBrand(),
      '      <div class="header-file">',
      scopePicker ? "" : '        <span class="header-file-name" title="' + escapeAttribute(summary.fileName) + '">' + escapeHtml(summary.fileName) + "</span>",
      '        <span class="ready-chip">Ready</span>',
      scopePicker,
      "      </div>",
      "    </div>",
      '    <div class="toolbar-actions">',
      '      <button class="local-chip" type="button" data-action="open-privacy" title="What stays on this device">Local only</button>',
      '      <span class="toolbar-divider" aria-hidden="true"></span>',
      '      <button class="text-button" type="button" data-action="open-files">Data</button>',
      state.referenceOnly ? "" : '      <button class="text-button report-button" type="button" data-action="navigate" data-page="report">Report</button>',
      // asks first (the "clear" dialog); a phone shows only the icon
      '      <button class="text-button start-over-button" type="button" data-action="start-over" aria-label="Start over" title="Clear this analysis and return to the start page"><svg viewBox="0 0 20 20" aria-hidden="true" class="start-over-icon"><path d="M1.75 4v4.5h4.5"/><path d="M3.63 12.25a6.75 6.75 0 1 0 1.6-7.02L1.75 8.5"/></svg><span class="start-over-label">Start over</span></button>',
      '      <span class="toolbar-divider" aria-hidden="true"></span>',
      desktopEntriesShown() ? '      <button class="text-button desktop-entry" type="button" data-action="open-desktop">Desktop app</button>' : "",
      '      <button class="text-button" type="button" data-action="open-help">Help</button>',
      renderDisplayButton(),
      "    </div>",
      "  </header>"
    ].join("");
  }

  // Compare uses two slots. The analysis selection also includes conditions
  // outside those slots, and samples not assigned to a condition yet.
  function analysisSamples(datasets) {
    const comparison = state.comparison || {};
    const byId = new Map((comparison.datasets || []).map(d => [d.id, d]));
    return (datasets || state.datasets || []).filter(d => !(comparison.excludedDatasetIds || {})[d.id]).map(function (dataset) {
      const item = byId.get(dataset.id) || dataset;
      const condition = state.sampleGroups ? state.sampleGroups[dataset.id] : item.condition;
      return Object.assign({}, dataset, { label: item.label, condition: condition || "" });
    });
  }

  function conditionName(key) {
    if (state.sampleGroups) return key;
    return (key === "A" ? state.comparison.conditionALabel : state.comparison.conditionBLabel) || "Condition " + key;
  }

  function conditionGroups(datasets) {
    const groups = new Map();
    datasets.forEach(function (d) {
      if (!d.condition) return;
      if (!groups.has(d.condition)) groups.set(d.condition, []);
      groups.get(d.condition).push(d);
    });
    return Array.from(groups, function ([key, members]) {
      return { kind: "group:" + key, name: conditionName(key), members: members, value: members.map(d => d.id).join(",") };
    });
  }

  function analysisScopes() {
    const datasets = analysisSamples();
    if (datasets.length < 2) {
      return [];
    }
    const ids = function (list) { return list.map(function (dataset) { return dataset.id; }).join(","); };
    const scopes = [];
    const all = { value: ids(datasets), kind: "all", label: "All " + datasets.length + " samples merged" };
    conditionGroups(datasets).forEach(function (group) {
      if (group.members.length > 1 && group.members.length < datasets.length) {
        scopes.push({ value: group.value, kind: group.kind, label: group.name + " · " + group.members.length + " samples merged" });
      }
    });
    scopes.push(all);
    datasets.forEach(function (dataset) {
      scopes.push({ value: dataset.id, label: dataset.label || dataset.fileName || dataset.id });
    });
    return scopes;
  }

  function currentScopeValue() {
    return ((state.selection && state.selection.datasetIds) || [PRIMARY_DATASET_ID]).join(",");
  }

  function conditionButtons() {
    const samples = analysisSamples();
    const groups = conditionGroups(samples);
    if (samples.length < 2 || !groups.length) return "";
    return '<div class="condition-groups" role="group" aria-label="Select condition">' + groups.map(function (group) {
      const records = group.members.reduce(function (sum, d) { return sum + d.validRecords; }, 0);
      return '<button type="button" data-action="select-condition" data-kind="' + escapeAttribute(group.kind) + '" data-scope="' + escapeAttribute(group.value) + '" aria-pressed="' +
        (group.value === currentScopeValue()) + '"><strong>' + escapeHtml(group.name) +
        '</strong><span>' + formatNumber(records) + ' records · ' + group.members.length + (group.members.length === 1 ? '&nbsp;sample' : '&nbsp;samples') + '</span></button>';
    }).join("") + '</div>';
  }

  // The scope choices as <option>s, the current one selected; "" with fewer
  // than two datasets.
  function scopeOptionsMarkup() {
    const scopes = analysisScopes();
    if (!scopes.length) {
      return "";
    }
    const current = currentScopeValue();
    const options = scopes.some(function (scope) { return scope.value === current; })
      ? scopes : [{ value: current, label: state.summary && state.summary.fileName || "Current selection" }].concat(scopes);
    return options.map(function (scope) {
      return '<option value="' + escapeAttribute(scope.value) + '"' + (scope.value === current ? " selected" : "") + ">" + escapeHtml(scope.label) + "</option>";
    }).join("");
  }

  function scopeHelp() {
    return "Overview, Interactions, Contact map, Viewpoint, Region explorer and Report use this selection. RNA structure and Compare have separate controls.";
  }

  // With several datasets loaded the header chooses what the pages analyse.
  function renderHeaderDatasets() {
    const options = scopeOptionsMarkup();
    if (!options) {
      return "";
    }
    return '        <label class="header-scope"><span class="visually-hidden">Selected samples</span><select id="analysis-scope" title="' + scopeHelp() + '">' +
      options + "</select></label>";
  }

  // The same choice in the Data drawer. A phone's header has no room for the
  // select (responsive.css hides .header-file there), so the drawer is the
  // touch route to it; it is there at every width.
  function renderDrawerScope() {
    const options = scopeOptionsMarkup();
    if (!options) {
      return "";
    }
    const fields = analysisSamples().map(function (d) {
      return '<label class="control-field"><span>' + escapeHtml(d.label || d.fileName) + '</span><input type="text" data-group-sample="' + escapeAttribute(d.id) + '" value="' + escapeAttribute(d.condition ? conditionName(d.condition) : "") + '" placeholder="Unassigned"></label>';
    }).join("");
    return drawerSection("Selected samples", '<label class="control-field drawer-scope"><span class="visually-hidden">Selected samples</span><select id="analysis-scope-drawer">' + options + "</select></label>" +
      "<p>" + scopeHelp() + "</p>") + drawerSection("Conditions", '<p>Use the same name for replicates. Choose two groups on Compare.</p><div class="condition-editor">' + fields + '<button type="button" class="button" data-action="save-groups">Apply conditions</button></div>');
  }

  function compareGroupPicker() {
    if (!state.sampleGroups) return "";
    const names = conditionGroups(analysisSamples()).map(group => group.name);
    if (names.length < 2) return "";
    return '<div class="comparison-control-grid">' + state.compareGroups.map(function (chosen, i) {
      return '<label class="control-field"><span>Condition ' + (i ? 'B' : 'A') + '</span><select data-group-slot="' + i + '">' + names.map(function (name) {
        return '<option' + (name === chosen ? ' selected' : '') + '>' + escapeHtml(name) + '</option>';
      }).join("") + '</select></label>';
    }).join("") + '</div>';
  }

  function updateGroups(preferred) {
    const comparison = state.comparison;
    const names = conditionGroups(analysisSamples()).map(group => group.name);
    const keep = (preferred || []).filter(name => names.includes(name));
    const pair = keep.concat(names.filter(name => !keep.includes(name))).slice(0, 2);
    state.compareGroups = pair;
    comparison.conditionALabel = pair[0] || "Condition A";
    comparison.conditionBLabel = pair[1] || "Condition B";
    comparison.rnaBX = comparison.rnaBY = "";
    comparison.result = comparison.selection = null;
    window.Hyb2PageData.syncComparisonDatasets(state);
    pageData.invalidate();
    analyseAllLoaded();
    render();
  }

  // The header's scope list while the page keeps its old markup during a data
  // refresh: a scope or condition change shows at once.
  function refreshHeaderScope() {
    const current = typeof app.querySelector === "function" ? app.querySelector(".header-scope") : null;
    if (!current || (document.activeElement && document.activeElement.id === "analysis-scope")) {
      return;
    }
    const markup = renderHeaderDatasets();
    if (!markup) {
      return;
    }
    const holder = document.createElement("div");
    holder.innerHTML = markup.trim();
    if (holder.firstChild && holder.firstChild.outerHTML !== current.outerHTML) {
      current.replaceWith(holder.firstChild);
    }
  }

  // Analyse another set of datasets: its merged summary first (the pages
  // need one to draw), then page state that keeps what still applies
  // (carryScopeSettings); Compare, the arc-map files and the Structure setup
  // carry over.
  async function applyAnalysisScope(value, chosen, kind) {
    const ids = String(value || "").split(",").filter(Boolean);
    if (!ids.length || !provider) return;
    const request = state.scopeRequest = {};
    if (chosen) {
      state.analysisScopeChosen = true;
      state.analysisScopeKind = kind || scopeKind(ids.join(","));
    }
    if (ids.join(",") === currentScopeValue() && !state.contact.datasetId) return;
    const selection = { datasetIds: ids };
    const results = await Promise.all([provider.getSummary(selection), provider.listDatasets()]);
    if (state.scopeRequest !== request || !results[0]) {
      return;
    }
    const kept = { comparison: state.comparison, arcMap: state.arcMap, structure: state.structure };
    const previous = { filters: state.filters, region: state.region, viewpoint: state.viewpoint, contact: state.contact };
    state.summary = results[0];
    state.datasets = results[1] || [];
    window.Hyb2PageData.initialisePageState(state, state.summary);
    // Region Explorer and Viewpoint open on the primary file's RNA while it
    // is analysed, not on whichever merged RNA has the most records.
    if (ids.indexOf(PRIMARY_DATASET_ID) !== -1 && state.primarySummary && state.primarySummary !== state.summary) {
      state.region = window.Hyb2Data.defaultRegionState(state.primarySummary, null);
      state.viewpoint = window.Hyb2Data.defaultViewpointState(state.primarySummary, null);
    }
    state.comparison = kept.comparison;
    state.arcMap = kept.arcMap;
    if (kept.structure) {
      state.structure = kept.structure;
    }
    carryScopeSettings(previous, state.summary.rnaNames || []);
    pageData.setSelection(selection, { keepState: true });
    render();
    updateInteractionHash();
    showToast(state.contact.missingRna || "Analysing " + (ids.length === 1 ? "one sample" : ids.length + " samples merged") + ".");
  }

  // A scope change keeps each page's settings while its RNA is still in the
  // scope (results are recomputed). Settings whose RNA left the scope are
  // parked and come back on a later scope that has the RNA again, unless the
  // page was changed in between.
  const SCOPE_PARKED_KEYS = { filters: null, region: ["rna", "start", "end", "partner", "partnerStart", "partnerEnd", "overlap"], viewpoint: null, structure: ["rna", "start", "end"] };

  function scopeSnapshot(page, value) {
    const keys = SCOPE_PARKED_KEYS[page];
    const copy = {};
    Object.keys(value || {}).forEach(function (key) {
      if ((keys ? keys.indexOf(key) !== -1 : true) && key !== "results" && key !== "selection" && key !== "result") copy[key] = value[key];
    });
    return JSON.stringify(copy);
  }

  function carryScopeSettings(previous, scopeRnas) {
    const inScope = function (rna) { return !rna || scopeRnas.indexOf(rna) !== -1; };
    const parked = state.scopeParked || (state.scopeParked = {});
    if (previous.filters) {
      // the RNA filter is parked like the pages below; the others always stay
      state.filters = Object.assign({}, previous.filters, { rna: inScope(previous.filters.rna) ? previous.filters.rna : "" });
      state.filters = Object.assign({}, scopeSettings("filters", previous.filters) || state.filters);
      if (!inScope(state.filters.partner)) state.filters.partner = "";
    }
    if (previous.contact) {
      const old = previous.contact;
      const missing = [old.rnaX, old.rnaY].find(rna => !inScope(rna));
      const keepAxes = old.axesChosen && !missing;
      state.contact = Object.assign({}, previous.contact, {
        datasetId: "", axesChosen: keepAxes,
        rnaX: keepAxes ? old.rnaX : state.contact.rnaX, rnaY: keepAxes ? old.rnaY : state.contact.rnaY,
        missingRna: missing && old.axesChosen ? "No records for " + missing + " in this selection. Showing the most frequent pair." : "",
        matrix: null, selection: null, overviewSelection: null, zoomSelection: null, overviewView: null, zoomView: null, detailView: null
      });
    }
    ["region", "viewpoint"].forEach(function (page) {
      const before = previous[page];
      const settings = scopeSettings(page, before);
      if (settings) {
        state[page] = Object.assign({}, settings, { results: null });
        if (page === "viewpoint") state[page].selection = null;
        if (!inScope(state[page].partner)) {
          state[page].partner = "";
          if (page === "region") { state[page].partnerStart = ""; state[page].partnerEnd = ""; }
        }
      }
    });
    const structure = state.structure;
    if (structure) {
      const before = { rna: structure.rna, start: structure.start, end: structure.end };
      // a default region is parked as one (not a snapshot key), so it is
      // capped again when it comes back
      if (structure.defaultRegionEnd != null) before.defaultRegionEnd = structure.defaultRegionEnd;
      const region = window.Hyb2Data.defaultRegionState(state.summary, null);
      const settings = scopeSettings("structure", before);
      if (!settings && before.rna) {
        Object.assign(structure, { rna: region.rna, start: region.start, end: region.end, defaultRegionEnd: region.end });
        if (window.Hyb2Pages && window.Hyb2Pages.capDefaultStructureRegion) window.Hyb2Pages.capDefaultStructureRegion(structure);
        if (parked.structure) parked.structure.snapshot = scopeSnapshot("structure", structure);
      } else if (settings !== before) {
        // parked settings come back as they were left: the user's own
        // region stays as set, a default region is still a default
        delete structure.defaultRegionEnd;
        Object.assign(structure, settings);
        if (window.Hyb2Pages && window.Hyb2Pages.capDefaultStructureRegion) window.Hyb2Pages.capDefaultStructureRegion(structure);
      }
      if (structure.rna !== before.rna || structure.start !== before.start || structure.end !== before.end) {
        structure.result = null;
      }
    }

    // The settings a page keeps in the new scope: parked ones when the page
    // was left as the last scope change set it, else `before` while its RNA
    // is in the scope. null: the RNA left the scope; `before` is parked and
    // the caller's defaults stand.
    function scopeSettings(page, before) {
      const entry = parked[page];
      const untouched = !!entry && !!before && entry.snapshot === scopeSnapshot(page, before);
      if (entry && !untouched) {
        delete parked[page];
      }
      if (untouched && inScope(entry.settings.rna)) {
        delete parked[page];
        return entry.settings;
      }
      if (before && before.rna && inScope(before.rna)) {
        return before;
      }
      if (before && before.rna) {
        // still untouched since the last switch: keep the older parking
        parked[page] = { settings: untouched ? entry.settings : before, snapshot: null };
        const current = page === "structure" ? null : state[page];
        if (current) parked[page].snapshot = scopeSnapshot(page, current);
      }
      return null;
    }
  }

  // "All merged" or one condition's group, when that is the chosen scope (or
  // nothing was chosen: all), so the scope keeps following later changes.
  function scopeKind(value) {
    const match = analysisScopes().find(function (scope) { return scope.value === value; });
    return match && match.kind || null;
  }

  // Follow the chosen group as files arrive. Single samples stay selected.
  function analyseAllLoaded() {
    if ((state.analysisScopeChosen && !state.analysisScopeKind) || !provider || typeof provider.listDatasets !== "function") {
      return null;
    }
    // resolves true when the scope was re-applied
    const request = state.scopeRequest;
    return provider.listDatasets().then(function (datasets) {
      if (request !== state.scopeRequest) return false;
      const samples = analysisSamples(datasets);
      const groups = conditionGroups(samples);
      const group = state.analysisScopeChosen ? groups.find(g => g.kind === state.analysisScopeKind) : groups.length > 1 && groups[0];
      const value = group ? group.value : samples.map(d => d.id).join(",");
      if (value && value !== currentScopeValue()) {
        return applyAnalysisScope(value, false).then(function () { return true; });
      }
      return false;
    }).catch(function (error) { showToast("Could not update samples: " + error.message); return false; });
  }

  function renderSidebarDatasets() {
    const comparison = state.comparison || {};
    const others = (comparison.datasets || []).filter(function (dataset) { return dataset.id !== PRIMARY_DATASET_ID; });
    if (!others.length) {
      return "";
    }
    const label = function (condition) {
      return (condition === "B" ? comparison.conditionBLabel : comparison.conditionALabel) || "Condition " + (condition === "B" ? "B" : "A");
    };
    const count = function (condition) {
      return (comparison.datasets || []).filter(function (dataset) { return dataset.condition === condition; }).length;
    };
    return '      <span class="sidebar-file-info sidebar-file-compare" title="' + escapeAttribute(others.map(function (dataset) { return dataset.fileName; }).join(", ")) + '">Compare: ' + escapeHtml(label("A")) + " ×" + count("A") + " vs " + escapeHtml(label("B")) + " ×" + count("B") + "</span>";
  }

  function renderDisplayButton() {
    return '      <button class="icon-button display-button" type="button" data-action="open-display" aria-label="Display settings" title="Display settings"><svg viewBox="0 0 20 20" aria-hidden="true" class="display-icon"><circle cx="10" cy="10" r="2.6"/><path d="M10 2.5v2.2M10 15.3v2.2M2.5 10h2.2M15.3 10h2.2M4.7 4.7l1.6 1.6M13.7 13.7l1.6 1.6M4.7 15.3l1.6-1.6M13.7 6.3l1.6-1.6"/></svg></button>';
  }

  function renderSidebar() {
    const summary = state.summary;
    // the scope the pages analyse: its label when several datasets merge
    const scope = analysisScopes().find(function (item) { return item.value === currentScopeValue(); });
    const scopeName = scope && currentScopeValue().indexOf(",") !== -1 ? scope.label : summary.fileName;
    return [
      '  <aside class="sidebar" aria-label="Workspace navigation">',
      '    <div class="sidebar-file">',
      '      <span class="sidebar-label">Data</span>',
      '      <span class="sidebar-file-name" title="' + escapeAttribute(summary.fileName) + '">' + escapeHtml(scopeName) + "</span>",
      '      <span class="sidebar-file-info">' + formatBytes(summary.fileSize) + " · " + (state.referenceOnly ? formatNumber(state.fasta.sequences.length) + " sequences" : formatNumber(summary.validRecords) + " records") + "</span>",
      renderSidebarDatasets(),
      "    </div>",
      '    <nav class="sidebar-nav" aria-label="Analysis">',
      '      <span class="nav-label">Analysis</span>',
      analysisPages.filter(page => !state.referenceOnly || page.id === "structure").map(renderNavButton).join(""),
      "    </nav>",
      '    <nav class="sidebar-nav" aria-label="Session">',
      '      <span class="nav-label">Session</span>',
      renderActionNavButton("open-files", "Data", "DA"),
      state.referenceOnly ? "" : renderNavButton({ id: "validation", label: "Import check", shortLabel: "IC" }),
      state.referenceOnly ? "" : renderNavButton(reportPage),
      "    </nav>",
      '    <nav class="sidebar-nav" aria-label="Reference">',
      '      <span class="nav-label">Reference</span>',
      renderNavButton({ id: "methods", label: "Methods", shortLabel: "MT" }),
      renderNavButton({ id: "file-format", label: "File format", shortLabel: "FF" }),
      renderNavButton({ id: "privacy", label: "Privacy", shortLabel: "PR" }),
      "    </nav>",
      "  </aside>"
    ].join("");
  }

  function renderMobileNav() {
    return [
      '<nav class="mobile-nav" aria-label="Analysis">',
      workspacePages.filter(page => !state.referenceOnly || page.id === "structure").map(renderNavButton).join(""),
      "</nav>"
    ].join("");
  }

  // The phone nav is rebuilt on every render: put it back where it was,
  // then bring the current page's tab to the middle (smoothly only when the
  // page changed and motion is allowed). Scrolls the nav itself, never the
  // page, so it cannot interrupt the Report page's jump scrolling.
  function revealActiveMobileNav(previousScrollLeft, pageChanged) {
    const nav = typeof app.querySelector === "function" ? app.querySelector(".mobile-nav") : null;
    if (!nav || typeof nav.addEventListener !== "function") {
      return;
    }
    if (previousScrollLeft !== undefined) {
      nav.addEventListener("scroll", updateMobileNavEdges, { passive: true });
      nav.scrollLeft = previousScrollLeft;
    }
    const active = nav.querySelector(".nav-button.is-active");
    if (!active || nav.scrollWidth <= nav.clientWidth) {
      updateMobileNavEdges.call(nav);
      return;
    }
    const target = Math.max(0, Math.min(nav.scrollWidth - nav.clientWidth,
      active.offsetLeft - (nav.clientWidth - active.offsetWidth) / 2));
    const motion = document.documentElement.dataset.motion;
    const reduce = motion === "reduced" || (motion !== "full" && window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches);
    if (typeof nav.scrollTo === "function") {
      nav.scrollTo({ left: target, behavior: pageChanged && !reduce ? "smooth" : "auto" });
    } else {
      nav.scrollLeft = target;
    }
    updateMobileNavEdges.call(nav);
  }

  function updateMobileNavEdges() {
    const max = this.scrollWidth - this.clientWidth;
    this.classList.toggle("can-scroll-left", this.scrollLeft > 2);
    this.classList.toggle("can-scroll-right", this.scrollLeft < max - 2);
  }

  function renderNavButton(page) {
    const active = state.activePage === page.id ? " is-active" : "";
    const shortLabel = page.shortLabel || page.label.slice(0, 2).toUpperCase();
    const current = active ? ' aria-current="page"' : "";
    return '<button class="nav-button' + active + '" type="button" data-action="navigate" data-page="' + page.id + '" aria-label="' + escapeAttribute(page.label) + '" title="' + escapeAttribute(page.label) + '"' + current + '><span class="nav-button-label">' + escapeHtml(page.label) + '</span><span class="nav-button-short" aria-hidden="true">' + escapeHtml(shortLabel) + "</span></button>";
  }

  function renderActionNavButton(action, label, shortLabel) {
    return '<button class="nav-button" type="button" data-action="' + action + '" aria-label="' + escapeAttribute(label) + '" title="' + escapeAttribute(label) + '"><span class="nav-button-label">' + escapeHtml(label) + '</span><span class="nav-button-short" aria-hidden="true">' + escapeHtml(shortLabel) + "</span></button>";
  }

  function renderPage() {
    if (state.activePage === "overview") {
      return window.Hyb2Overview.render(state, conditionButtons(), analysisSamples().map(d => Object.assign({}, d, { conditionLabel: d.condition && conditionName(d.condition) })));
    }

    if (state.activePage === "validation") {
      return window.Hyb2Overview.renderValidation(state);
    }

    if (state.activePage === "methods") {
      return window.Hyb2Overview.renderMethods();
    }

    if (state.activePage === "file-format") {
      return window.Hyb2Overview.renderFileFormat();
    }

    if (state.activePage === "privacy") {
      return window.Hyb2Overview.renderPrivacy();
    }

    if (state.activePage === "interactions") {
      return window.Hyb2Pages.renderInteractions(state);
    }

    if (state.activePage === "contact-map") {
      return window.Hyb2Pages.renderContactMap(state, conditionButtons(), scopeOptionsMarkup());
    }

    if (state.activePage === "viewpoint") {
      return window.Hyb2Pages.renderViewpoint(state);
    }

    if (state.activePage === "region") {
      return window.Hyb2Pages.renderRegion(state);
    }

    if (state.activePage === "compare") {
      return window.Hyb2Pages.renderComparison(state, compareGroupPicker());
    }

    if (state.activePage === "structure") {
      return window.Hyb2Pages.renderStructure(state);
    }

    if (state.activePage === "report") {
      return window.Hyb2Report
        ? window.Hyb2Report.render(state)
        : '<section class="placeholder-card"><div class="placeholder-inner"><span class="placeholder-label">Report</span><h2>The report page is unavailable.</h2></div></section>';
    }

    return window.Hyb2Overview.render(state);
  }

  // The Display settings (theme, table density; motion.js keeps motion) are
  // remembered in this browser for the next visit. Nothing else the user
  // loads or computes is stored. Storage may be missing or blocked: the
  // settings then last for this tab only.
  function restoreDisplayPreferences() {
    Object.keys(DISPLAY_KEYS).forEach(function (name) {
      try {
        const saved = window.localStorage.getItem(DISPLAY_KEYS[name]);
        if (DISPLAY_VALUES[name].indexOf(saved) !== -1) state[name] = saved;
      } catch (error) {
        // no storage: the default stands
      }
    });
  }

  function saveDisplayPreference(name, value) {
    try {
      window.localStorage.setItem(DISPLAY_KEYS[name], value);
    } catch (error) {
      // no storage: the choice lasts for this tab
    }
  }

  function renderDialog() {
    if (!state.dialog) {
      return "";
    }

    if (state.dialog === "privacy") {
      return renderDrawer("privacy", "Privacy", "Files stay in this tab. No uploads or analytics.", [
        drawerSection("Local storage", "<p>Refresh or choose Start over to clear files and results. Only Display settings and measured folding limits carry over to later visits.</p>"),
        drawerSection("Public lookups · off by default", "<p>In RNA structure → Related research, enable lookups, confirm the identifier and species, then select Look up. EBI Search receives the public identifier and any selected species. Europe PMC receives only the identifier.</p>"),
        state.analysisEntered ? '<div class="drawer-links"><button class="quiet-button" type="button" data-action="navigate" data-page="privacy">Read the full privacy notes</button></div>' : ""
      ].join(""));
    }

    if (state.dialog === "clear-primary" || state.dialog === "replace-primary") {
      return renderPrimaryFileDialog(state.dialog === "replace-primary");
    }

    if (state.dialog === "confirm" && pendingConfirm) {
      return [
        '<div class="pop-layer">',
        '  <section class="dialog" role="alertdialog" aria-modal="true" aria-labelledby="confirm-dialog-title" aria-describedby="confirm-dialog-body" data-dialog>',
        '    <h2 id="confirm-dialog-title">' + escapeHtml(pendingConfirm.title) + "</h2>",
        '    <p id="confirm-dialog-body">' + escapeHtml(pendingConfirm.body || "") + "</p>",
        '    <div class="dialog-actions"><button class="button button-secondary" type="button" data-action="close-dialog">' + escapeHtml(pendingConfirm.cancelLabel || "Cancel") + '</button><button class="button button-danger" type="button" data-action="confirm-generic">' + escapeHtml(pendingConfirm.confirmLabel || "Confirm") + "</button></div>",
        "  </section>",
        "</div>"
      ].join("");
    }

    if (state.dialog === "clear") {
      return [
        '<div class="pop-layer">',
        '  <section class="dialog" role="dialog" aria-modal="true" aria-labelledby="clear-dialog-title" data-dialog>',
        '    <h2 id="clear-dialog-title">Start over?</h2>',
        "    <p>This removes every loaded file and result from this browser tab and returns to the start page. Export anything you want to keep first.</p>",
        '    <div class="dialog-actions"><button class="button button-secondary" type="button" data-action="close-dialog">Cancel</button><button class="button button-danger" type="button" data-action="confirm-clear">Start over</button></div>',
        "  </section>",
        "</div>"
      ].join("");
    }

    if (state.dialog === "files" && state.summary) {
      if (state.referenceOnly) {
        return renderDrawer("files", "Data", "Sequence only. No HYB samples loaded.",
          drawerSection("Reference FASTA", '<div class="reference-session"><span>' + escapeHtml(state.fasta.fileName) + ' · ' + formatNumber(state.fasta.sequences.length) + ' sequences</span><button class="button button-secondary" type="button" data-action="choose-fasta">Replace FASTA</button><button class="button" type="button" data-action="choose-hyb">Add HYB data</button></div>'));
      }
      return renderDrawer("files", "Data", "Review files, match RNA names and check analysis settings.",
        renderDrawerScope() +
        window.Hyb2Pages.getFilesDialogBody(state) +
        drawerSection("Start over", '<p>Removes every loaded file and result from this tab and returns to the start page.</p><div class="inline-actions"><button class="button button-danger" type="button" data-action="start-over">Start over…</button></div>', "drawer-danger"));
    }

    if (state.dialog === "raw-reads" && state.rawReads) {
      return renderDrawer("raw-reads", "This is a raw-read file", "The current analysis is unchanged.", '<div class="raw-reads-body">' + renderRawReadsBody(false) + "</div>");
    }

    if (state.dialog === "desktop" && desktopEntriesShown()) {
      const kit = desktopKit();
      const compare = function (label, web, desktop) {
        return "<tr><th scope=\"row\">" + escapeHtml(label) + "</th><td>" + escapeHtml(web) + "</td><td>" + escapeHtml(desktop) + "</td></tr>";
      };
      return renderDrawer("desktop", kit.name, kit.tagline, [
        drawerSection("What it does", '<ul class="drawer-list desktop-capabilities">' + kit.capabilities.map(function (item) {
          return "<li><strong>" + escapeHtml(item.title) + ".</strong> " + escapeHtml(item.text) + "</li>";
        }).join("") + "</ul>"),
        drawerSection("Web or Desktop", '<table class="desktop-compare"><thead><tr><th scope="col"><span class="visually-hidden">Question</span></th><th scope="col">Web</th><th scope="col">' + escapeHtml(kit.name) + "</th></tr></thead><tbody>" +
          compare("Start from", ".hyb files", "Raw reads (FASTQ, FASTA, SAM)") +
          compare("CPLfold", "Up to " + formatNt(kit.limits.webCplfoldNt) + " after a test", "Set by memory, " + kit.limits.cplfoldText) +
          compare("Data", "Stays in this tab", "Stays on this computer") +
          "</tbody></table>"),
        drawerSection(kit.downloadsAvailable ? "Download" : "Availability", renderDesktopDownloads({ tagline: false }))
      ].join(""));
    }

    if (state.dialog === "display") {
      const dark = state.theme === "dark";
      const reduced = document.documentElement.dataset.motion === "reduced";
      return renderDrawer("display", "Display", "How the workspace looks on this device. Results and exports are not affected.", [
        drawerSection("Theme", '<div class="segmented" role="group" aria-label="Theme"><button type="button" class="segmented-option' + (dark ? "" : " is-selected") + '" aria-pressed="' + !dark + '"' + (dark ? ' data-action="toggle-theme"' : "") + '>Light</button><button type="button" class="segmented-option' + (dark ? " is-selected" : "") + '" aria-pressed="' + dark + '"' + (dark ? "" : ' data-action="toggle-theme"') + ">Dark</button></div>"),
        drawerSection("Motion", '<div class="segmented" role="group" aria-label="Motion"><button type="button" class="segmented-option' + (reduced ? "" : " is-selected") + '" aria-pressed="' + !reduced + '"' + (reduced ? " data-motion-toggle" : "") + '>Animated</button><button type="button" class="segmented-option' + (reduced ? " is-selected" : "") + '" aria-pressed="' + reduced + '"' + (reduced ? "" : " data-motion-toggle") + ">Reduced</button></div><p>Motion follows your system by default. Choose Reduced to skip animations.</p>"),
        drawerSection("Table density", '<label class="control-field"><span class="visually-hidden">Table density</span><select id="density-input"><option value="comfortable"' + (state.density === "comfortable" ? " selected" : "") + '>Comfortable rows</option><option value="compact"' + (state.density === "compact" ? " selected" : "") + ">Compact rows</option></select></label><p>Compact fits more interaction records on screen.</p>")
      ].join(""));
    }

    return renderHelpDrawer();
  }

  // Data, Help, Display and Privacy open as the same right-hand drawer:
  // a title, one sentence on what it is for, then a few short sections.
  function renderDrawer(id, title, lede, body) {
    return [
      '<div class="pop-layer drawer-layer">',
      '  <section class="dialog drawer ' + id + '-drawer" role="dialog" aria-modal="true" aria-labelledby="' + id + '-dialog-title" data-dialog>',
      '    <header class="drawer-head"><div><h2 id="' + id + '-dialog-title">' + escapeHtml(title) + '</h2><p class="drawer-lede">' + escapeHtml(lede) + "</p></div>",
      '    <button class="icon-button drawer-close" type="button" data-action="close-dialog" aria-label="Close ' + escapeAttribute(title) + '">×</button></header>',
      '    <div class="drawer-body">' + body + "</div>",
      "  </section>",
      "</div>"
    ].join("");
  }

  function drawerSection(title, html, extraClass) {
    return '<section class="drawer-section' + (extraClass ? " " + extraClass : "") + '"><h3>' + escapeHtml(title) + "</h3>" + html + "</section>";
  }

  // What the current page shows, how to read it, and what to do next.
  const PAGE_HELP = {
    landing: ["Start a session", [
      "Drop a .hyb file or select Try example for the ZIKV comparison.",
      "Add a FASTA for reference sequences, guided folding and full-reference Viewpoint.",
      { html: rawReadsSentenceHtml }
    ]],
    overview: ["Overview", [
      "Top interacting RNAs counts both arms, so a same-RNA record counts twice.",
      "Filter records in Interactions or locate them in Contact map."
    ]],
    interactions: ["Interactions", [
      "Filter by RNA, partner or score. Select a row to inspect both arms and the read sequence.",
      "Export the filtered records as CSV or HYB."
    ]],
    "contact-map": ["Contact map", [
      "Use Measure to count records or cluster support per cell.",
      "Drag to zoom. Select a cell to inspect records or fold the region."
    ]],
    viewpoint: ["Viewpoint", [
      "Each bar shows mean coverage across an interval. Choose a partner to filter contacts.",
      "Select a bar, then Explore region to inspect its records."
    ]],
    region: ["Region explorer", [
      "Enter a range and select Explore to see overlapping records and partners.",
      "With a matching FASTA, copy the sequence or send it to RNA structure."
    ]],
    compare: ["Compare", [
      "Use replicates to test for differences (A). The effect and similarity maps (B) describe counts, not significance.",
      "Inspect the arc map (C), regions (D, E) and folding energies (F, G)."
    ]],
    structure: ["RNA structure", [
      "Choose Evidence and Regions to see available folding methods.",
      "For longer CPLfold or CPLcofold runs, select Check browser capacity."
    ]],
    report: ["Report", [
      "Untick steps to exclude them from the report and exports.",
      "Save as HTML or PDF, or export a ZIP of results."
    ]],
    validation: ["Import check", [
      "Review invalid rows before correcting the source file. HYB2 leaves it unchanged."
    ]],
    methods: ["Methods", [
      "Check how HYB2 counts records, bins contacts, compares samples and folds RNA."
    ]],
    "file-format": ["File format", [
      "Check the .hyb columns if a file is rejected or a value looks wrong."
    ]],
    privacy: ["Privacy", [
      "Check what stays local and what optional EBI lookups send."
    ]]
  };

  function renderHelpDrawer() {
    const page = state.analysisEntered ? state.activePage : "landing";
    const entry = PAGE_HELP[page] || PAGE_HELP.overview;
    const kit = desktopKit();
    const desktopLine = desktopEntriesShown() ? '<p class="drawer-desktop-line">' + kit.cta("overview") + "</p>" : "";
    const steps = entry[1].map(function (line) {
      // { html: fn } lines are built at render time (the raw-reads sentence)
      const html = typeof line === "string" ? escapeHtml(line) : line.html();
      return html ? "<li>" + html + "</li>" : "";
    });
    const body = [desktopLine, drawerSection("On this page: " + entry[0], '<ol class="drawer-steps">' + steps.join("") + "</ol>")];
    if (state.analysisEntered) {
      body.push(drawerSection("Keyboard", '<dl class="drawer-keys">' +
        "<div><dt><kbd>" + (/Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent) ? "⌘" : "Ctrl") + "</kbd><kbd>K</kbd></dt><dd>Search pages and actions</dd></div>" +
        "<div><dt><kbd>g</kbd> then a letter</dt><dd>Go to a page (letters shown in the sidebar)</dd></div>" +
        "<div><dt><kbd>Esc</kbd></dt><dd>Close this panel or a record</dd></div></dl>", "drawer-keyboard"));
      body.push(drawerSection("Reference", '<div class="drawer-links">' +
        '<button class="quiet-button" type="button" data-action="navigate" data-page="methods">Methods</button>' +
        '<button class="quiet-button" type="button" data-action="navigate" data-page="file-format">File format</button>' +
        '<button class="quiet-button" type="button" data-action="navigate" data-page="validation">Import check</button>' +
        '<button class="quiet-button" type="button" data-action="navigate" data-page="privacy">Privacy</button></div>'));
    }
    return renderDrawer("help", "Help", "Tips for this page.", body.join(""));
  }

  function handleClick(event) {
    // K9 Desktop links (<a href="#hyb2-desktop" data-action="open-desktop">)
    // and the header buttons: the drawer opens and the URL stays.
    const desktopLink = event.target.closest('[data-action="open-desktop"]');
    if (desktopLink) {
      event.preventDefault();
      const context = desktopLink.getAttribute && desktopLink.getAttribute("data-desktop-context");
      desktopReturnSelector = context
        ? '[data-action="open-desktop"][data-desktop-context="' + context + '"]'
        : '.desktop-entry[data-action="open-desktop"]';
      openDesktopDrawer();
      return;
    }

    const dialogLayer = event.target.closest(".pop-layer");
    if (dialogLayer && event.target === dialogLayer) {
      state.dialog = null;
      render();
      return;
    }

    // motion.js flips the preference after this handler; redraw the
    // Display panel's choice once it has.
    if (event.target.closest("[data-motion-toggle]")) {
      window.setTimeout(renderKeepingDrawerFocus, 0);
      return;
    }

    const featureNode = event.target.closest("[data-feature-action]");
    if (featureNode) {
      // The press that commits a field also lands on this control. The page's
      // settings have changed but its data (a region's sequence, a matrix)
      // still belongs to the old ones until the queued redraw asks for it:
      // the action runs once that data is current.
      // A file chooser needs none of that data and must open inside the
      // click (browsers refuse it later); a copy starts its clipboard write
      // in the click and hands it the text once the data is current.
      const featureAction = featureNode.dataset.featureAction;
      // (also while the page's data is still refreshing after an edit
      // committed with Enter or Tab, whose redraw has already run)
      const waitsForData = (state.pendingCommittedInputRender || app.classList.contains("is-refreshing-data")) &&
        ACTIONS_WITHOUT_DATA.indexOf(featureAction) === -1;
      const loading = waitsForData ? requestPageData() : null;
      if (loading) {
        const slot = /^copy-/.test(featureAction) ? openClipboardSlot() : null;
        actionsAwaitingData.push({ node: featureNode, slot: slot, hash: window.location.hash });
        if (actionsAwaitingData.length === 1) {
          let rounds = 0;
          const run = function () {
            // a field changed again while the data loaded: wait for the
            // data of the latest settings (a few rounds at most)
            const again = requestPageData();
            if (again && rounds < 3) {
              rounds += 1;
              again.then(run, run);
              return;
            }
            const queued = actionsAwaitingData;
            actionsAwaitingData = [];
            queued.forEach(function (entry) {
              try {
                // the user has moved to another page meanwhile: drop it
                if (entry.hash === window.location.hash) {
                  clipboardSlot = entry.slot;
                  window.Hyb2UI.handleAction(state, entry.node, featureApi());
                }
              } catch (error) {
                console.error(error);
              } finally {
                if (entry.slot && !entry.slot.settled) {
                  entry.slot.cancel();
                }
                clipboardSlot = null;
              }
            });
          };
          loading.then(run, run);
        }
        return;
      }
      if (window.Hyb2UI.handleAction(state, featureNode, featureApi())) {
        return;
      }
    }

    const actionNode = event.target.closest("[data-action]");
    if (!actionNode) {
      return;
    }

    const action = actionNode.dataset.action;

    if (action === "explore-rna") {
      state.filters = window.Hyb2Data.defaultInteractionFilters();
      state.filters.rna = actionNode.dataset.rna;
      state.selectedRecordIndex = null;
      state.interactionScrollTop = 0;
      navigate("interactions");
      return;
    }

    if (action === "save-groups") {
      const groups = Object.create(null);
      app.querySelectorAll("[data-group-sample]").forEach(input => { groups[input.dataset.groupSample] = input.value.trim(); });
      state.sampleGroups = groups;
      state.dialog = null;
      if (state.analysisScopeKind && state.analysisScopeKind.startsWith("group:") &&
          !conditionGroups(analysisSamples()).some(group => group.kind === state.analysisScopeKind)) state.analysisScopeChosen = false;
      updateGroups(state.compareGroups);
      return;
    }

    if (action === "select-condition") {
      applyAnalysisScope(actionNode.dataset.scope, true, actionNode.dataset.kind).catch(function (error) {
        showToast("Could not change the sample selection: " + error.message);
      });
      return;
    }

    if (action === "choose-hyb") {
      const input = document.getElementById("hyb-file-input");
      if (input) {
        input.click();
      }
      return;
    }

    if (action === "load-example") {
      loadExample();
      return;
    }

    if (action === "fold-fasta" && state.landingFastaFile) {
      loadFasta(state.landingFastaFile, true);
      return;
    }
    if (action === "choose-fasta" || action === "add-fasta") {
      chooseFasta(action === "add-fasta");
      return;
    }

    if (action === "remove-landing-fasta") {
      state.landingFastaFile = null;
      render();
      return;
    }

    if (action === "open-privacy") {
      state.dialog = "privacy";
      render();
      return;
    }

    if (action === "open-help") {
      state.dialog = "help";
      render();
      return;
    }

    if (action === "open-files") {
      // "Review mapping" opens the Data panel at its name-matching section.
      if (actionNode.dataset && actionNode.dataset.openSection) {
        window.Hyb2OpenSections[actionNode.dataset.openSection] = true;
      }
      state.dialog = "files";
      render();
      return;
    }

    if (action === "open-display") {
      state.dialog = "display";
      render();
      return;
    }

    if (action === "dismiss-raw-reads") {
      state.rawReads = null;
      render();
      return;
    }

    if (action === "confirm-generic") {
      const confirmed = pendingConfirm;
      pendingConfirm = null;
      state.dialog = null;
      render();
      if (confirmed && typeof confirmed.onConfirm === "function") confirmed.onConfirm();
      return;
    }

    if (action === "close-dialog") {
      if (state.dialog === "raw-reads") {
        state.rawReads = null;
      }
      pendingConfirm = null;
      state.dialog = null;
      render();
      return;
    }

    if (action === "toggle-theme") {
      state.theme = state.theme === "light" ? "dark" : "light";
      saveDisplayPreference("theme", state.theme);
      renderKeepingDrawerFocus();
      return;
    }


    if (action === "navigate") {
      // a page link (<a href="#/...">): Cmd/Ctrl/Shift+click opens it in
      // another tab or window as the browser does; a plain click routes here
      if (actionNode.tagName === "A") {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || (event.button !== undefined && event.button !== 0)) {
          return;
        }
        if (typeof event.preventDefault === "function") event.preventDefault();
      }
      if (typeof actionNode.closest === "function" && actionNode.closest("[data-dialog]")) {
        state.dialog = null;
      }
      // a nav button used from the keyboard keeps focus on the new page; a
      // go-to chord (interaction.js clicks the button) or another link
      // leaves focus on the page's main region (settleFocus)
      const navPlace = document.activeElement === actionNode && actionNode.classList.contains("nav-button") && typeof actionNode.closest === "function"
        ? (actionNode.closest(".mobile-nav") ? ".mobile-nav" : actionNode.closest(".sidebar") ? ".sidebar" : null)
        : null;
      pendingNavFocus = navPlace ? { page: actionNode.dataset.page, place: navPlace } : null;
      navigate(actionNode.dataset.page);
      return;
    }

    if (action === "enter-analysis") {
      enterAnalysis();
      return;
    }

    if (action === "download-summary") {
      downloadSummary();
      return;
    }

    if (action === "download-rna-counts") {
      downloadRnaCounts();
      return;
    }

    if (action === "download-rna-pairs") {
      downloadRnaPairs();
      return;
    }

    if (action === "download-validation") {
      downloadValidationReport();
      return;
    }

    if (action === "print-report") {
      if (typeof window.print === "function") {
        window.print();
      }
      return;
    }

    if (action === "report-jump") {
      event.preventDefault();
      // after any redraw this click causes, and instant: a smooth scroll
      // across a long report is cancelled by the next render
      const id = actionNode.dataset.target || "";
      window.requestAnimationFrame(function () {
        const target = document.getElementById(id);
        if (target) {
          target.scrollIntoView({ block: "start", behavior: "instant" });
        }
      });
      return;
    }

    if (action === "report-export") {
      openReportExport(actionNode.dataset.audience || "people");
      return;
    }

    if (action === "report-export-close") {
      state.reportExport = null;
      reportExportCache = null;
      render(REPORT_NOW);
      return;
    }

    if (action === "report-export-zip") {
      downloadReportZip();
      return;
    }

    if (action === "report-export-toggle") {
      toggleReportFile(actionNode.dataset.path || "");
      return;
    }

    if (action === "report-select" || action === "report-select-all") {
      // a selected-results report: the page and every export keep only the ticked steps
      const keys = window.Hyb2Results ? window.Hyb2Results.STEPS.map(function (spec) { return spec[1]; }) : [];
      if (action === "report-select-all") {
        state.reportSelection = null;
      } else {
        const selection = state.reportSelection || keys.reduce(function (all, key) { all[key] = true; return all; }, {});
        const key = actionNode.dataset.step || "";
        if (key && key !== "parse") {
          selection[key] = !selection[key];
        }
        state.reportSelection = keys.every(function (k) { return selection[k]; }) ? null : selection;
      }
      reportExportCache = null;
      state.reportExport = null;
      render(REPORT_NOW);
      return;
    }

    if (action === "report-export-html") {
      downloadOfflineReport();
      return;
    }

    // Start over (Data panel, search) asks first; confirming clears the
    // session and returns to the start page.
    if (action === "start-over") {
      state.dialog = "clear";
      render();
      return;
    }

    if (action === "confirm-replace-hyb") {
      state.dialog = null;
      render();
      chooseHyb();
      return;
    }

    if (action === "confirm-clear") {
      resetToLanding();
      window.setTimeout(function () {
        showToast("Analysis cleared. Choose a HYB file to begin again.");
      }, 0);
      return;
    }

    if (action === "reset-file") {
      resetToLanding();
      return;
    }

    if (action === "reload-page") {
      window.location.reload();
    }
  }

  function handlePointerDown(event) {
    pointerSelect = event.target.closest("select");
    // the redraw a committed field asked for waits for this press's click:
    // replacing the pressed control in between would lose the click
    state.pointerActionPending = !!event.target.closest("button, a, summary, [data-feature-action], [data-action]");
  }

  function finishPointerAction(event) {
    if (event && event.target && event.target.matches && event.target.matches('input[type="file"]')) {
      return;
    }
    // A native select's opening click is not a committed selection. Keep
    // the original control mounted until change, or focusout after cancel.
    if (event && event.target && event.target.closest && event.target.closest("select")) {
      return;
    }
    const pendingRender = state.pendingCommittedInputRender;
    state.pointerActionPending = false;
    if (!pendingRender) {
      return;
    }
    const target = event && event.target && event.target.closest
      ? event.target.closest("[data-feature-action], [data-action]")
      : null;
    const action = target ? (target.dataset.featureAction || target.dataset.action || "") : "";
    if (["choose-hyb", "choose-fasta", "add-fasta", "choose-comparison-files", "replace-hyb"].indexOf(action) === -1) {
      queueCommittedInputRender();
    } else {
      clearCommittedInputRender();
    }
  }

  function handleControlFocusIn(event) {
    const target = event.target;
    if (isTextEntry(target) && !(typedEntry && typedEntry.node === target)) {
      typedEntry = { node: target, value: target.value };
    }
    revealSideways(target);
  }

  // Keyboard focus on a control that a sideways-scrolling box (a wide table,
  // a strip of links) shows only in part: browsers scroll such a box only for
  // a control that is entirely out of view, so the rest is brought in here.
  function revealSideways(target) {
    if (!target || typeof target.matches !== "function" || typeof window.getComputedStyle !== "function" || !target.matches(":focus-visible")) {
      return;
    }
    for (let box = target.parentElement; box && box !== app; box = box.parentElement) {
      if (box.scrollWidth <= box.clientWidth + 1) {
        continue;
      }
      const overflow = window.getComputedStyle(box).overflowX;
      if (overflow !== "auto" && overflow !== "scroll") {
        continue;
      }
      const outer = box.getBoundingClientRect();
      const inner = target.getBoundingClientRect();
      const edge = 8;
      if (inner.width > box.clientWidth - 2 * edge) {
        return; // wider than the box (a whole table row): nothing to align
      }
      if (inner.right > outer.left + box.clientWidth - edge) {
        box.scrollLeft += inner.right - (outer.left + box.clientWidth - edge);
      } else if (inner.left < outer.left + edge) {
        box.scrollLeft -= outer.left + edge - inner.left;
      }
      return;
    }
  }

  function handleControlFocusOut(event) {
    if (event.target && event.target.tagName === "SELECT") {
      // the select just pressed with the pointer is the one taking focus
      if (pointerSelect === event.target || !event.relatedTarget || pointerSelect !== event.relatedTarget) pointerSelect = null;
      if (keyedSelect === event.target) keyedSelect = null;
      if (state.pendingCommittedInputRender) queueCommittedInputRender();
    }
  }

  function handleChange(event) {
    const changed = event.target;
    if (isTextEntry(changed)) {
      typedEntry = { node: changed, value: changed.value };
    }
    // A select changed from the keyboard keeps focus through the redraw its
    // change causes, so the next key still goes to it.
    const focusedSelect = changed && changed.tagName === "SELECT" && document.activeElement === changed ? focusIdentity(changed) : null;
    applyChange(event);
    if (focusedSelect && app && typeof app.contains === "function" && !app.contains(changed) &&
        (!document.activeElement || document.activeElement === document.body)) {
      restoreFocus(focusedSelect, null);
    }
  }

  function applyChange(event) {
    // K8: a select's title is its current option's full text; keep it current
    // for pages that do not redraw on this change
    const changed = event.target;
    if (changed && changed.tagName === "SELECT") {
      // The change handler below renders the newly selected value. An older
      // numeric/text commit must not render again or steal focus afterwards.
      clearCommittedInputRender();
    }
    if (changed && changed.tagName === "SELECT" && changed.hasAttribute("title") && changed.selectedOptions && changed.selectedOptions[0]) {
      changed.title = changed.selectedOptions[0].text;
    }
    if (changed.dataset && changed.dataset.groupSlot !== undefined) {
      const i = Number(changed.dataset.groupSlot);
      const pair = state.compareGroups.slice();
      if (pair[1 - i] === changed.value) pair[1 - i] = pair[i];
      pair[i] = changed.value;
      updateGroups(pair);
      return;
    }
    if (changed.dataset && changed.dataset.feature === "comparison-dataset") {
      const id = changed.dataset.datasetId;
      const key = changed.dataset.key;
      if (state.sampleGroups && key === "condition") {
        const slot = changed.value === "A" ? 0 : 1;
        state.sampleGroups[id] = state.compareGroups[slot] || "Condition " + changed.value;
        const pair = state.compareGroups.slice();
        pair[slot] = state.sampleGroups[id];
        updateGroups(pair);
        return;
      }
      if (key === "condition" || key === "label") provider.updateDataset(id, { [key]: changed.value });
    }
    if (event.target.id === "analysis-scope" || event.target.id === "analysis-scope-drawer" || event.target.id === "analysis-scope-map") {
      applyAnalysisScope(event.target.value, true).catch(function (error) {
        showToast("Could not change the sample selection: " + (error && error.message ? error.message : "unknown error"));
      });
      return;
    }

    if (event.target.id === "density-input") {
      state.density = event.target.value === "compact" ? "compact" : "comfortable";
      saveDisplayPreference("density", state.density);
      renderKeepingDrawerFocus();
      return;
    }

    if (event.target.id === "hyb-file-input") {
      const file = event.target.files && event.target.files[0];
      if (file) {
        acceptHybFile(file);
      }
      event.target.value = "";
      return;
    }

    if (event.target.id === "fasta-file-input") {
      const files = event.target.files ? Array.from(event.target.files) : [];
      const append = fastaAppendPending;
      fastaAppendPending = false;
      if (files.length) {
        if (state.summary) {
          const file = fastaUpload(files, append);
          if (file) loadFasta(file, state.referenceOnly);
        } else {
          const file = combineFastaFiles(files, files.map(function (item) { return item.name; }));
          state.landingFastaFile = file;
          state.error = null;
          render();
        }
      }
      event.target.value = "";
      return;
    }

    if (event.target.id === "comparison-file-input") {
      const files = event.target.files ? Array.from(event.target.files) : [];
      if (files.length) {
        loadComparisonFiles(files);
      }
      event.target.value = "";
      return;
    }

    if (event.target.closest("[data-feature]")) {
      const api = featureApi();
      if (isTextEntry(event.target)) {
        api.render = function () { scheduleCommittedInputRender(event.target); };
      }
      window.Hyb2UI.handleChange(state, event.target, api);
    }
  }

  function handleInput(event) {
    const element = event.target;
    // the researcher's purpose on the Report page: kept as typed, no redraw
    if (element && element.id === "report-purpose") {
      state.reportPurpose = String(element.value || "").slice(0, 1000);
      if (reportExportCache) {
        reportExportCache = null;
        state.reportExport = null;
      }
      return;
    }
    if (!element || !element.dataset || !element.dataset.feature) {
      return;
    }
    if (!isTextEntry(element)) {
      return;
    }
    window.Hyb2UI.handleInput(state, element, event);
    followTyping(element);
  }

  function isTextEntry(element) {
    return element && (element.tagName === "TEXTAREA" || element.type === "text" || element.type === "search" || element.type === "number");
  }

  function scheduleCommittedInputRender(source) {
    // Keep the source argument for the shared change-handler contract; focus
    // is deliberately read when the queued task runs, not from this old node.
    const activeElement = document.activeElement;
    const actionHasFocus = activeElement && activeElement.closest && activeElement.closest("button, a, [data-feature-action], [data-action]");
    state.pendingCommittedInputRender = true;
    if (state.pointerActionPending || actionHasFocus) {
      return;
    }
    queueCommittedInputRender();
  }

  // The select that is being used: pressed with the pointer, or given a key
  // since it took focus, so its list may be open. A select that focus only
  // passed to with Tab is not in use and may be redrawn.
  function selectInUse() {
    if (!app || typeof app.contains !== "function") {
      return null;
    }
    if (pointerSelect && app.contains(pointerSelect)) {
      return pointerSelect;
    }
    return keyedSelect && keyedSelect === document.activeElement && app.contains(keyedSelect) ? keyedSelect : null;
  }

  function clearCommittedInputRender() {
    if (committedInputRenderTimer !== null) window.clearTimeout(committedInputRenderTimer);
    committedInputRenderTimer = null;
    if (typingRedrawTimer !== null) window.clearTimeout(typingRedrawTimer);
    typingRedrawTimer = null;
    typingShown = null;
    pointerSelect = null;
    keyedSelect = null;
    state.pendingCommittedInputRender = false;
  }

  function queueCommittedInputRender() {
    if (committedInputRenderTimer !== null) return;
    committedInputRenderTimer = window.setTimeout(function () {
      committedInputRenderTimer = null;
      if (!app || !state.pendingCommittedInputRender || state.pointerActionPending) return;
      state.pendingCommittedInputRender = false;
      // Focus may have moved since this task was queued: it is read now, and
      // the field typed in or the select opened meanwhile stays mounted.
      redrawKeepingFocus();
    }, 0);
  }

  function focusIdentity(element) {
    if (!element || !app.contains(element)) {
      return null;
    }
    return {
      id: element.id || "",
      feature: element.dataset && element.dataset.feature || "",
      key: element.dataset && element.dataset.key || "",
      row: controlRow(element),
      action: element.dataset && (element.dataset.featureAction || element.dataset.action) || "",
      openKey: element.tagName === "SUMMARY" && element.parentElement && element.parentElement.dataset ? element.parentElement.dataset.openKey || "" : "",
      focusKey: element.dataset && element.dataset.focusKey || "",
      tag: element.tagName,
      path: elementPath(element),
      line: elementLine(element),
      typed: isTextEntry(element) ? element : null,
      // typed text not yet committed by a change event
      dirty: !!(typedEntry && typedEntry.node === element && isTextEntry(element) && element.value !== typedEntry.value)
    };
  }

  // What tells apart controls that share a feature and key, such as one
  // select per dataset: their other data attributes.
  function controlRow(element) {
    const data = element && element.dataset || {};
    return Object.keys(data).filter(function (name) { return name !== "feature" && name !== "key"; }).sort().map(function (name) {
      return name + "=" + data[name];
    }).join("&");
  }

  // child indices from the app host down to element
  function elementPath(element) {
    const path = [];
    for (let node = element; node && node !== app && node.parentElement; node = node.parentElement) {
      path.unshift(Array.prototype.indexOf.call(node.parentElement.children, node));
    }
    return path;
  }

  // the containers around element by tag and first class (no state classes),
  // from the app host down: "ASIDE.sidebar>NAV.nav-group"
  function elementLine(element) {
    const line = [];
    for (let node = element && element.parentElement; node && node !== app; node = node.parentElement) {
      line.unshift(node.tagName + "." + String(node.className && node.classList ? node.classList[0] || "" : ""));
    }
    return line.join(">");
  }

  // A control without id or data-feature (a section's summary, a plain
  // button): found again by its section, its action, or its place.
  function findPlainControl(root, identity) {
    if (identity.openKey) {
      const section = Array.from(root.querySelectorAll("details[data-open-key]")).find(function (element) { return element.dataset.openKey === identity.openKey; });
      const summary = section && section.querySelector("summary");
      if (summary) return summary;
    }
    if (identity.action) {
      const same = Array.from(root.querySelectorAll("[data-feature-action], [data-action]")).filter(function (element) {
        return element.tagName === identity.tag && (element.dataset.featureAction || element.dataset.action) === identity.action;
      });
      if (same.length === 1) return same[0];
      // buttons that share an action (a view switch, one button per row)
      // differ in their other data attributes, such as data-view-mode
      const sameRow = same.filter(function (element) { return controlRow(element) === identity.row; });
      if (sameRow.length === 1) return sameRow[0];
      // the same nav button in the sidebar and the phone menu: the one in
      // the same container, even when items before it came or went
      const sameLine = sameRow.filter(function (element) { return elementLine(element) === identity.line; });
      if (sameLine.length === 1) return sameLine[0];
    }
    const twin = findFocusTwin(root, identity);
    if (twin) return twin;
    if (root !== document || !app || !identity.path || !identity.path.length) {
      return null;
    }
    let node = app;
    for (let index = 0; index < identity.path.length && node; index += 1) {
      node = node.children ? node.children[identity.path[index]] : null;
    }
    return node && node.tagName === identity.tag ? node : null;
  }

  function findControl(root, identity) {
    if (!identity || !root || typeof root.querySelectorAll !== "function") {
      return null;
    }
    if (identity.id) {
      const byId = Array.from(root.querySelectorAll("[id]")).find(function (element) { return element.id === identity.id; });
      if (byId) return byId;
    }
    if (!identity.feature) {
      return identity.tag ? findPlainControl(root, identity) : null;
    }
    const matches = Array.from(root.querySelectorAll("[data-feature]")).filter(function (element) {
      return element.dataset.feature === identity.feature && (element.dataset.key || "") === identity.key;
    });
    return matches.find(function (element) { return controlRow(element) === identity.row; }) || matches[0] || findFocusTwin(root, identity);
  }

  // A control that a press replaces with another (Predict and Cancel, Run
  // and Running…) names the place they share in data-focus-key: focus moves
  // to whichever of them the page now shows.
  function findFocusTwin(root, identity) {
    if (!identity.focusKey) {
      return null;
    }
    return Array.from(root.querySelectorAll("[data-focus-key]")).find(function (element) {
      return element.dataset.focusKey === identity.focusKey;
    }) || null;
  }

  // A redraw that replaced the page built every field anew, and a new field
  // takes focus with its caret at the start: digits typed next would land
  // before the ones already there. The field being typed in is therefore put
  // back when the redraw did not change its value, or when it holds text the
  // user has not committed yet, so its caret, selection and undo history stay.
  function keepTypedEntry(typed, replacement, dirty) {
    if (!typed || typed === replacement || typed.isConnected || typeof replacement.replaceWith !== "function" ||
        typed.tagName !== replacement.tagName || typed.type !== replacement.type ||
        (!dirty && typed.value !== replacement.value)) {
      return replacement;
    }
    syncAttributes(typed, replacement);
    replacement.replaceWith(typed);
    return typed;
  }

  function restoreFocus(identity, source, focusOptions) {
    let replacement = findControl(document, identity);
    if (!replacement && source && source.dataset) {
      replacement = Array.from(document.querySelectorAll("[data-feature]")).find(function (element) {
        return element.dataset.feature === source.dataset.feature && element.dataset.key === source.dataset.key;
      });
    }
    if (replacement && identity && identity.typed) {
      replacement = keepTypedEntry(identity.typed, replacement, identity.dirty);
    }
    if (replacement && typeof replacement.focus === "function") {
      replacement.focus(focusOptions);
    }
  }

  function handleKeydown(event) {
    if (event.target && event.target.tagName === "SELECT" && ["Tab", "Shift", "Control", "Alt", "Meta"].indexOf(event.key) === -1) {
      keyedSelect = event.target;
    }
    const dropzone = event.target.closest("[data-dropzone]");
    const actionableRow = event.target.closest("tr[data-feature-action]");

    if (actionableRow && (event.key === "Enter" || event.key === " ")) {
      event.preventDefault();
      if (window.Hyb2UI) {
        window.Hyb2UI.handleAction(state, actionableRow, featureApi());
      }
      return;
    }

    if (dropzone && !event.target.closest("a[href]") && (event.key === "Enter" || event.key === " ")) {
      event.preventDefault();
      const input = document.getElementById("hyb-file-input");
      if (input) {
        input.click();
      }
    }

    if (event.key === "Escape" && state.dialog) {
      state.dialog = null;
      render();
    }
  }

  function handleDragOver(event) {
    const dropzone = event.target.closest("[data-dropzone]");
    if (!dropzone) {
      return;
    }

    event.preventDefault();
    dropzone.classList.add("is-dragging");
  }

  function handleDragLeave(event) {
    const dropzone = event.target.closest("[data-dropzone]");
    if (dropzone) {
      dropzone.classList.remove("is-dragging");
    }
  }

  function handleDrop(event) {
    const dropzone = event.target.closest("[data-dropzone]");
    if (!dropzone) {
      return;
    }

    event.preventDefault();
    dropzone.classList.remove("is-dragging");
    const file = event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files[0];

    if (file) {
      acceptHybFile(file);
    }
  }

  // A17: a raw-read file (FASTQ, SAM/BAM, FASTA) given where a HYB file goes
  // gets its own panel instead of the parser's "Line 1: ..." error. Known
  // extensions (also .gz) decide at once; other uncompressed files are
  // judged by their first 4 KB. Everything else is parsed as before.
  const RAW_READ_EXTENSION = /\.(fastq|fq|sam|bam|fa|fasta|fna)(\.gz)?$/i;

  function rawReadKind(name, head) {
    const extension = RAW_READ_EXTENSION.exec(String(name || ""));
    if (extension) {
      const kind = extension[1].toLowerCase();
      return kind === "fq" || kind === "fastq" ? "fastq" : kind === "sam" || kind === "bam" ? kind : "fasta";
    }
    if (typeof head !== "string" || !head) {
      return null;
    }
    const text = head.replace(/^\uFEFF/, "");
    if (/^@(HD|SQ)\t/.test(text)) {
      return "sam";
    }
    const lines = text.split(/\r?\n/);
    if (lines.length >= 4 && /^@\S/.test(lines[0]) && /^[A-Za-z.*-]+$/.test(lines[1]) && lines[2].charAt(0) === "+") {
      return "fastq";
    }
    if (text.charAt(0) === ">") {
      return "fasta";
    }
    return null;
  }

  function acceptHybFile(file) {
    const byName = rawReadKind(file && file.name);
    if (byName) {
      showRawReads(file, byName);
      return;
    }
    if (/\.gz$/i.test(file.name || "") || typeof file.slice !== "function") {
      startParsing(file);
      return;
    }
    const head = file.slice(0, 4096);
    const read = typeof head.text === "function" ? head.text() : Promise.reject(new Error("no Blob.text"));
    read.then(function (text) {
      const kind = rawReadKind("", text);
      if (kind) {
        showRawReads(file, kind);
      } else {
        startParsing(file);
      }
    }, function () {
      startParsing(file);
    });
  }

  function showRawReads(file, kind) {
    state.rawReads = { name: file.name || "Untitled file", kind: kind };
    state.error = null;
    if (state.analysisEntered) {
      state.dialog = "raw-reads";
    }
    render();
    if (!state.analysisEntered && typeof window.requestAnimationFrame === "function") {
      window.requestAnimationFrame(function () {
        const heading = document.getElementById("raw-reads-title");
        if (heading) {
          heading.focus({ preventScroll: false });
        }
      });
    }
  }

  const RAW_READ_LABELS = { fastq: "FASTQ reads", sam: "SAM alignments", bam: "BAM alignments", fasta: "FASTA sequences" };

  // The panel's content (landing card and workspace drawer share it).
  function renderRawReadsBody(withHeading) {
    const raw = state.rawReads;
    const kit = desktopKit();
    const shown = desktopEntriesShown();
    const mine = shown && kit.downloadsAvailable ? kit.detectPlatform() : null;
    const actions = [];
    if (mine) {
      actions.push('<a class="button" href="' + escapeAttribute(kit.downloadUrl(mine)) + '">Download for ' + escapeHtml(mine.label) + "</a>");
    }
    if (shown) {
      actions.push('<button class="' + (mine ? "button button-secondary" : "button") + '" type="button" data-action="open-desktop" data-desktop-context="raw-read-panel">What HYB2 Desktop does</button>');
    }
    actions.push('<button class="button button-secondary" type="button" data-action="choose-hyb">Choose a .hyb file instead</button>');
    if (!state.analysisEntered) {
      actions.push('<button class="quiet-button" type="button" data-action="dismiss-raw-reads">Back</button>');
    }
    return [
      withHeading ? '<span class="dropzone-kicker">' + escapeHtml(RAW_READ_LABELS[raw.kind] || "Raw reads") + "</span>" : "",
      withHeading ? '<h2 id="raw-reads-title" tabindex="-1">This is a raw-read file</h2>' : "",
      '<p class="raw-reads-file"><code title="' + escapeAttribute(raw.name) + '">' + escapeHtml(raw.name) + "</code>" + (withHeading ? "" : " · " + escapeHtml(RAW_READ_LABELS[raw.kind] || "raw reads")) + "</p>",
      "<p>HYB2 Web Lite reads .hyb files, the output of the hyb pipeline." + (shown ? " HYB2 Desktop maps raw reads like these and turns them into .hyb files." : "") + "</p>",
      raw.kind === "fasta" ? '<p class="raw-reads-fasta">If this is your reference sequence, add it as the FASTA after the HYB file.</p>' : "",
      shown && !kit.downloadsAvailable ? '<p class="raw-reads-note">' + escapeHtml(kit.notAvailable) + "</p>" : "",
      '<div class="raw-reads-actions">' + actions.join("") + "</div>"
    ].join("");
  }

  function renderRawReadsPanel() {
    return [
      '<div class="file-card"><div class="file-card-inner raw-reads-panel">',
      '  <input id="hyb-file-input" class="visually-hidden" type="file" tabindex="-1" accept=".hyb,.txt,.gz,text/plain" aria-label="Choose a HYB file">',
      renderRawReadsBody(true),
      "</div></div>"
    ].join("");
  }

  // Stage one: fetch the primary HYB and its FASTA, then parse as an upload.
  // Stage two (continueExample) starts once the primary file is registered.
  async function loadExample() {
    if (!example) {
      return;
    }
    const session = {};
    state.rawReads = null;
    state.exampleLoadSession = session;
    state.exampleSetup = null;
    state.dialog = null;
    state.error = null;
    state.loading = {
      fileName: example.title,
      totalBytes: 0,
      processedBytes: 0,
      parsedRecords: 0,
      percent: 0,
      stage: "Loading example files"
    };
    render();

    try {
      let received = 0;
      const extraReferences = (example.extraReferences || []).map(function (item) { return item.file; });
      const files = await Promise.all([example.primary.file, example.reference.file].map(function (name) {
        return fetchExampleFile(name, function (bytes) {
          if (state.exampleLoadSession !== session) {
            return;
          }
          received += bytes;
          state.loading.processedBytes = received;
          state.loading.stage = "Loading example files";
          updateLoadingStatus("Loading example files · " + formatBytes(received) + " downloaded");
        });
      }));
      // Both lineages' genomes go in one reference, each dataset mapping to its own.
      const extraFiles = await Promise.all(extraReferences.map(function (name) { return fetchExampleFile(name); }));
      if (state.exampleLoadSession !== session) {
        return;
      }
      state.exampleLoadSession = null;
      if (extraFiles.length) {
        files[1] = createExampleFile(new Blob([files[1]].concat(extraFiles).flatMap(function (file) { return [file, "\n"]; })),
          { fileName: [example.reference.file].concat(extraReferences).join(" + "), type: "text/plain" });
      }
      startParsing(files[0], { referenceFile: files[1], example: true });
    } catch (error) {
      if (state.exampleLoadSession !== session) {
        return;
      }
      state.exampleLoadSession = null;
      state.loading = null;
      const offline = typeof navigator !== "undefined" && navigator.onLine === false;
      const network = offline || /network|failed to fetch|load failed/i.test(error && error.message || "");
      state.error = {
        source: "example",
        title: "The example could not be loaded",
        message: network
          ? "The example files could not be downloaded" + (offline ? " (this device is offline)." : " (network error).")
          : (error && error.message ? error.message : "The included example files are unavailable."),
        hint: network
          ? "Check the connection and press Try again. If it keeps failing, reload the page."
          : "Press Try again, or reload the page."
      };
      render();
    }
  }

  // Updates the loading panel's status line without a full render.
  function updateLoadingStatus(text) {
    const node = app && app.querySelector(".load-status");
    if (node) {
      node.textContent = text;
    }
  }

  // fetch one example file as a File; onBytes(n) reports downloaded bytes
  async function fetchExampleFile(name, onBytes) {
    const response = await fetch(example.url(name), { cache: "no-store" });
    if (!response.ok) {
      throw new Error("The example file " + name + " could not be read (HTTP " + response.status + ").");
    }
    let blob;
    if (response.body && typeof response.body.getReader === "function") {
      const reader = response.body.getReader();
      const chunks = [];
      while (true) {
        const next = await reader.read();
        if (next.done) {
          break;
        }
        chunks.push(next.value);
        if (onBytes) {
          onBytes(next.value.byteLength);
        }
      }
      blob = new Blob(chunks);
    } else {
      blob = await response.blob();
    }
    return createExampleFile(blob, { fileName: name, type: /\.gz$/i.test(name) ? "application/gzip" : "text/plain" });
  }

  // Stage two: the other three replicates go to the Compare page (parsed in
  // workers, as "Add HYB datasets" does) and the arc map gets both folds and
  // the gene track.  The landing page stays usable meanwhile.
  async function continueExample(parsedFile) {
    const comparison = state.comparison;
    if (!example || !comparison) {
      return;
    }
    const setup = { stage: "Downloading the other replicates", done: 0, total: example.replicates.length, error: "", ready: false };
    state.exampleSetup = setup;
    const current = function () {
      return state.exampleSetup === setup && state.comparison === comparison && state.file === parsedFile;
    };
    comparison.conditionALabel = example.labels.A;
    comparison.conditionBLabel = example.labels.B;
    comparison.binSize = example.comparison.binSize;
    comparison.similarityMinimum = example.comparison.similarityMinimum;
    (comparison.datasets || []).forEach(function (dataset) {
      if (dataset.id === PRIMARY_DATASET_ID) {
        dataset.label = example.primary.label;
      }
    });
    if (canRegisterDatasets()) {
      provider.updateDataset(PRIMARY_DATASET_ID, { label: example.primary.label });
    }
    comparison.result = null;
    render();
    try {
      const arcFiles = Promise.all([example.arcMap.a, example.arcMap.b, example.arcMap.annotation].map(function (name) {
        return fetchExampleFile(name);
      }));
      const replicateFiles = [];
      for (let index = 0; index < example.replicates.length; index += 1) {
        replicateFiles.push(await fetchExampleFile(example.replicates[index].file));
        if (!current()) {
          return;
        }
        setup.done = index + 1;
        render();
      }
      const structures = await arcFiles;
      if (!current()) {
        return;
      }
      if (window.Hyb2ArcMap) {
        state.arcMap = state.arcMap || window.Hyb2ArcMap.defaultState();
        await Promise.all([
          window.Hyb2ArcMap.loadFile(state.arcMap, "a", structures[0]),
          window.Hyb2ArcMap.loadFile(state.arcMap, "b", structures[1]),
          window.Hyb2ArcMap.loadFile(state.arcMap, "annotation", structures[2])
        ]);
        state.arcMap.labelOne = example.labels.A;
        state.arcMap.labelTwo = example.labels.B;
      }
      if (!current()) {
        return;
      }
      setup.stage = "Parsing the other replicates";
      setup.done = 0;
      render();
      await loadComparisonFiles(replicateFiles, {
        assign: example.replicates,
        onFile: function (index) {
          if (current()) {
            setup.done = index;
          }
        }
      });
      if (!current()) {
        return;
      }
      if (comparison.error) {
        setup.error = comparison.error;
      } else {
        setup.ready = true;
      }
      render();
    } catch (error) {
      if (!current()) {
        return;
      }
      setup.error = error && error.message ? error.message : "the example files are unavailable.";
      render();
    }
  }

  function createExampleFile(blob, asset) {
    if (typeof File === "function") {
      return new File([blob], asset.fileName, { type: asset.type });
    }
    Object.defineProperty(blob, "name", { value: asset.fileName });
    return blob;
  }

  function startParsing(file, options) {
    state.referenceOnly = false;
    terminateWorker();
    cancelComparisonLoads();
    invalidateFastaLoad();
    const parseOptions = options || {};
    state.rawReads = null;
    const referenceFile = parseOptions.referenceFile || state.landingFastaFile || null;
    state.landingFastaFile = null;
    state.exampleLoadSession = null;
    const parseSession = {
      file: file,
      referenceFile: referenceFile,
      example: !!parseOptions.example
    };
    state.exampleSetup = null;
    state.parseSession = parseSession;
    state.dialog = null;
    state.file = file;
    state.analysisEntered = false;
    state.summary = null;
    state.records = [];
    state.filters = null;
    state.primarySummary = null;
    state.interactionScrollTop = 0;
    state.selectedRecordIndex = null;
    state.contact = null;
    state.region = null;
    state.viewpoint = null;
    state.comparison = null;
    resetAnalysisModules();
    state.structure = null;
    state.evidence = null;
    state.reportExport = null;
    reportExportCache = null;
    state.reportPurpose = "";
    state.reportSelection = null;
    if (window.Hyb2Evidence) window.Hyb2Evidence.cancel();
    state.error = null;
    state.loading = {
      fileName: file.name || "Untitled file",
      totalBytes: file.size,
      processedBytes: 0,
      parsedRecords: 0,
      percent: 0,
      stage: "Reading file"
    };
    render();

    try {
      const worker = new Worker((window.HYB2_ASSET_BASE || "./") + "parser.worker.js");
      state.worker = worker;

      function parseSessionIsCurrent() {
        return state.parseSession === parseSession && state.file === file;
      }

      worker.onmessage = function (messageEvent) {
        if (!parseSessionIsCurrent()) {
          return;
        }
        const message = messageEvent.data || {};

        if (message.type === "progress") {
          const total = message.totalBytes || file.size || 1;
          state.loading = {
            fileName: file.name || "Untitled file",
            totalBytes: total,
            processedBytes: message.processedBytes || 0,
            parsedRecords: message.parsedRecords || 0,
            percent: Math.min(95, Math.round(((message.processedBytes || 0) / total) * 95)),
            stage: message.stage || "Parsing HYB records"
          };
          render();
          return;
        }

        if (message.type === "complete") {
          terminateWorker();
          const summary = message.summary;

          if (!summary || !summary.validRecords) {
            state.loading = null;
            const firstProblem = summary && summary.errors && summary.errors[0];
            state.error = {
              title: "This does not appear to be a valid HYB file",
              message: "No records with at least 15 tab-separated columns, RNA names and valid RNA coordinates were found.",
              fileName: file.name || "Untitled file",
              detail: firstProblem ? describeParseProblem(firstProblem) : "",
              hint: hybFormatHint(),
              rawReadsHint: true
            };
            render();
            return;
          }

          state.loading = {
            fileName: file.name || "Untitled file",
            totalBytes: file.size,
            processedBytes: file.size,
            parsedRecords: summary.validRecords,
            percent: 100,
            stage: "Building summary"
          };
          render();

          window.setTimeout(function () {
            if (!parseSessionIsCurrent()) {
              return;
            }
            state.summary = summary;
            // the parsed file itself; state.summary follows the header's scope
            state.primarySummary = summary;
            state.records = (message.records || []).map(function (record, index) {
              record.index = index;
              return record;
            });
            rebuildFastaMapping(summary);
            state.filters = window.Hyb2Data.defaultInteractionFilters();
            state.interactionScrollTop = 0;
            state.selectedRecordIndex = null;
            state.contact = window.Hyb2Data.defaultContactState(summary);
            state.region = window.Hyb2Data.defaultRegionState(summary, state.records);
            state.viewpoint = window.Hyb2Data.defaultViewpointState(summary, state.records);
            state.comparison = window.Hyb2Data.defaultComparisonState(summary, state.records);
            state.structure = window.Hyb2Data.defaultStructureState();
            state.structure.rna = state.region.rna;
            state.structure.start = state.region.start;
            state.structure.end = state.region.end;
            state.structure.defaultRegionEnd = state.region.end;
            const structurePair = summary.pairCounts && summary.pairCounts[0];
            const secondStructureRna = structurePair ? structurePair.rnaTwo : state.region.rna;
            const secondStructureExtent = window.Hyb2Data.getRnaExtent(state.records, secondStructureRna);
            state.structure.secondRna = secondStructureRna;
            state.structure.secondStart = secondStructureExtent ? secondStructureExtent.min : state.region.start;
            state.structure.secondEnd = secondStructureExtent
              ? Math.min(secondStructureExtent.max, secondStructureExtent.min + 200)
              : state.region.end;
            // Two regions start from region 1's most-supported partner window,
            // not from a copy of region 1.
            const structurePartner = window.Hyb2Data.partnerWindow(state.records, state.structure.rna, state.structure.start, state.structure.end);
            if (structurePartner) {
              state.structure.secondRna = structurePartner.rna;
              state.structure.secondStart = structurePartner.start;
              state.structure.secondEnd = structurePartner.end;
            }
            registerPrimaryDataset(file, summary, state.records);
            state.loading = null;
            state.analysisEntered = false;
            state.activePage = "landing";
            setRouteHash("#/");
            if (parseSession.referenceFile) {
              loadFasta(parseSession.referenceFile);
            }
            if (parseSession.example) {
              continueExample(file);
            }
            // The analysed scope may have moved to several merged datasets
            // before the hash is ready: the file is still this session's
            // primary, and its fingerprint is kept with it.
            const stillPrimary = function () {
              return state.summary === summary || state.primarySummary === summary;
            };
            digestFile(file).then(function (hash) {
              if (stillPrimary()) {
                summary.sha256 = hash;
                summary.sha256Unavailable = !hash;
                updatePrimaryFingerprint(hash);
                if (state.dialog === "files" || !state.analysisEntered) {
                  render();
                }
              }
            }).catch(function () {
              if (stillPrimary()) {
                summary.sha256 = "";
                summary.sha256Unavailable = true;
                updatePrimaryFingerprint("");
                if (state.dialog === "files" || !state.analysisEntered) {
                  render();
                }
              }
            });
          }, 220);
          return;
        }

        if (message.type === "error") {
          terminateWorker();
          state.loading = null;
          state.error = {
            title: "Local parsing could not finish",
            message: message.message || "The file could not be processed in this browser."
          };
          render();
        }
      };

      worker.onerror = function () {
        if (!parseSessionIsCurrent()) {
          return;
        }
        terminateWorker();
        state.loading = null;
        state.error = {
          title: "Local parsing could not finish",
          message: "The browser worker stopped unexpectedly. No file content was uploaded."
        };
        render();
      };

      worker.postMessage({ file: file });
    } catch (error) {
      if (state.parseSession !== parseSession || state.file !== file) {
        return;
      }
      state.loading = null;
      state.error = {
        title: "This browser cannot start the local parser",
        message: error && error.message ? error.message : "No data was uploaded."
      };
      render();
    }
  }

  function rebuildFastaMapping(summary) {
    if (!state.fasta) {
      return;
    }

    const rnas = summary.rnaNames || [];
    const mapping = window.Hyb2Data.buildFastaMapping(rnas, state.fasta.sequences, state.fasta.manualMapping);
    state.fasta.mapping = mapping;
    if (rnas.indexOf(state.fasta.mappingEditorRna) === -1) {
      state.fasta.mappingEditorRna = rnas.find(function (rna) { return !mapping[rna]; }) || rnas[0] || "";
    }
    state.fasta.mappingEditorReference = mapping[state.fasta.mappingEditorRna] || "";
  }

  function navigate(page) {
    const isAnalysis = workspacePages.some(function (item) { return item.id === page; });
    const nextHash = isAnalysis ? "#/workspace/" + page : "#/" + page;
    setRouteHash(nextHash);
  }

  function enterAnalysis() {
    if (!state.summary) {
      return;
    }
    state.analysisEntered = true;
    // the workspace address the tab was opened or reloaded on
    const pending = pendingRouteHash;
    pendingRouteHash = "";
    if (pending) {
      setRouteHash(pending);
      return;
    }
    navigate("overview");
  }

  function setRouteHash(nextHash) {
    if (window.location.hash === nextHash) {
      syncRoute();
      render();
      window.scrollTo(0, 0);
      return;
    }
    window.location.hash = nextHash;
  }

  function featureApi() {
    return {
      render: render,
      navigate: navigate,
      chooseFasta: chooseFasta,
      addFasta: function () { chooseFasta(true); },
      chooseHyb: chooseHyb,
      needsPrimaryFileWarning: needsPrimaryFileWarning,
      chooseComparisonFiles: chooseComparisonFiles,
      removeFasta: removeFasta,
      clearSession: clearSession,
      download: downloadText,
      downloadBlob: downloadBlob,
      showToast: showToast,
      copyText: copyText,
      updateInteractionHash: updateInteractionHash,
      // DataProvider access for page actions (exports, paging).
      queryHybrids: function (query) { return pageData ? pageData.queryHybrids(query) : Promise.resolve({ total: 0, offset: 0, rows: [] }); },
      applyEnergyResult: canRegisterDatasets() ? applyEnergyResult : null,
      getArms: function (selection, query) {
        const current = pageData && pageData.getProvider();
        return current ? current.getArms(selection, query) : Promise.reject(new Error("No data provider is available."));
      },
      loadInteractionWindow: function (start) { return pageData ? pageData.loadInteractionWindow(start) : Promise.resolve(false); },
      dataChanged: function () {
        if (provider && typeof provider.notifyChange === "function") provider.notifyChange();
      },
      followAnalysisScope: analyseAllLoaded,
      removeDataset: function (datasetId) {
        if (provider && typeof provider.removeDataset === "function") provider.removeDataset(datasetId);
        if (state.sampleGroups) {
          const removed = state.sampleGroups[datasetId];
          delete state.sampleGroups[datasetId];
          if (removed && state.compareGroups.includes(removed) && !Object.values(state.sampleGroups).includes(removed)) {
            updateGroups(state.compareGroups);
          }
        }
        // A removed dataset leaves the analysis scope at once.
        const scope = currentScopeValue().split(",").filter(Boolean);
        if (scope.indexOf(datasetId) !== -1) {
          const rest = scope.filter(function (id) { return id !== datasetId; });
          applyAnalysisScope((rest.length ? rest : [PRIMARY_DATASET_ID]).join(","), false).catch(function () {});
        }
      }
    };
  }

  function updatePrimaryFingerprint(hash) {
    if (canRegisterDatasets()) {
      provider.updateDataset(PRIMARY_DATASET_ID, { sha256: hash || null, sha256Unavailable: !hash });
    }
  }

  function canRegisterDatasets() {
    return !!(provider && typeof provider.addDataset === "function");
  }

  // Replace the primary's working copy, not the uploaded file or the session.
  // Provider registration invalidates queries for tables, filters and exports;
  // a fresh record list also invalidates the packed contact-record cache.
  function applyEnergyResult(file, parsed) {
    const primary = (state.datasets || []).find(function (dataset) { return dataset.primary; });
    const previous = state.primarySummary;
    const summary = parsed.summary;
    state.file = file;
    state.primarySummary = summary;
    state.records = parsed.records;
    if (state.summary === previous) state.summary = summary;
    state.reportExport = null;
    reportExportCache = null;
    provider.addDataset({
      id: PRIMARY_DATASET_ID,
      primary: true,
      label: primary && primary.label,
      condition: primary && primary.condition,
      fileName: file.name,
      fileSize: file.size,
      summary: summary,
      records: parsed.records
    });
    digestFile(file).catch(function () { return ""; }).then(function (hash) {
      if (state.file !== file || state.primarySummary !== summary) return;
      summary.sha256 = hash;
      summary.sha256Unavailable = !hash;
      updatePrimaryFingerprint(hash);
    });
  }

  // Registers the parsed primary HYB as the BrowserProvider's "primary"
  // dataset and selects it. Comparison datasets are registered alongside.
  function registerPrimaryDataset(file, summary, records) {
    if (!canRegisterDatasets()) {
      return;
    }
    provider.clear();
    state.scopeRequest = null;
    state.sampleGroups = null;
    state.compareGroups = null;
    state.analysisScopeChosen = false;
    state.analysisScopeKind = null;
    state.scopeParked = null;
    provider.addDataset({
      id: PRIMARY_DATASET_ID,
      primary: true,
      condition: "A",
      label: window.Hyb2Data.datasetLabel(summary.fileName || (file && file.name), "Primary"),
      fileName: summary.fileName || (file && file.name) || "",
      fileSize: summary.fileSize,
      summary: summary,
      records: records
    });
    if (state.fasta) {
      provider.setReference(state.fasta);
    }
    pageData.setSelection({ datasetIds: [PRIMARY_DATASET_ID] }, { keepState: true });
  }

  // What else goes when the primary HYB file is removed or replaced: the
  // session is built on it, so the Compare datasets, arc map files and results
  // go with it (a replacement keeps the reference FASTA).
  function primaryFileDependents(replacing) {
    const others = (state.comparison && state.comparison.datasets || []).filter(function (dataset) { return dataset.id !== PRIMARY_DATASET_ID; }).length;
    const arcMap = state.arcMap || {};
    const arcFiles = ["a", "b", "interactions", "annotation"].filter(function (key) { return arcMap[key]; }).length;
    const items = [];
    if (others) items.push(others + (others === 1 ? " Compare sample" : " Compare samples"));
    if (!replacing && state.fasta) items.push("the reference FASTA");
    if (arcFiles) items.push(arcFiles + (arcFiles === 1 ? " arc map file" : " arc map files"));
    items.push("every result");
    return { others: others, arcFiles: arcFiles, items: items };
  }

  function renderPrimaryFileDialog(replacing) {
    const name = (state.primarySummary || state.summary || {}).fileName || "the interaction data file";
    const dependents = primaryFileDependents(replacing);
    const list = dependents.items.length > 1 ? dependents.items.slice(0, -1).join(", ") + " and " + dependents.items[dependents.items.length - 1] : dependents.items[0];
    const text = replacing
      ? "The new file starts a new analysis: " + list + " are removed. The reference FASTA is kept."
      : "This session is built on this file, so removing it starts over: " + list + " are removed too.";
    return [
      '<div class="pop-layer">',
      '  <section class="dialog" role="dialog" aria-modal="true" aria-labelledby="primary-file-dialog-title" data-dialog>',
      '    <h2 id="primary-file-dialog-title">' + (replacing ? "Replace " : "Remove ") + escapeHtml(name) + "?</h2>",
      "    <p>" + escapeHtml(text) + (dependents.others ? " To drop a single Compare sample, use Remove on the Compare page instead." : "") + " Export anything you want to keep first.</p>",
      '    <div class="dialog-actions"><button class="button button-secondary" type="button" data-action="close-dialog">Cancel</button>' +
        (replacing
          ? '<button class="button" type="button" data-action="confirm-replace-hyb">Choose a new file</button>'
          : '<button class="button button-danger" type="button" data-action="confirm-clear">Remove and start over</button>') + "</div>",
      "  </section>",
      "</div>"
    ].join("");
  }

  function needsPrimaryFileWarning() {
    const dependents = primaryFileDependents(true);
    return dependents.others > 0 || dependents.arcFiles > 0;
  }

  function chooseHyb() {
    const input = document.getElementById("hyb-file-input");
    if (input) {
      input.click();
    }
  }

  function chooseComparisonFiles() {
    const input = document.getElementById("comparison-file-input");
    if (input) {
      input.click();
    }
  }

  // Several FASTA files (one genome each) form one reference: chosen
  // together, or added later with "Add FASTA" (append) instead of Replace.
  let fastaAppendPending = false;

  function chooseFasta(append) {
    fastaAppendPending = append === true;
    const input = document.getElementById("fasta-file-input");
    if (input) {
      input.click();
    }
  }

  function combineFastaFiles(parts, names) {
    if (parts.length === 1 && parts[0] instanceof File) {
      return parts[0];
    }
    const pieces = [];
    parts.forEach(function (part, index) {
      if (index) pieces.push("\n");
      pieces.push(part);
    });
    return new File(pieces, names.join(" + "), { type: "text/plain" });
  }

  // Reparse the complete reference on append: even a pipe in a late header
  // can change all automatic matches. Only explicit choices carry over.
  function fastaUpload(files, append) {
    if (!append || !state.fasta) {
      return combineFastaFiles(files, files.map(function (file) { return file.name; }));
    }
    const loadedNames = String(state.fasta.fileName || "").split(" + ");
    const added = files.filter(function (file) { return loadedNames.indexOf(file.name) === -1; });
    if (!added.length) {
      showToast((files.length === 1 ? files[0].name + " is" : "These files are") + " already in the reference.");
      return null;
    }
    const combined = combineFastaFiles([state.fasta.sourceFile].concat(added), [state.fasta.fileName].concat(added.map(function (file) { return file.name; })));
    combined.manualMapping = state.fasta.manualMapping;
    return combined;
  }

  function invalidateFastaLoad() {
    state.fastaLoadSession = null;
  }

  function setProviderReference(fasta) {
    if (canRegisterDatasets() && typeof provider.setReference === "function") {
      provider.setReference(fasta);
    }
  }

  // RNAs of loaded comparison datasets that the reference FASTA also holds
  // (another lineage's genome, e.g. the example's ZASI replicates on ZILM)
  // join its mapping, by the same name matching; mapped RNAs keep their entry.
  function mapDatasetReferences(rnaNames) {
    const fasta = state.fasta;
    if (!fasta || !fasta.mapping) {
      return false;
    }
    const missing = (rnaNames || []).filter(function (rna) { return !Object.hasOwn(fasta.mapping, rna); });
    const found = window.Hyb2Data.buildFastaMapping(missing, fasta.sequences, fasta.manualMapping);
    let added = false;
    Object.keys(found).forEach(function (rna) {
      fasta.mapping[rna] = found[rna];
      added = true;
    });
    return added;
  }

  function loadedDatasetRnaNames() {
    const names = new Set();
    if (provider && provider.datasets && typeof provider.datasets.forEach === "function") {
      provider.datasets.forEach(function (dataset) {
        ((dataset.summary && dataset.summary.rnaNames) || []).forEach(function (rna) {
          names.add(rna);
        });
      });
    }
    return Array.from(names);
  }

  function notifyReferenceMetadata() {
    if (canRegisterDatasets() && typeof provider.notifyChange === "function") {
      provider.notifyChange({ metadataOnly: true });
    }
  }

  function removeFasta() {
    invalidateFastaLoad();
    state.fasta = null;
    setProviderReference(null);
    if (state.viewpoint) {
      state.viewpoint.results = null;
      state.viewpoint.rangeMode = "coordinates";
    }
    if (state.structure && state.structure.source === "reference" && window.Hyb2Structure) {
      window.Hyb2Structure.reset(state, { clearConstraints: true });
    }
    render();
  }

  async function loadFasta(file, standalone) {
    const primaryFile = state.file;
    const primarySummary = state.summary;
    const fastaLoadSession = { file: file, primaryFile: primaryFile, primarySummary: primarySummary };
    state.fastaLoadSession = fastaLoadSession;

    function fastaLoadSessionIsCurrent() {
      return state.fastaLoadSession === fastaLoadSession &&
        state.file === primaryFile &&
        state.summary === primarySummary;
    }

    if (!standalone && (!primaryFile || !primarySummary)) {
      invalidateFastaLoad();
      return;
    }

    if (!state.analysisEntered) {
      render();
    }

    let loadedFasta = null;
    try {
      showToast("Reading reference FASTA…");
      const text = await file.text();
      if (!fastaLoadSessionIsCurrent()) {
        return;
      }
      const sequences = window.Hyb2Data.parseFasta(text);

      if (!sequences.length) {
        throw new Error("No FASTA records with a header and sequence were found.");
      }

      const unsupportedEntries = sequences.filter(function (entry) {
        return entry.invalidCharacters && entry.invalidCharacters.length;
      });
      const unsupportedCharacters = Array.from(new Set(unsupportedEntries.flatMap(function (entry) {
        return entry.invalidCharacters;
      })));

      const manualMapping = file.manualMapping || Object.create(null);
      const names = standalone ? [] : primarySummary.rnaNames || [];
      const mapping = window.Hyb2Data.buildFastaMapping(names, sequences, manualMapping);
      const mappingEditorRna = names.find(function (rna) { return !mapping[rna]; }) || names[0] || "";
      loadedFasta = {
        fileName: file.name || "reference.fasta",
        fileSize: file.size,
        sourceFile: file,
        sequences: sequences,
        mapping: mapping,
        manualMapping: manualMapping,
        mappingEditorRna: mappingEditorRna,
        mappingEditorReference: mapping[mappingEditorRna] || "",
        unsupportedSequenceEntries: unsupportedEntries.length,
        unsupportedCharacters: unsupportedCharacters,
        sha256: "",
        sha256Unavailable: false
      };
      if (!fastaLoadSessionIsCurrent()) {
        return;
      }
      state.fasta = loadedFasta;
      mapDatasetReferences(loadedDatasetRnaNames());
      setProviderReference(loadedFasta);
      if (standalone) {
        resetAnalysisModules();
        state.referenceOnly = true;
        state.analysisEntered = true;
        state.landingFastaFile = state.dialog = null;
        state.summary = { fileName: file.name, fileSize: file.size, rnaNames: [], validRecords: 0 };
        state.reference = provider.referenceInfo([]);
        state.structure = window.Hyb2Data.defaultStructureState();
        const first = sequences[0];
        Object.assign(state.structure, { rna: first.id, start: 1, end: first.sequence.length, defaultRegionEnd: first.sequence.length });
        window.Hyb2Data.setStructureSteps(state.structure, { evidence: "sequence" });
        state.view = window.Hyb2PageData.freshView();
        pendingRouteHash = "";
        navigate("structure");
      }
      if (state.viewpoint) {
        state.viewpoint.results = null;
        if (state.viewpoint.rangeMode === "reference" &&
            !window.Hyb2Data.findFastaEntry(loadedFasta, state.viewpoint.rna)) {
          state.viewpoint.rangeMode = "coordinates";
        }
      }
      if (!standalone && state.structure && state.structure.source === "reference" && window.Hyb2Structure) {
        window.Hyb2Structure.reset(state, { clearConstraints: true });
      }
      render();
      showToast(unsupportedEntries.length
        ? "Reference FASTA loaded with unsupported symbols preserved; affected regions cannot be folded until corrected."
        : "Reference FASTA loaded.");
      const hash = await digestFile(file);
      if (state.fasta !== loadedFasta) {
        return;
      }
      loadedFasta.sha256 = hash;
      loadedFasta.sha256Unavailable = !hash;
      notifyReferenceMetadata();
      if (state.fastaLoadSession === fastaLoadSession) {
        invalidateFastaLoad();
      }
      if (state.dialog === "files" || !state.analysisEntered) {
        render();
      }
    } catch (error) {
      if (loadedFasta) {
        if (state.fasta !== loadedFasta) {
          return;
        }
        loadedFasta.sha256 = "";
        loadedFasta.sha256Unavailable = true;
        notifyReferenceMetadata();
        if (state.fastaLoadSession === fastaLoadSession) {
          invalidateFastaLoad();
        }
        if (state.dialog === "files" || !state.analysisEntered) {
          render();
        }
        showToast("Reference FASTA loaded, but its SHA-256 fingerprint is unavailable.");
        return;
      }
      if (!fastaLoadSessionIsCurrent()) {
        return;
      }
      invalidateFastaLoad();
      if (!state.analysisEntered) {
        render();
      }
      showToast(error && error.message ? error.message : "The FASTA file could not be parsed.");
    }
  }

  // options.assign[index] = { label, condition } overrides a file's label and
  // condition (the example); options.onFile(index) reports progress.
  async function loadComparisonFiles(files, options) {
    const settings = options || {};
    const assign = settings.assign || [];
    const comparisonSession = state.comparison;
    const primaryFile = state.file;

    if (!comparisonSession || !files.length) {
      return;
    }

    cancelComparisonLoads();
    const comparisonLoadSession = {};
    state.comparisonLoadSession = comparisonLoadSession;

    function comparisonSessionIsCurrent() {
      return state.comparison === comparisonSession &&
        state.file === primaryFile &&
        state.comparisonLoadSession === comparisonLoadSession;
    }

    comparisonSession.error = "";
    comparisonSession.loading = { total: files.length, completed: 0, fileName: files[0].name || "HYB file" };
    comparisonSession.result = null;
    comparisonSession.selection = null;
    render();
    const failures = [];

    for (let index = 0; index < files.length; index += 1) {
      const file = files[index];
      if (!comparisonSessionIsCurrent()) {
        return;
      }
      comparisonSession.loading = { total: files.length, completed: index, fileName: file.name || "HYB file" };
      if (settings.onFile) {
        settings.onFile(index);
      }
      render();

      try {
        const parsed = await parseComparisonFile(file);
        if (!comparisonSessionIsCurrent()) {
          return;
        }
        if (!parsed.summary.validRecords) {
          throw new Error("No valid HYB records were found.");
        }
        let sha256 = "";
        try {
          sha256 = await digestFile(file);
        } catch (digestError) {
          sha256 = "";
        }
        if (!comparisonSessionIsCurrent()) {
          return;
        }
        parsed.summary.sha256 = sha256;
        parsed.summary.sha256Unavailable = !sha256;
        const datasetId = "comparison_" + Date.now().toString(36) + "_" + index;
        const records = parsed.records.map(function (record, recordIndex) {
          record.index = recordIndex;
          return record;
        });
        // Registered in the BrowserProvider; the Compare page lists it via
        // DataProvider.listDatasets().
        provider.addDataset({
          id: datasetId,
          fileName: file.name || "comparison.hyb",
          fileSize: file.size,
          sha256: sha256 || null,
          sha256Unavailable: !sha256,
          summary: parsed.summary,
          records: records,
          condition: assign[index] && assign[index].condition || window.Hyb2Data.inferComparisonCondition(file.name, comparisonSession.datasets),
          label: assign[index] && assign[index].label ||
            window.Hyb2Data.datasetLabel(file.name, "Dataset " + (comparisonSession.datasets.length + index + 1))
        });
        if (mapDatasetReferences(parsed.summary.rnaNames)) {
          notifyReferenceMetadata();
        }
        comparisonSession.result = null;
        comparisonSession.selection = null;
      } catch (error) {
        if (!comparisonSessionIsCurrent()) {
          return;
        }
        failures.push((file.name || "one file") + ": " + (error && error.message ? error.message : "parsing failed."));
        comparisonSession.error = "Could not add " + failures.join(" · ");
      }
    }

    if (!comparisonSessionIsCurrent()) {
      return;
    }
    comparisonSession.loading = null;
    comparisonSession.result = null;
    state.comparisonLoadSession = null;
    render();
    // Say how many files were added, and which failed, wherever they were
    // added from; after the scope update so its own toast does not hide it.
    const added = files.length - failures.length;
    const message = failures.length
      ? "Added " + added + " of " + files.length + (files.length === 1 ? " file" : " files") + ". Could not add " + failures.join(" · ")
      : (files.length === 1 ? "Comparison file parsed." : "Comparison files parsed.");
    return Promise.resolve(analyseAllLoaded()).then(function (scopeApplied) {
      const scope = scopeApplied && analysisScopes().find(function (item) { return item.value === currentScopeValue(); });
      showToast(scope ? message + " Analysing: " + scope.label + "." : message);
    });
  }

  function parseComparisonFile(file) {
    return new Promise(function (resolve, reject) {
      let worker;
      let settled = false;
      const parser = {
        cancel: function () {
          if (settled) {
            return;
          }
          settled = true;
          if (worker) {
            worker.terminate();
          }
          state.comparisonParsers.delete(parser);
          const error = new Error("Comparison parsing was cancelled.");
          error.name = "AbortError";
          reject(error);
        }
      };

      function settle(callback, value) {
        if (settled) {
          return;
        }
        settled = true;
        if (worker) {
          worker.terminate();
        }
        state.comparisonParsers.delete(parser);
        callback(value);
      }

      try {
        worker = new Worker((window.HYB2_ASSET_BASE || "./") + "parser.worker.js");
      } catch (error) {
        settle(reject, error);
        return;
      }
      state.comparisonParsers.add(parser);

      worker.onmessage = function (event) {
        const message = event.data || {};
        if (message.type === "complete") {
          settle(resolve, { summary: message.summary, records: message.records || [] });
        }
        if (message.type === "error") {
          settle(reject, new Error(message.message || "The local parser could not read this file."));
        }
      };
      worker.onerror = function () {
        settle(reject, new Error("The local parser stopped unexpectedly."));
      };
      try {
        worker.postMessage({ file: file });
      } catch (error) {
        settle(reject, error);
      }
    });
  }

  // Stop the DESeq2 and RNAcofold workers a comparison may have started; a
  // reply from a stale run must not land in the next file's state.
  function stopAnalysisWorkers() {
    if (window.Hyb2Batch) window.Hyb2Batch.stopAll();
    if (window.Hyb2DeseqCard && typeof window.Hyb2DeseqCard.stop === "function") {
      window.Hyb2DeseqCard.stop();
    }
    if (window.Hyb2FoldingEnergy && typeof window.Hyb2FoldingEnergy.stop === "function" && state.foldingEnergy) {
      window.Hyb2FoldingEnergy.stop(state.foldingEnergy);
    }
  }

  // Arc map, region panels and folding energy keep their own state beside
  // state.comparison; loading or closing a file returns them to defaults.
  function resetAnalysisModules() {
    stopAnalysisWorkers();
    state.arcMap = moduleDefaultState(window.Hyb2ArcMap);
    state.regionPanels = moduleDefaultState(window.Hyb2RegionPanels);
    state.foldingEnergy = moduleDefaultState(window.Hyb2FoldingEnergy);
  }

  function moduleDefaultState(module) {
    return module && typeof module.defaultState === "function" ? module.defaultState() : null;
  }

  function cancelComparisonLoads() {
    state.comparisonLoadSession = null;
    Array.from(state.comparisonParsers).forEach(function (parser) {
      parser.cancel();
    });
    state.comparisonParsers.clear();
  }

  // ---- Page settings in the address (#/workspace/<page>?key=value)
  // Interactions filters, Contact Map settings and the RNA Structure view
  // are written to the hash query (replaceState, no history entry) on every
  // draw, so Back/Forward, a reload and a shared link reopen them. Only
  // values that differ from the defaults are written. A query is read
  // defensively: unknown keys are ignored, and a value the loaded data does
  // not offer (an RNA not in the file, a bin size not listed) keeps its
  // default.
  const NUMERIC_QUERY_VALUE = /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/;
  const INTERACTION_QUERY_KEYS = {
    rna: "rna", partner: "partner", type: "type", chimeraType: "chimera", countMode: "count", search: "q",
    armOneStart: "a1start", armOneEnd: "a1end", armTwoStart: "a2start", armTwoEnd: "a2end",
    maxEvalue: "maxE", minDg: "minDg", maxDg: "maxDg", minSupport: "minSupport"
  };
  const CONTACT_QUERY_KEYS = {
    datasetId: "dataset", rnaX: "x", rnaY: "y", binSize: "bin", measure: "measure", orientation: "orientation",
    chimeraType: "chimera", homodimer: "homodimer", palette: "palette", scale: "scale", colourCap: "cap", customCap: "customCap"
  };
  const NUMERIC_FILTER_KEYS = ["armOneStart", "armOneEnd", "armTwoStart", "armTwoEnd", "maxEvalue", "minDg", "maxDg", "minSupport"];

  function queryHasAny(query, names) {
    return Object.keys(names).some(function (key) { return query.has(names[key]); });
  }

  function chimeraTypeAllowed(value) {
    return value === "all" || ((state.summary && state.summary.chimeraTypes) || []).some(function (item) { return item && item.name === value; });
  }

  function rnaAllowed(value) {
    return ((state.summary && state.summary.rnaNames) || []).indexOf(value) !== -1;
  }

  function interactionFilterAllowed(key, value) {
    if (key === "rna" || key === "partner") return value === "" || rnaAllowed(value);
    if (key === "type") return ["all", "intra", "inter", "homodimer"].indexOf(value) !== -1;
    if (key === "chimeraType") return chimeraTypeAllowed(value);
    if (key === "countMode") return value === "support" || value === "records";
    if (key === "search") return value.length <= 200;
    return NUMERIC_FILTER_KEYS.indexOf(key) === -1 || value === "" || NUMERIC_QUERY_VALUE.test(value);
  }

  function contactSettingAllowed(key, value) {
    if (key === "datasetId") return value === "" || (state.datasets || []).some(function (dataset) { return dataset.id === value; });
    if (key === "rnaX" || key === "rnaY") return rnaAllowed(value);
    if (key === "binSize") return ["5", "10", "25", "50", "100"].indexOf(value) !== -1;
    if (key === "measure") return value === "records" || value === "support";
    if (key === "orientation") return value === "normalised" || value === "original";
    if (key === "chimeraType") return chimeraTypeAllowed(value);
    if (key === "homodimer") return ["all", "only", "exclude"].indexOf(value) !== -1;
    if (key === "palette") {
      const palettes = (window.Hyb2UI && window.Hyb2UI.contactPalettes) || [{ value: "colour" }, { value: "monochrome" }];
      return palettes.some(function (palette) { return palette.value === value; });
    }
    if (key === "scale") return value === "linear" || value === "log";
    if (key === "colourCap") return ["90", "95", "99", "max", "custom"].indexOf(value) !== -1;
    if (key === "customCap") return value === "" || NUMERIC_QUERY_VALUE.test(value);
    return false;
  }

  function applyRouteQuery(page, query) {
    try {
      if (page === "interactions" && state.filters && queryHasAny(query, INTERACTION_QUERY_KEYS)) {
        const filters = window.Hyb2Data.defaultInteractionFilters();
        Object.keys(INTERACTION_QUERY_KEYS).forEach(function (key) {
          const value = query.get(INTERACTION_QUERY_KEYS[key]);
          if (value !== null && interactionFilterAllowed(key, value)) filters[key] = value;
        });
        // the address holds every non-default filter: the others return
        // to their defaults (an older ?rna= link also cleared the partner)
        Object.assign(state.filters, filters);
        state.selectedRecordIndex = null;
        state.interactionScrollTop = 0;
        return;
      }
      if (page === "contact-map" && state.contact && queryHasAny(query, CONTACT_QUERY_KEYS)) {
        const contact = state.contact;
        const defaults = window.Hyb2Data.defaultContactState(state.summary);
        let dataChanged = false;
        Object.keys(CONTACT_QUERY_KEYS).forEach(function (key) {
          const raw = query.get(CONTACT_QUERY_KEYS[key]);
          const value = raw !== null && contactSettingAllowed(key, raw) ? raw : String(defaults[key] == null ? "" : defaults[key]);
          const next = key === "binSize" ? Number(value) : value;
          if (String(contact[key] == null ? "" : contact[key]) === String(next)) return;
          contact[key] = next;
          if (["palette", "scale", "colourCap", "customCap"].indexOf(key) === -1) dataChanged = true;
        });
        // a cap that only follows the scale (log1p: maximum) is not a choice
        if (query.has("cap") && contact.colourCap !== (contact.scale === "log" ? "max" : "95")) contact.colourCapChosen = true;
        if (dataChanged) {
          contact.selection = null;
          contact.overviewSelection = null;
          contact.zoomSelection = null;
          contact.overviewView = null;
          contact.zoomView = null;
          contact.detailView = null;
          contact.matrix = null;
          contact.matrixStale = false;
        }
        return;
      }
      if (page === "structure" && state.structure && query.has("view")) {
        const view = query.get("view");
        if (["varna", "folded", "arc", "matrix"].indexOf(view) !== -1) state.structure.viewMode = view;
      }
    } catch (error) {
      // a malformed address keeps the page's current settings
    }
  }

  function routeQueryFor(page) {
    const parameters = new URLSearchParams();
    if (page === "interactions" && state.filters) {
      const defaults = window.Hyb2Data.defaultInteractionFilters();
      Object.keys(INTERACTION_QUERY_KEYS).forEach(function (key) {
        const value = state.filters[key] == null ? "" : String(state.filters[key]);
        if (value !== String(defaults[key])) parameters.set(INTERACTION_QUERY_KEYS[key], value);
      });
    } else if (page === "contact-map" && state.contact) {
      const defaults = window.Hyb2Data.defaultContactState(state.summary);
      Object.keys(CONTACT_QUERY_KEYS).forEach(function (key) {
        const value = state.contact[key] == null ? "" : String(state.contact[key]);
        if (value !== String(defaults[key] == null ? "" : defaults[key])) parameters.set(CONTACT_QUERY_KEYS[key], value);
      });
    } else if (page === "structure" && state.structure) {
      if (state.structure.viewMode && state.structure.viewMode !== "varna") parameters.set("view", state.structure.viewMode);
    }
    return parameters.toString();
  }

  // Writes the current page's settings to the address. Only while the
  // address already names this page: a navigation whose hashchange has not
  // arrived yet keeps its new address.
  function updateRouteQuery() {
    if (!state.summary || !state.analysisEntered ||
        ["interactions", "contact-map", "structure"].indexOf(state.activePage) === -1) {
      return;
    }
    try {
      const current = String(window.location.hash || "");
      const base = "#/workspace/" + state.activePage;
      if (current.split("?")[0] !== base) {
        return;
      }
      const suffix = routeQueryFor(state.activePage);
      const next = base + (suffix ? "?" + suffix : "");
      if (next !== current) {
        window.history.replaceState(null, "", next);
        lastRouteHash = next;
      }
    } catch (error) {
      // a sandboxed page may refuse to rewrite its URL
    }
  }

  // kept for analysis-ui.js, which calls it after an Interactions filter
  function updateInteractionHash() {
    updateRouteQuery();
  }

  const ACTIONS_WITHOUT_DATA = ["choose-comparison-files"];

  // A clipboard write that must start inside a click but whose text comes
  // later: a ClipboardItem holding a promise keeps the click's permission.
  // Null where the browser cannot do that (copyText then writes as usual).
  function openClipboardSlot() {
    if (!navigator.clipboard || typeof navigator.clipboard.write !== "function" || typeof window.ClipboardItem !== "function") {
      return null;
    }
    const slot = { settled: false, confirmation: "" };
    const text = new Promise(function (resolve, reject) {
      slot.fill = function (value, confirmation) {
        slot.settled = true;
        slot.confirmation = confirmation;
        resolve(new Blob([value], { type: "text/plain" }));
      };
      slot.cancel = function () {
        slot.settled = true;
        reject(new Error("nothing to copy"));
      };
    });
    let item;
    try {
      item = new window.ClipboardItem({ "text/plain": text });
    } catch (error) {
      return null;
    }
    slot.written = navigator.clipboard.write([item]);
    slot.written.then(function () {
      if (slot.confirmation) showToast(slot.confirmation);
    }, function () {
      if (slot.confirmation) showToast("Could not copy to the clipboard. Press the button again.");
    });
    text.catch(function () {});
    return slot;
  }

  function copyText(text, confirmation) {
    if (clipboardSlot && !clipboardSlot.settled) {
      clipboardSlot.fill(text, confirmation);
      return;
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(function () {
        showToast(confirmation);
      }).catch(function () {
        fallbackCopy(text, confirmation);
      });
      return;
    }
    fallbackCopy(text, confirmation);
  }

  function fallbackCopy(text, confirmation) {
    const textArea = document.createElement("textarea");
    textArea.value = text;
    textArea.style.position = "fixed";
    textArea.style.opacity = "0";
    document.body.appendChild(textArea);
    textArea.select();
    try {
      document.execCommand("copy");
      showToast(confirmation);
    } catch (error) {
      showToast("Copy is unavailable in this browser.");
    }
    textArea.remove();
  }

  // Files up to this size go to WebCrypto in one buffer; larger ones (or
  // any file when WebCrypto is missing, e.g. plain-http hosting) are hashed
  // in DIGEST_SLICE_BYTES slices so the whole file never sits in memory.
  const DIGEST_WHOLE_FILE_BYTES = 128 * 1024 * 1024;
  const DIGEST_SLICE_BYTES = 8 * 1024 * 1024;

  async function digestFile(file) {
    const size = Number(file && file.size) || 0;
    if (window.crypto && window.crypto.subtle && size <= DIGEST_WHOLE_FILE_BYTES) {
      const buffer = await file.arrayBuffer();
      const digest = await window.crypto.subtle.digest("SHA-256", buffer);
      return Array.from(new Uint8Array(digest)).map(function (byte) {
        return byte.toString(16).padStart(2, "0");
      }).join("");
    }
    if (!window.Hyb2Data || typeof window.Hyb2Data.createSha256 !== "function" || typeof file.slice !== "function") {
      return "";
    }
    const hasher = window.Hyb2Data.createSha256();
    for (let offset = 0; offset < size; offset += DIGEST_SLICE_BYTES) {
      hasher.update(new Uint8Array(await file.slice(offset, Math.min(size, offset + DIGEST_SLICE_BYTES)).arrayBuffer()));
    }
    return hasher.hex();
  }

  function clearSession() {
    terminateWorker();
    cancelComparisonLoads();
    invalidateFastaLoad();
    state.exampleLoadSession = null;
    state.exampleSetup = null;
    state.landingFastaFile = null;
    state.parseSession = null;
    state.analysisEntered = false;
    state.dialog = null;
    state.file = null;
    state.summary = null;
    state.records = [];
    state.primarySummary = null;
    state.fasta = null;
    state.filters = null;
    state.interactionScrollTop = 0;
    state.selectedRecordIndex = null;
    state.contact = null;
    state.region = null;
    state.viewpoint = null;
    state.comparison = null;
    resetAnalysisModules();
    state.structure = null;
    state.evidence = null;
    state.reportExport = null;
    reportExportCache = null;
    state.reportPurpose = "";
    state.reportSelection = null;
    if (window.Hyb2Evidence) window.Hyb2Evidence.cancel();
    state.loading = null;
    state.error = null;
    releaseProviderData();
    setRouteHash("#/");
    focusStartPage();
  }

  // After starting over the control that did it is gone: focus the start page.
  function focusStartPage() {
    window.setTimeout(function () {
      const main = document.getElementById("main-content");
      if (main && (!document.activeElement || document.activeElement === document.body)) {
        main.focus({ preventScroll: true });
      }
    }, 60);
  }

  // Website shell: forget every registered dataset and the selection.
  function releaseProviderData() {
    state.referenceOnly = false;
    state.scopeRequest = null;
    state.sampleGroups = state.compareGroups = null;
    if (canRegisterDatasets()) {
      provider.clear();
    }
    state.selection = null;
    state.datasets = [];
    state.reference = null;
    state.view = window.Hyb2PageData.freshView();
    if (pageData) {
      pageData.invalidate();
    }
  }

  function resetToLanding() {
    terminateWorker();
    cancelComparisonLoads();
    invalidateFastaLoad();
    state.rawReads = null;
    state.exampleLoadSession = null;
    state.exampleSetup = null;
    state.landingFastaFile = null;
    state.parseSession = null;
    state.analysisEntered = false;
    state.file = null;
    state.summary = null;
    state.records = [];
    state.primarySummary = null;
    state.fasta = null;
    state.filters = null;
    state.interactionScrollTop = 0;
    state.selectedRecordIndex = null;
    state.contact = null;
    state.region = null;
    state.viewpoint = null;
    state.comparison = null;
    resetAnalysisModules();
    state.structure = null;
    state.evidence = null;
    state.reportExport = null;
    reportExportCache = null;
    state.reportPurpose = "";
    state.reportSelection = null;
    if (window.Hyb2Evidence) window.Hyb2Evidence.cancel();
    state.loading = null;
    state.error = null;
    state.activePage = "landing";
    state.dialog = null;
    releaseProviderData();
    setRouteHash("#/");
    focusStartPage();
  }

  function terminateWorker() {
    terminateParserWorker();
    if (window.Hyb2Structure) window.Hyb2Structure.cancel(state);
  }

  function terminateParserWorker() {
    if (state.worker) {
      state.worker.terminate();
      state.worker = null;
    }
  }

  function downloadSummary() {
    // A merged scope has no single file to hash: Hyb2UI.sourceHyb lists each
    // file with its own SHA-256 (sha256Status "per-dataset").
    const source = window.Hyb2UI.sourceHyb(state);
    const payload = {
      application: "HYB2 Web Lite",
      version: "0.5.0",
      buildCommit: window.HYB2_BUILD && window.HYB2_BUILD.commit || "unknown",
      sourceFile: Object.assign({ name: source.fileName, bytes: source.fileSize, sha256: source.sha256, sha256Status: source.sha256Status },
        source.datasets ? { files: source.datasets } : {}),
      analysis: "overview",
      generatedLocally: true,
      summary: state.summary
    };
    downloadText("hyb2-overview-summary.json", JSON.stringify(payload, null, 2), "application/json");
    showToast("Summary JSON downloaded.");
  }

  // Complete record-derived CSVs; every row comes from the DataProvider.
  function withAllRows(callback) {
    if (!pageData) {
      return;
    }
    pageData.queryHybrids({ offset: 0, limit: null }).then(function (result) {
      callback(result && result.rows || []);
    }).catch(function (error) {
      showToast(error && error.message ? error.message : "The interaction rows could not be loaded.");
    });
  }

  function downloadRnaCounts() {
    withAllRows(function (rows) {
      downloadText("rna_counts.csv", window.Hyb2Data.rnaCountsToCsv(rows), "text/csv");
      showToast("RNA counts CSV downloaded.");
    });
  }

  function downloadRnaPairs() {
    withAllRows(function (rows) {
      downloadText("rna_pairs.csv", window.Hyb2Data.rnaPairsToCsv(rows), "text/csv");
      showToast("RNA-pair counts CSV downloaded.");
    });
  }

  function downloadValidationReport() {
    const rows = [["dataset_id", "file_name", "line", "error", "content"]].concat(state.summary.errors.map(function (error) {
      return [error.datasetId || "", error.fileName || (!error.datasetId ? state.summary.fileName : ""), error.line, error.error, error.content];
    }));
    const csv = rows.map(function (row) {
      return row.map(csvCell).join(",");
    }).join("\n");
    const sampled = !!state.summary.errorSampleTruncated;
    downloadText(sampled ? "hyb2-validation-error-sample.csv" : "hyb2-validation-report.csv", csv, "text/csv");
    showToast(sampled
      ? "First invalid rows downloaded; the Import check page shows how many were omitted."
      : "Validation report downloaded.");
  }

  // ---- Report exports: files built from one result record (results.js)

  const REPORT_NOW = { immediate: true };

  let reportExportCache = null;
  let reportExportSession = 0;

  // the record of the export, with every filtered row from the DataProvider
  function prepareReportRecord() {
    if (!window.Hyb2Results) {
      return Promise.reject(new Error("The result exports are unavailable in this build."));
    }
    const query = pageData ? pageData.queryHybrids({ filters: Object.assign({}, state.filters || {}), offset: 0, limit: window.Hyb2Results.MAX_ANALYSIS_ROWS }) : Promise.resolve(null);
    return Promise.resolve(query).then(function (result) {
      const rows = result && Array.isArray(result.rows) ? result.rows : null;
      return window.Hyb2Results.build(state, { interactionRows: rows, interactionTotal: result && Number.isFinite(result.total) ? result.total : undefined });
    });
  }

  // An open panel remembers file choices, not the result selected when it
  // opened. Rebuild for every export, including a candidate changed in place.
  function prepareReportExport() {
    const previous = reportExportCache;
    return prepareReportRecord().then(function (record) {
      const cache = { record: record, exclude: previous ? previous.exclude : {} };
      if (previous && reportExportCache === previous && state.reportExport) {
        reportExportCache = cache;
        state.reportExport.list = listReportFiles(cache);
        if (state.activePage === "report") render(REPORT_NOW);
      }
      return cache;
    });
  }

  // the package as it will be downloaded: without the files left out, with
  // a manifest that lists them
  function reportPackage(cache) {
    return window.Hyb2Results.withManifest(window.Hyb2Results.files(cache.record, { exclude: cache.exclude }), cache.record);
  }

  function listReportFiles(cache) {
    const all = window.Hyb2Results.files(cache.record);
    const kept = window.Hyb2Results.files(cache.record, { exclude: cache.exclude });
    const keptPaths = {};
    kept.forEach(function (file) { keptPaths[file.path] = file; });
    return all.map(function (file) {
      const shown = keptPaths[file.path] || file;
      return { path: file.path, description: shown.description, fields: shown.fields, bytes: new TextEncoder().encode(shown.text).length,
        excluded: !keptPaths[file.path], required: !!window.Hyb2Results.REQUIRED_FILES[file.path] };
    }).concat([{ path: "manifest.json", description: "File list with sizes and SHA-256, and the files left out.", fields: ["schema", "run", "generatedAt", "application", "scope", "files", "leftOutByResearcher", "note"], bytes: 0, excluded: false, required: true }]);
  }

  function openReportExport(audience) {
    reportExportSession += 1;
    const session = reportExportSession;
    reportExportCache = null;
    state.reportExport = { audience: audience, status: audience === "people" ? "ready" : "preparing", list: [], error: "" };
    render(REPORT_NOW);
    if (audience === "people") {
      return;
    }
    prepareReportRecord().then(function (record) {
      if (session !== reportExportSession || !state.reportExport) {
        return;
      }
      reportExportCache = { record: record, exclude: {} };
      state.reportExport.status = "ready";
      state.reportExport.list = listReportFiles(reportExportCache);
      render(REPORT_NOW);
    }).catch(function (error) {
      if (session !== reportExportSession || !state.reportExport) {
        return;
      }
      state.reportExport.status = "error";
      state.reportExport.error = error && error.message ? error.message : "The export could not be prepared.";
      render(REPORT_NOW);
    });
  }

  function toggleReportFile(path) {
    if (!reportExportCache || window.Hyb2Results.REQUIRED_FILES[path]) {
      return;
    }
    reportExportCache.exclude[path] = !reportExportCache.exclude[path];
    state.reportExport.list = listReportFiles(reportExportCache);
    render(REPORT_NOW);
  }

  function downloadReportZip() {
    if (!reportExportCache) {
      return;
    }
    prepareReportExport().then(function (cache) {
      return reportPackage(cache).then(function (files) {
        downloadBlob("hyb2-result" + (cache.record.scope.kind === "selected_results" ? "-selected" : "") + ".zip", window.Hyb2Results.zip(files, "hyb2-result"));
        showToast("Result package built and downloaded.");
      });
    }).catch(function (error) {
      showToast(error && error.message ? error.message : "The package could not be prepared.");
    });
  }

  // One self-contained HTML file: the report article with this page's
  // stylesheets and images inlined, without the buttons that need the app.
  function downloadOfflineReport() {
    const article = document.querySelector("[data-report-page]");
    if (!article) {
      showToast("Open the report first.");
      return;
    }
    const clone = article.cloneNode(true);
    clone.querySelectorAll("[data-report-export-panel], .report-actions, button, input.report-select").forEach(function (node) { node.remove(); });
    clone.querySelectorAll("details").forEach(function (node) { node.setAttribute("open", ""); });
    // the purpose box becomes the researcher's text (or goes)
    clone.querySelectorAll(".report-purpose, .report-purpose-print").forEach(function (node) { node.remove(); });
    const purpose = String(state.reportPurpose || "").trim();
    const status = clone.querySelector("#report-status .report-section-body");
    if (purpose && status) {
      const line = document.createElement("p");
      line.className = "report-purpose-print";
      line.innerHTML = "<strong>Purpose:</strong> ";
      line.appendChild(document.createTextNode(purpose));
      status.insertBefore(line, status.firstChild);
    }
    const css = [];
    Array.prototype.forEach.call(document.styleSheets, function (sheet) {
      try {
        css.push(Array.prototype.map.call(sheet.cssRules, function (rule) { return rule.cssText; }).join("\n"));
      } catch (error) {
        // a cross-origin sheet (none in this app) cannot be read
      }
    });
    const images = Array.prototype.slice.call(clone.querySelectorAll("img"));
    Promise.all(images.map(function (img) {
      return fetch(img.src).then(function (response) { return response.blob(); }).then(function (blob) {
        return new Promise(function (resolve) {
          const reader = new FileReader();
          reader.onload = function () { img.src = reader.result; resolve(); };
          reader.onerror = function () { img.remove(); resolve(); };
          reader.readAsDataURL(blob);
        });
      }).catch(function () { img.remove(); });
    })).then(function () {
      const theme = document.documentElement.getAttribute("data-theme") || "light";
      const title = "HYB2 report · " + (state.summary && state.summary.fileName || "session");
      const html = "<!doctype html>\n<html lang=\"en\" data-theme=\"" + theme + "\"><head><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width, initial-scale=1\"><title>" + escapeHtml(title) +
        "</title><style>" + css.join("\n").replace(/<\/style/gi, "<\\/style") + "\nbody{margin:0;background:var(--background,#fff)}.report-offline-main{max-width:1180px;margin:0 auto;padding:24px 16px}</style></head><body><main class=\"report-offline-main\">" +
        clone.outerHTML + "<p class=\"report-note\">Offline copy of the HYB2 Web Lite report. The data tables and machine-readable files are a separate export (Result package).</p></main></body></html>\n";
      downloadText("hyb2-report.html", html, "text/html");
      showToast("Offline report downloaded.");
    });
  }

  function downloadText(fileName, content, type) {
    // every text export (JSON, SVG, TSV, FASTA ...) ends with a newline
    if (typeof content === "string" && content && content.charAt(content.length - 1) !== "\n") {
      content += "\n";
    }
    const blob = new Blob([content], { type: type + ";charset=utf-8" });
    downloadBlob(fileName, blob);
  }

  function downloadBlob(fileName, blob) {
    // names can carry FASTA IDs or RNA names ("sp|P12345|X", "chr1:100")
    fileName = window.Hyb2Data && typeof window.Hyb2Data.safeFileName === "function"
      ? window.Hyb2Data.safeFileName(fileName)
      : String(fileName || "download");
    browserDownloadBlob(fileName, blob);
  }

  const DOWNLOAD_URL_LIFETIME_MS = 60000;

  function browserDownloadBlob(fileName, blob) {
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = fileName;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    // Safari and Firefox read the blob after click() returns; revoking at
    // once can cut a large download short, so each URL lives for a minute
    // (two quick downloads in a row each keep their own).
    window.setTimeout(function () { URL.revokeObjectURL(url); }, DOWNLOAD_URL_LIFETIME_MS);
  }

  // The toast is part of the rendered markup: a render() while it is shown
  // (a data refresh, a scope change) redraws it rather than blanking it.
  function renderToast() {
    const visible = !!state.toastMessage && Date.now() < (state.toastUntil || 0);
    return '  <div id="toast" class="toast' + (visible ? " is-visible" : "") + '" role="status" aria-live="polite">' + (visible ? escapeHtml(state.toastMessage) : "") + "</div>";
  }

  function showToast(message) {
    const toast = document.getElementById("toast");
    const hold = toastHoldMs(message);
    state.toastMessage = message;
    state.toastUntil = Date.now() + hold;
    // D11: the hide timer is set even when no #toast is on the page yet (a
    // message raised mid-render, e.g. "Comparison datasets were parsed
    // locally."); the next render drew it from state and nothing took it
    // down, so it stayed over the Data drawer.
    window.clearTimeout(state.toastTimer);
    if (toast) {
      toast.textContent = message;
      toast.classList.add("is-visible");
    }
    state.toastTimer = window.setTimeout(function () {
      state.toastMessage = "";
      const current = document.getElementById("toast");
      if (current) current.classList.remove("is-visible");
    }, hold);
  }

  // Long enough to read: 0.3 s per word plus 0.5 s, never shorter than the
  // 2.9 s short confirmations have always had, capped at 10 s.
  function toastHoldMs(message) {
    const words = String(message || "").trim().split(/\s+/).filter(Boolean).length;
    return Math.min(10000, Math.max(2900, 500 + 300 * words));
  }

  function pageTitle(page) {
    const allPages = workspacePages.concat([
      { id: "validation", label: "Import check" },
      { id: "methods", label: "Methods" },
      { id: "file-format", label: "File format" },
      { id: "privacy", label: "Privacy" }
    ]);
    const match = allPages.find(function (item) { return item.id === page; });
    return match ? match.label : "HYB2 Web Lite";
  }

  function formatNumber(value) {
    return numberFormatter.format(value || 0);
  }

  function formatBytes(bytes) {
    if (!bytes) {
      return "0\u00a0B";
    }

    const units = ["B", "KB", "MB", "GB"];
    const index = Math.min(Math.floor(Math.log(bytes) / Math.log(1024)), units.length - 1);
    const value = bytes / Math.pow(1024, index);
    return new Intl.NumberFormat("en-US", { maximumFractionDigits: index ? 1 : 0 }).format(value) + "\u00a0" + units[index];
  }

  function escapeHtml(value) {
    return String(value == null ? "" : value)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#039;");
  }

  function escapeAttribute(value) {
    return escapeHtml(value).replace(/`/g, "&#096;");
  }

  function csvCell(value) {
    const cell = String(value == null ? "" : value);
    return '"' + cell.replace(/"/g, '""') + '"';
  }
}());
