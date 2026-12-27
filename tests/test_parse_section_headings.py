"""Printed section headings: what the prompt asks for, and that labels survive extraction.

No provider is called; the vision reply is faked."""

import copy
import re

import parse_songsheet as parser
import pytest
from extraction_provenance import json_sha256
from validate_extraction import assemble_document

PROMPT = re.sub(r"\s+", " ", parser.PARSE_PROMPT)


def _page(*sections):
    return {
        "document": {"title": "Tema"},
        "songs": [
            {
                "title": "Tema",
                "sections": [
                    {"label": label, "bars": [[{"chord": chord}] for chord in chords]}
                    for label, chords in sections
                ],
            }
        ],
    }


def _sections(document):
    return [
        (section["label"], [bar[0]["chord"] for bar in section["bars"]])
        for section in document["songs"][0]["sections"]
    ]


@pytest.fixture
def parse(tmp_path, monkeypatch):
    def run(name, reply):
        image = tmp_path / name
        image.write_bytes(name.encode())
        monkeypatch.setattr(parser, "parse_with_codex", lambda *_: copy.deepcopy(reply))
        return parser.parse_songsheet(image)

    return run


@pytest.mark.parametrize(
    "rule",
    [
        "follow PRINTED HEADINGS ONLY",
        "starts a new section at the first bar it stands over or before",
        "EXACTLY as printed",
        "Do not translate, expand, or correct it",
        "A heading is NEVER lyrics",
        "NEVER guess a label",
        "the top of a page does not start a section",
        "Emit each printed heading once",
        "Do not copy bars",
    ],
)
def test_prompt_states_each_heading_rule(rule):
    assert rule in PROMPT


@pytest.mark.parametrize("heading", ["Introdução", "Estrofe", "Refrão", "Ponte", "Solo", "Final"])
def test_prompt_names_portuguese_headings(heading):
    assert f'"{heading}"' in PROMPT


def test_parsing_keeps_printed_labels_and_records_the_prompt(parse):
    result = parse("p1.png", _page((None, ["C"]), ("REFRÃO 2", ["F", "G7"])))
    assert _sections(result) == [(None, ["C"]), ("REFRÃO 2", ["F", "G7"])]
    assert result["_meta"]["extraction"]["prompt_sha256"] == json_sha256(parser.PARSE_PROMPT)


def test_assembly_neither_invents_nor_repeats_labels_at_page_breaks(parse, tmp_path):
    pages = [
        parse("p1.png", _page(("Introdução", ["C"]), ("Refrão", ["F"]))),
        parse("p2.png", _page((None, ["G7"]), ("Final", []))),
        parse("p3.png", _page((None, ["C"]))),
    ]
    document = assemble_document(tmp_path / "Tema.pdf", pages)
    assert _sections(document) == [
        ("Introdução", ["C"]),
        ("Refrão", ["F"]),
        (None, ["G7"]),
        ("Final", []),
        (None, ["C"]),
    ]
    assert document["songs"][0]["pages"] == [1, 2, 3]
