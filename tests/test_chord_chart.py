"""Page layout of the generated Chord Chart. All songs here are invented."""

import html
import json
import os
import re
import shutil
import subprocess
from pathlib import Path

import pymupdf
import pytest

from tests.test_render_chordmark_cli import _render, pytestmark  # noqa: F401

SHAPE = [None, 5, 7, 5, 6, None]
OTHER = [None, 5, 3, 5, 3, None]


def _chart(tmp_path, source, rows, metadata=None, *options):
    if metadata is not None:
        path = tmp_path / "details.json"
        path.write_text(json.dumps(metadata, ensure_ascii=False), encoding="utf-8")
        options = ("--metadata", str(path), *options)
    result, page = _render(tmp_path, source, rows, *options)
    assert result.returncode == 0, result.stderr
    return page


def _slot(name, voicing=None):
    return {"name": name, "voicing": voicing}


def _text(fragment):
    return " ".join(html.unescape(re.sub(r"<[^>]*>", "", fragment)).split())


def _slots(page):
    """(chord, words) for every slot, in reading order."""
    pairs = []
    for part in page.split('<span class="cc-slot')[1:]:
        chord = re.search(r'class="cmChordSymbol[^>]*>(.*?)</span>', part)[1]
        words = re.search(r'class="cc-lyric[^>]*><span>(.*?)</span>', part)
        pairs.append((_text(chord), _text(words[1]) if words else None))
    return pairs


def _labels(page):
    return [_text(label) for label in re.findall(r'"cmSectionLabel">(.*?)</span>', page)]


def test_header_escapes_details_and_replaces_source_declarations(tmp_path):
    page = _chart(
        tmp_path,
        "composer Pessoa Um\nkey Dm\n\nC G\n",
        [[[_slot("C")], [_slot("G")]]],
        [
            {
                "title": "Não & <b>sim</b></style><script>x</script>",
                "composers": ["Pessoa Um", "Pessoa <Dois>"],
                "key": "Dm",
            }
        ],
    )

    assert "<script>" not in page
    assert page.count("</style>") == 1
    header = page.split("<header")[1].split("</header>")[0]
    assert "Não &amp; &lt;b&gt;sim&lt;/b&gt;" in header
    assert "Pessoa Um, Pessoa &lt;Dois&gt;" in header
    assert _text(header).endswith("Key Dm")
    # The declarations must not appear again as a line of the song.
    assert "Pessoa" not in page.split('<div class="cmSong"')[1]
    assert "composer " not in page and "key: " not in page


@pytest.mark.parametrize("key", ["F#69", "", None, 4])
def test_header_leaves_out_an_unusable_key(tmp_path, key):
    page = _chart(tmp_path, "C\n", [[[_slot("C")]]], [{"title": "Canção", "key": key}])
    assert "<h1>Canção</h1>" in page
    assert 'class="cc-key"' not in page


def test_source_details_are_used_without_metadata(tmp_path):
    page = _chart(tmp_path, "composer Pessoa Um\nkey Dm\n\nC\n", [[[_slot("C")]]])
    header = page.split("<header")[1].split("</header>")[0]
    assert _text("<" + header) == "Pessoa Um Key Dm"


def test_dictionary_groups_every_played_shape_under_one_name(tmp_path):
    row = [
        [_slot("Dm7", SHAPE)],
        [_slot("Dm7", OTHER)],
        [_slot("Dm7", SHAPE)],
        [_slot("Dm7")],
    ]
    # The unused definition is a stale shape that nobody plays in this song.
    source = "chord Dm7 x,8,7,5,6,x\nC G C G\n"
    page = _chart(tmp_path, source, [row], None, "--diagrams", "dictionary")
    assert page.count("<h3>Dm7</h3>") == 1
    assert re.findall(r'aria-label="([^"]*)"', page) == [
        "Dm7: muted, 5, 7, 5, 6, muted, low string to high",
        "Dm7: muted, 5, 3, 5, 3, muted, low string to high",
    ]

    inline = _chart(tmp_path, source, [row], None, "--diagrams", "inline")
    assert "<h3>" not in inline
    # The fourth chord has no fingering, so it must not borrow one.
    assert inline.count('<svg class="cmChordDiagram') == 3


def test_diagram_fits_wide_shapes_and_never_bars_an_open_string(tmp_path):
    row = [[_slot("Am", [5, 0, 5, 5, None, 11])], [_slot("E", [0, 2, 2, 1, 0, 0])]]
    page = _chart(tmp_path, "C G\n", [row], None, "--diagrams", "inline")
    first, second = re.findall(r"<svg.*?</svg>", page)
    height = float(re.search(r'viewBox="0 0 52 (\d+)"', first)[1])
    assert max(float(y) for y in re.findall(r'cc-dot" cx="\d+" cy="([\d.]+)"', first)) < height
    assert ">V</text>" in first
    assert "cc-barre" not in first + second
    assert "cc-nut" in second


def test_words_stay_in_the_slot_of_their_chord(tmp_path):
    page = _chart(
        tmp_path,
        "C.. G.. C G\n_A&B va_randa _ _fim\n",
        [[[_slot("Am7"), _slot("D7/9")], [_slot("%")], [_slot("G")]]],
    )
    assert _slots(page) == [("Am7", "A&B va"), ("D7/9", "randa"), ("%", ""), ("G", "fim")]
    assert (
        page.count("cc-lyric--continues") - page.split("</style>")[0].count("cc-lyric--continues")
        == 1
    )


@pytest.mark.parametrize(("size", "layouts"), [(4, {4, 2}), (6, {6, 3, 2}), (8, {8, 4, 2})])
def test_bars_per_line_only_break_at_even_points(tmp_path, size, layouts):
    names = ["C" if index % 2 == 0 else "G" for index in range(size)]
    page = _chart(tmp_path, " ".join(names) + "\n", [[[_slot(name)] for name in names]])
    body = page.split("</style>")[1]
    assert body.count('class="cc-system') == 1
    assert body.count('class="cc-bar"') == size
    assert set(map(int, re.findall(r"--spare-(\d+)", body))) == layouts
    assert [chord for chord, _ in _slots(page)] == names


def test_page_is_self_contained_and_ready_to_print(tmp_path):
    page = _chart(tmp_path, "#A\nC\n_oi\n", [[[_slot("C")]]], [{"title": "Uma"}])
    assert not re.search(r"https?://|@import|@font-face|url\(", page)
    assert "size: A4" in page
    assert re.search(r"\.cc-system \{[^}]*break-inside: avoid", page)
    assert re.search(r"\.cc-section \{[^}]*break-after: avoid", page)


def test_each_song_gets_its_own_title_and_section_numbers(tmp_path):
    source = "#A\nC\n#A\nG\n\n\n#A\nC\n"
    rows = [[[_slot("C")]], [[_slot("G")]], [[_slot("F")]]]
    details = [{"title": "Primeira", "systems": 2}, {"title": "Segunda", "systems": 1}]
    page = _chart(tmp_path, source, rows, details)
    first, second = page.split('<article class="cc-song">')[1:]
    assert "<h1>Primeira</h1>" in first and "<h1>Segunda</h1>" in second
    assert _labels(first) == ["A 1", "A 2"]
    assert _labels(second) == ["A"]
    assert [chord for chord, _ in _slots(second)] == ["F"]

    # Without counts there is no boundary to trust: list titles, keep the music.
    unsplit = _chart(tmp_path, source, rows, [{"title": "Primeira"}, {"title": "Segunda"}])
    assert unsplit.count('<article class="cc-song">') == 1
    assert "<h1>Primeira</h1>" in unsplit and "<h1>Segunda</h1>" in unsplit
    assert [chord for chord, _ in _slots(unsplit)] == ["C", "G", "F"]


def test_returning_section_does_not_gain_chords_from_its_first_appearance(tmp_path):
    source = "#A\nC\nG\n#A\nC\n_oi\n"
    rows = [[[_slot("C")]], [[_slot("G")]], [[_slot("F")]]]
    page = _chart(tmp_path, source, rows, None, "--expected-bars", "1,1,1")
    assert _slots(page) == [("C", None), ("G", None), ("F", "oi")]


@pytest.mark.parametrize("content", ["{}", "[1]", "not json"])
def test_bad_metadata_is_reported(tmp_path, content):
    path = tmp_path / "details.json"
    path.write_text(content)
    result, page = _render(tmp_path, "C\n", [[[_slot("C")]]], "--metadata", str(path))
    assert result.returncode == 2
    assert "song details" in result.stderr.lower()
    assert page == ""


def test_chart_data_labels_and_shapes_are_shown_exactly(tmp_path):
    # A line that opens with a hold, a repeated strike, the same name with two
    # shapes side by side, spellings the fork would change, and unknown names.
    names = ["%", "G7/9", "G7/9", "C7M", "C7M", "%", "D#m7/9/A#", "N.C.", "E13,♭9", "&amp;"]
    shapes = [None, SHAPE, SHAPE, SHAPE, OTHER, OTHER, None, None, None, None]
    row = [[_slot(name, shape)] for name, shape in zip(names, shapes)]
    source = "chord C 0,0,0,0,0,0\nchord C7M 1,1,1,1,1,1\n" + "C G " * 5 + "\n"
    options = ("--expected-bars", "10", "--diagrams", "both")
    page = _chart(tmp_path, source, [row], None, *options)
    assert [chord for chord, _ in _slots(page)] == names

    diagrams = []
    for part in page.split('<span class="cc-slot')[1:]:
        label = re.search(r'aria-label="([^"]*)"', part)
        diagrams.append(label and label[1].split(":")[1])
    first, second = " muted, 5, 7, 5, 6, muted", " muted, 5, 3, 5, 3, muted"
    assert [d and d.split(", low")[0] for d in diagrams] == [
        None, first, first, first, second, None, None, None, None, None,
    ]  # fmt: skip
    dictionary = page.split('<section class="cmChordDictionary">')[1].split("</section>")[0]
    assert re.findall("<h3>(.*?)</h3>", dictionary) == ["C7M", "G7/9"]
    assert dictionary.count("<svg") == 3


def test_chart_data_keeps_repeated_multi_chord_bars_and_multiplied_sections(tmp_path):
    bar = [_slot("G7/9", SHAPE), _slot("G7/9", OTHER)]
    rows = [[bar, bar, [_slot("%")]], [[_slot("%")], bar]]
    source = "#A x2\nC.. G.. C.. G.. C\n#A x2\nC C.. G..\n"
    page = _chart(tmp_path, source, rows, None, "--expected-bars", "3,2")
    assert [chord for chord, _ in _slots(page)] == (["G7/9"] * 4 + ["%"] + ["%"] + ["G7/9"] * 2)


# ------------------------------------------------- measured in a real browser


def _browser():
    configured = os.environ.get("SONGSHEET_CHROME_BIN")
    names = [configured] if configured else ["chrome-headless-shell", "chromium-headless-shell"]
    found = next((path for path in map(shutil.which, filter(None, names)) if path), None)
    if found or configured:
        return found
    caches = [Path.home() / "Library/Caches/ms-playwright", Path.home() / ".cache/ms-playwright"]
    shells = [
        shell
        for cache in caches
        for shell in sorted(cache.glob("chromium_headless_shell-*/*/*headless*shell"))
    ]
    return str(shells[-1]) if shells else None


BROWSER = _browser()
needs_browser = pytest.mark.skipif(BROWSER is None, reason="needs a headless Chromium shell")

MEASURE = """<script>addEventListener("load", () => {
  const box = (node) => node.getBoundingClientRect();
  const problems = [];
  const page = document.documentElement;
  if (page.scrollWidth > innerWidth) problems.push("page scrolls to " + page.scrollWidth);
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  while (walker.nextNode()) {
    const node = walker.currentNode;
    if (!node.data.trim() || node.parentElement.closest("script, .cmBarSeparator")) continue;
    const range = document.createRange();
    range.selectNodeContents(node);
    for (const part of range.getClientRects())
      if (part.right > innerWidth || part.left < 0) problems.push("cut off: " + node.data);
  }
  for (const slot of document.querySelectorAll(".cc-slot")) {
    const chord = slot.querySelector(".cc-chord"), words = slot.querySelector(".cc-lyric > span");
    if (box(chord).right > box(slot).right + 1) problems.push("chord leaves its slot");
    if (!words) continue;
    if (Math.abs(box(words).left - box(chord).left) > 1) problems.push("words not under chord");
    if (box(words).top < box(chord).bottom - 1) problems.push("words overlap chord");
    if (box(words).right > box(slot).right + 1) problems.push("words leave their slot");
  }
  for (const bar of document.querySelectorAll(".cc-bar")) {
    const slots = [...bar.querySelectorAll(".cc-slot")].map(box);
    slots.forEach((a, i) => slots.slice(i + 1).forEach((b) => {
      if (a.left < b.right - 1 && b.left < a.right - 1 && a.top < b.bottom - 1 &&
          b.top < a.bottom - 1) problems.push("slots overlap");
    }));
  }
  document.title = "PROBLEMS " + JSON.stringify([...new Set(problems)]);
});</script>"""


def _run_browser(tmp_path, page, *options):
    path = tmp_path / "measured.html"
    path.write_text(page, encoding="utf-8")
    return subprocess.run(
        [
            BROWSER,
            "--headless",
            "--disable-gpu",
            "--no-first-run",
            f"--user-data-dir={tmp_path / 'profile'}",
            *options,
            path.as_uri(),
        ],
        capture_output=True,
        text=True,
        timeout=60,
        check=True,
    ).stdout


LONG = "Q" * 150


def _long_chart(tmp_path, place, diagrams):
    names = ["Dm7", "G7/9", "C7M", "A7"]
    words = ["um", "dois", "três", "quatro"]
    title, shapes = "Canção", [SHAPE, None, SHAPE, SHAPE]
    if place == "chord":
        names[2] = LONG
    elif place == "lyric":
        words[2] = LONG
    elif place == "everywhere":
        names, words, title = [f"{LONG}{n}" for n in range(4)], [LONG] * 4, LONG
    label = LONG if place == "everywhere" else "A"
    bars = [[_slot(name, shape)] for name, shape in zip(names, shapes)]
    # The same long name with two shapes makes a wide dictionary group.
    source = f"#{label}\nC G C G\n_" + " _".join(words) + "\nC.. G.. C\n_oi _lá _fim\n"
    rows = [bars, [[_slot(names[2], OTHER), _slot("%")], [_slot("Am7", SHAPE)]]]
    details = [{"title": title, "composers": [title], "key": "Dm"}]
    return _chart(tmp_path, source, rows, details, "--diagrams", diagrams)


@needs_browser
@pytest.mark.parametrize("diagrams", ["dictionary", "both"])
@pytest.mark.parametrize("place", ["none", "chord", "lyric", "everywhere"])
def test_long_content_stays_on_screen_and_paper(tmp_path, place, diagrams):
    page = _long_chart(tmp_path, place, diagrams)
    measured = page.replace("</body>", MEASURE + "</body>")
    for width in (1280, 390):
        dom = _run_browser(tmp_path, measured, f"--window-size={width},900", "--dump-dom")
        found = html.unescape(re.search(r"<title>PROBLEMS (.*?)</title>", dom)[1])
        assert json.loads(found) == [], f"{width}px"

    pdf = tmp_path / "chart.pdf"
    _run_browser(tmp_path, page, "--no-pdf-header-footer", f"--print-to-pdf={pdf}")
    with pymupdf.open(pdf) as document:
        spans = [
            (span, sheet.rect.width)
            for sheet in document
            for block in sheet.get_text("dict", clip=pymupdf.INFINITE_RECT())["blocks"]
            for line in block.get("lines", [])
            for span in line["spans"]
        ]
    # Chrome shrinks the page to fit anything too wide, so the title size shows
    # whether that happened. The paper margin is 13 mm (about 37 pt).
    assert max(span["size"] for span, _ in spans) == pytest.approx(27, abs=0.3)
    assert all(span["bbox"][2] <= width - 35 for span, width in spans)
    # Nothing was clipped: every letter is there (a long title is also in the footer).
    body = re.sub(r"<(style|title)>.*?</\1>", "", page, flags=re.S)
    printed = sum(span["text"].count("Q") for span, _ in spans)
    assert printed >= re.sub(r"<[^>]*>", "", body).count("Q")
