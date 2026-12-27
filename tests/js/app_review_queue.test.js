const { test, beforeEach, afterEach } = require("node:test");
const assert = require("node:assert/strict");
const { join } = require("node:path");
const FILE = require.resolve(join(__dirname, "../../scripts/qa_static/app_review_queue.js"));

const STORED = "x,5,7,5,6,x", PRINTED = "x,1,3,1,2,x";
const row = (id, extra = {}) => ({
  id, album: "a", file: "one.json", title: "One", song_index: 0, si: 0, bi: 0, ei: 0, status: "open",
  evidence: "scan", basis: "recorded_evidence", scan_checked: true, document_sha256: "h", crop_url: "/crop", ...extra,
});
const group = (id, extra = {}) => ({
  id, chord: "Dm7", voicing: STORED, printed: PRINTED, reasons: ["print_differs"], evidence: "scan", status: "open",
  statuses: { open: 2, deferred: 0, reviewed: 0 }, songs: 1, entries: 2, sample: row("s"), ...extra,
});
const page = (groups, extra = {}) => ({
  revision: "r1", next_cursor: null, groups, unreadable: [], scan: { songs: 1, checked: 1 },
  filtered: { groups: groups.length, entries: 2 }, counts: { total: 2, open: 2, deferred: 0, reviewed: 0, unscanned: 0 }, ...extra,
});

let Q, server, calls, changed, saved;
function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
beforeEach(() => {
  delete require.cache[FILE];
  Q = require(FILE);
  calls = []; changed = []; saved = 0;
  server = {
    groups: [group("g1"), group("g2", { chord: "F6" })], revision: "r1",
    decision: () => ({ files: [{ album: "a", file: "one.json" }], songs: 1, entries: 1, unchanged: 0 }),
    current: { ok: true, current: "reloaded" },
  };
  globalThis.state = { album: "a", file: "one.json", activeView: "queue", doc: { songs: [{}] }, dirty: false };
  state.savedSnapshot = JSON.stringify(state.doc);
  globalThis.window = { LibraryState: { changed: async (files) => { changed.push(files); return server.current; } } };
  globalThis.save = () => { saved += 1; };
  globalThis.api = async (path, options) => {
    const url = new URL(path, "http://qa"), params = Object.fromEntries(url.searchParams);
    calls.push({ path: url.pathname, params, body: options?.body && JSON.parse(options.body) });
    if (url.pathname === "/api/review/decisions") return server.decision();
    if (url.pathname === "/api/review/queue") return server.queue?.(params) || page(server.groups, { revision: server.revision });
    const found = server.groups.find((item) => url.pathname.endsWith(item.id));
    return server.group?.(params) || (found
      ? { ...found, revision: server.revision, next_cursor: null, occurrences: [row(`${found.id}-1`), row(`${found.id}-2`, { bi: 1 })] }
      : { error: "gone", code: "not_found" });
  };
});
afterEach(() => { for (const name of ["state", "window", "save", "api", "currentSongHasEdits", "confirmDiscard", "loadSong", "showView", "document", "esc", "Shell", "ChordDiagram", "Event", "albums", "fillSongs", "jumpToEntry", "toggleChordReview", "$", "ResizeObserver"]) delete globalThis[name]; });

const posts = () => calls.filter((call) => call.path === "/api/review/decisions");

test("opening a case selects nothing and a decision without a selection sends nothing", async () => {
  await Q.load();
  assert.equal(Q._state.groupId, "g1");
  assert.equal(Q._state.selected.size, 0);
  assert.deepEqual(calls[0].params, { status: "open", album: "a", file: "one.json", limit: "100" });
  assert.equal(calls[1].params.revision, "r1");
  for (const decision of ["confirm", "defer", "reopen"]) assert.equal(await Q.decide(decision), false);
  assert.equal(await Q.usePrinted(), false);
  assert.equal(posts().length, 0);
  assert.match(Q._state.message, /Select chords first/);
});

test("a decision sends only the chosen ids in the same scope, then refreshes with nothing selected", async () => {
  await Q.load();
  Q.toggle("g1-2");
  assert.equal(await Q.decide("confirm"), true);
  const [post] = posts();
  assert.deepEqual(post.body, { group_id: "g1", revision: "r1", decision: "confirm", selected: ["g1-2"] });
  assert.deepEqual(post.params, { status: "open", album: "a", file: "one.json" });
  assert.deepEqual(changed, [[{ album: "a", file: "one.json" }]]);
  assert.equal(calls.filter((call) => call.path === "/api/review/queue").length, 2);
  assert.equal(Q._state.selected.size, 0);
  assert.match(Q._state.message, /Approved 1 chord in 1 song/);
});

test("busy covers the write, the library refresh and the queue reload, and blocks a second submit", async () => {
  await Q.load();
  Q.toggle("g1-1");
  const write = deferred(), refresh = deferred(), reload = deferred();
  server.decision = () => write.promise;
  window.LibraryState.changed = () => refresh.promise;
  server.queue = () => reload.promise;
  const first = Q.decide("confirm");
  assert.equal(Q.busy(), true, "set synchronously");
  assert.equal(await Q.decide("confirm"), false);
  Q.toggle("g1-2");
  assert.deepEqual([...Q._state.selected], ["g1-1"], "the selection is fixed while saving");
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  write.resolve({ files: [], songs: 1, entries: 1, unchanged: 0 }); await settle();
  assert.equal(Q.busy(), true);
  refresh.resolve(server.current); await settle();
  assert.equal(Q.busy(), true);
  reload.resolve(page(server.groups)); await first;
  assert.equal(Q.busy(), false);
  assert.equal(posts().length, 1);
});

test("a stale decision writes nothing, names the song, refreshes and keeps the correction", async () => {
  await Q.load();
  Q.startEdit({ chord: "Dm9" });
  Q.toggle("g1-1");
  server.decision = () => ({ error: "These chords changed.", code: "stale_revision", stale: [{ album: "a", file: "one.json" }] });
  server.revision = "r2";
  assert.equal(await Q.sendCorrection(), false);
  assert.deepEqual(posts()[0].body.chord, "Dm9");
  assert.equal("voicing" in posts()[0].body, false, "only what changed is sent");
  assert.match(Q._state.message, /Nothing was saved.*Changed: one/);
  assert.equal(Q._state.data.revision, "r2");
  assert.equal(Q._state.selected.size, 0);
  assert.equal(Q.hasDraft(), true);
  assert.equal(Q.busy(), false);
});

test("a refused correction keeps both the draft and the selection for another try", async () => {
  await Q.load();
  Q.startEdit({ chord: "C" });
  Q.toggle("g1-1");
  server.decision = () => ({ error: "chord name does not match target voicing: C", code: "conflict", stale: [] });
  assert.equal(await Q.sendCorrection(), false);
  assert.deepEqual([...Q._state.selected], ["g1-1"]);
  assert.equal(Q.hasDraft(), true);
  assert.deepEqual(changed, []);
  server.decision = () => ({ files: [], songs: 1, entries: 1, unchanged: 0 });
  assert.equal(await Q.sendCorrection(), true);
  assert.equal(Q.hasDraft(), false);
});

test("a lost reply is never reported as saved or as failed", async () => {
  await Q.load();
  Q.toggle("g1-1");
  server.decision = () => { throw new Error("network"); };
  assert.equal(await Q.decide("defer"), false);
  assert.match(Q._state.message, /did not confirm.*History/);
  assert.deepEqual(changed, [undefined], "unknown scope refreshes the open song too");
  assert.equal(Q.busy(), false);
});

test("a protected open song is reported after a stored decision", async () => {
  await Q.load();
  Q.toggle("g1-1");
  server.current = { ok: false, current: "conflict" };
  assert.equal(await Q.decide("confirm"), true);
  assert.match(Q._state.message, /unsaved edits that were kept/);
  assert.equal(Q._state.kind, "error");
});

test("local song edits are settled before writing, never saved silently", async () => {
  await Q.load();
  Q.toggle("g1-1");
  let resume;
  globalThis.currentSongHasEdits = () => true;
  globalThis.confirmDiscard = (next) => { resume = next; return false; };
  assert.equal(await Q.decide("confirm"), false);
  assert.equal(posts().length, 0);
  assert.equal(saved, 0);
  globalThis.currentSongHasEdits = () => false;
  await resume();
  assert.equal(posts().length, 0, "the reviewer chooses again after the refresh");
  assert.equal(Q._state.selected.size, 0);
});

test("entering with unsaved edits waits for the choice, and Discard rereads the song", async () => {
  state.activeView = "bars";
  let resume;
  const shown = [], loaded = [];
  globalThis.showView = (view) => { shown.push(view); return true; };
  globalThis.loadSong = async (options) => { loaded.push(options); state.savedSnapshot = JSON.stringify(state.doc); };
  globalThis.currentSongHasEdits = () => true;
  globalThis.confirmDiscard = (next) => { resume = next; return false; };
  assert.equal(Q.open(), false);
  assert.deepEqual(shown, [], "Cancel leaves everything as it was");
  state.doc.songs[0].note = "discarded";
  await resume();
  assert.equal(loaded.length, 1);
  assert.deepEqual(shown, ["queue"]);
  assert.equal(saved, 0);
});

test("history changes reload an idle queue and drop its selection", async () => {
  await Q.load();
  Q.toggle("g1-1");
  Q.historyChanged();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(calls.filter((call) => call.path === "/api/review/queue").length, 2);
  assert.equal(Q._state.selected.size, 0);
  state.activeView = "bars";
  Q.historyChanged();
  assert.equal(Q._state.stale, true, "a hidden queue reloads when it is next shown");
});

test("a slow reply for an old scope is ignored", async () => {
  const slow = deferred();
  server.queue = (params) => params.file ? slow.promise : page([group("wide")]);
  server.groups = [group("wide")];
  const first = Q.load();
  Q.setScope("library");
  await new Promise((resolve) => setImmediate(resolve));
  slow.resolve(page([group("old")]));
  await first;
  assert.deepEqual(Q._state.groups.map((item) => item.id), ["wide"]);
});

test("search reads every page before it reports matches", async () => {
  server.groups = [group("g1"), group("g2"), group("g3", { chord: "F6" })];
  server.queue = (params) => params.cursor
    ? page([server.groups[2]], { filtered: { groups: 3, entries: 6 } })
    : page(server.groups.slice(0, 2), { next_cursor: "next", filtered: { groups: 3, entries: 6 } });
  Q._state.query = "f6";
  await Q.load();
  assert.equal(Q._state.groupId, "g3");
  assert.equal(calls.filter((call) => call.params.cursor === "next").length, 1);
  assert.equal(Q._state.cursor, null);
});

test("stale pages refresh once instead of looping", async () => {
  server.group = () => ({ error: "changed", code: "stale_revision" });
  await Q.load();
  assert.equal(calls.filter((call) => call.path === "/api/review/queue").length, 2);
  assert.equal(Q._state.detailError, "changed");
});

test("counts, labels and warnings describe exactly what a decision will change", () => {
  const rows = [row("1"), row("2", { status: "reviewed" }), row("3", { status: "deferred", evidence: "printed_only", scan_checked: false, basis: null })];
  assert.deepEqual(["confirm", "defer", "reopen", "correct"].map((name) => Q.affected(name, rows)), [2, 2, 2, 3]);
  assert.equal(Q.actionLabel("confirm", 2, group("g")), "Keep stored on 2 chords");
  assert.equal(Q.actionLabel("confirm", 1, group("g", { reasons: [] })), "Approve 1 chord");
  assert.equal(Q.actionLabel("printed", 0, group("g")), "Use printed", "nothing selected, no count claimed");
  assert.match(Q.selectionWarnings(group("g"), rows).join(" "), /1 of 3 selected has no scan crop/);
  assert.match(Q.selectionWarnings(group("g", { voicing: null }), [rows[0]]).join(" "), /no stored fingering/);
  assert.match(Q.selectionWarnings(group("g"), [row("4", { basis: "legacy_editorial_fallback" })]).join(" "), /not confirm/);
  const inferred = row("5", { basis: "legacy_unique_alignment" });
  assert.match(Q.evidenceText(inferred), /^Inferred/);
  assert.match(Q.selectionWarnings(group("g"), [rows[0], inferred]).join(" "), /1 of 2 selected is inferred/);
  assert.deepEqual(Q.selectionWarnings(group("g"), [rows[0]]), []);
  assert.deepEqual(Q.selectionWarnings(group("g"), []), []);
  assert.equal(Q.evidenceText(rows[2]), "Scan not checked");
  assert.equal(Q.evidenceText({ ...rows[2], scan_checked: true }), "No match on the scan");
  assert.match(Q.scanText({ scan: { songs: 9, checked: 1 } }, "library"), /checked for 1 of 9 songs/);
  assert.match(Q.scanText({ scan: { songs: 1, checked: 0 } }, "song"), /not been checked/);
});

test("shortcuts need a selection, ignore key repeat and leave typing alone", async () => {
  await Q.load();
  const press = (key, extra = {}, typing = false) => Q.onKey({ key, preventDefault() {}, target: {}, ...extra }, typing);
  press("r"); press("a");
  assert.equal(posts().length, 0);
  press("x", {}, true);
  assert.equal(Q._state.selected.size, 0);
  press("x");
  assert.deepEqual([...Q._state.selected], ["g1-1"]);
  press("r", { repeat: true });
  assert.equal(posts().length, 0);
  press("r");
  assert.equal(posts().length, 1);
  while (Q.busy()) await new Promise((resolve) => setImmediate(resolve));
  press("s", { metaKey: true });
  assert.equal(saved, 0, "Command-S writes nothing when the song has no edits");
});

// Just enough page for the painting code: elements appear when asked for.
function page_() {
  const nodes = new Map();
  const node = () => ({
    dataset: {}, style: {}, innerHTML: "", textContent: "", value: "", hidden: false, clientWidth: 1200, handlers: {},
    classList: { toggle() {} }, setAttribute() {}, removeAttribute() {}, focus() {}, scrollIntoView() {},
    addEventListener(name, run) { this.handlers[name] = run; }, dispatchEvent(event) { this.handlers[event.type]?.(event); },
    querySelector: () => null, querySelectorAll: () => [],
  });
  const get = (id) => nodes.get(id) || nodes.set(id, node()).get(id);
  globalThis.document = { body: node(), activeElement: null, getElementById: get, querySelectorAll: () => [], addEventListener() {} };
  globalThis.esc = String;
  globalThis.Event = class { constructor(type) { this.type = type; } };
  globalThis.Shell = { comparisonText: () => "" };
  globalThis.ChordDiagram = { svg: () => "", differences: () => [] };
  // Same contract as fretboard.js: text may be invalid or not yet committed.
  window.Fretboard = (container) => {
    let voicing = Array(6).fill("x");
    const text = { ...node(), value: voicing.join(",") };
    container.querySelector = () => text;
    const error = () => text.value.split(",").length === 6 ? "" : "need exactly 6 values";
    return {
      set(next) { voicing = next.slice(); text.value = voicing.join(","); }, get: () => voicing.slice(), getError: error,
      hasUncommittedText: () => Boolean(error()) || text.value !== voicing.join(","),
    };
  };
  return { get, text: () => get("rqFretboard").querySelector() };
}

test("clicking a checkbox selects and deselects, although focusing the row repaints it", async () => {
  const dom = page_();
  const boxes = ["g1-1", "g1-2"].map((id) => ({ checked: false, dataset: { rqSelect: id } }));
  dom.get("rqSheet").querySelectorAll = () => boxes.map((box) => ({
    dataset: { rqRow: box.dataset.rqSelect }, classList: { toggle() {} }, scrollIntoView() {},
    querySelector: (name) => name === "input" ? box : { setAttribute() {}, removeAttribute() {}, focus() {} },
  }));
  await Q.load();
  const click = (box) => { box.checked = !box.checked; Q.onChange({ target: box }); };
  click(boxes[1]);
  assert.deepEqual([...Q._state.selected], ["g1-2"]);
  Q.selectRows(Q._state.rows);
  click(boxes[0]);
  assert.deepEqual([...Q._state.selected], ["g1-2"]);
  assert.deepEqual(boxes.map((box) => box.checked), [false, true]);
});

test("the correction form is inert while saving, and a newer edit is never dropped", async () => {
  const dom = page_();
  await Q.load();
  Q.startEdit();
  dom.get("rqName").value = "Dm9";
  Q.toggle("g1-1");
  const write = deferred();
  server.decision = () => write.promise;
  const sending = Q.sendCorrection();
  assert.equal(dom.get("rqEdit").inert, true);
  assert.equal(dom.get("rqSearch").disabled, true);
  assert.equal(Q.fillName(0), false);
  dom.get("rqName").value = "Dm11"; // Whatever still gets through must survive.
  write.resolve({ files: [], songs: 1, entries: 1, unchanged: 0 });
  assert.equal(await sending, true);
  assert.equal(posts()[0].body.chord, "Dm9");
  assert.equal([...Q._drafts.values()][0].chord, "Dm11");
  assert.equal(dom.get("rqEdit").inert, false);
});

test("a refused correction reopens the same form for editing", async () => {
  const dom = page_();
  await Q.load();
  Q.startEdit();
  dom.get("rqName").value = "C";
  Q.toggle("g1-1");
  server.decision = () => ({ error: "no", code: "conflict", stale: [] });
  await Q.sendCorrection();
  assert.equal(dom.get("rqEdit").inert, false);
  assert.equal(dom.get("rqName").value, "C");
});

for (const typed of ["x,5,7", ""]) {
  test(`unfinished fingering text ${JSON.stringify(typed)} survives case switches and refreshes`, async () => {
    const dom = page_();
    await Q.load();
    Q.startEdit();
    dom.text().value = typed;
    await Q.openCase("g2");
    assert.equal(Q.hasDraft(), true);
    await Q.openCase("g1");
    assert.equal(dom.text().value, typed);
    Q.historyChanged();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(dom.text().value, typed);
    Q.toggle("g1-1");
    assert.equal(Q.sendCorrection(), false, "still invalid after remounting");
    assert.match(Q._state.message, /need exactly 6 values/);
    assert.equal(posts().length, 0);
    dom.text().value = "x,5,7,5,6,5";
    assert.equal(await Q.sendCorrection(), true);
    assert.equal(posts()[0].body.voicing, "x,5,7,5,6,5");
  });
}

function songPage() {
  const seen = { jumps: [], loads: [], shown: [] };
  const fields = { albumSel: {}, songSel: {} };
  globalThis.$ = (id) => fields[id];
  globalThis.fillSongs = () => {};
  globalThis.albums = [{ album: "a", songs: [{ file: "one.json" }, { file: "two.json" }] }];
  globalThis.jumpToEntry = (coords) => { seen.jumps.push(coords); state.activeView = "bars"; };
  globalThis.showView = (view) => { seen.shown.push(view); state.activeView = view; return true; };
  seen.revision = "h";
  globalThis.loadSong = async (options) => {
    seen.loads.push(options);
    if (seen.wait) await seen.wait;
    state.album = fields.albumSel.value ?? state.album;
    state.file = fields.songSel.value ?? state.file;
    state.songRevision = seen.revision;
    state.activeView = options.view;
  };
  return seen;
}
const queueLoads = () => calls.filter((call) => call.path === "/api/review/queue").length;

test("opening a chord jumps at once only in the exact revision", async () => {
  await Q.load();
  const seen = songPage();
  state.songRevision = "h";
  assert.equal(await Q.openInSong(row("1", { bi: 3 })), true);
  assert.deepEqual(seen.jumps, [{ si: 0, bi: 3, ei: 0 }]);
  assert.equal(seen.loads.length, 0);
});

test("an outdated open song is reread before its chord is opened", async () => {
  await Q.load();
  const seen = songPage();
  state.songRevision = "older";
  assert.equal(await Q.openInSong(row("1")), true);
  assert.deepEqual(seen.loads, [{ view: "queue" }]);
  assert.equal(seen.jumps.length, 1);
});

for (const file of ["one.json", "two.json"]) {
  test(`a changed ${file} is not opened at old coordinates; the queue refreshes instead`, async () => {
    await Q.load();
    Q.toggle("g1-1");
    const seen = songPage();
    state.songRevision = "older";
    seen.revision = "newer";
    assert.equal(await Q.openInSong(row("1", { file })), false);
    assert.deepEqual(seen.jumps, []);
    assert.equal(state.activeView, "queue");
    assert.equal(queueLoads(), 2);
    assert.equal(Q._state.selected.size, 0);
    assert.match(Q._state.message, /choose the chord again/);
  });
}

test("a missing song is not loaded", async () => {
  await Q.load();
  const seen = songPage();
  assert.equal(await Q.openInSong(row("1", { file: "gone.json" })), false);
  assert.deepEqual([seen.loads, seen.jumps], [[], []]);
  assert.equal(queueLoads(), 2);
});

test("leaving Review while the song loads cancels the jump and keeps the chosen view", async () => {
  await Q.load();
  const seen = songPage(), gate = deferred();
  seen.wait = gate.promise;
  const opening = Q.openInSong(row("1", { file: "two.json" }));
  Q.leave("harmony");
  gate.resolve();
  assert.equal(await opening, false);
  assert.deepEqual(seen.jumps, []);
  assert.deepEqual(seen.shown, ["harmony"]);
});

// The real undo code, with the queue's shortcuts on top of it.
function withUndo() {
  const vm = require("node:vm"), { readFileSync } = require("node:fs");
  const nodes = new Map(), body = { dataset: {} };
  const node = (id) => nodes.get(id) || nodes.set(id, { disabled: false, style: {}, classList: { toggle() {} } }).get(id);
  const context = vm.createContext({ document: { getElementById: node, body }, window: {} });
  vm.runInContext(readFileSync(join(__dirname, "../../scripts/qa_static/app_core.js"), "utf8") + "\nrerenderAll = () => {};", context);
  const run = (code) => vm.runInContext(code, context);
  run(`state.activeView = "queue"; state.doc = { songs: [{}] }; state.savedSnapshot = JSON.stringify(state.doc);`);
  for (const name of ["hasUnsavedUndo", "hasUnsavedRedo", "forgetUnsavedRedo", "undo", "redo"]) globalThis[name] = context[name];
  let batches = 0;
  window.HistoryUI = { undoLatest: () => { batches += 1; } };
  const press = (key, extra = {}, typing = false) => {
    let prevented = false;
    Q.onKey({ key, metaKey: true, target: {}, preventDefault() { prevented = true; }, ...extra }, typing);
    return prevented;
  };
  return {
    run, press, body, node, batches: () => batches, note: () => run("state.doc.songs[0].note"),
    edit: (text) => run(`pushUndo(); state.doc.songs[0].note = ${JSON.stringify(text)}; markDirty();`),
    save: () => run("state.savedSnapshot = JSON.stringify(state.doc); state.dirty = false; syncHistoryButtons();"),
    shown: () => [body.dataset.songHistory, !node("undoBtn").disabled, !node("redoBtn").disabled],
    end() { for (const name of ["hasUnsavedUndo", "hasUnsavedRedo", "forgetUnsavedRedo", "undo", "redo"]) delete globalThis[name]; },
  };
}

test("undo in the queue reverts the unsaved note first, then falls back to saved decisions", () => {
  const h = withUndo();
  try {
    h.press("z");
    assert.equal(h.batches(), 1);
    h.edit("first");
    assert.deepEqual(h.shown(), ["yes", true, false]);
    assert.equal(h.press("z"), true);
    assert.equal(h.note(), undefined);
    assert.equal(h.batches(), 1);
    assert.deepEqual(h.shown(), ["yes", false, true], "redo stays offered after undo");
    h.press("z", { shiftKey: true });
    assert.equal(h.note(), "first");
    h.press("z"); h.press("y");
    assert.equal(h.note(), "first");
    h.press("z"); h.press("z");
    assert.equal(h.batches(), 2, "nothing unsaved is left");
  } finally { h.end(); }
});

test("saved edits still on the undo stack are never mistaken for the recent one", () => {
  const h = withUndo();
  try {
    h.edit("saved"); h.save();
    assert.deepEqual(h.shown(), ["no", false, false]);
    h.press("z");
    assert.equal(h.batches(), 1);
    assert.equal(h.note(), "saved");
    h.edit("recent");
    h.press("z");
    assert.equal(h.note(), "saved");
    h.press("z", { shiftKey: true }); // Redo, then the file changes on disk.
    h.run("state.savedSnapshot = null");
    h.press("z"); h.press("z");
    assert.equal(h.note(), "saved", "a disk conflict does not open older saved edits to undo");
    assert.equal(h.batches(), 2);
  } finally { h.end(); }
});

test("typing keeps native undo, and a redo from Chart is not offered in the queue", () => {
  const h = withUndo();
  try {
    h.edit("typed");
    assert.equal(h.press("z", {}, true), false, "the browser handles it");
    assert.equal(h.note(), "typed");
    h.press("z");
    h.run("forgetUnsavedRedo()");
    assert.deepEqual(h.shown(), ["no", false, false]);
    h.press("z", { shiftKey: true });
    assert.equal(h.note(), undefined);
    h.run('state.activeView = "bars"; syncHistoryButtons()');
    assert.deepEqual(h.shown(), ["yes", false, true], "Chart can still redo it");
  } finally { h.end(); }
});

// ---- hidden cases, song titles, other arrangements, interrupted changes

// A narrow pane shows either the list or the case, as the stylesheet does.
function narrowPage() {
  const dom = page_(), view = { wide: true };
  dom.get("rqCase").getClientRects = () => view.wide || Q._state.caseOpen ? [{}] : [];
  view.narrow = () => { view.wide = false; dom.get("reviewQueue").clientWidth = 390; };
  view.press = (key, extra = {}) => Q.onKey({ key, preventDefault() {}, target: {}, ...extra }, false);
  return Object.assign(view, dom);
}

test("with only the case list showing, no shortcut selects, edits or decides", async () => {
  const view = narrowPage();
  view.narrow();
  await Q.load();
  assert.equal(Q._state.groupId, "g1", "a case is loaded behind the list");
  for (const key of ["x", "a", "r", "s", "e", "1", "l"]) view.press(key);
  view.press("X", { shiftKey: true }); view.press("R", { shiftKey: true });
  Q.toggle("g1-1");
  Q.selectRows(Q._state.rows);
  assert.equal(Q._state.selected.size, 0);
  assert.equal(Q._drafts.size, 0);
  assert.equal(await Q.decide("confirm"), false);
  assert.equal(posts().length, 0);
  assert.match(Q._state.message, /Open a case first/);
  await Q.openCase("g1", { reveal: true });
  view.press("x"); view.press("r");
  assert.equal(posts().length, 1, "an opened case works as usual");
  while (Q.busy()) await new Promise((resolve) => setImmediate(resolve));
});

test("going back to the list or leaving Review drops the selection", async () => {
  const view = narrowPage();
  view.narrow();
  await Q.load();
  await Q.openCase("g1", { reveal: true });
  view.press("x");
  assert.equal(Q._state.selected.size, 1);
  Q.closeCase();
  assert.equal(Q._state.selected.size, 0);
  view.press("r");
  assert.equal(posts().length, 0);
  await Q.openCase("g1", { reveal: true });
  view.press("x");
  Q.leave("bars");
  assert.equal(Q._state.selected.size, 0);
});

test("a pane that narrows over the case drops its selection, a wide one keeps it", async () => {
  let resized;
  globalThis.ResizeObserver = class { constructor(run) { resized = run; } observe() {} };
  const view = narrowPage();
  Q.show();
  while (Q._state.loading || !Q._state.rows.length) await new Promise((resolve) => setImmediate(resolve));
  view.press("x");
  resized();
  assert.equal(Q._state.selected.size, 1, "still beside the list");
  view.narrow();
  resized();
  assert.equal(Q._state.selected.size, 1, "the open case stays on screen");
  Q._state.caseOpen = false;
  resized();
  assert.equal(Q._state.selected.size, 0);
});

test("desktop keeps its selection while the song list slides over it", async () => {
  const view = narrowPage();
  await Q.load();
  view.press("x");
  Shell.drawerOpen = true;
  view.press("r"); view.press("x");
  assert.equal(posts().length, 0, "the song list covers the case");
  assert.equal(Q._state.selected.size, 1);
  Shell.drawerOpen = false;
  view.press("r");
  assert.equal(posts().length, 1);
  while (Q.busy()) await new Promise((resolve) => setImmediate(resolve));
});

test("search finds a group by any of its songs", () => {
  const both = group("g", { titles: ["Alpha Tune", "Beta Song"], sample: row("s", { title: "Alpha Tune" }) });
  const find = (query, item = both) => Q.filterGroups([item], query, "").length;
  assert.equal(find("beta"), 1);
  assert.equal(find("dm7 beta song"), 1);
  assert.equal(find("alpha"), 1);
  assert.equal(find("alpha song"), 0, "words from two different songs are not one match");
  assert.equal(find("gamma"), 0);
  for (const titles of [undefined, []]) assert.equal(find("alpha", { ...both, titles }), 1, "falls back to the sample");
});

test("a chord in a later arrangement explains why it cannot be opened", async () => {
  const dom = page_();
  server.group = () => ({ ...group("g1"), revision: "r1", next_cursor: null, occurrences: [row("g1-1", { song_index: 1 })] });
  await Q.load();
  assert.doesNotMatch(dom.get("rqContext").innerHTML, /data-rq-open/);
  assert.match(dom.get("rqContext").innerHTML, /arrangement 2 of its file/);
  const seen = songPage();
  state.songRevision = "h";
  for (const view of ["bars", "chordReview"]) assert.equal(await Q.openInSong(row("1", { song_index: 1 }), view), false);
  assert.deepEqual([seen.jumps, seen.loads, seen.shown], [[], [], []]);
  assert.match(Q._state.message, /cannot be opened there/);
  server.group = null;
  await Q.load();
  assert.match(dom.get("rqContext").innerHTML, /data-rq-open="bars".*data-rq-open="chordReview"/);
});

test("an interrupted change is reported honestly and pauses decisions until it is recovered", async () => {
  const dom = page_();
  await Q.load();
  Q.startEdit({ chord: "Dm9" });
  Q.toggle("g1-1");
  server.decision = () => ({ error: "Batch is incomplete.", code: "recovery_pending", stale: [] });
  assert.equal(await Q.sendCorrection(), false);
  assert.equal(Q._state.message, "This decision was not confirmed. Batch is incomplete.");
  assert.doesNotMatch(Q._state.message, /Nothing was saved/);
  assert.deepEqual(changed, [undefined], "the open song may be one of them");
  assert.equal(Q._state.selected.size, 0);
  assert.equal(Q.hasDraft(), true);
  assert.match(dom.get("rqNotes").innerHTML, /Decisions are paused.*Check again/);

  Q.toggle("g1-1");
  assert.equal(dom.get("rqApply").disabled, true);
  assert.equal(await Q.sendCorrection(), false);
  assert.equal(posts().length, 1, "no retry reaches the server");

  const normal = globalThis.api;
  let history;
  globalThis.api = (path, options) => path.startsWith("/api/review/history") ? Promise.resolve(history) : normal(path, options);
  const still = async (reply, message) => {
    history = reply;
    assert.equal(await Q.checkRecovery(), false, JSON.stringify(reply));
    assert.equal(Q._state.paused, true);
    assert.match(Q._state.message, message);
  };
  // The open change can be older than the listed ones, or not listed at all.
  await still({ batches: [], recovery_pending: true }, /still has a change that needs recovery/);
  await still({ batches: [{ state: "applied" }], truncated: true, recovery_pending: true }, /still has a change/);
  for (const state of ["prepared", "undoing", "something_new"]) await still({ batches: [{ state }] }, /still has a change/);
  for (const state of ["rollback_failed", "undo_rollback_failed"])
    await still({ batches: [{ state: "applied" }, { state }] }, /repaired by hand.*will not fix it/);
  await still({ recovery_pending: false }, /Could not check/);
  history = { error: "unavailable" };
  assert.equal(await Q.checkRecovery(), false);
  assert.equal(Q._state.paused, true, "an unknown answer keeps the pause");
  history = { batches: ["applied", "undone", "rolled_back", "unreadable"].map((state) => ({ state })) };
  assert.equal(await Q.checkRecovery(), true);
  assert.doesNotMatch(dom.get("rqNotes").innerHTML, /paused/);
  server.decision = () => ({ files: [], songs: 1, entries: 1, unchanged: 0 });
  Q.toggle("g1-1");
  assert.equal(await Q.sendCorrection(), true);
  assert.equal(posts().length, 2);
});

test("a change the server fully reversed is not described as partly saved", async () => {
  page_();
  await Q.load();
  const reversed = "A change failed while saving. Its edits were reversed in every song, but that could not be recorded.";
  server.decision = () => ({ error: reversed, code: "recovery_pending" });
  Q.toggle("g1-1");
  await Q.decide("confirm");
  assert.equal(Q._state.message, `This decision was not confirmed. ${reversed}`);
  assert.equal(Q._state.paused, true);
});

test("nothing can be chosen, edited or decided under the open song list, and the selection survives it", async () => {
  const view = narrowPage();
  await Q.load();
  view.press("x");
  Shell.drawerOpen = true;
  for (const key of ["j", "ArrowDown", "l", "x", "e", "a", "r", "s"]) view.press(key);
  for (const decision of ["confirm", "defer", "reopen"]) assert.equal(await Q.decide(decision), false);
  await Q.usePrinted();
  assert.equal(Q._state.message, "Close the song list first.");
  Q.toggle("g1-2"); Q.selectRows([]); Q.startEdit();
  assert.equal(posts().length, 0);
  assert.equal(Q._drafts.size, 0);
  assert.equal(Q._state.groupId, "g1");
  assert.deepEqual([...Q._state.selected], ["g1-1"]);
  Shell.drawerOpen = false;
  assert.equal(await Q.decide("defer"), true);
  assert.deepEqual(posts()[0].body.selected, ["g1-1"]);
});

test("a decision is refused once Review is no longer showing", async () => {
  await Q.load();
  Q.toggle("g1-1");
  state.activeView = "bars";
  assert.equal(await Q.decide("confirm"), false);
  assert.equal(posts().length, 0);
});

// ---- names that match the fingering

const SHAPE = "3,x,2,4,4,x"; // G E B D#
function namingStub(method = "suggestShapeNames") {
  const same = (voicing) => voicing.join(",") === SHAPE;
  return {
    [method]: (voicing) => same(voicing)
      ? [{ name: "Gwrong", raw: "" }, { name: "Em(maj7)/G", raw: "" }, { name: "EmM7/G", raw: "" }] : [{ name: "Dm7", raw: "" }],
    nameMatchesVoicing: (name, voicing) => same(voicing) ? /^Em(\(maj7\)|M7)\/G$/.test(name) : name === "Dm7",
    pcNotes: (voicing) => same(voicing) ? ["G", "E", "B", "D#"] : ["D", "C", "F", "A"],
  };
}
async function mismatched(method) {
  const dom = page_();
  window.ChordNaming = namingStub(method);
  server.groups = [group("g1", { chord: "EM7/G", voicing: STORED, printed: SHAPE }), group("g2")];
  await Q.load();
  Q.toggle("g1-1");
  assert.equal(await Q.usePrinted(), false);
  const names = () => [...dom.get("rqNames").innerHTML.matchAll(/">([^<]+) <kbd>(\d)/g)].map((m) => `${m[2]} ${m[1]}`);
  const type = (text) => { dom.text().value = text; dom.text().dispatchEvent(new Event("input")); };
  return { dom, names, type, fit: () => dom.get("rqFit").textContent };
}

for (const method of ["suggestShapeNames", "suggestNames"]) {
  test(`a refused name offers the names its fingering spells (${method})`, async () => {
    const { dom, names, fit } = await mismatched(method);
    assert.deepEqual(names(), ["1 Em(maj7)/G", "2 EmM7/G"], "one that would be refused is left out");
    assert.equal(dom.get("rqNamesBox").hidden, false);
    assert.match(fit(), /^EM7\/G does not fit this fingering.*It sounds G, E, B, D#, with G in the bass\. Pick a matching name/);
    assert.match(Q._state.message, /EM7\/G does not fit the printed fingering\. Pick a matching name/);
  });
}

test("picking a name clears the complaint, saves nothing and keeps the selection and print", async () => {
  const { dom, fit } = await mismatched();
  Q.onKey({ key: "1", preventDefault() {}, target: {} }, false);
  assert.equal(dom.get("rqName").value, "Em(maj7)/G");
  assert.equal(Q._state.message, "");
  assert.match(fit(), /fits this fingering\. It is saved only when you press Correct/);
  assert.equal(posts().length, 0);
  assert.deepEqual([...Q._state.selected], ["g1-1"]);
  assert.equal(Q._state.detail.printed, SHAPE);
  assert.equal(await Q.sendCorrection(), true);
  assert.deepEqual([posts()[0].body.chord, posts()[0].body.voicing], ["Em(maj7)/G", SHAPE]);
});

test("suggestions follow the fingering text and disappear while it is unfinished", async () => {
  const { dom, names, type, fit } = await mismatched();
  type("3,x,2");
  assert.deepEqual(names(), []);
  assert.equal(dom.get("rqNamesBox").hidden, true);
  assert.match(fit(), /Finish the fingering/);
  assert.equal(Q.fillName(0), false);
  assert.equal(dom.get("rqName").value, "EM7/G");
  assert.equal(Q.sendCorrection(), false);
  assert.match(Q._state.message, /need exactly 6 values/);
  type(STORED);
  assert.deepEqual(names(), ["1 Dm7"]);
  assert.equal(Q._state.message, "", "the old fingering error is gone");
  type(SHAPE);
  assert.equal(names().length, 2);
});

test("a server refusal clears on the next edit, other messages stay", async () => {
  const { dom } = await mismatched();
  Q.fillName(0);
  server.decision = () => ({ error: "chord name does not match", code: "conflict", stale: [] });
  await Q.sendCorrection();
  assert.match(Q._state.message, /Nothing was saved/);
  Q.fillName(1);
  assert.equal(Q._state.message, "");
  Q._state.message = "Songs changed, so the queue was refreshed.";
  dom.get("rqName").dispatchEvent(new Event("input"));
  assert.match(Q._state.message, /refreshed/);
});

test("a fingering with no known name says so", async () => {
  const { dom, names, fit } = await mismatched();
  window.ChordNaming.suggestShapeNames = () => [];
  dom.get("rqName").dispatchEvent(new Event("input"));
  assert.deepEqual(names(), []);
  assert.match(fit(), /No matching name was found/);
});

test("leaving the fingering field does not replace the name being clicked", async () => {
  const { dom, type } = await mismatched();
  type(STORED);
  const list = dom.get("rqNames"), markup = list.innerHTML;
  let writes = 0;
  Object.defineProperty(list, "innerHTML", { get: () => markup, set() { writes += 1; } });
  dom.get("rqName").dispatchEvent(new Event("input"));
  dom.text().dispatchEvent(new Event("input"));
  Q.fillName(0);
  assert.equal(writes, 0);
});

test("the bass named in a mismatch is the lowest sounding note, not the lowest string", async () => {
  const crossed = "12,0,2,2,1,0", asked = [];
  const { dom, type, fit } = await mismatched();
  Object.assign(window.ChordNaming, {
    nameMatchesVoicing: () => false,
    pcNotes: () => ["E", "A", "C"], // String order.
    shapeNotes: (voicing) => { asked.push(voicing); return ["A", "E", "C"]; },
  });
  type(crossed);
  assert.match(fit(), /It sounds A, E, C, with A in the bass\./);
  assert.deepEqual(asked.at(-1), [12, 0, 2, 2, 1, 0]);
  delete window.ChordNaming.shapeNotes;
  dom.get("rqName").dispatchEvent(new Event("input"));
  assert.match(fit(), /with E in the bass/, "older stubs still work");
});

test("a slash name goes stale when the fingering's bass changes: not green, not sent", async () => {
  const OVER_E = "0,3,2,0,1,0", ROOT = "x,3,2,0,1,0";
  const dom = page_(), overE = (voicing) => voicing[0] === 0;
  window.ChordNaming = {
    suggestShapeNames: (voicing) => overE(voicing) ? [{ name: "C/E" }] : [{ name: "C/E" }, { name: "C" }],
    nameMatchesVoicing: (name) => /^C(\/E)?$/.test(name) ? true : name === "Odd" ? null : false, // Notes only, as the server does.
    shapeBassMatches: (name, voicing) => !name.endsWith("/E") || overE(voicing),
    shapeNotes: (voicing) => overE(voicing) ? ["E", "C", "G"] : ["C", "E", "G"],
  };
  server.groups = [group("g1", { chord: "C", voicing: STORED, printed: null, reasons: [] }), group("g2")];
  await Q.load();
  Q.toggle("g1-1");
  Q.startEdit();
  const type = (text) => { dom.text().value = text; dom.text().dispatchEvent(new Event("input")); };
  type(OVER_E);
  Q.fillName(0);
  assert.equal(dom.get("rqName").value, "C/E");
  assert.equal(dom.get("rqFit").dataset.kind, "ok");

  type(ROOT);
  assert.equal(dom.get("rqFit").dataset.kind, "error");
  assert.match(dom.get("rqFit").textContent, /C\/E does not fit.*with C in the bass/);
  assert.doesNotMatch(dom.get("rqNames").innerHTML, /C\/E/);
  assert.equal(await Q.sendCorrection(), false);
  assert.match(Q._state.message, /Nothing was sent\. C\/E names a different bass note/);
  assert.equal(posts().length, 0);
  assert.deepEqual([...Q._state.selected], ["g1-1"]);

  Q.fillName(0);
  assert.equal(dom.get("rqName").value, "C");
  assert.equal(Q._state.message, "");
  assert.equal(await Q.sendCorrection(), true);
  assert.deepEqual([posts()[0].body.chord, posts()[0].body.voicing], [undefined, ROOT]);
});

test("the bass guard judges the stored half of a correction, and leaves other cases to the server", async () => {
  window.ChordNaming = {
    suggestShapeNames: () => [], nameMatchesVoicing: () => false,
    shapeBassMatches: (name) => name === "Odd" ? null : !name.includes("/"),
  };
  server.groups = [group("g1", { chord: "C/E" }), group("g2")];
  await Q.load();
  Q.toggle("g1-1");
  assert.equal(await Q.decide("correct", { voicing: PRINTED }), false, "only the fingering changes");
  assert.equal(posts().length, 0);
  assert.equal(await Q.decide("correct", { chord: "Odd" }), true, "an unknown name is not blocked here");
  Q.toggle("g1-1");
  assert.equal(await Q.decide("correct", { chord: "F" }), true, "nor an ordinary mismatch");
  Q.toggle("g1-1");
  assert.equal(await Q.decide("confirm"), true, "nor approving what is stored");
  delete window.ChordNaming.shapeBassMatches;
  Q.toggle("g1-1");
  assert.equal(await Q.decide("correct", { voicing: PRINTED }), true, "older stubs still work");
});
