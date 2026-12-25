const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const SOURCE = fs.readFileSync(path.join(__dirname, "../../scripts/qa_static/app_history.js"), "utf8");

const batch = (over = {}) => ({
  id: "b/1", action: "apply", summary: "Am7 fingering", songs: 2, entries: 5,
  created_at: "2026-01-02T03:04:05Z", state: "applied", undoable: true, blocked_by: [],
  files: [{ album: "Album", file: "01-one.json" }, { album: "Album", file: "02-two.json" }], ...over,
});

function element(focusLog) {
  const el = {
    attributes: {}, dataset: {}, handlers: {}, textContent: "", innerHTML: "", isConnected: true,
    setAttribute(name, value) { el.attributes[name] = value; },
    addEventListener(name, fn) { el.handlers[name] = fn; },
    removeEventListener(name) { delete el.handlers[name]; },
    focus() { focusLog.push(el); },
  };
  return el;
}

function harness({ history = [batch()], undo, changed, globals = {} } = {}) {
  const focusLog = [], calls = [], events = [], changes = [], parts = {};
  const h = { focusLog, calls, events, changes, parts, history, docHandlers: {} };
  const opener = element(focusLog);
  const document = {
    activeElement: opener,
    body: { appendChild() {} },
    addEventListener(name, fn) { h.docHandlers[name] = fn; },
    removeEventListener(name) { delete h.docHandlers[name]; },
    dispatchEvent(event) { events.push(event); },
    createElement() {
      const dialog = h.dialog = element(focusLog);
      dialog.open = false;
      dialog.showModal = () => { dialog.open = true; };
      dialog.close = () => { dialog.open = false; dialog.handlers.close(); };
      dialog.querySelectorAll = () => [];
      dialog.querySelector = (selector) => {
        const name = selector.match(/data-history-part="(\w+)"/)?.[1];
        if (name) return (parts[name] ||= element(focusLog));
        const attribute = selector.slice(1, -1);
        return parts.body.innerHTML.includes(attribute) ? (parts[attribute] ||= element(focusLog)) : null;
      };
      return dialog;
    },
  };
  const window = { LibraryState: { changed: async (files) => { changes.push(files); return changed?.(files); } } };
  const context = vm.createContext({
    document, window, state: { dirty: false },
    CustomEvent: class { constructor(type, init) { Object.assign(this, { type }, init); } },
    esc: (s) => String(s ?? "").replace(/[&<>"']/g, (c) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])),
    api: async (url, options) => {
      calls.push([options?.method || "GET", url]);
      if (options?.method !== "POST") {
        if (h.history instanceof Error) throw h.history;
        return { batches: structuredClone(h.history), truncated: h.truncated };
      }
      if (undo) return undo(h);
      h.history = h.history.map((item) => ({ ...item, state: "undone", undoable: false }));
      return { ok: true, songs: 2, entries: 5, files: batch().files };
    },
    ...globals,
  });
  vm.runInContext(SOURCE, context);
  h.context = context; h.opener = opener; h.ui = window.HistoryUI;
  h.click = (attribute, dataset = {}) => h.dialog.handlers.click({
    target: { closest: (selector) => selector === `[${attribute}]` ? { dataset } : null },
  });
  h.posts = () => calls.filter(([method]) => method === "POST");
  return h;
}

test("mounted button opens history with counts, escaped file names and blocking reasons", async () => {
  const h = harness({ history: [
    batch({ id: "new", summary: "<b>Later</b>", songs: 1, entries: 1, files: [{ album: "A&B", file: "<x>.json" }] }),
    batch({ undoable: false, blocked_by: ["new", { album: "Album", file: "01-one.json", reason: "edited since" }] }),
  ] });
  const button = element(h.focusLog);
  h.ui.mount(button);
  h.ui.mount(button);
  assert.equal(button.attributes["aria-haspopup"], "dialog");
  await button.handlers.click();
  assert.equal(h.dialog.open, true);
  const html = h.parts.body.innerHTML;
  assert.match(html, /1 entry in 1 song\b/);
  assert.match(html, /5 entries in 2 songs/);
  assert.match(html, /A&amp;B<\/span> \/ <strong>&lt;x&gt;\.json/);
  assert.doesNotMatch(html, /<b>Later/);
  assert.match(html, /Undo this later change first: &lt;b&gt;Later/);
  assert.match(html, /Album \/ 01-one\.json: edited since/);
  assert.equal(html.match(/data-history-undo=/g).length, 1);
  assert.equal(h.posts().length, 0);
});

test("undoLatest only opens confirmation; Escape keeps the change", async () => {
  const h = harness({ history: [batch({ id: "old-undone", state: "undone", undoable: false }), batch()] });
  assert.equal(await h.ui.undoLatest(), true);
  assert.match(h.parts.body.innerHTML, /5 entries in 2 songs/);
  assert.match(h.parts.body.innerHTML, /02-two\.json/);
  assert.equal(h.focusLog.at(-1), h.parts["data-history-cancel"]);
  let prevented = false;
  h.dialog.handlers.cancel({ preventDefault() { prevented = true; } });
  assert.ok(prevented);
  assert.equal(h.parts.title.textContent, "Change history");
  assert.equal(h.posts().length, 0);
});

test("undoLatest reports a blocked latest change instead of skipping to an older one", async () => {
  const h = harness({ history: [batch({ id: "new", undoable: false, blocked_by: "Song edited later" }), batch()] });
  assert.equal(await h.ui.undoLatest(), false);
  assert.match(h.parts.status.textContent, /Song edited later/);
  assert.equal(h.parts.title.textContent, "Change history");
});

test("a double confirm posts once, refreshes the library, then announces the change", async () => {
  const h = harness();
  await h.ui.undoLatest();
  const first = h.click("data-history-confirm");
  h.click("data-history-confirm");
  assert.equal(await h.ui.refresh(), false);
  await first;
  assert.deepEqual(h.posts(), [["POST", "/api/shapes/batch/b%2F1/undo"]]);
  assert.deepEqual(h.changes, [batch().files]);
  assert.equal(h.events.length, 1);
  assert.equal(h.events[0].type, "qa:history-changed");
  assert.equal(h.events[0].detail.batch_id, "b/1");
  assert.match(h.parts.status.textContent, /5 entries in 2 songs restored/);
  assert.equal(h.parts.status.dataset.kind, "success");
  assert.doesNotMatch(h.parts.body.innerHTML, /data-history-undo=/);
});

test("unsaved songs, unapplied drafts and pending work block the undo untouched", async () => {
  for (const globals of [
    { state: { dirty: true } }, { chordEditorHasDraft: () => true }, { hasLyricDrafts: () => true },
    { hasUnappliedJsonEdits: () => true }, { savePromise: {} }, { loadingSong: true },
    { shapesUI: { writePending: true } }, { hasLyricDrafts() { throw new Error("broken"); } },
  ]) {
    const h = harness({ globals });
    await h.ui.undoLatest();
    await h.click("data-history-confirm");
    assert.equal(h.posts().length, 0);
    assert.equal(h.parts.status.attributes.role, "alert");
    assert.equal(h.changes.length, 0);
    if (globals.state) assert.equal(h.context.state.dirty, true);
  }
});

test("a change that became blocked or altered after review is not posted", async () => {
  for (const over of [{ undoable: false, blocked_by: ["edited"] }, { entries: 6 }]) {
    const h = harness();
    await h.ui.undoLatest();
    h.history = [batch(over)];
    await h.click("data-history-confirm");
    assert.equal(h.posts().length, 0);
    assert.match(h.parts.status.textContent, /different now/);
  }
});

test("a draft that appears during the last check still blocks the write", async () => {
  const h = harness();
  await h.ui.undoLatest();
  const pending = h.click("data-history-confirm");
  h.context.state.dirty = true;
  await pending;
  assert.equal(h.posts().length, 0);
  assert.match(h.parts.status.textContent, /unsaved changes/);
});

test("a server revision conflict is shown and nothing is announced", async () => {
  const h = harness({ undo: () => ({ error: "stale song prevents undo: Album/01-one.json" }) });
  await h.ui.undoLatest();
  await h.click("data-history-confirm");
  assert.match(h.parts.status.textContent, /Not undone: stale song/);
  assert.equal(h.changes.length + h.events.length, 0);
});

test("a lost reply is resolved from history rather than resubmitted", async () => {
  for (const applied of [true, false]) {
    const h = harness({ undo(self) {
      if (applied) self.history = [batch({ state: "undone", undoable: false })];
      throw new Error("network");
    } });
    await h.ui.undoLatest();
    await h.click("data-history-confirm");
    assert.equal(h.posts().length, 1);
    assert.equal(h.changes.length, applied ? 1 : 0);
    assert.match(h.parts.status.textContent, applied ? /^Undone/ : /did not confirm/);
  }
});

test("a failed library refresh is reported without claiming the undo failed", async () => {
  const h = harness({ changed: () => { throw new Error("offline"); } });
  await h.ui.undoLatest();
  await h.click("data-history-confirm");
  assert.match(h.parts.status.textContent, /^Undone: .*reload it before editing/);
  assert.equal(h.events.length, 1);
});

test("undoing the Shapes batch clears its now-invalid undo button", async () => {
  const remembered = [];
  const h = harness({ globals: {
    shapesUI: { latestBatch: { id: "b/1" }, writePending: false }, rememberShapeUndo: (v) => remembered.push(v),
  } });
  await h.ui.undoLatest();
  await h.click("data-history-confirm");
  assert.deepEqual(remembered, [null]);
});

test("the dialog cannot be dismissed mid-write and shields editor shortcuts", async () => {
  let finish;
  const h = harness({ undo: () => new Promise((resolve) => { finish = resolve; }) });
  await h.ui.undoLatest();
  const pending = h.click("data-history-confirm");
  while (!finish) await new Promise(setImmediate);
  h.dialog.close();
  assert.equal(h.dialog.open, true);
  let stopped = 0;
  h.docHandlers.keydown({ key: "z", metaKey: true, stopPropagation() { stopped++; }, preventDefault() {} });
  assert.equal(stopped, 1);
  finish({ ok: true });
  await pending;
  h.click("data-history-close");
  assert.equal(h.dialog.open, false);
  assert.equal(h.docHandlers.keydown, undefined);
  assert.equal(h.focusLog.at(-1), h.opener);
});

test("a history load failure offers no undo and recovers on refresh", async () => {
  const h = harness({ history: new Error("offline") });
  await h.ui.open();
  assert.match(h.parts.status.textContent, /offline/);
  assert.doesNotMatch(h.parts.body.innerHTML, /data-history-undo/);
  h.history = [batch()];
  assert.equal(await h.ui.refresh(), true);
  assert.match(h.parts.body.innerHTML, /data-history-undo/);
});

test("applied changes with no listed blocker, unreadable records and truncation are explained", async () => {
  const h = harness({ history: [
    batch({ undoable: false }),
    batch({ id: "bad", state: "unreadable", undoable: false, songs: 0, entries: 0, files: [] }),
  ] });
  h.truncated = true;
  await h.ui.open();
  const html = h.parts.body.innerHTML;
  assert.match(html, /edited afterwards/);
  assert.match(html, /can’t be read/);
  assert.doesNotMatch(html, /0 entries/);
  assert.match(html, /Older changes aren’t shown/);
});

test("Dictionary drafts and pending review decisions block confirmation with a visible reason", async () => {
  const cases = [
    ["DraftGuard", (value) => ({ hasDraft: () => value }), /draft that isn’t applied/],
    ["ReviewQueue", (value) => ({ busy: () => value }), /pending review decision/],
  ];
  for (const [name, make, reason] of cases) {
    // Present when the confirmation opens: the reason shows before any click.
    const h = harness();
    h.context.window[name] = make(true);
    await h.ui.undoLatest();
    assert.match(h.parts.status.textContent, reason);
    assert.equal(h.parts.status.attributes.role, "alert");
    await h.click("data-history-confirm");
    assert.match(h.parts.status.textContent, reason);
    assert.equal(h.posts().length, 0);
    // Once cleared, the same confirmation works.
    h.context.window[name] = make(false);
    await h.click("data-history-confirm");
    assert.equal(h.posts().length, 1);

    // Appearing during the last history check also stops the write.
    const late = harness();
    await late.ui.undoLatest();
    const pending = late.click("data-history-confirm");
    late.context.window[name] = make(true);
    await pending;
    assert.equal(late.posts().length, 0);
    assert.match(late.parts.status.textContent, reason);

    // A guard that fails is treated as unsaved work.
    const broken = harness();
    const fail = () => { throw new Error("broken"); };
    broken.context.window[name] = { hasDraft: fail, busy: fail };
    await broken.ui.undoLatest();
    await broken.click("data-history-confirm");
    assert.equal(broken.posts().length, 0);
    assert.match(broken.parts.status.textContent, /Could not check/);
  }
});

test("a library conflict says edits were kept and never advises a reload", async () => {
  const h = harness({ changed: () => ({ ok: false, current: "conflict" }) });
  await h.ui.undoLatest();
  await h.click("data-history-confirm");
  const message = h.parts.status.textContent;
  assert.match(message, /^Undone: .*unsaved edits to the open song were kept\. Resolve the conflict/);
  assert.doesNotMatch(message, /reload/i);
  assert.equal(h.parts.status.attributes.role, "alert");
  assert.equal(h.events.length, 1);
});
