// Static accessibility wiring; view changes still pass through showView's draft guards.
function wireAccessibility() {
  const panels = {
    tabBars: "bars", tabLyrics: "lyrics", tabHarmony: "harmony", tabPreview: "preview",
  };
  // One tab list per workspace that has equal views; arrows stay inside it.
  document.querySelectorAll(".viewtabs").forEach((tablist) => {
    const tabs = [...tablist.querySelectorAll("button")];
    tablist.setAttribute("role", "tablist");
    tabs.forEach((tab, index) => {
      tab.setAttribute("role", "tab");
      tab.setAttribute("aria-controls", panels[tab.id]);
      tab.setAttribute("aria-selected", String(tab.id === "tabBars"));
      tab.tabIndex = index === 0 ? 0 : -1;
      const panel = $(panels[tab.id]);
      panel.setAttribute("role", "tabpanel");
      panel.setAttribute("aria-labelledby", tab.id);
      panel.tabIndex = 0;
      tab.addEventListener("keydown", (event) => {
        if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
        event.preventDefault();
        event.stopPropagation();
        const enabled = tabs.filter((item) => !item.disabled);
        const current = enabled.indexOf(tab);
        const next = event.key === "Home" ? 0 : event.key === "End" ? enabled.length - 1
          : (current + (event.key === "ArrowRight" ? 1 : -1) + enabled.length) % enabled.length;
        // Manual activation keeps unsaved drafts intact until Enter/Space activates the tab.
        tabs.forEach((item) => { item.tabIndex = item === enabled[next] ? 0 : -1; });
        enabled[next]?.focus();
      });
    });
  });
  for (const [id, label] of [["review", "Finish song"], ["json", "Song JSON"], ["dict", "Song dictionary"]]) {
    $(id)?.setAttribute("role", "region");
    $(id)?.setAttribute("aria-label", label);
  }
  for (const [id, name] of Object.entries({
    keySel: "Song key", songSel: "Song", cmSource: "Generated ChordMark source",
    jsonSource: "Song JSON", spellToggle: "Use flat note spelling",
  })) $(id)?.setAttribute("aria-label", name);
  $("spellToggle")?.setAttribute("aria-pressed", String(window.ChordNaming.getSpelling() === "flat"));
  $("previewFrame").title = "Songsheet preview";
  for (const id of ["reviewMsg", "jsonMsg", "pvExportMsg", "hmExportMsg", "cmCopyMsg"]) {
    $(id)?.setAttribute("role", "status");
    $(id)?.setAttribute("aria-live", "polite");
  }
  $("shortcutDialog").addEventListener("click", (event) => {
    if (event.target !== event.currentTarget) return;
    const rect = event.currentTarget.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right ||
        event.clientY < rect.top || event.clientY > rect.bottom) event.currentTarget.close();
  });
}
