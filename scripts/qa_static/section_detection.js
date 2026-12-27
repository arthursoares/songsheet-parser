// Suggests song sections (Intro, Verse, Chorus, ...) for songs that have no labels.
// Pure and deterministic: no DOM, no state, no I/O. Callers own undo and saving.
//
//   detect(song)           -> [{si, bi, label, reason}] zero-based section starts.
//                             Never changes the song.
//   apply(song, proposals) -> true if every proposal was applied, false (and the song
//                             untouched) if the list is empty or any item is invalid.
//
// A label runs from its start to the next proposal or the end of its original section,
// so detect() drops a start when what follows it would be labelled wrongly. It prefers
// silence to a guess: labelled sections are never touched, original section boundaries
// (often just page breaks) are never evidence, and "%" holds are not new music.

(function () {
  const LABELS = ["Intro", "Verse", "Chorus", "Interlude", "Outro", "Bridge"];
  const MIN_INTRO = 2;    // bars
  const MIN_RUN = 4;      // bars without words before an interlude or outro is claimed
  const MIN_SUNG = 4;     // sung bars before a stretch of singing counts as a section
  const MIN_SYLLABLES = 8; // in a repeated block, so one short line is not a chorus
  const WINDOW = 8;       // bars compared when looking for the same chords again

  // ---- Reading the song ----

  const isUnlabelled = (section) => section.label === null || section.label === undefined
    || (typeof section.label === "string" && section.label.trim() === "");

  const tokensOf = (bar) => bar.flatMap((entry) =>
    typeof entry?.text === "string" ? entry.text.split(/\s+/).filter(Boolean) : []);

  // Letters only, so dashes, spacing, case, accents and punctuation do not hide a repeat.
  const plain = (text) => text.normalize("NFD").replace(/[^\p{L}\p{N}]/gu, "").toLowerCase();

  // One item per bar in playing order. `span` groups neighbouring unlabelled sections;
  // it is -1 inside labelled ones. `midWord` means a word is still being sung on entry,
  // however many silent bars it is held through.
  function readBars(song) {
    const bars = [];
    let span = -1, open = false, labelledBefore = false, wasUnlabelled = false, held = null, unfinished = false;
    (Array.isArray(song?.sections) ? song.sections : []).forEach((section, si) => {
      if (!section || !Array.isArray(section.bars)) { wasUnlabelled = false; return; }
      open = isUnlabelled(section);
      if (open && !wasUnlabelled) span += 1;
      wasUnlabelled = open;
      if (!open) labelledBefore = true;
      section.bars.forEach((source, bi) => {
        const bar = Array.isArray(source) ? source : [];
        const known = bar.length > 0
          && bar.every((entry) => typeof entry?.chord === "string" && entry.chord.trim() !== "");
        const tokens = tokensOf(bar);
        const named = [], sounding = [];
        for (const entry of known ? bar : []) {
          const chord = entry.chord.trim();
          if (chord !== "%") { named.push(chord); held = chord; }
          if (held !== sounding[sounding.length - 1]) sounding.push(held);
        }
        if (!known) held = null;
        const midWord = unfinished || /^[-‐‑]\S/.test(tokens[0] || "");
        if (tokens.length) unfinished = /\S[-‐‑]$/.test(tokens[tokens.length - 1]);
        const words = plain(tokens.join(""));
        bars.push({
          si, bi, span: open ? span : -1, labelledBefore, known, named, words, midWord,
          sung: words !== "", syllables: tokens.filter((token) => plain(token)).length,
          chords: known && !sounding.includes(null) ? sounding.join(" ") : null,
          startsHeld: known && bar[0].chord.trim() === "%",
        });
      });
    });
    return bars;
  }

  // ---- Small measurements over [from, to) ----

  const count = (bars, from, to, test) => {
    let total = 0;
    for (let i = from; i < to; i++) if (test(bars[i])) total += 1;
    return total;
  };
  const sungIn = (bars, from, to) => count(bars, from, to, (bar) => bar.sung);
  const canStart = (bar) => bar.span >= 0 && bar.known && !bar.midWord && (!bar.startsHeld || bar.bi === 0);
  const place = (bar) => `section ${bar.si + 1}, bar ${bar.bi + 1}`;
  const distinctChords = (bars, from, to) =>
    new Set(bars.slice(from, to).flatMap((bar) => (bar.chords || "").split(" ").filter(Boolean))).size;

  // ---- Stretches without words ----

  function instrumentalRuns(bars) {
    const runs = [];
    for (let from = 0; from < bars.length;) {
      if (bars[from].span < 0 || bars[from].sung) { from += 1; continue; }
      let to = from + 1;
      while (to < bars.length && bars[to].span === bars[from].span && !bars[to].sung) to += 1;
      const before = bars[from - 1], after = bars[to];
      let start = from;
      // Bars that only hold the last sung chord belong to the phrase before.
      if (before) while (start < to && !bars[start].named.length) start += 1;
      const length = to - start;
      const label = !before ? "Intro" : !after ? "Outro" : "Interlude";
      const complete = count(bars, from, to, (bar) => !bar.known) === 0;
      const names = bars.slice(start, to).flatMap((bar) => bar.named);
      const enough = label === "Intro" ? length >= MIN_INTRO && names.length >= 2
        : length >= MIN_RUN && new Set(names).size >= 2;
      // A printed heading with no bars yet still names what follows it.
      if (!before && bars[from].labelledBefore) { from = to; continue; }
      if (complete && enough && canStart(bars[start])
          && (!before || before.sung) && (!after || (after.sung && !after.midWord))) {
        const where = { Intro: "before the singing starts", Interlude: "between two sung parts",
          Outro: "after the last sung words" }[label];
        runs.push({ from: start, to, label, reason: `${length} bars of chords without words ${where}.` });
      }
      from = to;
    }
    return runs;
  }

  // ---- Repeated words ----

  // The lyric block that comes back most, or [] when repetition does not prove a chorus.
  function findChoruses(bars, runs) {
    const n = bars.length;
    const usable = bars.map((bar) => bar.span >= 0 && bar.known);
    runs.forEach((run) => usable.fill(false, run.from, run.to));
    const same = (i, j) => usable[i] && usable[j] && bars[i].words === bars[j].words;
    const joined = (i) => i + 1 < n && bars[i].span === bars[i + 1].span;

    const length = Array.from({ length: n + 1 }, () => new Uint16Array(n + 1));
    for (let i = n - 1; i >= 0; i--) {
      for (let j = n - 1; j > i; j--) {
        if (same(i, j)) length[i][j] = 1 + (joined(i) && joined(j) ? length[i + 1][j + 1] : 0);
      }
    }
    const copiesOf = (start, size) => {
      const found = [start];
      for (let j = start + size; j + size <= n;) {
        if (length[start][j] >= size) { found.push(j); j += size; } else j += 1;
      }
      return found;
    };

    let best = null;
    for (let i = 0; i < n; i++) {
      for (let j = i + 1; j < n; j++) {
        if (!length[i][j] || !bars[i].sung) continue;
        if (i && same(i - 1, j - 1) && joined(i - 1) && joined(j - 1)) continue; // Not where the repeat begins.
        let start = i, end = i + Math.min(length[i][j], j - i);
        while (end > start && !bars[end - 1].sung) end -= 1;
        let copies = [];
        for (; end - start >= MIN_SUNG; start += 1) {
          if (!bars[start].sung || !canStart(bars[start])) continue;
          copies = copiesOf(start, end - start);
          if (copies.every((copy) => canStart(bars[copy]))) break;
          copies = [];
        }
        const size = end - start;
        if (copies.length < 2 || !isChorus(bars, copies, size)) continue;
        const score = copies.length * sungIn(bars, start, end);
        if (!best || score > best.score) best = { copies, size, score };
      }
    }
    if (!best) return [];
    return best.copies.map((from, index) => {
      const other = best.copies[index ? 0 : 1];
      return { from, to: from + best.size, label: "Chorus",
        reason: `The same words over ${best.size} bars are sung ${best.copies.length} times, `
          + `with other words in between. Compare ${place(bars[other])}.` };
    });
  }

  function isChorus(bars, copies, size) {
    const [first] = copies, block = bars.slice(first, first + size);
    if (block.filter((bar) => bar.sung).length < MIN_SUNG) return false;
    if (block.reduce((sum, bar) => sum + bar.syllables, 0) < MIN_SYLLABLES) return false;
    if (new Set(block.map((bar) => bar.words).filter(Boolean)).size < 3) return false; // "La la la"
    if (!copies.some((copy, k) => k && sungIn(bars, copies[k - 1] + size, copy) >= MIN_SUNG)) return false;
    // Opening words that return once are as likely a repeated first verse.
    return copies.length > 2 || sungIn(bars, 0, first) >= MIN_SUNG;
  }

  // ---- Repeated chords ----

  function sameChords(bars, a, b, size) {
    if (size < 4 || distinctChords(bars, a, a + size) < 3) return false;
    let misses = 0;
    for (let k = 0; k < size; k++) {
      if (bars[a + k].chords !== null && bars[a + k].chords === bars[b + k].chords) continue;
      misses += 1;
      if (k < 2 || misses > Math.floor(size / 4)) return false; // Endings may vary, openings may not.
    }
    return true;
  }

  // A short loop matches itself everywhere, so it cannot show where a verse begins.
  const isLoop = (bars, from) => [1, 2, 4].some((period) =>
    bars.slice(from + period, from + WINDOW).every((bar, k) => bar.chords === bars[from + k].chords));

  function wordsDiffer(bars, a, b, size) {
    let sung = 0, different = 0;
    for (let k = 0; k < size; k++) {
      if (!bars[a + k].sung || !bars[b + k].sung) continue;
      sung += 1;
      if (bars[a + k].words !== bars[b + k].words) different += 1;
    }
    return different >= 2 && different * 2 >= sung;
  }

  // ---- Putting it together ----

  // Sung stretches left between the instrumental runs and choruses.
  function sungRegions(bars, parts) {
    const regions = [];
    for (let from = 0; from < bars.length;) {
      const part = parts.find((item) => item.from === from);
      if (part) { from = part.to; continue; }
      if (bars[from].span < 0) { from += 1; continue; }
      let to = from + 1;
      while (to < bars.length && bars[to].span === bars[from].span
             && !parts.some((item) => item.from === to)) to += 1;
      const previous = parts.find((item) => item.to === from && bars[item.from].span === bars[from].span);
      let head = from;
      while (head < to && !(bars[head].sung && canStart(bars[head]))) head += 1;
      if (head < to && sungIn(bars, head, to) >= MIN_SUNG) {
        // Without anything before it, a short lead-in belongs to the first sung part.
        const start = !previous && sungIn(bars, from, head) === 0 && canStart(bars[from]) ? from : head;
        regions.push({ start, head, to, previous, next: parts.find((item) => item.from === to) });
      }
      from = to;
    }
    return regions;
  }

  function verseParts(bars, regions, choruses) {
    const blocks = [];
    for (const region of regions) {
      const opening = { start: region.start, head: region.head, region, opens: true };
      blocks.push(opening);
      for (let p = region.head + WINDOW; p + WINDOW <= region.to;) {
        const again = canStart(bars[p]) && sungIn(bars, p, p + WINDOW) >= MIN_SUNG
          && blocks.some((block) => block.head + WINDOW <= block.region.to
            && !isLoop(bars, block.head) && sameChords(bars, block.head, p, WINDOW));
        if (again) blocks.push({ start: p, head: p, region, opens: false });
        p += again ? WINDOW : 1;
      }
    }
    const shared = (a, b) => Math.min(WINDOW, a.region.to - a.head, b.region.to - b.head);
    const alike = (a, b) => a !== b && sameChords(bars, a.head, b.head, shared(a, b));
    for (const block of blocks) {
      block.twin = blocks.find((other) => alike(block, other)
        && wordsDiffer(bars, block.head, other.head, shared(block, other)));
    }
    for (const block of blocks) {
      if (!block.twin) block.reprise = blocks.find((other) => other.twin && alike(block, other));
    }

    const parts = [];
    const add = (from, label, reason) => parts.push({ from, label, reason });
    const proven = blocks.filter((block) => block.twin || block.reprise);
    for (const block of blocks) {
      const { region } = block;
      if (block.twin) {
        add(block.start, "Verse", `Nearly the same chords as ${place(bars[block.twin.head])}, with different words.`);
      } else if (block.reprise) {
        add(block.start, "Verse", `The chords and words of ${place(bars[block.reprise.head])} come back.`);
      } else if (block.opens) {
        const chorusesBefore = choruses.filter((chorus) => chorus.to <= region.head).length;
        const versesBefore = proven.filter((verse) => verse.head < region.head);
        const contrasts = distinctChords(bars, region.head, region.to) >= 3
          && versesBefore.every((verse) => chordsContrast(bars, verse.head, region.head, shared(verse, block)));
        if (chorusesBefore >= 2 && region.next?.label === "Chorus" && versesBefore.length >= 2 && contrasts) {
          add(block.start, "Bridge", "New words and new chords, once only, between two choruses late in the song.");
        } else if (region.previous) {
          add(block.start, "Verse", region.previous.label === "Chorus"
            ? "New words after the chorus. They are not repeated, so check this one."
            : `Singing starts here after the ${region.previous.label.toLowerCase()}. `
              + "Nothing marks it as a chorus, so check this one.");
        } else if (choruses.length && region.start === 0 && !bars[0].labelledBefore) {
          add(block.start, "Verse", "The first sung words, before the repeated chorus.");
        }
      }
    }

    // A A B A: after two matching verses, a contrasting part that leads back to them.
    proven.forEach((block, k) => {
      const previous = proven[k - 1], next = proven[k + 1];
      if (!previous || !next || previous.region !== block.region || next.region !== block.region) return;
      const middle = block.head + (block.head - previous.head);
      if (next.head - middle < 4 || sungIn(bars, middle, next.head) < MIN_SUNG || !canStart(bars[middle])) return;
      if (!bars[middle].sung || !chordsContrast(bars, block.head, middle, Math.min(WINDOW, next.head - middle))) return;
      add(middle, "Bridge", `New chords after two matching verses, before the verse chords return at ${place(bars[next.head])}.`);
    });
    return parts;
  }

  function chordsContrast(bars, a, b, size) {
    let compared = 0, different = 0;
    for (let k = 0; k < size; k++) {
      if (bars[a + k].chords === null || bars[b + k].chords === null) continue;
      compared += 1;
      if (bars[a + k].chords !== bars[b + k].chords) different += 1;
    }
    return compared >= 4 && different * 4 >= compared * 3;
  }

  function detect(song) {
    const bars = readBars(song);
    if (sungIn(bars, 0, bars.length) < MIN_SUNG) return [];
    const found = instrumentalRuns(bars);
    const choruses = findChoruses(bars, found);
    // An instrumental label must not spill over singing that gets no label of its own.
    const runs = found.filter((run) => {
      const next = bars[run.to];
      if (!next || next.bi === 0 || choruses.some((chorus) => chorus.from === run.to)) return true;
      const stop = [...found, ...choruses].map((part) => part.from).filter((from) => from > run.to);
      let end = run.to;
      while (end < bars.length && bars[end].span === next.span && !stop.includes(end)) end += 1;
      return canStart(next) && sungIn(bars, run.to, end) >= MIN_SUNG;
    });
    const parts = [...runs, ...choruses].sort((a, b) => a.from - b.from);
    return [...parts, ...verseParts(bars, sungRegions(bars, parts), choruses)]
      .sort((a, b) => a.from - b.from)
      .map(({ from, label, reason }) => ({ si: bars[from].si, bi: bars[from].bi, label, reason }));
  }

  function apply(song, proposals) {
    if (!Array.isArray(song?.sections) || !Array.isArray(proposals) || !proposals.length) return false;
    const bars = new Map(readBars(song).map((bar) => [`${bar.si}:${bar.bi}`, bar]));
    const seen = new Set();
    for (const item of proposals) {
      if (!item || !Number.isInteger(item.si) || !Number.isInteger(item.bi) || !LABELS.includes(item.label)) return false;
      const key = `${item.si}:${item.bi}`, bar = bars.get(key);
      if (!bar || bar.span < 0 || bar.midWord || seen.has(key)) return false;
      seen.add(key);
    }
    // Last start first, so earlier positions stay valid while sections are cut.
    for (const { si, bi, label } of [...proposals].sort((a, b) => b.si - a.si || b.bi - a.bi)) {
      const section = song.sections[si];
      if (bi === 0) section.label = label;
      else song.sections.splice(si + 1, 0, { label, bars: section.bars.splice(bi) });
    }
    return true;
  }

  const api = { detect, apply };
  if (typeof window !== "undefined") window.SectionDetection = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})();
