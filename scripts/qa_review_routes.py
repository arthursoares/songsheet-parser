"""HTTP contract for the review queue and its explicit, undoable decisions."""

from __future__ import annotations

import json
import re

import qa_shape_routes as shape_routes
from qa_review_queue import (
    STATUSES,
    Library,
    View,
    group_summary,
    ordered_groups,
    public_occurrence,
)
from qa_shape_edits import (
    MAX_CHORD,
    MAX_VOICING,
    REVIEW_DECISIONS,
    RecoveryRequiredError,
    ShapeEditError,
    StaleSelectionError,
    _valid_voicing,
    apply_review_decision,
)

GROUP_LIMIT = (50, 100)  # default, maximum
OCCURRENCE_LIMIT = (100, 200)
_CURSOR = re.compile(r"([0-9a-f]{64})\.(queue|review-[0-9a-f]{24})\.([1-9][0-9]{0,8})\Z")
_BODY_KEYS = {"group_id", "revision", "selected", "decision", "chord", "voicing"}
_json = shape_routes._json


class _Refused(Exception):
    def __init__(self, status: int, code: str, message: str, stale=()):
        super().__init__(message)
        self.response = _json(
            status,
            {
                "error": message,
                "code": code,
                "stale": [{"album": album, "file": file} for album, file in stale],
            },
        )


def _invalid(message: str) -> _Refused:
    return _Refused(400, "invalid_request", message)


def _stale(files=()) -> _Refused:
    return _Refused(
        409, "stale_revision", "These chords changed. Reload the review queue.", sorted(files)
    )


def _guarded(handler):
    def run(*args):
        try:
            return handler(*args)
        except _Refused as exc:
            return exc.response
        except StaleSelectionError as exc:
            return _stale(exc.files).response
        except RecoveryRequiredError as exc:
            return _Refused(409, "recovery_pending", str(exc)).response
        except ShapeEditError as exc:
            return _Refused(409, "conflict", str(exc)).response
        except (OSError, ValueError):
            return _Refused(503, "unavailable", "Songs are unavailable. Try again.").response

    return run


def _view(library: Library, params: dict, status: str | None = None) -> View:
    album, file = params.get("album", ""), params.get("file", "")
    status = status or params.get("status", "open")
    if status not in (*STATUSES, "all"):
        raise _invalid("Status must be open, deferred, reviewed or all.")
    if file and not album:
        raise _invalid("A file needs its album.")
    try:
        library._files(album, file)
    except ShapeEditError:
        raise _Refused(404, "not_found", "That album or song is not in this library.") from None
    view = library.view(album, file, status)
    if file and view.unreadable:
        raise _Refused(422, "unreadable", "This song file is not a valid songsheet.")
    return view


def _page(view: View, params: dict, target: str, items: list, limits: tuple[int, int]):
    """Slice ``items``; a cursor only works for the revision and list it came from."""
    try:
        limit = max(1, min(int(params.get("limit", limits[0])), limits[1]))
    except ValueError:
        raise _invalid("Invalid limit.") from None
    start = 0
    if "cursor" in params:
        match = _CURSOR.fullmatch(params["cursor"])
        if match is None or match[2] != target:
            raise _invalid("Invalid cursor.")
        if match[1] != view.revision:
            raise _stale()
        start = int(match[3])
        if start >= len(items):
            raise _invalid("Invalid cursor.")
    end = start + limit
    return items[start:end], f"{view.revision}.{target}.{end}" if end < len(items) else None


@_guarded
def handle_queue(library: Library, params: dict):
    view = _view(library, params)
    groups, next_cursor = _page(view, params, "queue", ordered_groups(view), GROUP_LIMIT)
    return _json(
        200,
        {
            "revision": view.revision,
            "scope": view.scope,
            "next_cursor": next_cursor,
            "filtered": {"groups": len(view.groups), "entries": len(view.rows)},
            "counts": view.counts,
            "scan": view.scan,
            "unreadable": view.unreadable,
            "groups": [group_summary(group_id, rows) for group_id, rows in groups],
        },
    )


def _group(view: View, group_id: str) -> list:
    rows = view.groups.get(group_id)
    if rows is None:
        raise _Refused(404, "not_found", "This group is not in the selected scope.")
    return rows


@_guarded
def handle_group(library: Library, params: dict, group_id: str):
    view = _view(library, params)
    if params.get("revision", view.revision) != view.revision:
        raise _stale()
    # A cursor from an older revision is stale even if its group is gone.
    cursor = _CURSOR.fullmatch(params.get("cursor", ""))
    if cursor and cursor[2] == group_id and cursor[1] != view.revision:
        raise _stale()
    rows = _group(view, group_id)
    page, next_cursor = _page(view, params, group_id, rows, OCCURRENCE_LIMIT)
    return _json(
        200,
        {
            "revision": view.revision,
            "scope": view.scope,
            "next_cursor": next_cursor,
            **group_summary(group_id, rows),
            "occurrences": [public_occurrence(row) for row in page],
        },
    )


@_guarded
def handle_crop(library: Library, params: dict):
    if not params.get("album") or not params.get("file"):
        raise _invalid("An album and file are required.")
    view = _view(library, params, status="all")
    row = next((row for row in view.rows if row["id"] == params.get("id")), None)
    if row is None or not row["match"]:
        raise _Refused(404, "not_found", "This chord has no current scan match.")
    try:
        return shape_routes._crop(row["match"], library.pdf_dir, library.pdf_lock)
    except (OSError, RuntimeError, SystemExit):
        raise _Refused(503, "unavailable", "Source material is unavailable.") from None


def _decision_body(body: bytes) -> dict:
    try:
        payload = json.loads(body)
    except (ValueError, RecursionError):
        raise _invalid("Invalid decision.") from None
    if not isinstance(payload, dict) or not payload.keys() <= _BODY_KEYS:
        raise _invalid("Invalid decision.")
    if any(not isinstance(payload.get(key), str) for key in ("group_id", "revision", "decision")):
        raise _invalid("A group, revision and decision are required.")
    if payload["decision"] not in REVIEW_DECISIONS:
        raise _invalid("Decision must be confirm, correct, defer or reopen.")
    selected = payload.get("selected")
    if (
        not isinstance(selected, list)
        or not 0 < len(selected) <= shape_routes.MAX_SELECTION
        or any(not isinstance(value, str) for value in selected)
        or len(set(selected)) != len(selected)
    ):
        raise _invalid(f"Select 1 to {shape_routes.MAX_SELECTION} different chords.")
    changes = [key for key in ("chord", "voicing") if key in payload]
    if any(not isinstance(payload[key], str) or not payload[key] for key in changes):
        raise _invalid("Enter text for the corrected name or fingering.")
    if len(payload.get("chord", "")) > MAX_CHORD or len(payload.get("voicing", "")) > MAX_VOICING:
        raise _invalid("The corrected name or fingering is too long.")
    if bool(changes) != (payload["decision"] == "correct"):
        raise _invalid("A correction, and only a correction, needs a new name or fingering.")
    return payload


@_guarded
def handle_decisions(library: Library, params: dict, body: bytes, write_lock):
    payload = _decision_body(body)
    shape_routes._check_recovered(library.root)
    view = _view(library, params)
    if payload["revision"] != view.revision:
        raise _stale()
    by_id = {row["id"]: row for row in _group(view, payload["group_id"])}
    if any(value not in by_id for value in payload["selected"]):
        raise _Refused(409, "foreign_selection", "A selected chord is not in this group and scope.")
    rows = [by_id[value] for value in payload["selected"]]

    chord, voicing = payload.get("chord"), payload.get("voicing")
    if payload["decision"] == "correct":
        from qa_shape_compat import check_chord_name, check_shape_names

        if voicing is not None and not _valid_voicing(voicing):
            raise ShapeEditError("invalid target voicing")
        # These run Node, so they stay outside the lock that song saves need.
        target = voicing or rows[0]["voicing"]
        if target is not None:
            check_shape_names([chord or rows[0]["chord"]], target, explicit=chord is not None)
        else:
            check_chord_name(chord)
    with shape_routes.batch_write(library.root, write_lock):
        result = apply_review_decision(
            library.root,
            shape_routes._cache_path(library.root) / "batches",
            payload["group_id"],
            rows,
            payload["decision"],
            chord=chord,
            voicing=voicing,
        )
        return _json(200, shape_routes._track_edited_files(library.root, result))
