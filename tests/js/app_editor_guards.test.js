// Integration tests for Issue #15 (P1-01):
//   1. Flush blur-committed inputs (#songNote, .seclabel, .ly-line-edit, .ly-edit) on save / Cmd+S
//   2. Guard chordEditorHasDraft() on save / Cmd+S (apply valid or block with #saveStatus error)
//   3. Guard chordEditorHasDraft() on navigation, Escape, #edCancel, beforeunload, and structural edits
//   4. Live .fb-text validation, fb.isValid()/getError()/commit(), and blocking invalid Apply
//   5. state.savedSnapshot clean-state undo/redo and rerenderAll() state.sel preservation
const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const vm = require("node:vm");
const DocOps = require("../../scripts/qa_static/doc_ops.js");

function createMockDom() {
  const byId = new Map();
  let activeElement = null;
  const docListeners = {};
  const winListeners = {};

  function parseHtmlElements(html, parent) {
    if (parent.tagName === "SELECT") {
      const opts = [];
      const optMatches = html.matchAll(/<option(?:\s+value="([^"]*)")?[^>]*>([^<]*)<\/option>/gi);
      for (const om of optMatches) {
        const opt = createEl("option");
        opt.value = om[1] !== undefined ? om[1] : om[2];
        opt.textContent = om[2];
        opts.push(opt);
        parent.appendChild(opt);
      }
      parent.options = opts;
      if (opts.length && !opts.some((o) => o.value === parent.value)) {
        parent.value = opts[0].value;
      }
      return;
    }
    const tags = html.match(/<(button|input|div|span|select|textarea|img|small|b|h2|label)([^>]*)>/gi) || [];
    for (const tagStr of tags) {
      const m = tagStr.match(/^<(\w+)([^>]*)>/i);
      if (!m) continue;
      const node = createEl(m[1].toLowerCase());
      const attrs = m[2];
      const idMatch = attrs.match(/\bid="([^"]*)"/);
      if (idMatch) {
        node.id = idMatch[1];
        byId.set(node.id, node);
      }
      const clsMatch = attrs.match(/\bclass="([^"]*)"/);
      if (clsMatch) node.className = clsMatch[1];
      const valMatch = attrs.match(/\bvalue="([^"]*)"/);
      if (valMatch) node.value = valMatch[1];
      const dataActMatch = attrs.match(/\bdata-act=([^\s>]+)/);
      if (dataActMatch) node.dataset.act = dataActMatch[1].replace(/^["']|["']$/g, "");
      const dataSugMatch = attrs.match(/\bdata-suggestion="(\d+)"/);
      if (dataSugMatch) node.dataset.suggestion = dataSugMatch[1];
      parent.appendChild(node);
    }
  }

  function allDescendants(node) {
    const out = [];
    for (const child of node.children) {
      out.push(child, ...allDescendants(child));
    }
    return out;
  }

  function matchesSelector(node, sel) {
    if (sel.startsWith("#")) return node.id === sel.slice(1);
    if (sel.startsWith(".")) {
      const parts = sel.slice(1).split(".");
      return parts.every((c) => node.classList.contains(c));
    }
    const attrEq = sel.match(/^\[([^=\]]+)=([^\]]+)\]$/);
    if (attrEq) {
      const attr = attrEq[1];
      const expected = attrEq[2].replace(/^["']|["']$/g, "");
      if (attr === "data-act") return node.dataset.act === expected;
      if (attr === "data-chord-coords") return node.dataset.chordCoords === expected;
      if (attr === "data-ly-chord") return node.dataset.lyChord === expected;
      return node.getAttribute(attr) === expected;
    }
    if (sel === "[data-suggestion]") return node.dataset.suggestion !== undefined;
    if (sel === "[data-filter]") return node.dataset.filter !== undefined;
    if (sel === "[data-mode]") return node.dataset.mode !== undefined;
    return false;
  }

  function createEl(tagName = "div", id = "") {
    const listeners = {};
    const attrs = new Map();
    let classSet = new Set();
    let markup = "";
    const node = {
      tagName: tagName.toUpperCase(),
      id,
      type: "",
      value: "",
      textContent: "",
      title: "",
      disabled: false,
      hidden: false,
      open: false,
      style: { setProperty() {} },
      dataset: {},
      children: [],
      options: [],
      parent: null,
      get className() { return [...classSet].join(" "); },
      set className(val) {
        classSet = new Set(String(val || "").split(/\s+/).filter(Boolean));
      },
      classList: {
        add: (...names) => names.forEach((n) => classSet.add(n)),
        remove: (...names) => names.forEach((n) => classSet.delete(n)),
        contains: (n) => classSet.has(n),
        toggle: (n, force) => {
          const on = force === undefined ? !classSet.has(n) : Boolean(force);
          if (on) classSet.add(n); else classSet.delete(n);
          return on;
        },
      },
      appendChild(child) {
        child.parent = node;
        node.children.push(child);
        return child;
      },
      replaceChild(next, prev) {
        const idx = node.children.indexOf(prev);
        if (idx >= 0) node.children[idx] = next;
        next.parent = node;
      },
      get innerHTML() { return markup; },
      set innerHTML(val) {
        markup = String(val || "");
        node.children = [];
        parseHtmlElements(markup, node);
      },
      querySelector(sel) {
        for (const part of sel.split(",").map((s) => s.trim())) {
          const found = allDescendants(node).find((d) => matchesSelector(d, part));
          if (found) return found;
        }
        return null;
      },
      querySelectorAll(sel) {
        const parts = sel.split(",").map((s) => s.trim());
        return allDescendants(node).filter((d) => parts.some((p) => matchesSelector(d, p)));
      },
      contains(target) {
        return node === target || allDescendants(node).includes(target);
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      removeAttribute(k) { attrs.delete(k); },
      addEventListener(type, fn) {
        (listeners[type] ||= []).push(fn);
      },
      dispatch(type, ev = {}) {
        const event = {
          target: node,
          defaultPrevented: false,
          propagationStopped: false,
          preventDefault() { this.defaultPrevented = true; },
          stopPropagation() { this.propagationStopped = true; },
          ...ev,
        };
        if (typeof node[`on${type}`] === "function") node[`on${type}`](event);
        for (const fn of (listeners[type] || [])) fn(event);
        return event;
      },
      click() { return node.dispatch("click"); },
      focus() {
        const prev = activeElement;
        activeElement = node;
        if (prev && prev !== node) prev.dispatch("blur");
        node.dispatch("focus");
      },
      blur() {
        if (activeElement === node) activeElement = null;
        node.dispatch("blur");
      },
      select() {},
      scrollIntoView() {},
    };
    if (id) byId.set(id, node);
    return node;
  }

  function get(id) {
    if (!byId.has(id)) createEl("div", id);
    return byId.get(id);
  }

  const documentElement = createEl("html");
  const header = createEl("header");
  header.offsetHeight = 40;
  const layout = createEl("div");
  layout.className = "layout";

  const document = {
    documentElement,
    createElement: (tag) => createEl(tag),
    createTextNode: (t) => Object.assign(createEl("#text"), { textContent: t }),
    getElementById: get,
    querySelector: (sel) => sel === "header" ? header : sel === ".layout" ? layout : null,
    querySelectorAll(sel) {
      const parts = sel.split(",").map((s) => s.trim());
      const seen = new Set();
      const out = [];
      for (const root of [documentElement, header, layout, ...byId.values()]) {
        for (const node of [root, ...allDescendants(root)]) {
          if (seen.has(node)) continue;
          seen.add(node);
          if (parts.some((p) => matchesSelector(node, p))) out.push(node);
        }
      }
      return out;
    },
    get activeElement() { return activeElement; },
    addEventListener(type, fn) { (docListeners[type] ||= []).push(fn); },
    dispatch(type, ev = {}) {
      const event = {
        defaultPrevented: false,
        propagationStopped: false,
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() { this.propagationStopped = true; },
        ...ev,
      };
      for (const fn of (docListeners[type] || [])) fn(event);
      return event;
    },
  };

  return { createEl, get, document, winListeners };
}

async function createAppHarness({
  doc = null,
  confirmQueue = [],
  apiHandler = null,
  lyMode = "text",
  dialog = false,
} = {}) {
  const dom = createMockDom();
  const baseDoc = doc || {
    document: { title: "Album", status: "in_progress" },
    songs: [{
      title: "Song A",
      key: "C",
      note: "initial note",
      sections: [
        {
          label: "Verse",
          bars: [
            [{ chord: "C", voicing: "x,3,2,0,1,0", text: "hel-" }, { chord: "G", voicing: "3,2,0,0,0,3", text: "lo" }],
            [{ chord: "Am", voicing: "x,0,2,2,1,0", text: "world" }],
          ],
        },
        {
          label: "Chorus",
          bars: [[{ chord: "F", voicing: "1,3,3,2,1,1" }]],
        },
      ],
    }],
  };

  const albums = [
    {
      album: "album-1",
      songs: [
        { file: "01-a.json", status: "in_progress" },
        { file: "02-b.json", status: "pending" },
      ],
    },
    {
      album: "album-2",
      songs: [{ file: "03-c.json", status: "done" }],
    },
  ];
  const storage = new Map([["qaLyMode", lyMode]]);
  const confirmPrompts = [];
  const apiCalls = [];

  for (const id of [
    "albumSel", "songSel", "workspaceSongs", "workspaceShapes", "saveBtn", "saveStatus",
    "statusSel", "keySel", "songSearch", "songsFilter", "tabBars", "tabLyrics",
    "tabReview", "tabDict", "tabHarmony", "tabPreview", "tabJson", "jsonApply",
    "jsonReload", "jsonFormat", "reviewRecord", "cmCopy", "pvStyle", "pvDict",
    "pvDiagrams", "pvBars", "pvSource", "spellToggle", "scanToggle", "songsToggle",
    "kbdHint", "songNote", "nextFlagBtn", "shortcutDialog", "editor", "bars",
    "pages", "lyrics", "review", "dict", "harmony", "preview", "json", "shapes",
    "chordReview", "chordReviewToggle", "flagCount", "albumProgress", "currentSongTitle",
    "songsList", "provenance",
  ]) {
    dom.get(id);
  }
  dom.get("songNote").tagName = "TEXTAREA";
  dom.get("albumSel").tagName = "SELECT";
  dom.get("songSel").tagName = "SELECT";

  let spelling = "sharp";
  const windowObj = {
    DocOps,
    ChordDiagram: { svg: () => "" },
    ChordNaming: {
      parseKey: (k) => k ? { tonic: k.replace(/m$/, ""), mode: k.endsWith("m") ? "minor" : "major" } : null,
      setKeyTonic() {},
      getKeyTonic: () => "C",
      getSpelling: () => spelling,
      setSpelling(next) { spelling = next; },
      validateName: (name) => ({ valid: Boolean(name) && name !== "INVALID_CHORD" }),
      nameMatchesVoicing: () => true,
      suggestNames: () => [{ name: "Cmaj7" }],
      perStringNotes: (v) => v.map(() => "C"),
      perStringInKey: (v) => v.map(() => "1"),
      perStringChordIntervals: (v) => v.map(() => "1"),
    },
    addEventListener(type, fn) { (dom.winListeners[type] ||= []).push(fn); },
  };

  const context = vm.createContext({
    window: windowObj,
    document: dom.document,
    localStorage: {
      getItem: (k) => storage.get(k) ?? null,
      setItem: (k, v) => storage.set(k, String(v)),
    },
    confirm: (msg) => {
      confirmPrompts.push(msg);
      return confirmQueue.length ? confirmQueue.shift() : true;
    },
    URLSearchParams,
    fetch: async (path, opts) => {
      apiCalls.push({ path, opts });
      let data;
      if (apiHandler) {
        data = await apiHandler(path, opts);
      } else if (path === "/api/albums") {
        data = albums;
      } else if (path.startsWith("/api/song/") && (!opts || opts.method !== "POST")) {
        data = structuredClone(baseDoc);
      } else if (path.startsWith("/api/song/") && opts?.method === "POST") {
        data = { ok: true, revision: "rev-2" };
      } else {
        data = {};
      }
      return {
        json: async () => data,
        headers: { get: () => "rev-1" },
      };
    },
    // Minimal stubs for unrelated modules not loaded here
    renderPages() {},
    renderReview() {},
    renderDict() {},
    renderHarmony() {},
    renderPreview() {},
    renderJson() {},
    renderShapes() {},
    setPreviewSnapshot() {},
    wireExport() {},
    copyChordmark() {},
    jsonApply() {},
    jsonReload() {},
    jsonFormat() {},
    ReviewUI: { recordSelected() {} },
    wireChordReview() {},
    wireScanReview() {},
    syncScanDocument() {},
    syncScanSelection() {},
    renderScanReviewMarks() {},
    updateChordReviewEntryPoint() {},
    chordReviewStatus: () => "pending",
    setChordReviewStatus(e, status) { e.chord_review = { status }; },
    CHORD_REVIEW_LABELS: { pending: "", reviewed: "Reviewed", deferred: "Deferred" },
  });
  windowObj.window = windowObj;

  for (const filename of [
    "fretboard.js",
    "app_core.js",
    ...(dialog ? ["app_interactions.js"] : []),
    "app_songs.js",
    "app_bars.js",
    "app_lyrics.js",
    "app_views.js",
    "app.js",
  ]) {
    const source = readFileSync(join(__dirname, "../../scripts/qa_static", filename), "utf8");
    const code = filename === "app.js" ? source.replace(/\ninit\(\);\s*$/, "") : source;
    vm.runInContext(code, context, { filename });
  }

  if (dialog) {
    const node = dom.get("unsavedDialog");
    node.showModal = () => { node.open = true; };
    node.close = () => { node.open = false; };
  }
  await context.init();
  await context.loadSong();

  return {
    dom,
    context,
    state: vm.runInContext("state", context),
    chordEditorHasDraft: () => vm.runInContext("chordEditorHasDraft()", context),
    submitActiveChord: () => vm.runInContext("submitActiveChord()", context),
    confirmQueue,
    confirmPrompts,
    apiCalls,
    storage,
    setLyMode(mode) { storage.set("qaLyMode", mode); },
    cmdS(target = { tagName: "INPUT" }) {
      const ev = dom.document.dispatch("keydown", { key: "s", metaKey: true, target });
      return ev;
    },
    cmdZ(shiftKey = false) {
      return dom.document.dispatch("keydown", { key: "z", metaKey: true, shiftKey, target: { tagName: "DIV" } });
    },
    pressEsc(target = { tagName: "DIV" }) {
      return dom.document.dispatch("keydown", { key: "Escape", target });
    },
    fireBeforeUnload() {
      const ev = {
        defaultPrevented: false,
        returnValue: undefined,
        preventDefault() { this.defaultPrevented = true; },
      };
      for (const fn of (dom.winListeners.beforeunload || [])) fn(ev);
      return ev;
    },
  };
}

test("Feature 4: live .fb-text validation preserves focus and blocks invalid Apply / Cmd+S without silent old-voicing commit", async () => {
  const app = await createAppHarness();
  app.context.openEditor(0, 0, 0);

  const fbText = app.dom.get("edFb").querySelector(".fb-text");
  const fbErr = app.dom.get("edFb").querySelector(".fb-err");
  assert.equal(fbText.value, "x,3,2,0,1,0");
  assert.equal(fbText.getAttribute("aria-invalid"), "false");
  assert.equal(app.chordEditorHasDraft(), false);

  // Typing invalid partial voicing updates error live without destroying .fb-text element
  fbText.focus();
  fbText.value = "x,3,2,0,1";
  fbText.dispatch("input");
  assert.equal(app.dom.get("edFb").querySelector(".fb-text"), fbText);
  assert.equal(app.dom.document.activeElement, fbText);
  assert.match(fbErr.textContent, /6 values/);
  assert.equal(fbText.getAttribute("aria-invalid"), "true");
  assert.equal(app.chordEditorHasDraft(), true);

  // Blur focus elsewhere then click Apply -> must block, set #edErr, focus .fb-text, NOT pushUndo/mutate
  app.dom.get("edName").focus();
  app.dom.get("edApply").click();
  assert.match(app.dom.get("edErr").textContent, /Invalid voicing/);
  assert.equal(app.dom.document.activeElement, fbText);
  assert.equal(app.state.doc.songs[0].sections[0].bars[0][0].voicing, "x,3,2,0,1,0");
  assert.equal(app.state.dirty, false);

  // Cmd+S while invalid .fb-text is focused -> blocked, #saveStatus error, no POST
  const postsBefore = app.apiCalls.filter((c) => c.opts?.method === "POST").length;
  app.cmdS(fbText);
  await new Promise((r) => setImmediate(r));
  assert.equal(app.apiCalls.filter((c) => c.opts?.method === "POST").length, postsBefore);
  assert.equal(app.dom.get("saveStatus").style.color, "var(--bad)");
  assert.equal(fbText.value, "x,3,2,0,1");

  // Typing valid unblurred voicing clears live error and commits on Cmd+S
  fbText.value = "x,3,2,0,3,0";
  fbText.dispatch("input");
  assert.equal(fbErr.textContent, "");
  assert.equal(fbText.getAttribute("aria-invalid"), "false");
  assert.equal(app.chordEditorHasDraft(), true);

  app.cmdS(fbText);
  await new Promise((r) => setImmediate(r));
  const posts = app.apiCalls.filter((c) => c.opts?.method === "POST");
  assert.equal(posts.length, postsBefore + 1);
  assert.equal(JSON.parse(posts[0].opts.body).songs[0].sections[0].bars[0][0].voicing, "x,3,2,0,3,0");
  assert.equal(app.state.dirty, false);
});

test("Feature 1: Cmd+S flushes #songNote, .seclabel, and .ly-line-edit (blocking on invalid markers)", async () => {
  const app = await createAppHarness();

  // 1) #songNote unblurred edit committed on Cmd+S
  const noteTa = app.dom.get("songNote");
  noteTa.focus();
  noteTa.value = "Capo 2";
  app.cmdS(noteTa);
  await new Promise((r) => setImmediate(r));
  let posts = app.apiCalls.filter((c) => c.opts?.method === "POST");
  assert.equal(posts.length, 1);
  assert.equal(JSON.parse(posts[0].opts.body).songs[0].note, "Capo 2");
  assert.equal(app.state.dirty, false);
  // Blurring afterward does not double-dirty
  noteTa.blur();
  assert.equal(app.state.dirty, false);

  // 2) .seclabel unblurred edit committed on Cmd+S
  const secInput = app.dom.get("bars").querySelector(".seclabel");
  secInput.focus();
  secInput.value = "Verse 1";
  app.cmdS(secInput);
  await new Promise((r) => setImmediate(r));
  posts = app.apiCalls.filter((c) => c.opts?.method === "POST");
  assert.equal(posts.length, 2);
  assert.equal(JSON.parse(posts[1].opts.body).songs[0].sections[0].label, "Verse 1");

  // 3) .ly-line-edit invalid marker count blocks Cmd+S
  app.context.showView("lyrics");
  const lyInput = app.dom.get("lyrics").querySelector(".ly-line-edit");
  const lyErr = app.dom.get("lyrics").querySelector(".ly-line-err");
  lyInput.focus();
  lyInput.value = "missing markers";
  app.cmdS(lyInput);
  await new Promise((r) => setImmediate(r));
  posts = app.apiCalls.filter((c) => c.opts?.method === "POST");
  assert.equal(posts.length, 2);
  assert.match(lyErr.textContent, /needs exactly/);
  assert.equal(app.dom.get("saveStatus").style.color, "var(--bad)");

  // Fixing marker count commits and saves
  lyInput.value = "_one _two _three";
  app.cmdS(lyInput);
  await new Promise((r) => setImmediate(r));
  posts = app.apiCalls.filter((c) => c.opts?.method === "POST");
  assert.equal(posts.length, 3);
  assert.equal(JSON.parse(posts[2].opts.body).songs[0].sections[0].bars[0][0].text, "one");
});

test("Feature 2: Cmd+S with valid chord draft on non-bars tab switches to bars, applies, and saves", async () => {
  const app = await createAppHarness();
  app.context.openEditor(0, 0, 0);
  app.dom.get("edName").value = "Cmaj7";
  app.context.showView("preview");
  assert.equal(app.state.activeView, "preview");

  app.cmdS({ tagName: "DIV" });
  await new Promise((r) => setImmediate(r));
  assert.equal(app.state.activeView, "bars");
  assert.equal(app.state.doc.songs[0].sections[0].bars[0][0].chord, "Cmaj7");
  const posts = app.apiCalls.filter((c) => c.path.startsWith("/api/song/") && c.opts?.method === "POST");
  assert.equal(posts.length, 1);
  assert.equal(JSON.parse(posts[0].opts.body).songs[0].sections[0].bars[0][0].chord, "Cmaj7");
});

test("Feature 3: chordEditorHasDraft guards navigation, beforeunload, Escape (no double prompt), Cancel, and structural edits", async () => {
  const app = await createAppHarness({ confirmQueue: Array(10).fill(false) });
  app.context.openEditor(0, 0, 0);
  app.dom.get("edName").value = "Cmaj7"; // draft while state.dirty === false

  // beforeunload warns even though state.dirty === false
  const unloadEv = app.fireBeforeUnload();
  assert.equal(unloadEv.defaultPrevented, true);
  assert.equal(unloadEv.returnValue, "");

  // #albumSel change cancelled -> restores state.album
  app.dom.get("albumSel").value = "album-2";
  app.dom.get("albumSel").dispatch("change");
  assert.equal(app.dom.get("albumSel").value, "album-1");
  assert.equal(app.state.file, "01-a.json");

  // #songSel change cancelled -> restores state.file
  app.dom.get("songSel").value = "02-b.json";
  app.dom.get("songSel").dispatch("change");
  assert.equal(app.dom.get("songSel").value, "01-a.json");

  // selectSong cancelled
  app.context.selectSong("02-b.json");
  assert.equal(app.state.file, "01-a.json");

  // #edName Escape triggers ONLY ONE prompt (stopPropagation prevents global onKeydown double-prompt)
  const promptsBefore = app.confirmPrompts.length;
  const nameKeyEv = app.dom.get("edName").dispatch("keydown", { key: "Escape" });
  assert.equal(nameKeyEv.propagationStopped, true);
  assert.equal(app.confirmPrompts.length, promptsBefore + 1);
  assert.equal(app.dom.get("editor").classList.contains("open"), true);

  // Global Escape cancelled -> keeps #editor open and draft intact
  app.pressEsc();
  assert.equal(app.dom.get("editor").classList.contains("open"), true);
  assert.equal(app.dom.get("edName").value, "Cmaj7");

  // #edCancel cancelled -> keeps #editor open
  app.dom.get("edCancel").click();
  assert.equal(app.dom.get("editor").classList.contains("open"), true);

  // Structural edits cancelled BEFORE any Delete confirm or DocOps mutation
  const barsBefore = app.state.doc.songs[0].sections[0].bars.length;
  app.context.deleteBar(0, 0);
  assert.equal(app.state.doc.songs[0].sections[0].bars.length, barsBefore);
  assert.equal(app.confirmPrompts.at(-1), "Discard the unapplied chord edits?");

  app.context.mergeBarWithNext(0, 0);
  assert.equal(app.state.doc.songs[0].sections[0].bars.length, barsBefore);

  const secsBefore = app.state.doc.songs[0].sections.length;
  app.context.addSectionAfter(0);
  assert.equal(app.state.doc.songs[0].sections.length, secsBefore);

  app.context.deleteSection(0);
  assert.equal(app.state.doc.songs[0].sections.length, secsBefore);
  assert.equal(app.confirmPrompts.at(-1), "Discard the unapplied chord edits?");

  // Confirming Escape closes editor and clears draft
  app.confirmQueue.push(true);
  app.pressEsc();
  assert.equal(app.dom.get("editor").classList.contains("open"), false);
  assert.equal(app.state.sel, null);
});

test("Feature 5: undo/redo restores clean state at savedSnapshot and rerenderAll preserves valid state.sel", async () => {
  const app = await createAppHarness();
  assert.equal(app.state.dirty, false);
  assert.equal(typeof app.state.savedSnapshot, "string");

  // Edit chord via editor while open
  app.context.openEditor(0, 0, 0);
  app.dom.get("edName").value = "Cmaj7";
  app.dom.get("edApply").click();
  assert.equal(app.state.dirty, true);
  assert.equal(app.dom.get("saveStatus").textContent, "Unsaved changes");
  assert.deepEqual({ ...app.state.sel }, { si: 0, bi: 0, ei: 0 });

  // Undo back to loaded snapshot -> clean state + preserves state.sel + refreshes open #editor
  app.cmdZ(false);
  assert.equal(app.state.doc.songs[0].sections[0].bars[0][0].chord, "C");
  assert.equal(app.state.dirty, false);
  assert.equal(app.dom.get("saveStatus").textContent, "");
  assert.deepEqual({ ...app.state.sel }, { si: 0, bi: 0, ei: 0 });
  assert.equal(app.dom.get("editor").classList.contains("open"), true);
  assert.equal(app.dom.get("edName").value, "C");

  // Redo -> dirty again, #editor refreshed to Cmaj7
  app.cmdZ(true);
  assert.equal(app.state.doc.songs[0].sections[0].bars[0][0].chord, "Cmaj7");
  assert.equal(app.state.dirty, true);
  assert.equal(app.dom.get("edName").value, "Cmaj7");

  // Save updates savedSnapshot; another edit + undo returns clean to new saved state
  app.cmdS({ tagName: "DIV" });
  await new Promise((r) => setImmediate(r));
  assert.equal(app.state.dirty, false);

  app.dom.get("edName").value = "C6";
  app.dom.get("edApply").click();
  assert.equal(app.state.dirty, true);

  app.cmdZ(false);
  assert.equal(app.state.doc.songs[0].sections[0].bars[0][0].chord, "Cmaj7");
  assert.equal(app.state.dirty, false);

  // Undo past saved state marks dirty again
  app.cmdZ(false);
  assert.equal(app.state.doc.songs[0].sections[0].bars[0][0].chord, "C");
  assert.equal(app.state.dirty, true);

  // If selected bar no longer exists after undo, state.sel clears and #editor closes
  app.context.redo();
  app.dom.get("edCancel").click();
  app.context.addBarAfter(0, 0);
  // Bar 1 is newly inserted empty; select bar 2 (old bar 1) and undo addBarAfter
  app.context.openEditor(0, 2, 0);
  app.cmdZ(false);
  assert.equal(app.state.sel, null);
  assert.equal(app.dom.get("editor").classList.contains("open"), false);
});

test("Edge cases: .ly-edit flush on Cmd+S, empty .fb-text on unvoiced chord, and invalid draft from another tab", async () => {
  const app = await createAppHarness({ lyMode: "grid" });

  // 1) .ly-edit in Arrange mode flushes on Cmd+S
  app.context.showView("lyrics");
  const wordBtn = app.dom.get("lyrics").querySelectorAll(".ly-text").find((b) => b.textContent === "world");
  wordBtn.dispatch("dblclick");
  const lyEdit = app.dom.get("lyrics").querySelector(".ly-edit");
  assert.ok(lyEdit);
  lyEdit.value = "earth";
  app.cmdS(lyEdit);
  await new Promise((r) => setImmediate(r));
  let songPosts = app.apiCalls.filter((c) => c.path.startsWith("/api/song/") && c.opts?.method === "POST");
  assert.equal(songPosts.length, 1);
  assert.equal(JSON.parse(songPosts[0].opts.body).songs[0].sections[0].bars[1][0].text, "earth");

  // 2) Clearing .fb-text to "" on an entry with no voicing marks draft + blocks Apply
  app.context.showView("bars");
  app.state.doc.songs[0].sections[1].bars[0][0].voicing_printed = "1,3,3,2,1,1";
  delete app.state.doc.songs[0].sections[1].bars[0][0].voicing;
  app.context.openEditor(1, 0, 0);
  const fbText = app.dom.get("edFb").querySelector(".fb-text");
  assert.equal(fbText.value, "x,x,x,x,x,x");
  assert.equal(app.chordEditorHasDraft(), false);

  fbText.value = "";
  fbText.dispatch("input");
  assert.equal(app.chordEditorHasDraft(), true);
  app.dom.get("edApply").click();
  assert.match(app.dom.get("edErr").textContent, /Invalid voicing/);
  assert.equal(app.dom.document.activeElement, fbText);

  // 3) Invalid draft on another tab switches to bars on Cmd+S so #edErr is visible, without saving
  app.context.showView("review");
  app.cmdS({ tagName: "DIV" });
  await new Promise((r) => setImmediate(r));
  assert.equal(app.state.activeView, "bars");
  assert.equal(app.dom.get("saveStatus").style.color, "var(--bad)");
  songPosts = app.apiCalls.filter((c) => c.path.startsWith("/api/song/") && c.opts?.method === "POST");
  assert.equal(songPosts.length, 1);

  // 4) usePrinted (#edUsePrintNext) still works even when .fb-text has invalid text
  app.dom.get("edUsePrintNext").click();
  assert.equal(app.state.doc.songs[0].sections[1].bars[0][0].voicing, "1,3,3,2,1,1");
});

test("Regression 1: undo/redo while activeView !== bars re-binds #editor to live state.doc for Apply and Cmd+S", async () => {
  const app = await createAppHarness();

  // Edit chord via editor -> Apply (pushes undo entry)
  app.context.openEditor(0, 0, 0);
  app.dom.get("edName").value = "Cmaj7";
  app.dom.get("edApply").click();
  assert.equal(app.state.doc.songs[0].sections[0].bars[0][0].chord, "Cmaj7");

  // Switch to preview, then undo() -> #editor must re-bind to undone live state.doc entry ("C")
  app.context.showView("preview");
  assert.equal(app.state.activeView, "preview");
  app.cmdZ(false);
  assert.equal(app.state.doc.songs[0].sections[0].bars[0][0].chord, "C");
  assert.equal(app.dom.get("edName").value, "C");

  // Switch back to bars and Apply "C6" -> must mutate live state.doc (not detached pre-undo entry)
  app.context.showView("bars");
  app.dom.get("edName").value = "C6";
  app.dom.get("edApply").click();
  assert.equal(app.state.doc.songs[0].sections[0].bars[0][0].chord, "C6");

  // Switch to preview, undo() back to "C", redo() to "C6", Cmd+S directly from preview
  app.context.showView("preview");
  app.cmdZ(false);
  assert.equal(app.state.doc.songs[0].sections[0].bars[0][0].chord, "C");
  app.cmdZ(true);
  assert.equal(app.state.doc.songs[0].sections[0].bars[0][0].chord, "C6");
  app.cmdS({ tagName: "DIV" });
  await new Promise((r) => setImmediate(r));

  let posts = app.apiCalls.filter((c) => c.path.startsWith("/api/song/") && c.opts?.method === "POST");
  assert.equal(posts.length, 1);
  assert.equal(JSON.parse(posts[0].opts.body).songs[0].sections[0].bars[0][0].chord, "C6");

  // Switch back to bars, edit to "Dm7", and Cmd+S
  app.context.showView("bars");
  app.dom.get("edName").value = "Dm7";
  app.cmdS({ tagName: "DIV" });
  await new Promise((r) => setImmediate(r));

  posts = app.apiCalls.filter((c) => c.path.startsWith("/api/song/") && c.opts?.method === "POST");
  assert.equal(posts.length, 2);
  assert.equal(app.state.doc.songs[0].sections[0].bars[0][0].chord, "Dm7");
  assert.equal(JSON.parse(posts[1].opts.body).songs[0].sections[0].bars[0][0].chord, "Dm7");

  // Defense-in-depth: even if state.doc is swapped directly without rerenderAll(), submitActiveChord mutates live entry
  const detachedDoc = app.state.doc;
  app.state.doc = JSON.parse(JSON.stringify(detachedDoc));
  app.dom.get("edName").value = "Em7";
  assert.equal(app.chordEditorHasDraft(), true);
  assert.equal(app.submitActiveChord(), true);
  assert.equal(app.state.doc.songs[0].sections[0].bars[0][0].chord, "Em7");
  assert.equal(detachedDoc.songs[0].sections[0].bars[0][0].chord, "Dm7");
});

test("Regression 2: #keySel change and #spellToggle click guard unapplied chord drafts without double-prompting", async () => {
  const app = await createAppHarness();
  app.context.openEditor(0, 0, 0);
  app.dom.get("edName").value = "Cmaj7";
  assert.equal(app.chordEditorHasDraft(), true);

  // Cancel #keySel change -> restores keySel.value, preserves song().key, dirty=false, and draft
  app.confirmQueue.push(false);
  app.dom.get("keySel").value = "G";
  app.dom.get("keySel").dispatch("change");
  assert.equal(app.confirmPrompts.length, 1);
  assert.equal(app.dom.get("keySel").value, "C");
  assert.equal(app.state.doc.songs[0].key, "C");
  assert.equal(app.state.dirty, false);
  assert.equal(app.dom.get("edName").value, "Cmaj7");
  assert.equal(app.chordEditorHasDraft(), true);

  // Cancel #spellToggle click -> keeps spelling "sharp" and preserves draft
  app.confirmQueue.push(false);
  app.dom.get("spellToggle").click();
  assert.equal(app.confirmPrompts.length, 2);
  assert.equal(app.context.window.ChordNaming.getSpelling(), "sharp");
  assert.equal(app.dom.get("edName").value, "Cmaj7");
  assert.equal(app.chordEditorHasDraft(), true);

  // Confirm #keySel change -> prompts once, updates key, and refreshes #editor
  app.confirmQueue.push(true);
  app.dom.get("keySel").value = "G";
  app.dom.get("keySel").dispatch("change");
  assert.equal(app.confirmPrompts.length, 3);
  assert.equal(app.state.doc.songs[0].key, "G");
  assert.equal(app.dom.get("edName").value, "C");
  assert.equal(app.chordEditorHasDraft(), false);

  // Create new draft and confirm #spellToggle -> prompts once, switches spelling, refreshes #editor
  app.dom.get("edName").value = "Dm7";
  assert.equal(app.chordEditorHasDraft(), true);
  app.confirmQueue.push(true);
  app.dom.get("spellToggle").click();
  assert.equal(app.confirmPrompts.length, 4);
  assert.equal(app.context.window.ChordNaming.getSpelling(), "flat");
  assert.equal(app.dom.get("spellToggle").textContent, "♭/♯");
  assert.match(app.dom.get("spellToggle").title, /Note spelling: flat/);
  assert.equal(app.dom.get("edName").value, "C");
  assert.equal(app.chordEditorHasDraft(), false);
});

test("Regression 3: stranded blurred .ly-line-edit and .ly-edit flush alongside chord draft on #saveBtn save() without confirm()", async () => {
  const app = await createAppHarness({ lyMode: "text" });
  app.context.openEditor(0, 0, 0);
  app.dom.get("edName").value = "Cmaj7";

  // Edit .ly-line-edit and blur onto #saveBtn while declining confirmChordDraftDiscard()
  app.context.showView("lyrics");
  const lyInput = app.dom.get("lyrics").querySelector(".ly-line-edit");
  lyInput.focus();
  lyInput.value = "_one _two _three";
  app.confirmQueue.push(false);
  app.dom.get("saveBtn").focus(); // blurs lyInput onto saveBtn -> prompts once and strands lyInput
  assert.equal(app.confirmPrompts.length, 1);
  assert.equal(app.state.doc.songs[0].sections[0].bars[0][0].text, "hel-");
  assert.equal(app.dom.document.activeElement, app.dom.get("saveBtn"));

  // Clicking #saveBtn flushes stranded lyric edit AND applies chord draft without prompting confirm()
  app.dom.get("saveBtn").click();
  await new Promise((r) => setImmediate(r));
  assert.equal(app.confirmPrompts.length, 1);
  const posts = app.apiCalls.filter((c) => c.path.startsWith("/api/song/") && c.opts?.method === "POST");
  assert.equal(posts.length, 1);
  const saved1 = JSON.parse(posts[0].opts.body);
  assert.equal(saved1.songs[0].sections[0].bars[0][0].text, "one");
  assert.equal(saved1.songs[0].sections[0].bars[0][0].chord, "Cmaj7");
  assert.equal(app.state.dirty, false);
  // Subsequent blur of stale lyInput does not double-push undo or re-dirty
  lyInput.blur();
  assert.equal(app.state.dirty, false);

  // Also verify stranded .ly-edit in grid mode flushes alongside chord draft on #saveBtn save()
  app.setLyMode("grid");
  app.context.showView("bars");
  app.context.openEditor(0, 0, 0);
  app.dom.get("edName").value = "Gmaj7";
  app.context.showView("lyrics");
  const wordBtn = app.dom.get("lyrics").querySelectorAll(".ly-text").find((b) => b.textContent === "three");
  wordBtn.dispatch("dblclick");
  const lyEdit = app.dom.get("lyrics").querySelector(".ly-edit");
  lyEdit.value = "moon";
  app.confirmQueue.push(false);
  app.dom.get("saveBtn").focus();
  assert.equal(app.confirmPrompts.length, 2);
  assert.equal(app.state.doc.songs[0].sections[0].bars[1][0].text, "three");

  app.dom.get("saveBtn").click();
  await new Promise((r) => setImmediate(r));
  assert.equal(app.confirmPrompts.length, 2);
  const postsAfter = app.apiCalls.filter((c) => c.path.startsWith("/api/song/") && c.opts?.method === "POST");
  assert.equal(postsAfter.length, 2);
  const saved2 = JSON.parse(postsAfter[1].opts.body);
  assert.equal(saved2.songs[0].sections[0].bars[1][0].text, "moon");
  assert.equal(saved2.songs[0].sections[0].bars[0][0].chord, "Gmaj7");
  assert.equal(app.state.dirty, false);
  lyEdit.blur();
  assert.equal(app.state.dirty, false);
});

test("Regression 4 (R2-Edge8): Cmd+S commits valid stranded .ly-line-edit, active .ly-line-edit, and chord draft without confirm()", async () => {
  const app = await createAppHarness({ lyMode: "text" });
  app.context.openEditor(0, 0, 0);
  app.dom.get("edName").value = "Cmaj7";

  app.context.showView("lyrics");
  const edits = app.dom.get("lyrics").querySelectorAll(".ly-line-edit");
  assert.equal(edits.length, 2);

  // Edit row 0, focus row 1 while declining confirmChordDraftDiscard() so row 0 stays stranded
  edits[0].focus();
  edits[0].value = "_one _two _three";
  app.confirmQueue.push(false);
  edits[1].focus();
  assert.equal(app.confirmPrompts.length, 1);
  assert.equal(app.state.doc.songs[0].sections[0].bars[0][0].text, "hel-");

  // Edit active row 1 and press Cmd+S -> commits both rows AND chord draft without prompting confirm()
  edits[1].value = "_four";
  app.cmdS(edits[1]);
  await new Promise((r) => setImmediate(r));
  assert.equal(app.confirmPrompts.length, 1);

  const posts = app.apiCalls.filter((c) => c.path.startsWith("/api/song/") && c.opts?.method === "POST");
  assert.equal(posts.length, 1);
  const savedDoc = JSON.parse(posts[0].opts.body);
  assert.equal(savedDoc.songs[0].sections[0].bars[0][0].text, "one");
  assert.equal(savedDoc.songs[0].sections[0].bars[0][1].text, "two");
  assert.equal(savedDoc.songs[0].sections[0].bars[1][0].text, "three");
  assert.equal(savedDoc.songs[0].sections[1].bars[0][0].text, "four");
  assert.equal(savedDoc.songs[0].sections[0].bars[0][0].chord, "Cmaj7");
  assert.equal(app.state.dirty, false);
});

test("Regression 5 (R2-Edge4): invalid stranded .ly-line-edit blocks Cmd+S from active valid row and keeps live error", async () => {
  const app = await createAppHarness({ lyMode: "text" });
  app.context.showView("lyrics");
  const edits = app.dom.get("lyrics").querySelectorAll(".ly-line-edit");
  const errs = app.dom.get("lyrics").querySelectorAll(".ly-line-err");
  assert.equal(edits.length, 2);

  // Blur row 0 with invalid markers -> displays .ly-line-err and stays in DOM
  edits[0].focus();
  edits[0].value = "invalid missing markers";
  edits[1].focus();
  assert.match(errs[0].textContent, /needs exactly 3 markers/);

  // Enter valid markers in row 1 and press Cmd+S -> must block with 0 POSTs and zero mutation
  edits[1].value = "_four";
  app.cmdS(edits[1]);
  await new Promise((r) => setImmediate(r));

  const posts = app.apiCalls.filter((c) => c.path.startsWith("/api/song/") && c.opts?.method === "POST");
  assert.equal(posts.length, 0);
  assert.equal(app.dom.get("saveStatus").style.color, "var(--bad)");
  assert.equal(app.state.dirty, false);
  assert.equal(app.state.doc.songs[0].sections[0].bars[0][0].text, "hel-");
  assert.equal(app.state.doc.songs[0].sections[1].bars[0][0].text, undefined);

  const liveEdits = app.dom.get("lyrics").querySelectorAll(".ly-line-edit");
  const liveErrs = app.dom.get("lyrics").querySelectorAll(".ly-line-err");
  assert.equal(liveEdits[0], edits[0]);
  assert.equal(liveEdits[0].value, "invalid missing markers");
  assert.match(liveErrs[0].textContent, /needs exactly 3 markers/);
  assert.equal(liveEdits[1].value, "_four");
});

test("Regression 6 (R2-Edge1 / R2-Edge5): valid stranded row + invalid stranded row keeps live error and blocks retry saves", async () => {
  const app = await createAppHarness({ lyMode: "text" });
  app.context.openEditor(0, 0, 0);
  app.dom.get("edName").value = "Cmaj7";

  app.context.showView("lyrics");
  const edits = app.dom.get("lyrics").querySelectorAll(".ly-line-edit");
  const errs = app.dom.get("lyrics").querySelectorAll(".ly-line-err");
  assert.equal(edits.length, 2);

  // Strand valid row 0 (decline confirm) and invalid row 1 (blur fails validation)
  edits[0].focus();
  edits[0].value = "_one _two _three";
  app.confirmQueue.push(false);
  edits[1].focus();
  edits[1].value = "invalid no markers";
  app.dom.get("saveBtn").focus();
  assert.equal(app.confirmPrompts.length, 1);
  assert.match(errs[1].textContent, /needs exactly 1 markers/);

  // 1st click on #saveBtn -> blocks in Phase 1 without confirm(), preserves live DOM & error text
  app.dom.get("saveBtn").click();
  await new Promise((r) => setImmediate(r));
  assert.equal(app.confirmPrompts.length, 1);
  assert.equal(app.apiCalls.filter((c) => c.opts?.method === "POST").length, 0);
  assert.equal(app.dom.get("saveStatus").style.color, "var(--bad)");
  assert.equal(app.state.dirty, false);
  assert.equal(app.state.doc.songs[0].sections[0].bars[0][0].text, "hel-");

  const liveEdits = app.dom.get("lyrics").querySelectorAll(".ly-line-edit");
  const liveErrs = app.dom.get("lyrics").querySelectorAll(".ly-line-err");
  assert.equal(liveEdits[0], edits[0]);
  assert.equal(liveEdits[0].value, "_one _two _three");
  assert.equal(liveEdits[1], edits[1]);
  assert.equal(liveEdits[1].value, "invalid no markers");
  assert.match(liveErrs[1].textContent, /needs exactly 1 markers/);

  // 2nd click on #saveBtn -> STILL blocks with 0 POSTs (not silently dropped on retry)
  app.dom.get("saveBtn").click();
  await new Promise((r) => setImmediate(r));
  assert.equal(app.confirmPrompts.length, 1);
  assert.equal(app.apiCalls.filter((c) => c.opts?.method === "POST").length, 0);
  assert.equal(app.dom.get("lyrics").querySelectorAll(".ly-line-edit")[1].value, "invalid no markers");
  assert.match(app.dom.get("lyrics").querySelectorAll(".ly-line-err")[1].textContent, /needs exactly 1 markers/);

  // Fixing row 1 and saving flushes both rows AND chord draft without confirm()
  edits[1].value = "_four";
  app.dom.get("saveBtn").click();
  await new Promise((r) => setImmediate(r));
  assert.equal(app.confirmPrompts.length, 1);
  const posts = app.apiCalls.filter((c) => c.path.startsWith("/api/song/") && c.opts?.method === "POST");
  assert.equal(posts.length, 1);
  const savedDoc = JSON.parse(posts[0].opts.body);
  assert.equal(savedDoc.songs[0].sections[0].bars[0][0].text, "one");
  assert.equal(savedDoc.songs[0].sections[0].bars[0][0].chord, "Cmaj7");
  assert.equal(savedDoc.songs[0].sections[1].bars[0][0].text, "four");
  assert.equal(app.state.dirty, false);
});

test("Regression 7: open chord draft + valid .ly-line-edit on Lyrics tab save() commits BOTH without confirm()", async () => {
  const app = await createAppHarness({ lyMode: "text" });
  app.context.openEditor(0, 0, 0);
  app.dom.get("edName").value = "Cmaj7";
  assert.equal(app.chordEditorHasDraft(), true);

  app.context.showView("lyrics");
  const lyInput = app.dom.get("lyrics").querySelector(".ly-line-edit");
  lyInput.focus();
  lyInput.value = "_one _two _three";

  await app.context.save();
  assert.equal(app.confirmPrompts.length, 0);
  const posts = app.apiCalls.filter((c) => c.path.startsWith("/api/song/") && c.opts?.method === "POST");
  assert.equal(posts.length, 1);
  const savedDoc = JSON.parse(posts[0].opts.body);
  assert.equal(savedDoc.songs[0].sections[0].bars[0][0].chord, "Cmaj7");
  assert.equal(savedDoc.songs[0].sections[0].bars[0][0].text, "one");
  assert.equal(savedDoc.songs[0].sections[0].bars[0][1].text, "two");
  assert.equal(savedDoc.songs[0].sections[0].bars[1][0].text, "three");
  assert.equal(app.state.dirty, false);
});

test("Regression 8: open chord draft + valid .ly-edit in Arrange mode save() commits BOTH without confirm()", async () => {
  const app = await createAppHarness({ lyMode: "grid" });
  app.context.openEditor(0, 0, 0);
  app.dom.get("edName").value = "Cmaj7";
  assert.equal(app.chordEditorHasDraft(), true);

  app.context.showView("lyrics");
  const wordBtn = app.dom.get("lyrics").querySelectorAll(".ly-text").find((b) => b.textContent === "hel-");
  wordBtn.dispatch("dblclick");
  const lyEdit = app.dom.get("lyrics").querySelector(".ly-edit");
  assert.ok(lyEdit);
  lyEdit.value = "hi-";

  await app.context.save();
  assert.equal(app.confirmPrompts.length, 0);
  const posts = app.apiCalls.filter((c) => c.path.startsWith("/api/song/") && c.opts?.method === "POST");
  assert.equal(posts.length, 1);
  const savedDoc = JSON.parse(posts[0].opts.body);
  assert.equal(savedDoc.songs[0].sections[0].bars[0][0].chord, "Cmaj7");
  assert.equal(savedDoc.songs[0].sections[0].bars[0][0].text, "hi-");
  assert.equal(app.state.dirty, false);
});

test("Regression 9: invalid chord draft (.fb-text) + valid .ly-line-edit blocks save() with #edErr/#saveStatus and zero confirm()/POST", async () => {
  const app = await createAppHarness({ lyMode: "text" });
  app.context.openEditor(0, 0, 0);
  const fbText = app.dom.get("edFb").querySelector(".fb-text");
  fbText.value = "x,3,2,0,1";
  fbText.dispatch("input");
  assert.equal(app.chordEditorHasDraft(), true);

  app.context.showView("lyrics");
  const lyInput = app.dom.get("lyrics").querySelector(".ly-line-edit");
  lyInput.focus();
  lyInput.value = "_one _two _three";

  const res = await app.context.save();
  assert.equal(res.blocked, true);
  assert.equal(app.confirmPrompts.length, 0);
  assert.equal(app.apiCalls.filter((c) => c.opts?.method === "POST").length, 0);
  assert.equal(app.state.activeView, "bars");
  assert.match(app.dom.get("edErr").textContent, /Invalid voicing/);
  assert.equal(app.dom.get("saveStatus").style.color, "var(--bad)");
  assert.match(app.dom.get("saveStatus").textContent, /fix or apply chord edits before saving/);

  // Fixing .fb-text afterwards and saving persists BOTH the lyric edit and the corrected voicing
  fbText.value = "x,3,2,0,1,3";
  fbText.dispatch("input");
  await app.context.save();
  assert.equal(app.confirmPrompts.length, 0);
  const posts = app.apiCalls.filter((c) => c.path.startsWith("/api/song/") && c.opts?.method === "POST");
  assert.equal(posts.length, 1);
  const savedDoc = JSON.parse(posts[0].opts.body);
  assert.equal(savedDoc.songs[0].sections[0].bars[0][0].text, "one");
  assert.equal(savedDoc.songs[0].sections[0].bars[0][0].voicing, "x,3,2,0,1,3");
});

test("Regression 10: isolated app_core.js + app_lyrics.js (without app_bars.js) prepareLyricEdit() does not throw ReferenceError", () => {
  // Part A: $("editor") returns null and confirmChordDraftDiscard is undefined
  const ctxNull = vm.createContext({
    window: { DocOps },
    document: { getElementById: () => null },
    localStorage: { getItem: () => null, setItem() {} },
  });
  for (const filename of ["app_core.js", "app_lyrics.js"]) {
    const source = readFileSync(join(__dirname, "../../scripts/qa_static", filename), "utf8");
    vm.runInContext(source, ctxNull, { filename });
  }
  vm.runInContext("state.sel = { si: 0, bi: 0, ei: 0 }", ctxNull);
  assert.equal(vm.runInContext("prepareLyricEdit()", ctxNull), true);
  assert.equal(vm.runInContext("state.sel", ctxNull), null);

  // Part B: #editor element present and .open set, confirmChordDraftDiscard still undefined
  const dom = createMockDom();
  const ctxDom = vm.createContext({
    window: { DocOps },
    document: dom.document,
    localStorage: { getItem: () => null, setItem() {} },
  });
  for (const filename of ["app_core.js", "app_lyrics.js"]) {
    const source = readFileSync(join(__dirname, "../../scripts/qa_static", filename), "utf8");
    vm.runInContext(source, ctxDom, { filename });
  }
  const editor = dom.get("editor");
  editor.classList.add("open");
  vm.runInContext("state.sel = { si: 0, bi: 0, ei: 0 }", ctxDom);
  assert.equal(vm.runInContext("prepareLyricEdit()", ctxDom), true);
  assert.equal(editor.classList.contains("open"), false);
  assert.equal(vm.runInContext("state.sel", ctxDom), null);
});

test("Regression 11: unedited #edText syncs after lyric flush while explicit #edText draft is preserved on save()", async () => {
  // Part A: #editor open without draft -> lyric edit on selected chord is NOT reverted by stale #edText
  const app1 = await createAppHarness({ lyMode: "text" });
  app1.context.openEditor(0, 0, 0);
  app1.context.showView("lyrics");
  const ly1 = app1.dom.get("lyrics").querySelector(".ly-line-edit");
  ly1.focus();
  ly1.value = "_one _two _three";
  await app1.context.save();
  assert.equal(app1.confirmPrompts.length, 0);
  const posts1 = app1.apiCalls.filter((c) => c.path.startsWith("/api/song/") && c.opts?.method === "POST");
  assert.equal(posts1.length, 1);
  assert.equal(JSON.parse(posts1[0].opts.body).songs[0].sections[0].bars[0][0].text, "one");

  // Part B: #editor has explicit #edText draft + #edName draft -> both #edText draft and other lyric edits persist
  const app2 = await createAppHarness({ lyMode: "text" });
  app2.context.openEditor(0, 0, 0);
  app2.dom.get("edName").value = "Cmaj7";
  app2.dom.get("edText").value = "custom";
  app2.context.showView("lyrics");
  const ly2 = app2.dom.get("lyrics").querySelector(".ly-line-edit");
  ly2.focus();
  ly2.value = "_hel- _two _three";
  await app2.context.save();
  assert.equal(app2.confirmPrompts.length, 0);
  const posts2 = app2.apiCalls.filter((c) => c.path.startsWith("/api/song/") && c.opts?.method === "POST");
  assert.equal(posts2.length, 1);
  const saved2 = JSON.parse(posts2[0].opts.body);
  assert.equal(saved2.songs[0].sections[0].bars[0][0].chord, "Cmaj7");
  assert.equal(saved2.songs[0].sections[0].bars[0][0].text, "custom");
  assert.equal(saved2.songs[0].sections[0].bars[0][1].text, "two");
});

test("Undo during an in-flight save cannot leave the reverted document marked clean", async () => {
  let release, fail = false;
  const base = { document: { status: "pending" }, songs: [{ title: "A", key: "C", sections: [{ bars: [[{ chord: "C" }]] }] }] };
  const app = await createAppHarness({ doc: base, apiHandler: async (path, opts) => {
    if (path === "/api/albums") return [{ album: "album-1", songs: [{ file: "01-a.json", status: "pending" }] }];
    if (opts?.method !== "POST") return structuredClone(base);
    await new Promise((done) => { release = done; });
    return fail ? { ok: false, error: "conflict" } : { ok: true, revision: "rev-2" };
  } });
  const settle = () => new Promise((done) => setImmediate(done));
  const edit = (name) => {
    app.context.openEditor(0, 0, 0);
    app.dom.get("edName").value = name;
    app.dom.get("edApply").click();
  };
  const chord = () => app.state.doc.songs[0].sections[0].bars[0][0].chord;
  const status = app.dom.get("saveStatus");

  edit("Dm");
  let saving = app.context.save();
  app.context.undo();
  assert.equal(chord(), "C");
  assert.equal(app.state.dirty, true); // The disk is about to hold Dm.
  release(); await saving; await settle();
  assert.equal(app.state.dirty, true);
  assert.equal(status.textContent, "Unsaved changes");
  assert.equal(JSON.parse(app.state.savedSnapshot).songs[0].sections[0].bars[0][0].chord, "Dm");
  app.context.redo(); // Back to exactly what was saved.
  assert.equal(app.state.dirty, false);

  edit("Em");
  saving = app.context.save();
  app.context.undo(); app.context.redo();
  release(); await saving; await settle();
  assert.equal(app.state.dirty, false);
  assert.equal(status.textContent, "✓ saved");

  fail = true;
  edit("F");
  saving = app.context.save();
  app.context.undo();
  release(); await saving; await settle();
  assert.match(status.textContent, /save failed: conflict/);
  assert.equal(app.state.dirty, true);
});

test("Save applies an open chord draft without approving it, and Apply & review still does", async () => {
  const app = await createAppHarness();
  const entry = () => app.state.doc.songs[0].sections[0].bars[0][0];
  app.context.openEditor(0, 0, 0);
  const text = app.dom.get("edFb").querySelector(".fb-text");
  text.value = "x,3,2,0,0,0"; // Typed, not committed.
  text.dispatch("input");
  await app.context.save();
  assert.equal(entry().voicing, "x,3,2,0,0,0");
  assert.equal(entry().chord_review, undefined);
  app.dom.get("edName").value = "Cmaj7";
  app.dom.get("edApply").click();
  assert.equal(entry().chord_review.status, "reviewed");
});

test("a Bars editor left open does not write old values back over a batch edit", async () => {
  const app = await createAppHarness();
  app.context.openEditor(0, 0, 0);
  app.state.doc.songs[0].sections[0].bars[0][0].chord = "Cmaj7";
  app.context.refreshOpenChordEditor();
  assert.equal(app.chordEditorHasDraft(), false);
  assert.equal(app.dom.get("edName").value, "Cmaj7");
});

for (const step of ["undo", "redo"]) {
  for (const trigger of ["toolbar", "shortcut"]) {
    test(`${step} by ${trigger} asks before dropping an open Bars draft`, async () => {
      const app = await createAppHarness({ dialog: true });
      const entry = () => app.state.doc.songs[0].sections[0].bars[0][0];
      const run = () => trigger === "toolbar" ? app.dom.get(`${step}Btn`).click() : app.cmdZ(step === "redo");
      const name = () => app.dom.get("edName");
      const dialog = app.dom.get("unsavedDialog");
      const [start, target] = step === "undo" ? ["Dm", "C"] : ["C", "Dm"];
      const prepare = () => {
        app.context.openEditor(0, 0, 0);
        name().value = "Dm";
        app.dom.get("edApplyOnly").click();
        if (step === "redo") app.context.undo();
        assert.equal(entry().chord, start);
        name().value = "F7";
      };

      prepare();
      run();
      assert.equal(dialog.open, true);
      app.dom.get("unsavedCancel").onclick();
      assert.equal(entry().chord, start);
      assert.equal(name().value, "F7");

      run();
      app.dom.get("unsavedDiscard").onclick();
      assert.equal(dialog.open, false);
      assert.equal(entry().chord, target); // The step ran exactly once.
      assert.equal(name().value, target);
      assert.equal(app.chordEditorHasDraft(), false);
      assert.equal(entry().chord_review, undefined);

      if (step === "undo") app.context.redo(); else app.context.undo();
      name().value = "INVALID_CHORD";
      run();
      await app.dom.get("unsavedApply").onclick();
      assert.equal(dialog.open, true); // An invalid draft is kept, not dropped.
      assert.equal(entry().chord, start);
      app.dom.get("unsavedCancel").onclick();
      name().value = "F7";
      run();
      await app.dom.get("unsavedApply").onclick();
      assert.equal(entry().chord, "F7"); // Applied, and the step was skipped.
      assert.equal(entry().chord_review, undefined);
      app.context.undo(); // No draft: no prompt.
      assert.equal(dialog.open, false);
      assert.equal(entry().chord, start);
    });
  }
}

test("undo from another view still guards a hidden Bars draft", async () => {
  const app = await createAppHarness({ dialog: true });
  app.context.openEditor(0, 0, 0);
  app.dom.get("edName").value = "Dm";
  app.dom.get("edApplyOnly").click();
  app.dom.get("edName").value = "F7";
  app.context.showView("preview");
  app.dom.get("undoBtn").click();
  assert.equal(app.dom.get("unsavedDialog").open, true);
  app.dom.get("unsavedCancel").onclick();
  assert.equal(app.dom.get("edName").value, "F7");
  assert.equal(app.state.doc.songs[0].sections[0].bars[0][0].chord, "Dm");
});

for (const step of ["undo", "redo"]) {
  // History with one step available in the tested direction, on the Lyrics tab.
  const lyricsWithHistory = async (lyMode) => {
    const app = await createAppHarness({ dialog: true, lyMode });
    app.context.openEditor(0, 0, 0);
    app.dom.get("edName").value = "Dm";
    app.dom.get("edApplyOnly").click();
    if (step === "redo") app.context.undo();
    app.context.showView("lyrics");
    const lyrics = app.dom.get("lyrics");
    const type = (value) => {
      if (lyMode === "grid" && !lyrics.querySelector(".ly-edit")) {
        lyrics.querySelectorAll(".ly-text").find((node) => node.textContent === "world").dispatch("dblclick");
      }
      const input = lyrics.querySelector(lyMode === "grid" ? ".ly-edit" : ".ly-line-edit");
      input.value = value;
      input.dispatch("input");
    };
    return {
      app, type,
      dialog: app.dom.get("unsavedDialog"),
      start: step === "undo" ? "Dm" : "C", target: step === "undo" ? "C" : "Dm",
      entry: (bi = 0) => app.state.doc.songs[0].sections[0].bars[bi][0],
      typed: () => lyrics.querySelector(lyMode === "grid" ? ".ly-edit" : ".ly-line-edit")?.value,
    };
  };

  for (const trigger of ["toolbar", "shortcut"]) {
    const run = (app) => trigger === "toolbar" ? app.dom.get(`${step}Btn`).click() : app.cmdZ(step === "redo");

    test(`${step} by ${trigger} keeps an invalid lyric draft until it is discarded`, async () => {
      const { app, type, dialog, start, target, entry, typed } = await lyricsWithHistory("text");
      type("missing markers");
      run(app);
      assert.equal(typed(), "missing markers");
      assert.equal(entry().chord, start);
      assert.equal(dialog.open, true);
      await app.dom.get("unsavedApply").onclick(); // Cannot be applied, so nothing moves.
      assert.equal(dialog.open, true);
      assert.match(app.dom.get("lyrics").querySelector(".ly-line-err").textContent, /needs exactly 3/);
      app.dom.get("unsavedCancel").onclick();
      assert.equal(typed(), "missing markers");
      assert.equal(entry().chord, start);
      run(app);
      app.dom.get("unsavedDiscard").onclick();
      assert.equal(entry().chord, target);
      assert.equal(typed(), "_hel_lo _world");
      assert.equal(app.context.hasLyricDrafts(), false);
    });

    for (const [lyMode, value] of [["text", "_hel_lo _earth"], ["grid", "earth"]]) {
      test(`${step} by ${trigger} can apply a valid ${lyMode} lyric draft instead`, async () => {
        const { app, type, dialog, start, entry } = await lyricsWithHistory(lyMode);
        type(value);
        run(app);
        assert.equal(dialog.open, true);
        await app.dom.get("unsavedApply").onclick();
        assert.equal(entry(1).text, "earth");
        assert.equal(entry().chord, start); // The step was skipped.
        assert.equal(app.context.hasLyricDrafts(), false);
        app.context.undo(); // The applied lyric is an ordinary, redoable change.
        assert.equal(entry(1).text, "world");
        app.context.redo();
        assert.equal(entry(1).text, "earth");
        assert.equal(dialog.open, false);
      });
    }

    test(`${step} by ${trigger} covers a hidden Bars draft together with a lyric draft`, async () => {
      const { app, type, dialog, start, target, entry, typed } = await lyricsWithHistory("text");
      const name = app.dom.get("edName");
      name.value = "F7";
      type("_hel_lo _earth");
      run(app);
      assert.match(app.dom.get("unsavedMessage").textContent, /chord.*lyric/);
      app.dom.get("unsavedCancel").onclick();
      assert.equal(app.dom.get("edName").value, "F7");
      assert.equal(typed(), "_hel_lo _earth");

      run(app);
      app.dom.get("unsavedDiscard").onclick();
      assert.equal(entry().chord, target);
      assert.equal(app.chordEditorHasDraft() || app.context.hasLyricDrafts(), false);

      if (step === "undo") app.context.redo(); else app.context.undo();
      app.dom.get("edName").value = "INVALID_CHORD";
      type("_hel_lo _earth");
      run(app);
      await app.dom.get("unsavedApply").onclick(); // Lyric applies, chord cannot.
      assert.equal(dialog.open, true);
      assert.equal(entry(1).text, "earth");
      assert.equal(entry().chord, start);
      app.dom.get("unsavedDiscard").onclick();
      assert.equal(entry(1).text, "earth"); // The step must not revert what was just applied.

      app.dom.get("edName").value = "F7";
      type("_hel_lo _moon");
      app.context[step](); // Redo is empty now; undo still has steps.
      if (step === "undo") {
        await app.dom.get("unsavedApply").onclick();
        assert.equal(entry(1).text, "moon");
        assert.equal(entry().chord, "F7");
        assert.equal(app.dom.get("lyrics").querySelector(".ly-chordline").children[0].textContent, "F7");
      }
      assert.equal(entry().chord_review, undefined);
    });
  }
}

test("a focused valid lyric commits when the toolbar takes focus, and stays recoverable", async () => {
  const app = await createAppHarness({ dialog: true, lyMode: "text" });
  app.context.showView("lyrics");
  const input = app.dom.get("lyrics").querySelector(".ly-line-edit");
  const text = () => app.state.doc.songs[0].sections[0].bars[1][0].text;
  input.focus();
  input.value = "_hel_lo _earth";
  input.dispatch("input");
  app.dom.get("undoBtn").focus(); // Clicking the button blurs the field first.
  assert.equal(text(), "earth");
  app.dom.get("undoBtn").click();
  assert.notEqual(app.dom.get("unsavedDialog").open, true);
  assert.equal(text(), "world");
  app.dom.get("redoBtn").click();
  assert.equal(text(), "earth");
});
