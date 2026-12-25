// Shared interaction feedback. Keep guard callers synchronous: a pending dialog
// returns false and resumes the captured action only after a successful choice.
let unsavedDialogPending = false;
let toastTimer = null;
let toastKind = "";

function hideToast() {
  if (toastTimer && typeof clearTimeout === "function") clearTimeout(toastTimer);
  toastTimer = null;
  toastKind = "";
  const root = $("toastStatus");
  if (root) root.hidden = true;
}

// Toasts leave on their own so they never keep covering an action. Hovering or
// focusing one holds it open.
function scheduleToastHide(delay) {
  if (toastTimer && typeof clearTimeout === "function") clearTimeout(toastTimer);
  toastTimer = null;
  if (typeof setTimeout !== "function") return;
  toastTimer = setTimeout(hideToast, delay);
  toastTimer?.unref?.();
}

// "Saved" is only true until the next edit, draft, or song change.
function clearSavedNotice() {
  if (toastKind === "saved") hideToast();
  const status = $("saveStatus");
  if (status?.textContent === "✓ saved") status.textContent = "";
}

function showToast(message, action, { kind = "" } = {}) {
  const root = $("toastStatus");
  if (!root) return;
  toastKind = kind;
  root.innerHTML = "";
  const text = document.createElement("span");
  text.textContent = message;
  root.appendChild(text);
  if (action) {
    const button = document.createElement("button");
    button.type = "button";
    button.textContent = action.label;
    button.addEventListener("click", action.run);
    root.appendChild(button);
  }
  const dismiss = document.createElement("button");
  dismiss.type = "button";
  dismiss.textContent = "×";
  dismiss.setAttribute("aria-label", "Dismiss notification");
  dismiss.addEventListener("click", hideToast);
  root.appendChild(dismiss);
  root.hidden = false;
  const delay = action ? 10000 : 4000;
  if (!root._holdWired && typeof root.addEventListener === "function") {
    root._holdWired = true;
    for (const type of ["mouseenter", "focusin"]) root.addEventListener(type, () => {
      if (toastTimer) clearTimeout(toastTimer);
      toastTimer = null;
    });
    for (const type of ["mouseleave", "focusout"]) root.addEventListener(type, () => {
      if (!root.hidden) scheduleToastHide(4000);
    });
  }
  scheduleToastHide(delay);
}

function showUndoToast(message) {
  const previous = undoStack[undoStack.length - 1];
  const doc = state.doc;
  showToast(message, { label: "Undo (⌘Z / Ctrl+Z)", run() {
    if (state.doc !== doc || undoStack[undoStack.length - 1] !== previous) {
      showToast("This is no longer the latest edit. Use Undo to step back through your changes.");
      return;
    }
    undo();
  } });
}

function guardUnsavedChanges({ message, applyLabel = "Apply & Continue", apply, discard, resume }) {
  if (unsavedDialogPending) return false;
  const dialog = $("unsavedDialog");
  // Node harnesses and older hosts retain the same synchronous discard guard.
  if (!dialog || typeof dialog.showModal !== "function" || typeof dialog.close !== "function") {
    if (typeof confirm !== "function" || !confirm(message)) return false;
    discard?.();
    return true;
  }
  let doc = state.doc;
  const album = state.album, file = state.file;
  const generation = typeof loadGeneration === "number" ? loadGeneration : null;
  const currentSong = () => state.album === album && state.file === file &&
    (generation === null || loadGeneration === generation);
  const applyButton = $("unsavedApply"), discardButton = $("unsavedDiscard"), cancelButton = $("unsavedCancel");
  const error = $("unsavedError");
  $("unsavedMessage").textContent = message;
  applyButton.textContent = applyLabel;
  error.textContent = "";
  let busy = false;
  const setBusy = (value) => {
    busy = value;
    applyButton.disabled = discardButton.disabled = cancelButton.disabled = value;
  };
  const finish = (proceed) => {
    dialog.close();
    unsavedDialogPending = false;
    if (proceed && currentSong()) resume?.();
  };
  dialog.oncancel = (event) => { event.preventDefault(); if (!busy) finish(false); };
  cancelButton.onclick = () => finish(false);
  discardButton.onclick = () => {
    if (busy || !currentSong() || state.doc !== doc) { if (!busy) finish(false); return; }
    discard?.();
    finish(true);
  };
  applyButton.onclick = async () => {
    if (busy) return;
    if (!currentSong() || state.doc !== doc) { finish(false); return; }
    setBusy(true);
    try {
      const pending = apply();
      doc = state.doc; // Applying JSON may replace the document before saving.
      const result = await pending;
      if (!currentSong()) { finish(false); return; }
      if (result === false || result?.ok === false) {
        error.textContent = result?.error || "Fix the highlighted edits before continuing.";
        return;
      }
      finish(true);
    } catch (failure) {
      error.textContent = failure.message || String(failure);
    } finally { setBusy(false); }
  };
  setBusy(false);
  unsavedDialogPending = true;
  dialog.showModal();
  cancelButton.focus();
  return false;
}

function barsDisplayPreferences() {
  try { return JSON.parse(localStorage.getItem("qaBarsDisplay") || "{}") || {}; }
  catch (_error) { return {}; }
}

function wireBarsDisplay() {
  const toolbar = $("barsDisplay");
  if (!toolbar) return;
  const preferences = barsDisplayPreferences();
  toolbar.querySelectorAll("input").forEach((input) => {
    const name = input.dataset.display;
    input.checked = preferences[name] ?? name !== "compact";
    const sync = () => $("bars").classList.toggle("bars-" + name, input.checked);
    sync();
    input.addEventListener("change", () => {
      preferences[name] = input.checked;
      sync();
      try { localStorage.setItem("qaBarsDisplay", JSON.stringify(preferences)); }
      catch (_error) { /* Display preferences still work without storage. */ }
    });
  });
}
