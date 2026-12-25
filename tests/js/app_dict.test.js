const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const vm = require("node:vm");

function createDictHarness({ initialDoc, dialog = false } = {}) {
  const byId = new Map();
  let undoCount = 0;
  let dirtyCount = 0;
  let renderBarsCalls = 0;
  let jumped;

  function makeElement(tag = "div") {
    const listeners = new Map();
    let html = "";
    const children = [];
    const el = {
      tagName: tag.toUpperCase(),
      className: "",
      value: "",
      textContent: "",
      style: {},
      dataset: {},
      setAttribute(name, value) { this[name] = value; },
      focus() {},
      contains(node) { return this === node || children.some((child) => child.contains(node)); },
      children,
      isConnected: true,
      prepend(child) { children.unshift(child); },
      _bySelector: new Map(),
      addEventListener(type, fn) {
        if (!listeners.has(type)) listeners.set(type, []);
        listeners.get(type).push(fn);
      },
      dispatch(type, ev = {}) {
        const event = { stopPropagation() {}, preventDefault() {}, ...ev };
        for (const fn of listeners.get(type) || []) fn(event);
      },
      click() { this.dispatch("click"); },
      input(val) {
        if (val !== undefined) this.value = val;
        this.dispatch("input");
      },
      appendChild(child) {
        children.push(child);
        return child;
      },
      querySelector(sel) {
        return this._bySelector.get(sel) || null;
      },
      querySelectorAll(sel) {
        if (sel === "[data-sort]") return this._sortButtons || [];
        return [];
      },
      set innerHTML(val) {
        html = val;
        children.length = 0;
        this._bySelector.clear();
        if (this.className === "dsort") {
          const btns = [...val.matchAll(/data-sort="([^"]+)"/g)].map((m) => {
            const b = makeElement("button");
            b.dataset.sort = m[1];
            return b;
          });
          this._sortButtons = btns;
        }
        if (this.className.startsWith("dmergebar")) {
          for (const id of ["dMergeBtn", "dClearSel", "dMergeForm", "dMergeName", "dMergeVoicing", "dMergeApply", "dMergeCancel", "dMergeErr", "dMergeUseSelection"]) {
            const node = makeElement(id.includes("Name") || id.includes("Voicing") ? "input" : "div");
            node.id = id;
            byId.set(id, node);
          }
        }
        if (this.className.startsWith("drow")) {
          const head = makeElement("div");
          head.className = "dhead";
          const cb = makeElement("input");
          cb.dataset.sel = val.match(/data-sel="([^"]*)"/)?.[1] || "";
          const pb = val.includes('class="dprint"') ? makeElement("button") : null;
          this._bySelector.set(".dhead", head);
          this._bySelector.set("[data-sel]", cb);
          if (pb) this._bySelector.set(".dprint", pb);
        }
        if (this.className === "dedit") {
          const nameInput = makeElement("input");
          nameInput.value = val.match(/class="dName"[^>]* value="([^"]*)"/)?.[1] || "";
          const errEl = makeElement("div");
          const applyBtn = makeElement("button");
          const cancelBtn = makeElement("button");
          const fbEl = makeElement("div");
          const sugEl = makeElement("div");
          sugEl.querySelectorAll = () => [];
          this._bySelector.set(".dName", nameInput);
          this._bySelector.set(".derr", errEl);
          this._bySelector.set(".apply", applyBtn);
          this._bySelector.set(".cancel", cancelBtn);
          fbEl._bySelector.set(".fb-text", makeElement("input"));
          this._bySelector.set(".dFb", fbEl);
          this._bySelector.set(".dsuggest", sugEl);
        }
      },
      get innerHTML() { return html; },
    };
    return el;
  }

  const dictRoot = makeElement("div");
  dictRoot.id = "dict";
  byId.set("dict", dictRoot);

  const state = {
    album: "album",
    file: "song.json",
    activeView: "dict",
    dictSel: new Set(),
    dictEdit: null,
    dictSort: "count",
    dictMergeOpen: false,
    dirty: false,
    doc: initialDoc || {
      _meta: { extraction_sources: { src1: { type: "pdf" } } },
      songs: [{
        sections: [{
          bars: [
            [
              { chord: "C", voicing: "x,3,2,0,1,0", voicing_printed: "x,3,5,5,5,3", observation_id: "obs-c1" },
              { chord: "C", voicing: "x,3,5,5,5,3" },
            ],
            [
              { chord: "G7", voicing: "3,2,0,0,0,1" },
              { chord: "Am", voicing: "x,0,2,2,1,0" },
            ],
          ],
        }],
      }],
    },
  };

  let fbVoicing = ["x", "x", "x", "x", "x", "x"];
  let fbText = null;
  if (dialog) {
    for (const id of ["unsavedDialog", "unsavedMessage", "unsavedApply", "unsavedDiscard", "unsavedCancel", "unsavedError"]) {
      byId.set(id, makeElement());
    }
    const node = byId.get("unsavedDialog");
    node.showModal = () => { node.open = true; };
    node.close = () => { node.open = false; };
  }
  const windowObj = {
    ChordDiagram: { svg: () => "<svg/>" },
    ChordNaming: {
      validateName: (name) => ({ valid: Boolean(name) && name !== "bad chord" }),
      nameMatchesVoicing: (name) => name !== "G7",
      suggestNames: () => [{ name: "C" }],
      pcNotes: () => [],
    },
    Fretboard: (container) => {
      const text = fbText = container.querySelector(".fb-text");
      let strings = [];
      return {
        set: (v) => { strings = fbVoicing = v.slice(); text.value = v.join(","); },
        get: () => (text === fbText ? fbVoicing : strings).slice(),
      };
    },
  };

  const context = vm.createContext({
    state,
    confirm: () => true, // Hosts without <dialog>: the discard is confirmed.
    window: windowObj,
    $: (id) => byId.get(id) || null,
    song: () => state.doc.songs[0],
    chordAt: ({ si, bi, ei }) => state.doc.songs[0].sections[si].bars[bi][ei],
    legacyScanOrderChanged: () => false,
    esc: (s) => String(s ?? ""),
    parseVoicing: (v) => String(v).split(",").map((t) => (t === "x" ? "x" : parseInt(t, 10))),
    notesFor: () => "",
    intervalsFor: () => "",
    chordIvalsFor: () => "",
    pushUndo: () => { undoCount += 1; },
    markDirty: () => { dirtyCount += 1; state.dirty = true; },
    jumpToEntry: (coords) => { jumped = coords; },
    document: {
      createElement: (tag) => makeElement(tag),
    },
  });

  for (const file of ["chord_dictionary.js", "app_interactions.js", "app_bars.js", "app_dict.js"]) {
    const src = readFileSync(join(__dirname, "../../scripts/qa_static", file), "utf8");
    vm.runInContext(src, context, { filename: file });
  }
  context.renderBars = () => { renderBarsCalls += 1; };
  context.renderDict();

  const rows = () => dictRoot.children.filter((c) => c.className.startsWith("drow"));
  const rowFor = (chord, voicing) => {
    const entries = windowObj.ChordDictionary.buildDictionary(state.doc.songs[0]);
    const sorted = state.dictSort === "alpha"
      ? [...entries].sort((a, b) => a.chord.localeCompare(b.chord, undefined, { numeric: true, sensitivity: "base" }) || (a.voicing || "").localeCompare(b.voicing || ""))
      : entries;
    const idx = sorted.findIndex((e) => e.chord === chord && (e.voicing || "") === (voicing || ""));
    return idx >= 0 ? rows()[idx] : null;
  };
  const sortButtons = () => dictRoot.children.find((c) => c.className === "dsort").querySelectorAll("[data-sort]");

  return {
    state,
    get: (id) => byId.get(id),
    rows,
    rowFor,
    sortButtons,
    renderDict: () => context.renderDict(),
    setEditorFretboard: (v) => { fbVoicing = v; fbText.value = v.join(","); },
    fretboardText: () => fbText,
    context,
    guard: windowObj.DraftGuard,
    editor: () => rows().flatMap((row) => row.children).find((node) => node.className === "dedit"),
    conflict: () => dictRoot.children.find((node) => node.className === "dict-draft-conflict"),
    undoCount: () => undoCount,
    dirtyCount: () => dirtyCount,
    renderBarsCalls: () => renderBarsCalls,
    entries: () => windowObj.ChordDictionary.buildDictionary(state.doc.songs[0]),
    root: dictRoot,
    jumped: () => jumped,
  };
}

test("applyMerge validates #dMergeVoicing, blocks mutation on invalid input, and clears error on input", () => {
  const app = createDictHarness();
  app.rowFor("C", "x,3,2,0,1,0").querySelector("[data-sel]").click();
  app.rowFor("C", "x,3,5,5,5,3").querySelector("[data-sel]").click();
  app.get("dMergeBtn").click();

  const beforeDoc = JSON.stringify(app.state.doc);
  for (const badVoicing of ["x32010", "x,3,2,0,1,25", "x,3,2,0,1"]) {
    app.get("dMergeName").input("C");
    app.get("dMergeVoicing").input(badVoicing);
    app.get("dMergeApply").click();

    assert.ok(app.get("dMergeErr").textContent.length > 0);
    assert.equal(JSON.stringify(app.state.doc), beforeDoc);
    assert.equal(app.state.dirty, false);
    assert.equal(app.undoCount(), 0);
    assert.equal(app.state.dictSel.size, 2);
    assert.equal(app.state.dictMergeOpen, true);
    assert.equal(app.get("dMergeVoicing").value, badVoicing);
  }

  // Typing clears #dMergeErr
  app.get("dMergeVoicing").input("x,3,2,0,1,0");
  assert.equal(app.get("dMergeErr").textContent, "");
});

test("applyMerge normalizes valid voicings, handles blank/all-x, and preserves provenance", () => {
  const app = createDictHarness();
  app.rowFor("C", "x,3,2,0,1,0").querySelector("[data-sel]").click();
  app.rowFor("C", "x,3,5,5,5,3").querySelector("[data-sel]").click();
  app.get("dMergeBtn").click();

  app.get("dMergeName").input("C");
  app.get("dMergeVoicing").input(" X, 03, 2, 0, 1, 0 ");
  app.get("dMergeApply").click();

  assert.equal(app.undoCount(), 1);
  assert.equal(app.state.dirty, true);
  assert.equal(app.state.dictSel.size, 0);
  assert.equal(app.state.dictMergeOpen, false);
  const c1 = app.state.doc.songs[0].sections[0].bars[0][0];
  const c2 = app.state.doc.songs[0].sections[0].bars[0][1];
  assert.equal(c1.voicing, "x,3,2,0,1,0");
  assert.equal(c2.voicing, "x,3,2,0,1,0");
  assert.equal(c1.voicing_printed, "x,3,5,5,5,3");
  assert.equal(c1.observation_id, "obs-c1");
  assert.deepEqual(app.state.doc._meta, { extraction_sources: { src1: { type: "pdf" } } });

  // Blank or all-x clears voicing cleanly
  app.rowFor("G7", "3,2,0,0,0,1").querySelector("[data-sel]").click();
  app.rowFor("Am", "x,0,2,2,1,0").querySelector("[data-sel]").click();
  app.get("dMergeBtn").click();
  app.get("dMergeName").input("G6");
  app.get("dMergeVoicing").input("x,x,x,x,x,x");
  app.get("dMergeApply").click();
  const g7 = app.state.doc.songs[0].sections[0].bars[1][0];
  assert.equal(g7.chord, "G6");
  assert.equal("voicing" in g7, false);
});

test(".dprint and single-group .apply prune stale keys from state.dictSel", () => {
  const app = createDictHarness();
  app.rowFor("C", "x,3,2,0,1,0").querySelector("[data-sel]").click();
  app.rowFor("G7", "3,2,0,0,0,1").querySelector("[data-sel]").click();
  app.rowFor("Am", "x,0,2,2,1,0").querySelector("[data-sel]").click();
  assert.equal(app.state.dictSel.size, 3);

  // .dprint changes "C x,3,2,0,1,0" -> "C x,3,5,5,5,3", pruning old key from dictSel
  app.rowFor("C", "x,3,2,0,1,0").querySelector(".dprint").click();
  assert.equal(app.state.dictSel.has("C x,3,2,0,1,0"), false);
  assert.equal(app.state.dictSel.size, 2);
  assert.equal(app.get("dMergeBtn") !== null, true);

  // Single-group .apply changes "G7 3,2,0,0,0,1" -> "G7 3,2,0,0,3,3", pruning old key and closing merge bar (< 2)
  app.rowFor("G7", "3,2,0,0,0,1").querySelector(".dhead").click();
  const dedit = app.rowFor("G7", "3,2,0,0,0,1").children.find((c) => c.className === "dedit");
  app.setEditorFretboard([3, 2, 0, 0, 3, 3]);
  dedit.querySelector(".apply").click();
  assert.equal(app.state.dictSel.has("G7 3,2,0,0,0,1"), false);
  assert.equal(app.state.dictSel.size, 1);
  assert.equal(app.state.dictMergeOpen, false);
});

test("merge form preserves user-typed #dMergeName/#dMergeVoicing (even blank) across re-renders and resets on close", () => {
  const app = createDictHarness();
  app.rowFor("C", "x,3,2,0,1,0").querySelector("[data-sel]").click();
  app.rowFor("C", "x,3,5,5,5,3").querySelector("[data-sel]").click();
  app.get("dMergeBtn").click();

  app.get("dMergeName").input("Cmaj7");
  app.get("dMergeVoicing").input(""); // intentionally cleared

  // Checkbox toggle re-renders dict: user values preserved
  app.rowFor("G7", "3,2,0,0,0,1").querySelector("[data-sel]").click();
  assert.equal(app.get("dMergeName").value, "Cmaj7");
  assert.equal(app.get("dMergeVoicing").value, "");

  // Sort toggle re-renders dict: user values preserved
  app.sortButtons()[1].click();
  assert.equal(app.get("dMergeName").value, "Cmaj7");
  assert.equal(app.get("dMergeVoicing").value, "");

  // Row editor toggle re-renders dict: user values preserved
  app.rowFor("Am", "x,0,2,2,1,0").querySelector(".dhead").click();
  assert.equal(app.get("dMergeName").value, "Cmaj7");
  assert.equal(app.get("dMergeVoicing").value, "");

  // Cancel resets draft so reopening Merge re-populates from largest
  app.get("dMergeCancel").click();
  assert.equal(app.state.dictMergeOpen, false);
  app.get("dMergeBtn").click();
  assert.equal(app.get("dMergeName").value, "C");
  assert.equal(app.get("dMergeVoicing").value, "x,3,2,0,1,0");

  // Unchecking below 2 resets draft too
  app.get("dMergeName").input("Cadd9");
  app.rowFor("C", "x,3,2,0,1,0").querySelector("[data-sel]").click();
  app.rowFor("C", "x,3,5,5,5,3").querySelector("[data-sel]").click();
  assert.equal(app.state.dictMergeOpen, false);
  app.rowFor("C", "x,3,2,0,1,0").querySelector("[data-sel]").click();
  app.get("dMergeBtn").click();
  assert.equal(app.get("dMergeName").value, "C");
  assert.equal(app.get("dMergeVoicing").value, "x,3,2,0,1,0");

  // Simulating loadSong() resetting state.dictMergeOpen = false resets draft
  app.get("dMergeName").input("DraftName");
  app.state.dictMergeOpen = false;
  app.renderDict();
  app.get("dMergeBtn").click();
  assert.equal(app.get("dMergeName").value, "C");

  // Clear button resets selection and draft
  app.get("dMergeName").input("DraftName2");
  app.get("dClearSel").click();
  assert.equal(app.state.dictSel.size, 0);
  assert.equal(app.state.dictMergeOpen, false);
});

test("dictionary filters, search and occurrence chips expose the affected entries", () => {
  const app = createDictHarness();
  const filter = (label) => app.root.children.find((node) => node.className === "dict-filters")
    .children.find((node) => node.textContent === label).click();
  filter("Duplicate names");
  assert.equal(app.rows().length, 2);
  assert.ok(app.rows().every((row) => /class="dexpand dnm"[^>]*>C<\/button>/.test(row.innerHTML)));
  filter("Mismatches");
  assert.equal(app.rows().length, 1);
  assert.match(app.rows()[0].innerHTML, /G7/);
  filter("Print diffs");
  assert.equal(app.rows().length, 1);
  const occurrences = app.rows()[0].children.find((node) => node.className === "dict-occurrences");
  assert.equal(occurrences.children[1].textContent, "Sec 1 · b.1 · #1");
  occurrences.children[1].click();
  assert.deepEqual({ ...app.jumped() }, { si: 0, bi: 0, ei: 0 });
  filter("All");
  app.root.children.find((node) => node.className === "dict-filters").children
    .find((node) => node.className === "dict-search").input("Am");
  assert.equal(app.rows().length, 1);
  assert.match(app.rows()[0].innerHTML, /Am/);
});

test("expanding a group loads the correct scan once per occurrence", () => {
  const app = createDictHarness();
  app.state.doc.songs[0].sections[0].bars[1].push({ chord: "C", voicing: "x,3,2,0,1,0" });
  app.renderDict();
  const details = app.rowFor("C", "x,3,2,0,1,0").children.find(n => n.className === "dict-occurrences");
  const [, first, second] = details.children;
  assert.equal(first.children.length, 0);
  details.open = true;
  details.dispatch("toggle");
  assert.equal(first.children[0].src, "/api/diagram-crop/album/song.json?si=0&bi=0&ei=0&observation_id=obs-c1");
  assert.equal(second.children[0].src, "/api/diagram-crop/album/song.json?si=0&bi=1&ei=2");
  details.dispatch("toggle");
  assert.equal(first.children.length, 1);
  second.click();
  assert.deepEqual({ ...app.jumped() }, { si: 0, bi: 1, ei: 2 });
  app.state.doc._meta.legacy_scan_order_changed = true;
  app.renderDict();
  const moved = app.rowFor("C", "x,3,2,0,1,0").children.find(n => n.className === "dict-occurrences");
  moved.open = true;
  moved.dispatch("toggle");
  assert.equal(moved.children[1].children.length, 1);
  assert.equal(moved.children[2].children.length, 0);
  app.state.doc.songs[0].sections[0].bars[0][0].shape_exclusion = { rejected: ["original"] };
  app.renderDict();
  const rejected = app.rowFor("C", "x,3,2,0,1,0").children.find(n => n.className === "dict-occurrences");
  rejected.open = true;
  rejected.dispatch("toggle");
  assert.equal(rejected.children[1].children.length, 0);
  rejected.children[1].click();
  assert.deepEqual({ ...app.jumped() }, { si: 0, bi: 0, ei: 0 });
});

test("conflicting prints are visible and uniform print apply leaves unaudited occurrences alone", () => {
  const c = { chord: "C", voicing: "x,3,2,0,1,0" };
  const initialDoc = { songs: [{ sections: [{ bars: [[
    { ...c, voicing_printed: "x,3,5,5,5,3" },
    { ...c, voicing_printed: "x,3,2,0,1,0" },
    { ...c },
  ]] }] }] };
  const app = createDictHarness({ initialDoc });
  assert.match(app.rows()[0].innerHTML, /2 conflicting prints/);
  assert.equal(app.rows()[0].querySelector(".dprint"), null);
  delete initialDoc.songs[0].sections[0].bars[0][1].voicing_printed;
  app.renderDict();
  assert.match(app.rows()[0].innerHTML, /1× · 2 unprinted unchanged/);
  app.rows()[0].querySelector(".dprint").click();
  assert.equal(app.undoCount(), 1);
  assert.equal(initialDoc.songs[0].sections[0].bars[0][0].voicing, "x,3,5,5,5,3");
  assert.equal(initialDoc.songs[0].sections[0].bars[0][1].voicing, c.voicing);
  assert.equal(initialDoc.songs[0].sections[0].bars[0][2].voicing, c.voicing);
  assert.match(app.root.children.find((node) => node.role === "status").textContent, /1 occurrences; 2 unprinted unchanged.*Undo/);
});

const C_OPEN = ["C", "x,3,2,0,1,0"];
function openGroup(app, group = C_OPEN) {
  app.rowFor(...group).querySelector(".dhead").click();
  return app.editor();
}

test("a single-group draft survives re-renders, sorting, filters and search", () => {
  const app = createDictHarness();
  assert.equal(app.guard.hasDraft(), false);
  openGroup(app);
  assert.equal(app.guard.hasDraft(), false); // Opening an editor is not a draft.
  app.editor().querySelector(".dName").value = "Cmaj7";
  app.setEditorFretboard(["x", 3, 2, 0, 0, 0]);
  app.fretboardText().value = "x,3,2,0"; // Half-typed fretboard text.
  assert.equal(app.guard.hasDraft(), true);
  app.sortButtons()[1].click();
  const filters = () => app.root.children.find((node) => node.className === "dict-filters").children;
  filters().find((node) => node.textContent === "Mismatches").click();
  filters().find((node) => node.className === "dict-search").input("zzz");
  app.renderDict();
  assert.equal(app.rows().length, 1); // The edited group stays despite both filters.
  assert.equal(app.editor().querySelector(".dName").value, "Cmaj7");
  assert.equal(app.fretboardText().value, "x,3,2,0");
  assert.equal(app.dirtyCount(), 0);
  app.editor().querySelector(".cancel").click();
  assert.equal(app.guard.hasDraft(), false);
  assert.equal(app.rows().length, 0);
});

test("DraftGuard holds navigation for Cancel, Discard and Apply", async () => {
  const app = createDictHarness({ dialog: true });
  let resumed = 0;
  const leave = () => app.guard.confirmLeave(() => resumed++);
  assert.equal(leave(), true);
  openGroup(app).querySelector(".dName").value = "Cmaj7";
  assert.equal(leave(), false);
  app.get("unsavedCancel").onclick();
  assert.equal(resumed, 0);
  assert.equal(app.editor().querySelector(".dName").value, "Cmaj7");

  leave();
  app.get("unsavedDiscard").onclick();
  assert.equal(resumed, 1);
  assert.equal(app.guard.hasDraft(), false);
  assert.equal(app.undoCount(), 0);

  openGroup(app).querySelector(".dName").value = "bad chord";
  leave();
  await app.get("unsavedApply").onclick();
  assert.equal(resumed, 1);
  assert.match(app.get("unsavedError").textContent, /Not a valid ChordMark chord/);
  app.get("unsavedCancel").onclick();
  app.editor().querySelector(".dName").value = "Cmaj7";
  leave();
  await app.get("unsavedApply").onclick();
  assert.equal(resumed, 2);
  const entry = app.state.doc.songs[0].sections[0].bars[0][0];
  assert.equal(entry.chord, "Cmaj7");
  assert.equal(entry.observation_id, "obs-c1");
  assert.equal(entry.voicing_printed, "x,3,5,5,5,3");
  assert.equal(entry.chord_review, undefined); // Applying never approves.
  assert.equal(app.undoCount(), 1);
});

test("switching or closing a dirty group editor asks first and honours the original click", () => {
  const app = createDictHarness({ dialog: true });
  openGroup(app).querySelector(".dName").value = "Cmaj7";
  app.rowFor("Am", "x,0,2,2,1,0").querySelector(".dhead").click();
  assert.equal(app.state.dictEdit, "C x,3,2,0,1,0");
  app.get("unsavedDiscard").onclick();
  assert.equal(app.state.dictEdit, "Am x,0,2,2,1,0");
  app.editor().querySelector(".dName").value = "Am7";
  app.rowFor("Am", "x,0,2,2,1,0").querySelector(".dhead").click();
  app.get("unsavedDiscard").onclick();
  assert.equal(app.state.dictEdit, null); // Closing stays closed after the dialog.
});

test("a merge draft guards deselection and Clear", () => {
  const app = createDictHarness({ dialog: true });
  app.rowFor(...C_OPEN).querySelector("[data-sel]").click();
  app.rowFor("C", "x,3,5,5,5,3").querySelector("[data-sel]").click();
  app.get("dMergeBtn").click();
  assert.equal(app.guard.hasDraft(), false);
  app.get("dMergeName").input("Cmaj7");
  const box = app.rowFor(...C_OPEN).querySelector("[data-sel]");
  box.click();
  assert.equal(app.get("unsavedDialog").open, true);
  assert.equal(box.checked, true);
  app.get("unsavedCancel").onclick();
  assert.equal(app.state.dictSel.size, 2);
  app.get("dClearSel").click();
  app.get("unsavedCancel").onclick();
  assert.equal(app.get("dMergeName").value, "Cmaj7");
  app.get("dClearSel").click();
  app.get("unsavedDiscard").onclick();
  assert.equal(app.state.dictSel.size, 0);
  assert.equal(app.guard.hasDraft(), false);
});

test("drafts whose groups vanish stay readable, block apply and are explicitly discarded", () => {
  const app = createDictHarness({ dialog: true });
  openGroup(app).querySelector(".dName").value = "Cmaj7";
  const entry = app.state.doc.songs[0].sections[0].bars[0][0];
  entry.chord = "D"; // For example Undo or a JSON edit.
  app.renderDict();
  assert.match(app.conflict().children[1].textContent, /Cmaj7 x,3,2,0,1,0/);
  assert.equal(app.guard.hasDraft(), true);
  assert.equal(app.context.applyDictDrafts().ok, false);
  assert.equal(app.undoCount(), 0);
  entry.chord = "C"; // Redo brings the group and its editor back.
  app.renderDict();
  assert.equal(app.editor().querySelector(".dName").value, "Cmaj7");
  entry.chord = "D";
  app.renderDict();
  app.conflict().children[2].click();
  assert.equal(app.guard.hasDraft(), false);
  assert.equal(app.conflict(), undefined);
});

test("group apply validates pending fretboard text and reports an unsaved change", () => {
  const app = createDictHarness();
  openGroup(app);
  app.fretboardText().value = "x,3,2";
  app.editor().querySelector(".apply").click();
  assert.match(app.editor().querySelector(".derr").textContent, /Invalid voicing/);
  assert.equal(app.undoCount(), 0);
  app.fretboardText().value = "x,3,2,0,0,0";
  app.editor().querySelector(".apply").click();
  assert.equal(app.state.doc.songs[0].sections[0].bars[0][0].voicing, "x,3,2,0,0,0");
  assert.match(app.root.children.find((node) => node.role === "status").textContent, /Not saved to disk/);
});

test("loading another song drops Dictionary drafts", () => {
  const app = createDictHarness();
  openGroup(app).querySelector(".dName").value = "Cmaj7";
  app.context.resetDictDrafts();
  app.renderDict();
  assert.equal(app.guard.hasDraft(), false);
  assert.equal(app.editor(), undefined);
});

test("real undo and redo keep Dictionary single and merge drafts", () => {
  const app = createDictHarness();
  const { context } = app;
  context.document.getElementById = (id) => app.get(id) || null;
  context.injectedState = app.state;
  vm.runInContext(readFileSync(join(__dirname, "../../scripts/qa_static/app_core.js"), "utf8") +
    "\nstate = injectedState;", context);
  for (const name of ["notesFor", "intervalsFor", "chordIvalsFor"]) context[name] = () => "";
  context.rerenderAll = () => context.renderDict(); // The Dictionary branch of rerenderAll.
  const first = () => app.state.doc.songs[0].sections[0].bars[0][0];
  const am = () => app.state.doc.songs[0].sections[0].bars[1][1];

  context.pushUndo();
  am().chord = "Am7"; // An unrelated edit.
  context.renderDict();
  openGroup(app).querySelector(".dName").value = "Cmaj7";
  context.undo();
  assert.equal(am().chord, "Am");
  assert.equal(app.editor().querySelector(".dName").value, "Cmaj7");
  context.redo();
  assert.equal(am().chord, "Am7");
  assert.equal(app.editor().querySelector(".dName").value, "Cmaj7");
  app.editor().querySelector(".cancel").click();

  // Redo renames the edited group away; undo brings it back.
  context.pushUndo();
  first().chord = "D";
  context.undo();
  openGroup(app).querySelector(".dName").value = "C6";
  context.redo();
  assert.match(app.conflict().children[1].textContent, /C6/);
  assert.equal(app.guard.hasDraft(), true);
  context.undo();
  assert.equal(app.editor().querySelector(".dName").value, "C6");
  app.editor().querySelector(".cancel").click();

  app.rowFor(...C_OPEN).querySelector("[data-sel]").click();
  app.rowFor("C", "x,3,5,5,5,3").querySelector("[data-sel]").click();
  app.get("dMergeBtn").click();
  app.get("dMergeName").input("Cadd9");
  context.undo();
  assert.equal(app.get("dMergeName").value, "Cadd9");
  context.redo();
  assert.equal(app.get("dMergeName").value, "Cadd9");
  assert.equal(first().chord_review, undefined);
});

function openMergeOfThree(options) {
  const app = createDictHarness(options);
  const doc = app.state.doc.songs[0].sections[0].bars;
  const select = (...group) => app.rowFor(...group).querySelector("[data-sel]").click();
  for (const group of [C_OPEN, ["C", "x,3,5,5,5,3"], ["Am", "x,0,2,2,1,0"]]) select(...group);
  app.get("dMergeBtn").click();
  return { app, select, am: doc[1][1], g7: doc[1][0] };
}

test("a merge draft cannot apply after history removes one of its groups", () => {
  const { app, select, am } = openMergeOfThree();
  app.get("dMergeName").input("Cadd9");
  am.chord = "Am7"; // Undo or redo renamed a selected group.
  app.renderDict();
  assert.equal(app.state.dictSel.size, 2); // Still enough groups to look valid.
  assert.match(app.get("dMergeErr").textContent, /selection changed.*Missing: Am x,0,2,2,1,0/);
  const before = JSON.stringify(app.state.doc);
  app.get("dMergeApply").click();
  assert.equal(app.context.applyDictDrafts().ok, false);
  app.get("dMergeName").input("C6"); // Typing must not clear the conflict.
  assert.match(app.get("dMergeErr").textContent, /selection changed/);

  select("G7", "3,2,0,0,0,1"); // Same size as drafted, different groups.
  assert.equal(app.state.dictSel.size, 3);
  assert.match(app.get("dMergeErr").textContent, /Added: G7/);
  app.get("dMergeApply").click();
  assert.equal(JSON.stringify(app.state.doc), before);
  assert.equal(app.undoCount(), 0);
  assert.equal(app.get("dMergeName").value, "C6");

  // Restoring the exact groups makes the draft valid again.
  select("G7", "3,2,0,0,0,1");
  am.chord = "Am";
  app.renderDict();
  select("Am", "x,0,2,2,1,0");
  assert.equal(app.get("dMergeErr").textContent, "");
  app.get("dMergeApply").click();
  assert.equal(am.chord, "C6");
  assert.equal(app.undoCount(), 1);
});

test("a changed merge selection applies only after it is explicitly accepted", () => {
  const { app, select, am, g7 } = openMergeOfThree();
  app.get("dMergeName").input("C6");
  am.chord = "Am7";
  app.renderDict();
  select("G7", "3,2,0,0,0,1");
  app.get("dMergeUseSelection").click();
  assert.equal(app.get("dMergeErr").textContent, "");
  app.get("dMergeApply").click();
  assert.equal(g7.chord, "C6");
  assert.equal(am.chord, "Am7");
});

test("an open merge form is protected before typing, and a live edit is caught without a render", () => {
  const { app, am } = openMergeOfThree();
  am.chord = "Am7"; // No render yet: the stale key is still selected.
  app.get("dMergeApply").click();
  assert.equal(app.undoCount(), 0);
  assert.match(app.get("dMergeErr").textContent, /Missing: Am/);
});

test("reselecting after a merge drops below two groups keeps the typed values", () => {
  const { app, select, am } = openMergeOfThree();
  const bars = app.state.doc.songs[0].sections[0].bars;
  app.get("dMergeName").input("C6");
  am.chord = "Am7"; bars[0][0].chord = "D"; bars[0][1].chord = "D";
  app.renderDict();
  assert.equal(app.state.dictSel.size, 0);
  assert.match(app.conflict().children[0].textContent, /Reselect/);
  select("G7", "3,2,0,0,0,1");
  assert.equal(app.guard.hasDraft(), true);
  select("Am7", "x,0,2,2,1,0");
  assert.equal(app.get("dMergeName").value, "C6");
  assert.match(app.get("dMergeErr").textContent, /selection changed/);
  app.get("dMergeCancel").click();
  assert.equal(app.guard.hasDraft(), false);
});

for (const [change, entry, count] of [
  ["removes", ([[first]]) => { first.chord = "D"; }, 0],
  ["shrinks", ([[first]]) => { first.chord = "D"; }, 1],
  ["grows", ([, [, am]]) => { Object.assign(am, { chord: "C", voicing: "x,3,2,0,1,0" }); }, 2],
]) {
  test(`a Bars edit that ${change} the edited group blocks the group edit and keeps its draft`, async () => {
    const app = createDictHarness({ dialog: true });
    const bars = app.state.doc.songs[0].sections[0].bars;
    if (change === "shrinks") bars[1].push({ chord: "C", voicing: "x,3,2,0,1,0" });
    app.renderDict();
    openGroup(app).querySelector(".dName").value = "Cmaj7";
    let draft = true, resumed = 0;
    app.context.barsHasDraft = () => draft;
    app.context.barsSubmit = () => { entry(bars); draft = false; return true; };
    vm.runInContext("chordEditorHasDraft = barsHasDraft; submitActiveChord = barsSubmit;", app.context);

    // Single-group guard: the Bars draft settles inside applyDictEdit itself.
    app.context.confirmDictEditDiscard(() => resumed++);
    await app.get("unsavedApply").onclick();
    assert.equal(draft, false);
    assert.equal(resumed, 0);
    assert.equal(app.get("unsavedDialog").open, true);
    assert.match(app.get("unsavedError").textContent, count ? new RegExp(`now has ${count} `) : /no longer exists/);
    assert.equal(bars.flat().some((item) => item.chord === "Cmaj7"), false);
    assert.equal(app.undoCount(), 0);
    assert.equal(app.guard.hasDraft(), true);
    if (!count) {
      assert.match(app.conflict().children[1].textContent, /Cmaj7/);
      return;
    }
    // The new count has been shown, so applying again is an informed choice.
    assert.equal(app.editor().querySelector(".dName").value, "Cmaj7");
    await app.get("unsavedApply").onclick();
    assert.equal(bars.flat().filter((item) => item.chord === "Cmaj7").length, count);
    assert.equal(resumed, 1);
  });
}

// Unvoiced A, B and C; merge A+B drafted, and optionally C open for editing.
function unvoicedDrafts({ merge = "D", edit = "A", dialog = false, chords = ["A", "B", "C"] } = {}) {
  const initialDoc = { songs: [{ sections: [{ bars: [chords.map((chord) => ({ chord }))] }] }] };
  const app = createDictHarness({ initialDoc, dialog });
  for (const chord of ["A", "B"]) app.rowFor(chord, "").querySelector("[data-sel]").click();
  app.get("dMergeBtn").click();
  if (merge) app.get("dMergeName").input(merge);
  if (edit) openGroup(app, ["C", ""]).querySelector(".dName").value = edit;
  const bar = initialDoc.songs[0].sections[0].bars[0];
  return { app, bar, names: () => bar.map((entry) => entry.chord).join("/") };
}

for (const [merge, edit, expected] of [
  ["D", "A", "D/D/A"], // The edit joins a group being merged away.
  ["C", "A", "C/C/A"], // Each result is the other draft's source: no order is safe.
  ["C", "E", "C/C/E"], // The merge joins the group being edited.
  ["D", "D", "D/D/D"], // Asked for explicitly.
]) {
  test(`merging A+B into ${merge} while editing C to ${edit} gives ${expected}`, () => {
    const { app, names } = unvoicedDrafts({ merge, edit });
    assert.equal(app.context.applyDictDrafts().ok, true);
    assert.equal(names(), expected);
    assert.equal(app.undoCount(), 1); // One Save, one step back.
    assert.equal(app.guard.hasDraft(), false);
  });
}

test("neither Dictionary draft applies unless both can", () => {
  for (const options of [{ merge: "bad chord" }, { edit: "bad chord" }]) {
    const { app, names } = unvoicedDrafts(options);
    let submitted = 0;
    app.context.barsSubmit = () => { submitted += 1; return true; };
    vm.runInContext("chordEditorHasDraft = () => true; submitActiveChord = barsSubmit;", app.context);
    const result = app.context.applyDictDrafts();
    assert.equal(result.ok, false);
    assert.match(result.error, /Not a valid ChordMark chord/);
    assert.equal(submitted, 0); // Bars is not touched for a batch that cannot run.
    assert.equal(names(), "A/B/C");
    assert.equal(app.undoCount(), 0);
    assert.equal(app.guard.hasDraft(), true);
  }
});

test("drafts that target the same chords are rejected before either applies", () => {
  const { app, names } = unvoicedDrafts({ edit: null });
  openGroup(app, ["A", ""]).querySelector(".dName").value = "E";
  assert.match(app.context.applyDictDrafts().error, /same chords/);
  assert.equal(names(), "A/B/C");
  assert.equal(app.undoCount(), 0);
});

test("a chord joining a selected group is never merged without being accepted", () => {
  const { app, names } = unvoicedDrafts();
  app.editor().querySelector(".apply").click(); // C becomes A on its own first.
  assert.equal(names(), "A/B/A");
  assert.match(app.get("dMergeErr").textContent, /Changed: A now has 2 occurrences/);
  assert.equal(app.context.applyDictDrafts().ok, false);
  app.get("dMergeApply").click();
  assert.equal(names(), "A/B/A");
  assert.equal(app.get("dMergeName").value, "D");
  app.get("dMergeUseSelection").click();
  app.get("dMergeApply").click();
  assert.equal(names(), "D/D/D");
});

test("history that changes membership blocks both kinds of draft until seen", () => {
  const { app, bar, names } = unvoicedDrafts({ chords: ["A", "B", "C", "G"], merge: null, edit: "E" });
  bar[3].chord = "C"; // Undo or redo moved a chord into the edited group.
  app.renderDict();
  app.renderDict(); // Re-rendering alone is not consent.
  assert.match(app.editor().querySelector(".derr").textContent, /now has 2 occurrences/);
  assert.match(app.context.applyDictDrafts().error, /now has 2 occurrences/);
  assert.equal(names(), "A/B/C/C");
  assert.equal(app.editor().querySelector(".dName").value, "E");
  assert.equal(app.context.applyDictDrafts().ok, true);
  assert.equal(names(), "A/B/E/E");

  bar[3].chord = "A"; // An open, untyped merge form is protected too.
  app.renderDict();
  app.get("dMergeApply").click();
  assert.equal(names(), "A/B/E/A");
});

test("a Bars edit applied from the leave dialog is rechecked against both drafts", async () => {
  const { app, bar, names } = unvoicedDrafts({ dialog: true, chords: ["A", "B", "C", "G"] });
  let bars = true, resumed = 0;
  app.context.barsHasDraft = () => bars;
  app.context.barsSubmit = () => { bar[3].chord = "B"; bars = false; return true; };
  vm.runInContext("chordEditorHasDraft = barsHasDraft; submitActiveChord = barsSubmit;", app.context);
  app.guard.confirmLeave(() => resumed++);
  await app.get("unsavedApply").onclick();
  assert.match(app.get("unsavedError").textContent, /Changed: B now has 2 occurrences/);
  assert.equal(names(), "A/B/C/B");
  assert.equal(resumed, 0);
  assert.equal(app.undoCount(), 0);
  assert.equal(app.editor().querySelector(".dName").value, "A");
  assert.equal(app.get("dMergeName").value, "D");
});
