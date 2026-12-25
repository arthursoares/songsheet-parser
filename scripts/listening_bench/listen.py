import concurrent.futures as cf
import csv
import os
import subprocess
from pathlib import Path

import numpy as np

out = Path(os.environ.get("BENCH_DIR", ".local/listening-room"))
music_root = Path(os.environ.get("MUSIC_ROOT", "/Volumes/music"))
names = "C C# D Eb E F F# G Ab A Bb B".split()
qualities = {
    "": [0, 4, 7],
    "m": [0, 3, 7],
    "7": [0, 4, 7, 10],
    "maj7": [0, 4, 7, 11],
    "m7": [0, 3, 7, 10],
    "dim7": [0, 3, 6, 9],
    "m7b5": [0, 3, 6, 10],
    "6": [0, 4, 7, 9],
    "m6": [0, 3, 7, 9],
    "sus4": [0, 5, 7],
    "aug": [0, 4, 8],
    "9": [0, 2, 4, 7, 10],
    "m9": [0, 2, 3, 7, 10],
    "maj9": [0, 2, 4, 7, 11],
    "7b9": [0, 1, 4, 7, 10],
    "7#5": [0, 4, 8, 10],
    "13": [0, 4, 7, 9, 10],
}
labels = []
roots = []
templates = []
sets = []
for root in range(12):
    for q, iv in qualities.items():
        labels.append(names[root] + q)
        roots.append(root)
        v = np.zeros(12)
        v[(root + np.array(iv)) % 12] = 1
        sets.append(set(np.flatnonzero(v)))
        v[root] = 1.15
        if 7 in iv and len(iv) > 3:
            v[(root + 7) % 12] = 0.72
        v -= v.mean()
        templates.append(v / np.linalg.norm(v))


def write(path, header, rows):
    with open(path, "w", encoding="utf8", newline="") as h:
        w = csv.writer(h)
        w.writerow(header.split())
        w.writerows(rows)


def decode(x):
    sr = 4000
    hop = 400
    m = np.arange(35, 85)
    z = np.lib.stride_tricks.sliding_window_view(np.pad(x, (640, 639)), 1280)[::hop]
    idx = np.rint(440 * 2 ** ((m[:, None] + np.arange(-5, 6) / 10 - 69) / 12) * 4096 / sr).astype(
        int
    )
    S = np.concatenate(
        [
            np.abs(np.fft.rfft(g * np.hanning(1280), 4096))[:, idx]
            for g in np.array_split(z, max(1, len(z) // 240))
        ]
    )
    tune = int(np.argmax(S.mean((0, 1))))
    A = S[:, :, tune]
    energy = A.max(1)
    floor = np.percentile(energy, 90) * 0.003 + 1e-8
    P = np.log(A + floor)
    P -= P.mean(1, keepdims=True)
    prominence = np.maximum(0, P - 0.5 * (np.roll(P, 1, axis=1) + np.roll(P, -1, axis=1)))
    H = (A / (A.mean(0) + floor) ** 0.5) ** 0.55 * (0.25 + prominence.clip(0, 2))

    def chroma(n):
        c = H[:, :n] @ np.eye(12)[m[:n] % 12]
        c -= c.mean(1, keepdims=True)
        c = np.pad(c, ((2, 2), (0, 0)), mode="edge")
        c = sum(c[j : j + len(z)] for j in range(5))
        return c / np.maximum(np.linalg.norm(c, axis=1, keepdims=True), 1e-8)

    C = chroma(50)
    bass = chroma(20)
    scores = C @ np.array(templates).T + 0.34 * bass[:, roots]
    scores -= np.array([0.018 * max(0, len(s) - 4) for s in sets])
    silent = energy < floor * 2
    scores[silent] = 0
    C[silent] = 0
    scores = np.column_stack([scores, np.where(silent, 1, 0.22)])
    best = scores[0].copy()
    jumps = []
    mx = []
    for row in scores[1:]:
        k = best.argmax()
        limit = best[k] - 0.88
        jumps.append(best < limit)
        mx.append(k)
        best = row + np.maximum(best, limit)
    path = [best.argmax()]
    for jump, k in zip(reversed(jumps), reversed(mx)):
        path.append(k if jump[path[-1]] else path[-1])
    return C, np.array(path[::-1]), scores, 10 * (tune - 5)


def run(job):
    code, a = job
    p = subprocess.run(
        [
            "ffmpeg",
            "-nostdin",
            "-v",
            "error",
            "-xerror",
            "-i",
            str(a),
            "-map",
            "0:a:0",
            "-ac",
            "1",
            "-ar",
            "4000",
            "-f",
            "f32le",
            "-",
        ],
        capture_output=True,
        check=True,
    )
    x = np.frombuffer(p.stdout, "<f4")
    assert not p.stderr and len(x) > 4000
    C, path, scores, tune = decode(x)
    duration = len(x) / 4000
    np.savez(out / "features" / code, C=C.astype("f"), path=path, tune=tune, duration=duration)
    edges = np.r_[0, np.flatnonzero(np.diff(path)) + 1, len(path)]
    rows = []
    for i, j in zip(edges, edges[1:]):
        k = path[i]
        v = scores[i:j].mean(0)
        v[k] = -10
        alt = v.argmax()
        rows.append(
            [
                code,
                round(i / 10, 2),
                round(min(j / 10, duration), 4),
                (labels + ["N"])[k],
                (labels + ["N"])[alt],
                round(scores[i:j, k].mean() - v[alt], 3),
            ]
        )
    write(
        out / "chords" / (code + ".csv"), "recording start_s end_s heard alternative margin", rows
    )
    return [code, a.parent.name, a.name, round(duration, 4), tune, len(rows)]


def main():
    for d in ["features", "chords"]:
        (out / d).mkdir(parents=True, exist_ok=True)
    jobs = []
    for id, prefix, n in zip(
        "01 03 04 06 07 08 10 11 12 13 14 15 16 17".split(),
        [
            "1959) Chega",
            "1961) J",
            "1964) Getz-",
            "2022) En",
            "1973",
            "1976",
            "2021) Prado",
            "1981",
            "1987",
            "1991",
            "1994",
            "2000",
            "2002",
            "2004",
        ],
        [12, 12, 8, 11, 10, 13, 13, 6, 13, 12, 18, 10, 14, 15],
    ):
        artist = (
            "Stan Getz"
            if id == "08"
            else "João Gilberto - excluded editions"
            if id == "17"
            else "João Gilberto"
        )
        (album,) = (music_root / artist).glob("(" + prefix + "*")
        files = sorted(
            p
            for p in album.iterdir()
            if p.suffix.lower() in (".flac", ".mp3") and not p.name.startswith(".")
        )
        assert len(files) == n
        for i, f in enumerate(files, 1):
            assert int(f.name[:2]) == i
            if id != "08" or 2 <= i <= 10:
                jobs.append((id + "-" + str(i).zfill(2), f))
    assert len(jobs) == 163
    with cf.ThreadPoolExecutor(3) as pool:
        rows = list(pool.map(run, jobs))
    write(out / "recordings.csv", "recording album filename seconds cents events", rows)
    print(len(rows), sum(r[-1] for r in rows), sum(r[3] for r in rows))


if __name__ == "__main__":
    main()
