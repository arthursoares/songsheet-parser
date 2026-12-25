const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const root = join(__dirname, "../../scripts/qa_static");
const Shell = require(join(root, "app_shell.js"));
const Diagram = require(join(root, "diagram.js"));
const html = readFileSync(join(root, "index.html"), "utf8");

function withGlobals(values, run) {
  const saved = Object.keys(values).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]);
  for (const [key, value] of Object.entries(values))
    Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  try { return run(); } finally {
    for (const [key, descriptor] of saved)
      if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key];
  }
}

test("every view belongs to one workspace and every tab exists in the page", () => {
  const views = Object.values(Shell.WORKSPACES).flat();
  assert.equal(new Set(views).size, views.length);
  assert.deepEqual([...views].sort(), ["bars", "chordReview", "dict", "harmony", "json", "lyrics", "preview", "queue", "review", "shapes"]);
  for (const id of Object.keys(Shell.TABS)) assert.match(html, new RegExp(`id="${id}"`));
});

test("page ids are unique and the shared mount points are present", () => {
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(ids.filter((id, index) => ids.indexOf(id) !== index), []);
  for (const id of ["historyBtn", "reviewQueue", "songsBackdrop"]) assert.ok(ids.includes(id), id);
  const order = ["app_history.js", "app_shell.js", "app_review_queue.js", "app_song.js", 'src="app.js"'].map((name) => html.indexOf(name));
  assert.ok(order.every((at, index) => at > 0 && (!index || at > order[index - 1])), String(order));
});

test("Review opens the library without a song and hands over to ReviewQueue when it exists", () => {
  assert.equal(Shell.targetView("review", false), "shapes");
  assert.equal(Shell.targetView("review", true), "chordReview");
  const opened = [];
  const state = { activeView: "bars", doc: null };
  withGlobals({ state, window: {}, showView: (view) => { opened.push(view); return true; } }, () => Shell.openReview());
  assert.deepEqual(opened, ["shapes"]);
  const options = { scope: "song" };
  withGlobals({ state, window: { ReviewQueue: { open: (value) => value } } }, () =>
    assert.equal(Shell.openReview(options), options));
});

test("the queue is the only main review entry; older tools sit in one menu", () => {
  const menu = /<details class="menu" id="reviewTools">[\s\S]*?<\/details>/.exec(html)[0];
  for (const id of ["reviewStep", "tabDict", "workspaceShapes"]) assert.match(menu, new RegExp(`id="${id}"`));
  assert.doesNotMatch(menu, /id="tabQueue"/);
  const opened = [];
  const window = { ReviewQueue: { open: () => { opened.push("queue"); return true; } } };
  withGlobals({ state: { activeView: "dict", doc: {} }, window }, () => Shell.openWorkspace("review"));
  withGlobals({ state: { activeView: "queue", doc: {} }, window }, () => Shell.openWorkspace("review"));
  assert.deepEqual(opened, ["queue"], "Review returns from a tool, and does not reload an open queue");
});

test("Song opens the Dictionary directly and Review tools keep their own way in", () => {
  const opened = [];
  const state = { activeView: "bars", doc: {}, dirty: true };
  const showView = (view) => { opened.push(view); state.activeView = view; Shell.sync(view); return true; };
  const window = { ReviewQueue: { open: () => { opened.push("queue"); state.activeView = "queue"; return true; } } };
  assert.match(/data-workspace="song"[\s\S]*?<\/div>/.exec(html)[0], /id="tabSongDict"[^>]*>Dictionary</);
  withGlobals({ state, window, showView }, () => {
    Shell.openDictionary("song");
    assert.deepEqual(opened, ["dict"], "unsaved edits never meet the queue's save prompt");
    assert.equal(Shell.workspaceOf("dict"), "song");
    showView("harmony");
    Shell.openWorkspace("song");
    assert.equal(state.activeView, "dict", "Song returns to its last view");
    Shell.openWorkspace("review");
    assert.equal(opened.at(-1), "queue", "Review still goes through the queue");
    Shell.openDictionary("review");
    assert.equal(Shell.workspaceOf("dict"), "review");
    Shell.openWorkspace("song");
    assert.equal(Shell.workspaceOf("dict"), "song");
    showView("bars");
    Shell.openDictionary("review"); // Leave the shared module as other tests expect.
  });
});

test("a blocked draft guard keeps the current workspace", () => {
  withGlobals({ state: { activeView: "dict", doc: {} }, window: {}, showView: () => false }, () =>
    assert.equal(Shell.openWorkspace("song"), false));
});

test("comparison wording names changed strings and never calls a missing reading a match", () => {
  withGlobals({ ChordDiagram: Diagram }, () => {
    assert.equal(Shell.comparisonText("x,0,2,0,1,0", "x,0,2,2,1,0"), "1 string differs from the print. G: open → fret 2.");
    assert.equal(Shell.comparisonText("x,0,2,0,1,0", "x,0,2,0,1,0"), "Stored fingering matches the print.");
    assert.match(Shell.comparisonText("", "x,0,2,0,1,0"), /No printed reading/);
    assert.match(Shell.comparisonText("x,0,2,0,1,0", ""), /No fingering is stored/);
    assert.match(Shell.comparisonText("x,0,2,0,1,0", "x,3,2,0,1,0", true), /proposed reading/);
  });
});

test("on narrow screens the queue keeps a header row for the save message instead of covering its controls", () => {
  const css = readFileSync(join(root, "qa_shell.css"), "utf8");
  const overlay = css.indexOf(".save-status{position:absolute");
  const row = css.indexOf("body:is([data-view=queue],[data-view=preview]) .save-status{position:static;order:6;flex:1 0 100%");
  assert.ok(overlay > 0 && row > overlay);
  assert.equal(css.slice(overlay, row).includes("@media"), false, "both rules apply at the same widths");
  assert.match(css, /body\[data-view=queue\] \.save-status:empty\{display:block;min-height:/);
});
