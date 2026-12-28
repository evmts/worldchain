#!/usr/bin/env python3
"""Checks the videos before and after rendering.

    python3 check.py [--src CHECKOUT] [--out DIR]

Without options: layout, captions and figures. --src also compares every quoted line with a
checkout at the pinned SHA. --out also probes the rendered MP4s.
"""
import argparse
import json
import subprocess
from pathlib import Path

from kit import BAND, H, W
from render import FPS, compose, vtt
from scenes import E, EX, G, HERE, MATCH, SET, STALLED, TOOK, VIDEOS, cues, length

fails = []


def need(ok, what):
    if not ok:
        fails.append(what)
        print("FAIL", what)


def layout(video):
    """No text leaves the frame or its zone, and no two texts overlap, four times a second."""
    seen, blank = set(), 0
    for i in range(int(length(video) * 4)):
        t = i / 4
        c, scene = compose(video, t)
        b = c.boxes
        for k, (x0, y0, x1, y1, s) in enumerate(b):
            if not (12 <= x0 and x1 <= W - 12 and 12 <= y0 and y1 <= H - 6 and (y1 <= BAND or y0 >= BAND)):
                seen.add(f"{video}/{scene} at {t}: outside its zone: {s!r}")
            for u0, v0, u1, v1, r in b[k + 1:]:
                if min(x1, u1) - max(x0, u0) > 1 and min(y1, v1) - max(y0, v0) > 1:
                    seen.add(f"{video}/{scene}: overlap: {s!r} and {r!r}")
        blank += len(b) < 2
    for s in sorted(seen):
        need(False, s)
    need(blank == 0, f"{video}: {blank} sampled frames are nearly empty") if blank else None


def captions(video):
    q, end = cues(video), length(video)
    need(45 <= end <= 90, f"{video}: {end}s long")
    for (a, b, s), nxt in zip(q, q[1:] + [(end, end, "")]):
        need(0 <= a < b <= nxt[0] + 1e-6, f"{video}: bad cue times {a} {b}")
        need(len(s) / (b - a) <= 20, f"{video}: {len(s) / (b - a):.1f} characters a second: {s!r}")
    cover = sum(b - a for a, b, _ in q) / end
    need(cover >= 0.9, f"{video}: captions cover {cover:.0%}")
    f = HERE / f"captions/{video}.vtt"
    need(f.exists() and f.read_text() == vtt(video), f"{video}: captions/{video}.vtt is stale")
    print(f"{video}: {end:.1f}s, {len(q)} cues, coverage {cover:.0%}")


def figures():
    """Numbers typed into captions agree with the evidence."""
    said = {v: " ".join(s for _, _, s in cues(v)) for v in VIDEOS}
    score = MATCH["frames"][-1][1]
    first = next(x["out"] for x in E["cli"] if x["cmd"].endswith("test game.json")).split()[2]
    both = [x["out"] for x in E["cli"] if x["cmd"].endswith("test game.wasm")]
    span = G["repos"]
    want = {
        "state": ["All ten commits", "about 11,000 lines", "MUD's main branch had no commits", f"Dojo's had {span['dojo']['last12']}", "190 of 190", "All 82 tests"],
        "product": [f"In {STALLED['block']} of them", "32 bot matches", "ends " + first.replace("–", " to "), f"{E['game']['size']}-byte", f"ends {score[0]} to {score[1]}", "none of the 32"],
        "engineering": [f"took {TOOK} milliseconds", f"the {sum(SET['moves'])} moves", f"{SET['bytes']}-byte", "64-tick limit", "up to 7 ticks"],
    }
    for v, parts in want.items():
        for s in parts:
            need(s in said[v], f"{v}: captions lack {s!r}")
    last = G["growth"][-1]
    need(span["worldchain"]["commits"] == 10 and span["mud"]["last12"] == 0 and round(last["tests"], -3) == 11000 and last["tests"] == max(last["tests"], last["blood"], last["js"]), "state: history changed")
    zero = E["cost"]["rows"][0]
    need(E["act"]["lag"] == 0 and E["act"]["tick"] == 0 and max(zero["hub"], zero["seat"]) < 1.1, "engineering: traced move changed")
    need(STALLED["pass"] == 0 and len(E["sweep"]["pass"]) == 32, "product: sweep changed")
    need(both[0] == both[1], "product: two tests differ")
    need(len({s["state"] for s in E["states"]} | {E["audit"]["state"]}) == 1 and len(E["states"]) == 6, "product: states differ")
    need([p["points"] for p in E["players"] if p["name"] in MATCH["seats"]] == score, "product: chain score differs from the match")


def quotes(src):
    for name, (file, lines) in EX.items():
        real = (src / file).read_text().split("\n")
        shift = None
        for n, s in lines.items():
            want, got = s.removesuffix("…").rstrip(), real[n - 1]
            if shift is None:
                shift = len(got) - len(got.lstrip()) - (len(want) - len(want.lstrip()))
            got = got[shift:]
            need(got.startswith(want) if s.endswith("…") else got == want, f"{name}: {file}:{n} is {got!r}")
    print(f"{sum(len(x[1]) for x in EX.values())} quoted lines compared")


def probe(out):
    for v in VIDEOS:
        f = out / f"worldchain-{v}.mp4"
        r = json.loads(subprocess.run(["ffprobe", "-v", "error", "-count_packets", "-show_streams", "-show_format", "-of", "json", str(f)], check=True, capture_output=True).stdout)
        s, dur = r["streams"], float(r["format"]["duration"])
        need(len(s) == 1 and s[0]["codec_type"] == "video", f"{v}: streams {[x['codec_type'] for x in s]}")
        need((s[0]["width"], s[0]["height"], s[0]["avg_frame_rate"]) == (W, H, f"{FPS}/1"), f"{v}: wrong size or rate")
        need(abs(dur - length(v)) < 0.1 and int(s[0]["nb_read_packets"]) == round(length(v) * FPS), f"{v}: duration {dur}")
        bad = subprocess.run(["ffmpeg", "-v", "error", "-threads", "1", "-i", str(f), "-f", "null", "-"], capture_output=True).stderr
        need(not bad, f"{v}: does not decode cleanly")
        print(f"{f.name}: {dur:.2f}s {s[0]['codec_name']} {W}x{H} {FPS} fps, no audio, {f.stat().st_size / 1e6:.1f} MB")


p = argparse.ArgumentParser()
p.add_argument("--src", type=Path)
p.add_argument("--out", type=Path)
a = p.parse_args()
figures()
for video in VIDEOS:
    captions(video)
    layout(video)
if a.src:
    quotes(a.src)
if a.out:
    probe(a.out)
print("FAILED" if fails else "all checks passed")
raise SystemExit(bool(fails))
