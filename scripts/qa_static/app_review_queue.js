// Review queue: chords that share a name, a fingering and a printed reading are
// decided together, beside their scan crops. The server groups them and writes
// each decision as one undoable batch; this file never edits the open song.
//
// Rules kept here:
// - Nothing is ever selected for the reviewer. Any reload clears the selection.
// - Every decision button names the exact number of chords it will change.
// - One request at a time: busy() is true until the write AND the refresh end.
// - An unsent correction survives errors, conflicts and leaving the queue.
// - Only a case that is on screen can be selected from, edited or decided.
(function initReviewQueue(root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.ReviewQueue = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function reviewQueueFactory() {
  "use strict";

  const SCOPES = [["song", "This song"], ["album", "This album"], ["library", "Whole library"]];
  const STATUSES = [["open", "Open"], ["deferred", "Deferred"], ["reviewed", "Reviewed"], ["all", "All"]];
  const REASONS = {
    print_differs: "Print differs",
    name_mismatch: "Name does not fit the fingering",
    missing_voicing: "No fingering stored",
    invalid_name: "Name not recognised",
    unscanned: "No scan crop",
  };
  const STATUS_WORDS = { open: "Open", deferred: "Deferred", reviewed: "Reviewed" };
  const RESULT_STATUS = { confirm: "reviewed", defer: "deferred", reopen: "open" };
  const PAGE = 100;
  const MAX_SELECTION = 2000;

  const q = {
    scope: "song", status: "open", query: "", reason: "",
    data: null, groups: [], cursor: null, key: "", token: 0, loading: false, error: "",
    detail: null, rows: [], rowCursor: null, detailToken: 0, detailError: "",
    groupId: null, index: 0, focusId: null, selected: new Set(),
    writing: false, stale: false, message: "", kind: "", caseOpen: false,
    paused: false, // an interrupted change needs recovery before any new decision
  };
  const drafts = new Map(); // scope + group id -> unsent correction
  const songs = new Map();  // album/file/hash -> document, for surrounding bars
  let editor = null;        // { key, fretboard, input } for the mounted form
  let built = false;

  const plural = (count, one, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
  const el = (id) => typeof document === "undefined" ? null : document.getElementById(id);

  // ---------------------------------------------------------------- pure rules

  // The server applies a decision only where it changes something.
  function affected(decision, rows) {
    if (decision === "correct") return rows.length;
    return rows.filter((row) => row.status !== RESULT_STATUS[decision]).length;
  }

  function actionLabel(decision, count, group) {
    const stored = group?.reasons?.includes("print_differs") ? "Keep stored" : "Approve";
    if (!count) return { printed: "Use printed", correct: "Correct", defer: "Defer", reopen: "Reopen" }[decision] || stored;
    const chords = plural(count, "chord");
    if (decision === "printed") return `Use printed on ${chords}`;
    if (decision === "correct") return `Correct ${chords}`;
    if (decision === "defer") return `Defer ${chords}`;
    if (decision === "reopen") return `Reopen ${chords}`;
    return `${stored}${stored === "Approve" ? "" : " on"} ${chords}`;
  }

  function evidenceText(row) {
    if (row.evidence === "scan") {
      if (row.basis === "legacy_editorial_fallback") return "Matched using the stored fingering, not the print";
      if (row.basis === "legacy_unique_alignment") return "Inferred from neighboring matches";
      if (/^legacy_/.test(row.basis || "")) return "Matched by its position on the page";
      return "";
    }
    if (row.evidence === "excluded") return "Its scan match was rejected";
    if (row.evidence === "provisional") return "Suggested reading, not matched to the scan";
    if (!row.scan_checked) return "Scan not checked";
    return "No match on the scan";
  }

  const isWeak = (row) => ["legacy_editorial_fallback", "legacy_unique_alignment"].includes(row.basis);

  // Warnings about the evidence behind a selection, most serious first.
  function selectionWarnings(group, rows) {
    if (!group || !rows.length) return [];
    const warnings = [];
    const unseen = rows.filter((row) => row.evidence !== "scan").length;
    const weak = rows.filter((row) => row.basis === "legacy_editorial_fallback").length;
    if (!group.voicing) warnings.push("These chords have no stored fingering. Approving leaves them without one.");
    if (group.reasons.includes("name_mismatch")) warnings.push("The stored name does not fit the stored fingering.");
    if (group.reasons.includes("invalid_name")) warnings.push("The stored name is not recognised as a chord.");
    if (unseen) warnings.push(`${unseen} of ${rows.length} selected ${unseen === 1 ? "has" : "have"} no scan crop. Check the page before deciding.`);
    const inferred = rows.filter((row) => row.basis === "legacy_unique_alignment").length;
    if (inferred) warnings.push(`${inferred} of ${rows.length} selected ${inferred === 1 ? "is" : "are"} inferred from neighboring matches. Check that each shows the right chord.`);
    if (weak) warnings.push(`${plural(weak, "crop")} matched from the stored fingering, so ${weak === 1 ? "it does" : "they do"} not confirm it.`);
    return warnings;
  }

  function scanText(data, scope) {
    if (!data) return "";
    const { songs: total, checked } = data.scan;
    if (!total) return "";
    if (scope === "song")
      return checked ? "" : "This song’s scan has not been checked, so there are no crops to compare.";
    if (checked >= total) return `Scans checked for all ${plural(total, "song")}.`;
    return `Scans checked for ${checked} of ${plural(total, "song")}. To check another, open that song and choose “This song”.`;
  }

  function filterGroups(groups, query, reason) {
    const words = String(query).trim().toLowerCase().split(/\s+/).filter(Boolean);
    return groups.filter((group) => {
      if (reason && !group.reasons.includes(reason)) return false;
      // All words must fit one song, not be pieced together from several titles.
      const titles = group.titles?.length ? group.titles : [group.sample?.title];
      return titles.some((title) => {
        const text = [group.chord, group.voicing, group.printed, title].join(" ").toLowerCase();
        return words.every((word) => text.includes(word));
      });
    });
  }

  // The chart always shows the first song in a file.
  const canOpen = (row) => row.song_index === 0;
  const cannotOpenText = (row) =>
    `This chord is in arrangement ${row.song_index + 1} of its file. The chart shows only the first, so it cannot be opened there.`;

  const parse = (voicing) => String(voicing || "").split(",").map((fret) => fret === "x" ? "x" : Number(fret));

  // Only an explicit slash bass can be wrong; unknown names are left to the server.
  const wrongBass = (chord, voicing) => Boolean(chord && voicing && typeof window !== "undefined" &&
    window.ChordNaming?.shapeBassMatches?.(chord, parse(voicing)) === false);

  function nameFits(chord, voicing) {
    const naming = typeof window !== "undefined" && window.ChordNaming;
    if (!naming || !voicing) return null;
    if (wrongBass(chord, voicing)) return false;
    return (naming.shapeNameMatchesVoicing || naming.nameMatchesVoicing)(chord, parse(voicing));
  }

  // What a draft would send, or why it cannot be sent.
  function draftChange(draft, group) {
    const chord = draft.chord.trim(), voicing = draft.voicing || "";
    if (draft.error) return { error: `Fingering: ${draft.error}.` };
    if (!chord) return { error: "Enter a chord name." };
    if (!voicing && group.voicing) return { error: "Enter a fingering. A correction cannot remove one." };
    const change = {};
    if (chord !== group.chord) change.chord = chord;
    if (voicing && voicing !== group.voicing) change.voicing = voicing;
    if (!Object.keys(change).length) return { error: "Change the name or the fingering first." };
    return { change };
  }

  // -------------------------------------------------------------------- scope

  function scopeParams() {
    const params = { status: q.status };
    if (q.scope !== "library" && state.album) params.album = state.album;
    if (q.scope === "song" && state.file) params.file = state.file;
    return params;
  }
  const scopeKey = (params = scopeParams()) => [q.scope, params.album || "", params.file || "", params.status].join("\n");
  const draftKey = (id) => [q.scope === "library" ? "" : state.album, q.scope === "song" ? state.file : "", id].join("\n");
  const url = (path, params) => `${path}?${new URLSearchParams(params)}`;
  const selectedRows = () => q.rows.filter((row) => q.selected.has(row.id));
  const visibleGroups = () => filterGroups(q.groups, q.query, q.reason);
  const filtering = () => Boolean(q.query.trim() || q.reason);

  function say(message, kind = "") {
    q.message = message;
    q.kind = kind;
    const target = el("rqMessage");
    if (target) { target.textContent = message; target.dataset.kind = kind; }
  }

  // A complaint about the open correction, which its next edit makes outdated.
  let draftMessage = null;
  function sayDraft(message) {
    draftMessage = message;
    say(message, "error");
  }
  function clearDraftMessage() {
    if (draftMessage !== null && q.message === draftMessage) say("");
    draftMessage = null;
  }

  function failure(payload) {
    const error = new Error(payload?.error || "The server sent an unexpected reply.");
    error.code = payload?.code || "";
    error.stale = payload?.stale || [];
    return error;
  }

  async function get(path, params) {
    const payload = await api(url(path, params));
    if (!payload || payload.error) throw failure(payload);
    return payload;
  }

  // ------------------------------------------------------------------ loading

  // Reads the queue again from the first page. Selections never carry over.
  async function load({ note = "", kind = "", retry = true } = {}) {
    const token = ++q.token, params = scopeParams(), key = scopeKey(params);
    const sameScope = key === q.key;
    captureDraft();
    q.detailToken += 1;
    Object.assign(q, { key, loading: true, stale: false, error: "", selected: new Set(), cursor: null });
    if (!sameScope) Object.assign(q, { data: null, groups: [], detail: null, rows: [], groupId: null, index: 0, caseOpen: false });
    say(note, kind);
    paint();
    if (q.scope === "song" && !state.file) {
      Object.assign(q, { loading: false, error: "Choose a song first, or review the whole library." });
      paint();
      return false;
    }
    try {
      const data = await get("/api/review/queue", { ...params, limit: PAGE });
      if (token !== q.token) return false;
      Object.assign(q, { data, groups: data.groups, cursor: data.next_cursor, loading: false });
    } catch (error) {
      if (token !== q.token) return false;
      Object.assign(q, { loading: false, error: error.message, data: null, groups: [], detail: null, rows: [] });
      paint();
      return false;
    }
    if (filtering() && !(await loadAll(token, retry))) return false;
    if (token !== q.token) return false;
    const visible = visibleGroups();
    const at = visible.findIndex((group) => group.id === q.groupId);
    // A settled case leaves the list; the next one takes its place.
    const next = visible[at >= 0 ? at : Math.min(q.index, visible.length - 1)];
    if (next) await openCase(next.id, { keepFocus: at >= 0, retry });
    else { Object.assign(q, { detail: null, rows: [], groupId: null, caseOpen: false }); unmountEditor(); paint(); }
    return token === q.token;
  }

  async function loadMore(token = q.token, retry = true) {
    if (!q.cursor || token !== q.token) return false;
    const cursor = q.cursor;
    try {
      const data = await get("/api/review/queue", { ...scopeParams(), limit: PAGE, cursor });
      if (token !== q.token || q.cursor !== cursor) return false;
      q.groups = [...q.groups, ...data.groups];
      q.cursor = data.next_cursor;
      paintList();
      return true;
    } catch (error) {
      if (token !== q.token) return false;
      if (error.code === "stale_revision" && retry) {
        await load({ note: "Songs changed, so the queue was refreshed.", retry: false });
        return false;
      }
      say(`Could not load more cases: ${error.message}`, "error");
      return false;
    }
  }

  // Search and the problem filter work on loaded cases, so load them all first.
  async function loadAll(token = q.token, retry = true) {
    while (q.cursor && token === q.token) if (!(await loadMore(token, retry))) return false;
    return token === q.token;
  }

  async function openCase(id, { keepFocus = false, retry = true, reveal = false } = {}) {
    captureDraft();
    const token = ++q.detailToken, revision = q.data?.revision;
    const focusId = keepFocus ? q.focusId : null;
    const summary = q.groups.find((group) => group.id === id);
    if (!summary) return false;
    q.index = Math.max(0, visibleGroups().findIndex((group) => group.id === id));
    if (q.groupId !== id) unmountEditor();
    Object.assign(q, {
      groupId: id, detail: summary, rows: [], rowCursor: null, detailError: "",
      selected: new Set(), focusId: null,
    });
    // A case already visible beside the list stays open if the pane then narrows.
    if (reveal || el("reviewQueue")?.clientWidth > 760) q.caseOpen = true;
    paint();
    if (reveal) el("rqCaseTitle")?.focus();
    try {
      const params = { ...scopeParams(), revision, limit: PAGE };
      const detail = await get(`/api/review/groups/${id}`, params);
      if (token !== q.detailToken) return false;
      Object.assign(q, { detail, rows: detail.occurrences, rowCursor: detail.next_cursor });
      q.focusId = (q.rows.find((row) => row.id === focusId) || q.rows[0])?.id || null;
    } catch (error) {
      if (token !== q.detailToken) return false;
      if (retry && (error.code === "stale_revision" || error.code === "not_found"))
        return load({ note: "Songs changed, so the queue was refreshed.", retry: false });
      q.detailError = error.message;
    }
    paint();
    return !q.detailError;
  }

  async function moreRows() {
    const token = q.detailToken, cursor = q.rowCursor;
    if (!cursor) return;
    try {
      const params = { ...scopeParams(), revision: q.detail.revision, limit: PAGE, cursor };
      const page = await get(`/api/review/groups/${q.groupId}`, params);
      if (token !== q.detailToken || q.rowCursor !== cursor) return;
      q.rows = [...q.rows, ...page.occurrences];
      q.rowCursor = page.next_cursor;
      paintSheet();
      paintSelection();
    } catch (error) {
      if (token !== q.detailToken) return;
      if (error.code === "stale_revision") await load({ note: "Songs changed, so the queue was refreshed.", retry: false });
      else say(`Could not load more chords: ${error.message}`, "error");
    }
  }

  // ---------------------------------------------------------------- selection

  // On narrow panes the list replaces the case, so ask the page, not the state.
  function caseVisible() {
    const pane = el("rqCase");
    return !pane?.getClientRects || pane.getClientRects().length > 0;
  }

  // The song list slides over the case and closes again, so the selection stays,
  // but nothing may be chosen, edited or decided underneath it.
  const covered = () => typeof Shell === "object" && Boolean(Shell.drawerOpen);
  const canAct = () => isShowing() && !covered() && caseVisible();

  // A selection nobody can see must not wait for the next shortcut.
  function dropHiddenSelection() {
    if (!q.writing && q.selected.size && !caseVisible()) q.selected.clear();
  }

  function toggle(id, on = !q.selected.has(id)) {
    if (q.writing || !canAct() || !q.rows.some((row) => row.id === id)) return;
    if (on && q.selected.size >= MAX_SELECTION) {
      say(`One decision can cover at most ${MAX_SELECTION} chords.`, "error");
    } else if (on) q.selected.add(id);
    else q.selected.delete(id);
    paintSelection();
  }

  function selectRows(rows) {
    if (q.writing || !canAct()) return;
    q.selected = new Set(rows.slice(0, MAX_SELECTION).map((row) => row.id));
    paintSelection();
  }

  // ---------------------------------------------------------------- decisions

  const busy = () => q.writing;

  function blocked() {
    if (q.paused) return "Decisions are paused until the interrupted change is recovered.";
    if (q.writing) return "Wait for the current decision to finish.";
    if (q.loading) return "Wait for the queue to finish loading.";
    if (typeof savePromise !== "undefined" && savePromise) return "Wait for the song to finish saving.";
    if (typeof shapesUI === "object" && shapesUI?.writePending) return "Wait for the change in Shapes to finish.";
    return "";
  }

  // Returns true once the decision is stored, whatever happens to the refresh.
  async function decide(decision, change = {}) {
    if (!canAct()) {
      say(covered() ? "Close the song list first." : "Open a case first.", "error");
      return false;
    }
    const rows = selectedRows(), group = q.detail;
    if (!group) return false;
    if (!rows.length) { say("Select chords first. X selects the current one, Shift+X all shown.", "error"); return false; }
    if (!affected(decision, rows)) return false;
    if (decision === "correct") {
      // Judge what would be stored: the server compares notes, not the bass.
      const chord = change.chord ?? group.chord, voicing = change.voicing ?? group.voicing;
      if (wrongBass(chord, voicing)) {
        sayDraft(`Nothing was sent. ${chord} names a different bass note.${soundText(voicing)} Change the name or the fingering first.`);
        return false;
      }
    }
    const reason = blocked();
    if (reason) { say(reason, "error"); return false; }
    // The open song may have been edited here (its note, for one). Writing under
    // those edits would force a conflict, so settle them first and choose again.
    const touchesOpenSong = rows.some((row) => row.album === state.album && row.file === state.file);
    if (touchesOpenSong && typeof currentSongHasEdits === "function" && currentSongHasEdits()) {
      settleEdits(() => load({ note: "Your song edits are settled. Select the chords again." }));
      return false;
    }
    q.writing = true;
    const key = draftKey(group.id);
    captureDraft();
    const sent = JSON.stringify(drafts.get(key));
    const active = typeof document === "undefined" ? null : document.activeElement;
    let stored = false, note = "", kind = "";
    try {
      say(`Saving: ${actionLabel(decision, affected(decision, rows), group)}…`);
      paintSelection();
      let result = null;
      try {
        result = await api(url("/api/review/decisions", scopeParams()), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            group_id: group.id, revision: group.revision, decision,
            selected: rows.map((row) => row.id), ...change,
          }),
        });
      } catch (_error) { /* The reply was lost; the write may still have happened. */ }

      if (result?.code === "recovery_pending") {
        // It may be partly saved, fully reversed or never started. Only the server
        // knows which, so repeat its account and add no claim about the songs.
        q.paused = true;
        kind = "error";
        note = `This decision was not confirmed. ${result.error || "The server did not say whether any song changed, so check the songs."}`;
        await window.LibraryState?.changed?.(result.stale?.length ? result.stale : undefined);
      } else if (result?.error) {
        kind = "error";
        note = `Nothing was saved. ${result.error}`;
        const outdated = ["stale_revision", "foreign_selection", "not_found"].includes(result.code);
        if (outdated) note = "Nothing was saved: songs changed since this queue loaded. It is refreshed now, so choose the chords again.";
        const names = (result.stale || []).slice(0, 3).map((row) => row.file.replace(/\.json$/, ""));
        if (names.length) note += ` Changed: ${names.join(", ")}${result.stale.length > 3 ? "…" : ""}.`;
        // Only these mean the page is out of date; otherwise keep the selection.
        if (!outdated) {
          if (decision === "correct") draftMessage = note;
          return false;
        }
        await window.LibraryState?.changed?.(result.stale || []);
      } else if (!result || !Array.isArray(result.files)) {
        kind = "error";
        note = "The server did not confirm this decision. Check History before trying again.";
        await window.LibraryState?.changed?.();
      } else {
        stored = true;
        // The form is inert while saving. Should it change anyway, keep what is newer.
        captureDraft();
        if (JSON.stringify(drafts.get(key)) === sent) drafts.delete(key);
        unmountEditor({ capture: false });
        note = resultText(decision, result);
        kind = "ok";
        const refreshed = await window.LibraryState?.changed?.(result.files);
        if (refreshed?.current === "conflict") {
          kind = "error";
          note += " The open song has unsaved edits that were kept, but it changed on disk. Discard them and reload before saving.";
        } else if (refreshed?.current === "failed") {
          kind = "error";
          note += " The open song could not be reloaded. Use Retry in Chart.";
        }
      }
      await load({ note, kind });
    } catch (error) {
      kind = "error";
      note = `${note || "The queue could not be refreshed."} ${error.message || ""}`.trim();
    } finally {
      q.writing = false;
      if (note) say(note, kind);
      if (q.stale) await load({ note, kind });
      else paintSelection();
      if (isShowing() && stored) (el("rqCaseTitle") || el("rqEmpty"))?.focus();
      else if (isShowing() && active?.isConnected && document.activeElement === document.body) active.focus();
    }
    return stored;
  }

  // Resume only when the server's guard is off AND no listed change is open. The
  // list is limited, so an open change can be missing from it; the flag is not.
  // "unreadable" says nothing about recovery, so there the flag alone decides.
  const SETTLED = ["applied", "undone", "rolled_back", "unreadable"];
  const BY_HAND = ["rollback_failed", "undo_rollback_failed"];
  async function checkRecovery() {
    if (q.writing || !q.paused) return false;
    let history;
    try {
      history = await get("/api/review/history", {});
      if (!Array.isArray(history.batches)) throw failure();
    } catch (error) {
      say(`Could not check: ${error.message} Decisions stay paused.`, "error");
      return false;
    }
    const open = history.batches.map((batch) => batch.state).filter((name) => !SETTLED.includes(name));
    if (history.recovery_pending || open.length) {
      say(open.some((name) => BY_HAND.includes(name))
        ? "A change could not be fully reversed and must be repaired by hand. Restarting the QA server will not fix it. Decisions stay paused."
        : "The server still has a change that needs recovery. Decisions stay paused.", "error");
      return false;
    }
    q.paused = false;
    songs.clear();
    await window.LibraryState?.changed?.();
    return load({ note: "The server reports nothing left to recover. Check the chords, then choose them again.", kind: "ok" });
  }

  function resultText(decision, result) {
    const verb = { confirm: "Approved", correct: "Corrected", defer: "Deferred", reopen: "Reopened" }[decision];
    const same = result.unchanged ? ` ${plural(result.unchanged, "chord")} already had that decision.` : "";
    return `${verb} ${plural(result.entries, "chord")} in ${plural(result.songs, "song")}.${same} You can undo this in History.`;
  }

  // ------------------------------------------------------------------- drafts

  const currentDraft = () => q.groupId ? drafts.get(draftKey(q.groupId)) : null;

  function captureDraft() {
    if (!editor) return;
    const draft = drafts.get(editor.key);
    if (!draft) return;
    draft.chord = editor.input.value;
    draft.error = editor.fretboard.getError();
    // Unfinished text is kept exactly as typed; draft.voicing stays the last valid one.
    draft.raw = draft.error ? editor.text.value : null;
    if (!draft.error) {
      const voicing = editor.fretboard.hasUncommittedText()
        ? parse(editor.text.value.toLowerCase().replace(/\s/g, "")) : editor.fretboard.get();
      draft.voicing = voicing.every((fret) => fret === "x") ? "" : voicing.join(",");
    }
  }

  const isChanged = (draft) => draft.error || draft.chord.trim() !== draft.base.chord || draft.voicing !== (draft.base.voicing || "");

  function hasDraft() {
    captureDraft();
    return [...drafts.values()].some(isChanged);
  }

  // Corrections whose case is missing from a fully loaded list: say so, keep them.
  function strandedDrafts() {
    if (!q.data || q.cursor || q.loading) return [];
    const prefix = draftKey("");
    return [...drafts].filter(([key, draft]) => key.startsWith(prefix) && isChanged(draft) &&
      !q.groups.some((group) => key === draftKey(group.id)));
  }

  function startEdit(prefill = {}) {
    const group = q.detail;
    if (!group || q.writing || !canAct()) return;
    const key = draftKey(group.id);
    let draft = drafts.get(key);
    if (!draft) {
      draft = { chord: group.chord, voicing: group.voicing || "", error: "", raw: null, base: { chord: group.chord, voicing: group.voicing } };
      drafts.set(key, draft);
    } else captureDraft();
    Object.assign(draft, prefill);
    unmountEditor({ capture: false });
    paint();
    el("rqName")?.focus();
  }

  function cancelEdit() {
    if (q.writing) return;
    drafts.delete(draftKey(q.groupId));
    unmountEditor({ capture: false });
    paint();
    el("rqEditButton")?.focus();
  }

  function sendCorrection() {
    captureDraft();
    const draft = currentDraft();
    if (!draft) return false;
    const { change, error } = draftChange(draft, q.detail);
    if (error) { sayDraft(error); return false; }
    return decide("correct", change);
  }

  function usePrinted() {
    const group = q.detail;
    if (!canUsePrinted(group)) return false;
    if (!q.selected.size) return decide("correct");
    // The server refuses a name that does not fit, so offer the name for editing.
    if (nameFits(group.chord, group.printed) === false) {
      startEdit({ voicing: group.printed, error: "", raw: null });
      sayDraft(`${group.chord} does not fit the printed fingering. ${suggestions(group.printed).length
        ? "Pick a matching name in the form, or type one." : "Check the name before correcting."}`);
      return false;
    }
    return decide("correct", { voicing: group.printed });
  }
  const canUsePrinted = (group) => Boolean(group?.printed && group.printed !== group.voicing);

  // --------------------------------------------------------- entering, leaving

  // Save, discard or cancel local song edits, then continue. Never saves alone.
  function settleEdits(resume) {
    const next = async () => {
      // Discard only drops the "unsaved" mark; the document itself must be reread.
      if (state.doc && JSON.stringify(state.doc) !== state.savedSnapshot && typeof loadSong === "function")
        await loadSong({ view: state.activeView === "queue" ? "queue" : state.activeView });
      return resume();
    };
    if (typeof currentSongHasEdits === "function" && !currentSongHasEdits()) return resume();
    if (typeof confirmDiscard === "function" && confirmDiscard(next) === false) return false;
    return next();
  }

  function open(options = {}) {
    if (q.writing) return state.activeView === "queue" || showView("queue");
    return settleEdits(() => {
      if (SCOPES.some(([id]) => id === options.scope)) q.scope = options.scope;
      if (STATUSES.some(([id]) => id === options.status)) q.status = options.status;
      if (!state.file && !options.scope) q.scope = "library";
      if (state.activeView === "queue") { load(); return true; }
      return showView("queue");
    });
  }

  // showView() calls this each time it shows the queue, including mid-refresh.
  function show(entering = true) {
    build();
    syncScope();
    if (entering && typeof forgetUnsavedRedo === "function") forgetUnsavedRedo();
    if (q.writing) { paint(); return; }
    if (entering || q.stale || q.key !== scopeKey()) load();
    else paint();
  }

  const isShowing = () => state.activeView === "queue";

  function historyChanged() {
    songs.clear();
    q.stale = true;
    if (!q.writing && isShowing()) load({ note: "A change was undone, so the queue was refreshed." });
  }

  function setScope(scope) {
    if (q.writing || scope === q.scope) return;
    captureDraft();
    unmountEditor();
    q.scope = scope;
    syncScope();
    load();
  }
  function setStatus(status) {
    if (q.writing || status === q.status) return;
    q.status = status;
    load();
  }
  function syncScope() {
    if (typeof document === "undefined" || !document.body) return;
    document.body.dataset.queueScope = q.scope;
    if (typeof applyLayoutToggles === "function" && isShowing()) applyLayoutToggles();
  }

  let filterRun = 0;
  async function setFilter(values) {
    const run = ++filterRun;
    Object.assign(q, values);
    q.selected.clear();
    paint();
    if (filtering() && q.cursor && !(await loadAll())) return;
    if (run !== filterRun) return;
    const visible = visibleGroups();
    if (visible.some((group) => group.id === q.groupId)) paint();
    else if (visible.length) await openCase(visible[0].id);
    else {
      captureDraft();
      q.detailToken += 1;
      Object.assign(q, { detail: null, rows: [], groupId: null, caseOpen: false });
      paint();
    }
  }

  // Coordinates only mean something in the exact file revision they came from.
  const isOpen = (row) => state.album === row.album && state.file === row.file;
  const isExact = (row) => Boolean(isOpen(row) && state.doc && state.songRevision === row.document_sha256);
  let opening = null;

  async function openInSong(row, view) {
    if (!row) return false;
    if (!canOpen(row)) { say(cannotOpenText(row), "error"); return false; }
    if (q.writing) { say("Wait for the current decision to finish.", "error"); return false; }
    const go = () => {
      jumpToEntry({ si: row.si, bi: row.bi, ei: row.ei });
      if (view === "chordReview") toggleChordReview();
      return true;
    };
    if (isExact(row)) return go();
    return settleEdits(async () => {
      const request = opening = { left: "" };
      const refresh = () => load({
        note: "That song changed since the queue loaded, so it was not opened. The queue is refreshed; choose the chord again.",
        kind: "error",
      });
      if (!isExact(row)) {
        if (typeof albums !== "undefined" && !albums.some((album) => album.album === row.album &&
            album.songs.some((record) => record.file === row.file))) { await refresh(); return false; }
        if (!isOpen(row)) {
          $("albumSel").value = row.album;
          fillSongs();
          $("songSel").value = row.file;
        }
        // Stay here until the revision is known to match.
        await loadSong({ view: "queue" });
      }
      if (opening !== request || !isOpen(row)) return false; // A newer choice won.
      opening = null;
      if (request.left) { showView(request.left); return false; }
      if (!isShowing()) return false;
      if (!state.doc) { say("That song could not be opened. Try again.", "error"); return false; }
      if (!isExact(row)) { await refresh(); return false; }
      return go();
    });
  }

  // showView() reports leaving, so a song still loading does not pull anyone back.
  function leave(view) {
    captureDraft();
    if (!q.writing) q.selected.clear();
    if (opening) opening.left = view;
  }

  // ---------------------------------------------------------------- rendering

  const icon = (path) => `<svg class="icon" viewBox="0 0 20 20" aria-hidden="true"><path d="${path}"/></svg>`;

  function build() {
    const root = el("reviewQueue");
    if (!root || built) return;
    built = true;
    root.innerHTML = `
      <div class="rq-head">
        <div class="rq-scope" role="group" aria-label="Review scope">${SCOPES.map(([id, label]) =>
          `<button type="button" data-rq-scope="${id}">${label}</button>`).join("")}</div>
        <div class="rq-status" role="group" aria-label="Decision status">${STATUSES.map(([id, label]) =>
          `<button type="button" data-rq-status="${id}">${label} <span class="rq-n" data-rq-count="${id}"></span></button>`).join("")}</div>
        <div class="rq-find">
          <input type="search" id="rqSearch" aria-label="Search cases by chord, fingering or song" placeholder="Chord, fingering or song" autocomplete="off">
          <select id="rqReason" aria-label="Show cases by problem"><option value="">Any problem</option>${Object.entries(REASONS).map(([id, label]) =>
            `<option value="${id}">${label}</option>`).join("")}</select>
        </div>
        <div class="rq-progress"><progress id="rqProgress" max="1" value="0" aria-label="Chords reviewed in this scope"></progress><span id="rqProgressText"></span></div>
      </div>
      <p id="rqMessage" class="rq-message" role="status" aria-live="polite"></p>
      <div id="rqNotes" class="rq-notes"></div>
      <div class="rq-body">
        <nav class="rq-cases" aria-label="Cases"><p id="rqListText" class="rq-list-text"></p><ul id="rqList"></ul><button type="button" id="rqMore" class="rq-quiet" hidden>Load more cases</button></nav>
        <div id="rqCase" class="rq-case">
          <button type="button" id="rqBack" class="rq-quiet rq-back">${icon("M12 4 6 10l6 6")}All cases</button>
          <div id="rqEmpty" class="rq-empty" tabindex="-1" hidden></div>
          <div id="rqContent">
            <div class="rq-title"><h1 id="rqCaseTitle" tabindex="-1"></h1><span id="rqWhere"></span>
              <span class="rq-step"><button type="button" id="rqPrev" class="rq-quiet" title="Previous case (K)">Previous</button><button type="button" id="rqNext" class="rq-quiet" title="Next case (J)">Next</button></span></div>
            <ul id="rqReasons" class="rq-reasons" aria-label="Problems"></ul>
            <div class="rq-compare">
              <section class="rq-card" aria-label="Printed on the page"><h2>Printed</h2><div id="rqCrop" class="rq-crop"></div></section>
              <section class="rq-card" aria-label="How the print was read"><h2>Print read as</h2><div id="rqPrinted" class="rq-diagram"></div></section>
              <section class="rq-card" aria-label="Stored fingering"><h2>Stored</h2><div id="rqStored" class="rq-diagram"></div></section>
            </div>
            <p id="rqDifference" class="rq-difference"></p>
            <div id="rqContext" class="rq-context"></div>
            <div id="rqEdit"></div>
            <div class="rq-sheet-head"><h2 id="rqSheetTitle"></h2><span id="rqSelectTools"></span></div>
            <ul id="rqSheet" class="rq-sheet" aria-labelledby="rqSheetTitle"></ul>
            <button type="button" id="rqMoreRows" class="rq-quiet" hidden></button>
          </div>
          <div id="rqActions" class="rq-actions" role="group" aria-label="Decision">
            <div id="rqWarnings" class="rq-warnings" aria-live="polite"></div>
            <div class="rq-buttons">
              <span id="rqSelected" class="rq-selected" aria-live="polite"></span>
              <button type="button" data-rq-decide="printed" aria-keyshortcuts="A"></button>
              <button type="button" data-rq-decide="confirm" aria-keyshortcuts="R"></button>
              <button type="button" id="rqEditButton" aria-keyshortcuts="E">Correct… <kbd>E</kbd></button>
              <button type="button" data-rq-decide="defer" aria-keyshortcuts="S"></button>
              <button type="button" data-rq-decide="reopen" aria-keyshortcuts="Shift+R"></button>
              <button type="button" id="rqApply" class="rq-primary" hidden></button>
              <button type="button" id="rqCancel" hidden>Discard correction</button>
            </div>
          </div>
        </div>
      </div>`;
    root.addEventListener("click", onClick);
    root.addEventListener("change", onChange);
    let timer = 0;
    el("rqSearch").addEventListener("input", (event) => {
      clearTimeout(timer);
      timer = setTimeout(() => setFilter({ query: event.target.value }), 180);
    });
    // Image errors do not bubble. A crop that cannot load is missing evidence.
    root.addEventListener("error", (event) => {
      if (event.target.tagName !== "IMG") return;
      const note = document.createElement("span");
      note.className = "rq-nocrop";
      note.textContent = "Crop could not be loaded";
      event.target.replaceWith(note);
    }, true);
    document.addEventListener("qa:history-changed", historyChanged);
    // The pane also narrows without a window resize, when the scan is shown.
    if (typeof ResizeObserver === "function") new ResizeObserver(() => {
      if (!q.selected.size || q.writing || caseVisible()) return;
      paintSelection();
    }).observe(root);
  }

  function onChange(event) {
    const { checked, value, id, dataset } = event.target; // Read first: focusing a row repaints its checkbox.
    if (dataset?.rqSelect) {
      focusRow(dataset.rqSelect, { move: false });
      toggle(dataset.rqSelect, checked);
    } else if (id === "rqReason") setFilter({ reason: value });
  }

  function onClick(event) {
    const hit = (selector) => event.target.closest(selector);
    let target;
    if ((target = hit("[data-rq-scope]"))) return setScope(target.dataset.rqScope);
    if ((target = hit("[data-rq-status]"))) return setStatus(target.dataset.rqStatus);
    if ((target = hit("[data-rq-case]"))) { if (!q.writing) openCase(target.dataset.rqCase, { reveal: true }); return; }
    if ((target = hit("[data-rq-focus]"))) return focusRow(target.dataset.rqFocus, { move: false });
    if ((target = hit("[data-rq-decide]"))) return act(target.dataset.rqDecide);
    if ((target = hit("[data-rq-pick]"))) return pick(target.dataset.rqPick);
    if ((target = hit("[data-rq-open]"))) return openInSong(focusedRow(), target.dataset.rqOpen);
    if ((target = hit("[data-rq-name]"))) return fillName(Number(target.dataset.rqName));
    if ((target = hit("[data-rq-forget]"))) {
      if (q.writing) return;
      drafts.delete(target.dataset.rqForget); return paintHead(); }
    if (hit("#rqRecheck")) return checkRecovery();
    if (hit("#rqEditButton")) return startEdit();
    if (hit("#rqCancel")) return cancelEdit();
    if (hit("#rqApply")) return sendCorrection();
    if (hit("#rqMore")) return loadMore();
    if (hit("#rqMoreRows")) return moreRows();
    if (hit("#rqRetry")) return load();
    if (hit("#rqPrev")) return stepCase(-1);
    if (hit("#rqNext")) return stepCase(1);
    if (hit("#rqBack")) return closeCase();
  }

  function act(decision) {
    if (decision === "printed") return usePrinted();
    return decide(decision);
  }
  function pick(kind) {
    selectRows(kind === "none" ? [] : kind === "scan" ? q.rows.filter((row) => row.evidence === "scan") : q.rows);
  }
  function closeCase() {
    q.caseOpen = false;
    paint();
    el("rqList")?.querySelector('[aria-current="true"]')?.focus();
  }
  function stepCase(dir) {
    if (q.writing) return;
    const visible = visibleGroups(), at = visible.findIndex((group) => group.id === q.groupId);
    const next = visible[at + dir];
    if (next) openCase(next.id);
    else if (dir > 0 && q.cursor) loadMore().then((ok) => { if (ok) stepCase(dir); });
  }

  function paint() {
    if (!el("rqList")) return;
    paintHead();
    paintList();
    paintCase();
  }

  function paintHead() {
    const counts = q.data?.counts;
    for (const button of document.querySelectorAll("[data-rq-scope]")) {
      button.setAttribute("aria-pressed", String(button.dataset.rqScope === q.scope));
      button.disabled = q.writing || (button.dataset.rqScope !== "library" && !state.album);
    }
    for (const button of document.querySelectorAll("[data-rq-status]")) {
      button.setAttribute("aria-pressed", String(button.dataset.rqStatus === q.status));
      button.disabled = q.writing;
    }
    for (const span of document.querySelectorAll("[data-rq-count]"))
      span.textContent = counts ? counts[span.dataset.rqCount === "all" ? "total" : span.dataset.rqCount] : "";
    el("rqProgress").max = counts?.total || 1;
    el("rqProgress").value = counts?.reviewed || 0;
    el("rqProgressText").textContent = counts ? `${counts.reviewed} of ${counts.total} reviewed` : "";
    const notes = [];
    if (q.data?.unreadable.length) {
      const names = q.data.unreadable.slice(0, 3).map((row) => row.file).join(", ");
      const more = q.data.unreadable.length >= 20 ? "At least 20 song files" : plural(q.data.unreadable.length, "song file");
      notes.push(`${more} could not be read and ${q.data.unreadable.length === 1 ? "is" : "are"} not counted: ${names}${q.data.unreadable.length > 3 ? "…" : ""}`);
    }
    const scan = scanText(q.data, q.scope);
    if (scan) notes.push(scan);
    const paused = !q.paused ? "" : `<p class="rq-paused">Decisions are paused until the server has recovered an interrupted change. Restarting the QA server recovers some changes; others must be repaired by hand. <button type="button" id="rqRecheck"${q.writing ? " disabled" : ""}>Check again</button></p>`;
    el("rqNotes").innerHTML = paused + notes.map((note) => `<p>${esc(note)}</p>`).join("") + strandedDrafts().map(([key, draft]) =>
      `<p class="rq-stranded">Unsent correction kept: ${esc(draft.base.chord)} to ${esc(draft.chord)}${draft.raw ?? draft.voicing ? `, ${esc(draft.raw ?? draft.voicing)}` : ""}. Its chords are not in this list. <button type="button" class="rq-quiet" data-rq-forget="${esc(key)}">Discard it</button></p>`).join("");
  }

  function paintList() {
    const list = el("rqList");
    if (!list) return;
    const visible = visibleGroups(), total = q.data?.filtered.groups ?? 0;
    el("rqListText").textContent = q.loading && !q.groups.length ? "Loading cases…"
      : !q.data ? "" : filtering()
        ? `${plural(visible.length, "case")} found${q.cursor ? `, ${q.groups.length} of ${total} searched…` : ` in ${total}`}`
        : `${plural(total, "case")}, ${plural(q.data.filtered.entries, "chord")}`;
    list.innerHTML = visible.map((group) => {
      const current = group.id === q.groupId;
      const problems = group.reasons.filter((reason) => reason !== "unscanned").map((reason) => REASONS[reason]);
      const draft = drafts.get(draftKey(group.id));
      return `<li><button type="button" class="rq-row" data-rq-case="${esc(group.id)}"${current ? ' aria-current="true"' : ""}>
        <span class="rq-row-main"><b>${esc(group.chord)}</b><code>${esc(group.voicing || "no fingering")}</code>
        ${problems.length ? `<span class="rq-problem">${esc(problems.join(", "))}</span>` : ""}
        ${draft && isChanged(draft) ? '<span class="rq-draft">Unsent correction</span>' : ""}</span>
        <span class="rq-times">${group.entries} <small>${group.entries === 1 ? "chord" : "chords"}</small>${q.scope === "song" ? "" : `<small class="rq-songs">${plural(group.songs, "song")}</small>`}</span></button></li>`;
    }).join("");
    el("rqMore").hidden = !q.cursor || filtering();
    list.querySelector('[aria-current="true"]')?.scrollIntoView?.({ block: "nearest" });
  }

  function paintCase() {
    const group = q.detail, empty = el("rqEmpty");
    el("reviewQueue").classList.toggle("rq-case-open", q.caseOpen);
    el("reviewQueue").setAttribute("aria-busy", String(q.loading || q.writing));
    el("rqContent").hidden = !group;
    el("rqActions").hidden = !group || Boolean(q.detailError);
    empty.hidden = Boolean(group);
    if (!group) {
      empty.innerHTML = q.error
        ? `<h1>The queue could not be loaded</h1><p>${esc(q.error)}</p><button type="button" id="rqRetry">Try again</button>`
        : q.loading || !q.data ? "<p>Loading cases…</p>" : `<h1>${esc(emptyTitle())}</h1><p>${esc(emptyHelp())}</p>`;
      unmountEditor();
      return;
    }
    el("rqCaseTitle").textContent = group.chord;
    el("rqWhere").textContent = `${plural(group.entries, "chord")} in ${q.scope === "song" ? "this song" : plural(group.songs, "song")}`;
    const visible = visibleGroups(), at = visible.findIndex((item) => item.id === group.id);
    el("rqPrev").disabled = at <= 0;
    el("rqNext").disabled = at < 0 || (at === visible.length - 1 && !q.cursor);
    el("rqReasons").innerHTML = group.reasons.map((reason) =>
      `<li data-reason="${esc(reason)}">${esc(reasonText(reason, group))}</li>`).join("");
    const draw = (voicing, compareTo) => voicing
      ? `${ChordDiagram.svg(voicing, { orientation: "horizontal", compareTo })}<code>${esc(voicing)}</code>`
      : '<span class="rq-nocrop">None</span>';
    el("rqPrinted").innerHTML = draw(group.printed, "");
    el("rqStored").innerHTML = draw(group.voicing, group.printed);
    const diffs = ChordDiagram.differences(group.voicing, group.printed);
    el("rqDifference").textContent = Shell.comparisonText(group.printed, group.voicing, group.evidence === "provisional");
    el("rqDifference").dataset.result = !diffs ? "unknown" : diffs.length ? "differs" : "matches";
    paintSheet();
    paintFocus();
    mountEditor();
    paintSelection();
  }

  function reasonText(reason, group) {
    if (reason !== "unscanned" || group.evidence !== "mixed") return REASONS[reason] || reason;
    return "Some chords have no scan crop";
  }
  function emptyTitle() {
    if (filtering()) return "No matching cases";
    return { open: "Nothing left to review here", deferred: "Nothing deferred", reviewed: "Nothing reviewed yet", all: "No chords here" }[q.status];
  }
  function emptyHelp() {
    if (filtering()) return "Clear the search or choose another problem.";
    const { deferred = 0 } = q.data.counts;
    if (q.status === "open" && deferred) return `${plural(deferred, "chord")} still deferred. Open Deferred to settle ${deferred === 1 ? "it" : "them"}.`;
    return q.status === "open" ? "Use Finish song when the rest of the song is checked, or widen the scope." : "Choose another status above.";
  }

  const place = (row) => `Section ${row.si + 1}, bar ${row.bi + 1}, chord ${row.ei + 1}`;

  function paintSheet() {
    el("rqSheetTitle").textContent = q.detailError ? "" : "Choose the chords this decision covers";
    const sheet = el("rqSheet");
    if (q.detailError) {
      sheet.innerHTML = `<li class="rq-nocrop" role="alert">Could not load these chords: ${esc(q.detailError)} <button type="button" id="rqRetry">Try again</button></li>`;
      return;
    }
    if (!q.rows.length) { sheet.innerHTML = '<li class="rq-nocrop">Loading chords…</li>'; return; }
    sheet.innerHTML = q.rows.map((row) => {
      const short = `S${row.si + 1} · bar ${row.bi + 1}${row.ei ? ` · ${row.ei + 1}` : ""}`;
      const note = evidenceText(row), title = q.scope === "song" ? "" : `${row.title}, `;
      const image = row.crop_url
        ? `<img loading="lazy" decoding="async" src="${esc(row.crop_url)}" alt="">` : `<span class="rq-nocrop">${esc(note)}</span>`;
      return `<li class="rq-tile" data-rq-row="${esc(row.id)}" data-status="${esc(row.status)}">
        <button type="button" data-rq-focus="${esc(row.id)}" tabindex="-1" aria-label="Show ${esc(title + place(row))}">${image}</button>
        <label><input type="checkbox" data-rq-select="${esc(row.id)}" tabindex="-1" aria-label="Select ${esc(title + place(row))}${note ? `. ${esc(note)}` : ""}">
        <span>${q.scope === "song" ? "" : `<b>${esc(row.title)}</b>`}${esc(short)}${row.status === "open" ? "" : `<em>${STATUS_WORDS[row.status]}</em>`}${row.basis === "legacy_unique_alignment" ? '<em class="rq-inferred">Inferred match</em>' : ""}</span></label></li>`;
    }).join("");
    const left = q.detail.entries - q.rows.length;
    el("rqMoreRows").hidden = !q.rowCursor;
    el("rqMoreRows").textContent = `Load ${plural(Math.min(left, PAGE), "more chord", "more chords")} (${left} not shown)`;
  }

  // Selection changes touch only state, never the images or keyboard focus.
  function paintSelection() {
    if (!el("rqList")) return;
    dropHiddenSelection();
    paintHead();
    const group = q.detail, rows = selectedRows(), off = q.writing || q.loading;
    el("reviewQueue").setAttribute("aria-busy", String(off));
    el("rqEdit").inert = q.writing;
    el("rqSearch").disabled = el("rqReason").disabled = q.writing;
    for (const tile of el("rqSheet").querySelectorAll("[data-rq-row]")) {
      const id = tile.dataset.rqRow, on = q.selected.has(id), focused = id === q.focusId;
      tile.classList.toggle("is-selected", on);
      tile.classList.toggle("is-focused", focused);
      const box = tile.querySelector("input"), button = tile.querySelector("button");
      box.checked = on;
      box.disabled = off;
      box.tabIndex = button.tabIndex = focused ? 0 : -1;
      if (focused) button.setAttribute("aria-current", "true"); else button.removeAttribute("aria-current");
    }
    if (!group) return;
    const scanned = q.rows.filter((row) => row.evidence === "scan").length;
    el("rqSelectTools").innerHTML = !q.rows.length ? "" : [
      `<button type="button" class="rq-quiet" data-rq-pick="all"${off ? " disabled" : ""}>Select ${q.rowCursor ? `the ${q.rows.length} shown` : `all ${q.rows.length}`}</button>`,
      scanned && scanned < q.rows.length ? `<button type="button" class="rq-quiet" data-rq-pick="scan"${off ? " disabled" : ""}>Select ${scanned} with a crop</button>` : "",
      `<button type="button" class="rq-quiet" data-rq-pick="none"${off || !rows.length ? " disabled" : ""}>Clear</button>`,
    ].join("");
    const touched = new Set(rows.map((row) => `${row.album}/${row.file}/${row.song_index}`)).size;
    el("rqSelected").textContent = rows.length
      ? `${plural(rows.length, "chord")} selected${q.scope === "song" ? "" : ` in ${plural(touched, "song")}`}` : "No chords selected";
    el("rqWarnings").innerHTML = selectionWarnings(group, rows).map((text) => `<p>${esc(text)}</p>`).join("");
    const editing = Boolean(currentDraft());
    const keys = { printed: "A", confirm: "R", defer: "S", reopen: "⇧R" };
    for (const button of document.querySelectorAll("[data-rq-decide]")) {
      const decision = button.dataset.rqDecide;
      const count = affected(decision === "printed" ? "correct" : decision, rows);
      const offered = decision === "printed" ? canUsePrinted(group)
        : decision === "reopen" ? group.statuses.deferred + group.statuses.reviewed > 0 : true;
      button.hidden = !offered || editing;
      button.disabled = off || q.paused || !count;
      button.classList.toggle("rq-primary", decision === (canUsePrinted(group) ? "printed" : "confirm"));
      button.innerHTML = `${esc(actionLabel(decision, count, group))} <kbd>${keys[decision]}</kbd>`;
    }
    el("rqEditButton").hidden = editing;
    el("rqEditButton").disabled = off;
    el("rqApply").hidden = el("rqCancel").hidden = !editing;
    el("rqApply").textContent = actionLabel("correct", rows.length, group);
    el("rqApply").disabled = off || q.paused || !rows.length;
    el("rqCancel").disabled = off;
  }

  const focusedRow = () => q.rows.find((row) => row.id === q.focusId);

  function focusRow(id, { move = true } = {}) {
    if (!q.rows.some((row) => row.id === id)) return;
    q.focusId = id;
    paintFocus();
    paintSelection();
    const tile = [...el("rqSheet")?.querySelectorAll("[data-rq-row]") || []].find((item) => item.dataset.rqRow === id);
    if (move) tile?.querySelector("button").focus();
    tile?.scrollIntoView?.({ block: "nearest" });
  }
  function stepRow(dir) {
    const at = q.rows.findIndex((row) => row.id === q.focusId);
    const next = q.rows[Math.max(0, Math.min(q.rows.length - 1, at + dir))];
    if (next) focusRow(next.id);
  }

  // The chord being looked at: its crop, and the bars around it.
  function paintFocus() {
    const crop = el("rqCrop"), context = el("rqContext"), row = focusedRow();
    if (!crop) return;
    if (!row) { crop.innerHTML = '<span class="rq-nocrop">Loading…</span>'; context.innerHTML = ""; return; }
    const note = evidenceText(row);
    const source = row.crop_url ? `<img src="${esc(row.crop_url)}" alt="Printed chord diagram, ${esc(place(row))}">` : "";
    // Repainting must not refetch an image that is already on screen.
    if (crop.dataset.row !== row.id || !source !== !crop.querySelector("img")) {
      crop.dataset.row = row.id;
      crop.innerHTML = `${source}${note ? `<span class="${!source ? "rq-nocrop" : isWeak(row) ? "rq-basis is-weak" : "rq-basis"}">${esc(note)}</span>` : ""}`;
    }
    context.innerHTML = `<div class="rq-place"><b>${esc(row.title)}</b> ${esc(place(row))}${row.page ? `, page ${row.page}` : ""}</div>
      <div id="rqBars" class="rq-bars"></div>
      ${canOpen(row) ? `<div class="rq-links"><button type="button" class="rq-quiet" data-rq-open="bars">Open in chart</button><button type="button" class="rq-quiet" data-rq-open="chordReview">Step through from here</button></div>`
        : `<p class="rq-place">${esc(cannotOpenText(row))}</p>`}`;
    paintBars(row);
  }

  async function paintBars(row) {
    const key = `${row.album}/${row.file}/${row.document_sha256}`;
    let doc = songs.get(key);
    if (!doc) {
      try { doc = await api(`/api/song/${encodeURIComponent(row.album)}/${encodeURIComponent(row.file)}`); }
      catch (_error) { doc = null; }
      // A newer file has other bars at these positions; showing them would mislead.
      if (doc && doc[Symbol.for("songsheetRevision")] !== row.document_sha256) doc = null;
      if (doc?.songs) {
        if (songs.size > 40) songs.clear();
        songs.set(key, doc);
      }
    }
    const target = el("rqBars");
    if (!target || q.focusId !== row.id) return;
    const bars = doc?.songs?.[row.song_index]?.sections?.[row.si]?.bars;
    target.innerHTML = !bars ? "<span>The surrounding bars are not available for this version of the song.</span>"
      : [-1, 0, 1].map((step) => {
        const bar = bars[row.bi + step];
        if (!bar) return "";
        return `<span class="rq-bar${step ? "" : " is-here"}"><small>${row.bi + step + 1}</small>${bar.map((entry, index) =>
          `<span${!step && index === row.ei ? ' class="is-chord"' : ""}><b>${esc(entry.chord)}</b>${esc(entry.text || "")}</span>`).join("")}</span>`;
      }).join("");
  }

  // Names the fingering really spells. One that would be refused is never offered.
  function suggestions(voicing) {
    const naming = typeof window !== "undefined" && window.ChordNaming;
    const suggest = naming && (naming.suggestShapeNames || naming.suggestNames);
    if (!voicing || !suggest) return [];
    return suggest(parse(voicing)).map((item) => item.name)
      .filter((name) => nameFits(name, voicing) !== false).slice(0, 4);
  }
  // Unfinished fingering text has no names yet; the last valid one is not on screen.
  const draftNames = (draft) => draft && !draft.error ? suggestions(draft.voicing) : [];

  function soundText(voicing) {
    // Sorted by pitch: on crossed strings the lowest string is not always the bass.
    const naming = window.ChordNaming, read = naming?.shapeNotes || naming?.pcNotes;
    const notes = read?.(parse(voicing)) || [];
    return notes.length ? ` It sounds ${notes.join(", ")}, with ${notes[0]} in the bass.` : "";
  }

  function fitText(draft, names) {
    const chord = draft.chord.trim();
    if (draft.error) return { text: "Finish the fingering to see names that match it." };
    if (!draft.voicing || !chord) return { text: "" };
    const fits = nameFits(chord, draft.voicing);
    if (fits === false) return {
      kind: "error",
      text: `${chord} does not fit this fingering, so it cannot be saved.${soundText(draft.voicing)} ` +
        (names.length ? "Pick a matching name or type one." : "No matching name was found. Type one, or check the fingering."),
    };
    if (fits && chord !== draft.base.chord)
      return { kind: "ok", text: `${chord} fits this fingering. It is saved only when you press Correct.` };
    return { text: "" };
  }

  function mountEditor() {
    const slot = el("rqEdit"), draft = currentDraft();
    if (!slot) return;
    if (!draft) { unmountEditor(); return; }
    if (editor?.key === draftKey(q.groupId)) return;
    slot.innerHTML = `<section class="rq-edit" aria-label="Correct the selected chords"><h2>Correct the selected chords</h2>
      <div class="rq-edit-grid"><div><label for="rqName">Chord name</label><input id="rqName" type="text" autocomplete="off" spellcheck="false">
      <div id="rqNamesBox" role="group" aria-labelledby="rqNamesLabel" hidden><p id="rqNamesLabel" class="rq-names-label">Names that match this fingering</p>
      <div id="rqNames" class="rq-names"></div></div><p id="rqFit" class="rq-fit" role="status"></p></div>
      <div id="rqFretboard"></div></div></section>`;
    const input = el("rqName");
    input.value = draft.chord;
    const changed = () => {
      if (!editor) return; // Still filling the form in.
      captureDraft();
      clearDraftMessage();
      paintNames();
    };
    const fretboard = window.Fretboard(el("rqFretboard"), changed, { showIntervals: false });
    if (draft.voicing) fretboard.set(parse(draft.voicing));
    const text = el("rqFretboard").querySelector(".fb-text");
    if (draft.raw !== null) {
      text.value = draft.raw;
      text.dispatchEvent(new Event("input", { bubbles: true })); // Shows why it is not valid yet.
    }
    input.addEventListener("input", changed);
    text.addEventListener("input", changed); // The fretboard reports only finished text.
    input.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && !event.isComposing) { event.preventDefault(); if (!event.repeat) sendCorrection(); }
    });
    editor = { key: draftKey(q.groupId), input, fretboard, text };
    paintNames();
  }

  function paintNames() {
    const draft = editor && drafts.get(editor.key);
    if (!draft || !el("rqNames")) return;
    const names = draftNames(draft), fit = fitText(draft, names);
    el("rqNamesBox").hidden = !names.length;
    // Clicking a name first blurs the fingering field, which reports a change.
    // Replacing the button then would lose the click, so keep buttons that still apply.
    const buttons = names.map((name, index) =>
      `<button type="button" data-rq-name="${index}">${esc(name)} <kbd>${index + 1}</kbd></button>`).join("");
    if (editor.buttons !== buttons) el("rqNames").innerHTML = editor.buttons = buttons;
    for (const button of el("rqNames").querySelectorAll("button"))
      button.setAttribute("aria-pressed", String(names[button.dataset.rqName] === draft.chord.trim()));
    el("rqFit").textContent = fit.text;
    el("rqFit").dataset.kind = fit.kind || "";
  }

  // Fills the name only. Sending it stays a separate, counted decision.
  function fillName(index) {
    captureDraft();
    const draft = editor && drafts.get(editor.key), name = draftNames(draft)[index];
    if (!name || q.writing || !canAct()) return false;
    editor.input.value = name;
    captureDraft();
    clearDraftMessage();
    paintNames();
    return true;
  }

  function unmountEditor({ capture = true } = {}) {
    if (capture) captureDraft();
    editor = null;
    const slot = el("rqEdit");
    if (slot) slot.innerHTML = "";
  }

  // ----------------------------------------------------------------- keyboard

  function onKey(event, typing) {
    const key = String(event.key || "").toLowerCase(), command = event.metaKey || event.ctrlKey;
    const take = (action) => { event.preventDefault(); if (!event.repeat) action(); };
    if (command && key === "s") return take(() => {
      if (q.writing) say("Wait for the current decision to finish.", "error");
      else if (state.dirty || (typeof currentSongHasEdits === "function" && currentSongHasEdits())) save();
      else say("Decisions are saved as you make them. There is nothing else to save.");
    });
    if (event.defaultPrevented || event.isComposing) return;
    if (key === "escape") {
      if (typing) { event.target.blur?.(); return take(() => {}); }
      if (q.selected.size && !q.writing) return take(() => selectRows([]));
      if (q.caseOpen) return take(closeCase);
      return;
    }
    if (typing) return;
    if (command && (key === "z" || key === "y") && !event.altKey) return take(() => {
      if (q.writing) return say("Wait for the current decision to finish.", "error");
      // An unsaved song edit, such as the note, is newer than any saved decision.
      if (key === "y" || event.shiftKey) {
        if (typeof hasUnsavedRedo === "function" && hasUnsavedRedo()) redo();
        else say("There is no undone song edit to redo.");
      } else if (typeof hasUnsavedUndo === "function" && hasUnsavedUndo()) undo();
      else window.HistoryUI?.undoLatest?.();
    });
    if (command || event.altKey) return;
    if (key === "?" || key === "/") return take(() => showShortcutDialog());
    if (key === "\\") return take(() => { if (q.scope === "song") toggleLayoutPane("pages"); });
    if (covered()) return; // Changing case underneath would also drop the selection.
    if (/^[1-4hlxears]$|^arrow(left|right)$/.test(key) && !caseVisible()) {
      if (/^[xears]$/.test(key)) take(() => say("Open a case first."));
      return;
    }
    if (/^[1-4]$/.test(key)) { if (editor) take(() => fillName(Number(key) - 1)); return; }
    // Moving may repeat while a key is held; decisions never do.
    if (["j", "arrowdown", "k", "arrowup"].includes(key)) {
      event.preventDefault();
      return stepCase(key === "j" || key === "arrowdown" ? 1 : -1);
    }
    if (["h", "arrowleft", "l", "arrowright"].includes(key)) {
      event.preventDefault();
      return stepRow(key === "l" || key === "arrowright" ? 1 : -1);
    }
    if (key === "x") return take(() => event.shiftKey ? selectRows(q.rows) : q.focusId && toggle(q.focusId));
    if (key === "e") return take(() => startEdit());
    const decision = { a: "printed", r: event.shiftKey ? "reopen" : "confirm", s: "defer" }[key];
    if (!decision) return;
    take(() => {
      if (currentDraft()) return say("Send or discard the open correction first.", "error");
      act(decision);
    });
  }

  return {
    open, show, leave, busy, hasDraft, onKey,
    get scope() { return q.scope; },
    // For tests.
    _state: q, _drafts: drafts,
    affected, actionLabel, evidenceText, selectionWarnings, scanText, filterGroups, draftChange,
    load, openCase, toggle, selectRows, decide, usePrinted, startEdit, sendCorrection, fillName, onChange, openInSong, checkRecovery, closeCase, historyChanged, setScope, setStatus,
  };
});
