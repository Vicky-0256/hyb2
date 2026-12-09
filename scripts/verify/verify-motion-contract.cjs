"use strict";

// Guards the motion and colour rules the web UI is built on:
// - the web follows the system's prefers-reduced-motion setting and has no
//   setting of its own: under it, responsive.css makes every transition,
//   animation and smooth scroll instant, and the scripts ask the same query;
// - no loop cycles more than 3 times a second (WCAG 2.3.1);
// - text colour tokens clear WCAG 4.5:1 in both themes;
// - toasts stay up long enough to read;
// - the palette's theme command does not leave the Display panel open.

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const web = path.resolve(__dirname, "..", "..", "web");
// A Windows checkout gives the sources CRLF; the checks below match LF.
const read = (name) => fs.readFileSync(path.join(web, name), "utf8").replace(/\r\n/g, "\n");
const stylesCss = read("styles.css");
const appJs = read("app.js");
const interactionJs = read("interaction.js");
const sheets = fs.readdirSync(web).filter((name) => name.endsWith(".css"));

// Strip comments, then split each sheet into flat (selector, body) rules.
function rules(css) {
  const out = [];
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, "");
  for (const m of clean.matchAll(/([^{}]+){([^{}]*)}/g)) out.push({ selector: m[1].trim(), body: m[2] });
  return out;
}

function declarations(body, property) {
  return Array.from(body.matchAll(new RegExp("(?:^|[;\\s])" + property + "\\s*:\\s*([^;]+)", "g")), (m) => m[1].trim());
}

function splitTop(value) {
  const parts = [];
  let depth = 0;
  let current = "";
  for (const ch of value) {
    if (ch === "(") depth += 1;
    if (ch === ")") depth -= 1;
    if (ch === "," && depth === 0) {
      parts.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

const TIME = /^-?(?:\d+|\d*\.\d+)m?s$/;
const isLoop = (part) => /\binfinite\b/.test(part) || /\s\d+(?:\.\d+)?$/.test(part.replace(/\s+(?:both|forwards|backwards|none|alternate|paused|running)\b/g, ""));

function firstTime(part) {
  const tokens = part.match(/var\([^)]*\)|calc\((?:[^()]|\([^()]*\))*\)|[^\s]+/g) || [];
  return tokens.find((t) => TIME.test(t) || t.startsWith("var(") || t.startsWith("calc("));
}

function seconds(time) {
  return time.endsWith("ms") ? parseFloat(time) / 1000 : parseFloat(time);
}

// What still loops (loading spinners and placeholders) stays slow.
sheets.forEach((file) => {
  rules(read(file)).forEach(({ selector, body }) => {
    declarations(body, "animation").forEach((value) => {
      splitTop(value).forEach((part) => {
        if (!isLoop(part)) return;
        const time = firstTime(part);
        assert.ok(time && TIME.test(time), file + " " + selector + ": loop '" + part + "' needs a literal period");
        const cycles = (/\balternate\b/.test(part) ? 0.5 : 1) / seconds(time);
        assert.ok(cycles <= 3, file + " " + selector + ": '" + part + "' cycles " + cycles.toFixed(1) + " times a second; WCAG allows 3");
      });
    });
  });
});

// ---------------------------------------------------------- reduced motion
// The system setting is the only switch: no stored choice, no data-motion
// attribute, nothing that overrides it.

assert.match(read("responsive.css"), /@media \(prefers-reduced-motion: reduce\) \{\s*\*,\s*\*::before,\s*\*::after \{\s*scroll-behavior: auto !important;\s*transition-duration: \.001ms !important;\s*animation-duration: \.001ms !important;\s*animation-iteration-count: 1 !important;/,
  "under prefers-reduced-motion, responsive.css makes every smooth scroll, transition and animation instant and stops every loop");
fs.readdirSync(web).filter((name) => /\.(css|js|mjs|html)$/.test(name)).forEach((name) => {
  assert.doesNotMatch(read(name), /data-motion|dataset\.motion|hyb2-web-motion/,
    name + ": motion follows prefers-reduced-motion only; the web has no motion setting of its own");
});
assert.match(appJs, /const reduce = window\.matchMedia && window\.matchMedia\("\(prefers-reduced-motion: reduce\)"\)\.matches;/,
  "app.js asks the system's reduced-motion setting");
assert.match(appJs, /behavior: pageChanged && !reduce \? "smooth" : "auto"/, "the phone nav scrolls smoothly only without reduced motion");
{
  const source = interactionJs.match(/  const reduceQuery = [^\n]*\n/)[0] + interactionJs.match(/  function motionReduced\(\) \{[\s\S]*?\n  \}/)[0];
  for (const matches of [false, true]) {
    const sandbox = {
      window: { matchMedia(query) { assert.equal(query, "(prefers-reduced-motion: reduce)"); return { matches }; } },
      // a left-over attribute must not count
      document: { documentElement: { dataset: { motion: matches ? "full" : "reduced" } } }
    };
    assert.equal(vm.runInNewContext(source + "motionReduced();", sandbox), matches,
      "the command palette's motion follows the system setting alone");
  }
}

// ---------------------------------------------------------------- contrast

function tokenBlock(selector) {
  const m = stylesCss.match(new RegExp(selector.replace(/[[\]"=]/g, "\\$&") + "\\s*{([^}]*)}"));
  assert.ok(m, "styles.css must define " + selector);
  return Object.fromEntries(Array.from(m[1].matchAll(/--([\w-]+):\s*([^;]+);/g), (t) => [t[1], t[2].trim()]));
}

const light = tokenBlock(":root");
const dark = Object.assign({}, light, tokenBlock(':root[data-theme="dark"]'));

function resolve(theme, name) {
  let value = theme[name];
  for (let guard = 0; value && value.startsWith("var(") && guard < 8; guard += 1) value = theme[value.slice(6, -1)];
  assert.match(value || "", /^#[0-9a-f]{6}$/i, "--" + name + " must resolve to a hex colour");
  return value;
}

function luminance(hex) {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255)
    .map((v) => (v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
}

function contrast(a, b) {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

const TEXT = ["ink", "muted", "muted-strong", "primary-ink", "accent", "success", "warning", "error"];
const SURFACES = ["surface", "surface-subtle", "canvas"];
const PAIRS = [["primary-foreground", "primary"], ["primary-foreground", "primary-hover"],
  ["accent", "accent-soft"], ["success", "success-soft"], ["warning", "warning-soft"], ["error", "error-soft"],
  ["muted", "primary-soft"], ["muted", "accent-soft"], ["muted", "warning-soft"]]
  .concat(...TEXT.map((fg) => SURFACES.map((bg) => [fg, bg])));

[["light", light], ["dark", dark]].forEach(([label, theme]) => {
  PAIRS.forEach(([fg, bg]) => {
    const ratio = contrast(resolve(theme, fg), resolve(theme, bg));
    assert.ok(ratio >= 4.5, label + ": --" + fg + " on --" + bg + " is " + ratio.toFixed(2) + ":1; text needs 4.5:1");
  });
});

fs.readdirSync(web).filter((name) => name.endsWith(".css")).forEach((name) => {
  assert.doesNotMatch(read(name), /(?<![\w-])color:\s*var\(--primary\)\s*[;!]/,
    name + ": teal text must use --primary-ink; --primary is 3.2:1 on white");
});

// ---------------------------------------------------------------- toasts

const holdSource = appJs.match(/function toastHoldMs\(message\)\s*{[\s\S]*?\n  }/);
assert.ok(holdSource, "app.js must size toast hold time from the message");
const toastHoldMs = vm.runInNewContext("(" + holdSource[0] + ")");
assert.equal(toastHoldMs("Summary JSON downloaded locally."), 2900, "short confirmations keep the 2.9 s floor");
assert.equal(toastHoldMs(Array(20).fill("word").join(" ")), 6500, "0.3 s per word plus 0.5 s");
assert.equal(toastHoldMs(Array(60).fill("word").join(" ")), 10000, "toasts cap at 10 s");

process.stdout.write("motion-contract: ok\n");

// ------------------------------------------------- palette theme switch
// The palette's "Switch to dark/light theme" used to open the Display panel
// to press its switch, and left the panel open (g c then did nothing until
// Esc). It presses a hidden proxy inside #app instead, for the length of
// the click.
{
  const slice = (name) => {
    const start = interactionJs.indexOf("  function " + name + "(");
    assert.ok(start !== -1, "interaction.js must define " + name + "()");
    return interactionJs.slice(start, interactionJs.indexOf("\n  }\n", start) + 5);
  };
  assert.match(interactionJs, /label: root\.dataset\.theme === "dark" \? "Switch to light theme" : "Switch to dark theme",[\s\S]{0,80}run: function \(\) \{ toggleTheme\(\); \}/,
    "the palette's theme command switches the theme directly");
  const palette = (displayPanelOpen) => {
    const clicks = [];
    const page = { children: [], appendChild(node) { node.parent = page; page.children.push(node); } };
    const control = (action) => ({
      action, attrs: {}, parent: null, hidden: false,
      setAttribute(name, value) { this.attrs[name] = value; },
      click() { clicks.push({ action: this.attrs["data-action"] || this.action, inPage: this.parent === page, hidden: this.hidden }); },
      remove() {
        if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1);
        this.parent = null;
      }
    });
    const sandbox = {
      app: {
        firstElementChild: page,
        appendChild() { throw new Error("a child of #app would run the render observers"); },
        querySelector: (selector) => selector === '[data-action="toggle-theme"]' && displayPanelOpen ? control("toggle-theme") : null
      },
      document: { createElement: () => control("") }
    };
    vm.createContext(sandbox);
    vm.runInContext(slice("clickAction") + slice("toggleTheme") + "toggleTheme();", sandbox);
    return { clicks, page };
  };
  const direct = palette(false);
  assert.deepEqual(direct.clicks, [{ action: "toggle-theme", inPage: true, hidden: true }],
    "the theme switches without opening the Display panel, through a hidden proxy inside the page");
  assert.equal(direct.page.children.length, 0, "the proxy goes once it has been pressed");
  const open = palette(true);
  assert.deepEqual(open.clicks.map((click) => click.action), ["toggle-theme"], "with the Display panel open, its own switch is pressed");
  assert.equal(open.page.children.length, 0);
  console.log('palette-theme: ok');
}
