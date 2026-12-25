# Listening Bench

A research prototype for the João Gilberto collection and album order.

## Quickstart

From the repository root, start the player:

```bash
python3 scripts/listening_bench/player.py
```

Open [Listening Bench](http://127.0.0.1:8186/). The server uses Python’s standard
library and calls `ffmpeg` for cover art. It needs the existing private
`.local/listening-room/{recordings.csv,tracks.json,track/*.json}` data and the
original audio. Neither is included here.

Set `BENCH_DIR` to override the data directory (default `.local/listening-room`)
or `MUSIC_ROOT` to override the audio root (default `/Volumes/music`).

To serve over an active ZeroTier interface, pass its IPv4 address with
`--zerotier IP` instead of binding to localhost. There is no login; anyone who
can reach the port can access the recordings and charts. Use trusted peers only.

## Playback and accuracy

Press **Space** to play or pause and **M** to jump to the next difference.
The bench compares chord estimates from the full mix with the written chords.
Lyrics and fingerings come from the chart. Overlapping sounds, alignment drift,
and different arrangements can all cause disagreements. A match compares the
root and pitch classes, not the exact guitar fingering.

## Rebuilding data

Rebuild only with a matching collection and `data/joao-gilberto/songs`. The
album folders, track order and chart pairings are specific to this corpus.
Use Python 3.12, `numpy >= 2`, and `ffmpeg` on `PATH`. Set `BENCH_DIR` to a
fresh, ignored directory, then run each stage from the repository root:

```bash
export BENCH_DIR=.local/bench-rebuild
PYTHONPATH=scripts python3 scripts/listening_bench/listen.py
PYTHONPATH=scripts python3 scripts/listening_bench/compare.py
PYTHONPATH=scripts python3 scripts/listening_bench/prepare.py
```
