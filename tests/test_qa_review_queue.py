import copy
import json
import shutil
from urllib.parse import urlencode

import numpy as np
import pytest
import qa_review
import qa_review_queue as queue
import qa_server as server
import qa_shape_compat as compat
import qa_shape_edits as edits
import qa_shape_routes as routes
import qa_shapes as shapes
from extraction_provenance import attach_observations, file_sha256
from songsheet_io import load_document, save_document

PRINTED = "x,1,3,1,2,x"
OTHER = "x,5,7,5,6,x"
FULL = "x,5,7,5,6,5"
DECODED = {
    "pattern": "MFFFFM",
    "dot_cols": [None, 0, 2, 0, 1, None],
    "nut": True,
    "digit_bitmap": None,
    "digit_col": None,
}


def _entry(chord="Dm7", voicing=OTHER, printed=PRINTED, **extra):
    entry = {"chord": chord, **extra}
    if voicing:
        entry["voicing"] = voicing
    if printed:
        entry["voicing_printed"] = printed
    return entry


def _write(root, name, *entries, album="album"):
    path = root / album / f"{name}.json"
    path.parent.mkdir(parents=True, exist_ok=True)
    song = {"title": name, "pages": [1], "sections": [{"bars": [[e] for e in entries]}]}
    save_document(path, {"document": {"title": "Album"}, "songs": [song]})
    return path


@pytest.fixture
def library(tmp_path, monkeypatch):
    root = tmp_path / "songs"
    root.mkdir()
    monkeypatch.setattr(routes, "CACHE_ROOT", tmp_path / "cache")
    monkeypatch.setattr(routes, "_EDITED_FILES", set())
    monkeypatch.setattr(routes, "_RECOVERY_ERRORS", {})
    monkeypatch.setattr(routes, "_INDEXES", {})
    monkeypatch.setattr(server, "PDF_DIR", None)
    monkeypatch.setattr(server, "READING_PROPOSALS", {})
    for cache in (qa_review._CACHE, queue._DOCS, queue._SCANS, queue._ROWS):
        cache.clear()
    return root


@pytest.fixture
def scans(library, tmp_path, monkeypatch):
    """A source PDF whose page prints one PRINTED diagram; returns the pages read."""
    pdfs = tmp_path / "pdf"
    pdfs.mkdir()
    pdf = pdfs / "album.pdf"
    pdf.write_bytes(b"pdf")
    reads = []

    def diagrams(_reader, _pdf, page):
        assert not server._SONG_WRITE_LOCK.locked()
        reads.append(page)
        return [{"box": [10, 20, 30, 50], "decoded": DECODED, "error": None}]

    monkeypatch.setattr(server, "PDF_DIR", pdfs)
    monkeypatch.setattr(shapes.audit_voicings, "pdf_for_album", lambda *_: pdf)
    monkeypatch.setattr(shapes._SourceReader, "diagrams", diagrams)
    return reads


def _call(root, method, url, body=None, **scope):
    url += ("&" if "?" in url else "?") + urlencode(scope)
    status, ctype, payload, *_ = server.handle(method, url, json.dumps(body).encode(), root)
    return status, json.loads(payload) if ctype == "application/json" else payload


def _queue(root, **scope):
    status, body = _call(root, "GET", "/api/review/queue", **scope)
    assert status == 200, body
    return body


def _open(root, group_id, **scope):
    status, body = _call(root, "GET", f"/api/review/groups/{group_id}", **scope)
    assert status == 200, body
    return body


def _decide(root, detail, decision, selected=None, scope=None, **change):
    if selected is None:
        selected = [row["id"] for row in detail["occurrences"]]
    body = {
        "group_id": detail["id"],
        "revision": detail["revision"],
        "selected": selected,
        "decision": decision,
        **change,
    }
    return _call(root, "POST", "/api/review/decisions", body, **(scope or {}))


def _first(root, **scope):
    return _open(root, _queue(root, **scope)["groups"][0]["id"], **scope)


def _bytes(root):
    return {path: path.read_bytes() for path in root.glob("*/*.json")}


def _stored(path, bar=0):
    return load_document(path)["songs"][0]["sections"][0]["bars"][bar][0]


def _history(root):
    return routes._cache_path(root) / "batches"


def test_every_chord_is_listed_without_pdfs_and_evidence_is_honest(library, monkeypatch):
    exclusion = {"rejected": ["a" * 64], "voicing": OTHER}
    path = _write(
        library,
        "one",
        _entry(),
        _entry("%", None, None),
        _entry("G7", None, None),
        _entry("Am7", shape_exclusion=exclusion),
        _entry("C6"),
        _entry("??", OTHER, OTHER),
    )
    proposal = {
        "coordinate": "0:4:0",
        "chord": "C6",
        "editorial": OTHER,
        "printed": PRINTED,
        "page": 3,
    }
    overlay = {"revision": file_sha256(path), "entries": [proposal]}
    monkeypatch.setattr(server, "READING_PROPOSALS", {("album", "one.json"): overlay})

    body = _queue(library, album="album", file="one.json")
    groups = {group["chord"]: group for group in body["groups"]}
    assert list(groups) == ["Dm7", "G7", "Am7", "C6", "??"]
    assert {name: group["evidence"] for name, group in groups.items()} == {
        "Dm7": "printed_only",
        "G7": "none",
        "Am7": "excluded",
        "C6": "provisional",
        "??": "printed_only",
    }
    assert groups["Dm7"]["reasons"] == ["print_differs", "unscanned"]
    assert "missing_voicing" in groups["G7"]["reasons"]
    assert "invalid_name" in groups["??"]["reasons"]
    assert body["counts"] == {"total": 5, "open": 5, "deferred": 0, "reviewed": 0, "unscanned": 5}
    assert body["scan"] == {"songs": 1, "checked": 0}
    for group in groups.values():
        assert group["shape_id"] is None and group["sample"]["crop_url"] is None
        assert group["sample"]["scan_checked"] is False


def test_groups_need_the_same_name_fingering_and_print(library):
    _write(library, "a", _entry(), _entry("F6"), _entry(voicing=PRINTED))
    _write(library, "b", _entry(), _entry(printed=None))
    body = _queue(library)
    assert body["filtered"] == {"groups": 4, "entries": 5}
    assert max(group["entries"] for group in body["groups"]) == 2
    keys = {(g["printed"], g["chord"], g["voicing"]) for g in body["groups"]}
    assert len(keys) == 4


def test_scan_match_is_found_per_song_and_survives_decisions(library, scans, monkeypatch):
    _write(library, "one", _entry())
    _write(library, "two", _entry(), _entry("%", None, None))
    monkeypatch.setattr(routes, "_get_index", lambda *_: pytest.fail("indexed the library"))

    wide = _queue(library)
    assert scans == [] and wide["scan"] == {"songs": 2, "checked": 0}
    scope = {"album": "album", "file": "one.json"}
    detail = _first(library, **scope)
    assert detail["evidence"] == "scan" and detail["shape_id"].startswith("shape-")
    row = detail["occurrences"][0]
    assert (row["page"], row["basis"], row["scan_checked"]) == (1, "legacy_exact_count", True)
    assert "box" not in json.dumps(detail) and "pdf" not in json.dumps(detail)

    import diagram_reader

    monkeypatch.setattr(diagram_reader, "load_page_image", lambda *_: np.zeros((80, 60)))
    status, image = _call(library, "GET", row["crop_url"])
    assert status == 200 and image.startswith(b"\x89PNG")

    assert _decide(library, detail, "confirm", scope=scope)[0] == 200
    assert _call(library, "GET", row["crop_url"])[0] == 404
    wide = _queue(library, status="all")
    assert wide["scan"]["checked"] == 1
    assert {g["evidence"]: g["status"] for g in wide["groups"]} == {
        "scan": "reviewed",
        "printed_only": "open",
    }
    assert scans == [1]


def test_current_shapes_index_is_reused_and_busy_pdfs_do_not_block(library, scans, monkeypatch):
    _write(library, "one", _entry())
    monkeypatch.setattr(queue, "PDF_WAIT_SECONDS", 0.01)
    scope = {"album": "album", "file": "one.json"}
    with server._PDF_LOCK:
        body = _queue(library, **scope)
    assert body["scan"]["checked"] == 0 and body["groups"][0]["evidence"] == "printed_only"
    routes._get_index(library, server.PDF_DIR, server._PDF_LOCK)
    reads = len(scans)
    assert _queue(library)["groups"][0]["evidence"] == "scan"
    assert len(scans) == reads


def test_confirm_keeps_a_fingering_that_differs_from_print(library):
    path = _write(library, "one", _entry(text="lyric"))
    before = path.read_bytes()
    detail = _first(library)
    status, result = _decide(library, detail, "confirm")
    assert status == 200, result
    assert (result["songs"], result["entries"], result["unchanged"]) == (1, 1, 0)
    entry = _stored(path)
    review = entry.pop("chord_review")
    assert entry == _entry(text="lyric")
    assert review == {
        "status": "reviewed",
        "snapshot": {
            "chord": "Dm7",
            "voicing": OTHER,
            "voicing_printed": PRINTED,
            "observation_id": None,
        },
    }
    assert routes.requires_revision(library, "album", "one.json")
    assert not (_history(library) / result["batch_id"] / "shape.json").exists()
    assert edits.latest_shape_corrections(_history(library)) == {}
    assert _queue(library)["groups"] == []
    group = _queue(library, status="reviewed")["groups"][0]
    assert "print_differs" in group["reasons"]

    (row,) = _call(library, "GET", "/api/review/history")[1]["batches"]
    assert (row["action"], row["summary"]) == ("confirm", f"Confirmed Dm7 with {OTHER}")
    assert _call(library, "POST", f"/api/shapes/batch/{row['id']}/undo", {})[0] == 200
    assert path.read_bytes() == before
    assert _queue(library)["counts"]["open"] == 1


def test_correct_defer_and_reopen_only_change_selected_entries(library):
    one, two = _write(library, "one", _entry(), _entry()), _write(library, "two", _entry())
    untouched = two.read_bytes()
    detail = _first(library)
    chosen = [row["id"] for row in detail["occurrences"] if row["file"] == "one.json"][:1]
    status, result = _decide(library, detail, "correct", chosen, voicing=FULL)
    assert status == 200, result
    assert (_stored(one)["voicing"], _stored(one)["voicing_printed"]) == (FULL, PRINTED)
    assert _stored(one)["chord_review"]["snapshot"]["voicing"] == FULL
    assert _stored(one, 1) == _entry() and two.read_bytes() == untouched

    assert _decide(library, _first(library), "defer")[0] == 200
    assert _stored(one, 1)["chord_review"]["status"] == "deferred"
    assert _stored(one, 1)["voicing"] == OTHER
    scope = {"status": "deferred"}
    assert _decide(library, _first(library, **scope), "reopen", scope=scope)[0] == 200
    assert _stored(two) == _entry()
    batches = _call(library, "GET", "/api/review/history")[1]["batches"]
    assert [(row["action"], row["summary"]) for row in batches] == [
        ("reopen", "Reopened Dm7"),
        ("defer", "Deferred Dm7"),
        ("correct", f"Set Dm7 to {FULL}"),
    ]
    # Reopening restored the exact bytes the correction wrote, so both can be undone.
    assert [row["undoable"] for row in batches] == [True, False, True]


@pytest.mark.parametrize("layout", ["single", "same_file", "other_file"])
def test_correction_back_to_previously_approved_values_is_always_saved(library, layout):
    approved = {
        "status": "reviewed",
        "snapshot": {
            "chord": "Dm7",
            "voicing": FULL,
            "voicing_printed": PRINTED,
            "observation_id": None,
        },
    }
    # Approved with FULL, then edited to OTHER: the old snapshot is stale for now.
    first = _entry(chord_review=approved)
    songs = {
        "single": {"a": [first]},
        "same_file": {"a": [first, _entry()]},
        "other_file": {"a": [first], "b": [_entry()]},
    }[layout]
    paths = {name: _write(library, name, *entries) for name, entries in songs.items()}
    before = _bytes(library)
    total = sum(map(len, songs.values()))

    detail = _first(library)
    assert (detail["entries"], detail["status"]) == (total, "open")
    status, result = _decide(library, detail, "correct", voicing=FULL)
    assert status == 200, result
    assert (result["entries"], result["unchanged"]) == (total, 0)
    assert [row["file"] for row in result["files"]] == [f"{name}.json" for name in songs]
    for name, entries in songs.items():
        for bar in range(len(entries)):
            entry = _stored(paths[name], bar)
            assert (entry["voicing"], entry["chord_review"]) == (FULL, approved)
    assert _call(library, "POST", f"/api/shapes/batch/{result['batch_id']}/undo", {})[0] == 200
    assert _bytes(library) == before


def _diagram(pattern, columns, x):
    decoded = {**DECODED, "pattern": pattern, "dot_cols": columns}
    return {"box": [x, 20, x + 20, 50], "decoded": decoded, "error": None}


@pytest.fixture
def uneven_page(scans, monkeypatch):
    """Three diagrams: PRINTED, an extra unmatched one, then C_PRINT."""
    page = [
        _diagram("MFFFFM", [None, 0, 2, 0, 1, None], 10),
        _diagram("FFFFFF", [0, 0, 0, 0, 0, 0], 40),
        _diagram("MFFOFO", [None, 2, 1, None, 0, None], 70),
    ]
    monkeypatch.setattr(shapes._SourceReader, "diagrams", lambda *_: page)
    monkeypatch.setattr(shapes._SourceReader, "page", lambda *_: np.zeros((80, 120)))
    return page


C_PRINT = "x,3,2,0,1,0"
ONE = {"album": "album", "file": "one.json"}


def _evidence(body):
    return {g["chord"]: (g["evidence"], g["sample"]["basis"]) for g in body["groups"]}


def test_unique_alignment_is_review_evidence_but_not_a_shapes_match(library, uneven_page):
    path = _write(library, "one", _entry(), _entry("C", C_PRINT, C_PRINT))
    index = routes._get_index(library, server.PDF_DIR, server._PDF_LOCK)
    assert index.groups == {}

    # An empty Shapes result is shown as unchecked and does not mask the fallback.
    wide = _queue(library)
    assert wide["scan"]["checked"] == 0
    assert _evidence(wide)["C"] == ("printed_only", None)
    assert not wide["groups"][0]["sample"]["scan_checked"]

    body = _queue(library, **ONE)
    aligned = ("scan", "legacy_unique_alignment")
    assert _evidence(body) == {"Dm7": aligned, "C": aligned}
    assert body["scan"]["checked"] == 1 and body["counts"]["unscanned"] == 0
    assert len({g["sample"]["crop_url"] for g in body["groups"]}) == 2
    assert _evidence(_queue(library)) == _evidence(body)

    detail = _open(library, body["groups"][0]["id"], **ONE)
    assert _decide(library, detail, "confirm", scope=ONE)[0] == 200
    assert _evidence(_queue(library, status="all")) == _evidence(body)
    assert _stored(path)["voicing_printed"] == PRINTED
    assert routes._get_index(library, server.PDF_DIR, server._PDF_LOCK).groups == {}


def test_alignment_skips_excluded_ambiguous_unprinted_and_reordered_chords(library, uneven_page):
    exclusion = {"rejected": ["a" * 64], "voicing": PRINTED}
    _write(library, "one", _entry(shape_exclusion=exclusion), _entry("C", C_PRINT, C_PRINT))
    evidence = _evidence(_queue(library, **ONE))
    assert evidence["Dm7"] == ("excluded", None) and evidence["C"][0] == "scan"

    # Two chords could own the one PRINTED diagram; the C matches by fingering only.
    ambiguous = [_entry(), _entry("F6"), _entry("C", C_PRINT, None), _entry("G", FULL, None)]
    _write(library, "two", *ambiguous)
    evidence = _evidence(_queue(library, album="album", file="two.json"))
    assert {value[0] for value in evidence.values()} == {"printed_only", "none"}

    path = _write(library, "three", _entry(), _entry("C", C_PRINT, C_PRINT))
    doc = load_document(path)
    doc["_meta"] = {"legacy_scan_order_changed": True}
    save_document(path, doc, overwrite=True)
    body = _queue(library, album="album", file="three.json")
    assert {value[0] for value in _evidence(body).values()} == {"printed_only"}


def test_alignment_leaves_observed_songs_alone(library, uneven_page):
    path = _write(library, "one", _entry(), _entry("C", C_PRINT, C_PRINT))
    doc = attach_observations(load_document(path), {"kind": "test"})
    del doc["songs"][0]["sections"][0]["bars"][1][0]["observation_id"]
    save_document(path, doc, overwrite=True)
    body = _queue(library, **ONE)
    assert {value[0] for value in _evidence(body).values()} == {"printed_only"}


def test_failed_alignment_is_retried_and_never_hides_current_matches(
    library, uneven_page, monkeypatch
):
    _write(library, "one", _entry(), _entry("C", C_PRINT, C_PRINT))

    def unreadable(*_args):
        raise RuntimeError("page unavailable")

    align = shapes._aligned_review_matches
    monkeypatch.setattr(shapes, "_aligned_review_matches", unreadable)
    body = _queue(library, **ONE)
    assert body["scan"] == {"songs": 1, "checked": 0}
    monkeypatch.setattr(shapes, "_aligned_review_matches", align)
    assert _queue(library, **ONE)["scan"]["checked"] == 1

    # With equal counts every chord matches directly and alignment is not needed.
    uneven_page.pop(1)
    monkeypatch.setattr(shapes, "_aligned_review_matches", unreadable)
    queue._SCANS.clear()
    queue._ROWS.clear()
    body = _queue(library, **ONE)
    assert body["scan"]["checked"] == 1
    assert {basis for _, basis in _evidence(body).values()} == {"legacy_exact_count"}


def test_current_matches_win_and_their_crops_are_not_reused(library, uneven_page, monkeypatch):
    path = _write(library, "one", _entry(), _entry("C", C_PRINT, C_PRINT))
    song_matches = shapes._song_matches

    def current(position, x):
        def matches(reader, doc, album, song_file, sha, song_index):
            assert song_matches(reader, doc, album, song_file, sha, song_index) == []
            row = shapes._occurrence(
                album=album,
                song_file=song_file,
                document_sha=sha,
                song=doc["songs"][0],
                song_index=0,
                position=position,
                entry=_stored(path, position[1]),
                pdf=server.PDF_DIR / "album.pdf",
                pdf_sha="0" * 64,
                page=1,
                box=[x, 20, x + 20, 50],
                basis=shapes.RECORDED_BASIS,
                editable=True,
            )
            return [(shapes._visual_shape(uneven_page[0]["decoded"]), row)]

        return matches

    def bases():
        queue._SCANS.clear()
        queue._ROWS.clear()
        return {name: basis for name, (_, basis) in _evidence(_queue(library, **ONE)).items()}

    # The first chord keeps its own match; the second still gets its alignment.
    monkeypatch.setattr(shapes, "_song_matches", current((0, 0, 0), 10))
    assert bases() == {"Dm7": "recorded_evidence", "C": "legacy_unique_alignment"}
    # The first chord already uses the second's diagram, so it is not shown twice.
    monkeypatch.setattr(shapes, "_song_matches", current((0, 0, 0), 70))
    assert bases() == {"Dm7": "recorded_evidence", "C": None}


def test_mixed_statuses_are_scoped_and_repeat_decisions_are_not_rewritten(library):
    paths = [_write(library, name, _entry()) for name in "abc"]
    detail = _first(library)
    assert _decide(library, detail, "confirm", [detail["occurrences"][0]["id"]])[0] == 200
    detail = _first(library)
    assert _decide(library, detail, "defer", [detail["occurrences"][0]["id"]])[0] == 200

    scope = {"status": "all"}
    detail = _first(library, **scope)
    assert detail["status"] == "mixed"
    assert detail["statuses"] == {"open": 1, "deferred": 1, "reviewed": 1}
    for status in ("open", "deferred", "reviewed"):
        body = _queue(library, status=status)
        assert body["filtered"]["entries"] == 1
        assert body["counts"]["total"] == 3

    reviewed = paths[0].read_bytes()
    status, result = _decide(library, detail, "confirm", scope=scope)
    assert status == 200 and (result["entries"], result["unchanged"]) == (2, 1)
    assert paths[0].read_bytes() == reviewed
    status, body = _decide(library, _first(library, **scope), "confirm", scope=scope)
    assert status == 409 and body["code"] == "conflict"


def test_later_edit_reopens_a_decision_without_erasing_it(library):
    path = _write(library, "one", _entry())
    assert _decide(library, _first(library), "confirm")[0] == 200
    doc = load_document(path)
    doc["songs"][0]["sections"][0]["bars"][0][0]["chord"] = "F6"
    save_document(path, doc, overwrite=True)
    detail = _first(library)
    assert (detail["chord"], detail["status"]) == ("F6", "open")
    assert _decide(library, detail, "reopen")[0] == 200
    assert "chord_review" not in _stored(path)


def test_unsafe_selections_change_nothing(library):
    _write(library, "a", _entry(), _entry("F6"))
    _write(library, "b", _entry())
    detail = _first(library)
    ids = [row["id"] for row in detail["occurrences"]]
    assert len(ids) == 2
    foreign = next(g for g in _queue(library)["groups"] if g["chord"] == "F6")["sample"]["id"]
    scope = {"album": "album", "file": "a.json"}
    scoped = _open(library, detail["id"], **scope)
    before = _bytes(library)

    def refused(expected, code, *args, **kwargs):
        got, body = _decide(library, *args, **kwargs)
        assert (got, body["code"]) == (expected, code), body

    refused(400, "invalid_request", detail, "confirm", [])
    refused(400, "invalid_request", detail, "confirm", [ids[0], ids[0]])
    refused(400, "invalid_request", detail, "confirm", ["x"] * (routes.MAX_SELECTION + 1))
    refused(400, "invalid_request", detail, "approve")
    refused(400, "invalid_request", detail, "correct")
    refused(400, "invalid_request", detail, "correct", voicing=None)
    refused(400, "invalid_request", detail, "confirm", voicing=PRINTED)
    refused(400, "invalid_request", detail, "confirm", status="all")
    refused(409, "foreign_selection", detail, "confirm", [ids[0], foreign])
    refused(409, "stale_revision", detail, "confirm", scope=scope)
    refused(409, "stale_revision", {**detail, "revision": "0" * 64}, "confirm")
    other = next(i for i in ids if i != scoped["occurrences"][0]["id"])
    refused(409, "foreign_selection", scoped, "confirm", [other], scope=scope)
    refused(409, "conflict", detail, "correct", voicing=OTHER)
    refused(409, "conflict", detail, "correct", voicing="1,2,3")
    refused(409, "conflict", detail, "correct", chord="C")
    refused(404, "not_found", {**detail, "id": "review-" + "0" * 24}, "confirm")
    assert _bytes(library) == before and not _history(library).exists()


def test_song_changed_after_the_check_is_named_and_nothing_is_written(library, monkeypatch):
    _write(library, "a", _entry())
    changed = _write(library, "b", _entry())
    detail = _first(library)
    apply = edits.apply_review_decision

    def race(*args, **kwargs):
        doc = load_document(changed)
        doc["songs"][0]["note"] = "Edited elsewhere"
        save_document(changed, doc, overwrite=True)
        race.before = _bytes(library)
        return apply(*args, **kwargs)

    import qa_review_routes

    monkeypatch.setattr(qa_review_routes, "apply_review_decision", race)
    status, body = _decide(library, detail, "confirm")
    assert (status, body["code"]) == (409, "stale_revision")
    assert body["stale"] == [{"album": "album", "file": "b.json"}]
    assert _bytes(library) == race.before and not _history(library).exists()


def test_failed_write_rolls_back_and_interrupted_decision_recovers(library, monkeypatch):
    for name in "ab":
        _write(library, name, _entry())
    before = _bytes(library)
    save = edits.save_document

    def fail_second(path, *args, **kwargs):
        if path.name == "b.json":
            raise OSError("disk full")
        save(path, *args, **kwargs)

    monkeypatch.setattr(edits, "save_document", fail_second)
    assert _decide(library, _first(library), "confirm")[0] == 409
    assert _bytes(library) == before
    monkeypatch.setattr(edits, "save_document", save)

    result = _decide(library, _first(library), "defer")[1]
    state = _history(library) / result["batch_id"] / "state.json"
    state.write_text('{"state": "prepared"}')
    assert "Recovered 1" in routes.recover_library(library, server._SONG_WRITE_LOCK)
    assert _bytes(library) == before
    monkeypatch.setattr(routes, "_RECOVERY_ERRORS", {library.resolve(): "conflict"})
    status, body = _decide(library, _first(library), "confirm")
    assert (status, body["code"]) == (409, "recovery_pending")


def _fail_publishing(monkeypatch, should_fail):
    """Fail journal, restore and undo writes for which ``should_fail(path)`` is true."""
    publish = edits.publish_bytes

    def flaky(path, payload, **kwargs):
        if should_fail(path):
            raise OSError(f"injected failure: {path}")
        publish(path, payload, **kwargs)

    monkeypatch.setattr(edits, "publish_bytes", flaky)


def _fail_saving(monkeypatch, name):
    save = edits.save_document

    def flaky(path, *args, **kwargs):
        if path.name == name:
            raise OSError("injected failure")
        save(path, *args, **kwargs)

    monkeypatch.setattr(edits, "save_document", flaky)


def _write_requests(root, batch_id="shape-" + "0" * 32):
    """One request for every route that writes songs."""
    path = root / "album" / "a.json"
    song = "/api/song/album/a.json"
    return {
        "song": lambda: _call(root, "POST", song, load_document(path), revision=file_sha256(path)),
        "song without revision": lambda: _call(root, "POST", song, load_document(path)),
        "review": lambda: _decide(
            root, _first(root, status="all"), "defer", scope={"status": "all"}
        ),
        "undo": lambda: _call(root, "POST", f"/api/shapes/batch/{batch_id}/undo", {}),
        "apply": lambda: _call(root, "POST", "/api/shapes/group/apply", {"selected": ["x"]}),
        "exclude": lambda: _call(root, "POST", "/api/shapes/group/exclude", {"selected": ["x"]}),
    }


def _assert_all_writes_blocked(root, batch_id="shape-" + "0" * 32):
    before = _bytes(root)
    for name, send in _write_requests(root, batch_id).items():
        status, body = send()
        assert (status, body.get("code")) == (409, "recovery_pending"), (name, body)
    assert _bytes(root) == before
    status, history = _call(root, "GET", "/api/review/history")
    assert status == 200 and not any(row["undoable"] for row in history["batches"])


def test_incomplete_rollback_is_reported_and_blocks_every_later_write(library, monkeypatch):
    first, second = (_write(library, name, _entry()) for name in "ab")
    before = _bytes(library)
    detail = _first(library)
    with monkeypatch.context() as patch:
        _fail_saving(patch, "b.json")
        _fail_publishing(patch, lambda path: path == first)
        status, body = _decide(library, detail, "confirm")

    assert (status, body["code"]) == (409, "recovery_pending")
    assert "Some songs may still contain it: album/a.json" in body["error"]
    assert str(library) not in body["error"]
    assert first.read_bytes() != before[first] and second.read_bytes() == before[second]
    _assert_all_writes_blocked(library)
    # A restart must not guess about a rollback that is recorded as failed.
    assert "manual recovery" in routes.recover_library(library, server._SONG_WRITE_LOCK)
    _assert_all_writes_blocked(library)


def test_unrecorded_rollback_blocks_writes_until_safe_recovery(library, monkeypatch):
    for name in "ab":
        _write(library, name, _entry())
    before = _bytes(library)
    detail = _first(library)
    with monkeypatch.context() as patch:
        _fail_saving(patch, "b.json")
        # Creating "prepared" works; recording the rollback does not.
        _fail_publishing(patch, lambda path: path.name == "state.json" and path.exists())
        status, body = _decide(library, detail, "confirm")
        assert (status, body["code"]) == (409, "recovery_pending")
        assert "reversed in every song" in body["error"]
        assert _bytes(library) == before
        _assert_all_writes_blocked(library)
        # Recovery that cannot be recorded either must keep the guard.
        assert "needs attention" in routes.recover_library(library, server._SONG_WRITE_LOCK)
        _assert_all_writes_blocked(library)

    assert "Recovered 1" in routes.recover_library(library, server._SONG_WRITE_LOCK)
    assert _bytes(library) == before
    assert _decide(library, _first(library), "confirm")[0] == 200


def test_incomplete_undo_is_reported_and_blocks_every_later_write(library, monkeypatch):
    first, second = (_write(library, name, _entry()) for name in "ab")
    before = _bytes(library)
    batch_id = _decide(library, _first(library), "confirm")[1]["batch_id"]
    after = _bytes(library)
    song_writes = []

    def after_first_song(path):
        if path in after:
            song_writes.append(path)
        return path in after and len(song_writes) > 1

    with monkeypatch.context() as patch:
        _fail_publishing(patch, after_first_song)
        status, body = _write_requests(library, batch_id)["undo"]()

    assert song_writes == [first, second, first]
    assert (status, body["code"]) == (409, "recovery_pending")
    assert "Some songs may already be undone while others are not: album/a.json" in body["error"]
    assert _bytes(library) == {first: before[first], second: after[second]}
    _assert_all_writes_blocked(library, batch_id)


def test_reversed_undo_stays_usable_unless_it_cannot_be_recorded(library, monkeypatch):
    for name in "ab":
        _write(library, name, _entry())
    before = _bytes(library)
    batch_id = _decide(library, _first(library), "confirm")[1]["batch_id"]
    after = _bytes(library)
    undo = _write_requests(library, batch_id)["undo"]
    state = _history(library) / batch_id / "state.json"

    with monkeypatch.context() as patch:
        _fail_publishing(patch, lambda path: path.name == "b.json")
        status, body = undo()
    assert status == 409 and "code" not in body and "was not undone" in body["error"]
    assert _bytes(library) == after and json.loads(state.read_text()) == {"state": "applied"}

    # Nothing started: the journal still correctly says the batch is applied.
    with monkeypatch.context() as patch:
        _fail_publishing(patch, lambda path: path == state)
        status, body = undo()
    assert status == 409 and "code" not in body
    assert _bytes(library) == after

    with monkeypatch.context() as patch:
        _fail_publishing(
            patch,
            lambda path: path.name == "b.json" or path == state and "undoing" in state.read_text(),
        )
        status, body = undo()
    assert (status, body["code"]) == (409, "recovery_pending")
    assert "still contain the change" in body["error"]
    assert _bytes(library) == after
    _assert_all_writes_blocked(library, batch_id)
    assert "Recovered 1" in routes.recover_library(library, server._SONG_WRITE_LOCK)
    assert _bytes(library) == before
    assert _decide(library, _first(library), "defer")[0] == 200


@pytest.mark.parametrize("removable", [True, False])
def test_failed_preparation_never_leaves_an_armed_batch(library, monkeypatch, removable):
    _write(library, "a", _entry())
    before = _bytes(library)
    detail = _first(library)
    chmod, unlink = edits.os.chmod, type(library).unlink

    def fail_chmod(path, mode):
        if getattr(path, "name", "") == "state.json":
            raise OSError("injected failure")
        chmod(path, mode)

    def fail_unlink(path, **kwargs):
        if path.name == "state.json":
            raise OSError("injected failure")
        unlink(path, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(edits.os, "chmod", fail_chmod)
        if not removable:
            patch.setattr(type(library), "unlink", fail_unlink)
        status, body = _decide(library, detail, "confirm")

    assert _bytes(library) == before
    assert status == 409
    if removable:
        assert body["code"] == "conflict" and not list(_history(library).glob("*/state.json"))
        assert _decide(library, _first(library), "confirm")[0] == 200
    else:
        assert body["code"] == "recovery_pending"
        _assert_all_writes_blocked(library)
        assert "Recovered 1" in routes.recover_library(library, server._SONG_WRITE_LOCK)
        assert _decide(library, _first(library), "confirm")[0] == 200


def test_batch_id_collision_leaves_the_existing_batch_alone(library, monkeypatch):
    _write(library, "a", _entry())
    batch_id = _decide(library, _first(library), "confirm")[1]["batch_id"]
    songs = _bytes(library)
    batch = _history(library) / batch_id
    saved = {path.name: path.read_bytes() for path in batch.iterdir()}
    assert "state.json" in saved
    detail = _first(library, status="all")
    with monkeypatch.context() as patch:
        patch.setattr(edits.secrets, "token_hex", lambda _size: batch_id.removeprefix("shape-"))
        status, body = _decide(library, detail, "defer", scope={"status": "all"})

    assert (status, body["code"]) == (409, "conflict")
    assert {path.name: path.read_bytes() for path in batch.iterdir()} == saved
    assert _bytes(library) == songs
    assert _write_requests(library, batch_id)["undo"]()[0] == 200


@pytest.mark.parametrize("name", ["song", "review", "undo", "apply", "exclude"])
def test_requests_waiting_behind_a_failed_batch_recheck_inside_the_lock(
    library, tmp_path, monkeypatch, name
):
    path = _write(library, "a", _entry())
    batch_id = _decide(library, _first(library), "confirm")[1]["batch_id"]
    before = _bytes(library)
    row = {"id": "x", "label": "Dm7"}
    group = {"id": "group", "voicing": OTHER, "occurrences": [row]}
    if name in ("apply", "exclude"):  # The other routes need no Shapes index.
        monkeypatch.setattr(server, "PDF_DIR", tmp_path)
        monkeypatch.setattr(
            routes, "_get_index", lambda *_: routes.Index((), {"group": group}, {"x": row}, {})
        )
    monkeypatch.setattr(compat, "check_shape_names", lambda *_a, **_k: None)
    for writer in ("apply_shape_batch", "exclude_shape_batch", "undo_shape_batch"):
        monkeypatch.setattr(edits, writer, lambda *_a, **_k: pytest.fail("wrote anyway"))
    entered = []

    class FailedWhileWaiting:
        """The previous holder's batch failed after this request's first check."""

        def __enter__(self):
            assert routes.recovery_problem(library) is None
            routes._RECOVERY_ERRORS[library.resolve()] = "Synthetic failure."
            entered.append(name)

        def __exit__(self, *_exc):
            return False

    monkeypatch.setattr(server, "_SONG_WRITE_LOCK", FailedWhileWaiting())
    status, body = _write_requests(library, batch_id)[name]()
    assert entered == [name]
    assert (status, body.get("code")) == (409, "recovery_pending"), body
    assert _bytes(library) == before and path.exists()


def test_history_checks_recovery_inside_the_lock(library, monkeypatch):
    _write(library, "a", _entry())
    assert _decide(library, _first(library), "confirm")[0] == 200
    rows = qa_review._history_rows

    def check(root, window, writable):
        assert server._SONG_WRITE_LOCK.locked()
        return rows(root, window, writable)

    window = qa_review._load_window

    def fail_meanwhile(*args):
        routes._RECOVERY_ERRORS[library.resolve()] = "Synthetic failure."
        return window(*args)

    monkeypatch.setattr(qa_review, "_history_rows", check)
    monkeypatch.setattr(qa_review, "_load_window", fail_meanwhile)
    (row,) = _call(library, "GET", "/api/review/history")[1]["batches"]
    assert (row["state"], row["undoable"]) == ("applied", False)


def test_history_flags_pending_recovery_even_when_no_batch_is_listed(library):
    empty = {"batches": [], "truncated": False}
    assert _call(library, "GET", "/api/review/history") == (200, empty)
    routes._RECOVERY_ERRORS[library.resolve()] = "Synthetic failure."
    flagged = {**empty, "recovery_pending": True}
    assert _call(library, "GET", "/api/review/history") == (200, flagged)


def test_group_summary_lists_every_song_title_once(library):
    _write(library, "Alpha", _entry(), _entry())
    _write(library, "Beta", _entry())
    (group,) = _queue(library)["groups"]
    assert group["sample"]["title"] == "Alpha"
    assert group["titles"] == ["Alpha", "Beta"]
    assert _open(library, group["id"])["titles"] == ["Alpha", "Beta"]


def test_name_check_runs_outside_the_write_lock(library, monkeypatch):
    _write(library, "one", _entry())
    calls = []
    monkeypatch.setattr(
        compat,
        "check_shape_names",
        lambda *args, **kwargs: calls.append((args, kwargs, server._SONG_WRITE_LOCK.locked())),
    )
    assert _decide(library, _first(library), "correct", chord="Dm7/A")[0] == 200
    assert calls == [((["Dm7/A"], OTHER), {"explicit": True}, False)]


@pytest.mark.parametrize("use_fallback", [False, True])
def test_unvoiced_rename_needs_a_strictly_valid_name(library, monkeypatch, use_fallback):
    path = _write(library, "one", _entry("Dm7", None, None))
    before = path.read_bytes()
    node, locked = compat._node_results, []

    def results(names, voicing):
        locked.append(server._SONG_WRITE_LOCK.locked())
        return None if use_fallback else node(names, voicing)

    monkeypatch.setattr(compat, "_node_results", results)
    detail = _first(library)
    for name in ("C???", "Cfoo", "C77/9garbage"):
        status, body = _decide(library, detail, "correct", chord=name)
        assert (status, body["code"]) == (409, "conflict"), name
    assert path.read_bytes() == before and not _history(library).exists()
    assert _decide(library, detail, "correct", chord="Cm7/9")[0] == 200
    assert _stored(path)["chord"] == "Cm7/9" and "voicing" not in _stored(path)
    assert locked == [False] * 4


def test_oversized_correction_text_is_refused_before_any_check(library, monkeypatch):
    path = _write(library, "one", _entry())
    before = path.read_bytes()
    detail = _first(library)
    monkeypatch.setattr(compat, "_node_results", lambda *_: pytest.fail("ran the name check"))
    for change in ({"chord": "C" * 65}, {"voicing": "0" * 5000}, {"voicing": OTHER + ",x,x,x,x"}):
        status, body = _decide(library, detail, "correct", **change)
        assert (status, body["code"]) == (400, "invalid_request")
    assert _decide(library, detail, "correct", voicing="001,x,x,x,x,x")[0] == 409
    assert path.read_bytes() == before and not _history(library).exists()


def _refused_as_too_large(library, detail, decision="confirm"):
    before = _bytes(library)
    status, body = _decide(library, detail, decision)
    assert (status, body["code"]) == (409, "conflict") and "Select fewer" in body["error"]
    assert _bytes(library) == before and not _history(library).exists()


def test_oversized_songs_are_refused_before_they_are_read(library, monkeypatch):
    path = _write(library, "one", _entry())
    detail = _first(library)
    monkeypatch.setattr(edits, "MAX_REVIEW_BYTES", path.stat().st_size - 1)
    monkeypatch.setattr(edits, "_sha256", lambda _payload: pytest.fail("read the song"))
    _refused_as_too_large(library, detail)


def test_limits_count_the_real_expanded_snapshot_and_manifest(library, monkeypatch):
    path = _write(library, "one", _entry())
    # Compact on disk; saving expands it far beyond twice the original size.
    path.write_text(json.dumps(load_document(path), separators=(",", ":")))
    small = path.stat().st_size
    detail = _first(library)
    with monkeypatch.context() as patch:
        patch.setattr(edits, "MAX_REVIEW_BYTES", 2 * small)
        _refused_as_too_large(library, detail)

    # Measure one accepted batch, then allow exactly that much and one byte less.
    result = _decide(library, detail, "confirm")[1]
    manifest = _history(library) / result["batch_id"] / "manifest.json"
    manifest_size, snapshots = manifest.stat().st_size, small + path.stat().st_size
    assert snapshots > 2 * small
    edits.undo_shape_batch(library, _history(library), result["batch_id"])
    shutil.rmtree(_history(library))
    for name, exact in (("MAX_REVIEW_BYTES", snapshots), ("MAX_MANIFEST_BYTES", manifest_size)):
        with monkeypatch.context() as patch:
            patch.setattr(edits, name, exact - 1)
            _refused_as_too_large(library, detail)
            patch.setattr(edits, name, exact)
            patch.setattr(qa_review, "MAX_MANIFEST", manifest_size)
            batch_id = _decide(library, detail, "confirm")[1]["batch_id"]
            (row,) = _call(library, "GET", "/api/review/history")[1]["batches"]
            assert row["undoable"]
            assert _call(library, "POST", f"/api/shapes/batch/{batch_id}/undo", {})[0] == 200
        shutil.rmtree(_history(library))


def test_serialization_stops_at_the_limit_and_matches_saved_bytes(library):
    path = _write(library, "one", _entry(text="não"))
    doc = load_document(path)
    saved = path.read_bytes()
    assert edits._serialized_document(doc, len(saved)) == saved
    with pytest.raises(edits.ShapeEditError, match="too large"):
        edits._serialized_document(doc, len(saved) - 1)


def test_pages_are_bounded_and_cursors_are_tied_to_revision_and_scope(library):
    names = ["C", "D", "E"]
    path = _write(library, "one", *[_entry(name) for name in names], _entry("C"))
    first = _queue(library, limit=2)
    second = _queue(library, limit=2, cursor=first["next_cursor"])
    assert second["next_cursor"] is None
    ids = [group["id"] for group in first["groups"] + second["groups"]]
    assert len(set(ids)) == 3
    group_id = next(g["id"] for g in first["groups"] + second["groups"] if g["chord"] == "C")
    detail = _open(library, group_id, limit=1)
    rest = _open(library, group_id, limit=1, cursor=detail["next_cursor"])
    assert detail["entries"] == rest["entries"] == 2 and rest["next_cursor"] is None
    assert detail["occurrences"][0]["id"] != rest["occurrences"][0]["id"]

    url = "/api/review/queue"
    assert _call(library, "GET", url, cursor="junk")[0] == 400
    assert _call(library, "GET", url, cursor=detail["next_cursor"])[0] == 400
    assert _call(library, "GET", url, limit="x")[0] == 400
    cursor = first["next_cursor"]
    assert _call(library, "GET", url, cursor=cursor, status="all")[1]["code"] == "stale_revision"
    doc = load_document(path)
    doc["songs"][0]["note"] = "changed"
    save_document(path, doc, overwrite=True)
    assert _call(library, "GET", url, cursor=cursor)[1]["code"] == "stale_revision"
    group_url = f"/api/review/groups/{group_id}"
    assert _call(library, "GET", group_url, revision=first["revision"])[0] == 409
    assert _call(library, "GET", group_url, cursor=detail["next_cursor"])[0] == 409


def test_scope_paths_are_safe_and_bad_files_do_not_hide_others(library, tmp_path):
    _write(library, "one", _entry())
    (library / "album" / "bad.json").write_text("{")
    outside = _write(tmp_path / "outside", "x", _entry())
    (library / "album" / "link.json").symlink_to(outside)
    body = _queue(library, album="album")
    assert body["counts"]["total"] == 1
    assert body["unreadable"] == [{"album": "album", "file": "bad.json"}]
    url = "/api/review/queue"
    for scope, expected in (
        ({"file": "one.json"}, 400),
        ({"status": "done"}, 400),
        ({"album": ".."}, 404),
        ({"album": "missing"}, 404),
        ({"album": "album", "file": "../x.json"}, 404),
        ({"album": "album", "file": "link.json"}, 404),
        ({"album": "album", "file": "bad.json"}, 422),
    ):
        status, body = _call(library, "GET", url, **scope)
        assert status == expected, scope
        assert str(tmp_path) not in json.dumps(body)


def test_reading_the_queue_never_writes(library):
    path = _write(library, "one", _entry())
    before = copy.deepcopy(_bytes(library)), path.stat().st_mtime_ns
    _first(library, status="all")
    assert (_bytes(library), path.stat().st_mtime_ns) == before
    assert not _history(library).exists()
