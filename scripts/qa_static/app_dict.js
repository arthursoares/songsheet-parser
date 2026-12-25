// ---- Dictionary view ----
// Per-song chord dictionary UI: grouped voicings (pure logic in
// chord_dictionary.js), batch edit, and the multi-select merge flow.
// Drafts outlive the DOM: every re-render rebuilds the rows, so typed values are
// captured first and restored after. They end only by Apply, Cancel, an explicit
// Discard, or loading another song.
let dictMergeDraft = null; // { name, voicing, baseName, baseVoicing, members }
let dictEditDraft = null;  // { key, chord, voicing, text, baseChord, baseVoicing, members }
// `members` is the exact occurrences a draft was written for. A group key alone is
// not enough: other edits and Undo can move chords into or out of the same key.
let dictEditor = null;     // the mounted single-group editor: { read, accept, showError, focusText }
let dictNotice = "";

const DICT_MUTED = ["x", "x", "x", "x", "x", "x"];

function dictVoicingText(strings) {
  return strings.every((fret) => fret === "x") ? "" : strings.join(",");
}

function captureDictEdit() {
  if (dictEditor) dictEditDraft = dictEditor.read();
  return dictEditDraft;
}

function hasDictEditDraft() {
  const draft = captureDictEdit();
  if (!draft) return false;
  const typed = draft.text === null ? null : window.ChordDictionary.validateVoicing(draft.text);
  return draft.chord.trim() !== draft.baseChord || dictVoicingText(draft.voicing) !== draft.baseVoicing ||
    Boolean(typed && (!draft.text.trim() || !typed.valid || typed.normalized !== dictVoicingText(draft.voicing)));
}

function hasDictMergeDraft() {
  return Boolean(dictMergeDraft && (dictMergeDraft.name !== dictMergeDraft.baseName ||
    dictMergeDraft.voicing !== dictMergeDraft.baseVoicing));
}

function dictMembers(group) { return JSON.stringify(group.occurrences); }

// Group key -> members for the current selection.
function selectedDictMembers() {
  return new Map(window.ChordDictionary.buildDictionary(song())
    .filter((group) => state.dictSel.has(group.key)).map((group) => [group.key, dictMembers(group)]));
}

function dictGroupChanged(group) {
  return `now has ${group.count} ${group.count === 1 ? "occurrence" : "occurrences"}`;
}

// "" while the draft still targets exactly the chords it was written for;
// otherwise what differs. Checks the live song: a group can change before the
// next render shows it.
function dictMergeConflict() {
  if (!dictMergeDraft) return "";
  const { members } = dictMergeDraft;
  const live = new Map(window.ChordDictionary.buildDictionary(song()).map((group) => [group.key, group]));
  const names = (keys) => keys.map((key) => key.trim()).join("; ");
  const missing = [...members.keys()].filter((key) => !state.dictSel.has(key) || !live.has(key));
  const added = [...state.dictSel].filter((key) => !members.has(key));
  const changed = [...members.keys()].filter((key) => !missing.includes(key) &&
    dictMembers(live.get(key)) !== members.get(key));
  if (!missing.length && !added.length && !changed.length) return "";
  return "The selection changed since this merge was drafted." +
    (missing.length ? ` Missing: ${names(missing)}.` : "") +
    (added.length ? ` Added: ${names(added)}.` : "") +
    (changed.length ? ` Changed: ${changed.map((key) => `${key.trim()} ${dictGroupChanged(live.get(key))}`).join("; ")}.` : "") +
    " Restore the original groups, accept the current selection, or cancel the merge.";
}

function hasDictDraft() {
  return Boolean(state.doc && (hasDictEditDraft() || hasDictMergeDraft()));
}

function closeDictEdit() {
  dictEditor = null;
  dictEditDraft = null;
  state.dictEdit = null;
}

function closeDictMerge() {
  dictMergeDraft = null;
  state.dictMergeOpen = false;
}

function resetDictDrafts() {
  closeDictEdit();
  closeDictMerge();
  dictNotice = "";
}

// Ask before `lost` drafts disappear. Same contract as guardUnsavedChanges:
// true = proceed now; false = a dialog is pending and calls resume when safe.
function guardDictDrafts({ hasDraft, apply, discard, message }, resume) {
  if (!hasDraft()) return true;
  if (typeof unsavedDialogPending !== "undefined" && unsavedDialogPending) return false;
  return guardUnsavedChanges({
    message, apply, resume,
    discard: () => { discard(); if (state.activeView === "dict") renderDict(); },
  });
}

function confirmDictEditDiscard(resume) {
  return guardDictDrafts({
    hasDraft: hasDictEditDraft, apply: applyDictEdit, discard: closeDictEdit,
    message: "Apply the open Dictionary group edit to this song before continuing? This does not save to disk.",
  }, resume);
}

function confirmDictMergeDiscard(resume) {
  return guardDictDrafts({
    hasDraft: hasDictMergeDraft, apply: applyMerge, discard: closeDictMerge,
    message: "Apply the Dictionary merge to this song before continuing? This does not save to disk.",
  }, resume);
}

function confirmDictDraftLeave(resume) {
  return guardDictDrafts({
    hasDraft: hasDictDraft, apply: applyDictDrafts, discard: resetDictDrafts,
    message: "Apply your Dictionary edits to this song before continuing? This does not save to disk.",
  }, resume);
}

// Navigation contract for other views.
//   hasDraft(): boolean, Dictionary single-group or merge values not yet applied.
//   confirmLeave(resume): true = nothing pending, continue synchronously;
//     false = stop now. A dialog is open and resume() runs once after Apply or
//     Discard succeeds, never after Cancel. (Hosts without <dialog> use confirm()
//     and return true after a discard, without calling resume.)
const DraftGuard = { hasDraft: hasDictDraft, confirmLeave: confirmDictDraftLeave };
window.DraftGuard = DraftGuard;

// A Bars draft edits entries this batch may also change. Outside a dialog, ask;
// inside one, apply it (unreviewed) so both sets of edits survive.
function settleChordDraft(resume) {
  if (typeof chordEditorHasDraft !== "function" || !chordEditorHasDraft()) return { ok: true };
  if (resume) return { ok: confirmChordDraftDiscard(resume), pending: true };
  return submitActiveChord({ allowHidden: true, review: false })
    ? { ok: true } : { ok: false, error: "The open Bars chord edit is invalid. Fix it in Bars first." };
}

function finishDictChange(notice) {
  dictNotice = `${notice} Not saved to disk yet. Undo with ⌘Z / Ctrl+Z.`;
  markDirty();
  if (typeof renderBars === "function") renderBars();
  if (typeof refreshOpenChordEditor === "function") refreshOpenChordEditor();
  renderDict();
}

// Apply every open Dictionary draft (Save, or leaving the view).
function applyDictDrafts() {
  if (hasDictEditDraft() && hasDictMergeDraft() && state.dictSel.has(dictEditDraft.key)) {
    return { ok: false, error: "The merge and the open group edit change the same chords. Apply or cancel one first." };
  }
  const planners = [];
  if (hasDictMergeDraft()) planners.push(planDictMerge);
  if (hasDictEditDraft()) planners.push(planDictEdit);
  return runDictPlans(planners, null);
}

// Plan everything, settle the open Bars draft, plan again, and only then change
// the song. A plan is { ok, error } or { ok, occurrences, chord, voicing, close,
// notice }; planners never change the song. Chords are written by position, taken
// before the first write, so one draft's result can never feed another.
function runDictPlans(planners, retry) {
  let plans = [];
  const plan = () => {
    plans = [];
    for (const planner of planners) {
      const next = planner();
      if (!next.ok) return next;
      plans.push(next);
    }
    return null;
  };
  let failure = plan();
  if (failure) return failure;
  if (plans.some((next) => next.occurrences.length)) {
    const settled = settleChordDraft(retry);
    if (!settled.ok) return { ok: false, error: settled.error };
    failure = plan(); // The Bars edit may have moved a chord in or out.
    if (failure) return failure;
    pushUndo();
    for (const { occurrences, chord, voicing } of plans) {
      for (const coords of occurrences) {
        const entry = chordAt(coords);
        entry.chord = chord;
        if (voicing) entry.voicing = voicing; else delete entry.voicing;
      }
    }
    plans.forEach((next) => next.close());
    finishDictChange(plans.map((next) => next.notice).filter(Boolean).join(" "));
  } else {
    plans.forEach((next) => next.close());
    renderDict();
  }
  return { ok: true };
}

// Ask about a Bars draft, unless a dialog is already open and must settle it.
function dictRetry(action) {
  return typeof unsavedDialogPending !== "undefined" && unsavedDialogPending ? null : action;
}

function dictionaryOccurrences(group) {
  const details = document.createElement("details");
  details.className = "dict-occurrences";
  const summary = document.createElement("summary");
  summary.textContent = `${group.count} ${group.count === 1 ? "occurrence" : "occurrences"}`;
  details.appendChild(summary);
  const buttons = group.occurrences.map((coords) => {
    const chip = document.createElement("button");
    chip.type = "button";
    chip.textContent = `Sec ${coords.si + 1} · b.${coords.bi + 1} · #${coords.ei + 1}`;
    const jump = () => { if (confirmDictDraftLeave(jump)) jumpToEntry(coords); };
    chip.addEventListener("click", jump);
    return details.appendChild(chip);
  });
  // Don't request an entire song's scans when opening the Dictionary.
  details.addEventListener("toggle", () => {
    if (!details.open || !details.isConnected || details.dataset.loaded) return;
    details.dataset.loaded = "true";
    const moved = state.doc._meta?.legacy_scan_order_changed || legacyScanOrderChanged();
    group.occurrences.forEach((coords, index) => {
      const entry = chordAt(coords);
      // Shapes preserves the original observation even after rejecting its pairing.
      if (entry.shape_exclusion || (!entry.observation_id && moved)) return;
      const image = document.createElement("img");
      image.loading = "lazy";
      image.alt = "";
      image.addEventListener("error", () => image.remove());
      image.src = diagramCropUrl(coords, entry);
      buttons[index].prepend(image);
    });
  });
  return details;
}

function pruneDictSelection(entries) {
  const validKeys = new Set(entries.map((e) => e.key));
  for (const key of state.dictSel) {
    if (!validKeys.has(key)) state.dictSel.delete(key);
  }
  if (state.dictEdit && !validKeys.has(state.dictEdit) && !hasDictEditDraft()) closeDictEdit();
}

function toggleDictSelection(key) {
  const removing = state.dictSel.has(key);
  const drifted = Boolean(dictMergeConflict());
  if (removing && !drifted && state.dictSel.size <= 2 && !confirmDictMergeDiscard(() => {
    if (state.dictSel.has(key)) toggleDictSelection(key);
  })) return;
  if (removing) state.dictSel.delete(key);
  else state.dictSel.add(key);
  // The reviewer's own change retargets the draft, unless the groups had already
  // changed underneath it; that needs an exact reselection or explicit accept.
  if (dictMergeDraft && !drifted) dictMergeDraft.members = selectedDictMembers();
  if (state.dictSel.size < 2 && !hasDictMergeDraft()) closeDictMerge();
  renderDict();
}

function toggleDictEditor(key, open = state.dictEdit !== key) {
  if (!confirmDictEditDiscard(() => toggleDictEditor(key, open))) return;
  closeDictEdit();
  if (open) state.dictEdit = key;
  renderDict();
}

function clearDictSelection() {
  if (!confirmDictMergeDiscard(clearDictSelection)) return;
  state.dictSel.clear();
  closeDictMerge();
  renderDict();
}

function applyDictPrinted(key) {
  const retry = () => applyDictPrinted(key);
  if (state.dictEdit === key && !confirmDictEditDiscard(retry)) return;
  if (!settleChordDraft(retry).ok) return;
  const entry = window.ChordDictionary.buildDictionary(song()).find((group) => group.key === key);
  if (!entry?.printed || entry.printed === (entry.voicing || "")) return;
  pushUndo();
  const changed = window.ChordDictionary.applyPrinted(song(), key);
  state.dictSel.delete(key);
  if (state.dictEdit === key) closeDictEdit();
  finishDictChange(`Applied printed voicing to ${changed} occurrences; ${entry.unprintedCount} unprinted unchanged.`);
}

// The group a draft was started from is gone (Undo, JSON, another batch). Keep
// the typed values readable until the user lets go of them.
function dictDraftConflict(label, values, discard) {
  const box = document.createElement("div");
  box.className = "dict-draft-conflict";
  box.setAttribute("role", "alert");
  const text = document.createElement("p");
  text.textContent = `${label} Nothing was applied. Your draft:`;
  const draft = document.createElement("code");
  draft.textContent = values;
  const button = document.createElement("button");
  button.type = "button";
  button.className = "tab btn-sm";
  button.textContent = "Discard draft";
  button.addEventListener("click", () => { discard(); renderDict(); });
  for (const node of [text, draft, button]) box.appendChild(node);
  return box;
}

function renderDict() {
  const root = $("dict");
  captureDictEdit(); // Before the inputs holding the draft are removed.
  const entries = window.ChordDictionary.buildDictionary(song()); // count desc by default
  pruneDictSelection(entries);
  if (state.dictSort === "alpha") {
    entries.sort((a, b) =>
      a.chord.localeCompare(b.chord, undefined, { numeric: true, sensitivity: "base" })
      || (a.voicing || "").localeCompare(b.voicing || ""));
  }
  root.innerHTML = "";
  dictEditor = null;

  // sort control
  const sortBar = document.createElement("div");
  sortBar.className = "dsort";
  sortBar.innerHTML = `sort:
    <button type="button" class="tab ${state.dictSort === "count" ? "active" : ""}" aria-pressed="${state.dictSort === "count"}" data-sort="count">count</button>
    <button type="button" class="tab ${state.dictSort === "alpha" ? "active" : ""}" aria-pressed="${state.dictSort === "alpha"}" data-sort="alpha">A–Z</button>`;
  sortBar.querySelectorAll("[data-sort]").forEach((b) =>
    b.addEventListener("click", () => { state.dictSort = b.dataset.sort; renderDict(); }));
  root.appendChild(sortBar);

  const filters = document.createElement("div");
  filters.className = "dict-filters";
  for (const [value, label] of [["all", "All"], ["mismatch", "Mismatches"], ["print", "Print diffs"], ["duplicates", "Duplicate names"]]) {
    const button = document.createElement("button");
    button.type = "button";
    button.className = "tab" + ((state.dictFilter || "all") === value ? " active" : "");
    button.textContent = label;
    button.setAttribute("aria-pressed", String((state.dictFilter || "all") === value));
    button.addEventListener("click", () => { state.dictFilter = value; renderDict(); });
    filters.appendChild(button);
  }
  const search = document.createElement("input");
  search.type = "search";
  search.placeholder = "Search chords or voicings";
  search.setAttribute("aria-label", search.placeholder);
  search.value = state.dictSearch || "";
  search.addEventListener("input", () => {
    state.dictSearch = search.value;
    const caret = search.selectionStart;
    renderDict();
    const next = $("dict").querySelector(".dict-search");
    next?.focus();
    if (caret != null) next?.setSelectionRange(caret, caret);
  });
  search.className = "dict-search";
  filters.appendChild(search);
  root.appendChild(filters);
  if (dictNotice) {
    const notice = document.createElement("p");
    notice.setAttribute("role", "status");
    notice.textContent = dictNotice;
    root.appendChild(notice);
    dictNotice = "";
  }

  // merge bar (shown when 2+ selected). If dictMergeOpen, render the inline merge form.
  if (!state.dictMergeOpen) dictMergeDraft = null;
  if (state.dictSel.size < 2) {
    if (hasDictMergeDraft()) {
      root.appendChild(dictDraftConflict("The groups selected for this merge changed. Reselect them to continue, or discard the draft.",
        `${dictMergeDraft.name} ${dictMergeDraft.voicing || "(no voicing)"}`, closeDictMerge));
    } else closeDictMerge();
  }
  if (hasDictEditDraft() && !entries.some((entry) => entry.key === dictEditDraft.key)) {
    root.appendChild(dictDraftConflict(`The group ${dictEditDraft.key.trim()} no longer exists.`,
      `${dictEditDraft.chord} ${dictEditDraft.text || dictVoicingText(dictEditDraft.voicing) || "(no voicing)"}`, closeDictEdit));
  }
  const mergeBar = document.createElement("div");
  mergeBar.className = "dmergebar" + (state.dictSel.size >= 2 ? " show" : "");
  const affected = entries.filter((entry) => state.dictSel.has(entry.key)).reduce((sum, entry) => sum + entry.count, 0);
  mergeBar.innerHTML = `<b>${state.dictSel.size} groups · ${affected} occurrences selected</b> — merge into one chord:
    <button id="dMergeBtn" class="tab btn-sm" type="button">Merge…</button>
    <button id="dClearSel" class="tab btn-sm" type="button">Clear</button>
    <div class="dmergeform" id="dMergeForm" style="display:none">
      <input type="text" id="dMergeName" aria-label="Merged chord name" placeholder="chord name">
      <input type="text" id="dMergeVoicing" aria-label="Merged voicing" placeholder="voicing (comma form, blank = none)">
      <button type="button" class="apply" id="dMergeApply">Apply merge</button>
      <button type="button" id="dMergeCancel">Cancel</button>
      <span class="err" id="dMergeErr" role="alert"></span>
      <button type="button" id="dMergeUseSelection" hidden>Use current selection</button>
    </div>`;
  root.appendChild(mergeBar);
  if (state.dictSel.size >= 2) {
    const largest = entries
      .filter((e) => state.dictSel.has(e.key))
      .sort((a, b) => b.count - a.count)[0];
    const form = $("dMergeForm");
    const freshMergeDraft = () => {
      const name = largest ? largest.chord : "", voicing = largest?.voicing || "";
      return { name, voicing, baseName: name, baseVoicing: voicing, members: selectedDictMembers() };
    };
    const showMergeConflict = () => {
      const conflict = dictMergeConflict();
      $("dMergeErr").textContent = conflict;
      $("dMergeUseSelection").hidden = !conflict;
    };
    $("dMergeUseSelection").addEventListener("click", () => {
      dictMergeDraft.members = selectedDictMembers();
      renderDict();
    });
    const syncMergeDraft = () => {
      dictMergeDraft = {
        ...(dictMergeDraft || freshMergeDraft()),
        name: $("dMergeName").value,
        voicing: $("dMergeVoicing").value,
      };
      if (typeof clearSavedNotice === "function") clearSavedNotice();
      showMergeConflict();
    };
    $("dMergeName").addEventListener("input", syncMergeDraft);
    $("dMergeVoicing").addEventListener("input", syncMergeDraft);
    $("dMergeBtn").addEventListener("click", () => {
      if (state.dictMergeOpen && hasDictMergeDraft()) return; // Already open with typed values.
      state.dictMergeOpen = true;
      form.style.display = "flex";
      dictMergeDraft = freshMergeDraft();
      $("dMergeName").value = dictMergeDraft.name;
      $("dMergeVoicing").value = dictMergeDraft.voicing;
      showMergeConflict();
    });
    $("dClearSel").addEventListener("click", clearDictSelection);
    $("dMergeCancel").addEventListener("click", () => {
      closeDictMerge();
      form.style.display = "none";
      $("dMergeErr").textContent = "";
    });
    $("dMergeApply").addEventListener("click", () => applyMerge());
    if (state.dictMergeOpen) {
      form.style.display = "flex";
      if (!dictMergeDraft || (!hasDictMergeDraft() && !dictMergeConflict())) dictMergeDraft = freshMergeDraft();
      $("dMergeName").value = dictMergeDraft.name;
      $("dMergeVoicing").value = dictMergeDraft.voicing;
      showMergeConflict();
    }
  }

  const names = new Map();
  entries.forEach((entry) => names.set(entry.chord, (names.get(entry.chord) || 0) + 1));
  const pinnedKey = hasDictEditDraft() ? dictEditDraft.key : null;
  const shown = entries.filter((entry) => {
    if (entry.key === pinnedKey) return true; // Filters never hide an unapplied draft.
    if (state.dictFilter === "mismatch" && entry.nameMatchesVoicing !== false) return false;
    if (state.dictFilter === "print" && !entry.printDiffCount) return false;
    if (state.dictFilter === "duplicates" && names.get(entry.chord) < 2) return false;
    return `${entry.chord} ${entry.voicing || ""}`.toLowerCase().includes((state.dictSearch || "").toLowerCase());
  });
  shown.forEach((e) => {
    const row = document.createElement("div");
    row.className = "drow" + (state.dictSel.has(e.key) ? " sel" : "");
    const mism = e.nameMatchesVoicing === false ? '<span class="warn" title="Name does not match voicing" aria-label="Flagged: name does not match voicing">!</span>' : "";
    const ivals = intervalsFor(e.voicing);
    const civals = chordIvalsFor(e.voicing, e.chord);
    row.innerHTML = `<div class="dhead">
      <input type="checkbox" aria-label="Select ${esc(e.chord)} ${esc(e.voicing || "no voicing")} group" ${state.dictSel.has(e.key) ? "checked" : ""} data-sel="${esc(e.key)}">
      <button type="button" class="dexpand dnm" aria-expanded="${state.dictEdit === e.key}" aria-label="Edit ${esc(e.chord)} group">${esc(e.chord)}</button>${mism}
      <span class="dvc">${esc(e.voicing || "—")}</span>
      ${e.voicing ? window.ChordDiagram.svg(e.voicing) : ""}
      <span class="dnt">${esc(notesFor(e.voicing))}</span>
      ${civals ? `<span class="dci">${esc(civals)}</span>` : ""}
      ${ivals ? `<span class="div">${esc(ivals)}</span>` : ""}
      <span class="dct">${e.count}×</span>
      ${e.printedVariants > 1 ? `<span class="dprint-conflict">⚠ ${e.printedVariants} conflicting prints</span>` : ""}
      ${e.printed && e.printed !== (e.voicing || "")
        ? `<button type="button" class="dprint" title="Apply to ${e.printedCount} printed occurrences; leave ${e.unprintedCount} without printed evidence unchanged">print ${esc(e.printed)} → ${e.printedCount}× · ${e.unprintedCount} unprinted unchanged</button>`
        : ""}
    </div>`;
    const pb = row.querySelector(".dprint");
    if (pb) {
      pb.addEventListener("click", (ev) => {
        ev.stopPropagation();
        applyDictPrinted(e.key);
      });
    }
    const box = row.querySelector("[data-sel]");
    box.addEventListener("click", (ev) => {
      ev.stopPropagation();
      toggleDictSelection(e.key);
      // Still selected behind a pending dialog: the box must keep saying so.
      box.checked = state.dictSel.has(e.key);
    });
    row.querySelector(".dhead").addEventListener("click", () => {
      const restoreFocus = row.contains(document.activeElement);
      toggleDictEditor(e.key);
      if (restoreFocus) {
        const selected = [...$("dict").querySelectorAll("[data-sel]")].find((input) => input.dataset.sel === e.key);
        selected?.closest(".dhead")?.querySelector(".dexpand")?.focus();
      }
    });
    row.appendChild(dictionaryOccurrences(e));
    if (state.dictEdit === e.key) row.appendChild(buildDictEditor(e));
    root.appendChild(row);
  });
  if (!shown.length) {
    const empty = document.createElement("p");
    empty.textContent = "No chord groups match these filters.";
    root.appendChild(empty);
  }
}

// Apply the inline merge form. Returns { ok, error? } so guards can keep their
// dialog open.
function applyMerge() {
  return runDictPlans([planDictMerge], dictRetry(applyMerge));
}

function planDictMerge() {
  if (!dictMergeDraft || state.dictSel.size < 2) {
    return { ok: false, error: "The groups selected for the merge changed. Select them again or discard the draft." };
  }
  const fail = (error) => {
    if ($("dMergeErr")) $("dMergeErr").textContent = error;
    return { ok: false, error };
  };
  const conflict = dictMergeConflict();
  if (conflict) {
    renderDict(); // Show the current groups and offer the choices.
    return fail(conflict);
  }
  const name = dictMergeDraft.name.trim();
  const v = window.ChordNaming.validateName(name);
  if (!v.valid && name !== "%") return fail("Not a valid ChordMark chord: " + name);
  const vc = window.ChordDictionary.validateVoicing(dictMergeDraft.voicing);
  if (!vc.valid) return fail(vc.error);
  const occurrences = [...dictMergeDraft.members.values()].flatMap((members) => JSON.parse(members));
  return {
    ok: true, occurrences, chord: name, voicing: vc.normalized,
    close: () => { state.dictSel.clear(); closeDictMerge(); },
    notice: `Merged ${occurrences.length} occurrences into ${name}.`,
  };
}

// Apply the open single-group draft. Same result contract as applyMerge.
function applyDictEdit() {
  return runDictPlans([planDictEdit], dictRetry(applyDictEdit));
}

function planDictEdit() {
  const draft = captureDictEdit();
  if (!draft) return { ok: true, occurrences: [], close: closeDictEdit };
  const fail = (error) => { dictEditor?.showError(error); return { ok: false, error }; };
  // On a mismatch, re-render (which keeps the draft) with the new count on the
  // Apply button; having reported it, a retry is informed.
  const group = window.ChordDictionary.buildDictionary(song()).find((entry) => entry.key === draft.key);
  if (!group || dictMembers(group) !== draft.members) {
    if (group) {
      draft.members = dictMembers(group);
      dictEditor?.accept(draft.members);
    }
    renderDict();
    return fail(group
      ? `This group changed and ${dictGroupChanged(group)}. Check it, then apply again.`
      : "The group being edited no longer exists. Discard the draft or undo.");
  }
  const name = draft.chord.trim();
  const v = window.ChordNaming.validateName(name);
  if (!v.valid && name !== "%") return fail("Not a valid ChordMark chord: " + name);
  // Typed but uncommitted fretboard text counts, and must be valid.
  let strings = draft.voicing;
  if (draft.text !== null) {
    const typed = window.ChordDictionary.validateVoicing(draft.text);
    if (!draft.text.trim() || !typed.valid) {
      dictEditor?.focusText();
      return fail("Invalid voicing: " + (typed.error || "enter 6 values, or x,x,x,x,x,x for none."));
    }
    strings = parseVoicing(typed.normalized || DICT_MUTED.join(","));
  }
  const voicing = dictVoicingText(strings);
  if (name === draft.baseChord && voicing === draft.baseVoicing) {
    return { ok: true, occurrences: [], close: closeDictEdit };
  }
  return {
    ok: true, occurrences: group.occurrences, chord: name, voicing,
    close: () => { state.dictSel.delete(draft.key); closeDictEdit(); },
    notice: `Applied to ${group.count} occurrences.`,
  };
}

function buildDictEditor(entry) {
  const wrap = document.createElement("div");
  wrap.className = "dedit";
  wrap.addEventListener("click", (e) => e.stopPropagation());
  const kept = dictEditDraft?.key === entry.key ? { ...dictEditDraft } : null;
  // Only an untouched editor follows the group; typed values stay tied to theirs.
  if (kept && !hasDictEditDraft()) kept.members = dictMembers(entry);
  const draft = kept || {
    members: dictMembers(entry),
    key: entry.key, chord: entry.chord, text: null,
    voicing: entry.voicing ? parseVoicing(entry.voicing) : DICT_MUTED.slice(),
    baseChord: entry.chord,
    baseVoicing: entry.voicing ? dictVoicingText(parseVoicing(entry.voicing)) : "",
  };
  wrap.innerHTML = `
    <input type="text" class="dName" aria-label="Chord group name" value="${esc(draft.chord)}">
    <div class="dFb"></div>
    <div class="derr err" role="alert"></div>
    <div class="dsuggest"></div>
    <div class="dactions">
      <button type="button" class="apply">Apply to ${entry.count}×</button>
      <button type="button" class="cancel">Cancel</button>
    </div>`;
  const nameInput = wrap.querySelector(".dName"), error = wrap.querySelector(".derr");
  const touched = () => {
    error.textContent = "";
    if (typeof clearSavedNotice === "function") clearSavedNotice();
  };
  const fb = window.Fretboard(wrap.querySelector(".dFb"), () => { touched(); refreshSug(); });
  fb.set(draft.voicing);
  const textInput = wrap.querySelector(".dFb").querySelector(".fb-text");
  if (textInput && draft.text !== null) {
    textInput.value = draft.text;
    textInput.oninput?.(); // Show the validation state for restored text.
  }
  nameInput.addEventListener("input", touched);
  textInput?.addEventListener("input", touched);

  function refreshSug() {
    const sug = window.ChordNaming.suggestNames(fb.get());
    wrap.querySelector(".dsuggest").innerHTML =
      sug.map((s) => `<button type="button" class="s" data-n="${esc(s.name)}">${esc(s.name)}</button>`).join("");
    wrap.querySelectorAll(".dsuggest .s").forEach((el) =>
      el.addEventListener("click", () => { nameInput.value = el.dataset.n; touched(); }));
  }
  refreshSug();
  if (draft.members !== dictMembers(entry)) {
    error.textContent = `This group changed and ${dictGroupChanged(entry)}. Check it before applying.`;
  }

  dictEditor = {
    accept: (members) => { draft.members = members; },
    read: () => {
      const voicing = fb.get();
      const text = textInput && textInput.value !== voicing.join(",") ? textInput.value : null;
      return { ...draft, chord: nameInput.value, voicing, text };
    },
    showError: (message) => { error.textContent = message; },
    focusText: () => textInput?.focus(),
  };
  wrap.querySelector(".apply").addEventListener("click", () => applyDictEdit());
  wrap.querySelector(".cancel").addEventListener("click", () => { closeDictEdit(); renderDict(); });
  return wrap;
}
