import collections
import concurrent.futures as cf
import csv
import json
import subprocess
import unicodedata
from pathlib import Path

import numpy as np

if __package__:
    from .listen import music_root, out
else:
    from listen import music_root, out

base = Path("data/joao-gilberto/songs")


def load(name):
    with open(out / name, encoding="utf8") as f:
        return list(csv.DictReader(f))


def dump(name, d):
    (out / name).write_text(json.dumps(d, ensure_ascii=False, separators=(",", ":")))


def source(r):
    artist = {"08": "Stan Getz", "17": "João Gilberto - excluded editions"}.get(
        r["recording"][:2], "João Gilberto"
    )
    return music_root / artist / r["album"] / r["filename"]


def peaks(r):
    code = r["recording"]
    name = Path("features") / (code + ".json")
    p = out / name
    if p.is_file():
        return json.loads(p.read_text())
    b = subprocess.check_output(
        [
            "ffmpeg",
            "-nostdin",
            "-v",
            "error",
            "-xerror",
            "-i",
            str(source(r)),
            "-map",
            "0:a:0",
            "-ac",
            "1",
            "-ar",
            "8000",
            "-f",
            "f32le",
            "-",
        ]
    )
    v = np.abs(np.frombuffer(b, "<f4"))
    vals = np.maximum.reduceat(v, np.linspace(0, len(v), 1600, endpoint=False, dtype=int))
    ans = np.round(np.sqrt(np.clip(vals / np.percentile(vals, 99.9), 0, 1)), 3).tolist()
    dump(name, ans)
    return ans


albums = {
    "01": "Chega de Saudade",
    "03": "João Gilberto",
    "04": "Getz/Gilberto",
    "06": "João Gilberto en México",
    "07": "João Gilberto • Águas de Março",
    "08": "The Best of Two Worlds",
    "10": "Prado Pereira de Oliveira",
    "11": "Brasil",
    "12": "Live in Montreux",
    "13": "João",
    "14": "Eu Sei Que Vou Te Amar",
    "15": "João Voz e Violão",
    "16": "Live at Umbria Jazz",
    "17": "In Tokyo",
}


def build():
    (out / "track").mkdir(parents=True, exist_ok=True)
    songs = {
        str(p.relative_to(base)): json.load(open(p))["songs"][0] for p in base.glob("*/*.json")
    }
    rec = load("recordings.csv")
    meta = {r["recording"]: r for r in load("tracks.csv")}
    grouped = collections.defaultdict(list)
    tracks = []
    for r in load("matches.csv"):
        f = r["chart"]
        i, j, k = [int(r[a]) for a in ("section", "bar", "entry")]
        e = songs[f]["sections"][i - 1]["bars"][j - 1][k - 1]
        assert e["chord"] == r["written"]
        grouped[r["recording"]].append(
            dict(
                start=float(r["start_s"]) if r["start_s"] else None,
                end=float(r["end_s"]) if r["end_s"] else None,
                section=i,
                bar=j,
                entry=k,
                chart=Path(f).stem,
                written=e["chord"],
                resolved=r["resolved"],
                lyric=e.get("text", ""),
                voicing=e.get("voicing", ""),
                heard=r["heard"],
                mapped=r["heard_in_chart_key"],
                status=r["comparison"],
            )
        )
    with cf.ThreadPoolExecutor(3) as pool:
        for r, wave in zip(rec, pool.map(peaks, rec)):
            code = r["recording"]
            a = meta[code]
            es = grouped[code]
            title = next(
                s["title"]
                for f, s in songs.items()
                if f.startswith(code[:2] + "-") and Path(f).stem == es[0]["chart"]
            )
            title = {
                "10-03": "Retrato em Branco e Preto",
                "12-03": "Retrato em Branco e Preto",
                "14-07": "Pra Que Discutir com Madame",
                "14-15": "Corcovado",
                "07-08": "Valsa",
                "06-06": "João Marcelo",
                "08-08": "João Marcello",
                "13-11": "Sorriu para Mim",
            }.get(code, title)
            tracks.append(
                dict(
                    id=code,
                    title=unicodedata.normalize("NFC", title),
                    album=albums[code[:2]],
                    year=int(r["album"][1:5]),
                    duration=float(r["seconds"]),
                    shift=int(a["semitones_chart_to_audio"]),
                    cents=int(r["cents"]),
                    score=float(a["alignment_score"]),
                )
            )
            raw = load("chords/" + code + ".csv")
            events = [
                dict(
                    start=float(v["start_s"]),
                    end=float(v["end_s"]),
                    chord=v["heard"],
                    alt=v["alternative"],
                )
                for v in raw
            ]
            dump("track/" + code + ".json", dict(entries=es, events=events, peaks=wave))
    dump("tracks.json", tracks)
    print(len(tracks), "tracks")


if __name__ == "__main__":
    build()
