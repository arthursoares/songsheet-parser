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
afterEach(() => { for (const name of ["state", "window", "save", "api", "currentSongHasEdits", "confirmDiscard", "loadSong", "showView", "document", "esc", "Shell", "ChordDiagram", "Event", "albums", "fillSongs", "jumpToEntry", "toggleChordReview", "$"]) delete globalThis[name]; });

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
