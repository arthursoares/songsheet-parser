"""Read-only history of review batches, derived from the guarded shape journal.

Nothing here writes. A batch is reported undoable by the same rule the undo
endpoint enforces: it is applied and every song still has the exact bytes that
batch produced. Undo repeats that check, plus full validation, before writing.
"""

from __future__ import annotations

import json
import os
import stat
import threading
from collections import OrderedDict
from collections.abc import Callable
from datetime import UTC, datetime
from pathlib import Path

from qa_shape_edits import (
    _BATCH_ID,
    MAX_MANIFEST_BYTES,
    ShapeEditError,
    _check_manifest,
    _check_song_name,
    _current_digest,
    _decode_snapshot,
    _safe_target,
)

DEFAULT_LIMIT = 50
MAX_LIMIT = 200
# Manifests embed whole songs. One request stops parsing new ones after this
# many bytes; parsed summaries are cached, so the next request gets further.
READ_BUDGET = 64 * 1024 * 1024
MAX_MANIFEST = MAX_MANIFEST_BYTES
_MAX_SIDECAR = 4096
_STATES = {
    "prepared",
    "applied",
    "undoing",
    "undone",
    "rolled_back",
    "rollback_failed",
    "undo_rollback_failed",
}
_MALFORMED = (ValueError, KeyError, TypeError, AttributeError, OSError, RecursionError)

_ACTIONS = {"apply", "exclude", "confirm", "correct", "defer", "reopen"}
_CACHE_SIZE = 2 * MAX_LIMIT
_CACHE: OrderedDict = OrderedDict()
_CACHE_LOCK = threading.Lock()


def _regular(path: Path) -> os.stat_result:
    info = path.lstat()
    if not stat.S_ISREG(info.st_mode):
        raise ShapeEditError("batch history is unreadable")
    return info


def _read_json(path: Path, limit: int):
    _regular(path)
    with path.open("rb") as stream:
        payload = stream.read(limit + 1)
    if len(payload) > limit:
        raise ShapeEditError("batch history is unreadable")
    return json.loads(payload)


def _created_ns(batch_dir: Path) -> int:
    """Recorded creation time, or an older batch's write-once manifest timestamp."""
    for sidecar in ("batch.json", "shape.json"):
        try:
            created = _read_json(batch_dir / sidecar, _MAX_SIDECAR)["created_order"]
            if type(created) is int and 0 <= created < 2**63:
                return created
        except _MALFORMED:
            pass
    try:
        return _regular(batch_dir / "manifest.json").st_mtime_ns
    except (OSError, ShapeEditError):
        return batch_dir.lstat().st_mtime_ns


def _armed_batches(history: Path) -> list[tuple[int, Path]]:
    """All batches that could have changed a song, newest first."""
    if history.is_symlink():
        raise ShapeEditError("history path must be a directory")
    if not history.exists():
        return []
    found = []
    with os.scandir(history) as children:
        for child in children:
            if _BATCH_ID.fullmatch(child.name) and child.is_dir(follow_symlinks=False):
                path = history / child.name
                # The state marker arms a journal; without it no song was touched.
                if os.path.lexists(path / "state.json"):
                    found.append((_created_ns(path), path))
    return sorted(found, key=lambda item: (item[0], item[1].name), reverse=True)


def _doc_entries(doc: dict) -> dict:
    return {
        (song_i, si, bi, ei): entry
        for song_i, song in enumerate(doc["songs"])
        for si, section in enumerate(song["sections"])
        for bi, bar in enumerate(section["bars"])
        for ei, entry in enumerate(bar)
    }


def _names(values: set) -> str:
    ordered = sorted(value if len(value) <= 40 else f"{value[:39]}…" for value in values)
    extra = len(ordered) - 3
    return ", ".join(ordered[:3]) + (f" and {extra} more" if extra > 0 else "")


def _recorded_action(batch_dir: Path) -> str | None:
    try:
        action = _read_json(batch_dir / "batch.json", _MAX_SIDECAR)["action"]
        return action if action in _ACTIONS else None
    except _MALFORMED:
        return None


def _describe(changes: list[tuple[dict, dict]], action: str | None) -> tuple[str, str]:
    """Explain a batch from what it changed; batches without a recorded action infer it."""
    old_names, new_names, voicings, kept = set(), set(), set(), set()
    renamed = excluded = False
    for before, after in changes:
        old_names.add(before["chord"])
        new_names.add(after["chord"])
        renamed |= before["chord"] != after["chord"]
        excluded |= before.get("shape_exclusion") != after.get("shape_exclusion")
        if before.get("voicing") != after.get("voicing"):
            voicings.add(str(after.get("voicing")))
        kept.add(after.get("voicing") or "no fingering")
    action = action or ("exclude" if excluded else "apply")
    names = _names(old_names)
    if action == "exclude":
        return action, f"Removed scan match from {names}"
    if action == "confirm":
        return action, f"Confirmed {names} with {_names(kept)}"
    if action == "defer":
        return action, f"Deferred {names}"
    if action == "reopen":
        return action, f"Reopened {names}"
    if renamed:
        summary = f"Renamed {_names(old_names - new_names)} to {_names(new_names)}"
        if voicings:
            summary += f" and set fingering to {_names(voicings)}"
        return action, summary
    if voicings:
        return action, f"Set {names} to {_names(voicings)}"
    return action, "Updated chords"


def _parse_manifest(path: Path, batch_id: str) -> dict:
    manifest = _read_json(path, MAX_MANIFEST)
    _check_manifest(manifest, batch_id)
    files, changes = {}, []
    for saved in manifest["files"]:
        if not isinstance(saved, dict):
            raise ShapeEditError("batch history is malformed")
        key = _check_song_name(saved.get("album"), saved.get("file"))
        if key in files:
            raise ShapeEditError("batch history contains a duplicate file")
        snapshot = _decode_snapshot(saved)
        files[key] = snapshot["after_sha256"]
        old, new = _doc_entries(snapshot["before_doc"]), _doc_entries(snapshot["after_doc"])
        changes += [(old[at], entry) for at, entry in new.items() if old[at] != entry]
    action, summary = _describe(changes, _recorded_action(path.parent))
    return {
        "action": action,
        "summary": summary,
        "songs": manifest["songs"],
        "entries": manifest["entries"],
        "files": files,
    }


def _load_window(
    batches: list[tuple[int, Path]], budget: int | None
) -> list[tuple[int, Path, dict]]:
    """Summaries for the newest batches, parsing about ``budget`` new bytes.

    At least one uncached manifest is parsed, so repeated requests progress.
    With no budget nothing is parsed: the window ends at the first cache miss.
    """
    loaded, spent = [], 0
    for created, batch_dir in batches:
        path = batch_dir / "manifest.json"
        record = None
        try:
            info = _regular(path)
            key = (str(path), info.st_ino, info.st_size, info.st_mtime_ns)
            with _CACHE_LOCK:
                record = _CACHE.get(key)
                if record is not None:
                    _CACHE.move_to_end(key)
            if record is None:
                if budget is None or spent and spent + info.st_size > budget:
                    break
                spent += min(info.st_size, MAX_MANIFEST) or 1
                try:
                    record = _parse_manifest(path, batch_dir.name)
                except _MALFORMED:
                    record = {}
                with _CACHE_LOCK:
                    _CACHE[key] = record
                    while len(_CACHE) > _CACHE_SIZE:
                        _CACHE.popitem(last=False)
        except (OSError, ShapeEditError):
            record = {}
        loaded.append((created, batch_dir, record))
    return loaded


def _state(batch_dir: Path) -> str:
    try:
        value = _read_json(batch_dir / "state.json", _MAX_SIDECAR)
        if isinstance(value, dict) and set(value) == {"state"} and value["state"] in _STATES:
            return value["state"]
    except _MALFORMED:
        pass
    return "unreadable"


def _history_rows(root: Path, window: list[tuple[int, Path, dict]], writable: bool) -> list[dict]:
    """Join parsed summaries with live states and song bytes. Hold the write lock."""
    digests: dict[tuple[str, str], str | None] = {}

    def current(key):
        if key not in digests:
            try:
                digests[key] = _current_digest(_safe_target(root, *key)[0])
            except (OSError, ShapeEditError):
                digests[key] = None
        return digests[key]

    rows, applied = [], []
    for created, batch_dir, record in window:
        state = _state(batch_dir) if record else "unreadable"
        files = record.get("files", {})
        undoable, blocked_by = False, []
        if state == "applied":
            changed = {key for key, digest in files.items() if current(key) != digest}
            undoable = writable and not changed
            blocked_by = [batch_id for batch_id, keys in applied if changed & keys]
            applied.append((batch_dir.name, files.keys()))
        rows.append(
            {
                "id": batch_dir.name,
                "action": record.get("action", "unknown"),
                "summary": record.get("summary", "This change's history cannot be read"),
                "songs": record.get("songs", 0),
                "entries": record.get("entries", 0),
                "created_at": datetime.fromtimestamp(created / 1e9, UTC).isoformat(
                    timespec="milliseconds"
                ),
                "state": state,
                "undoable": undoable,
                "blocked_by": blocked_by,
                "files": [{"album": album, "file": file} for album, file in files],
            }
        )
    return rows


def review_history(
    root: Path,
    history: Path,
    write_lock,
    *,
    limit: int = DEFAULT_LIMIT,
    writable: Callable[[], bool] = lambda: True,
) -> dict:
    """List recent batches newest first, with what must be undone before each.

    ``blocked_by`` names newer applied batches that changed the same songs,
    newest first. An applied batch that is neither undoable nor blocked has a
    song that changed elsewhere, or ``writable()``, asked under the lock, is
    false. Only then does the result carry ``recovery_pending``: the batch that
    needs recovery may be outside the listed window.
    """
    root, history = Path(root), Path(history)
    limit = max(1, min(limit, MAX_LIMIT))
    for attempt in range(3):
        # Parse bulky, write-once manifests before taking the lock saves need.
        warmed = _load_window(_armed_batches(history)[:limit], READ_BUDGET)
        with write_lock:
            batches = _armed_batches(history)
            window = _load_window(batches[:limit], None)
            # A batch saved in between is not cached yet: warm it, then look again.
            if len(window) >= len(warmed) or attempt == 2:
                can_write = writable()
                rows = _history_rows(root, window, can_write)
                result = {"batches": rows, "truncated": len(batches) > len(rows)}
                return result if can_write else {**result, "recovery_pending": True}
    raise AssertionError("unreachable")
