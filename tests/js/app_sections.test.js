const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const root = path.join(__dirname, "../../scripts/qa_static");
const source = fs.readFileSync(path.join(root, "app_sections.js"), "utf8");
const html = fs.readFileSync(path.join(root, "index.html"), "utf8");

class Element {
  constructor(tag = "div") {
    this.tag = tag; this.children = []; this.attributes = {}; this.dataset = {}; this.listeners = {};
    this.hidden = false; this.disabled = false; this.textContent = ""; this.value = ""; this.open = false;
    const classes = new Set();
    this.classList = { contains: (name) => classes.has(name),
      toggle: (name, on) => { if (on) classes.add(name); else classes.delete(name); } };
  }
  appendChild(child) { this.children.push(child); return child; }
  replaceChildren(...children) { this.children = children; }
  after(node) { this.next = node; }
  setAttribute(name, value) { this.attributes[name] = String(value); }
  removeAttribute(name) { delete this.attributes[name]; }
  addEventListener(type, handler) { this.listeners[type] = handler; }
  fire(type) { this.listeners[type]?.({}); }
  focus() { this.focused = true; }
  showModal() { this.open = true; }
  close() { this.open = false; this.fire("close"); }
  get text() { return [this.textContent, ...this.children.map((child) => child.text)].filter(Boolean).join("\n"); }
}

const chart = () => ({ title: "Synthetic", sections: [
  { label: null, bars: [[{ chord: "C", text: "la" }], [{ chord: "F", text: "tris-" }, { chord: "G", text: "te" }],
    [{ chord: "Am" }], [{ chord: "%" }]] },
  { label: "Ponte", bars: [[{ chord: "Dm" }], [{ chord: "E7" }]] },
] });
const suggestions = () => [
  { si: 0, bi: 2, label: "Chorus", reason: "Repeats later" },
  { si: 0, bi: 0, label: "Intro", reason: "No lyrics" },
];

// A stand-in for the engine: names or splits, latest position first.
function splitAt(song, proposals) {
  for (const { si, bi, label } of [...proposals].reverse()) {
    const section = song.sections[si];
    if (bi === 0) section.label = label;
    else song.sections.splice(si + 1, 0, { label, bars: section.bars.splice(bi) });
  }
  return true;
}

function harness({ found = suggestions(), engine = {}, draftOk = true } = {}) {
  const elements = {}, calls = [], documentListeners = {};
  for (const id of ["detectSections", "songStructure", "sectionsDialog", "sectionsList", "sectionsIntro", "sectionsMessage",
    "sectionsAll", "sectionsApply", "sectionsRetry", "sectionsCancel", "sectionsTitle"]) elements[id] = new Element();
  const state = { doc: { songs: [chart()] }, album: "a", file: "f.json", sel: null, dirty: false };
  const undoStack = [];
  const song = () => state.doc.songs[0];
  const context = vm.createContext({
    state, song, $: (id) => elements[id],
    document: { createElement: (tag) => new Element(tag),
      addEventListener: (type, handler) => { documentListeners[type] = handler; },
      removeEventListener: (type) => { delete documentListeners[type]; } },
    window: { SectionDetection: { detect: () => found, apply: splitAt, ...engine } },
    confirmChordDraftDiscard: (resume) => { calls.push("draft"); context.resume = resume; return draftOk; },
    flushBlurCommittedInputs: () => { calls.push("flush"); return true; },
    selectedEntryForStructuralEdit: () => state.sel && song().sections[state.sel.si].bars[state.sel.bi][state.sel.ei],
    coordsForEntryIdentity: (entry) => {
      for (const [si, section] of song().sections.entries()) for (const [bi, bar] of section.bars.entries())
        if (bar.includes(entry)) return { si, bi, ei: bar.indexOf(entry) };
      return null;
    },
    pushUndo: () => { calls.push("undo"); undoStack.push(JSON.stringify(state.doc)); },
    afterStructuralEdit: (selection) => { calls.push("render"); state.sel = selection; state.dirty = true; },
    showUndoToast: (text) => calls.push(text),
  });
  vm.runInContext(source, context);
  documentListeners.DOMContentLoaded();
  const click = (id) => elements[id].fire("click");
  const rows = () => elements.sectionsList.children.map((item) =>
    ({ check: item.children[0], place: item.children[1], input: item.children[2], text: item.text }));
  return { elements, state, song, calls, undoStack, documentListeners, click, rows,
    resume: () => context.resume(), engine: context.window.SectionDetection };
}

test("Detect sections sits beside Edit bars, and the engine loads before the view", () => {
  const app = harness();
  assert.equal(app.elements.songStructure.next, app.elements.detectSections);
  const order = ["section_detection.js", "app_bars.js", "app_song.js", "app_sections.js", '"app.js'].map((name) => html.indexOf(name));
  assert.deepEqual(order, [...order].sort((a, b) => a - b));
  assert.ok(order.every((at) => at > 0));
  assert.match(html, /<dialog id="sectionsDialog"[^>]*aria-labelledby="sectionsTitle"/);
});

test("suggestions show their place, evidence and context without changing the song", () => {
  const app = harness();
  const before = JSON.stringify(app.state.doc);
  app.click("detectSections");
  assert.equal(app.elements.sectionsDialog.open, true);
  const [intro, chorus] = app.rows();
  assert.equal(intro.place.textContent, "Section 1, bar 1");
  assert.match(intro.text, /Why: No lyrics\nC \| F G \| Am \| %\nla triste\nNames this section\./);
  assert.equal(chorus.place.textContent, "Section 1, bar 3");
  assert.match(chorus.text, /Starts a new section here\./);
  assert.equal(chorus.input.value, "Chorus");
  app.click("sectionsCancel");
  assert.equal(JSON.stringify(app.state.doc), before);
  assert.equal(app.undoStack.length, 0);
  assert.equal(app.documentListeners.keydown, undefined);
});

test("only the chosen suggestions are applied, relabelled, as one undo with the selection kept", () => {
  const app = harness();
  app.state.sel = { si: 0, bi: 3, ei: 0 };
  app.click("detectSections");
  const [intro, chorus] = app.rows();
  intro.check.checked = false;
  intro.check.fire("change");
  assert.equal(intro.input.disabled, true);
  assert.equal(app.elements.sectionsApply.textContent, "Apply 1");
  chorus.input.value = "  Refrão ";
  app.click("sectionsApply");
  assert.deepEqual(app.song().sections.map((section) => [section.label, section.bars.length]),
    [[null, 2], ["Refrão", 2], ["Ponte", 2]]);
  assert.equal(app.undoStack.length, 1);
  assert.equal(JSON.parse(app.undoStack[0]).songs[0].sections.length, 2);
  assert.deepEqual({ ...app.state.sel }, { si: 1, bi: 1, ei: 0 });
  assert.equal(app.elements.sectionsDialog.open, false);
  assert.deepEqual(app.calls, ["draft", "flush", "undo", "render", "Applied 1 section"]);
});

test("a song that changed behind the dialog is refused until detection runs again", () => {
  const app = harness();
  app.click("detectSections");
  app.song().sections[0].bars.shift();
  app.click("sectionsApply");
  assert.match(app.elements.sectionsMessage.textContent, /song changed/);
  assert.equal(app.elements.sectionsRetry.hidden, false);
  assert.equal(app.undoStack.length, 0);
  app.click("sectionsRetry");
  assert.equal(app.elements.sectionsMessage.textContent, "");
  app.state.doc = { songs: [chart()] };
  app.click("sectionsApply");
  assert.equal(app.undoStack.length, 0, "another document is never edited");
});

test("a blank name or an engine refusal leaves the song and undo history alone", () => {
  const app = harness({ engine: { apply: () => false } });
  app.click("detectSections");
  const before = JSON.stringify(app.state.doc);
  app.rows()[0].input.value = " ";
  app.click("sectionsApply");
  assert.equal(app.rows()[0].input.attributes["aria-invalid"], "true");
  assert.equal(app.rows()[0].input.focused, true);
  app.rows()[0].input.value = "Intro";
  app.click("sectionsApply");
  assert.match(app.elements.sectionsMessage.textContent, /could not be applied/);
  assert.equal(JSON.stringify(app.state.doc), before);
  assert.equal(app.undoStack.length, 0);
  assert.equal(app.elements.sectionsDialog.open, true);
});

test("named sections are never renamed and unusable suggestions are dropped", () => {
  const app = harness({ found: [
    { si: 1, bi: 0, label: "Bridge" }, { si: 1, bi: 1, label: "Outro", reason: "Last bars" },
    { si: 1, bi: 1, label: "Copy" }, { si: 5, bi: 0, label: "X" }, { si: 0, bi: 1.5, label: "X" }, null,
  ] });
  app.click("detectSections");
  assert.equal(app.rows().length, 1);
  assert.match(app.rows()[0].text, /Section 2 “Ponte”, bar 2[\s\S]*“Ponte” keeps its name/);
  app.click("sectionsApply");
  assert.deepEqual(app.song().sections.map((section) => section.label), [null, "Ponte", "Outro"]);
});

test("no suggestions and a failing engine each get a plain explanation", () => {
  const none = harness({ found: [] });
  none.click("detectSections");
  assert.match(none.elements.sectionsIntro.textContent, /No new sections found/);
  assert.equal(none.elements.sectionsApply.hidden, true);
  assert.equal(none.elements.sectionsCancel.textContent, "Close");
  const broken = harness({ engine: { detect: () => { throw new Error("fixture"); } } });
  broken.click("detectSections");
  assert.match(broken.elements.sectionsMessage.textContent, /Could not look for sections: fixture/);
});

test("an unapplied chord edit is settled first, and nothing opens without a song", () => {
  const app = harness({ draftOk: false });
  app.click("detectSections");
  assert.equal(app.elements.sectionsDialog.open, false);
  assert.deepEqual(app.calls, ["draft"]);
  app.state.doc = null;
  app.click("detectSections");
  assert.deepEqual(app.calls, ["draft"]);
});

test("chart shortcuts are held back while the dialog is open", () => {
  const app = harness();
  app.click("detectSections");
  let stopped = 0, prevented = 0;
  const press = (key, metaKey) => app.documentListeners.keydown({ key, metaKey,
    stopPropagation: () => { stopped += 1; }, preventDefault: () => { prevented += 1; } });
  press("z", true);
  press("s", true);
  assert.deepEqual([stopped, prevented], [2, 1]);
});

test("the real engine's suggestions can be corrected to any wording and applied", () => {
  const engine = require(path.join(root, "section_detection.js"));
  const app = harness({ engine });
  const bars = (chords, words) => chords.map((chord, i) => [words ? { chord, text: words[i] } : { chord }]);
  const verse = ["G", "E7", "Am", "D7", "Bm", "Em", "A7", "D"];
  const sung = (word) => verse.map((_, i) => `${word}${i} so bre`);
  app.state.doc = { songs: [{ sections: [{ label: null, bars: [
    ...bars(["C", "F", "G", "C"]), ...bars(verse, sung("mar")), ...bars(["C", "F", "G", "Am"]), ...bars(verse, sung("sol")),
  ] }] }] };
  const entries = app.song().sections[0].bars.flat();
  app.click("detectSections");
  const found = app.rows();
  assert.ok(found.length >= 2, "the engine suggests something for this chart");
  found.forEach((row, index) => { row.input.value = `Parte ${index + 1}`; });
  app.click("sectionsApply");
  assert.equal(app.elements.sectionsMessage.textContent, "");
  assert.deepEqual(app.song().sections.map((section) => section.label).filter(Boolean),
    found.map((_, index) => `Parte ${index + 1}`));
  const after = app.song().sections.flatMap((section) => section.bars.flat());
  assert.ok(after.length === entries.length && after.every((entry, i) => entry === entries[i]), "every chord is kept, in order");
  assert.equal(app.undoStack.length, 1);
});
