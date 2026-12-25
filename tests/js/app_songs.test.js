// Async save-state regressions for the QA app.
// Run with: node --test tests/js/
const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");

const SongsUI = require("../../scripts/qa_static/app_songs.js");

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

test("save is single-flight and preserves edits made while the request is pending", async () => {
  const pending = deferred();
  const doc = {
    document: { title: "Album", status: "in_progress" },
    songs: [{ sections: [{ bars: [[{ chord: "C" }]] }] }],
  };
  const elements = {
    saveBtn: { disabled: false },
    saveStatus: { textContent: "", style: {} },
  };
  global.state = { doc, album: "album", file: "song.json", dirty: true, activeView: "bars" };
  global.albums = [];
  global.$ = (id) => elements[id];
  let requests = 0;
  let submitted;
  global.api = async (_path, options) => {
    requests += 1;
    submitted = options.body;
    return pending.promise;
  };
  let scanSaved;
  global.syncSavedScanDocument = (snapshot, unchanged) => { scanSaved = { snapshot, unchanged }; };

  const first = SongsUI.save();
  const overlapping = SongsUI.save();
  assert.equal(first, overlapping);
  assert.equal(requests, 1);
  assert.equal(elements.saveBtn.disabled, true);

  doc.songs[0].sections[0].bars[0][0].chord = "Dm";
  pending.resolve({ ok: true });
  await first;

  assert.equal(JSON.parse(submitted).songs[0].sections[0].bars[0][0].chord, "C");
  assert.equal(global.state.doc.songs[0].sections[0].bars[0][0].chord, "Dm");
  assert.equal(scanSaved.snapshot.songs[0].sections[0].bars[0][0].chord, "C");
  assert.equal(scanSaved.unchanged, false);
  assert.equal(global.state.dirty, true);
  assert.equal(elements.saveStatus.textContent, "Unsaved changes");
  assert.equal(elements.saveStatus.style.color, "var(--warn)");
  assert.equal(elements.saveBtn.disabled, false);

  for (const name of ["state", "albums", "$", "api", "syncSavedScanDocument"]) delete global[name];
});

test("markDirty reports unsaved changes immediately and advances the edit version", () => {
  const saveStatus = { textContent: "✓ saved", style: { color: "var(--ok)" } };
  const context = vm.createContext({
    document: { getElementById: (id) => id === "saveStatus" ? saveStatus : null },
    window: {},
  });
  const source = fs.readFileSync(
    require.resolve("../../scripts/qa_static/app_core.js"), "utf8");
  vm.runInContext(source, context);
  vm.runInContext("markDirty(); markDirty();", context);

  assert.equal(vm.runInContext("state.dirty", context), true);
  assert.equal(vm.runInContext("state.editVersion", context), 2);
  assert.equal(saveStatus.textContent, "Unsaved changes");
  assert.equal(saveStatus.style.color, "var(--warn)");
});

function installLoadHarness() {
  const rows = [];
  const elements = {
    albumSel: { value: "album" },
    songSel: { value: "first.json" },
    saveStatus: { textContent: "", style: {} },
    pages: { innerHTML: "stale pages" },
    bars: { innerHTML: "stale bars" },
    editor: { classList: { remove() {} } },
    statusSel: { value: "" },
    keySel: { value: "" },
    albumProgress: { textContent: "" },
    currentSongTitle: { textContent: "stale title" },
    songsList: {
      innerHTML: "",
      appendChild(row) { rows.push(row); },
    },
  };
  const storage = {};
  global.localStorage = {
    getItem: (key) => storage[key] || null,
    setItem: (key, value) => { storage[key] = value; },
  };
  global.document = {
    createElement: (tagName) => ({
      tagName,
      className: "",
      attributes: {},
      setAttribute(name, value) { this.attributes[name] = value; },
      addEventListener() {},
      innerHTML: "",
    }),
  };
  global.state = {
    album: null, file: null, doc: { songs: [{ title: "stale" }] }, sel: null,
    dictSel: new Set(), dictEdit: null, dictMergeOpen: false,
    activeView: "bars", dirty: false, flags: [], songSearch: "", songFilter: "all",
  };
  global.albums = [{
    album: "album",
    songs: [
      { file: "first.json", status: "pending" },
      { file: "second.json", status: "done" },
    ],
  }];
  global.undoStack = [];
  global.redoStack = [];
  global.$ = (id) => elements[id];
  global.esc = (value) => String(value);
  global.STATUS_LABEL = { pending: "○ pending", done: "✓ done" };
  global.song = () => global.state.doc.songs[0];
  global.songKey = () => "";
  global.syncNote = () => {};
  global.renderProvenance = () => {};
  global.renderPages = () => {};
  global.renderBars = () => {};
  global.showView = (view) => { global.state.activeView = view; };
  global.window = { ChordNaming: { setKeyTonic() {} } };
  global.updateChordReviewEntryPoint = () => {};
  return { elements, rows, storage };
}

function removeLoadHarness() {
  for (const name of [
    "localStorage", "document", "state", "albums", "undoStack", "redoStack", "$",
    "esc", "STATUS_LABEL", "song", "songKey", "syncNote", "renderProvenance",
    "renderPages", "renderBars", "showView", "window", "updateChordReviewEntryPoint",
    "api",
  ]) delete global[name];
}

test("an older song fetch cannot replace a newer selection", async () => {
  const { elements, storage } = installLoadHarness();
  const first = deferred();
  const second = deferred();
  global.api = (path) => path.endsWith("first.json") ? first.promise : second.promise;

  const firstLoad = SongsUI.loadSong();
  assert.equal(global.state.doc, null);
  assert.match(elements.bars.innerHTML, /Loading song/);
  assert.equal(elements.currentSongTitle.textContent, "");

  elements.songSel.value = "second.json";
  const secondLoad = SongsUI.loadSong();
  const secondDoc = { document: { status: "done" }, songs: [{ title: "Second" }] };
  second.resolve(secondDoc);
  await secondLoad;
  first.resolve({ document: { status: "pending" }, songs: [{ title: "First" }] });
  await firstLoad;

  assert.equal(global.state.doc, secondDoc);
  assert.equal(global.state.album, "album");
  assert.equal(global.state.file, "second.json");
  assert.equal(elements.currentSongTitle.textContent, "Second");
  assert.equal(JSON.parse(storage.qaLastSongByAlbum).album, "second.json");
  removeLoadHarness();
});

test("a rejected song load leaves no stale editable document", async () => {
  const { elements } = installLoadHarness();
  global.api = async () => { throw new Error("offline"); };

  await SongsUI.loadSong();

  assert.equal(global.state.doc, null);
  assert.equal(global.state.dirty, false);
  assert.match(elements.bars.innerHTML, /Could not load/);
  assert.equal(elements.currentSongTitle.textContent, "");
  removeLoadHarness();
});

test("song rows are native buttons with an accessible current state", () => {
  const { rows } = installLoadHarness();
  global.state.file = "second.json";

  SongsUI.renderSongList();

  assert.equal(rows.length, 2);
  assert.equal(rows[0].tagName, "button");
  assert.equal(rows[0].type, "button");
  assert.equal(rows[0].attributes["aria-current"], "false");
  assert.match(rows[0].attributes["aria-label"], /first, pending/);
  assert.equal(rows[1].attributes["aria-current"], "true");
  assert.match(rows[1].attributes["aria-label"], /second, done/);
  removeLoadHarness();
});

test("sidebar searches readable names, filters print differences, counts statuses, and reveals selection", () => {
  const { elements, rows } = installLoadHarness();
  const filters = ["all", "pending", "in_progress", "done", "diffs"].map((filter) => ({ dataset: { filter } }));
  elements.songsFilter = { querySelectorAll: () => filters };
  elements.songSearchClear = { hidden: true };
  global.albums[0].songs = [
    { file: "05-desafinado.json", status: "pending", audited: true, print_diffs: 49 },
    { file: "06-chega-de-saudade.json", status: "done", audited: true, print_diffs: 0 },
  ];
  let scrolled = 0;
  const createElement = global.document.createElement;
  global.document.createElement = (tag) => ({ ...createElement(tag), scrollIntoView: () => { scrolled++; } });
  global.state.file = "05-desafinado.json";
  global.state.songFilter = "diffs";
  SongsUI.renderSongList();
  assert.equal(rows.length, 1);
  assert.match(rows[0].innerHTML, />desafinado</);
  assert.match(rows[0].innerHTML, /49 diffs/);
  assert.equal(scrolled, 1);
  assert.deepEqual(filters.map((filter) => filter.textContent), ["All 2", "○ 1", "◐ 0", "✓ 1", "Diffs 1"]);

  rows.length = 0;
  global.state.songFilter = "all";
  global.state.songSearch = "chega de saudade";
  SongsUI.renderSongList();
  assert.equal(rows.length, 1);
  assert.match(rows[0].innerHTML, /CV ✓/);
  assert.equal(elements.songSearchClear.hidden, false);
  rows.length = 0;
  global.state.songSearch = "05-desafinado.json";
  SongsUI.renderSongList();
  assert.equal(rows.length, 1);
  removeLoadHarness();
});

test("history buttons track undo, redo, and empty-document states", () => {
  const elements = { undoBtn: {}, redoBtn: {} };
  const context = vm.createContext({ document: { getElementById: (id) => elements[id] }, window: {} });
  vm.runInContext(fs.readFileSync(require.resolve("../../scripts/qa_static/app_core.js"), "utf8"), context);
  vm.runInContext("syncHistoryButtons()", context);
  assert.equal(elements.undoBtn.disabled, true);
  assert.equal(elements.redoBtn.disabled, true);
  vm.runInContext("state.doc = {songs: []}; pushUndo()", context);
  assert.equal(elements.undoBtn.disabled, false);
  assert.equal(elements.redoBtn.disabled, true);
  vm.runInContext("undoStack = []; redoStack = [{}]; syncHistoryButtons()", context);
  assert.equal(elements.undoBtn.disabled, true);
  assert.equal(elements.redoBtn.disabled, false);
  vm.runInContext("state.doc = null; syncHistoryButtons()", context);
  assert.equal(elements.redoBtn.disabled, true);
});

test("fillSongs restores the last successfully loaded song for an album", () => {
  const { elements, storage } = installLoadHarness();
  storage.qaLastSongByAlbum = JSON.stringify({ album: "second.json" });

  SongsUI.fillSongs();

  assert.equal(elements.songSel.value, "second.json");
  removeLoadHarness();
});

test("completion of a previous-song save does not dirty the newly loaded song", async () => {
  const pending = deferred();
  const submitted = {
    document: { title: "Old", status: "done" },
    songs: [{ sections: [] }],
  };
  const current = { document: { title: "New" }, songs: [{ sections: [] }] };
  const elements = {
    saveBtn: { disabled: false },
    saveStatus: { textContent: "saving…", style: { color: "old" } },
  };
  global.state = {
    doc: submitted,
    album: "album-a",
    file: "old.json",
    dirty: true,
    activeView: "bars",
  };
  global.albums = [
    { album: "album-a", songs: [{ file: "old.json", status: "pending" }] },
    { album: "album-b", songs: [{ file: "new.json", status: "in_progress" }] },
  ];
  global.$ = (id) => elements[id];
  global.api = async () => pending.promise;

  const saving = SongsUI.save();
  global.state.doc = current;
  global.state.album = "album-b";
  global.state.file = "new.json";
  global.state.dirty = false;
  elements.saveStatus.textContent = ""; // loadSong clears the previous request's message
  elements.saveStatus.style.color = "new-song-color";
  pending.resolve({ ok: true });
  await saving;

  assert.equal(global.state.doc, current);
  assert.equal(global.state.dirty, false);
  assert.equal(elements.saveStatus.textContent, "");
  assert.equal(elements.saveStatus.style.color, "new-song-color");
  assert.equal(global.albums[0].songs[0].status, "done");
  assert.equal(global.albums[1].songs[0].status, "in_progress");
  for (const name of ["state", "albums", "$", "api"]) delete global[name];
});

test("completion of a save leaves a new empty state clean", async () => {
  const pending = deferred();
  const submitted = { document: { title: "Old" }, songs: [{ sections: [] }] };
  const elements = {
    saveBtn: { disabled: false },
    saveStatus: { textContent: "", style: {} },
  };
  global.state = {
    doc: submitted,
    album: "album-a",
    file: "old.json",
    dirty: true,
    activeView: "bars",
  };
  global.albums = [];
  global.$ = (id) => elements[id];
  global.api = async () => pending.promise;

  const saving = SongsUI.save();
  global.state.doc = null;
  global.state.album = null;
  global.state.file = null;
  global.state.dirty = false;
  elements.saveStatus.textContent = "";
  pending.resolve({ ok: true });
  await saving;

  assert.equal(global.state.doc, null);
  assert.equal(global.state.dirty, false);
  assert.equal(elements.saveStatus.textContent, "");
  for (const name of ["state", "albums", "$", "api"]) delete global[name];
});

test("loadSong and showEmpty call resetReviewInputs around clearing and loading songs", async () => {
  const { elements } = installLoadHarness();
  const observedDocs = [];
  global.resetReviewInputs = () => { observedDocs.push(global.state.doc); };
  const loadedDoc = { document: { status: "pending" }, songs: [{ title: "First" }] };
  try {
    global.api = async () => loadedDoc;
    await SongsUI.loadSong();
    assert.equal(observedDocs.length, 2);
    assert.equal(observedDocs[0], null);
    assert.equal(observedDocs[1], loadedDoc);

    observedDocs.length = 0;
    global.api = async () => { throw new Error("offline"); };
    await SongsUI.loadSong();
    assert.deepEqual(observedDocs, [null, null]);

    observedDocs.length = 0;
    elements.songSel.value = "";
    await SongsUI.loadSong();
    assert.deepEqual(observedDocs, [null]);
  } finally {
    delete global.resetReviewInputs;
    removeLoadHarness();
  }
});

test("SongsUI.loadSong integrated with ReviewUI clears stale review evidence and loading table across switches", async () => {
  const ReviewUI = require("../../scripts/qa_static/app_review.js");
  const { elements } = installLoadHarness();
  elements.reviewField = { value: "chords", disabled: false };
  elements.reviewStatus = { value: "pending", disabled: false };
  elements.reviewReviewer = { value: "AS", disabled: false };
  elements.reviewEvidence = { value: "", disabled: false };
  elements.reviewRecord = { disabled: false };
  elements.reviewMsg = { textContent: "" };
  elements.reviewStatusBody = { innerHTML: "" };
  elements.verificationChordProgress = { textContent: "" };
  elements.reviewSourceIssues = { innerHTML: "", classList: { toggle() {}, add() {} } };
  elements.reviewFlags = { innerHTML: "" };

  const songA = {
    document: { status: "in_progress" },
    songs: [{ title: "First", sections: [] }],
    _meta: {
      review: {
        version: 1,
        fields: {
          chords: { status: "verified", reviewer: "AS", evidence: "Song A chords ok" },
        },
      },
    },
  };
  const songB = {
    document: { status: "pending" },
    songs: [{ title: "Second", sections: [] }],
  };
  const pendingSecond = deferred();
  const reviewRequests = [];
  global.resetReviewInputs = () => ReviewUI.resetForDocument();
  global.showView = (view) => {
    global.state.activeView = view;
    if (view === "review") ReviewUI.render();
  };
  global.api = async (path, options) => {
    if (path.endsWith("/first.json")) return songA;
    if (path.endsWith("/second.json")) return pendingSecond.promise;
    if (path === "/api/review-doc") {
      const payload = JSON.parse(options.body);
      reviewRequests.push(payload.doc);
      return {
        ok: true,
        review: {
          fields: {
            chords: payload.doc?.songs?.[0]?.title === "First"
              ? { status: "verified", reviewer: "AS", evidence: "Song A chords ok" }
              : { status: "pending", reviewer: "", evidence: "" },
          },
        },
      };
    }
    throw new Error(`Unexpected path: ${path}`);
  };
  try {
    elements.songSel.value = "first.json";
    await SongsUI.loadSong({ view: "review" });
    await new Promise((done) => setImmediate(done));
    assert.equal(elements.reviewEvidence.value, "Song A chords ok");
    assert.equal(elements.reviewStatus.value, "verified");
    assert.match(elements.reviewStatusBody.innerHTML, /Song A chords ok/);

    // User types an unrecorded draft on Song A, then switches to Song B while fetch is pending.
    elements.reviewEvidence.value = "unsaved draft on A";
    elements.songSel.value = "second.json";
    const loadingSecond = SongsUI.loadSong({ view: "review" });
    assert.equal(global.state.doc, null);
    assert.equal(elements.reviewEvidence.value, "");
    assert.equal(elements.reviewStatus.value, "pending");
    assert.equal(elements.reviewStatusBody.innerHTML, "");
    assert.equal(elements.reviewRecord.disabled, true);
    assert.equal(reviewRequests.some((doc) => doc === null), false);

    pendingSecond.resolve(songB);
    await loadingSecond;
    await new Promise((done) => setImmediate(done));
    assert.equal(global.state.doc, songB);
    assert.equal(elements.reviewEvidence.value, "");
    assert.equal(elements.reviewStatus.value, "pending");
    assert.equal(elements.reviewRecord.disabled, false);
    assert.doesNotMatch(elements.reviewStatusBody.innerHTML, /Song A chords ok/);
  } finally {
    delete global.resetReviewInputs;
    removeLoadHarness();
  }
});

test("save flushes active blur-committed inputs before serializing state.doc and skips .fb-text", async () => {
  const doc = {
    document: { title: "Album", status: "in_progress" },
    songs: [{ note: "old", sections: [{ label: "Verse", bars: [[{ chord: "C" }]] }] }],
  };
  const elements = {
    saveBtn: { disabled: false },
    saveStatus: { textContent: "", style: {} },
  };
  const activeInput = {
    id: "songNote",
    className: "",
    _commitOnSave() {
      doc.songs[0].note = "flushed note";
      global.state.dirty = true;
      return true;
    },
  };
  global.document = { activeElement: activeInput };
  global.state = { doc, album: "album", file: "song.json", dirty: false, activeView: "bars" };
  global.albums = [];
  global.$ = (id) => elements[id];
  const bodies = [];
  global.api = async (_path, options) => {
    bodies.push(JSON.parse(options.body));
    return { ok: true };
  };

  await SongsUI.save();
  assert.equal(bodies.length, 1);
  assert.equal(bodies[0].songs[0].note, "flushed note");
  assert.equal(global.state.dirty, false);
  assert.equal(global.state.savedSnapshot, JSON.stringify(doc));

  // Fallback to blur() when _commitOnSave is absent on a blur-committed class
  let blurred = false;
  global.document = {
    activeElement: {
      id: "",
      className: "seclabel",
      blur() {
        blurred = true;
        doc.songs[0].sections[0].label = "Chorus";
      },
    },
  };
  await SongsUI.save();
  assert.equal(blurred, true);
  assert.equal(bodies[1].songs[0].sections[0].label, "Chorus");

  // Never blindly blur .fb-text
  let fbBlurred = false;
  global.document = {
    activeElement: {
      id: "",
      className: "fb-text",
      blur() { fbBlurred = true; },
    },
  };
  await SongsUI.save();
  assert.equal(fbBlurred, false);

  for (const name of ["document", "state", "albums", "$", "api"]) delete global[name];
});

test("save aborts without calling api when active input commit fails", async () => {
  const doc = { document: { status: "pending" }, songs: [{ sections: [] }] };
  const elements = {
    saveBtn: { disabled: false },
    saveStatus: { textContent: "", style: {} },
  };
  global.document = {
    activeElement: {
      className: "ly-line-edit",
      _commitOnSave: () => false,
    },
  };
  global.state = { doc, album: "album", file: "song.json", dirty: true, activeView: "lyrics" };
  global.albums = [];
  global.$ = (id) => elements[id];
  let requests = 0;
  global.api = async () => { requests += 1; return { ok: true }; };

  const res = await SongsUI.save();
  assert.equal(res.ok, false);
  assert.equal(res.blocked, true);
  assert.equal(requests, 0);
  assert.equal(global.state.dirty, true);
  assert.equal(elements.saveStatus.style.color, "var(--bad)");
  assert.equal(elements.saveBtn.disabled, false);

  for (const name of ["document", "state", "albums", "$", "api"]) delete global[name];
});

test("save applies valid chord drafts across views and blocks invalid drafts", async () => {
  const doc = { document: { status: "pending" }, songs: [{ sections: [{ bars: [[{ chord: "C" }]] }] }] };
  const elements = {
    saveBtn: { disabled: false },
    saveStatus: { textContent: "", style: {} },
  };
  let draft = true;
  let applyResult = true;
  const switchedViews = [];
  global.state = { doc, album: "album", file: "song.json", dirty: false, activeView: "preview" };
  global.albums = [];
  global.$ = (id) => elements[id];
  global.chordEditorHasDraft = () => draft;
  global.showView = (view) => { switchedViews.push(view); global.state.activeView = view; };
  global.submitActiveChord = () => {
    if (!applyResult) return false;
    doc.songs[0].sections[0].bars[0][0].chord = "Cmaj7";
    draft = false;
    global.state.dirty = true;
    return true;
  };
  const saved = [];
  global.api = async (_path, options) => {
    saved.push(JSON.parse(options.body));
    return { ok: true };
  };

  await SongsUI.save();
  assert.deepEqual(switchedViews, ["bars"]);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].songs[0].sections[0].bars[0][0].chord, "Cmaj7");
  assert.equal(global.state.dirty, false);

  // Invalid draft blocks save and preserves dirty state
  draft = true;
  applyResult = false;
  global.state.dirty = true;
  const blocked = await SongsUI.save();
  assert.equal(blocked.ok, false);
  assert.equal(blocked.blocked, true);
  assert.equal(saved.length, 1);
  assert.equal(global.state.dirty, true);
  assert.equal(elements.saveStatus.style.color, "var(--bad)");
  assert.equal(elements.saveBtn.disabled, false);

  for (const name of [
    "state", "albums", "$", "api", "chordEditorHasDraft", "showView", "submitActiveChord",
  ]) delete global[name];
});

test("confirmDiscard checks confirmChordDraftDiscard before state.dirty", () => {
  let confirmCalls = 0;
  let draftOk = false;
  global.state = { dirty: false };
  global.confirm = () => { confirmCalls += 1; return true; };
  global.confirmChordDraftDiscard = () => draftOk;

  assert.equal(SongsUI.confirmDiscard(), false);
  assert.equal(confirmCalls, 0);

  draftOk = true;
  assert.equal(SongsUI.confirmDiscard(), true);
  assert.equal(confirmCalls, 0);

  global.state.dirty = true;
  assert.equal(SongsUI.confirmDiscard(), true);
  assert.equal(confirmCalls, 1);

  for (const name of ["state", "confirm", "confirmChordDraftDiscard"]) delete global[name];
});

test("loadSong records savedSnapshot and saveOnce updates savedSnapshot even with concurrent edits", async () => {
  const { elements } = installLoadHarness();
  elements.songSel.options = [];
  const loaded = { document: { status: "pending" }, songs: [{ title: "First", sections: [{ bars: [[{ chord: "C" }]] }] }] };
  global.api = async () => loaded;

  await SongsUI.loadSong();
  assert.equal(global.state.savedSnapshot, JSON.stringify(loaded));
  assert.equal(global.state.dirty, false);

  // Concurrent edit while save is in flight
  const pending = deferred();
  loaded.songs[0].sections[0].bars[0][0].chord = "Dm";
  global.state.dirty = true;
  global.state.editVersion = 1;
  global.api = async () => pending.promise;
  elements.saveBtn = { disabled: false };
  const saving = SongsUI.save();

  loaded.songs[0].sections[0].bars[0][0].chord = "Em";
  global.state.editVersion = 2;
  pending.resolve({ ok: true });
  await saving;

  assert.equal(JSON.parse(global.state.savedSnapshot).songs[0].sections[0].bars[0][0].chord, "Dm");
  assert.equal(global.state.dirty, true);
  removeLoadHarness();
});

test("save marks shapesUI unloaded and stale on success, and keeps it loaded on failure", async () => {
  const doc = {
    document: { title: "Album", status: "done" },
    songs: [{ sections: [{ bars: [[{ chord: "C" }]] }] }],
  };
  const elements = {
    saveBtn: { disabled: false },
    saveStatus: { textContent: "", style: {} },
  };
  global.state = { doc, album: "album", file: "song.json", dirty: true, activeView: "bars" };
  global.albums = [];
  global.$ = (id) => elements[id];
  global.shapesUI = { loaded: true, stale: false };

  global.api = async () => ({ ok: false, error: "conflict" });
  await SongsUI.save();
  assert.equal(global.shapesUI.loaded, true);
  assert.equal(global.shapesUI.stale, false);

  global.api = async () => ({ ok: true, revision: "rev-2" });
  await SongsUI.save();
  assert.equal(global.shapesUI.loaded, false);
  assert.equal(global.shapesUI.stale, true);

  for (const name of ["state", "albums", "$", "api", "shapesUI"]) delete global[name];
});

test("confirmDiscard and save respect unapplied JSON edits via guarded hooks", async () => {
  const prompts = [];
  let confirmResult = false;
  let jsonDirty = true;
  let applyResult = false;
  let apiCalls = 0;
  const elements = {
    saveBtn: { disabled: false },
    saveStatus: { textContent: "", style: {} },
  };
  global.state = {
    doc: { document: { status: "pending" }, songs: [{ sections: [] }] },
    album: "album",
    file: "song.json",
    dirty: false,
    activeView: "json",
  };
  global.albums = [];
  global.$ = (id) => elements[id];
  global.confirm = (msg) => { prompts.push(msg); return confirmResult; };
  global.hasUnappliedJsonEdits = () => jsonDirty;
  global.jsonApply = () => {
    if (!applyResult) return false;
    jsonDirty = false;
    global.state.doc.songs[0].title = "From JSON";
    return true;
  };
  global.api = async (_path, opts) => {
    apiCalls += 1;
    return { ok: true, body: opts.body };
  };

  assert.equal(SongsUI.confirmDiscard(), false);
  assert.equal(prompts[0], "Discard unapplied JSON edits?");

  global.state.dirty = true;
  confirmResult = true;
  assert.equal(SongsUI.confirmDiscard(), true);
  assert.equal(prompts[1], "Discard unsaved changes and unapplied JSON edits?");

  const blocked = await SongsUI.save();
  assert.deepEqual(blocked, { ok: false, error: "Invalid JSON edits" });
  assert.equal(apiCalls, 0);

  applyResult = true;
  const saved = await SongsUI.save();
  assert.equal(saved.ok, true);
  assert.equal(apiCalls, 1);
  assert.equal(JSON.parse(saved.body).songs[0].title, "From JSON");

  for (const name of [
    "state", "albums", "$", "confirm", "hasUnappliedJsonEdits", "jsonApply", "api",
  ]) delete global[name];
});

function installLibraryHarness() {
  const h = installLoadHarness();
  h.elements.songSel.options = [{ value: "first.json", textContent: "old" }];
  Object.assign(global.state, {
    album: "album", file: "first.json", activeView: "shapes", songRevision: "old",
    doc: { songs: [{ title: "First" }] },
  });
  h.requests = [];
  h.metadata = async () => [{ album: "album", songs: [{ file: "first.json", status: "done", audited: true, print_diffs: 2 }] }];
  global.api = async (path) => {
    h.requests.push(path);
    if (path === "/api/albums") return h.metadata();
    return { document: { status: "done" }, songs: [{ title: "Reloaded" }] };
  };
  return h;
}

test("LibraryState.changed refreshes counts and reloads only an affected clean song", async () => {
  const h = installLibraryHarness();
  try {
    let result = await SongsUI.LibraryState.changed([{ album: "album", file: "second.json" }]);
    assert.deepEqual(result, { ok: true, metadata: true, current: "unaffected" });
    assert.deepEqual(h.requests, ["/api/albums"]);
    assert.equal(global.albums[0].songs[0].print_diffs, 2);
    assert.match(h.elements.songSel.options[0].textContent, /✓.*first\.json/);
    assert.equal(global.state.doc.songs[0].title, "First");

    result = await SongsUI.LibraryState.changed([{ album: "album", file: "first.json" }]);
    assert.equal(result.current, "reloaded");
    assert.equal(global.state.doc.songs[0].title, "Reloaded");
    assert.equal(global.state.activeView, "shapes");
    assert.equal((await SongsUI.LibraryState.changed()).current, "reloaded"); // Unknown scope.
    assert.equal((await SongsUI.LibraryState.changed([])).current, "unaffected");
  } finally { removeLoadHarness(); }
});

test("LibraryState.changed keeps unsaved edits and drafts, and leaves the revision guard armed", async () => {
  const h = installLibraryHarness();
  const files = [{ album: "album", file: "first.json" }];
  const doc = global.state.doc;
  try {
    global.state.dirty = true;
    global.state.savedSnapshot = "loaded";
    assert.deepEqual(await SongsUI.LibraryState.changed(files), { ok: false, metadata: true, current: "conflict" });
    assert.equal(global.state.savedSnapshot, null); // Undo cannot claim to match the disk.
    global.state.dirty = false;
    global.hasDictDraft = () => true;
    assert.equal((await SongsUI.LibraryState.changed(files)).current, "conflict");
    assert.equal(global.state.doc, doc);
    assert.equal(global.state.songRevision, "old");
    assert.match(h.elements.saveStatus.textContent, /Changed on disk/);
    assert.equal(h.requests.some((path) => path.startsWith("/api/song/")), false);
  } finally { delete global.hasDictDraft; removeLoadHarness(); }
});

test("an older metadata response cannot replace a newer one, and failures keep the list", async () => {
  const h = installLibraryHarness();
  try {
    const older = deferred(), newer = deferred(), queue = [older, newer];
    h.metadata = () => queue.shift().promise;
    const first = SongsUI.LibraryState.changed([]), second = SongsUI.LibraryState.changed([]);
    const list = (diffs) => [{ album: "album", songs: [{ file: "first.json", print_diffs: diffs }] }];
    newer.resolve(list(1));
    await second;
    older.resolve(list(9));
    await first;
    assert.equal(global.albums[0].songs[0].print_diffs, 1);
    h.metadata = async () => { throw new Error("offline"); };
    assert.deepEqual(await SongsUI.LibraryState.changed([]), { ok: false, metadata: false, current: "unaffected" });
    assert.equal(global.albums[0].songs[0].print_diffs, 1);
  } finally { removeLoadHarness(); }
});

test("save applies Dictionary drafts once and blocks when they are invalid", async () => {
  const elements = { saveBtn: {}, saveStatus: { textContent: "", style: {} } };
  global.state = { doc: { songs: [{}] }, album: "a", file: "s", dirty: false, activeView: "dict" };
  global.albums = [];
  global.$ = (id) => elements[id];
  let draft = true, result = { ok: false, error: "bad name" }, posts = 0;
  global.hasDictDraft = () => draft;
  global.applyDictDrafts = () => { if (result.ok) draft = false; return result; };
  global.api = async () => { posts++; return { ok: true }; };
  try {
    assert.equal((await SongsUI.save()).blocked, true);
    assert.match(elements.saveStatus.textContent, /bad name/);
    assert.equal(posts, 0);
    result = { ok: true };
    assert.equal((await SongsUI.save()).ok, true);
    assert.equal(posts, 1);
  } finally {
    for (const name of ["state", "albums", "$", "api", "hasDictDraft", "applyDictDrafts"]) delete global[name];
  }
});

test("choosing a song keeps the review queue open, stays guarded, and waits for a queue write", async () => {
  const { elements } = installLoadHarness();
  const settle = () => new Promise((done) => setImmediate(done));
  const requests = [], toasts = [];
  let busy = false, allow = true;
  Object.assign(global.state, { album: "album", file: "first.json", activeView: "queue" });
  global.window.ReviewQueue = { busy: () => busy };
  global.showToast = (message) => toasts.push(message);
  global.confirm = () => allow;
  global.api = async (path) => { requests.push(path); return { document: {}, songs: [{ title: path }] }; };
  try {
    SongsUI.selectSong("second.json");
    await settle();
    assert.equal(global.state.file, "second.json");
    assert.equal(global.state.activeView, "queue");

    busy = true;
    SongsUI.selectSong("first.json");
    SongsUI.stepSong(1); // The N / P shortcuts take the same path.
    await settle();
    assert.equal(global.state.file, "second.json");
    assert.equal(elements.songSel.value, "second.json");
    assert.equal(requests.length, 1);
    assert.match(toasts[0], /pending review decision/);
    busy = false;

    global.state.dirty = true;
    allow = false;
    SongsUI.selectSong("first.json");
    await settle();
    assert.equal(global.state.file, "second.json");
    assert.equal(global.state.dirty, true);
    allow = true;
    SongsUI.selectSong("first.json");
    await settle();
    assert.equal(global.state.file, "first.json");
    assert.equal(global.state.activeView, "queue");

    global.state.activeView = "lyrics"; // Other views still open the chart.
    SongsUI.selectSong("second.json");
    await settle();
    assert.equal(global.state.activeView, "bars");
  } finally {
    delete global.showToast; delete global.confirm;
    removeLoadHarness();
  }
});

test("a song that fails to load from the queue shows Retry in Bars, and Retry returns to the queue", async () => {
  for (const failure of [async () => { throw new Error("offline"); }, async () => ({ error: "offline" })]) {
    const { elements } = installLoadHarness();
    let retry;
    elements.retrySong = { addEventListener: (_type, run) => { retry = run; } };
    elements.songSel.value = "second.json";
    Object.assign(global.state, { album: "album", file: "first.json", activeView: "queue", dirty: true, songRevision: "old" });
    try {
      global.api = failure;
      await SongsUI.loadSong({ view: "queue" });
      assert.equal(global.state.activeView, "bars");
      assert.match(elements.bars.innerHTML, /Could not load this song: offline.*retrySong/);
      assert.equal(global.state.doc, null); // Nothing stale is left to edit or save.
      assert.equal(global.state.songRevision, null);
      assert.equal(global.state.dirty, false);

      global.api = async () => ({ document: {}, songs: [{ title: "Second" }] });
      await retry();
      assert.equal(global.state.activeView, "queue");
      assert.equal(global.state.file, "second.json");
      assert.equal(global.state.doc.songs[0].title, "Second");
    } finally { removeLoadHarness(); }
  }
});

// The real save and undo code together, in the review queue, with held replies.
function saveAndUndo() {
  const nodes = new Map(), replies = [];
  const node = (id) => nodes.get(id) || nodes.set(id, {
    disabled: false, style: {}, options: [], classList: { toggle() {} },
  }).get(id);
  const context = vm.createContext({
    document: { getElementById: node, body: { dataset: {} } }, window: {}, URLSearchParams,
    localStorage: { getItem: () => null, setItem() {} }, reply: () => {
      const pending = deferred();
      replies.push(pending.resolve);
      return pending.promise;
    },
  });
  for (const name of ["app_core.js", "app_songs.js"]) {
    vm.runInContext(fs.readFileSync(require.resolve(`../../scripts/qa_static/${name}`), "utf8"), context);
  }
  const run = (code) => vm.runInContext(code, context);
  run(`rerenderAll = () => {}; const httpApi = api; api = () => reply();
    Object.assign(state, { doc: { songs: [{ note: "start" }] }, album: "a", file: "s.json", activeView: "queue" });
    state.savedSnapshot = JSON.stringify(state.doc);`);
  const app = {
    run,
    edit: (text) => run(`pushUndo(); state.doc.songs[0].note = ${JSON.stringify(text)}; markDirty();`),
    // Same rule as the queue's shortcuts: only step through unsaved edits.
    undo: () => run("hasUnsavedUndo() && (undo(), true)"),
    redo: () => run("hasUnsavedRedo() && (redo(), true)"),
    save() {
      const done = run("save()");
      return async (reply = { ok: true }) => { replies.shift()(reply); await done; };
    },
    now: () => run("[state.doc.songs[0].note, state.dirty, hasUnsavedUndo(), hasUnsavedRedo()].join()"),
  };
  return app;
}

test("undo during a save never reaches past the previously saved edit", async () => {
  const app = saveAndUndo();
  app.edit("one");
  await app.save()();
  app.edit("two");
  const finish = app.save();
  assert.equal(app.undo(), true, "the note being saved can still be undone");
  assert.equal(app.now(), "one,true,false,true");
  await finish();
  assert.equal(app.now(), "one,true,false,true");
  assert.equal(app.undo(), false);
  assert.equal(app.run("$('undoBtn').disabled"), true);
  assert.equal(app.redo(), true);
  assert.equal(app.now(), "two,false,false,false", "redo returns to what was saved");
});

test("a partial redo during a save does not turn saved edits into unsaved ones", async () => {
  const app = saveAndUndo();
  app.edit("one"); app.edit("two"); app.edit("three");
  const finish = app.save();
  app.undo(); app.undo(); app.redo();
  await finish();
  assert.equal(app.now(), "two,true,false,true");
  app.redo();
  assert.equal(app.now(), "three,false,false,false");
});

test("edits made after an undo during a save undo only back to the saved ones", async () => {
  const app = saveAndUndo();
  app.edit("one");
  await app.save()();
  app.edit("two");
  let finish = app.save();
  app.undo(); app.redo(); app.edit("three");
  await finish();
  finish = app.save(); // While this is pending, matching the saved file is not "clean".
  assert.equal(app.undo(), true);
  assert.equal(app.now(), "two,true,false,true");
  await finish();
  assert.equal(app.undo(), false);
  app.edit("four");
  assert.equal(app.undo(), true);
  assert.equal(app.now(), "two,true,false,true");
});

test("a failed save leaves its edits undoable", async () => {
  const app = saveAndUndo();
  app.edit("one");
  await app.save()();
  app.edit("two"); app.edit("three");
  const finish = app.save();
  app.undo();
  await finish({ ok: false, error: "conflict" });
  assert.equal(app.undo(), true);
  assert.equal(app.undo(), false);
  assert.equal(app.run("state.doc.songs[0].note"), "one");
});

// Replies pass through the real api(), so the HTTP status reaches the save code.
function saveOverHttp() {
  const app = saveAndUndo();
  const calls = [];
  app.run("globalThis").fetch = () => new Promise((resolve, reject) => calls.push({ resolve, reject }));
  app.run("api = httpApi");
  app.save = () => {
    const done = app.run("save()");
    return async (status, body = { ok: status === 200, error: "refused" }) => {
      const call = calls.shift();
      if (status) call.resolve({ ok: status === 200, status, json: async () => body });
      else call.reject(new Error("connection lost"));
      return done;
    };
  };
  app.status = () => app.run("$('saveStatus').textContent");
  return app;
}

test("undo to the saved song during a save the server then rejects ends clean", async () => {
  for (const status of [400, 403, 422]) {
    const app = saveOverHttp();
    app.edit("A");
    await app.save()(200);
    app.edit("B");
    const finish = app.save();
    app.undo();
    assert.equal(app.now(), "A,true,false,true", "nothing is clean until the reply");
    assert.equal((await finish(status)).ok, false);
    assert.equal(app.now(), "A,false,false,true");
    assert.equal(app.status(), "save failed: refused");
    app.redo();
    assert.equal(app.now(), "B,true,true,false", "the rejected edit can be brought back");
    app.undo();
    assert.equal(app.now(), "A,false,false,true");
  }
});

test("a rejected save keeps edits that differ from the saved song", async () => {
  const app = saveOverHttp();
  app.edit("A");
  await app.save()(200);
  app.edit("B");
  const finish = app.save();
  app.undo(); app.edit("C");
  await finish(422);
  assert.equal(app.now(), "C,true,true,false");
  assert.equal(app.status(), "Unsaved changes · save failed: refused");
});

test("a conflict, server error or lost reply never reports the undone song as clean", async () => {
  for (const status of [409, 500, 0]) {
    for (const undoFirst of [true, false]) {
      const app = saveOverHttp();
      app.edit("A");
      await app.save()(200);
      app.edit("B");
      const finish = app.save();
      if (undoFirst) app.undo();
      await finish(status);
      if (!undoFirst) app.undo();
      assert.equal(app.now(), "A,true,false,true", `${status} ${undoFirst}`);
      await app.save()(200);
      assert.equal(app.now(), "A,false,false,true", "a later successful save settles it");
    }
  }
});
