/**
 * Page layout for the Chord Chart.
 *
 * The ChordMark fork stays in charge of the music: it parses the source, names
 * the chords, spots repeated bars, and works out durations and lyric anchors.
 * This module only decides how those lines sit on a page. It is pure (no file
 * access), so render_chordmark.js is the only part that touches disk.
 *
 * Each chord and the words sung from it form one slot, and slots never split.
 * That keeps words under their chord whatever font is available, and lets a
 * line that is too wide break at a bar line instead of running off the page.
 */

const NUM_STRINGS = 6;
const INLINE_DIAGRAM_PX = 46;
const ROMAN = ["", "I", "II", "III", "IV", "V", "VI", "VII", "VIII", "IX", "X", "XI", "XII",
  "XIII", "XIV", "XV", "XVI", "XVII", "XVIII", "XIX", "XX", "XXI", "XXII", "XXIII", "XXIV"];
// Song files sometimes hold a misread chord name here ("F#69"). Only print a key.
const KEY = /^[A-G](?:#|b|♯|♭)?(?:\s*(?:m|min|minor|maj|major))?$/;

// Smallest and largest lyric size, in px. Below the smallest, a line of bars
// is broken in half rather than shrunk further.
// One exceptionally long name or word is wrapped on its own, so it does not
// push every other line of the chart down to one bar.
const LONGEST_SLOT_EM = 30;
const SCREEN = { min: 12.5, max: 17, narrow: 15 };
const PRINT = { min: 10.5, max: 15, narrow: 12 };

function escapeHtml(value) {
  return String(value).replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// The fork hands back sanitized HTML text; undo that so it is escaped once.
function decodeHtml(value) {
  const names = { lt: "<", gt: ">", quot: '"', "#39": "'", nbsp: "\u00a0", amp: "&" };
  return String(value ?? "").replace(/&(lt|gt|quot|#39|nbsp|amp);/g, (_, name) => names[name]);
}

// ---------------------------------------------------------------- diagrams

function fretWindow(frets) {
  const pressed = frets.filter((fret) => fret > 0);
  const lowest = pressed.length ? Math.min(...pressed) : 1;
  const highest = pressed.length ? Math.max(...pressed) : 1;
  return highest <= 4 ? { start: 1, rows: 4 }
    : { start: lowest, rows: Math.max(4, highest - lowest + 1) };
}

function spokenShape(name, frets) {
  const strings = frets.map((fret) => fret === null ? "muted" : fret === 0 ? "open" : fret);
  return `${name}: ${strings.join(", ")}, low string to high`;
}

function diagram(name, frets, rows) {
  const { start } = fretWindow(frets);
  const left = 13, top = 11, dx = 7, dy = 9;
  const right = left + dx * (NUM_STRINGS - 1);
  const bottom = top + dy * rows;
  const x = (string) => left + dx * string;
  const y = (fret) => top + dy * (fret - start + 0.5);
  const parts = [];
  for (let row = 0; row <= rows; row++) {
    parts.push(`<path class="cc-grid" d="M${left} ${top + dy * row}H${right}"/>`);
  }
  for (let string = 0; string < NUM_STRINGS; string++) {
    parts.push(`<path class="cc-grid" d="M${x(string)} ${top}V${bottom}"/>`);
  }
  if (start === 1) {
    parts.push(`<path class="cc-nut" d="M${left - 0.4} ${top - 0.6}H${right + 0.4}"/>`);
  } else {
    parts.push(`<text class="cc-position" x="${left - 5}" y="${top + dy * 0.5 + 2.6}" ` +
      `text-anchor="end">${ROMAN[start]}</text>`);
  }
  // Join a repeated lowest fret only when a finger could lie across it: an
  // open string in between rules that out.
  const barred = frets.flatMap((fret, string) => fret === start ? [string] : []);
  if (barred.length > 1 && !frets.slice(barred[0], barred.at(-1)).includes(0)) {
    parts.push(`<path class="cc-barre" d="M${x(barred[0])} ${y(start)}H${x(barred.at(-1))}"/>`);
  }
  frets.forEach((fret, string) => {
    const cx = x(string);
    if (fret === null) {
      parts.push(`<path class="cc-mute" d="M${cx - 1.9} 3.6l3.8 3.8m0-3.8l-3.8 3.8"/>`);
    } else if (fret === 0) {
      parts.push(`<circle class="cc-open" cx="${cx}" cy="5.5" r="2.1"/>`);
    } else {
      parts.push(`<circle class="cc-dot" cx="${cx}" cy="${y(fret)}" r="2.9"/>`);
    }
  });
  return `<svg class="cmChordDiagram" viewBox="0 0 52 ${bottom + 2}" role="img" ` +
    `aria-label="${escapeHtml(spokenShape(name, frets))}">${parts.join("")}</svg>`;
}

/** Height of an inline diagram and the gap below it. */
function diagramHeight(rows) {
  return ((13 + 9 * rows) * INLINE_DIAGRAM_PX / 52 + 3).toFixed(1);
}

function isShape(frets) {
  return Array.isArray(frets) && frets.length === NUM_STRINGS;
}

/** Every distinct shape the chart plays, grouped by the name printed over it. */
function collectShapes(systems) {
  const groups = new Map();
  for (const system of systems) {
    for (const slot of system.bars.flatMap((bar) => bar.slots)) {
      if (!slot.frets) continue;
      if (!groups.has(slot.name)) groups.set(slot.name, new Map());
      groups.get(slot.name).set(slot.frets.join(","), slot.frets);
    }
  }
  return [...groups].map(([name, shapes]) => ({ name, shapes: [...shapes.values()] }))
    .sort((a, b) => a.name.localeCompare(b.name, "en", { numeric: true }) ||
      (a.name < b.name ? -1 : 1));
}

function dictionaryHtml(groups, rows) {
  if (!groups.length) return "";
  const items = groups.map(({ name, shapes }) =>
    `<div class="cc-shape${shapes.length > 1 ? " cc-shape--several" : ""}" ` +
    `style="--shapes:${shapes.length}"><h3>${escapeHtml(name)}</h3><div class="cc-shape-set">` +
    shapes.map((frets) => diagram(name, frets, rows)).join("") + "</div></div>").join("");
  return '<section class="cmChordDictionary"><h2>Chord shapes</h2>' +
    `<div class="cc-shapes">${items}</div></section>`;
}

// ------------------------------------------------------------------- music

/** Split a lyric line at the fork's own chord anchors. */
function lyricPieces(model, slotCount) {
  const { lyrics, chordPositions: positions } = model;
  if (!positions.length) return { whole: decodeHtml(lyrics).trim(), pickup: "", pieces: [] };
  const raw = positions.map((position, index) => decodeHtml(lyrics.slice(position,
    index + 1 < slotCount ? positions[index + 1] : undefined))).slice(0, slotCount);
  const pieces = raw.map((text, index) => ({
    text: text.trim().replace(/\s+/g, " "),
    // The next anchor falls inside this word.
    continues: /\S$/.test(text) && /^\S/.test(raw[index + 1] ?? ""),
  }));
  return { whole: "", pickup: decodeHtml(lyrics.slice(0, positions[0])).trim(), pieces };
}

/** Note where words belong before the fork pads its lines with spaces. */
function captureLyrics(lines) {
  lines.forEach((line, index) => {
    const next = lines[index + 1];
    if (line.type !== "chord" || next?.type !== "lyric") return;
    const count = line.model.allBars.reduce((sum, bar) => sum + bar.allChords.length, 0);
    line.chartLyrics = lyricPieces(next.model, count);
    next.isChartPaired = true;
  });
}

/** Fingerings a `chord` line gives for a name, when they all agree. */
function definedShapes(lines) {
  const defined = new Map();
  for (const { type, model } of lines) {
    if (type !== "chordDefinition" || !isShape(model.frets)) continue;
    const known = defined.get(model.chordName);
    defined.set(model.chordName,
      known === undefined || String(known) === String(model.frets) ? model.frets : null);
  }
  return defined;
}

function readSystem(line, defined) {
  const lyrics = line.chartLyrics || { whole: "", pickup: "", pieces: [] };
  const pieces = [...lyrics.pieces];
  const bars = line.model.allBars.map((bar) => ({
    timeSignature: bar.shouldPrintBarTimeSignature ? bar.timeSignature.string : "",
    slots: bar.allChords.map((chord) => {
      const name = decodeHtml(chord.symbol);
      const frets = chord.inlineVoicing || defined.get(chord.model?.input?.symbol);
      return {
        name,
        // "%" means keep playing, so it has no shape of its own to show.
        frets: name !== "%" && isShape(frets) ? frets : null,
        beats: chord.duration || 1,
        dots: bar.shouldPrintChordsDuration && !chord.isInSubBeatGroup
          ? ".".repeat(chord.duration) : "",
        opens: Boolean(chord.isFirstOfSubBeat),
        closes: Boolean(chord.isLastOfSubBeat),
        ...(pieces.shift() || { text: "", continues: false }),
      };
    }),
  }));
  return { kind: "system", bars, whole: lyrics.whole, pickup: lyrics.pickup };
}

function slotHtml(slot, { rows, inline, shaped, sung, endsBar }) {
  const repeat = slot.name === "%" ? " cc-repeat" : "";
  // Line up chords without a diagram with the ones that have one above them.
  const lowered = inline && !slot.frets && shaped ? " cc-slot--lowered" : "";
  return `<span class="cc-slot${lowered}" style="--beats:${slot.beats}">` +
    (inline && slot.frets ? diagram(slot.name, slot.frets, rows) : "") +
    '<span class="cc-chord">' +
    (slot.opens ? '<span class="cmSubBeatGroupOpener">[</span>' : "") +
    `<span class="cmChordSymbol${repeat}">${escapeHtml(slot.name)}` +
    (slot.dots ? `<span class="cmChordDuration">${slot.dots}</span>` : "") + "</span>" +
    (slot.closes ? '<span class="cmSubBeatGroupCloser">]</span>' : "") + " </span>" +
    (sung ? `<span class="cc-lyric${slot.continues ? " cc-lyric--continues" : ""}` +
      `${slot.continues && endsBar ? " cc-lyric--across" : ""}">` +
      `<span>${escapeHtml(slot.text)}${slot.continues ? "" : " "}</span></span>` : "") +
    "</span>";
}

const BAR_LINE = '<span class="cmBarSeparator">|</span>';

function systemHtml(system, options, layouts) {
  const { bars, whole, pickup } = system;
  const sung = bars.some((bar) => bar.slots.some((slot) => slot.text));
  const shaped = bars.some((bar) => bar.slots.some((slot) => slot.frets));
  const cells = bars.map((bar, index) => {
    const breaks = index === 0 ? "" : layouts.filter((size) => index % size === 0)
      .map((size) => `<i class="cc-break cc-break--${size}"></i>`).join("");
    const long = bar.slots.some((slot) => slotEm(slot) > LONGEST_SLOT_EM);
    return `${breaks}<span class="cc-bar${long ? " cc-bar--long" : ""}">${index === 0 ? BAR_LINE : ""}` +
      (bar.timeSignature
        ? `<span class="cmTimeSignature">${escapeHtml(bar.timeSignature)} </span>` : "") +
      bar.slots.map((slot, place) => slotHtml(slot,
        { ...options, shaped, sung, endsBar: place === bar.slots.length - 1 })).join("") +
      `${BAR_LINE}</span>`;
  }).join("");
  // Keep a short last line at the same bar width as the lines above it.
  const spare = layouts.map((size) => `--spare-${size}:${(size - bars.length % size) % size}`);
  return `<div class="cc-system${sung ? " cc-system--sung" : ""}">` +
    (pickup ? `<span class="cmLyricLine cc-pickup">${escapeHtml(pickup)}</span>` : "") +
    `<div class="cmChordLine">${cells}<i class="cc-spare" style="${spare.join(";")}"></i></div>` +
    (whole ? `<span class="cmLyricLine">${escapeHtml(whole)}</span>` : "") + "</div>";
}

// ------------------------------------------------------------- line widths

// Rough text width in em. It only picks a type size and where to break; real
// text is still measured by the browser.
function textEm(text, scale) {
  let width = 0;
  for (const char of text) {
    if (char > "\u024f" && !/[\u0300-\u036f\u2010-\u203a♭♯]/.test(char)) {
      width += 1.05;
      continue;
    }
    width += /[iljtfrI.,;:'’!|()\[\]\s-]/.test(char) ? 0.33
      : /[mwMWOQ%°Ø]/.test(char) ? 0.86 : /[A-Z0-9#+]/.test(char) ? 0.68 : 0.55;
  }
  return width * scale;
}

function slotEm(slot) {
  const brackets = (slot.opens ? 0.4 : 0) + (slot.closes ? 0.4 : 0);
  return Math.max(textEm(slot.name + slot.dots, 1.12) + brackets + 0.55,
    textEm(slot.text, 1) + 0.4);
}

function barWidth(bar, inline) {
  const width = { em: 0.6 + (bar.timeSignature ? 2 : 0), px: 0 };
  for (const slot of bar.slots) {
    const em = Math.min(LONGEST_SLOT_EM, slotEm(slot));
    if (inline && slot.frets && em * SCREEN.min < INLINE_DIAGRAM_PX + 6) {
      width.px += INLINE_DIAGRAM_PX + 6;
    } else {
      width.em += em;
    }
  }
  return width;
}

/** Widest run of `size` bars that has to share one printed line. */
function widestRow(systems, size, inline) {
  let widest = { em: 1, px: 0 };
  const length = ({ em, px }) => em * SCREEN.min + px;
  for (const { bars } of systems) {
    for (let start = 0; start < bars.length; start += size) {
      const row = bars.slice(start, start + size).map((bar) => barWidth(bar, inline))
        .reduce((sum, bar) => ({ em: sum.em + bar.em, px: sum.px + bar.px }), { em: 0, px: 0 });
      if (length(row) > length(widest)) widest = row;
    }
  }
  return widest;
}

/** Bars per printed line to try, widest first: 8, 4, 2 or 6, 3, 2. */
function rowLayouts(systems) {
  const longest = Math.max(0, ...systems.map((system) => system.bars.length));
  if (longest < 2) return [];
  const layouts = [longest];
  while (layouts.at(-1) > 2) layouts.push(Math.ceil(layouts.at(-1) / 2));
  return layouts;
}

function layoutCss(id, systems, layouts, inline) {
  const rules = (size, { min, max }) => {
    const { em, px } = widestRow(systems, size, inline);
    const from = Math.ceil(em * min + px);
    return `@container chart (min-width:${from}px){` +
      `#${id}{--size:clamp(${min}px,calc((100cqw - ${px}px) / ${em.toFixed(2)}),${max}px);` +
      "--basis:0px;--bar-min:fit-content;--slot-basis:0px;--slot-min:fit-content;--wrap:nowrap}" +
      `#${id} .cc-bar::before{display:none}` +
      layouts.map((other) =>
        `#${id} .cc-break--${other}{display:${other === size ? "block" : "none"}}` +
        `#${id} .cc-break--${other}+.cc-bar::before{display:${other === size ? "block" : "none"}}`)
        .join("") +
      `#${id} .cc-spare{flex-grow:var(--spare-${size})}}`;
  };
  const sheet = (media, sizes) => `@media ${media}{#${id}{--size:${sizes.narrow}px}` +
    [...layouts].reverse().map((size) => rules(size, sizes)).join("") + "}";
  return sheet("screen", SCREEN) + sheet("print", PRINT);
}

// -------------------------------------------------------------------- page

// Older forks do not know `composer` lines and pass them on as lyrics.
function creditIn(line) {
  if (line.type !== "composerDeclaration" && line.type !== "lyric") return "";
  return /^composer:?\s+(.+)$/i.exec(decodeHtml(line.string))?.[1].trim() || "";
}

function songDetails(metadata, lines) {
  const composers = [metadata?.composers ?? []].flat()
    .filter((name) => typeof name === "string" && name.trim()).map((name) => name.trim());
  let key = typeof metadata?.key === "string" ? metadata.key.trim() : "";
  if (!metadata) {
    for (const line of lines) {
      if (line.type === "chord") break;
      if (line.type === "keyDeclaration") key = decodeHtml(line.symbol || line.model.string);
      if (creditIn(line)) composers.push(creditIn(line));
    }
  }
  return {
    title: typeof metadata?.title === "string" ? metadata.title.trim() : "",
    composers: composers.join(", "),
    key: KEY.test(key) ? key : "",
  };
}

function headerHtml({ title, composers, key }) {
  if (!title && !composers && !key) return "";
  return '<header class="cc-header"><div>' +
    (title ? `<h1>${escapeHtml(title)}</h1>` : "") +
    (composers ? `<p class="cc-composers">${escapeHtml(composers)}</p>` : "") + "</div> " +
    (key ? `<p class="cc-key"><span>Key</span> <b>${escapeHtml(key)}</b></p>` : "") + "</header>";
}

/**
 * Divide the lines between songs using how many chord lines each one has.
 * Returns null when the counts are missing or do not match the parsed chart.
 */
function splitSongs(lines, metadata) {
  if (metadata.length <= 1) return [lines];
  const chordLines = lines.filter((line) => line.type === "chord").length;
  const counts = metadata.map((song) => song.systems);
  if (!counts.every((count) => Number.isInteger(count) && count >= 0) ||
      counts.reduce((sum, count) => sum + count, 0) !== chordLines) {
    return null;
  }
  const songs = counts.map(() => []);
  let song = 0;
  let seen = 0;
  for (const line of lines) {
    // A song without music has nothing to place, so step past it as well.
    while (song < counts.length - 1 && seen === counts[song] &&
        (line.type === "emptyLine" || line.type === "chord")) {
      song += 1;
      seen = 0;
      if (counts[song] > 0) break;
    }
    songs[song].push(line);
    if (line.type === "chord") seen += 1;
  }
  return songs;
}

/**
 * The fork numbers a label that comes back ("A 1", "A 2") across the whole
 * file. Number it within its own song instead.
 */
function sectionNames(lines) {
  const labels = lines.filter((line) => line.type === "sectionLabel");
  const places = new Map();
  for (const line of labels) {
    const seen = places.get(line.model.label) || new Set();
    places.set(line.model.label, seen.add(line.indexWithoutMultiply));
  }
  return new Map(labels.map((line) => {
    const { label, rendered } = line.model;
    const suffix = ` ${line.indexWithoutMultiply}`;
    const numbered = rendered.label.length > label.length && rendered.label.endsWith(suffix);
    const name = numbered ? rendered.label.slice(0, -suffix.length) : rendered.label;
    const seen = [...places.get(label)];
    return [line, decodeHtml(numbered && seen.length > 1
      ? `${name} ${seen.indexOf(line.indexWithoutMultiply) + 1}` : name)];
  }));
}

function readBlocks(lines, defined) {
  const blocks = [];
  const names = sectionNames(lines);
  let started = false;
  for (const line of lines) {
    if (line.type === "chord") {
      blocks.push(readSystem(line, defined));
      started = true;
    } else if (line.type === "sectionLabel") {
      blocks.push({ kind: "label", text: names.get(line),
        multiplier: line.model.rendered.multiplier || "" });
    } else if (line.type === "lyric" && !line.isChartPaired && (started || !creditIn(line))) {
      blocks.push({ kind: "text", text: decodeHtml(line.model.lyrics).trim() });
    } else if (line.type === "timeSignature") {
      blocks.push({ kind: "time", text: decodeHtml(line.string) });
    } else if (line.type === "keyDeclaration" && started) {
      blocks.push({ kind: "key", text: decodeHtml(line.symbol || line.model.string) });
    }
  }
  return blocks;
}

function blockHtml(block, options, layouts) {
  switch (block.kind) {
    case "system": return systemHtml(block, options, layouts);
    case "label": return `<h2 class="cc-section"><span class="cmSectionLabel">` +
      `${escapeHtml(block.text)}${block.multiplier
        ? ` <span class="cmSectionMultiplier">${escapeHtml(block.multiplier)}</span>` : ""}` +
      "</span></h2>";
    case "time": return `<p class="cc-note cmTimeSignature">${escapeHtml(block.text)}</p>`;
    case "key": return `<p class="cc-note cmKeyDeclaration">Key ${escapeHtml(block.text)}</p>`;
    default: return block.text ? `<p class="cmLyricLine">${escapeHtml(block.text)}</p>` : "";
  }
}

function songHtml(lines, details, index, diagrams) {
  const blocks = readBlocks(lines, definedShapes(lines));
  const systems = blocks.filter((block) => block.kind === "system");
  const layouts = rowLayouts(systems);
  const groups = collectShapes(systems);
  const rows = Math.max(4, ...groups.flatMap(({ shapes }) =>
    shapes.map((frets) => fretWindow(frets).rows)));
  const inline = diagrams !== "dictionary";
  const id = `chart-${index + 1}`;
  return {
    css: layoutCss(id, systems, layouts, inline),
    html: `<article class="cc-song">${headerHtml(details)}` +
      (diagrams === "inline" ? "" : dictionaryHtml(groups, rows)) +
      `<div class="cmSong" id="${id}" style="--shape-height:${diagramHeight(rows)}px">` +
      blocks.map((block) => blockHtml(block, { rows, inline }, layouts)).join("") +
      "</div></article>",
  };
}

// Any text is safe in a CSS string once every unusual character is a code.
function cssString(value) {
  return `"${value.replace(/[^A-Za-z0-9 ]/gu,
    (char) => `\\${char.codePointAt(0).toString(16)} `)}"`;
}

/**
 * @param {Object[]} lines - the fork's rendered line models
 * @param {Object} options
 * @param {Object[]} options.metadata - {title, composers, key, systems} per song
 * @param {("dictionary"|"inline"|"both")} options.diagrams
 * @param {string} options.css - contents of chord_chart.css
 */
function renderPage(lines, { metadata = [], diagrams = "inline", css = "" }) {
  const split = splitSongs(lines, metadata);
  const parts = split || [lines];
  const details = parts.map((part, index) => songDetails(split ? metadata[index] : {}, part));
  const songs = parts.map((part, index) => songHtml(part, details[index], index, diagrams));
  // Without a reliable boundary, name every song once instead of guessing.
  const contents = split ? "" : metadata.map((song) => headerHtml(songDetails(song, []))).join("");
  const title = split ? details.map((song) => song.title).filter(Boolean).join(", ") : "";
  // The footer has one line, shared with the page number.
  const letters = [...title];
  const short = letters.length > 60 ? `${letters.slice(0, 59).join("").trimEnd()}…` : title;
  const footer = title && details.length === 1
    ? `@page{@bottom-left{content:${cssString(short)}}}` : "";
  return '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    `<title>${escapeHtml(title || "Chord chart")}</title>` +
    `<style>${css}${footer}${songs.map((song) => song.css).join("")}</style></head>` +
    `<body><main class="cmTheme-print">${contents}${songs.map((song) => song.html).join("")}` +
    "</main></body></html>";
}

module.exports = { captureLyrics, renderPage };
