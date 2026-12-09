/*
 * HYB2 Web Lite interaction layer.
 *
 * Keyboard affordances that sit on top of app.js without touching its
 * state: a command palette (⌘K / Ctrl+K or "/"), go-to chords ("g" then a
 * letter, hinted in the sidebar), "[" / "]" page stepping, the skip link,
 * and focus handling for dialogs and the record drawer (Tab stays inside,
 * Escape closes, focus returns to the opener). Everything acts through the
 * app's own buttons, so behaviour stays identical to clicking.
 */
(function () {
  "use strict";

  const root = document.documentElement;
  const reduceQuery = window.matchMedia ? window.matchMedia("(prefers-reduced-motion: reduce)") : null;
  const isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);
  const MOD_LABEL = isMac ? "⌘" : "Ctrl";

  // The skip link is outside #app. Focus the current main without changing
  // the fragment used by the workspace router.
  document.addEventListener("click", function (event) {
    const link = event.target.closest && event.target.closest('.skip-link[href="#main-content"]');
    const main = link && document.getElementById("main-content");
    if (!main) return;
    event.preventDefault();
    main.focus({ preventScroll: true });
    main.scrollIntoView({ behavior: "instant", block: "start" });
  });

  // Letter after "g" → workspace page id.
  const CHORDS = {
    o: "overview",
    i: "interactions",
    c: "contact-map",
    v: "viewpoint",
    r: "region",
    p: "compare",
    s: "structure",
    e: "report"
  };
  const CHORD_FOR_PAGE = Object.keys(CHORDS).reduce(function (map, key) {
    map[CHORDS[key]] = key;
    return map;
  }, {});
  const ANALYSIS_ORDER = ["overview", "interactions", "contact-map", "viewpoint", "region", "compare", "structure"];

  let app = null;

  function motionReduced() {
    return !!(reduceQuery && reduceQuery.matches);
  }

  function isTyping(target) {
    if (!target || !target.closest) {
      return false;
    }
    return !!target.closest("input, textarea, select, [contenteditable=''], [contenteditable='true']");
  }

  function visible(node) {
    if (!node || !node.isConnected || node.disabled) {
      return false;
    }
    const rect = node.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0 && getComputedStyle(node).visibility !== "hidden";
  }

  function escapeHtml(text) {
    return String(text).replace(/[&<>"']/g, function (ch) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch];
    });
  }

  function clickAction(selector) {
    const node = app && app.querySelector(selector);
    if (node) {
      node.click();
      return true;
    }
    return false;
  }

  function navigateTo(page) {
    return clickAction('.sidebar [data-action="navigate"][data-page="' + page + '"]')
      || clickAction('.mobile-nav [data-action="navigate"][data-page="' + page + '"]')
      || clickAction('[data-action="navigate"][data-page="' + page + '"]');
  }

  // Interactions with its search filter set to text (applied on change).
  function searchRecords(text) {
    navigateTo("interactions");
    let tries = 0;
    (function apply() {
      const field = app && app.querySelector('[data-feature="interaction-filter"][data-key="search"]');
      if (field) {
        field.value = text;
        field.dispatchEvent(new Event("change", { bubbles: true }));
        return;
      }
      if (tries++ < 40) window.setTimeout(apply, 50);
    }());
  }

  function activePage() {
    const active = app && app.querySelector(".sidebar .nav-button.is-active, .mobile-nav .nav-button.is-active");
    return active ? active.getAttribute("data-page") : null;
  }

  // ------------------------------------------------------------------
  // Command palette
  // ------------------------------------------------------------------

  const palette = createPalette();

  function createPalette() {
    let layer = null;
    let input = null;
    let list = null;
    let glider = null;
    let items = [];
    let filtered = [];
    let activeIndex = 0;
    let returnFocus = null;
    let openState = false;

    const ACTION_PATTERN = /^(Export|Download|Generate|Explore|Update|Copy|Run|Reset|Try example|Choose|Add|Open|Print|Review|View|Fold|Enter analysis|Replace)/i;

    function build() {
      layer = document.createElement("div");
      layer.className = "cmdk";
      layer.hidden = true;
      layer.innerHTML = [
        '<div class="cmdk-backdrop" data-cmdk-close></div>',
        '<div class="cmdk-panel" role="dialog" aria-modal="true" aria-label="Command palette">',
        '  <div class="cmdk-search">',
        '    <svg class="cmdk-icon" viewBox="0 0 20 20" aria-hidden="true"><circle cx="8.5" cy="8.5" r="5.5"/><path d="M13 13l4 4"/></svg>',
        '    <input type="text" role="combobox" aria-label="Search pages, actions and records" aria-expanded="false" aria-controls="cmdk-list" aria-autocomplete="list" autocomplete="off" spellcheck="false" placeholder="Jump to a page, run an action, switch datasets or find records…">',
        '    <kbd>esc</kbd>',
        "  </div>",
        '  <div class="cmdk-body"><span class="cmdk-glider" aria-hidden="true"></span><ul id="cmdk-list" class="cmdk-list" role="listbox" aria-label="Commands"></ul></div>',
        '  <footer class="cmdk-footer"><span><kbd>↑</kbd><kbd>↓</kbd> move</span><span><kbd>↵</kbd> run</span><span><kbd>g</kbd> then a letter jumps</span><span><kbd>[</kbd><kbd>]</kbd> prev / next page</span></footer>',
        "</div>"
      ].join("");
      document.body.appendChild(layer);
      input = layer.querySelector("input");
      list = layer.querySelector(".cmdk-list");
      glider = layer.querySelector(".cmdk-glider");

      input.addEventListener("input", function () {
        activeIndex = 0;
        renderList();
      });
      input.addEventListener("keydown", function (event) {
        if (event.key === "ArrowDown" || (event.key === "n" && event.ctrlKey)) {
          event.preventDefault();
          move(1);
        } else if (event.key === "ArrowUp" || (event.key === "p" && event.ctrlKey)) {
          event.preventDefault();
          move(-1);
        } else if (event.key === "Enter") {
          event.preventDefault();
          run(filtered[activeIndex]);
        } else if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          close();
        } else if (event.key === "Tab") {
          event.preventDefault();
          move(event.shiftKey ? -1 : 1);
        }
      });
      list.addEventListener("pointermove", function (event) {
        const option = event.target.closest("[data-index]");
        if (option) {
          const index = Number(option.getAttribute("data-index"));
          if (index !== activeIndex) {
            activeIndex = index;
            paintActive(false);
          }
        }
      });
      list.addEventListener("click", function (event) {
        const option = event.target.closest("[data-index]");
        if (option) {
          run(filtered[Number(option.getAttribute("data-index"))]);
        }
      });
      layer.addEventListener("click", function (event) {
        if (event.target.closest("[data-cmdk-close]")) {
          close();
        }
      });
    }

    function collect() {
      const out = [];
      const page = activePage();
      const inWorkspace = !!(app && app.querySelector(".workspace"));

      if (inWorkspace) {
        Array.prototype.forEach.call(app.querySelectorAll('.sidebar [data-action="navigate"][data-page]'), function (button) {
          const id = button.getAttribute("data-page");
          out.push({
            group: "Go to",
            label: button.getAttribute("aria-label") || button.textContent.trim(),
            hint: CHORD_FOR_PAGE[id] ? "g " + CHORD_FOR_PAGE[id] : "",
            icon: "page",
            current: id === page,
            run: function () { navigateTo(id); }
          });
        });
      }

      // The header's analysis scopes: merge all, a condition, or one dataset.
      const scopeSelect = app && app.querySelector("#analysis-scope");
      if (scopeSelect) {
        Array.prototype.forEach.call(scopeSelect.options, function (option) {
          out.push({
            group: "Datasets",
            label: "Analyse " + option.textContent.trim(),
            hint: "",
            icon: "page",
            current: option.selected,
            run: function () {
              const select = app.querySelector("#analysis-scope");
              if (select) {
                select.value = option.value;
                select.dispatchEvent(new Event("change", { bubbles: true }));
              }
            }
          });
        });
      }

      const scope = app && (app.querySelector(".content-wrap") || app.querySelector(".landing-main"));
      const seen = {};
      if (scope) {
        Array.prototype.forEach.call(scope.querySelectorAll("button, a.quiet-button, a.button"), function (button) {
          const label = button.textContent.replace(/\s+/g, " ").trim();
          if (!label || label.length > 48 || seen[label] || !ACTION_PATTERN.test(label) || !visible(button)) {
            return;
          }
          seen[label] = true;
          out.push({
            group: "On this page",
            label: label,
            hint: "",
            icon: /^(Export|Download)/i.test(label) ? "download" : "action",
            run: function () {
              if (button.isConnected) {
                button.click();
                return;
              }
              const again = Array.prototype.find.call(app.querySelectorAll("button, a"), function (node) {
                return node.textContent.replace(/\s+/g, " ").trim() === label;
              });
              if (again) {
                again.click();
              }
            }
          });
        });
      }

      const general = [
        { label: "Data and files", action: "open-files" },
        { label: "Help for this page", action: "open-help" },
        { label: "Display settings", action: "open-display" },
        { label: "Privacy", action: "open-privacy" },
        { label: "Start over…", action: "start-over", fallback: "open-files" }
      ];
      general.forEach(function (entry) {
        // Start over lives in the Data panel: open it, then ask.
        const opener = app && (app.querySelector('[data-action="' + entry.action + '"]') ? entry.action : entry.fallback && app.querySelector('[data-action="' + entry.fallback + '"]') ? entry.fallback : null);
        if (opener) {
          out.push({ group: "General", label: entry.label, hint: "", icon: "action", run: function () {
            clickAction('[data-action="' + opener + '"]');
            if (opener !== entry.action) {
              window.requestAnimationFrame(function () { clickAction('[data-action="' + entry.action + '"]'); });
            }
          } });
        }
      });
      out.push({
        group: "General",
        label: root.dataset.theme === "dark" ? "Switch to light theme" : "Switch to dark theme",
        hint: "",
        icon: "theme",
        run: function () { toggleTheme(); }
      });
      return out;
    }

    // Subsequence match: consecutive and word-start hits score higher.
    function score(label, query) {
      if (!query) {
        return { score: 0, hits: [] };
      }
      const text = label.toLowerCase();
      const q = query.toLowerCase().replace(/\s+/g, "");
      let from = 0;
      let total = 0;
      let streak = 0;
      const hits = [];
      for (let i = 0; i < q.length; i += 1) {
        const at = text.indexOf(q[i], from);
        if (at === -1) {
          return null;
        }
        const wordStart = at === 0 || /[\s\-·/(]/.test(text[at - 1]);
        streak = at === from && i > 0 ? streak + 1 : 0;
        total += 1 + streak * 2 + (wordStart ? 3 : 0) - Math.min(at - from, 6) * 0.15;
        hits.push(at);
        from = at + 1;
      }
      return { score: total, hits: hits };
    }

    function highlight(label, hits) {
      if (!hits.length) {
        return escapeHtml(label);
      }
      const set = {};
      hits.forEach(function (index) { set[index] = true; });
      let out = "";
      for (let i = 0; i < label.length; i += 1) {
        out += set[i] ? "<mark>" + escapeHtml(label[i]) + "</mark>" : escapeHtml(label[i]);
      }
      return out;
    }

    const ICONS = {
      page: '<svg viewBox="0 0 20 20"><rect x="3.5" y="3.5" width="13" height="13" rx="2.5"/><path d="M3.5 8h13"/></svg>',
      action: '<svg viewBox="0 0 20 20"><path d="M7 4.5l7 5.5-7 5.5z"/></svg>',
      download: '<svg viewBox="0 0 20 20"><path d="M10 3.5v9M6 9l4 4 4-4M4 16.5h12"/></svg>',
      theme: '<svg viewBox="0 0 20 20"><circle cx="10" cy="10" r="6"/><path d="M10 4a6 6 0 0 1 0 12z" fill="currentColor"/></svg>'
    };

    function renderList() {
      const query = input.value.trim();
      const scored = [];
      items.forEach(function (item, order) {
        const match = score(item.label, query);
        if (match) {
          scored.push({ item: item, match: match, order: order });
        }
      });
      if (query) {
        scored.sort(function (a, b) { return b.match.score - a.match.score || a.order - b.order; });
      }
      // Any query of two or more characters can also search the loaded HYB
      // records (sequence ID, RNA name or hybrid sequence) on Interactions.
      if (query.length >= 2 && app && app.querySelector(".workspace")) {
        scored.push({
          item: { group: "Records", label: "Find records matching \u201c" + query + "\u201d", hint: "", icon: "page", run: function () { searchRecords(query); } },
          match: { score: -1, hits: [] },
          order: items.length
        });
      }
      filtered = scored.map(function (entry) { return entry.item; });
      if (!scored.length) {
        list.innerHTML = '<li class="cmdk-empty" role="presentation">No matching page or action</li>';
        glider.style.opacity = "0";
        input.removeAttribute("aria-activedescendant");
        input.setAttribute("aria-expanded", "false");
        return;
      }
      input.setAttribute("aria-expanded", "true");
      let html = "";
      let lastGroup = null;
      scored.forEach(function (entry, index) {
        const item = entry.item;
        if (!query && item.group !== lastGroup) {
          html += '<li class="cmdk-group" role="presentation">' + escapeHtml(item.group) + "</li>";
          lastGroup = item.group;
        }
        html += '<li class="cmdk-item' + (item.current ? " is-current" : "") + '" role="option" id="cmdk-opt-' + index + '" data-index="' + index + '" aria-selected="false">'
          + '<span class="cmdk-item-icon" aria-hidden="true">' + (ICONS[item.icon] || ICONS.action) + "</span>"
          + '<span class="cmdk-item-label">' + highlight(item.label, entry.match.hits) + "</span>"
          + (item.current ? '<span class="cmdk-item-meta">Current</span>' : "")
          + (item.hint ? '<kbd class="cmdk-item-kbd">' + escapeHtml(item.hint) + "</kbd>" : "")
          + (query ? '<span class="cmdk-item-meta">' + escapeHtml(item.group) + "</span>" : "")
          + "</li>";
      });
      list.innerHTML = html;
      activeIndex = Math.min(activeIndex, filtered.length - 1);
      paintActive(true);
    }

    function paintActive(instant) {
      const options = list.querySelectorAll("[data-index]");
      Array.prototype.forEach.call(options, function (node) {
        const on = Number(node.getAttribute("data-index")) === activeIndex;
        node.classList.toggle("is-active", on);
        node.setAttribute("aria-selected", on ? "true" : "false");
      });
      const current = list.querySelector('[data-index="' + activeIndex + '"]');
      if (!current) {
        return;
      }
      input.setAttribute("aria-activedescendant", current.id);
      glider.classList.toggle("is-instant", !!instant || motionReduced());
      glider.style.opacity = "1";
      glider.style.transform = "translateY(" + current.offsetTop + "px)";
      glider.style.height = current.offsetHeight + "px";
      const body = list.parentNode;
      if (current.offsetTop < body.scrollTop) {
        body.scrollTop = current.offsetTop - 8;
      } else if (current.offsetTop + current.offsetHeight > body.scrollTop + body.clientHeight) {
        body.scrollTop = current.offsetTop + current.offsetHeight - body.clientHeight + 8;
      }
    }

    function move(delta) {
      if (!filtered.length) {
        return;
      }
      activeIndex = (activeIndex + delta + filtered.length) % filtered.length;
      paintActive(false);
    }

    function run(item) {
      if (!item) {
        return;
      }
      close(true);
      const route = window.location.hash;
      // Let the palette leave before the app re-renders.
      window.setTimeout(function () {
        item.run();
        // The palette's field is gone, so keyboard focus would fall to the
        // document. It goes to the page a command opened, or back to where
        // it was before the palette when the command left the page in place.
        window.setTimeout(function () {
          const active = document.activeElement;
          if (openState || (active && active !== document.body && !layer.contains(active))) {
            return;
          }
          const target = window.location.hash === route && returnFocus && returnFocus !== document.body && returnFocus.isConnected
            ? returnFocus
            : document.getElementById("main-content");
          if (target && typeof target.focus === "function") {
            target.focus({ preventScroll: true });
          }
        }, 120);
      }, 0);
    }

    function open(prefill) {
      if (!layer) {
        build();
      }
      if (openState) {
        input.select();
        return;
      }
      openState = true;
      returnFocus = document.activeElement;
      items = collect();
      input.value = prefill || "";
      activeIndex = 0;
      layer.hidden = false;
      layer.classList.remove("is-leaving");
      void layer.offsetWidth;
      layer.classList.add("is-open");
      renderList();
      input.focus();
      document.body.classList.add("cmdk-locked");
    }

    function close(skipFocus) {
      if (!openState) {
        return;
      }
      openState = false;
      input.setAttribute("aria-expanded", "false");
      layer.classList.remove("is-open");
      document.body.classList.remove("cmdk-locked");
      const finish = function () {
        if (!openState) {
          layer.hidden = true;
          layer.classList.remove("is-leaving");
        }
      };
      if (motionReduced()) {
        finish();
      } else {
        // the exit transition in interaction.css (.cmdk.is-leaving)
        layer.classList.add("is-leaving");
        window.setTimeout(finish, 200);
      }
      if (!skipFocus && returnFocus && returnFocus.isConnected) {
        returnFocus.focus({ preventScroll: true });
      }
    }

    return {
      open: open,
      close: close,
      toggle: function () { if (openState) { close(); } else { open(); } },
      isOpen: function () { return openState; }
    };
  }

  // app.js switches the theme on a [data-action="toggle-theme"] click inside
  // #app, and the only such control sits in the Display panel. Opening the
  // panel to press it left the panel open over the page, so the palette
  // presses a hidden proxy instead, for the length of the click. It goes
  // inside the page root, which the render observers on #app do not watch.
  function toggleTheme() {
    if (!app || clickAction('[data-action="toggle-theme"]')) {
      return;
    }
    const proxy = document.createElement("button");
    proxy.type = "button";
    proxy.hidden = true;
    proxy.setAttribute("data-action", "toggle-theme");
    (app.firstElementChild || app).appendChild(proxy);
    proxy.click();
    proxy.remove();
  }

  // ------------------------------------------------------------------
  // Keyboard: palette, go-to chords, page stepping, dialog escape
  // ------------------------------------------------------------------

  let chordTimer = 0;
  let chordActive = false;
  const chordHud = document.createElement("div");
  chordHud.className = "chord-hud";
  chordHud.setAttribute("aria-hidden", "true");

  function setChord(on) {
    chordActive = on;
    window.clearTimeout(chordTimer);
    document.body.classList.toggle("is-chording", on);
    if (on) {
      if (!chordHud.isConnected) {
        document.body.appendChild(chordHud);
      }
      chordHud.innerHTML = "<kbd>g</kbd><span>then</span>" + Object.keys(CHORDS).map(function (key) {
        return '<span class="chord-hud-pair"><kbd>' + key + "</kbd>" + escapeHtml(labelFor(CHORDS[key])) + "</span>";
      }).join("");
      chordTimer = window.setTimeout(function () { setChord(false); }, 1600);
    }
  }

  function labelFor(page) {
    const button = app && app.querySelector('.sidebar [data-page="' + page + '"]');
    return button ? (button.getAttribute("aria-label") || page) : page;
  }

  // One Esc closes one layer. app.js may close a dialog before the handler
  // below runs, so note in the capture phase whether a dialog was open.
  let escClosedDialog = false;
  document.addEventListener("keydown", function (event) {
    escClosedDialog = event.key === "Escape" && !!document.querySelector("#app [data-dialog]");
  }, true);

  document.addEventListener("keydown", function (event) {
    const key = event.key;

    if ((key === "k" || key === "K") && (event.metaKey || event.ctrlKey) && !event.altKey) {
      event.preventDefault();
      palette.toggle();
      return;
    }
    if (palette.isOpen()) {
      return;
    }

    const dialog = document.querySelector("[data-dialog]");
    if (dialog) {
      if (key === "Escape") {
        const closeButton = dialog.querySelector('[data-action="close-dialog"]');
        if (closeButton) {
          event.preventDefault();
          closeButton.click();
        }
      } else if (key === "Tab") {
        trapFocus(dialog, event);
      }
      return;
    }

    // While the record drawer lies over the table, Tab cycles inside it
    // rather than walking the rows it hides (Esc or × closes it).
    if (key === "Tab" && !event.altKey && !event.ctrlKey && !event.metaKey) {
      const drawer = openDrawer();
      if (drawer && drawer.contains(document.activeElement) && drawerCoversTable(drawer)) {
        trapFocus(drawer, event);
        return;
      }
    }

    // Esc also closes the non-modal panels, unless it is clearing a field
    // outside them or app.js already used it to close a dialog.
    if (key === "Escape" && !escClosedDialog) {
      const panelClose = closePanelButton();
      if (panelClose && (!isTyping(event.target) || panelClose.closest("aside").contains(event.target))) {
        event.preventDefault();
        panelClose.click();
        return;
      }
    }

    if (event.metaKey || event.ctrlKey || event.altKey || isTyping(event.target)) {
      return;
    }

    if (chordActive) {
      const page = CHORDS[key.toLowerCase()];
      setChord(false);
      if (page && app.querySelector(".workspace")) {
        event.preventDefault();
        navigateTo(page);
      }
      return;
    }

    if (key === "/" || key === "?") {
      event.preventDefault();
      palette.open();
      return;
    }
    if ((key === "g" || key === "G") && app && app.querySelector(".workspace")) {
      event.preventDefault();
      setChord(true);
      return;
    }
    if ((key === "[" || key === "]") && app && app.querySelector(".workspace")) {
      const index = ANALYSIS_ORDER.indexOf(activePage());
      if (index !== -1) {
        event.preventDefault();
        const next = ANALYSIS_ORDER[(index + (key === "]" ? 1 : -1) + ANALYSIS_ORDER.length) % ANALYSIS_ORDER.length];
        navigateTo(next);
      }
    }
  });

  function focusables(container) {
    return Array.prototype.filter.call(container.querySelectorAll("button, [href], input, select, textarea, [tabindex]:not([tabindex='-1'])"), function (node) {
      return !node.disabled && node.offsetParent !== null;
    });
  }

  function trapFocus(dialog, event) {
    const nodes = focusables(dialog);
    if (!nodes.length) {
      return;
    }
    const first = nodes[0];
    const last = nodes[nodes.length - 1];
    if (event.shiftKey && (document.activeElement === first || !dialog.contains(document.activeElement))) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (document.activeElement === last || !dialog.contains(document.activeElement))) {
      event.preventDefault();
      first.focus();
    }
  }

  // ------------------------------------------------------------------
  // Per-render decoration: palette trigger, nav shortcut hints, dialogs
  // ------------------------------------------------------------------

  let lastDialog = null;
  let dialogReturnFocus = null;
  // The control that opened a dialog is destroyed by the re-render, so
  // remember its action and focus the fresh copy when the dialog closes.
  let lastAction = null;

  document.addEventListener("click", function (event) {
    const control = event.target.closest && event.target.closest("[data-action]");
    if (control && !control.closest("[data-dialog]")) {
      lastAction = control.getAttribute("data-action");
    }
  }, true);

  // The record drawer is not a dialog, and the render that opens or closes
  // it replaces the row that was clicked, so focus would fall to <body>.
  // Put it back on the matching row in the new tree.
  let openedRecord = null;

  function closePanelButton() {
    return app && app.querySelector('.record-drawer [data-feature-action="close-record"]');
  }

  function openDrawer() {
    return app && app.querySelector(".record-drawer");
  }

  // The drawer covers the table when it spans the middle of the table card
  // (bottom sheet on phones, panel over the table on tablets). The card,
  // not a row: on a phone the rows are wider than the screen and scroll.
  function drawerCoversTable(drawer) {
    const table = app && app.querySelector(".interaction-table-card");
    if (!drawer || !table) {
      return false;
    }
    const box = drawer.getBoundingClientRect();
    const rect = table.getBoundingClientRect();
    const middle = rect.left + rect.width / 2;
    return middle >= box.left && middle <= box.right;
  }

  function focusAfterRender(selector) {
    window.requestAnimationFrame(function () {
      const target = app && app.querySelector(selector);
      if (target && visible(target) && (!document.activeElement || document.activeElement === document.body)) {
        target.focus({ preventScroll: true });
      }
    });
  }

  // Capture phase: read the clicked control before the render replaces it.
  document.addEventListener("click", function (event) {
    const control = event.target.closest && event.target.closest('[data-feature-action="open-record"], [data-feature-action="close-record"]');
    if (!control) {
      return;
    }
    if (control.matches('[data-feature-action="open-record"]')) {
      openedRecord = control.getAttribute("data-record-index");
      const rowSelector = '.virtual-row[data-record-index="' + openedRecord + '"]';
      // Wide screens: the drawer sits beside the row, so focus stays on the
      // row. Phones and tablets: it lies over the table, and Tab would walk
      // the rows under it, so focus goes into the drawer instead.
      window.requestAnimationFrame(function () {
        const drawer = openDrawer();
        if (drawer && drawerCoversTable(drawer)) {
          const close = closePanelButton();
          if (close && (!document.activeElement || document.activeElement === document.body || !drawer.contains(document.activeElement))) {
            close.focus({ preventScroll: true });
          }
        } else {
          focusAfterRender(rowSelector);
        }
      });
    } else {
      focusAfterRender(openedRecord !== null ? '.virtual-row[data-record-index="' + openedRecord + '"]' : ".interaction-table-card");
    }
  }, true);

  function decorate() {
    const actions = app.querySelector(".workspace-header .toolbar-actions, .landing-header .header-actions");
    if (actions && !actions.querySelector(".cmdk-trigger")) {
      const trigger = document.createElement("button");
      trigger.type = "button";
      trigger.className = "cmdk-trigger";
      trigger.setAttribute("aria-label", "Open command palette");
      trigger.setAttribute("aria-keyshortcuts", isMac ? "Meta+K" : "Control+K");
      trigger.innerHTML = '<svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="8.5" cy="8.5" r="5.5"/><path d="M13 13l4 4"/></svg><span>Search</span><kbd>' + MOD_LABEL + "K</kbd>";
      trigger.addEventListener("click", function () { palette.open(); });
      actions.insertBefore(trigger, actions.firstChild);
    }

    Array.prototype.forEach.call(app.querySelectorAll('.sidebar .nav-button[data-page]'), function (button) {
      const key = CHORD_FOR_PAGE[button.getAttribute("data-page")];
      if (key && !button.querySelector(".nav-kbd")) {
        const hint = document.createElement("kbd");
        hint.className = "nav-kbd";
        hint.setAttribute("aria-hidden", "true");
        hint.textContent = key;
        button.appendChild(hint);
        button.setAttribute("aria-keyshortcuts", "G " + key.toUpperCase());
      }
    });

    // Dialogs: move focus in when one opens, give it back when it closes.
    const dialog = app.querySelector("[data-dialog]");
    const dialogKey = dialog ? dialog.getAttribute("aria-labelledby") || "dialog" : null;
    if (dialog && dialogKey !== lastDialog) {
      if (!lastDialog) {
        dialogReturnFocus = lastAction;
      }
      const preferred = dialog.querySelector('[data-action="close-dialog"]') || focusables(dialog)[0];
      if (preferred) {
        preferred.focus({ preventScroll: true });
      }
    } else if (!dialog && lastDialog && dialogReturnFocus) {
      const back = app.querySelector('[data-action="' + dialogReturnFocus + '"]');
      if (back && visible(back)) {
        back.focus({ preventScroll: true });
      }
      dialogReturnFocus = null;
    }
    lastDialog = dialogKey;
    keepSidebarScroll();
  }

  // Short viewports (phone landscape) scroll the sidebar's nav
  // (workspace.css). Each render replaces the sidebar, which would jump back
  // to the top, so keep its scroll position and bring the current page in.
  let sidebarScrollTop = 0;
  document.addEventListener("scroll", function (event) {
    const target = event.target;
    if (target && target.classList && target.classList.contains("sidebar")) {
      sidebarScrollTop = target.scrollTop;
    }
  }, true);

  // Layout is read only when the current page changed (or after a resize):
  // a re-render of the same page just puts the saved scroll position back.
  let sidebarPage = null;
  window.addEventListener("resize", function () { sidebarPage = null; }, { passive: true });

  function keepSidebarScroll() {
    const sidebar = app.querySelector(".sidebar");
    if (!sidebar) {
      sidebarPage = null;
      return;
    }
    const active = sidebar.querySelector(".nav-button.is-active");
    const page = active ? active.getAttribute("data-page") : null;
    const pageChanged = page !== sidebarPage;
    sidebarPage = page;
    if (sidebarScrollTop) {
      sidebar.scrollTop = sidebarScrollTop;
    }
    if (!pageChanged || sidebar.scrollHeight <= sidebar.clientHeight) {
      return;
    }
    if (active) {
      const box = sidebar.getBoundingClientRect();
      const rect = active.getBoundingClientRect();
      if (rect.top < box.top) {
        sidebar.scrollTop += rect.top - box.top - 8;
      } else if (rect.bottom > box.bottom) {
        sidebar.scrollTop += rect.bottom - box.bottom + 8;
      }
    }
    sidebarScrollTop = sidebar.scrollTop;
  }

  function boot() {
    app = document.getElementById("app");
    if (!app) {
      return;
    }
    new MutationObserver(decorate).observe(app, { childList: true });
    // app.js redraws around a kept control without replacing #app's children
    app.addEventListener("hyb2:redrawn", decorate);
    if (app.firstElementChild) {
      decorate();
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
