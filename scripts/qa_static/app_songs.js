// Song list sidebar, song loading/saving, and the dirty-guard navigation.
const LAST_SONGS_KEY = "qaLastSongByAlbum";

function rememberedSong(album) {
  try {
    const saved = JSON.parse(localStorage.getItem(LAST_SONGS_KEY) || "{}");
    return saved && typeof saved[album] === "string" ? saved[album] : "";
  } catch (_error) {
    return "";
  }
}

function rememberSong(album, file) {
  if (!album || !file) return;
  try {
    const saved = JSON.parse(localStorage.getItem(LAST_SONGS_KEY) || "{}");
    const next = saved && typeof saved === "object" && !Array.isArray(saved) ? saved : {};
    next[album] = file;
    localStorage.setItem(LAST_SONGS_KEY, JSON.stringify(next));
  } catch (_error) {
    // Storage can be disabled or full; song loading must still work.
  }
}

function fillSongs() {
  const songSel = $("songSel");
  const album = $("albumSel").value;
  const a = albums.find((x) => x.album === album);
  const songs = (a && a.songs) || [];
  songSel.innerHTML = songs
    .map((s) => `<option value="${esc(s.file)}">${STATUS_LABEL[s.status] || "○"}  ${esc(s.file)}</option>`)
    .join("");
  const remembered = rememberedSong(album);
  if (songs.some((s) => s.file === remembered)) songSel.value = remembered;
  renderSongList();
  updateProgress();
}

// Status glyph from STATUS_LABEL (first char), default pending glyph.
function statusGlyph(status) {
  return (STATUS_LABEL[status] || STATUS_LABEL.pending).trim().charAt(0);
}

// Prettify a song filename for display (strip .json, NN- prefix → readable).
function prettyFile(file) {
  return String(file).replace(/\.json$/i, "").replace(/^\d+[-_\s]+/, "").replace(/[-_]+/g, " ");
}

// Songs for the current album, after search + status filtering.
function filteredSongs() {
  const a = albums.find((x) => x.album === $("albumSel").value);
  const songs = (a && a.songs) || [];
  const q = state.songSearch.trim().toLowerCase();
  return songs.filter((s) => {
    if (state.songFilter === "diffs" ? !(s.print_diffs > 0)
      : state.songFilter !== "all" && (s.status || "pending") !== state.songFilter) return false;
    if (q && !`${s.title || ""} ${prettyFile(s.file)} ${s.file}`.toLowerCase().includes(q)) return false;
    return true;
  });
}

// Render the left song-list sidebar (status glyph + name, current highlighted).
function renderSongList() {
  const list = $("songsList");
  if (!list) return;
  const albumSongs = albums.find((a) => a.album === $("albumSel").value)?.songs || [];
  const labels = { all: "All", pending: "○", in_progress: "◐", done: "✓", diffs: "Diffs" };
  $("songsFilter")?.querySelectorAll("[data-filter]").forEach((button) => {
    const filter = button.dataset.filter;
    const count = albumSongs.filter((s) => filter === "all" ||
      (filter === "diffs" ? s.print_diffs > 0 : (s.status || "pending") === filter)).length;
    button.textContent = `${labels[filter]} ${count}`;
  });
  const clear = $("songSearchClear");
  if (clear) clear.hidden = !state.songSearch;
  const songs = filteredSongs();
  if (!songs.length) {
    list.innerHTML = `<div class="songs-empty">No songs match.</div>`;
    return;
  }
  list.innerHTML = "";
  songs.forEach((s) => {
    const row = document.createElement("button");
    row.type = "button";
    row.className = "song-row" + (s.file === state.file ? " sel" : "");
    row.setAttribute("aria-current", s.file === state.file ? "true" : "false");
    const statusName = (STATUS_LABEL[s.status] || STATUS_LABEL.pending)
      .replace(/^\S+\s*/, "");
    row.setAttribute("aria-label", `${prettyFile(s.file)}, ${statusName}`);
    // audit badge: print-diff count (review backlog), or ✓ when the CV audit
    // confirmed every voicing — a "ready to confirm" candidate at a glance
    const badge = !s.audited ? ""
      : s.print_diffs ? `<span class="sdiff" title="${s.print_diffs} voicings differ from print">${s.print_diffs} diffs</span>`
      : `<span class="sdiff ok" title="all voicings match print">CV ✓</span>`;
    row.innerHTML =
      `<span class="sg">${esc(statusGlyph(s.status))}</span>` +
      `<span class="snm" title="${esc(s.file)}">${esc(prettyFile(s.file))}</span>` +
      badge;
    row.addEventListener("click", () => selectSong(s.file));
    list.appendChild(row);
    if (s.file === state.file) row.scrollIntoView?.({ block: "nearest" });
  });
}

function syncCurrentSongTitle() {
  const title = $("currentSongTitle");
  if (!title) return;
  title.textContent = state.doc && state.doc.songs && state.doc.songs.length
    ? (song().title || "")
    : "";
  title.title = title.textContent;
}

// Load a song by file, going through the dirty-guard.
function selectSong(file) {
  if (file === state.file && (state.doc || loadingSong)) return;
  if (!confirmDiscard(() => selectSong(file))) return;
  $("songSel").value = file;
  loadSong({ view: state.activeView === "queue" ? "queue" : "bars" });
}

function updateProgress() {
  const a = albums.find((x) => x.album === $("albumSel").value);
  if (!a || !a.songs) { $("albumProgress").textContent = ""; return; }
  const done = a.songs.filter((s) => s.status === "done").length;
  $("albumProgress").textContent = `${done}/${a.songs.length}`;
  $("albumProgress").title = `${done} of ${a.songs.length} songs done`;
}

// Everything that would be lost by replacing state.doc with the file on disk.
function currentSongHasEdits() {
  return Boolean(state.dirty ||
    (typeof chordEditorHasDraft === "function" && chordEditorHasDraft()) ||
    (typeof hasLyricDrafts === "function" && hasLyricDrafts()) ||
    (typeof hasUnappliedJsonEdits === "function" && hasUnappliedJsonEdits()) ||
    (typeof hasDictDraft === "function" && hasDictDraft()) ||
    hasUncommittedField());
}

// The song note and section labels commit on blur; mid-typing they differ from
// the document without marking it dirty.
function hasUncommittedField() {
  const el = typeof document !== "undefined" ? document.activeElement : null;
  if (!el || !state.doc) return false;
  if (el.id === "songNote") return el.value !== (song().note || "");
  return hasClass(el, "seclabel") && el.value !== el.defaultValue;
}

// If there are unsaved edits, confirm before switching away. Returns true to proceed.
function confirmDiscard(resume) {
  // A queue decision may be rewriting this song and reloads it when it ends.
  if (typeof window !== "undefined" && window.ReviewQueue?.busy?.()) {
    if (typeof showToast === "function") showToast("Wait for the pending review decision to finish saving.");
    return false;
  }
  if (typeof guardUnsavedChanges === "function") {
    if (unsavedDialogPending) return false;
    const chordDraft = typeof chordEditorHasDraft === "function" && chordEditorHasDraft();
    const lyricDraft = typeof hasLyricDrafts === "function" && hasLyricDrafts();
    const jsonDraft = typeof hasUnappliedJsonEdits === "function" && hasUnappliedJsonEdits();
    const dictDraft = typeof hasDictDraft === "function" && hasDictDraft();
    if (!state.dirty && !chordDraft && !lyricDraft && !jsonDraft && !dictDraft) return true;
    return guardUnsavedChanges({
      message: "Save your song and unapplied edits before continuing?",
      applyLabel: "Save & Continue",
      apply: async () => {
        const result = await save();
        if (!result?.ok) return result || false;
        if (currentSongHasEdits()) {
          return { ok: false, error: "New edits remain unsaved. Save again before continuing." };
        }
        return true;
      },
      discard: () => {
        if (typeof closeChordEditor === "function") closeChordEditor();
        if (typeof discardLyricDrafts === "function") discardLyricDrafts();
        if (typeof resetDictDrafts === "function") resetDictDrafts();
        if (typeof resetJsonEditorState === "function") resetJsonEditorState();
        state.dirty = false;
      },
      resume,
    });
  }
  if (typeof confirmChordDraftDiscard === "function" && !confirmChordDraftDiscard()) return false;
  if (typeof confirmLyricDraftDiscard === "function" && !confirmLyricDraftDiscard()) return false;
  const jsonEdits = typeof hasUnappliedJsonEdits === "function" && hasUnappliedJsonEdits();
  if (!state.dirty && !jsonEdits) return true;
  const msg = state.dirty && jsonEdits
    ? "Discard unsaved changes and unapplied JSON edits?"
    : jsonEdits
      ? "Discard unapplied JSON edits?"
      : "Discard unsaved changes?";
  return confirm(msg);
}

// Move to the next/previous song in the current filtered sidebar list
// (dirty-guarded via selectSong).
function stepSong(dir) {
  const songs = filteredSongs();
  if (!songs.length) return;
  let idx = songs.findIndex((s) => s.file === state.file);
  if (idx === -1) { selectSong(songs[0].file); return; }
  const next = songs[(idx + dir + songs.length) % songs.length];
  selectSong(next.file);
}

// Friendly empty state when an album has no songs (or none is selected).
function showEmpty() {
  if (typeof resetDictDrafts === "function") resetDictDrafts();
  state.doc = null;
  state.songRevision = null;
  state.sel = null;
  state.flags = [];
  state.dirty = false;
  state.savedSnapshot = null;
  state.editVersion = 0;
  syncSaveAvailability();
  undoStack = [];
  redoStack = [];
  if (typeof syncHistoryButtons === "function") syncHistoryButtons();
  $("pages").innerHTML = "";
  $("bars").innerHTML = `<div class="empty">No song to show. Pick an album and song from the sidebar.</div>`;
  $("editor").classList.remove("open");
  syncNote();
  renderProvenance();
  syncCurrentSongTitle();
  renderSongList();
  if (typeof resetJsonEditorState === "function") resetJsonEditorState();
  if (typeof resetReviewInputs === "function") resetReviewInputs();
  showView("bars");
  if (typeof updateChordReviewEntryPoint === "function") updateChordReviewEntryPoint();
}

let loadGeneration = 0;
let loadingSong = false;

function clearSongForLoad(message, view = "bars") {
  state.doc = null;
  state.songRevision = null;
  state.sel = null;
  state.flags = [];
  state.dirty = false;
  state.savedSnapshot = null;
  state.editVersion = 0;
  syncSaveAvailability();
  undoStack = [];
  redoStack = [];
  if (typeof syncHistoryButtons === "function") syncHistoryButtons();
  $("pages").innerHTML = "";
  $("bars").innerHTML = `<div class="empty">${esc(message)}</div>`;
  $("editor").classList.remove("open");
  syncNote();
  renderProvenance();
  syncCurrentSongTitle();
  renderSongList();
  if (typeof resetJsonEditorState === "function") resetJsonEditorState();
  if (typeof resetReviewInputs === "function") resetReviewInputs();
  showView(view);
}

async function loadSong({ view = "bars" } = {}) {
  const generation = ++loadGeneration;
  if (typeof clearSavedNotice === "function") clearSavedNotice();
  $("saveStatus").textContent = "";
  const album = $("albumSel").value;
  const file = $("songSel").value;
  state.album = album;
  state.file = file;
  state.dictSel.clear();
  state.dictEdit = null;
  state.dictMergeOpen = false;
  if (typeof resetDictDrafts === "function") resetDictDrafts();
  loadingSong = Boolean(album && file);
  if (!album || !file) { showEmpty(); return; }
  clearSongForLoad("Loading song…", view);
  let loaded;
  try {
    loaded = await api(`/api/song/${album}/${file}`);
  } catch (error) {
    if (generation !== loadGeneration) return;
    loadingSong = false;
    showSongLoadError(error.message || String(error), view);
    if (typeof updateChordReviewEntryPoint === "function") updateChordReviewEntryPoint();
    return;
  }
  if (generation !== loadGeneration) return;
  loadingSong = false;
  if (!loaded || loaded.error || !loaded.songs || !loaded.songs.length) {
    showSongLoadError(loaded?.error || "The response did not contain a song.", view);
    if (typeof updateChordReviewEntryPoint === "function") updateChordReviewEntryPoint();
    return;
  }
  state.doc = loaded;
  state.songRevision = loaded[Symbol.for("songsheetRevision")] || null;
  state.sel = null;
  state.dirty = false;
  state.savedSnapshot = JSON.stringify(loaded);
  state.editVersion = 0;
  syncSaveAvailability();
  rememberSong(album, file);
  const status = (state.doc.document && state.doc.document.status) || "pending";
  $("statusSel").value = status;
  $("keySel").value = songKey();
  window.ChordNaming.setKeyTonic(songKey());
  syncNote();
  renderProvenance();
  syncCurrentSongTitle();
  renderPages();
  renderBars();
  renderSongList();
  if (typeof resetReviewInputs === "function") resetReviewInputs();
  showView(view);
  if (state.activeView === "chordReview" && typeof renderChordReview === "function") {
    $("chordReviewMessage").textContent = "";
    renderChordReview();
  }
  $("editor").classList.remove("open");
  if (typeof updateChordReviewEntryPoint === "function") updateChordReviewEntryPoint();
}

let savePromise = null;

function showSongLoadError(detail, view) {
  // The message lives in Bars, which the queue hides. Retry goes back to `view`.
  clearSongForLoad("Could not load this song.", view === "queue" ? "bars" : view);
  const root = $("bars");
  root.innerHTML = `<div class="load-error" role="alert">Could not load this song: ${esc(detail)} <button type="button" id="retrySong" class="tab">Retry</button></div>`;
  $("retrySong")?.addEventListener("click", () => loadSong({ view }));
}

function syncSaveAvailability() {
  const button = $("saveBtn");
  if (button) {
    button.disabled = Boolean(savePromise) || !state.doc;
    button.classList?.toggle("dirty", !!state.dirty);
  }
  if (typeof syncHistoryButtons === "function") syncHistoryButtons();
}

// Statuses the server sends only when it refused the song without writing it.
// A conflict (409), a server error or a lost reply says nothing that certain.
const SAVE_REJECTED = [400, 403, 422];

async function saveOnce() {
  const status = $("saveStatus");
  const submittedDoc = state.doc;
  const submittedJson = JSON.stringify(submittedDoc);
  const submittedSteps = typeof undoSteps === "function" ? undoSteps() : null;
  const submittedGeneration = loadGeneration;
  const submittedAlbum = state.album;
  const submittedFile = state.file;
  const params = new URLSearchParams();
  if (state.songRevision) {
    params.set("revision", state.songRevision);
    if (typeof legacyScanOrderChanged === "function" && legacyScanOrderChanged()) {
      params.set("legacy_scan_order", "changed");
    }
  }
  // Undo replaces state.doc, so identity alone cannot tell which song this is.
  const sameSong = () => submittedGeneration === loadGeneration && Boolean(state.doc) &&
    state.album === submittedAlbum && state.file === submittedFile;
  const query = params.size ? `?${params}` : "";
  const submittedStatus =
    (submittedDoc.document && submittedDoc.document.status) || "pending";
  status.textContent = "saving…"; status.style.color = "var(--muted)";
  let res;
  try {
    res = await api(`/api/song/${submittedAlbum}/${submittedFile}${query}`,
      { method: "POST", body: submittedJson });
  } catch (error) {
    if (sameSong()) {
      state.savedSnapshot = null; // The write may have landed: Undo must not report clean.
      status.textContent = "Unsaved changes · save failed: " + String(error);
      status.style.color = "var(--bad)";
    }
    return { ok: false, error: String(error) };
  }
  if (res.ok) {
    if (res.revision && submittedGeneration === loadGeneration) {
      state.songRevision = res.revision;
    }
    const current = sameSong();
    if (current) {
      state.savedSnapshot = submittedJson;
      // Undo may have removed some of these since; what is left is still saved.
      if (submittedSteps) savedSteps = submittedSteps;
    }
    // Compare with what reached the disk: edits or Undo may have landed meanwhile.
    const unchanged = current && JSON.stringify(state.doc) === submittedJson;
    if (unchanged) {
      status.textContent = "✓ saved";
      state.dirty = false;
      if (typeof showToast === "function") showToast("Song saved", null, { kind: "saved" });
    } else if (current) {
      state.dirty = true;
      status.textContent = "Unsaved changes";
    }
    if (current &&
        typeof syncSavedScanDocument === "function") {
      syncSavedScanDocument(unchanged ? state.doc : JSON.parse(submittedJson), unchanged);
    }
    if (current) status.style.color = unchanged ? "var(--ok)" : "var(--warn)";
    // reflect the saved status in the local album cache → progress count + dropdown label
    const a = albums.find((x) => x.album === submittedAlbum);
    const s = a && a.songs && a.songs.find((x) => x.file === submittedFile);
    if (s) {
      s.status = submittedStatus;
      const sameSelection = state.album === submittedAlbum && state.file === submittedFile;
      const opt = sameSelection
        ? [...$("songSel").options].find((o) => o.value === submittedFile)
        : null;
      if (opt) opt.textContent = `${STATUS_LABEL[s.status] || "○"}  ${s.file}`;
      if (sameSelection) {
        renderSongList();
        updateProgress();
      }
      refreshLibraryMetadata(); // Print-difference counts come from the saved file.
    }
    // refresh the preview (it renders the in-memory doc, so this just re-syncs)
    if (current && state.activeView === "preview") renderPreview();
    if (typeof shapesUI === "object" && shapesUI) {
      shapesUI.loaded = false;
      shapesUI.stale = true;
    }
  } else if (sameSong()) {
    if (!SAVE_REJECTED.includes(res[Symbol.for("songsheetStatus")])) {
      state.savedSnapshot = null; // The file on disk is unknown or different.
    } else if (JSON.stringify(state.doc) === state.savedSnapshot) {
      // Undo returned to the saved song while the rejected save was pending.
      state.dirty = false;
    }
    status.textContent = (state.dirty ? "Unsaved changes · " : "") + "save failed: " + res.error;
    status.style.color = "var(--bad)";
  }
  return res;
}

function shapeWritesReady(files) {
  const affectsCurrent = !files?.length ||
    files.some(({ album, file }) => album === state.album && file === state.file);
  return !loadingSong && !savePromise && (!affectsCurrent || !currentSongHasEdits());
}

let metadataGeneration = 0;

// Re-read sidebar statuses and print-difference counts without touching the
// selection or the open document. Only the newest request may publish.
async function refreshLibraryMetadata() {
  const generation = ++metadataGeneration;
  try {
    const result = await api("/api/albums");
    if (generation !== metadataGeneration) return true; // A newer request publishes.
    if (!Array.isArray(result)) return false;
    albums = result;
    const records = albums.find((entry) => entry.album === $("albumSel").value)?.songs || [];
    for (const option of $("songSel").options || []) {
      const record = records.find((entry) => entry.file === option.value);
      if (record) option.textContent = `${STATUS_LABEL[record.status] || "○"}  ${record.file}`;
    }
    renderSongList();
    updateProgress();
    return true;
  } catch (_error) {
    return false; // Counts stay stale; the files themselves are unaffected.
  }
}

async function reloadCurrentAfterChange(files) {
  const album = state.album, file = state.file;
  const isCurrent = () => state.album === album && state.file === file;
  if (!album || !file ||
      (files && !files.some((item) => item.album === album && item.file === file))) return "unaffected";
  if (savePromise) await savePromise;
  if (!isCurrent()) return "unaffected";
  if (!loadingSong && state.doc && currentSongHasEdits()) {
    const status = $("saveStatus");
    if (status) {
      status.textContent = "Changed on disk · your unsaved edits were kept";
      status.style.color = "var(--warn)";
    }
    // songRevision stays old on purpose: the server rejects a save over the new file.
    // Our snapshot no longer matches the disk, so Undo must not report clean.
    state.savedSnapshot = null;
    return "conflict";
  }
  await loadSong({ view: state.activeView });
  if (!isCurrent()) return "unaffected";
  return state.doc || loadingSong ? "reloaded" : "failed";
}

// Call after anything other than save() changes library files.
//   files: array of { album, file } (extra keys ignored) naming the files written.
//          [] refreshes counts only; omit it when the scope is unknown, which
//          treats the open song as affected.
// Resolves (never rejects) to { ok, metadata, current }:
//   metadata: whether the sidebar counts were refreshed
//   current:  "unaffected" | "reloaded" | "conflict" (unsaved edits kept, song
//             not reloaded) | "failed" (the reload failed; Retry is shown)
async function libraryChanged(files) {
  if (typeof shapesUI === "object" && shapesUI) {
    shapesUI.loaded = false;
    shapesUI.stale = true;
  }
  const scope = Array.isArray(files) ? files : null;
  const [current, metadata] = await Promise.all([
    reloadCurrentAfterChange(scope).catch(() => "failed"), refreshLibraryMetadata(),
  ]);
  return { ok: metadata && (current === "unaffected" || current === "reloaded"), metadata, current };
}

const LibraryState = { changed: libraryChanged };
if (typeof window !== "undefined") window.LibraryState = LibraryState;

async function openShapeOccurrence(item) {
  if (item.song_index !== 0) {
    throw new Error("Open the indexed arrangement as a separate song to edit it.");
  }
  const sameSong = item.album === state.album && item.file === state.file;
  const current = sameSong && state.doc && state.songRevision === item.document_sha256;
  if (!current) {
    if (!confirmDiscard(() => openShapeOccurrence(item).catch((error) => {
      if (typeof showToast === "function") showToast(error.message || String(error));
    }))) return false;
    if (!albums.some((album) => album.album === item.album &&
        album.songs.some((record) => record.file === item.file))) {
      throw new Error("The song is no longer in the library. Refresh Shapes.");
    }
    $("albumSel").value = item.album;
    fillSongs();
    $("songSel").value = item.file;
    await loadSong({ view: "shapes" });
  } else if (state.dirty) {
    throw new Error("Save your song edits and refresh Shapes to update the chord positions.");
  }
  if (!state.doc || state.album !== item.album || state.file !== item.file ||
      state.songRevision !== item.document_sha256) {
    throw new Error("The song changed. Refresh Shapes to locate the chord.");
  }
  const selected = { si: item.si, bi: item.bi, ei: item.ei };
  if (!song().sections[item.si]?.bars[item.bi]?.[item.ei]) {
    throw new Error("The chord was moved. Refresh Shapes.");
  }
  jumpToEntry(selected);
  if (localStorage.getItem("qaHidePages") === "1") toggleLayoutPane("pages");
}

function hasClass(el, name) {
  if (!el) return false;
  const cl = el.classList;
  if (cl && typeof cl.contains === "function") return cl.contains(name);
  const cls = typeof el.className === "string" ? el.className.split(/\s+/) : [];
  return cls.includes(name);
}

function isFretboardTextInput(el) {
  return hasClass(el, "fb-text");
}

function isBlurCommittedInput(el) {
  if (!el) return false;
  if (el.id === "songNote") return true;
  return hasClass(el, "seclabel") || hasClass(el, "ly-line-edit") || hasClass(el, "ly-edit");
}

function flushBlurCommittedInputs() {
  if (typeof document === "undefined") return true;
  const active = document.activeElement;
  const candidates = [];
  const seen = new Set();
  const addCandidate = (el) => {
    if (!el || seen.has(el) || isFretboardTextInput(el)) return;
    seen.add(el);
    candidates.push(el);
  };
  addCandidate(active);
  if (typeof document.querySelectorAll === "function") {
    for (const el of document.querySelectorAll(".ly-line-edit, .ly-edit, .seclabel")) {
      addCandidate(el);
    }
  }
  for (const el of candidates) {
    if (typeof el._validateOnSave === "function" && el._validateOnSave() === false) {
      return false;
    }
  }
  let needsRender = false;
  const onCommit = () => { needsRender = true; };
  const flushDeferredRender = () => {
    if (!needsRender) return;
    if (typeof syncChordEditorUneditedText === "function") syncChordEditorUneditedText();
    if (typeof renderSongList === "function") renderSongList();
    if (typeof renderBars === "function") renderBars();
    if (typeof renderLyrics === "function") renderLyrics();
    if (typeof state === "object" && state && state.activeView === "preview" &&
        typeof renderPreview === "function") {
      renderPreview();
    }
  };
  for (const el of candidates) {
    if (typeof el._commitOnSave === "function") {
      if (el._commitOnSave({ deferRender: true, onCommit, skipChordDraftDiscard: true }) === false) {
        flushDeferredRender();
        return false;
      }
    } else if (el === active && isBlurCommittedInput(el) &&
        typeof el._validateOnSave !== "function" && typeof el.blur === "function") {
      el.blur();
    }
  }
  flushDeferredRender();
  return true;
}

function saveBlocked(message) {
  const status = $("saveStatus");
  if (status) {
    status.textContent = message;
    status.style.color = "var(--bad)";
  }
  syncSaveAvailability();
  return Promise.resolve({ ok: false, blocked: true, error: message });
}

function save() {
  if (!state.doc) return Promise.resolve();
  if (savePromise) return savePromise;
  if (typeof hasUnappliedJsonEdits === "function" && hasUnappliedJsonEdits()) {
    if (typeof jsonApply !== "function" || !jsonApply()) {
      return Promise.resolve({ ok: false, error: "Invalid JSON edits" });
    }
  }
  if (!flushBlurCommittedInputs()) {
    return saveBlocked((state.dirty ? "Unsaved changes · " : "") + "fix invalid input before saving");
  }
  const dictDraft = typeof hasDictDraft === "function" && hasDictDraft();
  // Saving applies drafts but never certifies them: review stays a separate action.
  if (typeof chordEditorHasDraft === "function" && chordEditorHasDraft()) {
    if (!dictDraft && state.activeView !== "bars" && state.activeView !== "chordReview" &&
        typeof showView === "function") showView("bars");
    const applied = typeof submitActiveChord === "function" &&
      submitActiveChord({ review: false, allowHidden: true });
    if (!applied) {
      return saveBlocked((state.dirty ? "Unsaved changes · " : "") + "fix or apply chord edits before saving");
    }
  }
  if (dictDraft) {
    const applied = applyDictDrafts();
    if (!applied.ok) {
      return saveBlocked((state.dirty ? "Unsaved changes · " : "") +
        "fix or cancel Dictionary edits before saving: " + applied.error);
    }
  }
  const button = $("saveBtn");
  if (button) button.disabled = true;
  savePromise = saveOnce().finally(() => {
    savePromise = null;
    syncSaveAvailability();
  });
  return savePromise;
}

if (typeof module === "object" && module.exports) {
  module.exports = { LibraryState, confirmDiscard, fillSongs, loadSong, renderSongList, save, selectSong, stepSong };
}
