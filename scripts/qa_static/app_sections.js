// Detect sections: suggests where Intro, Verse, Chorus... begin and lets the
// reviewer pick, relabel and apply them as one undoable, unsaved edit.
// The suggestions and the edit itself come from section_detection.js:
//   SectionDetection.detect(song) -> [{ si, bi, label, reason }] (zero-based)
//   SectionDetection.apply(song, proposals) -> true (changed in place) | false
(function initSectionsView(root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.SectionsView = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function sectionsViewFactory() {
  "use strict";

  const CONTEXT_BARS = 4;
  let run = null; // { doc, album, file, before, rows } for the open dialog

  const copyOf = (value) => JSON.parse(JSON.stringify(value));
  const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;

  // Only positions that exist, one per bar, and never a rename of a named section.
  function usableProposals(target, found) {
    const seen = new Set();
    return (Array.isArray(found) ? found : []).filter((item) => {
      if (!Number.isInteger(item?.si) || !Number.isInteger(item.bi)) return false;
      const section = target.sections?.[item.si];
      if (!section?.bars?.[item.bi]) return false;
      if (item.bi === 0 && String(section.label || "").trim()) return false;
      const key = `${item.si}:${item.bi}`;
      return !seen.has(key) && seen.add(key);
    }).sort((a, b) => a.si - b.si || a.bi - b.bi);
  }

  // What the reviewer sees at that spot in the chart, in the chart's own numbering.
  function describe(target, { si, bi }) {
    const section = target.sections[si];
    const name = String(section.label || "").trim();
    const bars = section.bars.slice(bi, bi + CONTEXT_BARS);
    const lyrics = bars.flat().map((entry) => entry.text || "").filter(Boolean).join(" ");
    return {
      place: `Section ${si + 1}${name ? ` “${name}”` : ""}, bar ${bi + 1}`,
      effect: bi === 0 ? "Names this section."
        : `Starts a new section here.${name ? ` “${name}” keeps its name up to this bar.` : ""}`,
      chords: bars.map((bar) => bar.map((entry) => entry.chord).join(" ") || "–").join(" | "),
      lyrics: lyrics.replace(/-\s+/g, ""),
    };
  }

  // The engine accepts only the labels it suggests, so it makes the cuts with those.
  // The reviewer's wording then goes on the section that starts with the same bar.
  function applyTo(target, chosen) {
    const starts = chosen.map(({ proposal: { si, bi }, name }) => ({ bar: target.sections[si].bars[bi], name }));
    if (window.SectionDetection.apply(target, chosen.map(({ proposal }) => ({ ...proposal }))) !== true) return false;
    return starts.every(({ bar, name }) => {
      const section = target.sections.find((item) => item.bars?.[0] === bar);
      if (section) section.label = name;
      return Boolean(section);
    });
  }

  const isCurrent = () => Boolean(run && state.doc === run.doc && state.album === run.album &&
    state.file === run.file && JSON.stringify(song()) === run.before);

  function message(text, error = false) {
    const box = $("sectionsMessage");
    box.textContent = text;
    box.dataset.kind = error ? "error" : "info";
  }

  function element(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text) node.textContent = text;
    return node;
  }

  const chosenRows = () => run.rows.filter((row) => row.check.checked);

  function syncChoice() {
    const count = chosenRows().length;
    run.rows.forEach(({ check, input, item }) => {
      input.disabled = !check.checked;
      item.classList.toggle("off", !check.checked);
    });
    $("sectionsApply").disabled = !count;
    $("sectionsApply").textContent = count ? `Apply ${count}` : "Apply";
    $("sectionsAll").textContent = count === run.rows.length ? "Select none" : "Select all";
  }

  function buildRow(target, proposal, index) {
    const { place, effect, chords, lyrics } = describe(target, proposal);
    const item = element("li", "sections-row");
    const check = element("input");
    check.type = "checkbox";
    check.id = `sectionsCheck${index}`;
    check.checked = true;
    const where = element("label", "sections-place", place);
    where.setAttribute("for", check.id);
    const input = element("input", "sections-label");
    input.type = "text";
    input.value = String(proposal.label || "");
    input.setAttribute("list", "sectionsNames");
    input.setAttribute("aria-label", `Section name, ${place}`);
    input.setAttribute("autocomplete", "off");
    const detail = element("div", "sections-detail");
    detail.id = `sectionsDetail${index}`;
    if (proposal.reason) detail.appendChild(element("p", "sections-reason", `Why: ${proposal.reason}`));
    detail.appendChild(element("p", "sections-chords", chords));
    if (lyrics) detail.appendChild(element("p", "sections-lyrics", lyrics));
    detail.appendChild(element("p", "sections-effect", effect));
    check.setAttribute("aria-describedby", detail.id);
    check.addEventListener("change", syncChoice);
    input.addEventListener("input", () => { input.removeAttribute("aria-invalid"); message(""); });
    for (const node of [check, where, input, detail]) item.appendChild(node);
    return { proposal, item, check, input };
  }

  // Shortcuts for the chart (save, undo, next chord) must not act behind the dialog.
  function shieldKeys(event) {
    if ((event.metaKey || event.ctrlKey) && String(event.key).toLowerCase() === "s") event.preventDefault();
    event.stopPropagation();
  }

  function detect() {
    if (!state.doc) return;
    if (!confirmChordDraftDiscard(detect)) return;
    // Commit a half-typed section name or note first, so it counts as existing.
    if (!flushBlurCommittedInputs()) return;
    const target = song();
    let found = [], failure = "";
    try { found = usableProposals(target, window.SectionDetection.detect(copyOf(target))); }
    catch (error) { failure = `Could not look for sections: ${error.message}`; }
    run = { doc: state.doc, album: state.album, file: state.file, before: JSON.stringify(target), rows: [] };
    run.rows = found.map((proposal, index) => buildRow(target, proposal, index));
    $("sectionsList").replaceChildren(...run.rows.map((row) => row.item));
    $("sectionsIntro").textContent = found.length
      ? `${plural(found.length, "suggestion")} from repeated chords and lyrics. Check each against the scan. A name lasts until the next section starts. Nothing changes until you apply.`
      : failure ? "" : "No new sections found. You can still name sections in the chart, or add them with Edit bars.";
    $("sectionsAll").hidden = $("sectionsApply").hidden = !found.length;
    $("sectionsRetry").hidden = true;
    $("sectionsCancel").textContent = found.length ? "Cancel" : "Close";
    message(failure, Boolean(failure));
    syncChoice();
    const dialog = $("sectionsDialog");
    if (dialog.open) return;
    dialog.showModal();
    document.addEventListener("keydown", shieldKeys, true);
    $("sectionsTitle").focus();
  }

  function apply() {
    if (!run) return;
    if (!isCurrent()) {
      message("The song changed after these suggestions were made. Detect again to continue.", true);
      $("sectionsApply").disabled = true;
      $("sectionsRetry").hidden = false;
      return;
    }
    const chosen = chosenRows();
    if (!chosen.length) return;
    const unnamed = chosen.filter((row) => !row.input.value.trim());
    if (unnamed.length) {
      unnamed.forEach((row) => row.input.setAttribute("aria-invalid", "true"));
      message("Give each selected section a name, or clear its checkbox.", true);
      unnamed[0].input.focus();
      return;
    }
    const edits = chosen.map((row) => ({ proposal: row.proposal, name: row.input.value.trim() }));
    // Try it on a copy, so a refusal leaves the song and its undo history alone.
    let accepted = false;
    try { accepted = applyTo(copyOf(song()), edits); }
    catch { /* Reported below. */ }
    if (!accepted) {
      message("These sections could not be applied. The song was not changed.", true);
      return;
    }
    const selected = selectedEntryForStructuralEdit();
    pushUndo();
    applyTo(song(), edits);
    $("sectionsDialog").close();
    afterStructuralEdit(coordsForEntryIdentity(selected));
    showUndoToast(`Applied ${plural(edits.length, "section")}`);
  }

  function toggleAll() {
    const on = chosenRows().length !== run.rows.length;
    run.rows.forEach((row) => { row.check.checked = on; });
    syncChoice();
  }

  function init() {
    const button = $("detectSections"), dialog = $("sectionsDialog");
    if (!button || !dialog) return;
    // app_song.js builds the Chart tool row at startup; sit beside Edit bars.
    $("songStructure")?.after(button);
    button.addEventListener("click", detect);
    $("sectionsApply").addEventListener("click", apply);
    $("sectionsAll").addEventListener("click", toggleAll);
    $("sectionsRetry").addEventListener("click", detect);
    $("sectionsCancel").addEventListener("click", () => dialog.close());
    dialog.addEventListener("close", () => {
      document.removeEventListener("keydown", shieldKeys, true);
      run = null;
    });
  }

  if (typeof document !== "undefined") document.addEventListener("DOMContentLoaded", init);
  return { usableProposals, describe, detect, apply, init };
});
