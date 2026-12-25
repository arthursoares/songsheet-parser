const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const source = fs.readFileSync("scripts/qa_static/app_song.js", "utf8");
const css = fs.readFileSync("scripts/qa_static/qa_song.css", "utf8");

class Element {
  constructor(tag = "div", id = "") {
    this.tag = tag; this.id = id; this.children = []; this.attributes = {};
    this.dataset = {}; this.listeners = {}; this.hidden = false; this.queries = {}; this.clientWidth = 500;
    const classes = new Set();
    this.classList = {
      contains: (name) => classes.has(name),
      add: (name) => classes.add(name), remove: (name) => classes.delete(name),
      toggle: (name, on) => { if (on) classes.add(name); else classes.delete(name); return on; },
    };
  }
  get firstChild() { return this.children[0] || null; }
  appendChild(child) { return this.insertBefore(child, null); }
  insertBefore(child, before) {
    if (child.parentNode) child.parentNode.children = child.parentNode.children.filter((c) => c !== child);
    child.parentNode = this;
    const at = before ? this.children.indexOf(before) : this.children.length;
    this.children.splice(at, 0, child);
    return child;
  }
  contains(other) { for (let el = other; el; el = el.parentNode) if (el === this) return true; return false; }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  getAttribute(name) { return this.attributes[name] ?? null; }
  addEventListener(type, run) { (this.listeners[type] ||= []).push(run); }
  click() { for (const run of this.listeners.click || []) run({}); }
  querySelectorAll(selector) { return this.queries[selector] || []; }
  querySelector(selector) { return this.querySelectorAll(selector)[0] || null; }
  focus() { this.focused = true; }
  scrollIntoView() { this.scrolled = (this.scrolled || 0) + 1; }
}

function harness({ saved = {} } = {}) {
  const ids = {};
  const make = (id) => (ids[id] = new Element("div", id));
  for (const id of ["barsDisplay", "bars", "lyrics", "editor"]) make(id);
  const pane = new Element("div");
  pane.appendChild(ids.barsDisplay);
  const inputs = ["diagrams", "notes", "intervals", "compact"].map((name) => {
    const input = new Element("input");
    input.dataset.display = name;
    input.checked = saved[name] ?? name !== "compact"; // what wireBarsDisplay leaves behind
    ids.bars.classList.toggle("bars-" + name, input.checked);
    return input;
  });
  ids.barsDisplay.queries.input = inputs;
  const observers = [];
  const calls = [];
  const body = new Element("body");
  body.dataset.view = "bars";
  const doc = { songs: [{ sections: [{ bars: [[{ chord: "C" }, { chord: "G" }]] }] }] };
  const context = vm.createContext({
    state: { doc, sel: null, activeView: "bars" },
    song: () => context.state.doc.songs[0],
    $: (id) => ids[id] || null,
    barsDisplayPreferences: () => ({ ...saved }),
    selectLyricChord: (coords) => calls.push(["lyric", { ...coords }]),
    updateScanSelection: (follow) => calls.push(["scan", follow]),
    MutationObserver: class {
      constructor(run) { this.run = run; }
      observe(target) { observers.push({ target, run: this.run }); }
    },
    ResizeObserver: class {
      constructor(run) { this.run = run; }
      observe(target) { observers.push({ target, run: this.run, resize: true }); }
    },
    document: {
      body, activeElement: body,
      createElement: (tag) => new Element(tag),
      querySelector: (selector) => (selector === ".col.right" ? pane : null),
    },
  });
  vm.runInContext("let lySelection = null;", context);
  vm.runInContext(source, context);
  const chip = new Element("div");
  ids.bars.queries['[data-chord-coords="0:0:1"]'] = [chip];
  const notify = (target) => observers.filter((o) => o.target === target).forEach((o) => o.run());
  return { context, ids, inputs, pane, chip, calls, observers, notify, view: context.SongView,
    tool: (id) => pane.children[0].children.find((el) => el.id === id),
    setView(name) { context.state.activeView = name; body.dataset.view = name; notify(body); } };
}

test("first visit is compact with diagrams, notes and intervals off", () => {
  const h = harness();
  h.view.init();
  assert.deepEqual(h.inputs.map((i) => i.checked), [false, false, false, true]);
  assert.equal(h.ids.bars.classList.contains("bars-compact"), true);
  assert.equal(h.ids.bars.classList.contains("bars-diagrams"), false);
});

test("saved display choices win over the new defaults", () => {
  const h = harness({ saved: { diagrams: true, compact: false } });
  h.view.init();
  assert.deepEqual(h.inputs.map((i) => i.checked), [true, false, false, false]);
});

test("init reuses the existing display controls and is idempotent", () => {
  const h = harness();
  h.view.init();
  h.view.init();
  assert.equal(h.pane.children.length, 1);
  assert.equal(h.ids.barsDisplay.parentNode.id, "songDisplay");
  assert.equal(h.tool("songDisplay").hidden, true);
  h.tool("songShow").click();
  assert.equal(h.tool("songDisplay").hidden, false);
  assert.equal(h.tool("songShow").getAttribute("aria-expanded"), "true");
});

test("structural controls and lyric help are opt-in toggles", () => {
  const h = harness();
  h.view.init();
  for (const [id, target, name] of [["songStructure", "bars", "song-structure"], ["songTips", "lyrics", "song-tips"]]) {
    assert.equal(h.ids[target].classList.contains(name), false);
    h.tool(id).click();
    assert.equal(h.ids[target].classList.contains(name), true);
    assert.equal(h.tool(id).getAttribute("aria-pressed"), "true");
    h.tool(id).click();
    assert.equal(h.ids[target].classList.contains(name), false);
  }
});

test("Lyrics opens at the chord selected in Chart, and Chart at the lyric chord", () => {
  const h = harness();
  h.view.init();
  h.context.state.sel = { si: 0, bi: 0, ei: 1 };
  h.setView("lyrics");
  assert.deepEqual(h.calls[0], ["lyric", { si: 0, bi: 0, ei: 1 }]);
  h.context.state.sel = null;
  vm.runInContext("lySelection = { doc: state.doc, coords: { si: 0, bi: 0, ei: 1 } };", h.context);
  h.setView("bars");
  assert.equal(h.chip.scrolled, 1);
  assert.equal(h.context.state.sel, null); // Scrolls only; never opens an editor.
});

function closeEditor(h, active) {
  h.view.init();
  h.context.state.sel = { si: 0, bi: 0, ei: 1 };
  h.ids.editor.classList.add("open");
  h.notify(h.ids.editor);
  return () => {
    h.context.state.sel = null;
    h.ids.editor.classList.remove("open");
    if (active) h.context.document.activeElement = active;
    h.notify(h.ids.editor);
  };
}

test("closing the editor returns focus to its chord", () => {
  const h = harness();
  const close = new Element("button");
  h.ids.editor.appendChild(close);
  closeEditor(h, close)();
  assert.equal(h.chip.focused, true);
});

test("closing the editor never steals focus or lands on another chord", () => {
  const elsewhere = harness();
  closeEditor(elsewhere, new Element("input"))();
  assert.equal(elsewhere.chip.focused, undefined);
  const replaced = harness();
  const close = closeEditor(replaced);
  replaced.context.song().sections[0].bars[0][1] = { chord: "D" };
  close();
  assert.equal(replaced.chip.focused, undefined);
});

test("a pane width change keeps the selected chord and scan position in view", () => {
  const h = harness();
  h.view.init();
  const selected = new Element("div");
  h.ids.bars.queries[".chip.sel"] = [selected];
  h.notify(h.pane);
  assert.equal(selected.scrolled, undefined);
  h.pane.clientWidth = 320;
  h.notify(h.pane);
  assert.equal(selected.scrolled, 1);
  assert.deepEqual(h.calls.at(-1), ["scan", true]);
});

test("the stylesheet stays inside the Song views", () => {
  const plain = css.replace(/\/\*[\s\S]*?\*\//g, "").replace(/content:[^;}]*/g, "");
  const allowed = /body\[data-view=(bars|lyrics|chordReview)\]|body:is\(\[data-view=bars\],\[data-view=lyrics\]\)|\.song-|#song|\.layout:has\(#bars:not\(\.bars-(notes|intervals)\)\)>#editor|\.layout:not\(\.no-pages\):has\(>\.editor\.open|\.col\.right:has/;
  for (const [, selector] of plain.matchAll(/([^{}]+)\{[^{}]*\}/g)) {
    assert.match(selector.trim(), allowed);
  }
  assert.doesNotMatch(plain, /#[0-9a-f]{3,8}\b(?=[;} ])/i); // Colours come from tokens.
});
