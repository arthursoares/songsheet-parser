// Tab switching + the Review, Preview (render/source/exports), and JSON
// (CodeMirror) views.
function showView(which, resume) {
  const retry = resume || (() => showView(which));
  if (!state.doc && which !== "shapes" && which !== "queue") which = "bars";
  if (state.activeView === "lyrics" && which !== "lyrics" &&
      typeof confirmLyricDraftDiscard === "function" && !confirmLyricDraftDiscard(retry)) return false;
  if (state.activeView === "chordReview" && which !== "chordReview" &&
      $("editor").classList.contains("editor-inline")) {
    if (state.doc && !confirmChordDraftDiscard(retry)) return false;
    closeChordEditor();
  }
  if (state.activeView === "dict" && which !== "dict" && typeof window !== "undefined" &&
      window.DraftGuard?.confirmLeave?.(retry) === false) return false;
  if (state.activeView === "json" && which !== "json" && hasUnappliedJsonEdits()) {
    if (!confirmJsonDraftDiscard(retry)) return false;
    resetJsonEditorState();
  }
  const wasChordReview = state.activeView === "chordReview";
  const wasShapes = state.activeView === "shapes";
  const queue = which === "queue", wasQueue = state.activeView === "queue";
  if (which === "shapes" && !wasShapes) state.lastSongView = state.activeView;
  const shapes = which === "shapes";
  const reviewing = which === "chordReview";
  if (state.activeView === "lyrics" && which !== "lyrics" &&
      typeof stopLyricResize === "function") stopLyricResize();
  if (state.activeView === "harmony" && which !== "harmony" &&
      typeof hmStopPlayback === "function") hmStopPlayback();
  if (state.activeView === "preview" && which !== "preview") setPreviewSnapshot(null);
  if (wasQueue && !queue) window.ReviewQueue?.leave?.(which);
  state.activeView = which;
  state.phoneScan = false;
  if (typeof hmSyncBackLink === "function") hmSyncBackLink();
  if ($("barsDisplay")) $("barsDisplay").hidden = which !== "bars";
  $("shapes")?.classList.toggle("hidden", !shapes);
  $("bars").classList.toggle("hidden", which !== "bars" && !reviewing);
  $("chordReview").classList.toggle("hidden", !reviewing);
  $("reviewQueue")?.classList.toggle("hidden", !queue);
  $("chordReviewToggle").classList.toggle("active", reviewing);
  $("chordReviewToggle").setAttribute("aria-pressed", String(reviewing));
  $("chordReviewToggle").disabled = !state.doc || !state.doc.songs?.length;
  if (!reviewing) $("flagCount").textContent = String(state.flags?.length || 0);
  $("editor").classList.toggle("hidden", which !== "bars" && !reviewing);
  $("lyrics").classList.toggle("hidden", which !== "lyrics");
  $("review").classList.toggle("hidden", which !== "review");
  $("dict").classList.toggle("hidden", which !== "dict");
  $("harmony").classList.toggle("hidden", which !== "harmony");
  $("preview").classList.toggle("hidden", which !== "preview");
  $("json").classList.toggle("hidden", which !== "json");
  const tabs = document.querySelectorAll?.(".viewtabs") || [];
  for (const [id, view] of [
    ["tabBars", "bars"], ["tabLyrics", "lyrics"], ["tabSongDict", "dict"],
    ["tabQueue", "queue"], ["reviewStep", "chordReview"], ["tabDict", "dict"], ["workspaceShapes", "shapes"],
    ["tabHarmony", "harmony"], ["tabPreview", "preview"],
    ["tabReview", "review"], ["tabJson", "json"],
  ]) {
    const tab = $(id);
    if (!tab) continue;
    tab.classList.toggle("active", which === view);
    tab.disabled = !state.doc && !["bars", "shapes", "queue"].includes(view);
    if (id !== "tabSongDict" && ["review", "json", "queue", "chordReview", "dict", "shapes"].includes(view)) {
      if (which === view) tab.setAttribute("aria-current", "page"); else tab.removeAttribute?.("aria-current");
      continue; // plain buttons, not tabs
    }
    tab.setAttribute("aria-selected", String(which === view));
    tab.tabIndex = which === view ? 0 : -1;
  }
  // A tab list always keeps one stop, even while another workspace is open.
  tabs.forEach((group) => {
    const items = [...group.querySelectorAll("button")];
    if (!items.some((tab) => tab.tabIndex === 0)) (items.find((tab) => !tab.disabled) || items[0]).tabIndex = 0;
  });
  if (typeof Shell === "object") Shell.sync(which);
  if (typeof updateChordReviewEntryPoint === "function") updateChordReviewEntryPoint();
  if (typeof Shell === "object" || wasChordReview !== reviewing || wasShapes !== shapes || wasQueue !== queue) applyLayoutToggles();
  if (wasChordReview && !reviewing) syncChordChip(null);
  if (which === "lyrics") renderLyrics();
  if (which === "review") renderReview();
  if (which === "dict") renderDict();
  if (which === "harmony") renderHarmony();
  if (which === "preview") renderPreview();
  if (which === "json") renderJson();
  if (shapes) renderShapes();
  if (queue) window.ReviewQueue?.show?.(!wasQueue);
}

async function openShapesForEntry(si, bi, ei) {
  if (state.dirty) {
    $("edErr").textContent = "Save the song before looking up its shape.";
    return;
  }
  const { album, file, songRevision } = state;
  const params = new URLSearchParams({
    album, file, song_index: "0", si, bi, ei, revision: songRevision || "",
  });
  if (showView("shapes", () => openShapesForEntry(si, bi, ei)) === false) return;
  const hasShapesUI = typeof shapesUI === "object" && shapesUI !== null;
  if (hasShapesUI) {
    shapesUI.detailGeneration += 1;
    shapesUI.detailPending = true;
    shapesUI.detail = null;
    shapesUI.selected?.clear();
    if (typeof syncShapeControls === "function") syncShapeControls();
  }
  const detailGeneration = hasShapesUI ? shapesUI.detailGeneration : 0;
  const isCurrent = () => state.activeView === "shapes" && state.album === album &&
    state.file === file && (!hasShapesUI || shapesUI.detailGeneration === detailGeneration);
  const detailEl = typeof $ === "function" ? $("shapeDetail") : null;
  const reportStatus = (msg, kind) => {
    if (typeof setShapeStatus === "function") setShapeStatus(msg, kind);
  };
  const loadingHtml = (seconds = 0) =>
    `<div class="shape-empty">Finding matching shape in library index (first run may take 10–60s)…${seconds > 0 ? ` (${seconds}s)` : ""}</div>`;
  if (detailEl) detailEl.innerHTML = loadingHtml(0);
  reportStatus("Finding matching shape in library index…");
  const startedAt = Date.now();
  const timer = setInterval(() => {
    if (!isCurrent()) return;
    const seconds = Math.max(1, Math.floor((Date.now() - startedAt) / 1000));
    if (detailEl) detailEl.innerHTML = loadingHtml(seconds);
    reportStatus(`Finding matching shape in library index… (${seconds}s)`);
  }, 1000);
  try {
    const result = await api(`/api/shapes/entry?${params}`);
    if (!isCurrent()) return;
    if (!result || result.error) throw new Error(result?.error || "Could not locate matching shape.");
    clearInterval(timer);
    if (hasShapesUI && shapesUI.detailGeneration === detailGeneration) {
      shapesUI.detailPending = false;
    }
    if (typeof openShapeGroup === "function") {
      await openShapeGroup(result.id, { library: true });
    }
  } catch (error) {
    if (isCurrent()) {
      const msg = String(error?.message || error || "Could not locate matching shape.");
      if (detailEl) {
        const safe = typeof esc === "function"
          ? esc(msg)
          : msg.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
        detailEl.innerHTML = `<div class="shape-error">${safe}</div>`;
      }
      reportStatus(msg, "error");
    }
  } finally {
    clearInterval(timer);
    if (hasShapesUI && shapesUI.detailGeneration === detailGeneration) {
      shapesUI.detailPending = false;
      if (typeof syncShapeControls === "function") syncShapeControls();
    }
  }
}

// ---- Raw JSON editor tab (CodeMirror 5) ----
// A CodeMirror instance backs the JSON tab: 2-space soft tabs, syntax coloring,
// and a custom live JSON linter (gutter markers + inline squiggle) that runs as
// you type. The existing Apply-time shape guard is unchanged. We mirror the
// editor's text into the hidden #jsonSource textarea so any legacy reader still
// works, but jsonGet()/jsonSet() are the canonical accessors.
let jsonCM = null;
let jsonDirty = false;
let jsonBaselineText = "";
let jsonHasBaseline = false;
let jsonValidateTimer = null;
let jsonLastErrPos = null;
let jsonMsgWired = false;

function clearJsonValidateTimer() {
  if (jsonValidateTimer) {
    if (typeof clearTimeout === "function") clearTimeout(jsonValidateTimer);
    jsonValidateTimer = null;
  }
}

function hasUnappliedJsonEdits() {
  return Boolean(state.doc && (jsonDirty || (jsonHasBaseline && jsonGet() !== jsonBaselineText)));
}

function updateJsonDirtyBadge() {
  const badge = $("jsonDirtyBadge");
  if (!badge) return;
  const dirty = hasUnappliedJsonEdits();
  badge.hidden = !dirty;
  badge.classList?.toggle("hidden", !dirty);
}

function updateJsonDirtyState() {
  jsonDirty = Boolean(state.doc && jsonHasBaseline && jsonGet() !== jsonBaselineText);
  updateJsonDirtyBadge();
  return jsonDirty;
}

function resetJsonEditorState() {
  clearJsonValidateTimer();
  jsonHasBaseline = false;
  jsonBaselineText = "";
  jsonDirty = false;
  jsonLastErrPos = null;
  jsonSet("");
  updateJsonDirtyState();
  jsonMsg("", "");
}

function posFromTextIndex(text, index) {
  const clamped = Math.max(0, Math.min(index, text.length));
  let line = 0;
  let lastNl = -1;
  for (let i = 0; i < clamped; i += 1) {
    if (text.charCodeAt(i) === 10) {
      line += 1;
      lastNl = i;
    }
  }
  return { line, ch: clamped - lastNl - 1 };
}

// Derive a {line, ch} CodeMirror position from a JSON.parse error message.
// V8 reports "... at position N", Firefox reports "line L column C".
// Return null when the runtime (e.g. Safari) omits position details.
function jsonErrPos(cm, msg) {
  let m = /line (\d+) column (\d+)/i.exec(msg);
  if (m) return { line: Math.max(0, +m[1] - 1), ch: Math.max(0, +m[2] - 1) };
  m = /position (\d+)/i.exec(msg);
  if (m) {
    const idx = +m[1];
    if (cm && typeof cm.posFromIndex === "function") return cm.posFromIndex(idx);
    return posFromTextIndex(jsonGet(), idx);
  }
  return null;
}

// Custom CM lint helper: parse the text; on failure return one error annotation
// at the derived position (covering to end-of-line so it's visible).
function jsonLinter(text) {
  if (!text.trim()) return [];
  try { JSON.parse(text); return []; }
  catch (e) {
    const msg = String(e.message || e);
    const cm = jsonCM;
    const pos = cm ? jsonErrPos(cm, msg) : null;
    const from = pos || { line: 0, ch: 0 };
    const to = cm
      ? { line: from.line, ch: (cm.getLine(from.line) || "").length }
      : { line: from.line, ch: from.ch + 1 };
    return [{ from, to, message: msg, severity: "error" }];
  }
}

function jumpToJsonError() {
  if (!jsonCM || !jsonLastErrPos) return false;
  if (typeof jsonCM.focus === "function") jsonCM.focus();
  if (typeof jsonCM.setCursor === "function") jsonCM.setCursor(jsonLastErrPos);
  if (typeof jsonCM.scrollIntoView === "function") jsonCM.scrollIntoView(jsonLastErrPos, 80);
  return true;
}

function wireJsonMsgJump() {
  if (jsonMsgWired) return;
  const el = $("jsonMsg");
  if (!el || typeof el.addEventListener !== "function") return;
  jsonMsgWired = true;
  el.addEventListener("click", jumpToJsonError);
  el.addEventListener("keydown", (event) => {
    if (!jsonLastErrPos || !["Enter", " "].includes(event.key)) return;
    event.preventDefault();
    jumpToJsonError();
  });
}

// Lazily build the CodeMirror instance over #jsonEditor.
function ensureJsonCM() {
  if (jsonCM || typeof CodeMirror === "undefined") return jsonCM;
  CodeMirror.registerHelper("lint", "json", jsonLinter);
  jsonCM = CodeMirror($("jsonEditor"), {
    screenReaderLabel: "Song JSON editor",
    value: "",
    mode: { name: "javascript", json: true },
    theme: "material-darker",
    lineNumbers: true,
    tabSize: 2,
    indentUnit: 2,
    indentWithTabs: false,
    smartIndent: true,
    matchBrackets: true,
    autoCloseBrackets: true,
    styleActiveLine: false,
    lint: { getAnnotations: jsonLinter, async: false, lintOnChange: true, delay: 250 },
    gutters: ["CodeMirror-lint-markers", "CodeMirror-linenumbers"],
    extraKeys: {
      // 2-space soft tab; indent a multi-line selection.
      Tab(cm) {
        if (cm.somethingSelected()) cm.indentSelection("add");
        else cm.replaceSelection("  ", "end");
      },
      "Shift-Tab"(cm) { cm.indentSelection("subtract"); },
      // ⌘S / Ctrl+S → apply unapplied JSON edits first, then Save.
      "Cmd-S"() {
        if (hasUnappliedJsonEdits() && !jsonApply()) return;
        if (typeof save === "function") save();
      },
      "Ctrl-S"() {
        if (hasUnappliedJsonEdits() && !jsonApply()) return;
        if (typeof save === "function") save();
      },
      // ⌘Enter / Ctrl+Enter → Apply JSON edits to model.
      "Cmd-Enter"() { jsonApply(); },
      "Ctrl-Enter"() { jsonApply(); },
      "Cmd-F": "findPersistent",
      "Ctrl-F": "findPersistent",
    },
  });
  // Live validity feedback as the user types (debounced ~250ms), in addition to
  // the gutter lint markers. Mirror text into the hidden textarea and update
  // unapplied-edit state synchronously.
  jsonCM.on("change", () => {
    const ta = $("jsonSource");
    if (ta) ta.value = jsonCM.getValue();
    updateJsonDirtyState();
    clearJsonValidateTimer();
    jsonValidateTimer = setTimeout(jsonValidateLive, 250);
  });
  wireJsonMsgJump();
  return jsonCM;
}

// Canonical text accessors (CM if present, else the textarea fallback).
function jsonGet() {
  if (jsonCM) return jsonCM.getValue();
  const ta = $("jsonSource");
  return ta ? ta.value : "";
}
function jsonSet(text) {
  if (jsonCM) jsonCM.setValue(text);
  const ta = $("jsonSource");
  if (ta) ta.value = text;
  clearJsonValidateTimer();
}

function setJsonSyntaxError(prefix, err) {
  const msg = String((err && err.message) || err);
  const pos = jsonErrPos(jsonCM, msg);
  jsonLastErrPos = pos;
  const loc = pos ? ` (line ${pos.line + 1}, col ${pos.ch + 1})` : "";
  jsonMsg(`${prefix}${msg}${loc}`, "err");
}

// Debounced validity readout shown in #jsonMsg while typing.
function jsonValidateLive() {
  const text = jsonGet();
  if (!text.trim()) {
    jsonLastErrPos = null;
    jsonMsg("", "");
    updateJsonDirtyState();
    return;
  }
  try {
    JSON.parse(text);
    jsonLastErrPos = null;
    jsonMsg("valid ✓", "ok");
  } catch (e) {
    setJsonSyntaxError("invalid — ", e);
  }
  updateJsonDirtyState();
}

// Populate the editor from the CURRENT in-memory document so it reflects
// unsaved edits made in other tabs. Refresh CM (it mis-measures while hidden).
function renderJson() {
  ensureJsonCM();
  wireJsonMsgJump();
  if (!state.doc) {
    resetJsonEditorState();
    if (jsonCM) jsonCM.refresh();
    return;
  }
  if (hasUnappliedJsonEdits()) {
    updateJsonDirtyBadge();
    if (jsonCM) setTimeout(() => jsonCM.refresh(), 0);
    return;
  }
  const text = JSON.stringify(state.doc, null, 2);
  jsonBaselineText = text;
  jsonHasBaseline = true;
  jsonLastErrPos = null;
  jsonSet(text);
  updateJsonDirtyState();
  jsonMsg("", "");
  if (jsonCM) setTimeout(() => jsonCM.refresh(), 0);
}

function jsonMsg(text, cls) {
  const el = $("jsonMsg");
  if (!el) return;
  const jumpable = cls === "err" && Boolean(jsonLastErrPos);
  el.textContent = text;
  el.className = (cls || "muted") + (jumpable ? " jumpable" : "");
  el.title = jumpable ? "Click to jump to error" : "";
  el.setAttribute("role", jumpable ? "button" : "status");
  el.tabIndex = jumpable ? 0 : -1;
}

// Reload: repopulate from state.doc, confirming if unapplied edits exist.
function confirmJsonDraftDiscard(resume) {
  if (!hasUnappliedJsonEdits()) return true;
  if (typeof guardUnsavedChanges === "function") return guardUnsavedChanges({
    message: "Apply your JSON edits before continuing?",
    apply: jsonApply,
    discard: resetJsonEditorState,
    resume,
  });
  return typeof confirm !== "function" || confirm("Discard unapplied JSON edits?");
}

function jsonReload() {
  if (!confirmJsonDraftDiscard(jsonReload)) {
    return;
  }
  if (!state.doc) { resetJsonEditorState(); return; }
  const text = JSON.stringify(state.doc, null, 2);
  jsonBaselineText = text;
  jsonHasBaseline = true;
  jsonLastErrPos = null;
  jsonSet(text);
  updateJsonDirtyState();
  jsonMsg("", "");
}

// Format: pretty-print the editor text if it parses, preserving CodeMirror undo
// history and cursor/scroll position; otherwise show the error untouched.
function jsonFormat() {
  let parsed;
  try {
    parsed = JSON.parse(jsonGet());
  } catch (e) {
    setJsonSyntaxError("invalid — ", e);
    return;
  }
  const formatted = JSON.stringify(parsed, null, 2);
  if (jsonCM) {
    if (jsonCM.getValue() !== formatted) {
      const cursor = typeof jsonCM.getCursor === "function" ? jsonCM.getCursor() : null;
      const scroll = typeof jsonCM.getScrollInfo === "function" ? jsonCM.getScrollInfo() : null;
      const lastLine = jsonCM.lastLine();
      const endCh = (jsonCM.getLine(lastLine) || "").length;
      const applyReplace = () => {
        jsonCM.replaceRange(formatted, { line: 0, ch: 0 }, { line: lastLine, ch: endCh }, "+format");
        if (cursor) {
          const maxLine = jsonCM.lastLine();
          const line = Math.min(cursor.line, maxLine);
          const ch = Math.min(cursor.ch, (jsonCM.getLine(line) || "").length);
          jsonCM.setCursor({ line, ch });
        }
        if (scroll && typeof jsonCM.scrollTo === "function") {
          jsonCM.scrollTo(scroll.left, scroll.top);
        }
      };
      if (typeof jsonCM.operation === "function") jsonCM.operation(applyReplace);
      else applyReplace();
      clearJsonValidateTimer();
    }
  } else {
    const ta = $("jsonSource");
    if (ta) ta.value = formatted;
  }
  jsonLastErrPos = null;
  updateJsonDirtyState();
  jsonMsg("formatted ✓", "ok");
}

function jsonEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (!jsonEqual(a[i], b[i])) return false;
    }
    return true;
  }
  const keysA = Object.keys(a).filter((k) => a[k] !== undefined);
  const keysB = Object.keys(b).filter((k) => b[k] !== undefined);
  if (keysA.length !== keysB.length) return false;
  for (const k of keysA) {
    if (!Object.prototype.hasOwnProperty.call(b, k) || b[k] === undefined || !jsonEqual(a[k], b[k])) {
      return false;
    }
  }
  return true;
}

// Apply: parse + shape-guard, then swap state.doc and re-render. If re-render
// throws (structurally bad doc), restore the pre-apply snapshot so the app
// can't be left broken. Does NOT save — Save persists + schema-validates.
function jsonApply() {
  if (!state.doc) return false;
  let parsed;
  try {
    parsed = JSON.parse(jsonGet());
  } catch (e) {
    setJsonSyntaxError("", e);
    return false;
  }
  const shapeOk = parsed && parsed.document && Array.isArray(parsed.songs)
    && parsed.songs[0] && Array.isArray(parsed.songs[0].sections);
  if (!shapeOk) {
    jsonLastErrPos = null;
    jsonMsg("Bad shape: need { document, songs: [ { sections: [...] } ] }", "err");
    return false;
  }
  if (jsonEqual(parsed, state.doc)) {
    jsonBaselineText = jsonGet();
    jsonHasBaseline = true;
    jsonLastErrPos = null;
    updateJsonDirtyState();
    clearJsonValidateTimer();
    jsonMsg(state.dirty ? "no model changes — Save to persist" : "no model changes", "ok");
    return true;
  }
  const wasDirty = Boolean(state.dirty);
  const prevEditVersion = state.editVersion || 0;
  const statusEl = $("saveStatus");
  const prevStatusText = statusEl ? statusEl.textContent : "";
  const prevStatusColor = statusEl && statusEl.style ? statusEl.style.color : "";
  pushUndo();
  state.doc = parsed;
  state.sel = null;
  $("editor")?.classList.remove("open");
  markDirty();
  try {
    rerenderAll();
  } catch (e) {
    // Re-render failed on the new doc — roll back to the snapshot we just pushed.
    state.doc = undoStack.pop();
    state.sel = null;
    state.dirty = wasDirty;
    state.editVersion = prevEditVersion;
    if (statusEl) {
      statusEl.textContent = prevStatusText;
      if (statusEl.style) statusEl.style.color = prevStatusColor;
    }
    try { rerenderAll(); } catch (e2) { /* best-effort recovery */ }
    jsonLastErrPos = null;
    jsonMsg("Could not apply: " + String(e.message || e), "err");
    updateJsonDirtyState();
    return false;
  }
  jsonBaselineText = jsonGet();
  jsonHasBaseline = true;
  jsonLastErrPos = null;
  updateJsonDirtyState();
  clearJsonValidateTimer();
  jsonMsg("applied ✓ — Save to persist", "ok");
  return true;
}

// Switch to Bars, select the flagged chip, and open its editor.
function jumpToFlag(f) {
  jumpToEntry(f);
}

// ---- sequential chord review (the primary navigation) ----
// A full manual pass walks EVERY chord, not just flagged ones. ]/[ step
// through all non-'%' entries in document order, opening the editor on each.

// Ordered coords of every reviewable chord entry ('%' continuations carry no
// name/voicing to verify, so they are skipped).
function entryCoords() {
  const out = [];
  song().sections.forEach((sec, si) =>
    (sec.bars || []).forEach((bar, bi) =>
      bar.forEach((e, ei) => {
        if (e.chord !== "%") out.push({ si, bi, ei });
      })));
  return out;
}

function compareChordCoords(a, b) {
  return a.si - b.si || a.bi - b.bi || a.ei - b.ei;
}

function activeChordSelection() {
  return state.activeView === "chordReview"
    ? chordReviewCoords()[chordReview.index]
    : state.sel;
}

function jumpToEntry(c, { discardDraft = false, reopen = false } = {}) {
  const same = state.sel && compareChordCoords(c, state.sel) === 0;
  const retry = () => jumpToEntry(c, { discardDraft, reopen });
  if (state.activeView !== "chordReview" && !discardDraft && !same && !confirmChordDraftDiscard(retry)) {
    syncChordChip(state.sel, true);
    return;
  }
  if (showView("bars", retry) === false) return;
  if (same && !reopen && $("editor").classList.contains("open")) syncChordChip(c, true);
  else openEditor(c.si, c.bi, c.ei, true);
}

// Step to the next (+1) / previous (-1) chord entry, wrapping. With no
// selection, +1 starts at the first chord and -1 at the last.
function stepEntry(dir, options) {
  if (!state.doc) return;
  const coords = entryCoords();
  if (!coords.length) return;
  let idx = -1;
  if (state.sel) {
    idx = coords.findIndex((c) =>
      c.si === state.sel.si && c.bi === state.sel.bi && c.ei === state.sel.ei);
  }
  if (idx === -1) {
    jumpToEntry(dir > 0 ? coords[0] : coords[coords.length - 1], options);
    return;
  }
  jumpToEntry(coords[(idx + dir + coords.length) % coords.length], options);
}

function stepBar(dir) {
  if (!state.doc) return;
  const coords = entryCoords();
  const selection = activeChordSelection();
  const ordered = dir > 0 ? coords : coords.slice().reverse();
  const adjacent = ordered.find((c) => !selection ||
    dir * (c.si - selection.si || c.bi - selection.bi) > 0);
  if (!adjacent) {
    if (state.activeView === "chordReview") $("chordReviewMessage").textContent = "No more bars with chords in this direction.";
    return;
  }
  const first = coords.find((c) => c.si === adjacent.si && c.bi === adjacent.bi);
  if (state.activeView === "chordReview") selectChordReviewEntry(first);
  else jumpToEntry(first);
}

function stepFlagged(dir) {
  if (!state.doc) return;
  const flags = state.flags;
  if (!flags.length) { showView("review"); return; }
  const ordered = dir > 0 ? flags : flags.slice().reverse();
  const next = ordered.find((f) => !state.sel || dir * compareChordCoords(f, state.sel) > 0);
  jumpToFlag(next || ordered[0]);
}

function nextFlagged() { stepFlagged(1); }
function prevFlagged() { stepFlagged(-1); }

// Copy the generated ChordMark source (current in-memory edits) to the clipboard.
function copyChordmark() {
  const ta = $("cmSource");
  const msg = $("cmCopyMsg");
  const done = () => { msg.textContent = "✓ copied"; setTimeout(() => (msg.textContent = ""), 1500); };
  navigator.clipboard.writeText(ta.value).then(done, () => {
    ta.select(); document.execCommand("copy"); done();
  });
}

// Render the CURRENT in-memory doc (state.doc) — reflects UNSAVED edits, no Save
// required. POSTs the doc to render-doc (POST can't use iframe.src, so srcdoc).
// When the Source toggle is on, also fetch the generated .chordmark source text.
let previewRequest = 0;
let previewSnapshot = null;
let previewLoaded = false;
let previewExportPending = false;
let previewSourceRequest = 0;
const PREVIEW_EXPORTS = {
  pvExportHtml: "html", pvExportChordmark: "chordmark",
  pvExportChordpro: "chordpro",
};

// Classic Songbook page layout. A reading preference kept in this browser; it is
// never written to the song. Percentages: [server field, lowest, highest].
const PREVIEW_LAYOUT_KEY = "qaClassicLayout";
const PREVIEW_LAYOUT_DELAY = 150;
const PREVIEW_LAYOUT = {
  pvFont: ["font", 80, 130], pvSpacing: ["spacing", 70, 160],
  pvDiagramSize: ["diagramsize", 75, 125], pvMargins: ["margins", 50, 150],
};
const previewLayout = { font: 100, spacing: 100, diagramsize: 100, margins: 100 };
// Bars on each Classic line, 1 to 16. Null is Auto: the renderer fits the lines.
const PREVIEW_CLASSIC_BARS_MAX = 16;
let previewClassicBars = null;
let previewLayoutTimer = null;
let previewScroll = 0;
let previewSourceCache = null;

function previewLayoutQuery(style) {
  if (style !== "classic") return "";
  return Object.values(PREVIEW_LAYOUT).map(([field]) => `&${field}=${previewLayout[field]}`).join("") +
    (previewClassicBars === null ? "" : `&classicbars=${previewClassicBars}`);
}

function syncPreviewLayoutControls() {
  for (const [id, [field]] of Object.entries(PREVIEW_LAYOUT)) {
    const reading = `${previewLayout[field]}%`;
    $(id).value = String(previewLayout[field]);
    $(id).setAttribute("aria-valuetext", reading);
    $(`${id}Value`).textContent = reading;
  }
  $("pvClassicBars").value = previewClassicBars === null ? "" : String(previewClassicBars);
}

// The chart on screen is out of date as soon as a value changes, so exports wait
// for the new one. Drags are grouped into one render per short interval;
// single choices render at once.
function previewLayoutChanged(immediate = false) {
  syncPreviewLayoutControls();
  const saved = previewClassicBars === null ? previewLayout : { ...previewLayout, classicbars: previewClassicBars };
  try { localStorage.setItem(PREVIEW_LAYOUT_KEY, JSON.stringify(saved)); }
  catch { /* The layout still applies until the page is closed. */ }
  if (state.activeView !== "preview" || !state.doc || $("pvStyle").value !== "classic") return;
  if (previewLoaded) previewScroll = $("previewFrame").contentWindow?.scrollY || 0;
  previewRequest += 1;
  setPreviewSnapshot(null);
  if (immediate) {
    renderPreview(true);
    return;
  }
  if (previewLayoutTimer !== null) return;
  previewLayoutTimer = setTimeout(() => {
    previewLayoutTimer = null;
    if (state.activeView === "preview") renderPreview(true);
  }, PREVIEW_LAYOUT_DELAY);
}

function wirePreviewLayout() {
  if (!$("pvLayout")) return;
  let saved = null;
  try { saved = JSON.parse(localStorage.getItem(PREVIEW_LAYOUT_KEY)); }
  catch { /* Storage is optional; start from the defaults. */ }
  for (const [id, [field, low, high]] of Object.entries(PREVIEW_LAYOUT)) {
    const value = saved?.[field];
    if (Number.isInteger(value) && value >= low && value <= high) previewLayout[field] = value;
    $(id).addEventListener("input", () => {
      previewLayout[field] = Number($(id).value);
      previewLayoutChanged();
    });
  }
  const validBars = (value) =>
    Number.isInteger(value) && value >= 1 && value <= PREVIEW_CLASSIC_BARS_MAX ? value : null;
  previewClassicBars = validBars(saved?.classicbars);
  $("pvClassicBars").addEventListener("change", () => {
    previewClassicBars = validBars(Number($("pvClassicBars").value));
    previewLayoutChanged(true);
  });
  $("pvLayoutReset").addEventListener("click", () => {
    if (previewClassicBars === null && Object.values(previewLayout).every((value) => value === 100)) return;
    for (const field of Object.keys(previewLayout)) previewLayout[field] = 100;
    previewClassicBars = null;
    previewLayoutChanged(true);
  });
  // Small screens fold the sliders away (see qa_base.css); larger ones always show them.
  $("pvLayoutToggle")?.addEventListener("click", () => {
    const open = $("pvLayout").classList.toggle("open");
    $("pvLayoutToggle").setAttribute("aria-expanded", String(open));
  });
  syncPreviewLayoutControls();
}

function setPreviewSnapshot(snapshot, loaded = false) {
  previewSnapshot = snapshot;
  previewLoaded = loaded;
  syncPreviewExportControls();
}

function syncPreviewExportControls() {
  [...Object.keys(PREVIEW_EXPORTS), "pvExportPdf", "pvExportPng"].forEach((id) => {
    const button = $(id);
    const needsFrame = id === "pvExportPdf" || id === "pvExportPng";
    if (button) button.disabled = previewExportPending || !previewSnapshot || (needsFrame && !previewLoaded);
  });
  if ($("pvExportAlbum")) $("pvExportAlbum").disabled = previewExportPending || !state.album;
}

function previewMessage(text, error = false) {
  const message = $("pvPreviewMsg");
  message.textContent = text;
  if (message.dataset) message.dataset.kind = error ? "error" : "info";
  message.setAttribute?.("role", error ? "alert" : "status");
}

function previewSourceMatches({ docBody, bars }) {
  return previewSourceCache?.docBody === docBody && previewSourceCache.bars === bars;
}

async function togglePreviewSource() {
  const show = $("pvSource").checked;
  $("cmSource").classList.toggle("hidden", !show);
  $("pvSourceBar").classList.toggle("hidden", !show);
  const request = ++previewSourceRequest;
  const snapshot = previewSnapshot;
  if (!show || !snapshot) return;
  const ta = $("cmSource"), copy = $("cmCopy");
  if ($("pvPreviewMsg").dataset?.kind === "error") previewMessage("");
  // The source depends only on the song and bars per line, so restyling reuses it.
  if (!previewSourceMatches(snapshot)) {
    previewSourceCache = { docBody: snapshot.docBody, bars: snapshot.bars, text: undefined, pending: null };
  }
  const cache = previewSourceCache;
  if (cache.text !== undefined) {
    ta.value = cache.text;
    if (copy) copy.disabled = false;
    return;
  }
  ta.value = "Generating source…";
  if (copy) copy.disabled = true;
  try {
    cache.pending ||= (async () => {
      const response = await fetch(`/api/chordmark-doc?bars=${snapshot.bars}`, {
        method: "POST", headers: { "Content-Type": "application/json" }, body: snapshot.docBody,
      });
      const text = await response.text();
      if (!response.ok) throw new Error(text);
      return text;
    })();
    const source = cache.text = await cache.pending;
    if (request !== previewSourceRequest || snapshot !== previewSnapshot) return;
    ta.value = source;
    if (copy) copy.disabled = false;
  } catch (error) {
    cache.pending = null;
    if (request !== previewSourceRequest || snapshot !== previewSnapshot) return;
    ta.value = "";
    previewMessage(`Could not build ChordMark: ${error.message}`, true);
  }
}

// Classic Songbook has its own page layout sliders in place of these options. Their
// values stay as they were for the other styles and for the album export.
function syncPreviewOptions(style) {
  const fixed = style === "classic";
  if ($("pvLayout")) $("pvLayout").hidden = !fixed;
  if ($("pvLayoutToggle")) $("pvLayoutToggle").hidden = !fixed;
  for (const id of ["pvDict", "pvBars", "pvDiagrams"]) {
    const select = $(id), label = select.closest?.("label");
    select.disabled = fixed;
    if (label) label.hidden = fixed;
  }
  if (fixed) return;
  const dictionary = $("pvDict"), inline = $("pvDiagrams").value === "inline";
  dictionary.disabled = style === "fork" || inline;
  dictionary.title = style === "fork" ? "Dictionary grouping is available in Lead Sheet style." :
    inline ? "Dictionary grouping is unavailable for inline-only diagrams." : "Group diagrams by voicing or chord name.";
}

// layoutOnly: a slider moved. Keep the chart, its scroll position, and the toolbar
// steady, so nothing shifts under the pointer while dragging.
async function renderPreview(layoutOnly = false) {
  if (previewLayoutTimer !== null) {
    clearTimeout(previewLayoutTimer);
    previewLayoutTimer = null;
  }
  if (!layoutOnly) previewScroll = 0;
  if (!state.doc) {
    previewRequest += 1;
    setPreviewSnapshot(null);
    $("previewFrame").srcdoc = "";
    $("cmSource").value = "";
    $("pvPreviewMsg").textContent = "No song loaded.";
    return;
  }
  const request = ++previewRequest;
  const { album, file, doc } = state;
  const isCurrent = () => request === previewRequest && state.activeView === "preview" &&
    state.album === album && state.file === file && state.doc === doc;
  setPreviewSnapshot(null);
  const frame = $("previewFrame");
  if (!layoutOnly) {
    if (frame.style) frame.style.opacity = "0.55";
    previewMessage("Rendering…");
  } else if ($("pvPreviewMsg").dataset?.kind === "error") previewMessage("");
  const style = $("pvStyle").value;
  const dict = $("pvDict").value;
  const diagrams = $("pvDiagrams").value;
  syncPreviewOptions(style);
  const bars = $("pvBars").value;
  const layout = previewLayoutQuery(style);
  const docBody = JSON.stringify(doc);
  togglePreviewSource();
  if (!previewSourceMatches({ docBody, bars }) || previewSourceCache.text === undefined) {
    $("cmSource").value = "";
    if ($("cmCopy")) $("cmCopy").disabled = true;
  }

  try {
    const res = await fetch(
      `/api/render-doc?style=${style}&dict=${dict}&diagrams=${diagrams}&bars=${bars}${layout}`,
      { method: "POST", headers: { "Content-Type": "application/json" }, body: docBody });
    const html = await res.text();
    if (!isCurrent()) return;
    if (!res.ok) throw new Error(`Could not render preview (HTTP ${res.status}).`);
    const fallback = res.headers.get("X-Songsheet-Preview-Style") === "target";
    let note = "";
    if (fallback) {
      $("pvStyle").value = "target";
      syncPreviewOptions("target");
      note = res.headers.get("X-Songsheet-Preview-Reason") === "bar-layout"
        ? "Showing Lead Sheet to preserve this chart’s bar layout."
        : "Chord Chart renderer unavailable. Showing Lead Sheet.";
    }
    setPreviewSnapshot({
      album, file, docBody, request, style: fallback ? "target" : style, dict, diagrams, bars, layout,
    });
    frame.onload = () => {
      if (!isCurrent() || previewSnapshot?.request !== request) return;
      const marker = frame.contentDocument?.querySelector('meta[name="songsheet-preview"]');
      if (marker?.content !== String(request)) return;
      previewLoaded = true;
      if (previewScroll) frame.contentWindow?.scrollTo(0, previewScroll);
      if (frame.style) frame.style.opacity = "1";
      if ($("pvPreviewMsg").dataset?.kind !== "error") previewMessage(note);
      syncPreviewExportControls();
    };
    // Real renderer responses contain <head>; support minimal HTML as well.
    const marker = `<meta name="songsheet-preview" content="${request}">`;
    frame.srcdoc = /<head(?:\s[^>]*)?>/i.test(html)
      ? html.replace(/<head(?:\s[^>]*)?>/i, `$&${marker}`) : marker + html;
    if (note) previewMessage(note);
    await togglePreviewSource();
  } catch (e) {
    if (!isCurrent()) return;
    if (frame.style) frame.style.opacity = "0.55";
    previewMessage(`Preview failed: ${e.message}. Change a preview option to retry.`, true);
  }
}

// Wire the Export buttons. Each fetches the response as a Blob and triggers the
// download from a blob URL, so we get real completion feedback ("Exported ✓" /
// "Export failed: …") instead of a fire-and-forget anchor click.
function wireExport() {
  wirePreviewLayout();
  const a = (id) => encodeURIComponent(id);
  const flash = (m, kind = "info") => {
    const s = $("pvExportMsg");
    s.textContent = m;
    if (s.dataset) s.dataset.kind = kind;
    s.setAttribute?.("role", kind === "error" ? "alert" : "status");
    if ($("pvDismissMsg")) $("pvDismissMsg").hidden = !m;
    if (m && kind === "success") setTimeout(() => { if (s.textContent === m) flash(""); }, 2500);
    if (m && kind === "success" && typeof showToast === "function") showToast(m);
  };
  $("pvDismissMsg")?.addEventListener("click", () => flash(""));
  const busy = (value) => { previewExportPending = value; syncPreviewExportControls(); };

  // Filename from a Content-Disposition header, or a fallback.
  const filenameFrom = (res, fallback) => {
    const cd = res.headers.get("Content-Disposition") || "";
    const m = /filename="?([^"]+)"?/.exec(cd);
    return (m && m[1]) || fallback;
  };

  function download(blob, filename) {
    const objUrl = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = objUrl;
    link.download = filename;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(objUrl), 4000);
  }

  function currentPreview() {
    const snapshot = previewSnapshot;
    if (!snapshot || snapshot.album !== state.album || snapshot.file !== state.file) {
      flash("Wait for the current preview before exporting.", "error");
      return null;
    }
    return snapshot;
  }

  function loadedPreviewFrame(snapshot) {
    const frame = $("previewFrame");
    const marker = frame.contentDocument?.querySelector('meta[name="songsheet-preview"]');
    if (marker?.content !== String(snapshot.request)) throw new Error("Preview is still loading.");
    return frame;
  }

  // Fetch a URL, surface progress + completion as a toast, download the blob.
  async function exportBlob(url, pending, fallbackName, docBody) {
    if (previewExportPending) return;
    busy(true);
    flash(pending);
    try {
      const options = docBody ? {
        method: "POST", headers: { "Content-Type": "application/json" }, body: docBody,
      } : undefined;
      const res = await fetch(url, options);
      if (!res.ok) {
        let detail = res.status;
        try { const j = await res.json(); if (j && j.error) detail = j.error; } catch (e) { /* not json */ }
        flash("Export failed: " + detail, "error");
        return;
      }
      const blob = await res.blob();
      download(blob, filenameFrom(res, fallbackName));
      flash("Exported ✓", "success");
    } catch (e) {
      flash("Export failed: " + e, "error");
    } finally { busy(false); }
  }

  for (const [id, fmt] of Object.entries(PREVIEW_EXPORTS)) {
    $(id).addEventListener("click", () => {
      const snapshot = currentPreview();
      if (!snapshot) return;
      const { album, file, style, dict, diagrams, bars, layout, docBody } = snapshot;
      const url = `/api/export-doc/${a(album)}/${a(file)}?fmt=${fmt}` +
        `&style=${style}&dict=${dict}&diagrams=${diagrams}&bars=${bars}${layout}`;
      exportBlob(url, `Exporting ${fmt}…`, `${file.replace(/\.json$/i, "")}.${fmt}`, docBody);
    });
  }
  $("pvExportPdf").addEventListener("click", () => {
    if (previewExportPending) return;
    const snapshot = currentPreview();
    if (!snapshot) return;
    try {
      flash("");
      PreviewExport.printPreviewFrame(loadedPreviewFrame(snapshot));
    } catch (error) {
      flash("Print failed: " + error.message, "error");
    }
  });
  $("pvExportPng").addEventListener("click", async () => {
    if (previewExportPending) return;
    const snapshot = currentPreview();
    if (!snapshot) return;
    busy(true);
    flash("Preparing PNG…");
    try {
      const blob = await PreviewExport.capturePreviewPng(loadedPreviewFrame(snapshot));
      download(blob, `${snapshot.file.replace(/\.json$/i, "")}.png`);
      flash("Exported ✓", "success");
    } catch (error) {
      flash("PNG export failed: " + error.message, "error");
    } finally { busy(false); }
  });
  $("pvExportAlbum").addEventListener("click", async () => {
    if (previewExportPending) return;
    if (!state.album) { flash("No album selected.", "error"); return; }
    if (state.dirty && (typeof confirm !== "function" || !confirm("This album PDF uses saved files. Unsaved song edits will be omitted. Continue with the saved album?"))) return;
    busy(true);
    flash("Preparing saved album in Lead Sheet style…");
    try {
      const url = `/api/export-album/${a(state.album)}?fmt=html&dict=${$("pvDict").value}` +
        `&diagrams=${$("pvDiagrams").value}&bars=${$("pvBars").value}`;
      const res = await fetch(url);
      if (!res.ok) throw new Error(`Could not render saved album (HTTP ${res.status}).`);
      await PreviewExport.printChartHtml(await res.text());
      flash("");
    } catch (error) {
      flash("Print failed: " + error.message, "error");
    } finally { busy(false); }
  });
}
