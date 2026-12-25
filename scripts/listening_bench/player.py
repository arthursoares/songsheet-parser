import argparse
import csv
import ipaddress
import os
import re
import subprocess
from functools import lru_cache
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import urlsplit

root = Path(os.environ.get("BENCH_DIR", ".local/listening-room"))
music = Path(os.environ.get("MUSIC_ROOT", "/Volumes/music")).resolve()


def load_sources(directory, library):
    sources = {}
    with (directory / "recordings.csv").open(encoding="utf8", newline="") as manifest:
        for row in csv.DictReader(manifest):
            code = row["recording"]
            artist = {"08": "Stan Getz", "17": "João Gilberto - excluded editions"}.get(
                code[:2], "João Gilberto"
            )
            if not re.fullmatch(r"[0-9]{2}-[0-9]{2}", code) or code in sources:
                raise ValueError("Invalid or duplicate recording ID")
            for key in ("album", "filename"):
                if not row[key] or row[key] == ".." or Path(row[key]).name != row[key]:
                    raise ValueError("Expected a single path component")
            src = (library / artist / row["album"] / row["filename"]).resolve()
            if not src.is_relative_to(library) or src.suffix.lower() not in (".flac", ".mp3"):
                raise ValueError("Invalid recording path")
            sources[code] = src
    return sources


@lru_cache(maxsize=24)
def cover(folder):
    image = next(
        (
            x
            for x in folder.iterdir()
            if x.name.lower() in ("cover.jpg", "folder.jpg", "front.jpg", "cover.png", "folder.png")
        ),
        None,
    )
    if not image and "04-01" in sources and folder == sources["04-01"].parent:
        image = next((music / "Stan Getz").glob("(1964) GetzGilberto */cover.jpg"), None)
    if image and not image.resolve().is_relative_to(music):
        return b""
    src = image or next(x for x in sources.values() if x.parent == folder)
    return subprocess.run(
        [
            "ffmpeg",
            "-nostdin",
            "-v",
            "error",
            "-i",
            str(src),
            "-map",
            "0:v:0",
            "-frames:v",
            "1",
            "-vf",
            "scale=400:-1",
            "-f",
            "image2pipe",
            "-c:v",
            "mjpeg",
            "-",
        ],
        capture_output=True,
        timeout=12,
    ).stdout


class Player(BaseHTTPRequestHandler):
    def do_HEAD(self):
        self.do_GET()

    def do_GET(self):
        try:
            self.serve()
        except (ConnectionResetError, BrokenPipeError):
            pass
        except (OSError, subprocess.SubprocessError):
            self.send_error(503)

    def serve(self):
        host = self.headers.get("Host", "")
        address, port = self.server.server_address
        names = {address}
        if address == "127.0.0.1":
            names.add("localhost")
        allowed = {f"{name}:{port}" for name in names}
        if port == 80:
            allowed.update(names)
        if host not in allowed:
            return self.send_error(403)
        p = urlsplit(self.path).path
        if self.headers.get("Sec-Fetch-Site") == "cross-site" and p not in ("/", "/index.html"):
            return self.send_error(403)
        if p in ("/", "/index.html"):
            return self.payload(
                "text/html; charset=utf-8", Path(__file__).with_name("index.html").read_bytes()
            )
        if p == "/tracks.json":
            return self.payload("application/json", (root / "tracks.json").read_bytes())
        if p == "/favicon.ico":
            return self.payload("image/x-icon", b"")
        m = re.fullmatch(r"/(track|audio|cover)/(\d\d-\d\d)(\.json)?", p)
        if not m or m[2] not in sources:
            return self.send_error(404)
        kind, code, _ = m.groups()
        src = sources[code]
        if kind == "track":
            return self.payload(
                "application/json", (root / "track" / (code + ".json")).read_bytes()
            )
        if kind == "cover":
            image = cover(src.parent)
            if image:
                return self.payload("image/jpeg", image)
            return self.send_error(404)
        with src.open("rb") as f:
            size = src.stat().st_size
            start = 0
            end = size - 1
            req = self.headers.get("Range")
            if req:
                span = re.fullmatch(r"bytes=(\d{0,16})-(\d{0,16})", req)
                if not span or not any(span.groups()):
                    return self.send_error(416)
                if span[1]:
                    start = int(span[1])
                    end = min(end, int(span[2])) if span[2] else end
                else:
                    start = max(0, size - int(span[2]))
                if start > end:
                    return self.send_error(416)
            self.send_response(206 if req else 200)
            self.send_header("Accept-Ranges", "bytes")
            if req:
                self.send_header("Content-Range", f"bytes {start}-{end}/{size}")
            n = end - start + 1
            self.common("audio/mpeg" if src.suffix.lower() == ".mp3" else "audio/flac", n)
            if self.command == "HEAD":
                return
            f.seek(start)
            while n:
                chunk = f.read(min(n, 128 * 1024))
                if not chunk:
                    break
                self.wfile.write(chunk)
                n -= len(chunk)

    def common(self, mime, n):
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(n))
        self.send_header("Cache-Control", "no-store")
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        self.send_header(
            "Content-Security-Policy",
            "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'",
        )
        self.end_headers()

    def payload(self, mime, b):
        self.send_response(200)
        self.common(mime, len(b))
        if self.command != "HEAD":
            self.wfile.write(b)


def bind_address(ip):
    if ip is None:
        return "127.0.0.1"
    import json

    addr = ipaddress.IPv4Address(ip)
    networks = json.loads(
        subprocess.check_output(["zerotier-cli", "-j", "listnetworks"], timeout=10)
    )
    if not addr.is_unspecified and any(
        n.get("status") == "OK"
        and any(a.split("/")[0] == str(addr) for a in n.get("assignedAddresses", []))
        for n in networks
    ):
        return str(addr)
    raise SystemExit("ZeroTier address not active")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("port", type=int, nargs="?", default=8186)
    parser.add_argument("--zerotier", metavar="IP")
    args = parser.parse_args()
    address = bind_address(args.zerotier)
    port = args.port
    if not (root / "recordings.csv").is_file():
        parser.error("Missing recordings.csv in BENCH_DIR")
    sources = load_sources(root, music)
    ThreadingHTTPServer((address, port), Player).serve_forever()
