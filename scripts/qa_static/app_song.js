// Song workspace: one slim tool row over Chart and Lyrics, plus the small amount
// of glue that keeps the selected chord in view while panes come and go.
// Rendering, editing, drafts, selection and saved display choices stay with
// app_bars.js / app_lyrics.js / app_interactions.js; this file only calls them.
//
// Integration: call window.SongView?.init?.() once in init(), AFTER
// wireBarsDisplay(), and load qa_song.css after qa_shell.css.
(function initSongView(root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.SongView = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function songViewFactory() {
  "use strict";

  // Used only for choices the reviewer has never made.
  const DISPLAY_DEFAULTS = { diagrams: false, notes: false, intervals: false, compact: true };
  let tools = null;

  function displayChoice(name, saved) {
    return saved?.[name] ?? DISPLAY_DEFAULTS[name];
  }

  // wireBarsDisplay() has already restored saved choices and owns the change
  // events. Not writing storage here keeps "never chosen" distinguishable.
  function applyDisplayDefaults() {
    const saved = barsDisplayPreferences();
    $("barsDisplay").querySelectorAll("input").forEach((input) => {
      const name = input.dataset.display;
      if (!(name in DISPLAY_DEFAULTS)) return;
      input.checked = displayChoice(name, saved);
      $("bars").classList.toggle("bars-" + name, input.checked);
    });
  }

  function toolButton(id, label, title, attribute, controls) {
    const button = document.createElement("button");
    button.type = "button";
    button.id = id;
    button.textContent = label;
    button.title = title;
    button.setAttribute(attribute, "false");
    if (controls) button.setAttribute("aria-controls", controls);
    return button;
  }

  // Buttons, not <summary>: Space on a focused button is left to the browser by
  // the global shortcuts, while on a summary it would review the open chord.
  function wireToggle(button, attribute, apply) {
    button.addEventListener("click", () => {
      const on = button.getAttribute(attribute) !== "true";
      button.setAttribute(attribute, String(on));
      apply(on);
    });
  }

  function buildTools() {
    const display = $("barsDisplay");
    const pane = document.querySelector(".col.right");
    if (!display || !pane) return false;
    tools = document.createElement("div");
    tools.id = "songTools";
    tools.className = "song-tools";
    tools.setAttribute("role", "group");
    tools.setAttribute("aria-label", "Song view options");

    const show = toolButton("songShow", "Show", "Choose what each chord shows", "aria-expanded", "songDisplay");
    const panel = document.createElement("div");
    panel.id = "songDisplay";
    panel.className = "song-display";
    panel.hidden = true;
    panel.appendChild(display); // Keeps its listeners and saved choices.
    wireToggle(show, "aria-expanded", (on) => { panel.hidden = !on; });

    const structure = toolButton("songStructure", "Edit bars",
      "Show controls to add, split, merge, move and delete bars and sections", "aria-pressed", "bars");
    wireToggle(structure, "aria-pressed", (on) => {
      $("bars").classList.toggle("song-structure", on);
      revealSelection();
    });

    const tips = toolButton("songTips", "How to edit", "Show how to edit lyrics in this mode", "aria-pressed", "lyrics");
    wireToggle(tips, "aria-pressed", (on) => $("lyrics").classList.toggle("song-tips", on));

    for (const element of [show, structure, tips, panel]) tools.appendChild(element);
    pane.insertBefore(tools, pane.firstChild);
    return true;
  }

  function entryAt(coords) {
    return coords && state.doc
      ? song().sections?.[coords.si]?.bars?.[coords.bi]?.[coords.ei] || null : null;
  }

  function chipAt({ si, bi, ei }) {
    return $("bars").querySelector(`[data-chord-coords="${si}:${bi}:${ei}"]`);
  }

  // Both panes scroll only when the selection has left the visible area.
  function revealSelection() {
    if (state.activeView === "bars") {
      $("bars").querySelector(".chip.sel")?.scrollIntoView({ block: "nearest", inline: "nearest" });
    } else if (state.activeView === "lyrics") {
      $("lyrics").querySelector(".ly-chord.selected")?.scrollIntoView({ block: "nearest", inline: "nearest" });
    } else return;
    updateScanSelection(true);
  }

  // Chart and Lyrics each remember a selection; carry it over the tab switch so
  // the other view opens at the same chord.
  function carrySelection(from, to) {
    if (!state.doc) return;
    if (from === "bars" && to === "lyrics" && entryAt(state.sel)) {
      selectLyricChord(state.sel);
      revealSelection();
    } else if (from === "lyrics" && to === "bars") {
      if (!state.sel && lySelection?.doc === state.doc && entryAt(lySelection.coords)) {
        chipAt(lySelection.coords)?.scrollIntoView({ block: "center" });
      } else revealSelection();
    }
  }

  // Closing the editor re-renders the chart and drops focus on <body>. Put it
  // back on the chord that was being edited, if that chord still exists.
  function watchEditor() {
    const editor = $("editor");
    let last = null;
    const remember = () => {
      const entry = editor.classList.contains("open") ? entryAt(state.sel) : null;
      if (entry) last = { doc: state.doc, coords: { ...state.sel }, entry };
      return Boolean(entry);
    };
    const sync = () => {
      if (remember() || !last || editor.classList.contains("open")) return;
      const { doc, coords, entry } = last;
      last = null;
      const active = document.activeElement;
      if (state.activeView !== "bars" || state.sel || state.doc !== doc || entryAt(coords) !== entry ||
          (active && active !== document.body && !editor.contains(active))) return;
      const chip = chipAt(coords);
      chip?.focus({ preventScroll: true });
      chip?.scrollIntoView({ block: "nearest", inline: "nearest" });
    };
    // openEditor() rewrites the contents for every chord, so this follows the selection too.
    new MutationObserver(sync).observe(editor, { attributes: true, attributeFilter: ["class"], childList: true });
  }

  function watchLayout() {
    let view = document.body.dataset.view;
    new MutationObserver(() => {
      const next = document.body.dataset.view;
      if (next === view) return;
      const previous = view;
      view = next;
      carrySelection(previous, next);
    }).observe(document.body, { attributes: true, attributeFilter: ["data-view"] });
    if (typeof ResizeObserver !== "function") return;
    // Opening the editor, toggling the scan or resizing the window reflows the
    // chart. Width only: height follows the content of neighbouring rows.
    const pane = tools.parentNode;
    let width = pane.clientWidth;
    new ResizeObserver(() => {
      if (pane.clientWidth === width) return;
      width = pane.clientWidth;
      if (width) revealSelection();
    }).observe(pane);
  }

  function init() {
    if (tools || !buildTools()) return;
    applyDisplayDefaults();
    if (typeof MutationObserver !== "function") return;
    watchEditor();
    watchLayout();
  }

  return { DISPLAY_DEFAULTS, displayChoice, carrySelection, revealSelection, init };
});
