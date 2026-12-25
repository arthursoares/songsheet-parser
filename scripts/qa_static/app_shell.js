// Application shell: three workspaces over the existing views, the song drawer,
// and the menus around them. showView() still owns view switching and its draft
// guards; Shell only decides which view a workspace opens and paints the chrome.
//
// Review opens the queue (app_review_queue.js). Chord by chord, the song
// dictionary and Shapes stay available as tools beside it.
(function initShell(root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.Shell = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function shellFactory() {
  "use strict";

  const WORKSPACES = {
    song: ["bars", "lyrics"],
    review: ["queue", "chordReview", "dict", "shapes"],
    study: ["harmony", "preview"],
    finish: ["review"],
    advanced: ["json"],
  };
  const NAV = { workspaceSongs: "song", workspaceReview: "review", workspaceStudy: "study" };
  const TABS = {
    tabBars: "bars", tabLyrics: "lyrics",
    tabQueue: "queue", reviewStep: "chordReview", tabDict: "dict", workspaceShapes: "shapes",
    tabHarmony: "harmony", tabPreview: "preview",
  };
  const TOOL_NAMES = { chordReview: "Chord by chord", dict: "Dictionary", shapes: "Shapes" };
  // The dictionary is both a Song view and a review tool. It is one view, shown
  // in the workspace it was opened from, so Song never has to pass the queue.
  let dictHome = "review";
  const last = { song: "bars", review: "chordReview", study: "harmony" };
  let drawerOpen = false;
  let drawerOpener = null;

  function workspaceOf(view) {
    if (view === "dict") return dictHome;
    return Object.keys(WORKSPACES).find((name) => WORKSPACES[name].includes(view)) || "song";
  }

  // The view a workspace returns to. Only the library view works without a song.
  function targetView(workspace, hasSong = true) {
    if (workspace === "review" && !hasSong) return "shapes";
    return last[workspace] || WORKSPACES[workspace][0];
  }

  function openDictionary(home) {
    dictHome = home;
    if (state.activeView !== "dict") return showView("dict");
    sync();
    return true;
  }

  function openView(view) {
    if (state.activeView === view) return true;
    if (view === "queue") return openReview();
    // Chord review also carries the current chord across.
    return view === "chordReview" ? toggleChordReview() : showView(view);
  }

  function openReview(options = {}) {
    const queue = typeof window !== "undefined" && window.ReviewQueue;
    if (queue && typeof queue.open === "function") return queue.open(options);
    return openView(targetView("review", Boolean(state.doc)));
  }

  function openWorkspace(workspace) {
    // From a review tool, Review leads back to the queue.
    if (workspace === "review") return state.activeView === "queue" ? true : openReview();
    if (workspaceOf(state.activeView) === workspace) return true;
    const view = targetView(workspace);
    return view === "dict" ? openDictionary(workspace) : openView(view);
  }

  function matches(query) {
    return typeof window !== "undefined" && typeof window.matchMedia === "function" &&
      window.matchMedia(query).matches;
  }
  // Below this width (and while deciding on chords) the song list floats.
  const drawerMode = () => ["chordReview", "queue"].includes(state.activeView) || matches("(max-width:1359px)");
  const singlePane = () => matches("(max-width:599px)");

  // On a phone the key and History move into More. They are the same elements,
  // so their listeners, values and ids stay with them.
  const homes = new Map();
  function placeNarrowTools() {
    const menu = $("narrowTools");
    if (!menu) return;
    for (const id of ["historyBtn", "keyTool"]) {
      const node = $(id);
      if (!node) continue;
      if (!homes.has(id)) homes.set(id, { parent: node.parentNode, next: node.nextElementSibling });
      const { parent, next } = homes.get(id);
      if (singlePane()) menu.append(node);
      else if (node.parentNode === menu) parent.insertBefore(node, next);
    }
  }

  function setDrawer(open, opener) {
    const next = Boolean(open) && drawerMode();
    if (next && opener) drawerOpener = opener;
    const closing = drawerOpen && !next;
    drawerOpen = next;
    applyLayoutToggles();
    if (next) $("songSearch")?.focus();
    else if (closing) { drawerOpener?.focus?.(); drawerOpener = null; }
  }

  // Called by showView after every switch, and by loadSong through it.
  function sync(view = state.activeView) {
    const workspace = workspaceOf(view);
    if (last[workspace]) last[workspace] = view;
    if (typeof document === "undefined" || !document.body) return;
    document.body.dataset.workspace = workspace;
    document.body.dataset.view = view;
    for (const [id, name] of Object.entries(NAV)) {
      const button = $(id);
      button?.classList.toggle("active", name === workspace);
      button?.setAttribute("aria-pressed", String(name === workspace));
    }
    document.querySelectorAll(".viewtabs").forEach((group) => {
      group.hidden = group.dataset.workspace !== workspace;
    });
    for (const [id, name] of [["tabReview", "review"], ["tabJson", "json"]]) {
      $(id)?.setAttribute("aria-pressed", String(name === view));
    }
    const tool = workspace === "review" && Object.keys(TOOL_NAMES).includes(view);
    $("reviewTools")?.classList.toggle("active", tool);
    if ($("reviewToolsLabel")) $("reviewToolsLabel").textContent = tool ? TOOL_NAMES[view] : "Other review tools";
    $("dict")?.setAttribute("role", workspace === "song" ? "tabpanel" : "region");
    if (typeof syncHistoryButtons === "function") syncHistoryButtons();
  }

  function wireMenus() {
    const menus = [...document.querySelectorAll("details.menu")];
    const close = (menu, focus) => {
      if (!menu.open) return false;
      menu.open = false;
      if (focus) menu.querySelector("summary").focus();
      return true;
    };
    document.addEventListener("click", (event) => menus.forEach((menu) => {
      const inside = menu.contains(event.target);
      if (!inside || event.target.closest("button")) close(menu);
    }));
    // Capture, so Escape closes the menu or drawer before it closes an editor.
    document.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || document.querySelector("dialog[open]")) return;
      const handled = menus.some((menu) => close(menu, true)) || (drawerOpen && (setDrawer(false), true));
      if (handled) { event.preventDefault(); event.stopPropagation(); }
    }, true);
  }

  function wire() {
    for (const [id, workspace] of Object.entries(NAV)) {
      $(id)?.addEventListener("click", () => openWorkspace(workspace));
    }
    for (const id of ["tabQueue", "reviewStep", "workspaceShapes"]) {
      $(id)?.addEventListener("click", () => openView(TABS[id]));
    }
    $("tabSongDict")?.addEventListener("click", () => openDictionary("song"));
    $("tabDict")?.addEventListener("click", () => openDictionary("review"));
    $("songsBackdrop")?.addEventListener("click", () => setDrawer(false));
    $("songsList")?.addEventListener("click", (event) => {
      if (drawerOpen && event.target.closest(".song-row")) setDrawer(false);
    });
    if (typeof window.matchMedia === "function") {
      for (const query of ["(max-width:1359px)", "(max-width:599px)"]) {
        window.matchMedia(query).addEventListener("change", () => {
          if (!drawerMode()) drawerOpen = false;
          placeNarrowTools();
          applyLayoutToggles();
        });
      }
    }
    wireMenus();
    wireComparison();
    window.HistoryUI?.mount?.($("historyBtn"));
    placeNarrowTools();
    // Closing History returns focus to its button, which a closed menu hides.
    document.addEventListener("close", (event) => {
      if (!event.target.classList?.contains("qa-history")) return;
      setTimeout(() => {
        if (homes.size && $("historyBtn").parentNode === $("narrowTools") &&
            [document.body, $("historyBtn")].includes(document.activeElement)) $("moreMenu").querySelector("summary").focus();
      });
    }, true);
    sync();
  }

  // ---- printed / stored comparison ----
  // Chord review writes its current values into the page; derive the aligned
  // pair from those so the reviewer code needs no knowledge of the diagrams.
  function comparisonText(printed, stored, proposed) {
    if (!printed) return "No printed reading to compare. Check the scan by eye.";
    const source = proposed ? "proposed reading" : "print";
    if (!stored) return `No fingering is stored. The ${source} has one.`;
    const diffs = ChordDiagram.differences(stored, printed);
    if (!diffs) return "These fingerings cannot be compared.";
    if (!diffs.length) return `Stored fingering matches the ${source}.`;
    return `${diffs.length} ${diffs.length === 1 ? "string differs" : "strings differ"} from the ${source}. ` +
      diffs.map((diff) => diff.text).join("; ") + ".";
  }

  function renderComparison() {
    const target = $("chordReviewComparison");
    if (!target) return;
    const fingering = (id) => /(?:x|\d{1,2})(?:,(?:x|\d{1,2})){5}/.exec($(id)?.textContent || "")?.[0] || "";
    const stored = fingering("chordReviewCurrent"), printed = fingering("chordReviewProposed");
    const proposed = /^Proposed/.test($("chordReviewProposed")?.textContent || "");
    const draw = (voicing, compareTo) => voicing
      ? ChordDiagram.svg(voicing, { orientation: "horizontal", compareTo })
      : '<span class="case-empty">None</span>';
    $("chordReviewPrintedDiagram").innerHTML = draw(printed, "");
    $("chordReviewStoredDiagram").innerHTML = draw(stored, printed);
    target.textContent = comparisonText(printed, stored, proposed);
    const diffs = ChordDiagram.differences(stored, printed);
    target.dataset.result = !diffs ? "unknown" : diffs.length ? "differs" : "matches";
  }

  function wireComparison() {
    if (typeof MutationObserver !== "function") return;
    const observer = new MutationObserver(renderComparison);
    for (const id of ["chordReviewCurrent", "chordReviewProposed"]) {
      if ($(id)) observer.observe($(id), { childList: true, characterData: true, subtree: true });
    }
  }

  return {
    WORKSPACES, TABS, workspaceOf, targetView, openView, openDictionary, openWorkspace, openReview,
    sync, wire, setDrawer, drawerMode, singlePane, comparisonText,
    get drawerOpen() { return drawerOpen; },
  };
});
