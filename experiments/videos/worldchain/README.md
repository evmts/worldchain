# Three short videos about evmts/worldchain

Silent, captioned, 1280x720 at 24 fps. Facts as of 25 December 2026, repository at
`c74a20c5ff67ef62e94496443ac438f6fa73d6aa`.

| Video | Length | Story |
| --- | --- | --- |
| `state` | 82.5 s | What exists after three days, what is unavailable, two older frameworks, open gates |
| `product` | 89.9 s | Change one rule in a starter game, build, publish, play and check it |
| `engineering` | 89.0 s | One player move from signature to settlement, through named source functions |

## Render

Needs Python 3.10+, Pillow (13.0.0 used), ffmpeg with libx264 (6.1.1 used) and the DejaVu fonts.
Font folders are listed at the top of `kit.py`. No network access is needed.

```sh
python3 render.py all --out out          # MP4s in out/, captions/*.vtt rewritten
python3 render.py state --frame 20       # one PNG, for looking at a scene
python3 check.py --out out               # layout, captions, figures, MP4 probe
python3 check.py --src PATH_TO_CHECKOUT  # also compares every quoted source line
```

Rendering streams raw frames to a single-threaded ffmpeg and takes a few minutes per video.
Captions are drawn in the picture and also written to `captions/*.vtt`, for later voiceover.

## Files

- `scenes.py` holds the scenes and caption text. `kit.py` draws. `render.py` encodes. `check.py` checks.
- `evidence/run_example.mjs` performs the example. `evidence/evidence.json` is its output.
- `evidence/history.py` counts lines and commits. `evidence/history.json` is its output.
- `SOURCES.md` lists where each claim comes from.

## Repeat the example

Needs Node 26 (26.15.1 used), a checkout at the SHA above and an empty work directory. It starts
four validators and one operator on loopback ports 7630 to 7634, with throwaway keys.

```sh
node evidence/run_example.mjs CHECKOUT WORK_DIR evidence.json
```

A new run has new keys, so match scores, hashes and timings change. The studio output and the
32-seed sweep do not. If you replace `evidence.json`, `check.py` names every caption that no longer fits.

## Limits

- The example uses the project's CLI, host and client modules. The browser page and its passkey step were not run.
- The commands and the network were really run. The terminal and board scenes are drawings of the recorded output.
- Timings come from one run on a shared machine over loopback. They say nothing about a real network.
- We reran 12 upstream test files (82 tests, all passed). We did not rerun the browser, multi-process,
  WABT or native Blood suites. The figure of 190 is the authors' own report.
- Stars, forks, issues, players, matches played and downloads are shown as unavailable.
