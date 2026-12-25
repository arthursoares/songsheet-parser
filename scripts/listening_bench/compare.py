import collections
import json
from pathlib import Path

import numpy as np
from chord_identity import strict_harm_key

if __package__:
    from .listen import labels, names, out, roots, sets, write
else:
    from listen import labels, names, out, roots, sets, write

base = Path("data/joao-gilberto/songs")
seq = [
    "1233456789abc",
    "1234567889abc",
    "12345678",
    "12345666789ab",
    "1234567889a",
    "2345678889a",
    "12334567889abcd",
    "123456",
    "1233456789abcd",
    "12344456789abbc",
    "123345677889abbccdeeffghi",
    "123456789a",
    "123456789abcde",
    "11234567089abcdef",
]


def bars(fs):
    prev = ""
    result = []
    for f in fs:
        for i, sec in enumerate(json.load(open(f))["songs"][0]["sections"], 1):
            for j, bar in enumerate(sec["bars"], 1):
                events = []
                for k, e in enumerate(bar, 1):
                    if e["chord"] != "%":
                        prev = e["chord"]
                    h = strict_harm_key(prev)
                    v = np.zeros(12)
                    if h[0] == "h":
                        v[(h[1] + np.array(h[2])) % 12] = 1
                        v[h[1]] += 0.45
                    events.append((str(f.relative_to(base)), i, j, k, e["chord"], prev, v))
                result.append(events)
    return result


def align(C, bs, shift):
    # Monotone bar boundaries; both ends of a recording may have non-chart audio.
    N = len(bs)
    T = len(C)
    rate = np.clip(T / N * 0.96, 5, 26)
    V = np.array([np.mean([e[-1] for e in bar], 0) if bar else np.zeros(12) for bar in bs])
    V = np.roll(V, shift, 1)
    V -= V.mean(1, keepdims=True)
    V /= np.maximum(np.linalg.norm(V, axis=1, keepdims=True), 1e-8)
    M = V @ C.T
    S = np.pad(M.cumsum(1), ((0, 0), (1, 0)))
    D = np.arange(max(3, int(rate * 0.48)), int(rate * 1.65) + 1)
    cost = 1.35 * ((D - rate) / rate) ** 2
    t = np.arange(T + 1)
    best = -0.08 * t / rate
    prev = np.zeros((N, T + 1), np.int16)
    for j in range(N):
        a = best - 0.57
        win = prev[j]
        for d, pen in zip(D, cost):
            val = best[:-d] + (S[j, d:] - S[j, :-d]) / d - pen
            win[d:][val > a[d:]] = d
            np.maximum(a[d:], val, out=a[d:])
        best = a
    t = (best - 0.06 * (T - t) / rate).argmax()
    quality = best[t] / N
    path = []
    for j in reversed(range(N)):
        d = int(prev[j, t])
        path.append((t - d, t))
        t -= d
    return quality, path[::-1]


def match(code, fs):
    f = np.load(out / "features" / (code + ".npz"))
    C = f["C"]
    path = f["path"]
    bs = bars(fs)
    # Test global shifts only for recordings flagged in the independent screening.
    shifts = [0]
    if code.startswith("07-") or code in ("13-08", "13-11", "14-10", "08-08", "13-04", "01-12"):
        shifts = list(range(-6, 6))
    results = {i: align(C, bs, i) for i in shifts}
    best = max(results, key=lambda i: results[i][0])
    shift = best if results[best][0] - results[0][0] > 0.065 else 0
    score, times = results[shift]
    rows = []
    counts = collections.Counter()
    for bar, (start, stop) in zip(bs, times):
        for n, (file, i, j, k, ch, expected, v) in enumerate(bar):
            a = start + round((stop - start) * n / len(bar))
            b = start + round((stop - start) * (n + 1) / len(bar))
            heard = ""
            mapped = ""
            overlap = 0
            status = "unresolved"
            fraction = 0
            if b > a:
                idx, num = collections.Counter(path[a:b]).most_common(1)[0]
                fraction = round(num / (b - a), 3)
                if idx < len(labels):
                    heard = labels[idx]
                    root = (roots[idx] - shift) % 12
                    mapped = names[root] + labels[idx][len(names[roots[idx]]) :]
                    pcs = {(int(x) - shift) % 12 for x in sets[idx]}
                    target = set(np.flatnonzero(v))
                    overlap = round(len(pcs & target) / len(pcs | target), 3)
                    if target and fraction >= 0.55 and b - a >= 3:
                        if root == v.argmax():
                            status = "same_root_and_tones" if pcs == target else "same_root_only"
                        elif pcs == target:
                            status = "same_tones_other_root"
                        else:
                            status = "different_root"
                else:
                    heard = "N"
            counts[status] += 1
            rows.append(
                [
                    code,
                    file,
                    i,
                    j,
                    k,
                    ch,
                    expected,
                    a / 10 if b > a else "",
                    round(min(b / 10, float(f["duration"])), 4) if b > a else "",
                    heard,
                    mapped,
                    status,
                    overlap,
                    fraction,
                ]
            )
    return [
        code,
        len(fs),
        len(bs),
        len(rows),
        shift,
        round(score, 3),
        round(results[0][0], 3),
        *[counts[k] for k in cats],
        ";".join(p.stem for p in fs),
    ], rows


cats = "same_root_and_tones same_root_only same_tones_other_root different_root unresolved".split()


def main():
    jobs = collections.defaultdict(list)
    albums = sorted(p for p in base.iterdir() if p.is_dir() and not p.name.startswith("."))
    for d, s in zip(albums, seq, strict=True):
        files = sorted(p for p in d.glob("*.json") if not p.name.startswith("."))
        assert len(files) == len(s)
        for p, key in zip(files, s):
            jobs[d.name[:2] + "-" + str(int(key, 36)).zfill(2)].append(p)
    summary = []
    allrows = []
    for code, fs in jobs.items():
        if code.endswith("-00"):
            continue
        row, entries = match(code, fs)
        summary.append(row)
        allrows.extend(entries)
    print(len(summary), len(allrows), collections.Counter(r[11] for r in allrows))
    print([r[:7] for r in summary if r[4] or r[5] < 0.24])
    write(
        out / "tracks.csv",
        "recording charts bars entries semitones_chart_to_audio alignment_score unshifted_score "
        + " ".join(cats)
        + " chart_files",
        summary,
    )
    write(
        out / "matches.csv",
        "recording chart section bar entry written resolved start_s end_s heard heard_in_chart_key comparison tone_jaccard fraction_of_interval",
        allrows,
    )


if __name__ == "__main__":
    main()
