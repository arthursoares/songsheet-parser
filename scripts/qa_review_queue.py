"""Chords awaiting a decision, read from the song files first.

Every chord except ``%`` is listed whether or not a PDF is available. Scan
matches only enrich those rows: one song is matched on demand, and wider scopes
reuse matches already known, so nothing here indexes the whole library.
"""

from __future__ import annotations

import hashlib
import json
import threading
from collections import OrderedDict
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
from urllib.parse import urlencode

import qa_shape_routes as shape_routes
from extraction_provenance import json_sha256
from qa_shape_compat import _fallback_match, _parse_voicing, _safe_name
from qa_shape_edits import (
    ShapeEditError,
    _check_song_name,
    _safe_target,
    _valid_chord,
    review_status,
)
from songsheet_io import validate_document

STATUSES = ("open", "deferred", "reviewed")
PDF_WAIT_SECONDS = 2
MAX_UNREADABLE = 20


class _Lru:
    def __init__(self, size: int):
        self.size, self.items, self.lock = size, OrderedDict(), threading.Lock()

    def get(self, key):
        with self.lock:
            if key in self.items:
                self.items.move_to_end(key)
            return self.items.get(key)

    def put(self, key, value):
        with self.lock:
            self.items[key] = value
            self.items.move_to_end(key)
            while len(self.items) > self.size:
                self.items.popitem(last=False)
        return value

    def clear(self):
        with self.lock:
            self.items.clear()


_DOCS = _Lru(1024)  # (path, stat) -> parsed entries, or an unreadable marker
_SCANS = _Lru(1024)  # (evidence fingerprint, PDFs) -> (matches by coordinate, complete)
_ROWS = _Lru(1024)  # (document, matches, proposals) -> finished rows


@dataclass(frozen=True)
class _Document:
    album: str
    file: str
    path: Path
    stat: tuple
    sha256: str = ""
    fingerprint: str = ""
    entries: tuple = ()
    readable: bool = True


@dataclass
class View:
    """One consistent reading of a scope."""

    scope: dict
    revision: str
    rows: list
    groups: dict
    counts: dict
    scan: dict
    unreadable: list


def _scan_fingerprint(album: str, doc: dict) -> str:
    """Everything scan matching reads, so a decision alone never forces a rescan."""
    meta = doc.get("_meta")
    meta = meta if isinstance(meta, dict) else {}
    songs = [
        [
            song.get("pages", []),
            [
                [
                    [
                        entry["chord"] == "%",
                        bool(entry.get("voicing")),
                        # Alignment falls back to the fingering when nothing is printed.
                        entry.get("voicing_printed") or [entry.get("voicing")],
                        entry.get("observation_id"),
                        entry.get("shape_exclusion"),
                    ]
                    for entry in bar
                ]
                for section in song["sections"]
                for bar in [*section["bars"], []]
            ],
        ]
        for song in doc["songs"]
    ]
    evidence = [meta.get("legacy_scan_order_changed"), meta.get("diagram_evidence")]
    return json_sha256([album, songs, evidence])


@lru_cache(maxsize=4096)
def _name_problem(chord: str, voicing: str | None) -> str | None:
    if not _valid_chord(chord):
        return "invalid_name"
    if voicing and _safe_name(chord):
        try:
            if _fallback_match(chord, _parse_voicing(voicing)) is False:
                return "name_mismatch"
        except ShapeEditError:
            pass
    return None


def _reasons(chord: str, voicing: str | None, printed: str | None) -> list[str]:
    reasons = []
    if voicing is None:
        reasons.append("missing_voicing")
    elif printed is not None and printed != voicing:
        reasons.append("print_differs")
    if problem := _name_problem(chord, voicing):
        reasons.append(problem)
    return reasons


def _load(album: str, file: str, path: Path) -> _Document:
    stat = shape_routes._stat(path)
    key = (path, stat)
    if (known := _DOCS.get(key)) is not None:
        return known
    try:
        payload = path.read_bytes()
        doc = json.loads(payload)
        validate_document(doc)
        entries = tuple(
            {
                "title": song["title"],
                "song_index": song_index,
                "si": si,
                "bi": bi,
                "ei": ei,
                "chord": entry["chord"],
                "voicing": entry.get("voicing"),
                "printed": entry.get("voicing_printed"),
                "observed": bool(entry.get("observation_id")),
                "excluded": bool(entry.get("shape_exclusion")),
                "status": review_status(entry),
            }
            for song_index, song in enumerate(doc["songs"])
            for si, section in enumerate(song["sections"])
            for bi, bar in enumerate(section["bars"])
            for ei, entry in enumerate(bar)
            if entry["chord"] != "%"
        )
        loaded = _Document(
            album,
            file,
            path,
            stat,
            hashlib.sha256(payload).hexdigest(),
            _scan_fingerprint(album, doc),
            entries,
        )
    except (ValueError, KeyError, TypeError, AttributeError, RecursionError):
        loaded = _Document(album, file, path, stat, readable=False)
    if shape_routes._stat(path) != stat:
        raise ShapeEditError("A song changed while loading. Try again.")
    return _DOCS.put(key, loaded)


def _coordinate(row: dict) -> tuple:
    return row["song_index"], row["si"], row["bi"], row["ei"]


def _matches(rows) -> dict:
    return {
        _coordinate(row): {
            "shape_id": shape_id,
            **{key: row[key] for key in ("basis", "page", "pdf", "pdf_sha256", "box")},
        }
        for shape_id, row in rows
    }


def _digest_id(prefix: str, value) -> str:
    encoded = json.dumps(value, ensure_ascii=False, separators=(",", ":")).encode()
    return f"{prefix}-{hashlib.sha256(encoded).hexdigest()[:24]}"


class Library:
    """Review rows for one song library, with whatever scan evidence is at hand."""

    def __init__(self, root, pdf_dir, scan_cache, pdf_lock, proposals):
        self.root = Path(root).resolve()
        self.pdf_dir = Path(pdf_dir).resolve() if pdf_dir and Path(pdf_dir).is_dir() else None
        self.scan_cache, self.pdf_lock, self.proposals = scan_cache, pdf_lock, proposals
        self.pdfs = (
            tuple((path, shape_routes._stat(path)) for path in sorted(self.pdf_dir.glob("*.pdf")))
            if self.pdf_dir
            else ()
        )
        self._indexed = None

    def _files(self, album: str, file: str):
        if file:
            path, album, file = _safe_target(self.root, album, file)
            return [(album, file, path)]
        if album:
            _check_song_name(album, "song.json")
            folders = [self.root / album]
            if folders[0].is_symlink() or not folders[0].is_dir():
                raise ShapeEditError("song path is unavailable")
        else:
            folders = sorted(
                path for path in self.root.iterdir() if path.is_dir() and not path.is_symlink()
            )
        found = []
        for folder in folders:
            for path in sorted(folder.glob("*.json")):
                if path.name.startswith(".") or path.is_symlink() or not path.is_file():
                    continue
                found.append((folder.name, path.name, path))
        return found

    def _from_index(self, document: _Document) -> dict | None:
        """Reuse the Shapes index if it read exactly this song and these PDFs."""
        if self._indexed is None:
            # Deliberately lock-free: a running index build must not block review.
            index = shape_routes._INDEXES.get((self.root, self.pdf_dir))
            signature = dict(index.signature) if index else {}
            current = {path: stat for path, stat in signature.items() if path.suffix == ".pdf"}
            by_song = {}
            if index and current == dict(self.pdfs):
                for group_id, group in index.groups.items():
                    for row in group["occurrences"]:
                        by_song.setdefault((row["album"], row["file"]), []).append((group_id, row))
            else:
                signature = {}
            self._indexed = signature, by_song
        signature, by_song = self._indexed
        if signature.get(document.path) != document.stat:
            return None
        return _matches(by_song.get((document.album, document.file), []))

    def _scan(self, document: _Document) -> tuple[dict, bool] | None:
        from qa_shapes import scan_document

        if not self.pdf_lock.acquire(timeout=PDF_WAIT_SECONDS):
            return None  # Report the song as unchecked instead of making review wait.
        try:
            payload = document.path.read_bytes()
            if hashlib.sha256(payload).hexdigest() != document.sha256:
                return None
            rows, complete = scan_document(
                json.loads(payload), document.path, self.pdf_dir, Path(self.scan_cache)
            )
            if any(row["document_sha256"] != document.sha256 for _shape, row in rows):
                return None
            return _matches(rows), complete
        except (Exception, SystemExit):  # noqa: BLE001 - scan evidence is optional
            return None
        finally:
            self.pdf_lock.release()

    def _document_matches(self, document: _Document, scan: bool):
        """Known matches, and whether the review-only alignment was tried too.

        The Shapes index omits aligned matches, so its rows (even none at all)
        never stand in for reading the song when one song is requested.
        """
        if self.pdf_dir is None:
            return None, None, False
        key = (document.fingerprint, self.pdf_dir, self.pdfs)
        matches, complete = _SCANS.get(key) or (None, False)
        if scan and not complete:
            if (scanned := self._scan(document)) is not None:
                matches, complete = scanned
        if matches is None:
            matches = self._from_index(document)
        if matches is not None:
            _SCANS.put(key, (matches, complete))
        return key, matches, complete

    def _provisional(self, document: _Document) -> dict:
        overlay = self.proposals.get((document.album, document.file))
        if not overlay or overlay["revision"] != document.sha256:
            return {}
        return {item["coordinate"]: item for item in overlay["entries"]}

    def _document_rows(self, document: _Document, scan: bool) -> tuple[list, bool]:
        scan_key, matches, checked = self._document_matches(document, scan)
        if matches is None:
            scan_key = None
        overlay = self._provisional(document)
        key = (document.path, document.stat, scan_key, checked, id(self.proposals))
        if (rows := _ROWS.get(key)) is not None:
            return rows, checked
        rows = []
        for entry in document.entries:
            match = (matches or {}).get(_coordinate(entry))
            chord, voicing, printed = entry["chord"], entry["voicing"], entry["printed"]
            proposal = overlay.get(f"{entry['si']}:{entry['bi']}:{entry['ei']}")
            page = basis = None
            if match:
                evidence, basis, page = "scan", match["basis"], match["page"]
            elif entry["excluded"]:
                evidence = "excluded"
            elif (
                proposal
                and entry["song_index"] == 0
                and not entry["observed"]
                and (proposal["chord"], proposal["editorial"], proposal["printed"])
                == (chord, voicing, printed)
            ):
                evidence, basis = "provisional", "legacy_anchored_proposal"
                page = proposal["page"]
            else:
                evidence = "none" if printed is None else "printed_only"
            shape_id = match["shape_id"] if match else None
            source = [match[k] for k in ("pdf_sha256", "page", "box")] if match else None
            identity = [document.sha256, document.album, document.file, *_coordinate(entry)]
            rows.append(
                {
                    **{k: entry[k] for k in ("title", "song_index", "si", "bi", "ei", "status")},
                    "id": _digest_id("entry", [*identity, shape_id, source]),
                    "group_id": _digest_id("review", [shape_id, printed, chord, voicing]),
                    "album": document.album,
                    "file": document.file,
                    "document_sha256": document.sha256,
                    "shape_id": shape_id,
                    "chord": chord,
                    "voicing": voicing,
                    "printed": printed,
                    "evidence": evidence,
                    "basis": basis,
                    "page": page,
                    "scan_checked": checked or match is not None,
                    "match": match,
                }
            )
        return _ROWS.put(key, rows), checked

    def view(self, album: str = "", file: str = "", status: str = "open") -> View:
        rows, counts = [], dict.fromkeys(("total", *STATUSES, "unscanned"), 0)
        unreadable, songs, checked = [], 0, 0
        for name, song_file, path in self._files(album, file):
            document = _load(name, song_file, path)
            if not document.readable:
                unreadable.append({"album": name, "file": song_file})
                continue
            found, was_checked = self._document_rows(document, scan=bool(file))
            songs += 1
            checked += was_checked
            for row in found:
                counts["total"] += 1
                counts[row["status"]] += 1
                counts["unscanned"] += row["evidence"] != "scan"
                if status in ("all", row["status"]):
                    rows.append(row)
        scope = {"album": album or None, "file": file or None, "status": status}
        digest = hashlib.sha256(json.dumps(scope, sort_keys=True).encode())
        groups = {}
        for row in rows:
            digest.update(f"{row['id']} {row['status']} {row['evidence']}\n".encode())
            groups.setdefault(row["group_id"], []).append(row)
        return View(
            scope,
            digest.hexdigest(),
            rows,
            groups,
            counts,
            {"songs": songs, "checked": checked},
            unreadable[:MAX_UNREADABLE],
        )


def public_occurrence(row: dict) -> dict:
    crop_url = None
    if row["match"]:
        query = urlencode({"album": row["album"], "file": row["file"], "id": row["id"]})
        crop_url = f"/api/review/crop?{query}"
    hidden = {"match", "group_id", "shape_id", "chord", "voicing", "printed"}
    return {**{k: v for k, v in row.items() if k not in hidden}, "crop_url": crop_url}


def _one_or_mixed(values: set) -> str:
    return next(iter(values)) if len(values) == 1 else "mixed"


def group_summary(group_id: str, rows: list) -> dict:
    first = rows[0]
    reasons = _reasons(first["chord"], first["voicing"], first["printed"])
    if any(row["evidence"] != "scan" for row in rows):
        reasons.append("unscanned")
    statuses = dict.fromkeys(STATUSES, 0)
    for row in rows:
        statuses[row["status"]] += 1
    return {
        "id": group_id,
        **{key: first[key] for key in ("shape_id", "printed", "chord", "voicing")},
        "evidence": _one_or_mixed({row["evidence"] for row in rows}),
        "reasons": reasons,
        "status": _one_or_mixed({row["status"] for row in rows}),
        "statuses": statuses,
        "songs": len({(row["album"], row["file"], row["song_index"]) for row in rows}),
        "titles": list(dict.fromkeys(row["title"] for row in rows)),
        "entries": len(rows),
        "sample": public_occurrence(first),
    }


def ordered_groups(view: View) -> list[tuple[str, list]]:
    """Chart order for one song; otherwise likely problems, then widest reach."""
    groups = list(view.groups.items())
    if view.scope["file"]:
        return groups

    def rank(item):
        group_id, rows = item
        first = rows[0]
        problem = bool(_reasons(first["chord"], first["voicing"], first["printed"]))
        songs = len({(row["album"], row["file"], row["song_index"]) for row in rows})
        return not problem, -songs, -len(rows), group_id

    return sorted(groups, key=rank)
