const { test } = require("node:test");
const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");
const vm = require("node:vm");

const source = readFileSync(join(__dirname, "../../scripts/qa_static/app_views.js"), "utf8");

function preview(fetch, PreviewExport = {}, extras = {}) {
  const elements = {
    pvStyle: { value: "fork" }, pvDict: { value: "per_voicing" }, pvDiagrams: { value: "dictionary" },
    pvBars: { value: "4" }, pvSource: { checked: false },
    cmSource: { classList: { toggle() {} } }, pvSourceBar: { classList: { toggle() {} } },
    previewFrame: { style: {} }, pvPreviewMsg: { dataset: {} }, pvExportMsg: { dataset: {} }, cmCopy: {},
  };
  const actions = {};
  for (const id of [
    "pvExportPdf", "pvExportPng", "pvExportHtml", "pvExportChordmark",
    "pvExportChordpro", "pvExportAlbum", "pvDismissMsg",
  ]) {
    elements[id] = { addEventListener: (_event, handler) => { actions[id] = handler; } };
  }
  const state = { doc: { songs: [{ title: "Unsaved edit" }] }, activeView: "preview", album: "album", file: "song.json" };
  const context = vm.createContext({
    state,
    $: (id) => elements[id], fetch, PreviewExport, setTimeout() {}, ...extras,
  });
  vm.runInContext(source, context);
  const loadFrame = () => {
    const request = /name="songsheet-preview" content="(\d+)"/.exec(elements.previewFrame.srcdoc)?.[1];
    elements.previewFrame.contentDocument = { querySelector: () => ({ content: request }) };
    elements.previewFrame.onload();
  };
  return { elements, state, render: context.renderPreview, toggleSource: context.togglePreviewSource,
    wireExport: context.wireExport, actions, loadFrame };
}

function response(html, fallback = false) {
  return {
    ok: true,
    headers: { get: (name) => name === "X-Songsheet-Preview-Style" && fallback ? "target" : null },
    text: async () => html,
  };
}

test("Preview synchronizes the selector when the server uses Lead Sheet", async () => {
  const app = preview(async (path, options) => {
    assert.match(path, /style=fork/);
    assert.match(path, /diagrams=dictionary/);
    assert.match(options.body, /Unsaved edit/);
    return response("<html>Target</html>", true);
  });
  await app.render();
  assert.equal(app.elements.pvStyle.value, "target");
  assert.match(app.elements.previewFrame.srcdoc, /<html>Target<\/html>/);
  assert.match(app.elements.pvPreviewMsg.textContent, /Showing Lead Sheet/);
});

test("single-song export sends the displayed snapshot and effective renderer", async () => {
  const requests = [];
  const app = preview(async (path, options) => {
    requests.push({ path, options });
    return path.startsWith("/api/render-doc")
      ? response("Target", true)
      : { ok: false, status: 404, json: async () => ({ error: "test" }) };
  });
  app.wireExport();
  app.actions.pvExportHtml();
  assert.equal(requests.length, 0);
  await app.render();
  app.state.doc.songs[0].title = "Later edit";
  app.actions.pvExportHtml();
  assert.match(requests[1].path, /\/api\/export-doc\/album\/song\.json[?]fmt=html&style=target/);
  assert.equal(requests[1].options.method, "POST");
  assert.match(requests[1].options.body, /Unsaved edit/);
  assert.doesNotMatch(requests[1].options.body, /Later edit/);
});

test("changing the diagram layout re-renders the selected style", async () => {
  const requests = [];
  const app = preview(async (path) => {
    requests.push(path);
    return response(path);
  });
  app.elements.pvStyle.value = "target";
  app.elements.pvDiagrams.value = "inline";
  await app.render();
  assert.equal(app.elements.pvDict.disabled, true);
  app.elements.pvDiagrams.value = "dictionary";
  await app.render();
  assert.equal(app.elements.pvDict.disabled, false);
  assert.match(requests[0], /style=target.*diagrams=inline/);
  assert.match(requests[1], /style=target.*diagrams=dictionary/);
});

test("album export uses the selected diagram layout", () => {
  const requests = [];
  const app = preview(async (path) => {
    requests.push(path);
    return { ok: false, status: 404, json: async () => ({ error: "test" }) };
  });
  app.elements.pvDiagrams.value = "inline";
  app.wireExport();
  app.actions.pvExportAlbum();
  assert.match(requests[0], /\/api\/export-album\/album[?]fmt=html.*diagrams=inline/);
});

test("PDF print uses only the loaded preview frame and never calls a server export", async () => {
  const requests = [];
  const frames = [];
  const app = preview(async (path) => {
    requests.push(path);
    return response("<html><head></head><body>Chart</body></html>");
  }, { printPreviewFrame: (frame) => frames.push(frame) });
  app.wireExport();
  await app.render();
  app.actions.pvExportPdf();
  assert.equal(frames.length, 0);
  assert.match(app.elements.pvExportMsg.textContent, /Preview is still loading/);
  app.elements.previewFrame.contentDocument = { querySelector: () => ({ content: "1" }) };
  app.actions.pvExportPdf();
  assert.deepEqual(frames, [app.elements.previewFrame]);
  assert.equal(requests.length, 1);
});

test("a late fallback response cannot replace the newest preview or selector", async () => {
  let resolveFirst;
  const first = new Promise((resolve) => { resolveFirst = resolve; });
  let calls = 0;
  const app = preview(() => ++calls === 1 ? first : Promise.resolve(response("new Fork")));
  const pending = app.render();
  await app.render();
  resolveFirst(response("old Target", true));
  await pending;
  assert.equal(app.elements.pvStyle.value, "fork");
  assert.match(app.elements.previewFrame.srcdoc, /new Fork$/);
  app.loadFrame();
  assert.equal(app.elements.pvPreviewMsg.textContent, "");
});

test("leaving a failed song load without a document clears prior preview content", async () => {
  const app = preview(async () => response("<html>Old song</html>"));
  await app.render();
  assert.match(app.elements.previewFrame.srcdoc, /Old song/);
  app.state.doc = null;
  app.elements.cmSource.value = "previous source";
  await app.render();
  assert.equal(app.elements.previewFrame.srcdoc, "");
  assert.equal(app.elements.cmSource.value, "");
  assert.equal(app.elements.pvExportHtml.disabled, true);
});

test("a pending render dims the previous chart and disables exports until the new frame loads", async () => {
  let resolve;
  const pending = new Promise((done) => { resolve = done; });
  let requests = 0;
  const app = preview(() => ++requests === 1 ? Promise.resolve(response("Old song")) : pending);
  await app.render();
  app.loadFrame();
  app.state.doc = { songs: [{ title: "New song" }] };
  const render = app.render();
  assert.match(app.elements.previewFrame.srcdoc, /Old song$/);
  assert.equal(app.elements.previewFrame.style.opacity, "0.55");
  assert.equal(app.elements.pvExportHtml.disabled, true);
  resolve(response("New song"));
  await render;
  assert.match(app.elements.previewFrame.srcdoc, /New song$/);
  assert.equal(app.elements.pvExportPdf.disabled, true);
  assert.equal(app.elements.pvExportPng.disabled, true);
  app.loadFrame();
  assert.equal(app.elements.previewFrame.style.opacity, "1");
  assert.equal(app.elements.pvExportPdf.disabled, false);
  assert.equal(app.elements.pvExportPng.disabled, false);
});

test("source visibility fetches source once without replacing or re-fetching the chart", async () => {
  const requests = [];
  const app = preview(async (path) => {
    requests.push(path);
    return response(path.startsWith("/api/render-doc") ? "Chart" : "C . . .\nLyrics");
  });
  await app.render();
  app.loadFrame();
  const chart = app.elements.previewFrame.srcdoc;
  app.elements.pvSource.checked = true;
  await app.toggleSource();
  assert.equal(app.elements.cmSource.value, "C . . .\nLyrics");
  app.elements.pvSource.checked = false;
  await app.toggleSource();
  app.elements.pvSource.checked = true;
  await app.toggleSource();
  assert.equal(requests.length, 2);
  assert.equal(requests.filter((path) => path.startsWith("/api/render-doc")).length, 1);
  assert.equal(app.elements.previewFrame.srcdoc, chart);
  assert.equal(app.elements.pvExportPdf.disabled, false);
});

test("saved album warning can cancel export and identifies omitted unsaved edits", async () => {
  const requests = [], prompts = [];
  const app = preview(async (path) => { requests.push(path); }, {}, {
    confirm: (message) => { prompts.push(message); return false; },
  });
  app.state.dirty = true;
  app.wireExport();
  await app.actions.pvExportAlbum();
  assert.match(prompts[0], /Unsaved song edits will be omitted/);
  assert.equal(requests.length, 0);
});

test("failed exports stay visible as errors and async exports cannot start twice", async () => {
  let resolve;
  const requests = [], timers = [];
  const pending = new Promise((done) => { resolve = done; });
  const app = preview(async (path) => {
    requests.push(path);
    return path.startsWith("/api/render-doc") ? response("Chart") : pending;
  }, {}, { setTimeout: (callback) => timers.push(callback) });
  await app.render();
  app.loadFrame();
  app.wireExport();
  app.actions.pvExportHtml();
  assert.equal(app.elements.pvExportHtml.disabled, true);
  assert.equal(app.elements.pvExportAlbum.disabled, true);
  app.actions.pvExportHtml();
  assert.equal(requests.length, 2);
  resolve({ ok: false, status: 500, json: async () => ({ error: "fixture failure" }) });
  await new Promise((done) => setImmediate(done));
  assert.match(app.elements.pvExportMsg.textContent, /fixture failure/);
  assert.equal(app.elements.pvExportMsg.dataset.kind, "error");
  assert.equal(timers.length, 0);
  assert.equal(app.elements.pvExportHtml.disabled, false);
  app.actions.pvDismissMsg();
  assert.equal(app.elements.pvExportMsg.textContent, "");
});

test("render failures remain visible with the previous preview dimmed", async () => {
  let calls = 0;
  const app = preview(async () => ++calls === 1 ? response("Chart") : { ok: false, status: 503, text: async () => "Unavailable" });
  await app.render();
  app.loadFrame();
  await app.render();
  assert.match(app.elements.previewFrame.srcdoc, /Chart$/);
  assert.equal(app.elements.previewFrame.style.opacity, "0.55");
  assert.match(app.elements.pvPreviewMsg.textContent, /Preview failed.*503/);
  assert.equal(app.elements.pvPreviewMsg.dataset.kind, "error");
  assert.equal(app.elements.pvExportPdf.disabled, true);
});

test("a delayed frame load does not clear a source failure", async () => {
  const app = preview(async (path) => path.startsWith("/api/render-doc") ? response("Chart") :
    { ok: false, text: async () => "source unavailable" });
  app.elements.pvSource.checked = true;
  await app.render();
  assert.match(app.elements.pvPreviewMsg.textContent, /source unavailable/);
  app.loadFrame();
  assert.match(app.elements.pvPreviewMsg.textContent, /source unavailable/);
  assert.equal(app.elements.pvPreviewMsg.dataset.kind, "error");
});

test("Classic Songbook puts the layout options away and gives them back unchanged", async () => {
  const requests = [];
  const app = preview(async (path) => {
    requests.push(path);
    return path.startsWith("/api/export") ? { ok: false, status: 404, json: async () => ({ error: "test" }) } : response("Chart");
  });
  const ids = ["pvDict", "pvBars", "pvDiagrams"], labels = ids.map(() => ({ hidden: false }));
  ids.forEach((id, i) => { app.elements[id].closest = () => labels[i]; });
  Object.assign(app.elements.pvDict, { value: "per_name" });
  Object.assign(app.elements.pvBars, { value: "6" });
  Object.assign(app.elements.pvDiagrams, { value: "both" });
  app.elements.pvStyle.value = "classic";
  app.elements.pvSource.checked = true;
  await app.render();
  app.loadFrame();
  assert.match(requests[0], /render-doc[?]style=classic&/);
  assert.match(requests[1], /chordmark-doc/, "source still works");
  assert.deepEqual(labels.map((label) => label.hidden), [true, true, true]);
  assert.deepEqual(ids.map((id) => app.elements[id].disabled), [true, true, true]);

  app.wireExport();
  app.actions.pvExportHtml();
  await new Promise((done) => setImmediate(done));
  assert.match(requests.at(-1), /export-doc.*style=classic/);
  app.actions.pvExportAlbum();
  await new Promise((done) => setImmediate(done));
  assert.match(requests.at(-1), /export-album.*dict=per_name&diagrams=both&bars=6/);
  assert.doesNotMatch(requests.at(-1), /classic/);

  app.elements.pvStyle.value = "target";
  await app.render();
  assert.deepEqual(labels.map((label) => label.hidden), [false, false, false]);
  assert.deepEqual(ids.map((id) => app.elements[id].disabled), [false, false, false]);
  assert.deepEqual(ids.map((id) => app.elements[id].value), ["per_name", "6", "both"]);
  app.elements.pvStyle.value = "fork";
  await app.render();
  assert.deepEqual(ids.map((id) => app.elements[id].disabled), [true, false, false]);
});

test("the style list offers Classic Songbook last", () => {
  const html = readFileSync(join(__dirname, "../../scripts/qa_static/index.html"), "utf8");
  const select = /<select id="pvStyle">(.*?)<\/select>/.exec(html)[1];
  assert.deepEqual([...select.matchAll(/value="(\w+)">([^<]+)/g)].map((m) => [m[1], m[2]]),
    [["fork", "Chord Chart"], ["target", "Lead Sheet"], ["classic", "Classic Songbook"]]);
});

const LAYOUT = { pvFont: "font", pvSpacing: "spacing", pvDiagramSize: "diagramsize", pvMargins: "margins" };

function layoutPreview(fetch, saved = null) {
  const store = new Map(saved ? [["qaClassicLayout", saved]] : []);
  const timers = new Map();
  let nextTimer = 0;
  const app = preview(fetch, {}, {
    localStorage: { getItem: (key) => store.get(key) ?? null, setItem: (key, value) => store.set(key, value) },
    setTimeout: (callback) => { timers.set(++nextTimer, callback); return nextTimer; },
    clearTimeout: (id) => timers.delete(id),
  });
  const events = {};
  const control = (id, extra = {}) => {
    app.elements[id] = { attributes: {}, setAttribute(name, value) { this.attributes[name] = value; },
      addEventListener: (_event, handler) => { events[id] = handler; }, ...extra };
  };
  const classes = new Set();
  control("pvLayout", { classList: { toggle: (name) => classes.delete(name) ? false : !!classes.add(name) } });
  control("pvLayoutToggle");
  control("pvLayoutReset");
  control("pvClassicBars");
  Object.keys(LAYOUT).forEach((id) => { control(id); control(`${id}Value`); });
  app.elements.pvStyle.value = "classic";
  app.wireExport();
  return { ...app, store, timers, classes, reset: () => events.pvLayoutReset(), toggle: () => events.pvLayoutToggle(),
    drag: (id, value) => { app.elements[id].value = String(value); events[id](); },
    tick: async () => {
      const pending = [...timers.values()];
      timers.clear();
      pending.forEach((callback) => callback());
      await new Promise((done) => setImmediate(done));
    } };
}

test("layout sliders appear and send their values only for Classic Songbook", async () => {
  const requests = [];
  const app = layoutPreview(async (path) => { requests.push(path); return response("Chart"); });
  await app.render();
  assert.equal(app.elements.pvLayout.hidden, false);
  assert.match(requests[0], /style=classic.*&font=100&spacing=100&diagramsize=100&margins=100$/);
  for (const style of ["fork", "target"]) {
    app.elements.pvStyle.value = style;
    await app.render();
    assert.equal(app.elements.pvLayout.hidden, true);
    assert.doesNotMatch(requests.at(-1), /font=|spacing=|diagramsize=|margins=/);
  }
});

test("a drag renders once with the last value, holds exports, and leaves the song alone", async () => {
  const requests = [];
  const app = layoutPreview(async (path) => {
    requests.push(path);
    return path.startsWith("/api/export") ? { ok: false, status: 404, json: async () => ({ error: "test" }) }
      : response(path.startsWith("/api/render-doc") ? "Chart" : "C . . .");
  });
  const song = JSON.stringify(app.state.doc);
  app.elements.pvSource.checked = true;
  await app.render();
  app.loadFrame();
  let scrolled = null;
  app.elements.previewFrame.contentWindow = { scrollY: 420, scrollTo: (_x, y) => { scrolled = y; } };
  requests.length = 0;
  app.drag("pvFont", 105);
  app.drag("pvFont", 115);
  assert.equal(app.elements.pvFontValue.textContent, "115%");
  assert.equal(app.elements.pvFont.attributes["aria-valuetext"], "115%");
  assert.equal(app.elements.pvExportHtml.disabled, true);
  app.actions.pvExportHtml();
  assert.equal(requests.length, 0);
  await app.tick();
  assert.equal(app.elements.cmSource.value, "C . . .");
  assert.equal(requests.length, 1, "the unchanged source is not fetched again");
  assert.match(requests[0], /render-doc.*&font=115&/);
  assert.equal(app.elements.previewFrame.style.opacity, "1", "no flicker while dragging");
  app.loadFrame();
  assert.equal(scrolled, 420);
  app.actions.pvExportHtml();
  assert.match(requests.at(-1), /export-doc.*style=classic.*&font=115&spacing=100&diagramsize=100&margins=100$/);
  assert.equal(JSON.stringify(app.state.doc), song);
  assert.equal(app.state.dirty, undefined);
});

test("a response from before the latest slider move is ignored", async () => {
  const waiting = [];
  const app = layoutPreview((path) => new Promise((done) => waiting.push({ path, done })));
  const first = app.render();
  app.drag("pvMargins", 60);
  waiting[0].done(response("old margins"));
  await first;
  assert.equal(app.elements.previewFrame.srcdoc, undefined);
  assert.equal(app.elements.pvExportHtml.disabled, true);
  await app.tick();
  assert.match(waiting[1].path, /margins=60$/);
  waiting[1].done(response("new margins"));
  await new Promise((done) => setImmediate(done));
  assert.match(app.elements.previewFrame.srcdoc, /new margins$/);
});

test("leaving Preview or changing style drops a waiting slider render", async () => {
  const requests = [];
  const app = layoutPreview(async (path) => { requests.push(path); return response("Chart"); });
  app.drag("pvSpacing", 140);
  app.state.activeView = "bars";
  await app.tick();
  assert.equal(requests.length, 0);
  app.state.activeView = "preview";
  app.drag("pvSpacing", 150);
  app.elements.pvStyle.value = "target";
  await app.render();
  await app.tick();
  assert.equal(requests.length, 1);
  assert.match(requests[0], /style=target/);
});

test("layout preferences are restored, checked, and reset", async () => {
  const requests = [];
  const app = layoutPreview(async (path) => { requests.push(path); return response("Chart"); },
    '{"font":120,"spacing":9000,"diagramsize":"90","margins":70}');
  await app.render();
  assert.match(requests[0], /&font=120&spacing=100&diagramsize=100&margins=70$/);
  assert.equal(app.elements.pvMargins.value, "70");
  app.reset();
  assert.deepEqual(JSON.parse(app.store.get("qaClassicLayout")), { font: 100, spacing: 100, diagramsize: 100, margins: 100 });
  await app.tick();
  assert.match(requests.at(-1), /&font=100&spacing=100&diagramsize=100&margins=100$/);
  app.reset();
  assert.equal(app.timers.size, 0, "resetting the defaults does nothing");
  assert.match((layoutPreview(async () => response("Chart"), "not json")).elements.pvFontValue.textContent, /^100%$/);
});

test("each layout slider is labelled and keeps to the range the server accepts", () => {
  const html = readFileSync(join(__dirname, "../../scripts/qa_static/index.html"), "utf8");
  for (const [id, low, high] of [["pvFont", 80, 130], ["pvSpacing", 70, 160], ["pvDiagramSize", 75, 125], ["pvMargins", 50, 150]]) {
    assert.match(html, new RegExp(`<label for="${id}">[^<]+</label>`));
    assert.match(html, new RegExp(`<input type="range" id="${id}" min="${low}" max="${high}" step="5" value="100"`));
  }
});

test("the Layout button folds the sliders and is offered only for Classic Songbook", async () => {
  const app = layoutPreview(async () => response("Chart"));
  await app.render();
  assert.equal(app.elements.pvLayoutToggle.hidden, false);
  app.toggle();
  assert.equal(app.classes.has("open"), true);
  assert.equal(app.elements.pvLayoutToggle.attributes["aria-expanded"], "true");
  app.toggle();
  assert.equal(app.classes.has("open"), false);
  assert.equal(app.elements.pvLayoutToggle.attributes["aria-expanded"], "false");
  app.elements.pvStyle.value = "target";
  await app.render();
  assert.equal(app.elements.pvLayoutToggle.hidden, true);
});

test("small screens keep a readable chart with the sliders folded behind the Layout button", () => {
  const css = readFileSync(join(__dirname, "../../scripts/qa_static/qa_base.css"), "utf8");
  const html = readFileSync(join(__dirname, "../../scripts/qa_static/index.html"), "utf8");
  assert.match(css, /\.cmsplit\{[^}]*flex:1 0 160px;min-height:160px\}/);
  const start = css.indexOf("@media (max-width:760px),(max-height:560px){");
  assert.ok(start > 0);
  const small = css.slice(start, css.indexOf("\n}", start));
  assert.match(small, /#pvLayoutToggle\{display:inline-block\}/);
  assert.match(small, /\.pv-layout:not\(\.open\)\{display:none\}/);
  assert.ok(css.indexOf("#pvLayoutToggle{display:none}") < start, "larger screens show the sliders without a button");
  assert.match(html, /id="pvLayoutToggle"[^>]*aria-expanded="false" aria-controls="pvLayout"/);
  assert.match(/<div class="pv-export-menu">([\s\S]*?)<\/div>/.exec(html)[1], /id="pvExportAlbum"/);
});

test("Bars per line is sent only when set, and only for Classic Songbook", async () => {
  const requests = [];
  const app = layoutPreview(async (path) => {
    requests.push(path);
    return path.startsWith("/api/export") ? { ok: false, status: 404, json: async () => ({ error: "test" }) } : response("Chart");
  });
  const song = JSON.stringify(app.state.doc);
  await app.render();
  assert.equal(app.elements.pvClassicBars.value, "");
  assert.doesNotMatch(requests[0], /classicbars/);
  app.loadFrame();
  app.drag("pvClassicBars", 6);
  assert.equal(app.timers.size, 0, "a single choice does not wait");
  assert.equal(requests.length, 2);
  assert.match(requests[1], /style=classic.*&bars=4&font=100&spacing=100&diagramsize=100&margins=100&classicbars=6$/);
  assert.equal(app.elements.pvExportHtml.disabled, true);
  await new Promise((done) => setImmediate(done));
  app.loadFrame();
  app.actions.pvExportHtml();
  assert.match(requests.at(-1), /export-doc.*style=classic.*&bars=4&.*&classicbars=6$/);
  await new Promise((done) => setImmediate(done));
  app.actions.pvExportAlbum();
  assert.match(requests.at(-1), /export-album.*&bars=4$/);
  await new Promise((done) => setImmediate(done));
  for (const style of ["fork", "target"]) {
    app.elements.pvStyle.value = style;
    await app.render();
    assert.match(requests.at(-1), /&bars=4$/);
  }
  assert.equal(JSON.stringify(app.state.doc), song);
});

test("a newer Bars per line choice wins over a waiting slider and a late response", async () => {
  const waiting = [];
  const app = layoutPreview((path) => new Promise((done) => waiting.push({ path, done })));
  app.drag("pvFont", 120);
  app.drag("pvClassicBars", 3);
  assert.equal(app.timers.size, 0, "the waiting slider render is folded in");
  app.drag("pvClassicBars", 5);
  assert.match(waiting[0].path, /&font=120&.*&classicbars=3$/);
  assert.match(waiting[1].path, /&font=120&.*&classicbars=5$/);
  waiting[1].done(response("five"));
  await new Promise((done) => setImmediate(done));
  waiting[0].done(response("three"));
  await new Promise((done) => setImmediate(done));
  assert.match(app.elements.previewFrame.srcdoc, /five$/);
});

test("Bars per line is restored, resets to Auto, and ignores unusable saved values", async () => {
  const requests = [];
  const fetch = async (path) => { requests.push(path); return response("Chart"); };
  const app = layoutPreview(fetch, '{"font":100,"spacing":100,"diagramsize":100,"margins":100,"classicbars":16}');
  assert.equal(app.elements.pvClassicBars.value, "16");
  await app.render();
  assert.match(requests.at(-1), /&classicbars=16$/);
  app.drag("pvMargins", 90);
  assert.equal(JSON.parse(app.store.get("qaClassicLayout")).classicbars, 16);
  app.reset();
  assert.equal(app.elements.pvClassicBars.value, "");
  assert.equal("classicbars" in JSON.parse(app.store.get("qaClassicLayout")), false);
  assert.doesNotMatch(requests.at(-1), /classicbars/);
  app.drag("pvClassicBars", 2);
  app.drag("pvClassicBars", "");
  assert.doesNotMatch(requests.at(-1), /classicbars/);
  for (const bad of ["0", "17", "4.5", '"4"', "null", "true", "[4]", "{}"]) {
    const other = layoutPreview(fetch, `{"font":110,"classicbars":${bad}}`);
    assert.equal(other.elements.pvClassicBars.value, "", bad);
    assert.equal(other.elements.pvFontValue.textContent, "110%");
  }
  assert.equal(layoutPreview(fetch, "null").elements.pvClassicBars.value, "");
});

test("the Bars per line list is labelled and offers Auto then 1 to 16", () => {
  const html = readFileSync(join(__dirname, "../../scripts/qa_static/index.html"), "utf8");
  assert.match(html, /<label for="pvClassicBars">Bars per line<\/label>/);
  const list = /<select id="pvClassicBars"[^>]*>(.*?)<\/select>/.exec(html)[1];
  assert.deepEqual([...list.matchAll(/<option[^>]*>([^<]+)/g)].map((match) => match[1]),
    ["Auto", ...Array.from({ length: 16 }, (_, index) => String(index + 1))]);
});
