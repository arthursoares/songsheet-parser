// Read-only chord diagrams from a comma voicing.
// window.ChordDiagram.svg("6,x,5,6,6,x") -> a small vertical <svg> string:
// low E on the left; x/o markers on top; starting-fret number at the side.
// svg(voicing, { orientation: "horizontal", compareTo }) -> the way the books
// print it: high e on top, nut on the left, frets running right. Strings that
// differ from compareTo are banded, named in bold, and show the other dot hollow.

(function () {
  const STR = 6, ROWS = 5;          // strings, visible fret rows
  const SX = 9, SY = 10;            // string + fret spacing (px)
  const LPAD = 13, TPAD = 11, RPAD = 4, BPAD = 2;
  const W = LPAD + (STR - 1) * SX + RPAD;
  const H = TPAD + ROWS * SY + BPAD;
  const LINE = "var(--diagram-line,#8a93a3)", DOT = "var(--accent,#6ea8fe)", MARK = "var(--diagram-mark,#c7ccd6)";

  function parse(voicing) {
    return String(voicing).split(",").map((t) => {
      t = t.trim();
      return t === "x" || t === "X" ? "x" : parseInt(t, 10);
    });
  }

  function windowStart(v) {
    const fretted = v.filter((f) => f !== "x" && f > 0);
    if (!fretted.length) return 1;
    const lo = Math.min(...fretted), hi = Math.max(...fretted);
    return hi <= ROWS ? 1 : lo; // show open position when it fits, else start at lowest
  }

  const NAMES = ["E", "A", "D", "G", "B", "e"];
  const LONG_NAMES = ["low E", "A", "D", "G", "B", "high e"];

  const valid = (v) => v.length === STR && v.every((f) => f === "x" || (Number.isInteger(f) && f >= 0));
  const say = (f) => f === "x" ? "muted" : f === 0 ? "open" : `fret ${f}`;

  // Strings on which two voicings disagree, low E first. Null when either
  // side is missing or malformed: "unknown" must not look like "identical".
  function differences(voicing, compareTo) {
    if (!voicing || !compareTo) return null;
    const a = parse(voicing), b = parse(compareTo);
    if (!valid(a) || !valid(b)) return null;
    return a.flatMap((f, i) => f === b[i] ? []
      : [{ index: i, string: LONG_NAMES[i], value: f, other: b[i], text: `${LONG_NAMES[i]}: ${say(b[i])} → ${say(f)}` }]);
  }

  function horizontal(voicing, compareTo) {
    const v = parse(voicing);
    if (!valid(v)) return "";
    const diffs = differences(voicing, compareTo) || [];
    const other = compareTo ? parse(compareTo) : [];
    const changed = new Set(diffs.map((d) => d.index));
    // Both diagrams of a pair share one fret window, so equal frets line up.
    const start = windowStart(diffs.length ? [...v, ...other] : v);
    const FW = 30, SH = 17, L = 46, T = 12, R = 14;
    const end = L + ROWS * FW, bottom = T + (STR - 1) * SH;
    const width = end + R, height = bottom + 26;
    const y = (i) => T + (STR - 1 - i) * SH; // high e on top, as printed
    const x = (fret) => L + (fret - start + 0.6) * FW;
    const shown = (f) => f !== "x" && f >= start && f < start + ROWS;
    const mono = 'font-family="ui-monospace,monospace"';
    const parts = [];
    const place = (f, i, hollow) => {
      const color = changed.has(i) ? "var(--diagram-diff,#ff817a)" : DOT;
      const paint = hollow ? `fill="none" stroke="${color}" stroke-width="1.5" stroke-dasharray="2.5 2"` : `fill="${color}"`;
      if (f === "x" || f === 0) {
        if (hollow) return;
        const mark = changed.has(i) ? color : MARK;
        parts.push(f === "x"
          ? `<text x="${L - 13}" y="${y(i) + 4}" fill="${mark}" font-size="13" text-anchor="middle" ${mono}>×</text>`
          : `<circle cx="${L - 13}" cy="${y(i)}" r="4" fill="none" stroke="${mark}" stroke-width="1.5"/>`);
      } else if (shown(f)) {
        parts.push(`<circle ${hollow ? 'class="cdia-other" ' : ""}cx="${x(f)}" cy="${y(i)}" r="${hollow ? 6 : 6.5}" ${paint}/>`);
      } else if (!hollow) {
        parts.push(`<text class="cdia-overflow" x="${end + 3}" y="${y(i) + 4}" fill="${color}" font-size="11" ${mono}><title>Fret ${f} (beyond visible window)</title>${f}</text>`);
      }
    };
    for (const i of changed)
      parts.push(`<rect class="cdia-diff" x="0" y="${y(i) - SH / 2 + 1}" width="${width}" height="${SH - 2}" rx="4" fill="var(--diagram-diff-bg,#4a2422)"/>`);
    for (let r = 0; r <= ROWS; r++)
      parts.push(`<line x1="${L + r * FW}" y1="${T}" x2="${L + r * FW}" y2="${bottom}" stroke="${LINE}" stroke-width="${r === 0 && start === 1 ? 4 : 1}"/>`);
    v.forEach((f, i) => {
      parts.push(`<line x1="${L}" y1="${y(i)}" x2="${end}" y2="${y(i)}" stroke="${LINE}" stroke-width="${f === "x" ? 0.75 : 1.5}"${f === "x" ? ' stroke-dasharray="3 3"' : ""}/>`);
      parts.push(`<text x="10" y="${y(i) + 4}" fill="${changed.has(i) ? "var(--diagram-diff,#ff817a)" : MARK}" font-size="11"${changed.has(i) ? ' font-weight="700"' : ""} text-anchor="middle" ${mono}>${NAMES[i]}</text>`);
    });
    v.forEach((f, i) => {
      if (changed.has(i)) place(other[i], i, true);
      place(f, i, false);
    });
    for (let r = 0; r < ROWS; r++)
      parts.push(`<text x="${L + (r + 0.6) * FW}" y="${bottom + 20}" fill="${MARK}" font-size="10" text-anchor="middle" ${mono}>${start + r}</text>`);
    const label = `Fingering ${voicing}, low E to high e.` +
      (diffs.length ? ` Differs on ${diffs.map((d) => d.text).join("; ")}.` : "");
    return `<svg class="cdia cdia-horizontal" role="img" aria-label="${label}" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" xmlns="http://www.w3.org/2000/svg">${parts.join("")}</svg>`;
  }

  function svg(voicing, { orientation = "vertical", compareTo = "" } = {}) {
    if (!voicing) return "";
    if (orientation === "horizontal") return horizontal(voicing, compareTo);
    const v = parse(voicing);
    if (v.length !== STR) return "";
    const start = windowStart(v);
    const overflow = v.some((f) => f > 0 && f >= start + ROWS);
    const height = H + (overflow ? 10 : 0);
    const x = (i) => LPAD + i * SX;
    const y = (row) => TPAD + row * SY;
    const parts = [];

    // strings (vertical) + frets (horizontal)
    for (let i = 0; i < STR; i++)
      parts.push(`<line x1="${x(i)}" y1="${TPAD}" x2="${x(i)}" y2="${TPAD + ROWS * SY}" stroke="${LINE}" stroke-width="1"/>`);
    for (let r = 0; r <= ROWS; r++) {
      const sw = (r === 0 && start === 1) ? 2.5 : 1; // nut
      parts.push(`<line x1="${x(0)}" y1="${y(r)}" x2="${x(STR - 1)}" y2="${y(r)}" stroke="${LINE}" stroke-width="${sw}"/>`);
    }
    // starting fret number (when not open position)
    if (start > 1)
      parts.push(`<text x="${LPAD - 4}" y="${y(0) + SY - 2}" fill="${MARK}" font-size="8" text-anchor="end" font-family="ui-monospace,monospace">${start}</text>`);

    // markers + dots per string
    v.forEach((f, i) => {
      if (f === "x") {
        parts.push(`<text x="${x(i)}" y="${TPAD - 3}" fill="${MARK}" font-size="8" text-anchor="middle" font-family="ui-monospace,monospace">×</text>`);
      } else if (f === 0) {
        parts.push(`<circle cx="${x(i)}" cy="${TPAD - 5}" r="2.5" fill="none" stroke="${MARK}" stroke-width="1"/>`);
      } else {
        const row = f - start;
        if (row >= 0 && row < ROWS)
          parts.push(`<circle cx="${x(i)}" cy="${y(row) + SY / 2}" r="3" fill="${DOT}"/>`);
        else if (row >= ROWS)
          parts.push(`<text class="cdia-overflow" x="${x(i)}" y="${H + 7}" fill="${DOT}" font-size="8" text-anchor="middle" font-family="ui-monospace,monospace"><title>Fret ${f} (below visible window)</title>+</text>`);
      }
    });

    return `<svg class="cdia" width="${W}" height="${height}" viewBox="0 0 ${W} ${height}" xmlns="http://www.w3.org/2000/svg">${parts.join("")}</svg>`;
  }

  const api = { svg, differences };
  if (typeof window !== "undefined") window.ChordDiagram = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})();
