#!/usr/bin/env python3
"""Renders the videos. Frames are piped to ffmpeg, so nothing but the result touches the disk.

    python3 render.py state|product|engineering|all [--out DIR]
    python3 render.py state --frame 12.5 --out DIR     one PNG
    python3 render.py all --captions                   only rewrites captions/*.vtt
"""
import argparse
import subprocess
from pathlib import Path

from kit import BAND, H, NIGHT, W, Canvas, font
from scenes import HERE, VIDEOS, cues, length, paint

FPS = 24
CAP = 25


def wrap(s, limit=1140):
    """At most two balanced lines."""
    f, words = font("sans", CAP * 2), s.split()
    if f.getlength(s) / 2 <= limit:
        return [s]
    cuts = [(" ".join(words[:i]), " ".join(words[i:])) for i in range(1, len(words))]
    best = min(cuts, key=lambda p: max(f.getlength(x) for x in p))
    if max(f.getlength(x) for x in best) / 2 > limit:
        raise ValueError(f"caption needs three lines: {s!r}")
    return list(best)


def compose(video, t):
    c = Canvas()
    name = paint(c, video, t)
    c.box(0, BAND, W, H - BAND, NIGHT, r=0)
    c.box(0, BAND, W * t / length(video), 4, "#D99A1C", r=0)
    for a, b, s in cues(video):
        if a <= t < b:
            lines = wrap(s)
            for i, line in enumerate(lines):
                c.text(W / 2, BAND + 46 + (i - (len(lines) - 1) / 2) * 34, line, CAP, fill="#FFFFFF", on=NIGHT, anchor="mm")
    return c, name


def stamp(t):
    ms = round(t * 1000)
    return f"{ms // 3600000:02}:{ms // 60000 % 60:02}:{ms // 1000 % 60:02}.{ms % 1000:03}"


def vtt(video):
    return "WEBVTT\n\n" + "\n".join(f"{i}\n{stamp(a)} --> {stamp(b)}\n" + "\n".join(wrap(s)) + "\n" for i, (a, b, s) in enumerate(cues(video), 1))


def render(video, out):
    path = out / f"worldchain-{video}.mp4"
    cmd = ["ffmpeg", "-y", "-loglevel", "error", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", f"{W}x{H}", "-r", str(FPS), "-i", "-", "-an",
           "-vf", "scale=out_color_matrix=bt709:out_range=tv", "-c:v", "libx264", "-preset", "medium", "-crf", "18", "-pix_fmt", "yuv420p",
           "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-threads", "1", "-x264-params", "threads=1", "-movflags", "+faststart", str(path)]
    ff = subprocess.Popen(cmd, stdin=subprocess.PIPE)
    for i in range(round(length(video) * FPS)):
        ff.stdin.write(compose(video, i / FPS)[0].frame().tobytes())
    ff.stdin.close()
    if ff.wait():
        raise SystemExit("ffmpeg failed")
    print(path, f"{length(video):.1f}s")


def main():
    p = argparse.ArgumentParser()
    p.add_argument("video", choices=[*VIDEOS, "all"])
    p.add_argument("--out", type=Path, default=Path("out"))
    p.add_argument("--frame", type=float)
    p.add_argument("--captions", action="store_true")
    a = p.parse_args()
    for video in VIDEOS if a.video == "all" else [a.video]:
        if a.frame is not None:
            a.out.mkdir(parents=True, exist_ok=True)
            compose(video, a.frame)[0].frame().save(a.out / f"{video}-{a.frame:06.2f}.png")
            continue
        (HERE / "captions").mkdir(exist_ok=True)
        (HERE / f"captions/{video}.vtt").write_text(vtt(video))
        if not a.captions:
            a.out.mkdir(parents=True, exist_ok=True)
            render(video, a.out)


if __name__ == "__main__":
    main()
