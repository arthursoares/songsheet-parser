import copy
import re

import pytest
import render_classic as rc


def _doc(*bars, **song):
    return {
        "document": {"title": "Test book"},
        "songs": [{"title": "Paper Boat", "sections": [{"bars": list(bars)}], **song}],
    }


def _body(html):
    return html.split("<body>", 1)[1]


def _units(html):
    """(chord, lyric) for each unit in reading order, dividers and tags removed."""
    found = re.findall(
        r'<span class="unit(?: end)?">(?:<span class="lane">)?<span class="ch[^>]*>(.*?)</span>'
        r'.*?<span class="ly[^>]*><span>(.*?)</span>',
        html,
    )
    return [(re.sub(r"<[^>]+>", "", chord), lyric) for chord, lyric in found]


def _chords(html):
    """The chord line as read, dividers included."""
    found = re.findall(r'<span class="ch[^>]*>(.*?)</span>', html)
    return " ".join(re.sub(r"<[^>]+>", "", chord) for chord in found if chord)


def _words(html):
    return [
        "".join(lyric for _, lyric in _units(chunk))
        for chunk in html.split('<span class="word">')[1:]
    ]


def _extended(html):
    """Whether a held-word line follows each unit's lyric."""
    return [kind == "ly join" for kind in re.findall(r'<span class="(ly(?: join)?)">', html)]


def test_page_is_standalone_and_input_is_unchanged():
    doc = _doc([{"chord": "C", "text": "Morn- ing"}], composers=["Ana Lima", "Rui Sá"])
    before = copy.deepcopy(doc)
    html = rc.render_song(doc)
    assert html.startswith("<!doctype html>")
    assert "<title>Paper Boat</title>" in html
    assert "<h1>Paper Boat</h1>" in html
    assert '<p class="composer">Ana Lima, Rui Sá</p>' in html
    assert "http" not in html
    assert doc == before


def test_all_source_text_is_escaped():
    bad = '<img src="x">&'
    doc = _doc([{"chord": bad, "text": bad}], title=bad, composers=[bad])
    doc["songs"][0]["sections"][0]["label"] = bad
    html = rc.render_song(doc)
    assert "<img" not in html
    assert html.count("&lt;img") >= 6


def test_chords_stay_on_their_first_syllable_in_bar_order():
    html = rc.render_song(
        _doc(
            [{"chord": "C", "text": "Small"}, {"chord": "G7", "text": "boats"}],
            [{"chord": "%", "text": "drift"}],
            [{"chord": "F", "text": "home"}],
        )
    )
    assert _units(html) == [("C", "Small"), ("G7", "boats"), ("%", "drift"), ("F", "home")]
    assert re.findall(r'data-bar="(\d+)"', html) == ["1", "1", "2", "3"]
    assert 'class="ch repeat' in html


def test_every_bar_is_between_dividers():
    html = rc.render_song(
        _doc(
            [{"chord": "Cm7"}, {"chord": "Dm7/G"}],
            [{"chord": "G7", "text": "one two three four"}],
            [{"chord": "%"}],
            [],
            [{"chord": "F"}],
        )
    )
    assert _chords(html) == "/ Cm7 Dm7/G / G7 / % / / F /"
    bars = _body(html).split('<span class="bar">')[1:]
    assert len(bars) == 5
    # Both ends of each bar can show a slash; only the first opening one is text.
    assert [bar.count('class="slash') for bar in bars] == [2] * 5
    assert [bar.count('class="slash again"') for bar in bars] == [0, 1, 1, 1, 1]


def test_dividers_sit_in_the_chord_line_and_leave_the_lyric_line_free():
    html = rc.render_song(_doc([{"chord": "C", "text": "one two"}], [{"chord": "G", "text": "x"}]))
    slash = '<span class="slash"><span class="ch">/</span></span>'
    # Closing divider: beside the last chord lane, above the last word's own lyric.
    assert f'<span class="ch"></span>{slash}</span><span class="ly"><span>two</span>' in html
    assert [lyric for _, lyric in _units(html)] == ["one", "two", "x"]
    assert _body(html).count('<span class="ly') == 3
    assert _body(html).count('<span class="hold"><span class="slash') == 2


def test_each_labelled_section_opens_and_closes_its_own_bars():
    doc = _doc()
    doc["songs"][0]["sections"] = [
        {"label": "A", "bars": [[{"chord": "C"}], [{"chord": "%"}]]},
        {"label": "B", "bars": [[{"chord": "F"}]]},
    ]
    assert _chords(rc.render_song(doc)) == "/ C / % / / F /"


def test_long_fragment_flows_word_by_word_after_the_chord():
    html = rc.render_song(_doc([{"chord": "C", "text": "over the quiet river tonight"}]))
    assert _units(html) == [
        ("C", "over"),
        ("", "the"),
        ("", "quiet"),
        ("", "river"),
        ("", "tonight"),
    ]


def test_wide_chord_takes_enough_words_to_avoid_a_gap():
    html = rc.render_song(_doc([{"chord": "C#m7/9", "text": "o a mar de lá"}]))
    assert _units(html)[0] == ("C#m7/9", "o a mar de")


def test_word_continues_across_bars_and_silent_chords():
    html = rc.render_song(
        _doc(
            [{"chord": "C", "text": "lan-"}],
            [{"chord": "%"}],
            [{"chord": "G", "text": "tern light"}],
        )
    )
    assert _units(html) == [("C", "lan"), ("%", ""), ("G", "tern"), ("", "light")]
    assert _extended(html) == [True, True, False, False]


def test_word_continues_within_a_bar_without_a_divider():
    html = rc.render_song(
        _doc([{"chord": "C", "text": "lan-"}, {"chord": "%"}, {"chord": "G", "text": "tern"}])
    )
    assert _words(html) == ["lantern"]
    assert _extended(html) == [True, True, False]


def test_held_word_runs_through_blank_bars_and_from_its_own_last_syllable():
    html = rc.render_song(
        _doc([{"chord": "C", "text": "the lan-"}], [], [{"chord": "G", "text": "tern"}])
    )
    assert _units(html) == [("C", "the"), ("", "lan"), ("", ""), ("G", "tern")]
    assert _extended(html) == [False, True, True, False]


def test_lyricless_chord_between_whole_words_is_not_joined_or_filled():
    html = rc.render_song(
        _doc([{"chord": "C", "text": "sea"}, {"chord": "%"}], [{"chord": "G", "text": "wind"}])
    )
    assert _units(html) == [("C", "sea"), ("%", ""), ("G", "wind")]
    assert _extended(html) == [False, False, False]


def test_word_continues_across_an_unlabeled_page_boundary():
    doc = _doc()
    doc["songs"][0]["sections"] = [
        {"label": None, "bars": [[{"chord": "C", "text": "lan-"}]]},
        {"label": None, "bars": [[{"chord": "G", "text": "tern"}]]},
    ]
    html = rc.render_song(doc)
    assert _words(html) == ["lan", "tern"]
    assert _extended(html) == [True, False]


def test_final_and_ordinary_hyphens_are_kept():
    html = rc.render_song(
        _doc([{"chord": "C", "text": "guarda-chuva"}, {"chord": "G", "text": "a-"}])
    )
    assert _words(html) == ["guarda-chuva", "a-"]
    assert 'class="ly join"' not in _body(html)


def test_diagrams_follow_first_use_and_mark_variants_at_each_occurrence():
    html = rc.render_song(
        _doc(
            [{"chord": "G7", "voicing": "3,x,3,4,3,x"}],
            [{"chord": "Am7", "voicing": "5,x,5,5,5,x"}],
            [{"chord": "Am7", "voicing": "x,0,2,0,1,0"}],
            [{"chord": "G7", "voicing": "3,x,3,4,3,x"}],
            [{"chord": "Am7"}],
        )
    )
    captions = re.findall(r"<figcaption>(.*?)</figcaption>", html)
    assert captions == ["G7", "Am7", "Am7<sup>*</sup>"]
    assert [chord for chord, _ in _units(html)] == ["G7", "Am7", "Am7*", "G7", "Am7?"]
    assert 'data-bar="3" data-voicing="x,0,2,0,1,0"' in html


def test_missing_or_unreadable_voicings_are_named_not_invented():
    html = rc.render_song(_doc([{"chord": "C"}, {"chord": "D", "voicing": "9,9"}, {"chord": "%"}]))
    assert '<p class="missing">No diagram for C, D</p>' in html
    assert "<svg" not in html


@pytest.mark.parametrize(
    "count, sizes", [(0, []), (6, [6]), (7, [7]), (8, [4, 4]), (13, [7, 6]), (15, [5, 5, 5])]
)
def test_diagram_rows_are_balanced(count, sizes):
    rows = rc._balanced_rows(list(range(count)))
    assert [len(row) for row in rows] == sizes
    assert sum(rows, []) == list(range(count))


def test_diagram_has_four_frets_open_and_muted_strings():
    svg = rc.diagram((None, 0, 2, 0, 1, 0))
    assert svg.count("<line x1") == 5 + 6
    assert svg.count('class="open"') == 3
    assert svg.count('class="dot"') == 2
    assert svg.count('class="mute"') == 2
    assert 'class="nut"' in svg and 'class="fret"' not in svg


def test_diagram_starts_at_roman_fret_and_grows_to_hold_wide_shapes():
    assert ">V</text>" in rc.diagram((None, 5, 7, 5, 6, None))
    svg = rc.diagram((None, 5, 10, 5, 6, None))
    height = float(re.search(r'viewBox="0 0 \d+ (\d+)"', svg)[1])
    assert max(float(y) for y in re.findall(r'class="dot" cx="\d+" cy="([\d.]+)"', svg)) < height


def test_labels_instrumentals_and_empty_bars_keep_their_place():
    doc = _doc()
    doc["songs"][0]["sections"] = [
        {"label": "Intro", "bars": [[{"chord": "C"}], [], [{"chord": "%"}]]},
        {"label": "Tag", "bars": []},
        {"label": "Verse", "bars": [[{"chord": "F", "text": "Hello"}]]},
    ]
    html = rc.render_song(doc)
    assert re.findall(r'class="label">(.*?)<', html) == ["Intro", "Tag", "Verse"]
    assert _body(html).count('class="flow instrumental"') == 1
    assert re.findall(r'data-bar="(\d+)"', html) == ["1", "2", "3", "4"]
    assert 'data-bar="2" title="Empty bar"' in html


def test_every_song_is_rendered_and_sparse_documents_do_not_fail():
    doc = _doc([{"chord": "C"}])
    doc["songs"].append({"title": "Second", "sections": []})
    html = rc.render_song(doc)
    assert html.count('<article class="song">') == 2
    assert "<title>Test book</title>" in html
    assert "No chords or lyrics yet." in html
    assert "No songs in this document." in rc.render_song({"document": {"title": "x"}, "songs": []})


def _settings(html):
    """The layout values that reached the stylesheet, plus the printed page margin."""
    values = dict(re.findall(r"--(font|spacing|diagram|margins): ([\d.]+)", html))
    return values, re.search(r"@page \{ size: A4; margin: (.*?); \}", html)[1]


DEFAULT_SETTINGS = (
    {"font": "1", "spacing": "1", "diagram": "1", "margins": "1"},
    "13mm 14mm 15mm",
)


def test_layout_defaults_to_the_original_look():
    doc = _doc([{"chord": "C", "voicing": "x,3,2,0,1,0", "text": "Hello"}])
    html = rc.render_song(doc)
    assert _settings(html) == DEFAULT_SETTINGS
    assert rc.render_song(doc, layout={}) == html
    assert rc.render_song(doc, layout=dict.fromkeys(rc.LAYOUT_LIMITS, "100")) == html


@pytest.mark.parametrize("as_type", [int, str])
def test_layout_limits_reach_screen_and_print(as_type):
    def settings(end):
        layout = {key: as_type(limits[end]) for key, limits in rc.LAYOUT_LIMITS.items()}
        return _settings(rc.render_song(_doc([{"chord": "C"}]), layout=layout))

    assert settings(0) == (
        {"font": "0.8", "spacing": "0.7", "diagram": "0.75", "margins": "0.5"},
        "6.5mm 7mm 7.5mm",
    )
    assert settings(1) == (
        {"font": "1.3", "spacing": "1.6", "diagram": "1.25", "margins": "1.5"},
        "19.5mm 21mm 22.5mm",
    )


@pytest.mark.parametrize(
    "bad",
    [None, True, 0, -100, 999, "", " 110", "1e2", "110%", "١١٠", 110.0, float("nan"), [110], "1;}"],
)
def test_unusable_layout_values_fall_back_to_the_default(bad):
    html = rc.render_song(_doc([{"chord": "C"}]), layout=dict.fromkeys(rc.LAYOUT_LIMITS, bad))
    assert _settings(html) == DEFAULT_SETTINGS


@pytest.mark.parametrize("layout", [None, [], "font=120", {"unknown": 120}])
def test_unusable_layouts_are_ignored(layout):
    assert _settings(rc.render_song(_doc(), layout=layout)) == DEFAULT_SETTINGS


def test_one_bad_value_does_not_discard_the_others():
    values, _ = _settings(rc.render_song(_doc(), layout={"font": 79, "spacing": "120"}))
    assert (values["font"], values["spacing"]) == ("1", "1.2")


def test_large_diagrams_use_shorter_rows_instead_of_being_squeezed():
    bars = [[{"chord": f"C{n}", "voicing": f"x,{n},x,x,x,x"}] for n in range(1, 8)]

    def rows(**layout):
        html = rc.render_song(_doc(*bars), layout=layout)
        return [row.count("<figure") for row in html.split('class="drow"')[1:]]

    assert rows() == rows(diagramsize=75) == rows(margins=150) == [7]
    assert rows(diagramsize=125) == [4, 3]


@pytest.mark.parametrize(
    "bars",
    [
        [[{"chord": "Cm7"}, {"chord": "Dm7"}], [{"chord": "%"}]],
        [[{"chord": "C", "text": "la"}, {"chord": "%", "text": "la"}]],
    ],
)
def test_legend_explains_the_repeat_sign_once_before_the_chart(bars):
    body = _body(rc.render_song(_doc(*bars)))
    legend = '<p class="legend">% = repeat the previous chord</p>'
    assert body.count(legend) == 1
    assert body.index(legend) < body.index('<div class="flow')
    assert "repeat the previous" not in _chords(body)


def test_legend_appears_only_on_songs_that_use_the_repeat_sign():
    doc = _doc([{"chord": "Cm7"}, {"chord": "Dm7", "text": "100%"}])
    assert 'class="legend"' not in rc.render_song(doc)
    doc["songs"].append({"title": "Second", "sections": [{"bars": [[{"chord": "%"}]]}]})
    first, second = _body(rc.render_song(doc)).split('<article class="song">')[1:]
    assert 'class="legend"' not in first
    assert 'class="legend"' in second


def _rows(html):
    """Bar numbers on each requested row, for every labelled group."""
    return [
        [re.findall(r'data-bar="(\d+)"', row) for row in flow.split("<br>")]
        for flow in _body(html).split('<div class="flow')[1:]
    ]


@pytest.mark.parametrize("value", [2, "2"])
def test_bars_per_row_restarts_at_labels_but_not_at_page_boundaries(value):
    doc = _doc()
    bar = [{"chord": "C", "text": "la"}]
    doc["songs"][0]["sections"] = [
        {"label": "A", "bars": [bar]},
        {"label": None, "bars": [bar, [], [{"chord": "%"}], bar]},
        {"label": "B", "bars": [bar, bar, bar, bar]},
    ]
    html = rc.render_song(doc, layout={"classicbars": value})
    assert _rows(html) == [[["1", "2"], ["3", "4"], ["5"]], [["6", "7"], ["8", "9"]]]


def test_bars_per_row_changes_only_the_row_breaks():
    doc = _doc(
        [{"chord": "C", "voicing": "x,3,2,0,1,0", "text": "the lan-"}],
        [{"chord": "%"}, {"chord": "G/B"}],
        [],
        [{"chord": "C", "voicing": "8,x,8,9,8,x", "text": "tern light"}],
    )
    auto = rc.render_song(doc)
    html = rc.render_song(doc, layout={"classicbars": 1})
    assert html.count("<br>") == 3
    assert html.replace("<br>", "") == auto
    # The held word keeps its line on both sides of every break.
    assert _extended(html) == [False, True, True, True, True, False, False]
    # Both slashes are there, so each row opens and closes with one.
    for row in _body(html).split('class="flow">')[1].split("<br>"):
        assert row.startswith('<span class="bar"><span class="word"><span class="hold"><span')
        assert row.count('class="slash') == 2


@pytest.mark.parametrize(
    "value", [None, 0, "0", "", -1, 17, "17", "999", True, 4.0, "4.0", " 4", "٤", "auto", [4]]
)
def test_unusable_bars_per_row_means_automatic(value):
    doc = _doc(*[[{"chord": "C"}]] * 20)
    assert rc.render_song(doc, layout={"classicbars": value}) == rc.render_song(doc)


@pytest.mark.parametrize("value, breaks", [(1, 19), (16, 1), ("16", 1)])
def test_bars_per_row_limits(value, breaks):
    html = rc.render_song(_doc(*[[{"chord": "C"}]] * 20), layout={"classicbars": value})
    assert html.count("<br>") == breaks
