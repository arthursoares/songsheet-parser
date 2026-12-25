#!/usr/bin/env python3
"""Render a songsheet document in the manner of a classic printed Brazilian songbook.

One house style: a hairline rule, a heavy slab title, balanced rows of guitar
diagrams, then chords and lyrics set as continuous full-width text. Every bar sits
between ``/`` dividers. ``%`` repeats the previous chord, not the whole bar, and songs
that use it say so in a small legend. Every chord carries ``data-bar``.
Four bounded percentages (see ``LAYOUT_LIMITS``) adjust its size and spacing.

Pure functions: document dict -> HTML string. No file or network I/O.
"""

import html as _html
import re
import sys

import chordmark_render
from render_target import _iter_entries, _parse_voicing, _roman, nice_name

MAX_DIAGRAMS_PER_ROW = 7
MIN_FRETS = 4
# Marks for the 2nd, 3rd, ... shape of one chord name (the first stays unmarked).
VARIANT_MARKS = "*†‡§¶"
# Accepted percentages for each layout setting. 100 is the original look.
LAYOUT_LIMITS = {
    "font": (80, 130),
    "spacing": (70, 160),
    "diagramsize": (75, 125),
    "margins": (50, 150),
}
LAYOUT_DEFAULT = 100
# Most bars a row may be asked to hold ("classicbars"); 0 lets rows fill the page.
MAX_BARS_PER_ROW = 16
# Printed page, in mm. The stylesheet draws diagrams at DIAGRAM_MM too.
PAGE_WIDTH_MM = 210
PAGE_MARGINS_MM = (13, 14, 15)  # top, sides, bottom
DIAGRAM_MM = 22.5

_CSS = """
* { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; text-size-adjust: 100%; }
body { margin: 0; background: #fff; color: #000; font-size: 17px;
  font-family: "Century Schoolbook", "New Century Schoolbook", C059, "TeX Gyre Schola",
    Charter, "Bitstream Charter", "Noto Serif", "Times New Roman", serif;
  -webkit-font-smoothing: antialiased; }
.song { max-width: 880px; margin: 0 auto;
  padding: calc(30px * var(--margins)) calc(40px * var(--margins)) calc(64px * var(--margins)); }
.song + .song { break-before: page; }
.rule { height: 0; margin: 0; border: 0; border-top: 1px solid #000; }
h1 { margin: 1.05em 0 0; text-align: center; text-wrap: balance; overflow-wrap: anywhere;
  font-family: Superclarendon, Clarendon, "Clarendon LT Std", Rockwell, "Roboto Slab",
    "Bookman Old Style", "URW Bookman", "Century Schoolbook", C059, serif;
  font-size: 2.55em; font-weight: 900; line-height: 1.12; letter-spacing: -.012em; }
.composer { margin: .8em 0 0; text-align: center; text-transform: uppercase;
  text-wrap: balance; font-size: .76em; line-height: 1.4; letter-spacing: .07em; }
.diagrams { margin: 2.7em 0 0; }
.drow { display: flex; justify-content: center; align-items: flex-end;
  margin: 0 0 1.35em; break-inside: avoid; }
.shape { flex: 0 0 var(--cell); min-width: 0; margin: 0; text-align: center; break-inside: avoid; }
.shape figcaption { padding: 0 .15em .1em; font-weight: 700;
  font-size: calc(.92em * var(--diagram));  line-height: 1.15; overflow-wrap: anywhere; }
.shape figcaption.long { font-size: calc(.72em * var(--diagram)); }
.shape svg { display: block; width: calc(92px * var(--diagram)); max-width: 100%;
  height: auto; margin: 0 auto; }
.shape line { stroke: #000; stroke-width: .75; }
.shape .nut { stroke-width: 1.9; }
.shape .open { fill: none; stroke: #000; stroke-width: .75; }
.shape .mute { stroke-width: .7; }
.shape .fret { font-size: 9.5px; }
.missing, .empty { margin: 0 0 1.35em; text-align: center; font-style: italic; font-size: .82em; }
.music { margin: calc(1.5em / var(--font)) 0 0; font-size: calc(1em * var(--font)); }
.legend { margin: 0 0 .7em; font-size: .74em; font-style: italic; line-height: 1.3;
  break-after: avoid; }
.label { margin: calc(1.1em * var(--spacing)) 0 calc(.4em * var(--spacing)); font-size: .86em; font-weight: 400; font-style: italic;
  line-height: 1.3; break-after: avoid; overflow-wrap: anywhere; }
.flow { --slash: 1.15em; margin: 0; padding-left: var(--slash); text-align: left;
  orphans: 2; widows: 2; }
/* Dividers live in the chord line only, so lyrics run on beneath them and every chord
   stays directly above its syllable. Each bar has a divider at both ends and overlaps the bar before it by exactly one
   divider. Neighbours therefore share a single slash, while a row break leaves one
   at the end of the row and one at the start of the next. A bar moves to the next
   row whole, and only breaks inside when it is wider than the page itself. */
.bar { display: inline-block; max-width: calc(100% + var(--slash));
  margin-left: calc(-1 * var(--slash)); vertical-align: top; }
/* Holds a divider to the chord beside it, so neither is ever left alone. */
.hold { display: inline-flex; align-items: flex-start; max-width: 100%; vertical-align: top; }
.hold > .unit { min-width: 0; }
.slash { flex: none; width: var(--slash); }
.lane { display: flex; }
.lane > .ch { min-width: 0; }
.lane > .slash { margin-left: auto; }
.slash > .ch { display: block; padding: 0; text-align: center; font-style: italic; }
/* White paper behind the twin hides the slash it lands on, so none prints twice as bold. */
.slash.again > .ch { background: #fff; -webkit-print-color-adjust: exact;
  print-color-adjust: exact; }
.slash.again > .ch::before { content: "/"; content: "/" / ""; }
/* A word may carry several chords and stays in one piece where it can. The gap below each line
   changes by a share of the text size, so it is noticeable but never closes up. */
.word { display: inline-block; max-width: 100%; vertical-align: top; }
.unit { display: inline-flex; flex-direction: column; max-width: 100%; vertical-align: top;
  margin-bottom: calc(.34em + .8em * (var(--spacing) - 1)); break-inside: avoid; }
.ch { min-height: 1.14em; padding-right: .42em; font-weight: 700; font-size: 1.02em;
  line-height: 1.14; overflow-wrap: anywhere; }
.ch.solo { padding-right: .8em; }
.ch:empty, .ch.last { padding-right: 0; }
/* Gives an empty slot the same line box as a chord, keeping the lyrics level. */
.ch:empty::before { content: "\\200B"; }
.ch sup, .shape sup { font-size: .72em; line-height: 0; vertical-align: .32em; }
.ly { display: flex; min-height: 1.16em; line-height: 1.16; }
.ly > span { min-width: 0; overflow-wrap: anywhere; }
.end > .ly:not(.join) { padding-right: .27em; }
/* A sung word held across chords: one thin line from the end of a syllable to the
   start of the next, through any chords or dividers between them. */
.join::after { content: ""; flex: 1 1 0; height: 0; margin-top: .68em;
  border-top: max(.055em, .7px) solid #000; }
/* Always leave a little of it at a divider, where the word may continue on a new row. */
.end > .join::after { min-width: .5em; }
.instrumental .ly { display: none; }
.instrumental .unit { margin-bottom: calc(.55em + .8em * (var(--spacing) - 1)); }
.blank { width: 2.2em; }
@media screen and (max-width: 640px) {
  body { font-size: 16px; }
  .song { padding: calc(18px * var(--margins)) calc(18px * var(--margins))
    calc(44px * var(--margins)); }
  h1 { font-size: 1.95em; }
  .diagrams { display: flex; flex-wrap: wrap; justify-content: center; align-items: flex-end;
    row-gap: 1.2em; margin: 2em 0 0; }
  .drow { display: contents; }
  .shape { flex-basis: calc(25% * var(--diagram)); }
  .missing { flex: 0 0 100%; margin: 0; }
}
@media print {
  body { font-size: 11.6pt; }
  .song { max-width: none; padding: 0; }
  .shape svg { width: calc(22.5mm * var(--diagram)); }
}
"""


def _whole_number(value, low, high, default):
    """An int or digit string within bounds, or the default."""
    if isinstance(value, str) and re.fullmatch(r"[0-9]{1,3}", value):
        value = int(value)
    return value if type(value) is int and low <= value <= high else default


def _layout_values(layout):
    """Every setting as a safe integer; anything unusable becomes its default."""
    given = layout if isinstance(layout, dict) else {}
    values = {
        key: _whole_number(given.get(key), low, high, LAYOUT_DEFAULT)
        for key, (low, high) in LAYOUT_LIMITS.items()
    }
    values["classicbars"] = _whole_number(given.get("classicbars"), 1, MAX_BARS_PER_ROW, 0)
    return values


def _diagrams_per_row(values):
    """Seven to a row, or six when larger diagrams would not fit across the page."""
    room = PAGE_WIDTH_MM - 2 * PAGE_MARGINS_MM[1] * values["margins"] / 100
    needed = MAX_DIAGRAMS_PER_ROW * DIAGRAM_MM * values["diagramsize"] / 100
    return MAX_DIAGRAMS_PER_ROW if needed <= room else MAX_DIAGRAMS_PER_ROW - 1


def _layout_css(values):
    # @page cannot read custom properties, so its margins are written out.
    top, sides, bottom = (f"{mm * values['margins'] / 100:g}mm" for mm in PAGE_MARGINS_MM)
    cell = "14.2%" if _diagrams_per_row(values) == MAX_DIAGRAMS_PER_ROW else "16.6%"
    return (
        f"\n@page {{ size: A4; margin: {top} {sides} {bottom}; }}\n"
        f":root {{ --font: {values['font'] / 100:g}; --spacing: {values['spacing'] / 100:g}; "
        f"--diagram: {values['diagramsize'] / 100:g}; --margins: {values['margins'] / 100:g}; "
        f"--cell: {cell}; }}"
    )


def _label(entry):
    return nice_name(str(entry.get("chord") or ""))


def _frets(entry):
    voicing = entry.get("voicing")
    frets = _parse_voicing(voicing) if voicing else None
    return tuple(frets) if frets else None


def _shapes(sections):
    """Return ``(shapes, undrawn)`` for a song, both in order of first use.

    ``shapes`` maps each displayed chord name to its distinct fingerings.
    ``undrawn`` lists names that never have a usable fingering.
    """
    order, by_name, names = [], {}, []
    for entry in _iter_entries(sections):
        name = _label(entry)
        if not name or name == chordmark_render.PERCENT:
            continue
        if name not in names:
            names.append(name)
        frets = _frets(entry)
        if frets and frets not in by_name.setdefault(name, []):
            by_name[name].append(frets)
            order.append((name, frets))
    return order, by_name, [name for name in names if not by_name.get(name)]


def _variant_mark(entry, by_name):
    """Tie a chord to its diagram; ``?`` means several exist and none is recorded."""
    known = by_name.get(_label(entry), [])
    if len(known) < 2:
        return ""
    frets = _frets(entry)
    return "?" if frets is None else _mark(known.index(frets))


def _mark(index):
    if index == 0:
        return ""
    repeat, symbol = divmod(index - 1, len(VARIANT_MARKS))
    return VARIANT_MARKS[symbol] * (repeat + 1)


def _name_html(name, mark):
    return _html.escape(name) + (f"<sup>{mark}</sup>" if mark else "")


def diagram(frets):
    """Upright SVG diagram: at least four frets, and always enough for every dot."""
    fretted = [f for f in frets if f]
    highest = max(fretted, default=0)
    start = min(fretted) if highest > MIN_FRETS else 1
    rows = max(MIN_FRETS, highest - start + 1)
    left, top, sx, fy = 26, 11, 8, 13
    right, bottom = left + 5 * sx, top + rows * fy
    # Equal room on both sides keeps the strings centred beneath the chord name.
    width, height = left + right, bottom + 2
    parts = [
        f'<line x1="{left}" y1="{top + r * fy}" x2="{right}" y2="{top + r * fy}"/>'
        for r in range(rows + 1)
    ]
    parts += [
        f'<line x1="{left + i * sx}" y1="{top}" x2="{left + i * sx}" y2="{bottom}"/>'
        for i in range(6)
    ]
    if start == 1:
        parts.append(f'<line class="nut" x1="{left}" y1="{top}" x2="{right}" y2="{top}"/>')
    else:
        parts.append(
            f'<text class="fret" x="{left - 6}" y="{top + fy / 2 + 3.3:.1f}" '
            f'text-anchor="end">{_roman(start)}</text>'
        )
    for i, fret in enumerate(frets):
        x = left + i * sx
        if fret is None:
            parts.append(
                f'<line class="mute" x1="{x - 1.9}" y1="3.6" x2="{x + 1.9}" y2="7.4"/>'
                f'<line class="mute" x1="{x - 1.9}" y1="7.4" x2="{x + 1.9}" y2="3.6"/>'
            )
        elif fret == 0:
            parts.append(f'<circle class="open" cx="{x}" cy="5.5" r="2.3"/>')
        else:
            y = top + (fret - start + 0.5) * fy
            parts.append(f'<circle class="dot" cx="{x}" cy="{y}" r="3.2"/>')
    spoken = " ".join("x" if f is None else str(f) for f in frets)
    return (
        f'<svg viewBox="0 0 {width} {height}" role="img" '
        f'aria-label="Frets {spoken}">{"".join(parts)}</svg>'
    )


def _balanced_rows(items, per_row=MAX_DIAGRAMS_PER_ROW):
    """Split into the fewest rows, as even as possible: 8 -> 4 + 4, never 7 + 1."""
    if not items:
        return []
    count = -(-len(items) // per_row)
    rows, start = [], 0
    for size in chordmark_render._distribute_beats(count, len(items)):
        rows.append(items[start : start + size])
        start += size
    return rows


def _diagrams_html(shapes, by_name, undrawn, per_row):
    if not shapes and not undrawn:
        return ""
    rows = []
    for row in _balanced_rows(shapes, per_row):
        cells = []
        for name, frets in row:
            mark = _mark(by_name[name].index(frets))
            long = ' class="long"' if len(name) > 9 else ""
            cells.append(
                f'<figure class="shape" data-voicing="{_voicing_attr(frets)}">'
                f"<figcaption{long}>{_name_html(name, mark)}</figcaption>{diagram(frets)}</figure>"
            )
        rows.append(f'<div class="drow">{"".join(cells)}</div>')
    if undrawn:
        names = ", ".join(_html.escape(name) for name in undrawn)
        rows.append(f'<p class="missing">No diagram for {names}</p>')
    return f'<div class="diagrams">{"".join(rows)}</div>'


def _voicing_attr(frets):
    return ",".join("x" if f is None else str(f) for f in frets)


def _chord_html(entry, number, by_name, solo, last):
    name = _label(entry)
    classes, attrs, body = ["ch"], f' data-bar="{number}"', ""
    if name == chordmark_render.PERCENT:
        classes.append("repeat")
        attrs += ' title="Repeat the previous chord"'
        body = "%"
    elif name:
        frets = _frets(entry)
        if frets:
            attrs += f' data-voicing="{_voicing_attr(frets)}"'
        body = _name_html(name, _variant_mark(entry, by_name))
    if last:
        classes.append("last")  # the divider that follows brings its own space
    elif solo and body:
        classes.append("solo")
    return f'<span class="{" ".join(classes)}"{attrs}>{body}</span>'


_SLASH = '<span class="slash"><span class="ch">/</span></span>'
# The same divider drawn again by CSS, so copied text has one slash per boundary.
_SLASH_AGAIN = '<span class="slash again"><span class="ch"></span></span>'


def _unit(chord_html, lyric, join=False, end=False):
    """A chord above its lyric. The last unit of a bar also carries the divider."""
    if end:
        chord_html = f'<span class="lane">{chord_html}{_SLASH}</span>'
    return (
        f'<span class="unit{" end" if end else ""}">{chord_html}'
        f'<span class="ly{" join" if join else ""}"><span>{_html.escape(lyric)}</span></span></span>'
    )


def _split_head(words, label):
    """Keep just enough words under a chord to fill its width; the rest flow freely."""
    size = 1
    while size < len(words) and len(" ".join(words[:size])) < len(label) * 1.45 + 1:
        size += 1
    return " ".join(words[:size]), words[size:]


def _bar_html(words, opening):
    """Wrap a bar's words, tying the opening divider to the first chord."""
    words[0][0] = f'<span class="hold">{opening}{words[0][0]}</span>'
    body = " ".join(f'<span class="word">{"".join(units)}</span>' for units in words)
    return f'<span class="bar">{body}</span>'


def _flow_html(bars, first_number, by_name, bars_per_row=0):
    """Set consecutive bars as running text, each chord fixed to its first syllable.

    ``bars_per_row`` starts a new row after that many bars. Rows still wrap sooner
    when the bars do not fit. 0 only wraps.
    """
    lyric_slots = [
        (b, e)
        for b, bar in enumerate(bars)
        for e, entry in enumerate(bar)
        if (entry.get("text") or "").strip()
    ]
    last_lyric = lyric_slots[-1] if lyric_slots else (-1, -1)
    html = []
    glued = False  # the previous syllable continues into the next one
    for b, bar in enumerate(bars):
        number = first_number + b
        words_html = []  # each item is one word: a list of units
        for e, entry in enumerate(bar):
            starts_glued = glued
            sung_later = (b, e) < last_lyric
            raw = str(entry.get("text") or "").split()
            words = chordmark_render.lyric_display_text(
                entry.get("text"), continuation_after=sung_later
            ).split()
            if words:
                glued = sung_later and chordmark_render._continues_word(raw[-1])
            head, tail = _split_head(words, _label(entry))
            last = e == len(bar) - 1
            end = last and not tail
            chord = _chord_html(entry, number, by_name, not words, end)
            unit = _unit(chord, head, glued and not tail, end)
            if starts_glued and words_html:
                words_html[-1].append(unit)
            else:
                words_html.append([unit])
            for t, word in enumerate(tail, 1):
                final = t == len(tail)
                empty = '<span class="ch"></span>'
                words_html.append([_unit(empty, word, glued and final, last and final)])
        if not bar:  # an empty bar keeps its place between dividers
            blank = f'<span class="ch blank" data-bar="{number}" title="Empty bar"></span>'
            words_html.append([_unit(blank, "", glued, end=True)])
        if bars_per_row and b and b % bars_per_row == 0:
            html.append("<br>")
        html.append(_bar_html(words_html, _SLASH_AGAIN if b else _SLASH))
    kind = "flow" if lyric_slots else "flow instrumental"
    return f'<div class="{kind}">{"".join(html)}</div>'


def _song_html(song, fallback_title, per_row, bars_per_row):
    sections = song.get("sections") or []
    composers = song.get("composers") or []
    if isinstance(composers, str):
        composers = [composers]
    composer = _html.escape(", ".join(c for c in composers if c))
    shapes, by_name, undrawn = _shapes(sections)

    music, number = [], 1
    if any(entry.get("chord") == chordmark_render.PERCENT for entry in _iter_entries(sections)):
        music.append('<p class="legend">% = repeat the previous chord</p>')
    # Whole labelled groups: unlabeled section edges are source page breaks, so text runs on.
    for label, bars in chordmark_render._group_section_bars(sections, sys.maxsize):
        if label:
            music.append(f'<h2 class="label">{_html.escape(label)}</h2>')
        if bars:
            music.append(_flow_html(bars, number, by_name, bars_per_row))
            number += len(bars)
    title = _html.escape(song.get("title") or fallback_title or "Untitled")
    return (
        f'<article class="song"><hr class="rule"><h1>{title}</h1>'
        + (f'<p class="composer">{composer}</p>' if composer else "")
        + _diagrams_html(shapes, by_name, undrawn, per_row)
        + (
            f'<div class="music">{"".join(music)}</div>'
            if music
            else '<p class="empty">No chords or lyrics yet.</p>'
        )
        + "</article>"
    )


def render_song(doc, *, layout=None):
    """Render a full songsheet document to one standalone HTML page.

    Every song in the document is included; each one after the first starts a new
    printed page. ``layout`` may set ``font``, ``spacing``, ``diagramsize`` and
    ``margins`` as whole percentages (int or digit string) within ``LAYOUT_LIMITS``.
    Missing, malformed or out-of-range values fall back to 100. ``classicbars`` sets
    the bars per row, 1 to ``MAX_BARS_PER_ROW``; anything else fits as many as it can.
    """
    values = _layout_values(layout)
    per_row = _diagrams_per_row(values)
    songs = doc.get("songs") or []
    doc_title = (doc.get("document") or {}).get("title") or ""
    title = (songs[0].get("title") if len(songs) == 1 else "") or doc_title or "Untitled"
    body = "".join(_song_html(song, doc_title, per_row, values["classicbars"]) for song in songs)
    if not songs:
        body = '<article class="song"><p class="empty">No songs in this document.</p></article>'
    return (
        '<!doctype html><html><head><meta charset="utf-8">'
        '<meta name="viewport" content="width=device-width, initial-scale=1">'
        f"<title>{_html.escape(title)}</title><style>{_layout_css(values)}{_CSS}</style></head>"
        f"<body>{body}</body></html>"
    )
