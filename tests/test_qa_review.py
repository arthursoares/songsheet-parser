import base64
import hashlib
import json
import threading

import pytest
import qa_review as review
import qa_server as server
import qa_shape_edits as edits
import qa_shape_routes as routes
from extraction_provenance import file_sha256, json_sha256
from songsheet_io import load_document, save_document

OLD = "0,2,0,0,3,2"
PRINTED = "0,2,x,0,3,2"
LATER = "0,2,x,0,3,3"


@pytest.fixture
def library(tmp_path, monkeypatch):
    root = tmp_path / "songs"
    monkeypatch.setattr(routes, "CACHE_ROOT", tmp_path / "cache")
    monkeypatch.setattr(routes, "_EDITED_FILES", set())
    monkeypatch.setattr(routes, "_RECOVERY_ERRORS", {})
    monkeypatch.setattr(server, "PDF_DIR", None)
    review._CACHE.clear()
    for name in ("a", "b"):
        path = root / "album" / f"{name}.json"
        path.parent.mkdir(parents=True, exist_ok=True)
        entry = {"chord": "Em9", "voicing": OLD, "voicing_printed": PRINTED, "text": "secret"}
        save_document(
            path,
            {
                "document": {"title": "Album"},
                "songs": [{"title": name, "sections": [{"bars": [[entry]]}]}],
            },
        )
    return root


def _history(root):
    return routes._cache_path(root) / "batches"


def _group(root, *names):
    rows = []
    for name in names:
        path = root / "album" / f"{name}.json"
        entry = load_document(path)["songs"][0]["sections"][0]["bars"][0][0]
        rows.append(
            {
                "id": name,
                "album": "album",
                "file": path.name,
                "title": name,
                **dict.fromkeys(("song_index", "si", "bi", "ei"), 0),
                "label": entry["chord"],
                "editorial": entry["voicing"],
                "printed": PRINTED,
                "document_sha256": file_sha256(path),
                "editable": True,
            }
        )
    return {"id": "shape-group", "voicing": PRINTED, "occurrences": rows}


def _apply(root, *names, **change):
    group = _group(root, *names)
    return edits.apply_shape_batch(root, _history(root), group, list(names), **change)["batch_id"]


def _request(root, method="GET", url="/api/review/history"):
    status, _, body, *_ = server.handle(method, url, b"{}", root)
    return status, json.loads(body)


def _rows(root):
    status, body = _request(root)
    assert status == 200, body
    return body["batches"]


def _undo(root, batch_id):
    return _request(root, "POST", f"/api/shapes/batch/{batch_id}/undo")


def test_history_is_empty_without_creating_a_journal(library):
    assert _request(library) == (200, {"batches": [], "truncated": False})
    assert not _history(library).exists()


def test_overlapping_batches_undo_newest_first(library):
    original = {p: p.read_bytes() for p in library.glob("*/*.json")}
    first = _apply(library, "a", "b")
    second = _apply(library, "a", voicing=LATER)
    third = _apply(library, "a", chord="Em7/9")

    rows = _rows(library)
    assert [row["id"] for row in rows] == [third, second, first]
    assert [row["undoable"] for row in rows] == [True, False, False]
    assert [row["blocked_by"] for row in rows] == [[], [third], [third, second]]
    assert rows[2]["summary"] == f"Set Em9 to {PRINTED}"
    assert rows[0]["summary"] == f"Renamed Em9 to Em7/9 and set fingering to {PRINTED}"
    assert (rows[2]["songs"], rows[2]["entries"]) == (2, 2)
    assert rows[2]["files"] == [{"album": "album", "file": f"{n}.json"} for n in "ab"]
    assert _undo(library, first)[0] == 409

    for batch_id in (third, second, first):
        row = next(row for row in _rows(library) if row["id"] == batch_id)
        assert row["undoable"] and row["blocked_by"] == []
        assert _undo(library, batch_id)[0] == 200
    assert {p: p.read_bytes() for p in original} == original
    assert all(row["state"] == "undone" and not row["undoable"] for row in _rows(library))


def test_disjoint_batches_undo_in_any_order(library):
    first, second = _apply(library, "a"), _apply(library, "b")
    assert all(row["undoable"] and not row["blocked_by"] for row in _rows(library))
    assert _undo(library, first)[0] == 200
    rows = _rows(library)
    assert [(row["id"], row["state"], row["undoable"]) for row in rows] == [
        (second, "applied", True),
        (first, "undone", False),
    ]
    assert _undo(library, second)[0] == 200


@pytest.mark.parametrize("missing", [False, True])
def test_song_changed_or_missing_is_not_undoable(library, missing):
    batch_id = _apply(library, "a")
    path = library / "album" / "a.json"
    if missing:
        path.unlink()
    else:
        doc = load_document(path)
        doc["songs"][0]["note"] = "Edited since"
        save_document(path, doc, overwrite=True)
    (row,) = _rows(library)
    assert (row["state"], row["undoable"], row["blocked_by"]) == ("applied", False, [])
    assert _undo(library, batch_id)[0] == 409


def test_exclusion_is_described_and_ordered_with_or_without_sidecar(library):
    first = _apply(library, "a")
    second = edits.exclude_shape_batch(library, _history(library), _group(library, "a"), ["a"])
    assert not (_history(library) / second["batch_id"] / "shape.json").exists()
    recorded = _rows(library)
    for batch in _history(library).iterdir():  # As written before batch.json existed.
        (batch / "batch.json").unlink()
    review._CACHE.clear()
    assert [row["action"] for row in _rows(library)] == ["exclude", "apply"]
    newest, oldest = recorded
    assert (newest["id"], newest["action"]) == (second["batch_id"], "exclude")
    assert newest["summary"] == "Removed scan match from Em9"
    assert (oldest["id"], oldest["action"]) == (first, "apply")
    assert oldest["blocked_by"] == [second["batch_id"]]


def _bad_name(manifest):
    manifest["files"][0]["file"] = "../../outside.json"


def _bad_snapshot(manifest):
    manifest["files"][0]["after_base64"] = "e30="


def _bad_id(manifest):
    manifest["batch_id"] = "shape-" + "0" * 32


@pytest.mark.parametrize("corrupt", [_bad_name, _bad_snapshot, _bad_id, None])
def test_malformed_batch_is_reported_safely_and_others_survive(library, corrupt):
    bad, good = _apply(library, "a"), _apply(library, "b")
    path = _history(library) / bad / "manifest.json"
    if corrupt is None:
        path.write_text("[" * 100_000)
    else:
        manifest = json.loads(path.read_text())
        corrupt(manifest)
        path.write_text(json.dumps(manifest))
    rows = {row["id"]: row for row in _rows(library)}
    assert rows[good]["undoable"]
    assert (rows[bad]["state"], rows[bad]["undoable"], rows[bad]["files"]) == (
        "unreadable",
        False,
        [],
    )


def test_unsafe_and_unarmed_directories_are_ignored(library, tmp_path):
    batch_id = _apply(library, "a")
    history = _history(library)
    (history / "notes").mkdir()
    (history / ("shape-" + "1" * 32)).mkdir()
    (history / ("shape-" + "2" * 32)).symlink_to(history / batch_id)
    assert [row["id"] for row in _rows(library)] == [batch_id]

    outside = tmp_path / "outside-state.json"
    outside.write_text('{"state": "applied"}')
    state = history / batch_id / "state.json"
    state.unlink()
    state.symlink_to(outside)
    assert _rows(library)[0]["state"] == "unreadable"


@pytest.mark.parametrize("value", ["{", "[]", '{"state": []}', '{"state": "surprise"}'])
def test_malformed_state_is_not_undoable(library, value):
    batch_id = _apply(library, "a")
    (_history(library) / batch_id / "state.json").write_text(value)
    (row,) = _rows(library)
    assert (row["state"], row["undoable"]) == ("unreadable", False)


def test_pending_recovery_makes_history_read_only(library, monkeypatch):
    _apply(library, "a")
    monkeypatch.setattr(routes, "_RECOVERY_ERRORS", {library.resolve(): "conflict"})
    (row,) = _rows(library)
    assert (row["state"], row["undoable"]) == ("applied", False)


def test_response_exposes_no_paths_snapshots_or_writes(library, tmp_path):
    _apply(library, "a")
    before = {p: (p.read_bytes(), p.stat().st_mtime_ns) for p in tmp_path.rglob("*.json")}
    (row,) = _rows(library)
    assert set(row) == {
        "id",
        "action",
        "summary",
        "songs",
        "entries",
        "created_at",
        "state",
        "undoable",
        "blocked_by",
        "files",
    }
    text = json.dumps(row)
    assert all(word not in text for word in (str(tmp_path), "secret", "sha256", "base64"))
    assert {p: (p.read_bytes(), p.stat().st_mtime_ns) for p in tmp_path.rglob("*.json")} == before


def test_limit_and_read_budget_bound_the_work(library, monkeypatch):
    ids = [_apply(library, "a"), _apply(library, "b"), _apply(library, "a", voicing=LATER)]
    status, body = _request(library, url="/api/review/history?limit=1")
    assert status == 200 and body["truncated"]
    assert [row["id"] for row in body["batches"]] == ids[:1:-1]
    assert _request(library, url="/api/review/history?limit=x")[0] == 400

    review._CACHE.clear()
    monkeypatch.setattr(review, "READ_BUDGET", 1)
    parsed = []
    parse = review._parse_manifest
    monkeypatch.setattr(review, "_parse_manifest", lambda *a: parsed.append(a) or parse(*a))
    for count in (1, 2):
        body = _request(library)[1]
        assert body["truncated"] and len(body["batches"]) == len(parsed) == count
    body = _request(library)[1]
    assert not body["truncated"] and len(body["batches"]) == len(parsed) == 3
    _request(library)
    assert len(parsed) == 3


def test_manifests_are_never_parsed_under_the_write_lock(library, monkeypatch):
    ids = [_apply(library, "a"), _apply(library, "b"), _apply(library, "a", voicing=LATER)]
    monkeypatch.setattr(review, "READ_BUDGET", 1)
    lock = threading.Lock()
    held = []
    parse = review._parse_manifest
    monkeypatch.setattr(
        review, "_parse_manifest", lambda *a: held.append(lock.locked()) or parse(*a)
    )
    for count in (1, 2, 3):
        result = review.review_history(library, _history(library), lock)
        assert [row["id"] for row in result["batches"]] == ids[::-1][:count]
        assert held == [False] * count


def test_batch_saved_between_passes_is_warmed_not_dropped(library, monkeypatch):
    first = _apply(library, "a")
    added = []
    window = review._load_window

    def race(batches, budget):
        if budget is None and not added:
            added.append(None)
            result = window(batches, budget)
            assert result
            return []
        return window(batches, budget)

    monkeypatch.setattr(review, "_load_window", race)
    assert [row["id"] for row in _rows(library)] == [first]


@pytest.mark.parametrize("damage", ["schema", "evidence"])
def test_invalid_snapshot_with_matching_digest_is_unreadable(library, damage):
    batch_id = _apply(library, "a")
    path = _history(library) / batch_id / "manifest.json"
    manifest = json.loads(path.read_text())
    saved = manifest["files"][0]
    side = "after"
    doc = json.loads(base64.b64decode(saved[f"{side}_base64"]))
    if damage == "schema":
        doc["songs"][0]["unexpected"] = True
    else:
        source = {"kind": "test"}
        doc["_meta"] = {"extraction_sources": {json_sha256(source): source}}
    payload = json.dumps(doc).encode()
    saved[f"{side}_base64"] = base64.b64encode(payload).decode()
    saved[f"{side}_sha256"] = hashlib.sha256(payload).hexdigest()
    path.write_text(json.dumps(manifest))
    # The live song has those exact bytes, so digests alone would allow undo.
    (library / "album" / "a.json").write_bytes(payload)
    (row,) = _rows(library)
    assert (row["state"], row["undoable"], row["files"]) == ("unreadable", False, [])
    assert _undo(library, batch_id)[0] == 409
