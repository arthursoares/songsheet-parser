// Bars view: chord chips with flags, the chord editor panel, and
// the structural-edit wrappers (the pure mutations live in doc_ops.js).
// Classify an entry as flagged. Returns a reason string, or "" if clean.
//  - "invalid name": chord name doesn't parse (excluding the % bar-repeat).
//  - "name ≠ voicing": name and voicing disagree.
function flagReason(e) {
  if (e.chord === "%") return "";
  if (window.ChordNaming.validateName(e.chord).valid === false) return "invalid name";
  if (e.voicing &&
      window.ChordNaming.nameMatchesVoicing(e.chord, parseVoicing(e.voicing)) === false)
    return "name ≠ voicing";
  if (e.voicing_printed && e.voicing_printed !== (e.voicing || ""))
    return e.voicing ? "≠ print" : "no voicing (print has one)";
  return "";
}

function syncChordChip(coords, focus = false) {
  syncScanSelection(coords, focus);
  const bars = $("bars");
  const previous = bars.querySelector(".chip.sel");
  const next = coords && bars.querySelector(`[data-chord-coords="${coords.si}:${coords.bi}:${coords.ei}"]`);
  if (previous && previous !== next) {
    previous.classList.remove("sel");
    previous.removeAttribute("aria-current");
  }
  if (!next) return;
  next.classList.add("sel");
  next.setAttribute("aria-current", "true");
  if (focus) next.focus({ preventScroll: true });
  if (focus || previous !== next) next.scrollIntoView({ block: "nearest", inline: "nearest" });
}

function renderBars() {
  const root = $("bars");
  const restoreFocus = root.contains(document.activeElement);
  root.innerHTML = "";
  state.flags = [];
  song().sections.forEach((sec, si) => {
    const lab = document.createElement("div");
    lab.className = "section-label";
    // inline-editable section label + section structural controls
    lab.innerHTML =
      `<input class="seclabel" type="text" value="${esc(sec.label || "")}"
              placeholder="Section ${si + 1}" title="section label" aria-label="Section ${si + 1} label">
       <span class="secmv">
         <button type="button" class="secAdd" title="add section after">+ section</button>
         <button type="button" class="secDel" title="delete section">delete</button>
       </span>
       <span class="chord-review-section-label">${esc(sec.label || `Section ${si + 1}`)}</span>`;
    const labInput = lab.querySelector(".seclabel");
    // commit label on blur or Enter (one undo per logical rename)
    let labStart = sec.label || "";
    labInput.addEventListener("focus", () => { labStart = labInput.value; });
    const commitLabel = (opts = {}) => {
      const next = labInput.value;
      if (next === labStart) return true;
      pushUndo();
      sec.label = next === "" ? null : next;
      labStart = next;
      markDirty();
      if (opts?.deferRender) {
        opts.onCommit?.();
      } else {
        renderSongList();
      }
      return true;
    };
    labInput._commitOnSave = commitLabel;
    labInput.addEventListener("blur", commitLabel);
    labInput.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter") { ev.preventDefault(); labInput.blur(); }
    });
    lab.querySelector(".secAdd").addEventListener("click", () => addSectionAfter(si));
    lab.querySelector(".secDel").addEventListener("click", () => deleteSection(si));
    root.appendChild(lab);
    if (!sec.bars || !sec.bars.length) {
      const empty = document.createElement("div");
      empty.className = "sec-empty";
      empty.innerHTML = `<span class="muted">empty section</span>
        <button type="button" class="barAddFirst" title="add first bar">+ bar</button>`;
      empty.querySelector(".barAddFirst").addEventListener("click", () => addBarAfter(si, -1));
      root.appendChild(empty);
      return;
    }
    sec.bars.forEach((bar, bi) => {
      const bd = document.createElement("div");
      bd.className = "bar";
      bd.innerHTML =
        `<div class="barhead">
           <span class="barnum">bar ${bi + 1}${bar.length > 1 ? " · " + bar.length + " chords" : ""}</span>
           <span class="barmv">
             <button type="button" class="barAddBefore" title="insert an empty bar before this bar">+ before</button>
             <button type="button" class="barAddAfter" title="insert an empty bar after this bar">+ after</button>
             <button type="button" class="barSplit" ${bar.length >= 2 ? "" : "disabled"}>Split in half</button>
             <button type="button" class="barMerge" title="merge with next bar" ${bi < sec.bars.length - 1 ? "" : "disabled"}>merge ↓</button>
             <button type="button" class="barDel" title="delete bar">✕</button>
           </span>
         </div>`;
      bd.querySelector(".barAddBefore").addEventListener("click", () => addBarBefore(si, bi));
      bd.querySelector(".barAddAfter").addEventListener("click", () => addBarAfter(si, bi));
      bd.querySelector(".barSplit").addEventListener("click", () => splitBar(si, bi));
      bd.querySelector(".barMerge").addEventListener("click", () => mergeBarWithNext(si, bi));
      bd.querySelector(".barDel").addEventListener("click", () => deleteBar(si, bi));
      const chips = document.createElement("div");
      chips.className = "chips";
      bar.forEach((e, ei) => {
        const reason = flagReason(e);
        const mismatch = !!reason;
        if (reason) state.flags.push({ si, bi, ei, chord: e.chord, reason,
          label: sec.label || `Section ${si + 1}` });
        const chip = document.createElement("div");
        chip.dataset.chordCoords = `${si}:${bi}:${ei}`;
        chip.tabIndex = -1;
        chip.className = "chip" + (e.chord === "%" ? " pct" : "") +
          (state.sel && state.sel.si === si && state.sel.bi === bi && state.sel.ei === ei ? " sel" : "");
        const notes = (e.chord !== "%" && e.voicing) ? notesFor(e.voicing) : "";
        const ivals = (e.chord !== "%") ? intervalsFor(e.voicing) : "";
        const civals = (e.chord !== "%") ? chordIvalsFor(e.voicing, e.chord) : "";
        const canLeft = bi > 0;
        const canRight = bi < sec.bars.length - 1;
        const dia = (e.chord !== "%" && e.voicing) ? window.ChordDiagram.svg(e.voicing) : "";
        const review = e.chord === "%" ? "pending" : chordReviewStatus(e);
        chip.innerHTML =
          `<button type="button" class="nm" aria-label="Edit ${esc(e.chord)}, section ${si + 1}, bar ${bi + 1}, chord ${ei + 1}">${esc(e.chord)}${mismatch ? `<span class="warn" title="${esc(reason)}" aria-label="Flagged: ${esc(reason)}">!</span>` : ""}</button>
           ${review === "pending" ? "" : `<span class="chord-review-state" data-review-status="${review}">${CHORD_REVIEW_LABELS[review]}</span>`}
           <div class="vc">${esc(e.voicing || "—")}</div>
           ${dia}
           ${notes ? `<div class="nt">${esc(notes)}</div>` : ""}
           ${civals ? `<div class="ci">${esc(civals)}</div>` : ""}
           ${ivals ? `<div class="iv">${esc(ivals)}</div>` : ""}
           <div class="tx">${e.text ? "_" + esc(e.text) : "—"}</div>
           <div class="mv">
             <button type="button" class="mvl" title="move to previous bar" ${canLeft ? "" : "disabled"}>← bar</button>
             <button type="button" class="mvr" title="move to next bar" ${canRight ? "" : "disabled"}>bar →</button>
           </div>`;
        chip.addEventListener("click", () => {
          if (state.activeView === "chordReview") selectChordReviewEntry({ si, bi, ei });
          else jumpToEntry({ si, bi, ei });
        });
        chip.querySelector(".mvl").addEventListener("click", (ev) => { ev.stopPropagation(); moveChord(si, bi, ei, -1); });
        chip.querySelector(".mvr").addEventListener("click", (ev) => { ev.stopPropagation(); moveChord(si, bi, ei, +1); });
        chips.appendChild(chip);
      });
      if (!bar.length) {
        const add = document.createElement("button");
        add.type = "button";
        add.className = "tab";
        add.textContent = "+ chord";
        add.addEventListener("click", () => addChordToEmptyBar(si, bi));
        chips.appendChild(add);
      }
      bd.appendChild(chips);
      root.appendChild(bd);
    });
  });
  const flags = state.flags.length;
  if (typeof ReviewUI === "object") ReviewUI.documentChanged?.();
  $("flagCount").textContent = String(flags);
  renderScanReviewMarks();
  if (state.activeView === "review") renderReview();
  if (state.activeView === "chordReview") renderChordReview(restoreFocus);
  else syncChordChip(state.sel, restoreFocus);
}

// Move a chord entry to the adjacent bar (dir -1 = previous, +1 = next).
// Moving left appends to the end of the previous bar; right prepends to the next.
function moveChord(si, bi, ei, dir) {
  moveChordSelection({ si, bi, ei }, dir, false);
}

function moveChordSelection({ si, bi, ei }, dir, withinBar) {
  const currentSong = song();
  const { DocOps } = window;
  const canMove = withinBar ? DocOps.canReorderChord(currentSong, si, bi, ei, dir)
    : DocOps.canMoveChord(currentSong, si, bi, dir);
  if (!canMove || !confirmChordDraftDiscard(() => moveChordSelection({ si, bi, ei }, dir, withinBar))) return;
  const next = withinBar ? { si, bi, ei: ei + dir }
    : { si, bi: bi + dir, ei: dir < 0 ? currentSong.sections[si].bars[bi + dir].length : 0 };
  pushUndo();
  if (withinBar) DocOps.reorderChord(currentSong, si, bi, ei, dir);
  else DocOps.moveChord(currentSong, si, bi, ei, dir);
  markDirty();
  if (state.activeView === "chordReview") {
    selectChordReviewEntry(next, true);
  } else {
    state.sel = next;
    renderBars();
    jumpToEntry(next, { discardDraft: true, reopen: true });
  }
}

// ---- Structural editing (Bars view) ----
// The pure mutations live in doc_ops.js (window.DocOps); these wrappers own
// pushUndo() (before the change), confirm dialogs, selection, and re-render.

// Re-render the bars and dependent views after a structural change.
function afterStructuralEdit(selection = null) {
  state.sel = selection;
  if (!selection) $("editor").classList.remove("open");
  markDirty();
  renderBars();
  renderSongList();
  if (state.activeView === "review") renderReview();
  if (selection) jumpToEntry(selection, { reopen: true });
}

function selectedEntryForStructuralEdit() {
  const { si, bi, ei } = state.sel || {};
  return song().sections?.[si]?.bars?.[bi]?.[ei] || null;
}

function coordsForEntryIdentity(entry) {
  if (!entry) return null;
  for (let si = 0; si < song().sections.length; si++) {
    const bars = song().sections[si].bars || [];
    for (let bi = 0; bi < bars.length; bi++) {
      const ei = bars[bi].indexOf(entry);
      if (ei >= 0) return { si, bi, ei };
    }
  }
  return null;
}

function addBarAfter(si, bi) {
  if (!window.DocOps.canAddBarAfter(song(), si, bi)) return;
  if (!confirmChordDraftDiscard(() => addBarAfter(si, bi))) return;
  const selectedEntry = selectedEntryForStructuralEdit();
  pushUndo();
  window.DocOps.addBarAfter(song(), si, bi);
  afterStructuralEdit(coordsForEntryIdentity(selectedEntry));
}

function addChordToEmptyBar(si, bi) {
  if (song().sections?.[si]?.bars?.[bi]?.length !== 0) return;
  if (!confirmChordDraftDiscard(() => addChordToEmptyBar(si, bi))) return;
  pushUndo();
  song().sections[si].bars[bi].push({ chord: "C" });
  afterStructuralEdit({ si, bi, ei: 0 });
}

function addBarBefore(si, bi) {
  if (!window.DocOps.canAddBarBefore(song(), si, bi)) return;
  if (!confirmChordDraftDiscard(() => addBarBefore(si, bi))) return;
  const selectedEntry = selectedEntryForStructuralEdit();
  pushUndo();
  window.DocOps.addBarBefore(song(), si, bi);
  afterStructuralEdit(coordsForEntryIdentity(selectedEntry));
}

function deleteBar(si, bi) {
  if (!confirmChordDraftDiscard(() => deleteBar(si, bi))) return;
  pushUndo();
  window.DocOps.deleteBar(song(), si, bi);
  afterStructuralEdit();
  if (typeof showUndoToast === "function") showUndoToast(`Deleted bar ${bi + 1}`);
}

function splitBar(si, bi, beforeEntry) {
  if (!window.DocOps.canSplitBar(song(), si, bi, beforeEntry)) return;
  if (beforeEntry === undefined && !confirmChordDraftDiscard(() => splitBar(si, bi, beforeEntry))) return;
  const selectedEntry = selectedEntryForStructuralEdit();
  pushUndo();
  window.DocOps.splitBar(song(), si, bi, beforeEntry);
  afterStructuralEdit(coordsForEntryIdentity(selectedEntry));
}

function mergeBarWithNext(si, bi) {
  if (!window.DocOps.canMergeBarWithNext(song(), si, bi)) return;
  if (!confirmChordDraftDiscard(() => mergeBarWithNext(si, bi))) return;
  pushUndo();
  window.DocOps.mergeBarWithNext(song(), si, bi);
  afterStructuralEdit();
}

function addSectionAfter(si) {
  if (!confirmChordDraftDiscard(() => addSectionAfter(si))) return;
  pushUndo();
  window.DocOps.addSectionAfter(song(), si);
  afterStructuralEdit();
}

function deleteSection(si) {
  if (!confirmChordDraftDiscard(() => deleteSection(si))) return;
  const sec = song().sections[si];
  const name = (sec && sec.label) || `Section ${si + 1}`;
  pushUndo();
  window.DocOps.deleteSection(song(), si);
  afterStructuralEdit();
  if (typeof showUndoToast === "function") showUndoToast(`Deleted ${name}`);
}

let chordEditorHasDraft = () => false;
// Bars keyboard shortcuts call this rather than navigating away from a draft.
// openEditor replaces it for the currently visible editor instance.
let submitActiveChord = () => false;
// Fill the open editor's name field without applying or reviewing anything.
let fillActiveChordName = () => false;
let syncChordEditorUneditedText = () => {};
// The scan request may finish after the editor opens. app_scan.js invokes this
// hook when its guarded lookup receives the current song's locations.
let syncActiveChordProposal = () => false;

function confirmChordDraftDiscard(resume) {
  if (typeof unsavedDialogPending !== "undefined" && unsavedDialogPending) return false;
  if (!chordEditorHasDraft()) return true;
  if (typeof guardUnsavedChanges === "function") return guardUnsavedChanges({
    message: "Apply the current chord edits before continuing?",
    apply: () => submitActiveChord({ allowHidden: true, review: false }),
    discard: () => {
      if (state.sel) openEditor(state.sel.si, state.sel.bi, state.sel.ei);
    },
    resume,
  });
  return confirm("Discard the unapplied chord edits?");
}

function diagramCropUrl({ si, bi, ei }, entry) {
  const path = `/api/diagram-crop/${encodeURIComponent(state.album)}/${encodeURIComponent(state.file)}`;
  const observation = entry.observation_id ? `&observation_id=${encodeURIComponent(entry.observation_id)}` : "";
  return `${path}?si=${si}&bi=${bi}&ei=${ei}${observation}`;
}

function hasDiagramCrop(entry) {
  const location = typeof scanLookup === "function" && scanLookup(entry);
  return Boolean(entry.voicing_printed || entry.observation_id || location?.box);
}

// Re-read an open editor after a batch edit changed entries underneath it.
// Otherwise its old values look like a draft and Save would write them back.
function refreshOpenChordEditor() {
  if (state.sel && $("editor")?.classList.contains("open")) {
    openEditor(state.sel.si, state.sel.bi, state.sel.ei);
  }
}

function closeChordEditor() {
  const editor = $("editor");
  editor.classList.remove("open");
  if (editor.classList.contains("editor-inline")) {
    editor.classList.remove("editor-inline");
    document.querySelector(".layout").appendChild(editor);
  }
  state.sel = null;
}

// Suggestions only fill the name; `fill` must not change the document.
function renderChordSuggestions(container, voicing, fill) {
  const suggestions = window.ChordNaming.suggestNames(voicing);
  container.innerHTML = suggestions.length ? suggestions.map(({ name }, index) =>
    `<button type="button" class="s" data-suggestion="${index}"><b>${esc(name)}</b>${index < 4 ? `<kbd>${index + 1}</kbd>` : ""}</button>`
  ).join("") : '<div class="s muted">No chord-name suggestions</div>';
  container.querySelectorAll("[data-suggestion]").forEach((button, index) => {
    button.addEventListener("click", (ev) => {
      if (!ev || ev.detail > 0) button.blur?.();
      fill(suggestions[index].name);
    });
  });
}

function openEditor(si, bi, ei, focus = false, focusName = true) {
  state.sel = { si, bi, ei };
  const currentEntry = () => (state.doc && song()?.sections?.[si]?.bars?.[bi]?.[ei]) || null;
  const e = currentEntry();
  if (!e) return;
  const ed = $("editor");
  const inline = state.activeView === "chordReview";
  if (inline) {
    $("chordReviewEditorSlot").appendChild(ed);
    ed.classList.add("editor-inline");
  }
  ed.classList.add("open");
  const barLength = song().sections[si].bars[bi].length;
  const cropUrl = hasDiagramCrop(e) ? diagramCropUrl({ si, bi, ei }, e) : "";
  ed.innerHTML = `
    <div class="ed-heading"><h2>Edit chord · bar ${bi + 1}</h2>
      <button type="button" class="tab" id="edClose" aria-label="Close chord editor">×</button></div>
    <div class="ed-split-actions"${inline ? " hidden" : ""}>
      <button type="button" class="tab" id="edSplitBefore"
              title="Start a new bar with this chord" ${ei > 0 ? "" : "disabled"}>Split before</button>
      <button type="button" class="tab" id="edSplitAfter"
              title="End this bar with this chord" ${ei < barLength - 1 ? "" : "disabled"}>Split after</button>
    </div>
    <div id="edSplitStatus" class="muted" role="status"></div>
    <label for="edName">Chord name</label>
    <input type="text" id="edName" value="${esc(e.chord)}">
    <div id="edBadge"></div>
    <div id="edErr" class="err" role="alert"></div>
    <div id="edIvals" class="fb-notes"></div>
    <label for="edText">Anchored lyric</label>
    <input type="text" id="edText" value="${esc(e.text || "")}">
    <div class="ed-voicing">
      <div><label id="edVoicingLabel">Voicing</label><div id="edFb" role="group" aria-labelledby="edVoicingLabel"></div></div>
      <div id="edCrop"${cropUrl ? "" : " hidden"}>
        <img class="printcrop" id="edPrintCrop" loading="lazy" alt="Magnified printed chord diagram"${cropUrl ? ` src="${esc(cropUrl)}"` : ""}>
        <small id="edCropError" class="muted" hidden>Scan crop unavailable <button type="button" id="edCropRetry">Retry</button></small>
      </div>
    </div>
    <div id="edScanProposal" class="scan-fingering-proposal" hidden>
      <span>Proposed fingering <b id="edScanProposalValue"></b></span>
      <button id="edUseScanProposal" class="tab btn-sm" type="button">Use proposed fingering</button>
      <small>Inspect, then Apply manually.</small>
    </div>
    ${e.chord === "%" || inline ? "" : '<button type="button" id="edFindShapes" class="tab">Find matching shapes</button>'}
    ${e.voicing_printed && e.voicing_printed !== (e.voicing || "")
      ? `<div class="printhint">print reads <b>${esc(e.voicing_printed)}</b>
           <button id="edUsePrint" class="tab btn-sm" type="button" title="set the fretboard to what the page prints">use</button>
           ${inline ? "" : '<button id="edUsePrintNext" class="tab btn-sm" type="button" title="apply the printed voicing, mark the chord reviewed and open the next one">use, review + next</button>'}</div>`
      : ""}
    <label>Suggestions</label>
    <div class="suggest" id="edSuggest"></div>
    ${e.chord === "%" || inline ? "" : `<div class="ed-review">
      <span id="edReviewStatus" class="chord-review-state" role="status"></span>
      <button type="button" id="edMarkReviewed" class="tab" aria-keyshortcuts="R" title="Mark the current chord reviewed (R)">Mark reviewed</button>
      <button type="button" id="edDeferReview" class="tab" aria-keyshortcuts="S" title="Defer this chord (S)">Defer</button>
    </div>`}
    <div class="ed-actions">
      <button type="button" class="apply" id="edApply">${e.chord === "%" ? "Apply" : "Apply & review"}</button>
      ${e.chord !== "%" ? '<button type="button" id="edApplyOnly">Apply only</button>' : ""}
      <button type="button" id="edCancel">Cancel</button>
    </div>`;
  let curVoicing = e.voicing ? parseVoicing(e.voicing) : ["x", "x", "x", "x", "x", "x"];
  const fb = window.Fretboard($("edFb"), (v) => {
    curVoicing = v;
    $("edErr").textContent = "";
    noteDraftEdit();
    refreshNaming();
  });
  fb.set(curVoicing);
  let baselineText = e.text || "";
  syncChordEditorUneditedText = () => {
    if (!ed.classList.contains("open")) return;
    const entry = currentEntry();
    const edTextEl = $("edText");
    if (!entry || !edTextEl) return;
    if (edTextEl.value.trim() === baselineText.trim()) {
      edTextEl.value = entry.text || "";
      baselineText = entry.text || "";
    }
  };
  chordEditorHasDraft = () => {
    if (!ed.classList.contains("open")) return false;
    const entry = currentEntry();
    if (!entry) return false;
    if ((typeof fb.isValid === "function" && !fb.isValid()) ||
        (typeof fb.hasUncommittedText === "function" && fb.hasUncommittedText())) {
      return true;
    }
    const strings = fb.get();
    const voicing = strings.every((f) => f === "x") ? "" : strings.join(",");
    return $("edName").value.trim() !== entry.chord ||
      $("edText").value.trim() !== (entry.text || "") || voicing !== (entry.voicing || "");
  };
  const splitAt = (boundary) => {
    if (chordEditorHasDraft()) {
      $("edSplitStatus").textContent = "Apply your chord edits before splitting.";
      return;
    }
    splitBar(si, bi, boundary);
  };
  const splitBefore = $("edSplitBefore");
  if (ei > 0 && splitBefore) {
    splitBefore.addEventListener("click", (ev) => {
      if (!ev || ev.detail > 0) splitBefore.blur?.();
      splitAt(ei);
    });
  }
  const splitAfter = $("edSplitAfter");
  if (ei < barLength - 1 && splitAfter) {
    splitAfter.addEventListener("click", (ev) => {
      if (!ev || ev.detail > 0) splitAfter.blur?.();
      splitAt(ei + 1);
    });
  }
  const cropImg = $("edPrintCrop");
  cropImg.addEventListener("error", () => {
    cropImg.hidden = true;
    $("edCropError").hidden = false;
  });
  cropImg.addEventListener("load", () => { $("edCropError").hidden = true; });
  $("edCropRetry")?.addEventListener("click", () => {
    $("edCropError").hidden = true;
    cropImg.hidden = false;
    cropImg.src = cropUrl;
  });
  $("edFindShapes")?.addEventListener("click", () => openShapesForEntry(si, bi, ei));
  const usePrint = $("edUsePrint");
  if (usePrint) {
    usePrint.addEventListener("click", (ev) => {
      if (!ev || ev.detail > 0) usePrint.blur?.();
      const entry = currentEntry();
      if (!entry || !entry.voicing_printed) return;
      curVoicing = parseVoicing(entry.voicing_printed);
      fb.set(curVoicing);
      refreshNaming();
    });
  }
  const usePrintNext = $("edUsePrintNext");
  if (usePrintNext) {
    usePrintNext.addEventListener("click", (ev) => {
      if (!ev || ev.detail > 0) usePrintNext.blur?.();
      submitActiveChord({ usePrinted: true, advance: true, review: true });
    });
  }
  const editorStillCurrent = () => {
    const selected = state.sel;
    return ed.classList.contains("open") && state.activeView === (inline ? "chordReview" : "bars") &&
      selected?.si === si && selected.bi === bi && selected.ei === ei &&
      song().sections[si]?.bars[bi]?.[ei] === e;
  };
  syncActiveChordProposal = () => {
    if (!editorStillCurrent()) return false;
    if (hasDiagramCrop(e) && !cropImg.getAttribute("src")) {
      $("edCrop").hidden = false;
      cropImg.setAttribute("src", diagramCropUrl({ si, bi, ei }, e));
    }
    const proposal = typeof scanProposal === "function" ? scanProposal(e) : "";
    const panel = $("edScanProposal");
    panel.hidden = !proposal;
    $("edScanProposalValue").textContent = proposal;
    return Boolean(proposal);
  };
  const useScanProposalBtn = $("edUseScanProposal");
  useScanProposalBtn.addEventListener("click", (ev) => {
    if (!ev || ev.detail > 0) useScanProposalBtn.blur?.();
    if (!editorStillCurrent()) return;
    const proposal = typeof scanProposal === "function" ? scanProposal(e) : "";
    if (!proposal) return;
    curVoicing = parseVoicing(proposal);
    fb.set(curVoicing);
    refreshNaming();
  });
  $("edName").addEventListener("input", () => {
    $("edErr").textContent = "";
    noteDraftEdit();
    refreshNaming();
  });
  $("edText").addEventListener("input", noteDraftEdit);
  // Enter in the name field applies; Esc cancels (handled here so it works
  // even though the global Esc handler also closes the editor).
  $("edName").addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") { ev.preventDefault(); $("edApply").click(); }
    else if (ev.key === "Escape") {
      ev.preventDefault();
      ev.stopPropagation?.();
      $("edCancel").click();
    }
  });
  $("edText").addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") { ev.preventDefault(); $("edApply").click(); }
  });

  function updateEditorReviewStatus() {
    const label = $("edReviewStatus");
    const entry = currentEntry();
    if (!label || !entry) return;
    const status = chordReviewStatus(entry);
    label.dataset.reviewStatus = status;
    label.textContent = CHORD_REVIEW_LABELS[status];
  }
  for (const [id, status] of [["edMarkReviewed", "reviewed"], ["edDeferReview", "deferred"]]) {
    const btn = $(id);
    btn?.addEventListener("click", (ev) => {
      if (!ev || ev.detail > 0) btn.blur?.();
      const entry = currentEntry();
      if (!entry || entry.chord === "%") return;
      if (chordEditorHasDraft() && status === "reviewed") {
        submitActiveChord({ review: true });
        return;
      }
      if (chordEditorHasDraft()) {
        $("edReviewStatus").textContent = "Apply chord edits before recording review.";
        return;
      }
      if (chordReviewStatus(entry) === status) return;
      pushUndo();
      setChordReviewStatus(entry, status);
      markDirty();
      renderBars();
      updateEditorReviewStatus();
      syncChordChip(state.sel, true);
    });
  }

  // "Saved" no longer describes what is on screen once a draft exists.
  function noteDraftEdit() {
    if (typeof clearSavedNotice === "function") clearSavedNotice();
  }

  fillActiveChordName = (name) => {
    if (!editorStillCurrent()) return false;
    $("edName").value = name;
    $("edErr").textContent = "";
    noteDraftEdit();
    refreshNaming({ suggestions: false }); // Keep focus on the chosen suggestion.
    return true;
  };

  function refreshNaming({ suggestions = true } = {}) {
    const name = $("edName").value.trim();
    const badge = $("edBadge");
    const match = window.ChordNaming.nameMatchesVoicing(name, curVoicing);
    if (match === true) { badge.className = "badge ok"; badge.textContent = "● matches voicing"; }
    else if (match === false) { badge.className = "badge bad"; badge.textContent = "● name ≠ voicing"; }
    else { badge.className = ""; badge.textContent = ""; }
    if (suggestions) {
      renderChordSuggestions($("edSuggest"), curVoicing, (name) => fillActiveChordName(name));
    }
    const ci = window.ChordNaming.perStringChordIntervals(curVoicing, name);
    $("edIvals").textContent = ci.length ? "chord intervals: " + ci.join(" ") : "";
    updateEditorReviewStatus();
  }
  refreshNaming();
  syncActiveChordProposal();

  // Applying never certifies a chord unless the caller asks: pass review: true
  // from controls labelled as review. Advancing is the review pass itself (Space / A).
  submitActiveChord = ({ usePrinted = false, advance = false, review = advance, allowHidden = false } = {}) => {
    const selected = state.sel;
    const inEditorView = state.activeView === (inline ? "chordReview" : "bars");
    if (!ed.classList.contains("open") || (!inEditorView && (inline || !allowHidden)) ||
        !selected || selected.si !== si || selected.bi !== bi || selected.ei !== ei) return false;
    const entry = currentEntry();
    if (!entry) return false;
    const name = $("edName").value.trim();
    const v = window.ChordNaming.validateName(name);
    if (!v.valid && name !== "%") {
      $("edErr").textContent = "Not a valid ChordMark chord: " + name;
      return false;
    }
    if (usePrinted && !entry.voicing_printed) {
      $("edErr").textContent = "No printed voicing is available for this chord.";
      return false;
    }
    if (usePrinted && (entry.voicing || "") === entry.voicing_printed) {
      $("edErr").textContent = "Printed voicing is already applied. Press Space to review and advance.";
      return false;
    }
    if (!usePrinted) {
      const committed = typeof fb.commit === "function"
        ? fb.commit()
        : (typeof fb.isValid !== "function" || fb.isValid());
      if (!committed || (typeof fb.isValid === "function" && !fb.isValid())) {
        const fbErr = typeof fb.getError === "function" ? fb.getError() : "";
        $("edErr").textContent = fbErr ? "Invalid voicing: " + fbErr : "Invalid voicing.";
        fb.focusText?.();
        return false;
      }
    }
    pushUndo();
    entry.chord = name;
    const text = $("edText").value.trim();
    if (text) entry.text = text; else delete entry.text;
    baselineText = entry.text || "";
    if (usePrinted) entry.voicing = entry.voicing_printed;
    else {
      const vc = fb.get();
      if (vc.every((f) => f === "x")) delete entry.voicing;
      else entry.voicing = vc.join(",");
    }
    if (name === "%") delete entry.chord_review;
    else if (review) setChordReviewStatus(entry, "reviewed");
    markDirty();
    if (inline) {
      const remaining = chordReviewCoords();
      const current = remaining.findIndex((coords) => compareChordCoords(coords, selected) >= 0);
      const next = remaining.findIndex((coords) => compareChordCoords(coords, selected) > 0);
      chordReview.index = advance && next >= 0 ? next : current >= 0 ? current : Math.max(0, remaining.length - 1);
      closeChordEditor();
      renderBars();
      syncChordChip(remaining[chordReview.index], true);
      $("chordReviewMessage").textContent = name === "%" || !review
        ? "Chord edits applied, not reviewed. Save to write them to disk."
        : "Chord edits applied and reviewed. Save to write them to disk.";
      return true;
    }
    renderBars();
    $("edErr").textContent = "";
    $("edSplitStatus").textContent = "";
    refreshNaming();
    syncChordChip(state.sel, inEditorView);
    if (advance) {
      const next = entryCoords().find((coords) => compareChordCoords(coords, selected) > 0);
      if (next) jumpToEntry(next, { discardDraft: true });
    }
    return true;
  };
  const applyBtn = $("edApply");
  applyBtn.addEventListener("click", (ev) => {
    if (!ev || ev.detail > 0) applyBtn.blur?.();
    submitActiveChord({ review: true });
  });
  $("edApplyOnly")?.addEventListener("click", () => submitActiveChord({ review: false }));
  const cancel = () => {
    if (!confirmChordDraftDiscard(cancel)) return;
    closeChordEditor();
    renderBars();
    if (inline) $("chordReviewEdit").focus();
  };
  $("edCancel").addEventListener("click", cancel);
  $("edClose").addEventListener("click", cancel);
  syncChordChip(state.sel, focus);
  if (inline && focusName) $("edName").focus();
}
