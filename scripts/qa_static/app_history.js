// Saved-change history: lists library batches and reverts one after an explicit
// confirmation. The server re-checks every file revision before it writes; this
// file re-checks the listing and local drafts, and never discards unsaved work.
(() => {
  const CLOSED_STATES = new Set(["undone", "rolled_back"]);
  const STATE_LABELS = {
    applied: "Applied", undone: "Undone", rolled_back: "Not applied",
    prepared: "Interrupted", undoing: "Undo interrupted", undo_rollback_failed: "Needs recovery",
    unreadable: "Unreadable",
  };
  const ACTION_LABELS = { apply: "Shape correction", exclude: "Scan match removed" };

  let dialog = null, mounted = null, opener = null;
  let batches = [], truncated = false, loaded = false, loading = false, generation = 0;
  let confirming = null; // The exact batch the reviewer was shown.
  let busy = false;

  const part = (name) => dialog.querySelector(`[data-history-part="${name}"]`);
  const errorText = (error) => String(error?.message || error || "Unknown error");
  const findBatch = (id) => batches.find((batch) => String(batch.id) === String(id));
  const filesOf = (batch) => (Array.isArray(batch?.files) ? batch.files : []);

  function humanize(value) {
    const text = String(value || "").replace(/[_-]+/g, " ").trim();
    return text ? text[0].toUpperCase() + text.slice(1) : "";
  }

  function quantity(value, one, many) {
    if (!Number.isInteger(value)) return `unknown number of ${many}`;
    return `${value} ${value === 1 ? one : many}`;
  }

  const scopeText = (batch) => batch.state === "unreadable" ? "Affected songs unknown" :
    `${quantity(batch.entries, "entry", "entries")} in ${quantity(batch.songs, "song", "songs")}`;
  const titleOf = (batch) =>
    batch.summary || ACTION_LABELS[batch.action] || humanize(batch.action) || "Saved change";

  function whenText(value) {
    if (value === null || value === undefined || value === "") return "Time unavailable";
    // Accept ISO strings as well as Unix seconds or milliseconds.
    const date = new Date(typeof value === "number" && value < 1e11 ? value * 1000 : value);
    return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
  }

  function blockers(batch) {
    const raw = batch.blocked_by;
    const reasons = (Array.isArray(raw) ? raw : raw ? [raw] : []).map((item) => {
      if (item && typeof item === "object") {
        const file = item.file ? [item.album, item.file].filter(Boolean).join(" / ") : "";
        const reason = item.reason || item.message || item.error || item.summary || "";
        return [file, reason].filter(Boolean).join(": ") || String(item.id || "");
      }
      const other = findBatch(item);
      return other ? `Undo this later change first: ${titleOf(other)} (${whenText(other.created_at)})` : String(item);
    }).filter(Boolean);
    if (reasons.length) return reasons;
    if (batch.state === "applied")
      return ["A song in this change was edited afterwards, or an interrupted change needs recovery first."];
    if (batch.state === "unreadable") return ["The saved record of this change can’t be read."];
    return ["This change was interrupted and needs recovery first."];
  }

  // Never undo over local work, including drafts not yet applied to the song.
  function localBlock() {
    try {
      if (typeof shapesUI === "object" && shapesUI?.writePending)
        return "Wait for the current Shapes change to finish.";
      if (window.ReviewQueue?.busy?.()) return "Wait for the pending review decision to finish saving.";
      if (typeof loadingSong !== "undefined" && loadingSong) return "Wait for the song to finish loading.";
      if (typeof savePromise !== "undefined" && savePromise) return "Wait for the song to finish saving.";
      if (typeof state !== "undefined" && state?.dirty)
        return "The open song has unsaved changes. Save or discard them first.";
      if ((typeof chordEditorHasDraft === "function" && chordEditorHasDraft()) ||
          (typeof hasLyricDrafts === "function" && hasLyricDrafts()) ||
          (typeof hasUnappliedJsonEdits === "function" && hasUnappliedJsonEdits()))
        return "The open song has edits that aren’t applied yet. Apply or discard them first.";
      if (window.DraftGuard?.hasDraft?.())
        return "An editor has a draft that isn’t applied yet. Apply or discard it first.";
    } catch (_error) {
      return "Could not check the open song for unsaved work. Close its editors and try again.";
    }
    return "";
  }

  function setStatus(message, kind = "info") {
    const status = part("status");
    status.setAttribute("role", kind === "error" ? "alert" : "status");
    status.dataset.kind = kind;
    status.textContent = message;
  }

  function filesHtml(batch) {
    const files = filesOf(batch);
    if (!files.length) return `<p class="qa-history-note">File names unavailable.</p>`;
    return `<ul class="qa-history-files">${files.map(({ album, file }) =>
      `<li><span>${esc(album)}</span> / <strong>${esc(file)}</strong></li>`).join("")}</ul>`;
  }

  function rowHtml(batch) {
    const closed = CLOSED_STATES.has(batch.state);
    const label = STATE_LABELS[batch.state] || humanize(batch.state) || "Unknown state";
    const count = filesOf(batch).length;
    let footer = "";
    if (batch.undoable === true) {
      footer = `<button type="button" class="btn-secondary" data-history-undo="${esc(batch.id)}"
        aria-label="Undo ${esc(titleOf(batch))}, ${esc(scopeText(batch))}">Undo…</button>`;
    } else if (!closed) {
      footer = `<div class="qa-history-blocked"><strong>Can’t undo</strong>
        <ul>${blockers(batch).map((reason) => `<li>${esc(reason)}</li>`).join("")}</ul></div>`;
    }
    return `<li class="qa-history-row" data-state="${esc(batch.state)}">
      <div class="qa-history-row-head"><h3>${esc(titleOf(batch))}</h3>
        <span class="qa-history-state">${esc(label)}</span></div>
      <p class="qa-history-meta">${esc(scopeText(batch))} · ${esc(whenText(batch.created_at))}</p>
      <details><summary>${esc(quantity(count, "file", "files"))}</summary>${filesHtml(batch)}</details>
      ${footer}</li>`;
  }

  function render() {
    if (!dialog) return;
    const body = part("body");
    part("title").textContent = confirming ? "Undo this change?" : "Change history";
    part("refresh").hidden = Boolean(confirming);
    part("refresh").disabled = busy || loading;
    part("close").disabled = busy;
    body.setAttribute("aria-busy", String(busy || loading));
    if (confirming) {
      body.innerHTML = `<div class="qa-history-confirm">
        <h3>${esc(titleOf(confirming))}</h3>
        <p>This restores <strong>${esc(scopeText(confirming))}</strong> to the saved version from before
          ${esc(whenText(confirming.created_at))}.</p>
        ${filesHtml(confirming)}
        <p class="qa-history-note">If any of these files changed since, nothing is undone.</p>
        <div class="qa-history-actions">
          <button type="button" class="btn-secondary" data-history-cancel ${busy ? "disabled" : ""}>Keep change</button>
          <button type="button" class="btn-primary" data-history-confirm ${busy ? "disabled" : ""}>${busy ? "Undoing…" : "Undo change"}</button>
        </div></div>`;
    } else if (!loaded) {
      body.innerHTML = loading ? `<p class="qa-history-note">Loading history…</p>`
        : `<p class="qa-history-note">History is unavailable. Use Refresh to try again.</p>`;
    } else if (!batches.length) {
      body.innerHTML = `<p class="qa-history-note">No saved library changes yet.</p>`;
    } else {
      body.innerHTML = `<ol class="qa-history-list">${batches.map(rowHtml).join("")}</ol>${
        truncated ? `<p class="qa-history-note">Older changes aren’t shown.</p>` : ""}`;
    }
  }

  function focusIn(selector) {
    (dialog.querySelector(selector) || part("title")).focus();
  }

  async function fetchHistory() {
    const payload = await api("/api/review/history", { cache: "no-store" });
    if (!payload || payload.error || !Array.isArray(payload.batches))
      throw new Error(payload?.error || "The server returned an incomplete history.");
    truncated = payload.truncated === true;
    return payload.batches;
  }

  function sameScope(left, right) {
    const key = (batch) => JSON.stringify([batch.songs, batch.entries, batch.state,
      filesOf(batch).map(({ album, file }) => [album, file])]);
    return key(left) === key(right);
  }

  // Returns true only when this request's result is the one now displayed.
  async function load() {
    const request = ++generation;
    loading = true;
    if (!confirming) render();
    try {
      const next = await fetchHistory();
      if (request !== generation) return false;
      batches = next; loaded = true;
      return true;
    } catch (error) {
      if (request !== generation) return false;
      batches = []; loaded = false;
      setStatus(`Could not load history: ${errorText(error)}`, "error");
      return false;
    } finally {
      if (request === generation) {
        loading = false;
        const current = confirming && findBatch(confirming.id);
        if (confirming && !busy && !(current?.undoable === true && sameScope(current, confirming))) {
          confirming = null;
          if (loaded) setStatus("That change is different now. Review the updated history.", "error");
          render();
          part("title").focus();
        } else if (!confirming) render();
      }
    }
  }

  function ensureDialog() {
    if (dialog) return dialog;
    dialog = document.createElement("dialog");
    dialog.id = "qaHistoryDialog";
    dialog.className = "qa-history";
    dialog.setAttribute("aria-labelledby", "qaHistoryTitle");
    dialog.innerHTML = `<div class="qa-history-head">
        <h2 id="qaHistoryTitle" data-history-part="title" tabindex="-1">Change history</h2>
        <button type="button" class="btn-secondary" data-history-part="refresh" data-history-refresh>Refresh</button>
        <button type="button" class="btn-secondary" data-history-part="close" data-history-close>Close</button>
      </div>
      <div class="qa-history-status" data-history-part="status" role="status" aria-live="polite"></div>
      <div class="qa-history-body" data-history-part="body"></div>`;
    dialog.addEventListener("click", onClick);
    dialog.addEventListener("cancel", (event) => {
      if (busy) event.preventDefault();
      else if (confirming) { event.preventDefault(); cancelConfirm(); }
    });
    dialog.addEventListener("close", () => {
      // A browser may force a repeated Escape through; keep edits locked out mid-write.
      if (busy) { dialog.showModal(); return; }
      confirming = null;
      document.removeEventListener("keydown", shieldKeys, true);
      const target = opener?.isConnected ? opener : mounted;
      opener = null;
      target?.focus?.();
    });
    document.body.appendChild(dialog);
    return dialog;
  }

  // The editor's document-level shortcuts must not act on the song behind the dialog.
  function shieldKeys(event) {
    if ((event.metaKey || event.ctrlKey) && String(event.key).toLowerCase() === "s") event.preventDefault();
    event.stopPropagation();
  }

  function show() {
    ensureDialog();
    if (dialog.open) return;
    opener = document.activeElement;
    confirming = null;
    setStatus("");
    dialog.showModal();
    document.addEventListener("keydown", shieldKeys, true);
    part("title").focus();
  }

  async function open() {
    if (busy) { show(); return false; }
    show();
    return load();
  }

  function refresh() {
    if (!dialog?.open || busy) return Promise.resolve(false);
    setStatus("");
    return load();
  }

  function startConfirm(id) {
    const batch = findBatch(id);
    if (busy || !batch || batch.undoable !== true) return false;
    confirming = batch;
    const reason = localBlock();
    setStatus(reason, reason ? "error" : "info");
    render();
    focusIn("[data-history-cancel]");
    return true;
  }

  function cancelConfirm() {
    if (busy) return;
    const id = String(confirming?.id);
    confirming = null;
    setStatus("");
    render();
    const button = [...dialog.querySelectorAll("[data-history-undo]")]
      .find((item) => item.dataset.historyUndo === id);
    (button || part("title")).focus();
  }

  // Opens the confirmation for the newest change still in effect; never writes by itself.
  async function undoLatest() {
    if (busy) { show(); return false; }
    if (!(await open()) || !dialog.open || confirming) return false;
    const latest = batches.find((batch) => !CLOSED_STATES.has(batch.state));
    if (!latest) { setStatus("There is no change to undo."); return false; }
    if (latest.undoable !== true) {
      setStatus(`The latest change can’t be undone. ${blockers(latest).join(" ")}`, "error");
      return false;
    }
    return startConfirm(latest.id);
  }

  async function refreshLibrary(files) {
    try {
      const result = await window.LibraryState.changed(files);
      // Reloading here would throw away the edits LibraryState just protected.
      if (result?.current === "conflict")
        return " Your unsaved edits to the open song were kept. Resolve the conflict with the saved version before continuing.";
      if (result !== false && result?.ok !== false && !result?.stale) return "";
    } catch (_error) { /* The undo is saved; only this page is out of date. */ }
    return " This page could not be refreshed; reload it before editing.";
  }

  function forgetShapesUndo(id) {
    if (typeof shapesUI !== "object" || String(shapesUI?.latestBatch?.id) !== String(id)) return;
    if (typeof rememberShapeUndo === "function") rememberShapeUndo(null);
    if (typeof syncShapeControls === "function" && shapesUI.container) syncShapeControls();
  }

  async function confirmUndo() {
    if (busy || !confirming) return;
    const batch = confirming;
    const blocked = localBlock();
    if (blocked) { setStatus(blocked, "error"); return; }
    busy = true;
    generation += 1; loading = false; // Ignore any listing requested before this point.
    setStatus("Checking for newer changes…");
    render();
    let message = "", kind = "error";
    try {
      batches = await fetchHistory(); loaded = true;
      const current = findBatch(batch.id);
      if (!current || current.undoable !== true || !sameScope(current, batch))
        throw new Error("This change is different now. Review the updated history.");
      const lateBlock = localBlock();
      if (lateBlock) throw new Error(lateBlock);

      setStatus("Undoing change…");
      let payload = null, uncertain = null;
      try {
        payload = await api(`/api/shapes/batch/${encodeURIComponent(batch.id)}/undo`, {
          method: "POST", headers: { "Content-Type": "application/json" }, body: "{}",
        });
      } catch (error) { uncertain = error; }
      if (payload?.error) throw new Error(payload.error);
      if (!payload?.ok) {
        // The reply was lost or incomplete, so ask the server what actually happened.
        let after = null;
        try { after = (await fetchHistory()).find((item) => String(item.id) === String(batch.id)); }
        catch (_error) { /* Reported as unconfirmed below. */ }
        if (after?.state !== "undone")
          throw new Error(`The server did not confirm the undo${uncertain ? ` (${errorText(uncertain)})` : ""}. Refresh before trying again.`);
        payload = {};
      }

      const files = Array.isArray(payload.files) ? payload.files : filesOf(batch);
      const result = { ...batch, songs: payload.songs ?? batch.songs, entries: payload.entries ?? batch.entries };
      forgetShapesUndo(batch.id);
      setStatus("Undone. Refreshing the library…");
      const warning = await refreshLibrary(files);
      message = `Undone: ${scopeText(result)} restored.${warning}`;
      kind = warning ? "error" : "success";
      document.dispatchEvent(new CustomEvent("qa:history-changed", {
        bubbles: true,
        detail: { batch_id: batch.id, files, songs: result.songs, entries: result.entries },
      }));
    } catch (error) { message = `Not undone: ${errorText(error)}`; }
    confirming = null;
    const listed = await load();
    busy = false;
    if (!listed) message += " History could not be reloaded.";
    render();
    setStatus(message, listed ? kind : "error");
    part("title").focus();
  }

  function onClick(event) {
    const hit = (selector) => event.target.closest?.(selector);
    if (busy) return;
    if (hit("[data-history-close]")) { dialog.close(); return; }
    if (hit("[data-history-refresh]")) return refresh();
    if (hit("[data-history-cancel]")) { cancelConfirm(); return; }
    if (hit("[data-history-confirm]")) return confirmUndo();
    const undo = hit("[data-history-undo]");
    if (undo) startConfirm(undo.dataset.historyUndo);
  }

  function mount(el) {
    if (!el || el === mounted) return;
    mounted?.removeEventListener?.("click", open);
    mounted = el;
    el.setAttribute("aria-haspopup", "dialog");
    el.addEventListener("click", open);
  }

  window.HistoryUI = { mount, open, refresh, undoLatest };
})();
