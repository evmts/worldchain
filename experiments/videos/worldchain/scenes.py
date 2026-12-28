"""The three videos as data: each is a list of (name, seconds, draw, captions).

`draw(c, t)` paints one frame at `t` seconds into the scene. Captions are (start, end, text) in
scene time. Measured numbers come from evidence/*.json. Code excerpts are quoted with file and
line at SHA, and check.py compares them with a checkout.
"""
import json
from datetime import datetime
from pathlib import Path
from statistics import median

from kit import (BLUE, CARD, DARKMUTE, DARKTEXT, GOLD, GREEN, INK, MUTE, NIGHT, ORANGE, PAPER, RED, RULE, ease)

HERE = Path(__file__).parent
E = json.loads((HERE / "evidence/evidence.json").read_text())
G = json.loads((HERE / "evidence/history.json").read_text())
SHA = "c74a20c"
MATCH = E["match"]
START = MATCH["frames"][0]
OK, BAD, BROWN = "#7FD6B0", "#F0A08C", "#94650A"


def short(h, n=10):
    return h[:n] + "…"


def title(c, t, kicker, a, b, sub, color):
    p = ease(t, -0.5)
    c.box(60, 150, 8, 190, color, r=4, a=p)
    c.text(90, 150, kicker, 18, "monob", color, p)
    c.text(90, 190, a, 52, "bold", a=ease(t, -0.4), maxw=680)
    c.text(90, 256, b, 52, "bold", a=ease(t, 0.1), maxw=680)
    for i, s in enumerate(sub):
        c.text(90, 356 + i * 32, s, 20, fill=MUTE, a=ease(t, 0.9 + i * 0.2), maxw=700)


# ── State ────────────────────────────────────────────────────────────────────────────────────

def s_title(c, t):
    title(c, t, "STATE · 25 DEC 2026", "Worldchain,", "three days in",
          ["A two-player grid game network from evmts.", f"Repository evmts/worldchain at {SHA}."], GREEN)
    n = min(int(max(0, t - 1) * 3), 26)
    c.board(845, 140, 44, MATCH["tiles"], MATCH["frames"][n + 1 if t > 1 else 0], MATCH["frames"][n], (max(0, t - 1) * 3) % 1)
    c.text(1021, 512, "Moves from our recorded match", 14, fill=MUTE, anchor="ma")


def s_growth(c, t):
    c.head("Ten commits in under 24 hours")
    rows = G["growth"]
    at = [datetime.fromisoformat(r["at"]) for r in rows]
    hours = [(x - at[0]).total_seconds() / 3600 for x in at]
    X, Y = (lambda h: 120 + h / 24 * 800), (lambda n: 545 - n / 12000 * 390)
    for n in (0, 4000, 8000, 12000):
        c.line([(120, Y(n)), (920, Y(n))], RULE, 1)
        c.text(108, Y(n), f"{n:,}", 14, "mono", MUTE, anchor="rm")
    for h in (0, 6, 12, 18, 24):
        c.text(X(h), 554, f"{h} h", 14, "mono", MUTE, anchor="ma")
    c.text(120, 122, "Lines of source by commit", 16, fill=MUTE)
    now = ease(t, 0.6, 4.5) * 24
    names = {"tests": ("Tests", GREEN, -9), "blood": ("Blood, the engine", BLUE, 9), "js": ("JavaScript", ORANGE, 0)}
    for key, (label, color, dy) in names.items():
        pts = [(X(0), Y(0))]
        for h, r in zip(hours, rows):
            if h > now:
                break
            pts += [(X(h), pts[-1][1]), (X(h), Y(r[key]))]
        pts.append((X(min(now, hours[-1])), pts[-1][1]))
        c.line(pts, color, 3)
        a = ease(t, 5.0)
        c.text(940, Y(rows[-1][key]) + dy, f"{rows[-1][key]:,}", 20, "monob", color, a, anchor="lm")
        c.text(1024, Y(rows[-1][key]) + dy, label, 17, fill=color, a=a, anchor="lm")
    for h in hours:
        if h <= now:
            c.dot(X(h), 545, 4, INK)
    a = ease(t, 6.5)
    for i, s in enumerate(["Early spike: three", "candidate designs,", "stored for review"]):
        c.text(X(1.5), Y(7213) - 8 + i * 20, s, 15, fill=MUTE, a=a, maxw=185)
    c.source(f"git history of evmts/worldchain, 22 Dec 14:44 to 23 Dec 14:11 (UTC−8), at {SHA}")


def table(c, t, y, rows, cols, start=0.6, gap=0.8, pitch=62):
    for i, (label, value, note, color) in enumerate(rows):
        a = ease(t, start + i * gap)
        ry = y + i * pitch
        c.box(60, ry, 1160, pitch - 10, CARD, RULE, a=a)
        c.box(60, ry, 7, pitch - 10, color, r=3, a=a)
        m = ry + (pitch - 10) / 2
        c.text(88, m, label, 19, "bold", a=a, on=CARD, anchor="lm", maxw=cols[0] - 100)
        c.text(cols[0], m, value, 19, "monob", color, a, CARD, "lm", maxw=cols[1] - cols[0] - 16)
        c.text(cols[1], m, note, 16, fill=MUTE, a=a, on=CARD, anchor="lm", maxw=1204 - cols[1])


def s_users(c, t):
    c.head("Adoption: no usage figures available")
    table(c, t, 128, [
        ("Public testnet", "not open", "“The public testnet is still gated.” docs/devnet.md, 23 Dec", RED),
        ("Players and matches", "unavailable", "No public server, so no usage figure is published", MUTE),
        ("Tagged releases", str(G["tags"]), "git tags on 25 Dec", INK),
        ("npm package", "none", "package.json is private. The name returns “Not found” on 25 Dec", INK),
        ("Stars, forks, issues", "unavailable", "The GitHub API was not reachable for this video", MUTE),
    ], (370, 570), pitch=78)
    c.source(f"docs/devnet.md:3 and package.json:3 at {SHA}. registry.npmjs.org/worldchain. git ls-remote")


def s_works(c, t):
    c.head("What works today, on your own machines")
    steps = [("Build", "Edit rules and a board.", "Export a game file."), ("Practice", "Play a bot offline.", "Replay any tick."),
             ("Publish", "The chain stores the", "game's hash and owner."), ("Play", "Two seats, 64 ticks,", "signed moves."),
             ("Settle", "Validators replay the", "match and add points.")]
    for i, (name, l1, l2) in enumerate(steps):
        a, x = ease(t, 0.4 + i * 0.7), 60 + i * 236
        c.box(x, 140, 216, 140, CARD, RULE, a=a)
        c.text(x + 18, 158, name, 23, "bold", GREEN, a, CARD)
        c.text(x + 18, 202, l1, 15.5, a=a, on=CARD, maxw=190)
        c.text(x + 18, 226, l2, 15.5, a=a, on=CARD, maxw=190)
        if i:
            c.arrow(x - 18, 210, x - 2, 210, MUTE, 2, a)
    for i, (n, l1, l2, color, x) in enumerate([("190 / 190", "Node tests passed in the authors' own run", "macOS, 23 Dec, docs/verification.txt", BLUE, 60),
                                               ("82 / 82", "tests passed in our rerun of 12 of its files", "Linux, 25 Dec. Browser suites not rerun", GREEN, 650)]):
        a = ease(t, 5 + i * 1.8)
        c.box(x, 330, 570, 200, CARD, RULE, a=a)
        c.text(x + 28, 352, n, 52, "bold", color, a, CARD)
        c.text(x + 28, 436, l1, 19, a=a, on=CARD, maxw=520)
        c.text(x + 28, 470, l2, 16, fill=MUTE, a=a, on=CARD, maxw=520)
    c.source(f"README.md and docs/verification.txt:218 at {SHA}. Our run log is summarized in README.md of this bundle")


def s_peers(c, t):
    c.head("Two older onchain game frameworks")
    X = lambda y: 330 + (y - 2022) / 5 * 640
    for y in range(2022, 2028):
        c.line([(X(y), 160), (X(y), 440)], RULE, 1)
        c.text(X(y), 134, str(y), 15, "mono", MUTE, anchor="ma")
    c.text(1000, 134, "Commits on main,", 15, fill=MUTE)
    c.text(1000, 152, "last 12 months", 15, fill=MUTE)

    def when(s):
        d = datetime.fromisoformat(s)
        return d.year + (d.timetuple().tm_yday - 1) / 365
    rows = [("MUD", "for Ethereum apps", "mud", BLUE, "npm 2.2.23, 26 Aug 2025"), ("Dojo", "for provable games", "dojo", ORANGE, "npm core 2.0.0, 11 Jul 2026"),
            ("Worldchain", "its own small chain", "worldchain", GREEN, "no release")]
    for i, (name, what, key, color, rel) in enumerate(rows):
        r, y, a = G["repos"][key], 205 + i * 90, ease(t, 0.5 + i * 1.6)
        c.text(60, y - 24, name, 23, "bold", a=a)
        c.text(60, y + 7, what, 16, fill=MUTE, a=a)
        x0, x1 = X(when(r["first"])), X(when(r["last"]))
        g = ease(t, 0.7 + i * 1.6, 1.3)
        c.box(x0, y - 11, max(8, (x1 - x0) * g), 22, color, r=4, a=a)
        c.text(x0 if i < 2 else x0 - 14, y + 15 if i < 2 else y, rel, 14, "mono", MUTE, a, anchor="la" if i < 2 else "rm")
        c.text(1000, y, str(r["last12"]), 32, "bold", color, a, anchor="lm")
    a = ease(t, 7.5)
    c.box(60, 470, 1160, 104, CARD, RULE, a=a)
    c.text(84, 486, "The difference", 19, "bold", a=a, on=CARD)
    c.text(84, 516, "Worldchain plays each match off the chain, then settles it in one transaction.", 17, a=a, on=CARD, maxw=1110)
    c.text(84, 542, "Bars run from first to latest commit on main. Comparable user counts: unavailable.", 15, fill=MUTE, a=a, on=CARD, maxw=1110)
    c.source("git history at mud 0e49b51 and dojo ff8f369, with their READMEs. registry.npmjs.org. All read on 25 Dec 2026")


def s_gates(c, t):
    c.head("What stands between this and real players")
    table(c, t, 128, [
        ("Phone support", "unmeasured", "Needs a real phone: replay 1,000 blocks in 30 s, stay under 256 MB", RED),
        ("Security audit", "none", "README: consensus, interpreter and toolchain are “experimental and unaudited”", RED),
        ("Blood compiler", "pre-alpha", "Built with 0.0.19. Its README says not to use its cryptography in production", RED),
        ("Capacity", "256 players", "Also 64 game slots, and a fixed set of four validators", BROWN),
        ("Upgrades", "new chain", "Changing the engine needs a fresh network today", BROWN),
    ], (300, 480), pitch=78)
    c.source(f"docs/mobile.md:3,56–58, README.md:7, docs/design.md:78, docs/devnet.md:35 at {SHA}. Blood v0.0.19 README")


def s_end(c, t):
    title(c, t, "WHERE IT STANDS", "It runs locally.", "It is not public yet.", [], GREEN)
    for i, s in enumerate(["Opening of a public testnet", "A passing report from a physical phone", "A first tagged release"]):
        a = ease(t, 1.2 + i * 0.6)
        c.dot(102, 404 + i * 42, 6, GREEN, a=a)
        c.text(122, 404 + i * 42, s, 21, a=a, anchor="lm")
    c.text(90, 360, "Watch for", 17, "bold", MUTE, ease(t, 0.9))
    c.board(845, 140, 44, MATCH["tiles"], MATCH["frames"][-1])


STATE = [
    ("title", 8.5, s_title, [(0.3, 4.4, "Worldchain lets you build a small game, publish it and play a friend."),
                             (4.6, 8.3, "This is where the project stood on 25 December 2026.")]),
    ("growth", 13.5, s_growth, [(0.3, 5.2, "All ten commits landed within 24 hours. The code runs on an engine written in Blood."),
                                (5.4, 9.2, "Tests are now the largest part, at about 11,000 lines."),
                                (9.4, 13.3, "The early spike is three candidate designs, stored together for review.")]),
    ("users", 13, s_users, [(0.3, 4.0, "The project calls itself a private playtest."),
                            (4.2, 8.4, "With no public server, player and match counts are unavailable."),
                            (8.6, 12.8, "There is no tagged release or npm package to count downloads from.")]),
    ("works", 13, s_works, [(0.3, 4.8, "The full loop does run locally: build, practice, publish, play and settle."),
                            (5.0, 8.4, "The authors report 190 of 190 Node tests passing."),
                            (8.6, 12.8, "We reran 12 of those test files on Linux. All 82 tests in them passed.")]),
    ("peers", 14.5, s_peers, [(0.3, 5.0, "MUD and Dojo are older frameworks for putting game state on a chain."),
                              (5.2, 9.4, "MUD's main branch had no commits in the last 12 months. Dojo's had 16."),
                              (9.6, 14.3, "Worldchain plays each match off the chain, then settles the result on it.")]),
    ("gates", 13.5, s_gates, [(0.3, 4.4, "Phone support is a release requirement, and nobody has measured it yet."),
                              (4.6, 8.8, "The code is unaudited, and its compiler is an early pre-alpha."),
                              (9.0, 13.3, "The network is also small by design: 256 players and four validators.")]),
    ("end", 6.5, s_end, [(0.3, 6.2, "So: a working prototype without a public network. A testnet would be the next real signal.")]),
]


# ── Product ──────────────────────────────────────────────────────────────────────────────────

CLI = {x["cmd"].split("studio.mjs ")[1]: x["out"] for x in E["cli"]}
SW = E["sweep"]
STALLED = {k: sum(x["standoff"] for x in v) for k, v in SW.items()}


def typed(s, t, start, cps=38):
    n = int(max(0, t - start) * cps)
    return s[:n] + ("▌" if 0 < n < len(s) else "")


def run_rows(t, items):
    """Terminal rows from (start, command, [output lines])."""
    rows = []
    for start, cmd, outs in items:
        rows.append(("$ " + typed(cmd, t, start) if t >= start else "", DARKTEXT, 1))
        done = start + len(cmd) / 38 + 0.3
        rows += [(o, color, ease(t, done, 0.3)) for o, color in outs]
        rows.append(("", DARKTEXT, 1))
    return rows


def p_title(c, t):
    title(c, t, "PRODUCT · TUTORIAL", "Change one rule,", "then play it", ["Fix a stalemate in the starter game, publish the fix", "and check the result on a local chain."], BLUE)
    c.board(845, 140, 44, E["before"]["tiles"], START)


def p_start(c, t):
    c.head("1  Start from a template and test it")
    root = CLI["test game.json"].split()
    c.term(60, 128, 700, 270, run_rows(t, [(0.5, "node host/studio.mjs new game.json 1", [("game.json", OK)]),
                                          (3.4, "node host/studio.mjs test game.json", [(" ".join(root[:3]), OK), (short(root[3], 32), DARKMUTE)])]))
    c.board(845, 140, 44, E["before"]["tiles"], START)
    for i, (color, s) in enumerate([(BLUE, "Your pawn"), (ORANGE, "The other pawn"), (GOLD, "A mark, worth 1 point")]):
        y = 432 + i * 34
        c.poly([(76, y - 10), (86, y), (76, y + 10), (66, y)], color) if color == GOLD else c.dot(76, y, 8, color)
        c.text(96, 432 + i * 34, s, 18, anchor="lm")
    c.box(330, 420, 430, 96, CARD, RULE, a=ease(t, 5.4))
    c.text(350, 436, "Input: a JSON file of rules and tiles", 16, a=ease(t, 5.4), on=CARD, maxw=390)
    c.text(350, 462, "Output: the score after 64 ticks, and a", 16, a=ease(t, 5.4), on=CARD, maxw=390)
    c.text(350, 484, "hash of the final board", 16, a=ease(t, 5.4), on=CARD, maxw=390)
    c.source(f"our run of host/studio.mjs at {SHA}, Node 26.15.1, Linux, 25 Dec 2026")


def sweep_plot(c, t, x, y, w, key, color, start):
    """32 bot matches as bars of total points. Stand-offs are filled, other matches outlined."""
    for v in (30, 60):
        c.line([(x, y - v * 1.9), (x + w, y - v * 1.9)], RULE, 1)
        c.text(x - 8, y - v * 1.9, str(v), 14, "mono", MUTE, anchor="rm")
    c.line([(x, y), (x + w, y)], INK, 1.5)
    bw = w / 32
    for i, m in enumerate(SW[key]):
        h = sum(m["points"]) * 1.9 * ease(t, start + i * 0.03, 0.5)
        c.box(x + i * bw + 2, y - h, bw - 4, h, RED if m["standoff"] else color, r=2)


def p_problem(c, t):
    c.head("2  Look closer: the bots block each other")
    c.text(60, 124, "Total points in 32 bot matches, one bar per seed", 17, fill=MUTE)
    sweep_plot(c, t, 60, 500, 760, "block", BLUE, 0.6)
    c.box(60, 526, 16, 16, RED, r=3)
    c.text(84, 534, "Ends in a stand-off", 15, anchor="lm")
    c.box(270, 526, 16, 16, BLUE, r=3)
    c.text(294, 534, "Plays to the end", 15, anchor="lm")
    a = ease(t, 2.6)
    c.text(870, 170, f"{STALLED['block']} of 32", 58, "bold", RED, a)
    c.text(870, 246, "matches end in a stand-off", 19, a=a)
    a = ease(t, 6.2)
    c.box(870, 310, 350, 190, CARD, RULE, a=a)
    c.text(890, 326, "The rule at work", 17, "bold", a=a, on=CARD)
    c.text(890, 356, "“Two pawns cannot share", 16, a=a, on=CARD)
    c.text(890, 380, "or swap cells.”", 16, a=a, on=CARD)
    c.text(890, 420, "Stand-off here means both", 15, fill=MUTE, a=a, on=CARD)
    c.text(890, 442, "pawns keep their cells for", 15, fill=MUTE, a=a, on=CARD)
    c.text(890, 464, "the last 8 ticks.", 15, fill=MUTE, a=a, on=CARD)
    c.source("our sweep of seeds 0–31 with the practice bot in both seats, evidence/run_example.mjs, 25 Dec 2026")


def p_edit(c, t):
    c.head("3  Change one rule in game.json")
    c.box(60, 124, 470, 300, NIGHT)
    c.text(80, 138, "game.json", 14, "mono", DARKMUTE, on=NIGHT)
    p = ease(t, 1.6, 0.8)
    rows = [("{", None), ('  "name": "Gem Rush",', '  "name": "Gem Pass",'), ('  "motion": "walk",', None), ('  "meet": "block",', '  "meet": "pass",'), ('  "marks": "collect",', None), ("  …", None)]
    y = 170
    for old, new in rows:
        if new:
            c.box(70, y - 3, 450, 26, "#4A2B32", r=4, a=p, on=NIGHT)
            c.text(80, y, "-" + old[1:], 16, "mono", BAD if p > 0.5 else DARKTEXT, on="#4A2B32" if p > 0.5 else NIGHT)
            y += 28
            c.box(70, y - 3, 450, 26, "#1F4A40", r=4, a=p, on=NIGHT)
            c.text(80, y, "+" + new[1:], 16, "mono", OK, p, "#1F4A40")
        else:
            c.text(80, y, old, 16, "mono", DARKTEXT, on=NIGHT)
        y += 28
    c.text(60, 446, "Now the pawns pass through each other.", 18, a=ease(t, 2.4))
    for i, (key, color, label) in enumerate([("block", BLUE, "meet: block"), ("pass", GREEN, "meet: pass")]):
        base, st = 320 + i * 220, 3.0 + i * 1.2
        c.text(600, base - 165, label, 17, "monob", color)
        sweep_plot(c, t, 600, base, 400, key, color, st)
        a = ease(t, st + 1.2)
        c.text(1030, base - 118, f"{STALLED[key]} of 32", 30, "bold", RED if STALLED[key] else GREEN, a)
        c.text(1030, base - 76, "stand-offs", 16, a=a)
        c.text(1030, base - 48, f"median {median(sum(m['points']) for m in SW[key]):g} points", 16, fill=MUTE, a=a)
    c.source("our sweep of seeds 0–31, same board and scoring in both rows, 25 Dec 2026")


def p_build(c, t):
    c.head("4  Build the game, then test the file itself")
    b, r = CLI["build game.json"].split(), CLI["test game.wasm"].split()
    c.term(60, 124, 760, 416, run_rows(t, [
        (0.4, "node host/studio.mjs build game.json", [(" ".join(b[:3]), OK), (short(b[3], 32), DARKMUTE)]),
        (3.0, "node host/studio.mjs test game.wasm", [(" ".join(r[:3]), OK), (short(r[3], 32), DARKMUTE)]),
        (5.6, "node host/studio.mjs test game.wasm", [(" ".join(r[:3]), OK), (short(r[3], 32), DARKMUTE)]),
    ]))
    for i, (st, l0, l1, l2, color) in enumerate([
        (2.2, "348 bytes", "One WebAssembly file.", "The limit is 512 bytes.", BLUE),
        (7.4, "Same hash twice", "Same file and same moves", "give the same final board.", GREEN),
        (8.8, "Bad rules stop here", "A 40-tick finale is refused:", "“at most 32 ticks”.", RED)]):
        a, y = ease(t, st), 124 + i * 143
        c.box(850, y, 370, 130, CARD, RULE, a=a)
        c.text(870, y + 16, l0, 21, "bold", color, a, CARD, maxw=335)
        c.text(870, y + 56, l1, 17, a=a, on=CARD, maxw=335)
        c.text(870, y + 84, l2, 17, a=a, on=CARD, maxw=335)
    c.source(f"our run at {SHA}, 25 Dec 2026. Size limit: README.md:35")


def p_publish(c, t):
    c.head("5  Publish it to a local network")
    for i in range(4):
        a = ease(t, 0.3 + i * 0.2)
        c.box(470 + i * 190, 140, 176, 76, CARD, GREEN, a=a)
        c.text(558 + i * 190, 178, f"validator {i}", 17, "bold", GREEN, a, CARD, "mm")
    c.box(660, 300, 370, 76, CARD, ORANGE, a=ease(t, 1.1))
    c.text(845, 338, "operator (the “hub”)", 18, "bold", ORANGE, ease(t, 1.1), CARD, "mm")
    c.box(60, 300, 260, 76, CARD, BLUE, a=ease(t, 1.5))
    c.text(190, 338, "ann, publisher", 18, "bold", BLUE, ease(t, 1.5), CARD, "mm")
    c.arrow(326, 338, 654, 338, BLUE, p=ease(t, 2.2, 0.8))
    c.text(490, 310, "348 game bytes", 15, fill=BLUE, a=ease(t, 2.6), anchor="ma")
    c.arrow(190, 294, 462, 178, BLUE, p=ease(t, 3.4, 0.8))
    c.text(300, 196, "signed hash", 15, fill=BLUE, a=ease(t, 3.8), anchor="ra")
    a = ease(t, 6.0)
    c.box(60, 420, 565, 150, CARD, RULE, a=a)
    c.text(80, 436, "How bob knows he got the right game", 18, "bold", a=a, on=CARD)
    c.text(80, 470, "His client hashes the bytes and compares them with", 16, a=a, on=CARD, maxw=530)
    c.text(80, 494, "the chain. We flipped one bit to test that:", 16, a=a, on=CARD, maxw=530)
    c.text(80, 530, "refused: " + E["flippedByte"], 18, "monob", RED, ease(t, 7.6), CARD)
    a = ease(t, 8.8)
    c.box(655, 420, 565, 150, CARD, RULE, a=a)
    c.text(675, 436, "What we ran, and what we did not", 18, "bold", a=a, on=CARD)
    c.text(675, 470, "Five real processes on one machine, driven by the", 16, a=a, on=CARD, maxw=530)
    c.text(675, 494, "project's own client code and throwaway keys.", 16, a=a, on=CARD, maxw=530)
    c.text(675, 530, "Not run: the browser page and its passkey step.", 16, fill=RED, a=a, on=CARD, maxw=530)
    c.source(f"evidence/run_example.mjs using web/catalog.mjs deploy() and host/network.mjs at {SHA}, 25 Dec 2026")


def p_match(c, t):
    c.head("6  Play a full match")
    fr = MATCH["frames"]
    x = min(max(0, t - 1.0) * 64 / 9.5, 63.999)
    i, p = int(x), x % 1
    done = t - 1.0 >= 9.5
    cur = fr[64] if done else fr[i + 1] if t > 1 else fr[0]
    c.board(80, 140, 52, MATCH["tiles"], cur, None if done else fr[i], min(1, p * 1.6))
    n = 64 if done else i
    c.text(580, 126, "Tick", 17, fill=MUTE)
    c.text(580, 146, f"{n} / 64", 34, "bold")
    s = fr[n][1]
    for k, (name, color) in enumerate(((MATCH["seats"][0], BLUE), (MATCH["seats"][1], ORANGE))):
        c.text(800 + k * 200, 126, name, 17, fill=color)
        c.text(800 + k * 200, 146, str(s[k]), 34, "bold", color)
    X, Y = (lambda v: 610 + v / 64 * 560), (lambda v: 530 - v / 16 * 270)
    for v in (0, 4, 8, 12, 16):
        c.line([(610, Y(v)), (1170, Y(v))], RULE, 1)
        c.text(598, Y(v), str(v), 14, "mono", MUTE, anchor="rm")
    for v in (0, 16, 32, 48, 64):
        c.text(X(v), 540, str(v), 14, "mono", MUTE, anchor="ma")
    c.text(610, 222, "Points by tick", 16, fill=MUTE)
    for k, color, off in ((0, BLUE, -1.5), (1, ORANGE, 1.5)):
        pts = []
        for j in range(n + 1):
            pts += ([(X(j), pts[-1][1])] if pts else []) + [(X(j), Y(fr[j][1][k]) + off)]
        c.line(pts, color, 3)
    c.source("the 64 signed ticks of our recorded match, replayed here at about two-thirds speed. Bots played both seats")


def p_check(c, t):
    c.head("7  Check that it worked")
    c.text(60, 122, f"State of the chain at block {E['audit']['height']}, as computed by each program", 17, fill=MUTE)
    rows = [(s["who"], s["state"]) for s in E["states"]] + [("replay from genesis", E["audit"]["state"])]
    for i, (who, state) in enumerate(rows):
        a, y = ease(t, 0.5 + i * 0.4), 156 + i * 54
        c.box(60, y, 700, 46, CARD, RULE, a=a)
        c.text(80, y + 23, who, 17, "bold", a=a, on=CARD, anchor="lm")
        c.text(320, y + 23, short(state, 24), 17, "mono", GREEN, a, CARD, "lm")
        g = ease(t, 4.0 + i * 0.12)
        c.line([(716, y + 24), (724, y + 32), (740, y + 14)], GREEN, 3.5, g, CARD)
    a = ease(t, 5.4)
    c.box(800, 156, 420, 176, CARD, RULE, a=a)
    c.text(822, 172, "Score on the chain", 17, "bold", a=a, on=CARD)
    pl = {p["name"]: p for p in E["players"]}
    c.text(822, 206, f"ann {pl['ann']['points']}   bob {pl['bob']['points']}", 34, "bold", GREEN, a, CARD)
    c.text(822, 262, "It equals the score in the match.", 16, a=a, on=CARD)
    c.text(822, 288, "This one was a draw.", 16, a=a, on=CARD)
    a = ease(t, 7.4)
    c.box(800, 352, 420, 174, CARD, RULE, a=a)
    c.text(822, 368, "You can see it in the app too", 17, "bold", a=a, on=CARD)
    for i, s in enumerate(["The lobby table shows new points.", "The seats are free again.", "Both show only after a final block."]):
        c.text(822, 402 + i * 30, s, 16, a=a, on=CARD, maxw=380)
    c.source("our run on 25 Dec 2026, evidence/evidence.json. Lobby behaviour: docs/design.md, docs/arcade.md")


def p_end(c, t):
    title(c, t, "TRY IT", "One rule changed,", "one match settled", [], BLUE)
    c.term(90, 364, 860, 200, [("node host/studio.mjs new game.json 1", DARKTEXT, ease(t, 0.7)), ("# edit game.json", DARKMUTE, ease(t, 1.0)),
                             ("node host/studio.mjs build game.json", DARKTEXT, ease(t, 1.3)), ("node host/studio.mjs test game.wasm", DARKTEXT, ease(t, 1.6)),
                             ("node host/demo.mjs data-v3    # then open localhost:7100", DARKTEXT, ease(t, 1.9))], pitch=33)


PRODUCT = [
    ("title", 6.5, p_title, [(0.3, 6.2, "In this tutorial you change one rule in a game, publish it and check the result.")]),
    ("start", 10, p_start, [(0.3, 4.9, "Create a game from template 1. It is a plain JSON file."),
                            (5.1, 9.8, "The test command plays 64 ticks with two bots. This match ends 9 to 8, which is low.")]),
    ("problem", 11, p_problem, [(0.3, 5.6, "We ran 32 bot matches. In 27 of them both pawns got stuck and stopped scoring."),
                                  (5.8, 10.8, "Pawns cannot share a cell, so two bots heading for the same mark can block each other.")]),
    ("edit", 11, p_edit, [(0.3, 5.0, "Set “meet” to “pass”, and give the game its own name."),
                          (5.2, 10.8, "With that one rule changed, none of the 32 matches end in a stand-off.")]),
    ("build", 11.5, p_build, [(0.3, 5.2, "Build writes a 348-byte WebAssembly file and prints its hash."),
                              (5.4, 11.3, "Test the built file twice. Matching hashes show that both runs played out exactly alike.")]),
    ("publish", 12.4, p_publish, [(0.3, 5.6, "Publishing sends the file to the operator, and its signed hash to the validators."),
                                (5.8, 9.0, "Bob's client checks the file against that hash."),
                                (9.2, 12.2, "We used client code here, not the browser page.")]),
    ("match", 11.5, p_match, [(0.3, 5.8, "Ann and Bob join the match, and a bot plays each seat over the local network."),
                            (6.0, 11.3, "Here pawns do share cells and keep scoring. The match ends 15 to 15.")]),
    ("check", 10.5, p_check, [(0.3, 5.2, "Four validators, both players and a fresh replay all report the same state."),
                            (5.4, 10.3, "The chain's score matches the match. That is how you know it settled correctly.")]),
    ("end", 5.5, p_end, [(0.3, 5.2, "To try it yourself, use Node 26 and these commands.")]),
]


# ── Engineering ──────────────────────────────────────────────────────────────────────────────

ACT, SET, REF = E["act"], E["settlement"], E["refusals"]
TOOK = ACT["verifiedMs"] - ACT["ms"]
EX = {  # Quoted source: name -> (file, {line: text}). A trailing "…" marks a line cut for width.
    "digest": ("src/channel.blood", {60: "pub fn input_digest(id: world.codec.Digest, base: u32, head: world.codec.Digest, action: u8) -> …", 61: "    let w = std.bytes.Writer.new()",
                                     62: "    w.push_bytes(id.b)", 63: "    w.push_u32_le(base)", 64: "    w.push_bytes(head.b)", 65: "    w.push_u8(action)", 66: '    world.codec.hash("wc/input", w.view_of())'}),
    "offer": ("src/channel.blood", {445: "if base > n || n - base > LAG || base < s.run.floor[i] || s.queue[i].len() > LAG.to_u64() { fail …",
                                    446: "if s.queue[i].view_of().any({ o => o.base >= base }) { fail world.codec.Reject { why: .BadInput } }",
                                    447: "if !world.codec.verify(s.keys[i], input_digest(s.run.id, base, s.run.heads[base.to_u64()], action), …",
                                    448: "s.queue[i].push(Offer { base, action, sig })"}),
    "tick": ("src/channel.blood", {471: "let root = s.run.step(codes)?", 472: "let t = Tick { n, codes, seat_sigs: sigs, root, hub_sig: …"}),
    "step": ("host/operator.mjs", {218: "const { session, tick } = this.engine.sessionTick(this.seed, m.session);",
                                   221: "this.save(m); // Before anyone sees the tick, so a restart cannot sign another version.", 222: "this.emit('tick', { id: m.id, tick: b64(tick) }, m.seats);"}),
    "commit": ("src/channel.blood", {492: "if t.n != s.run.n() { fail world.codec.Reject { why: .BadTick } }",
                                     493: "if !world.codec.verify(s.keys[2], tick_digest(s.run.id, t.n, s.run.head(), t.codes[0], t.codes[1], t.root), …",
                                     494: "for i in 0..2u64 {", 495: "    if s.run.claim(i, t.codes[i])? is .Some(d) && !world.codec.verify(s.keys[i], d, t.seat_sigs[i]) { fail …", 496: "}",
                                     497: "if s.run.step(t.codes)? != t.root { fail world.codec.Reject { why: .Diverged } }"}),
    "decode": ("src/channel.blood", {407: "let run = replay(open.id(), map, log)?"}),
    "settle": ("src/chain.blood", {778: "check_content(w.row(world.schema.MAP, l.map)?, s.map)?", 779: "let run = world.channel.judge(l.id, key_of(w, l.hub)?, [seat_key(w, l.seats[0])?, …",
                                   780: "let got = [world.rules.gems(run.world, 0)?, world.rules.gems(run.world, 1)?]"}),
}


def excerpt(c, x, y, w, key, hot=(), a=1.0, size=16):
    file, lines = EX[key]
    return c.code(x, y, w, f"{file}  @ {SHA}", list(lines.items()), hot, a, size)


def e_title(c, t):
    title(c, t, "ENGINEERING · ONE REQUEST", "One move,", f"{TOOK} milliseconds", ["From a player's input to a verified board,", "through the named parts of the source."], ORANGE)
    c.board(845, 140, 44, MATCH["tiles"], MATCH["frames"][1] if t > 2 else START, START, ease(t, 2, 1.2))
    c.text(1021, 512, "Ann moves down. Bob moves up.", 15, fill=MUTE, anchor="ma")


def e_map(c, t):
    c.head("Every role runs the same engine file")
    def node(x, y, w, name, file, color, a):
        c.box(x, y, w, 112, CARD, color, a=a, width=2)
        c.text(x + w / 2, y + 28, name, 20, "bold", color, a, CARD, "mm")
        c.text(x + w / 2, y + 56, file, 15, "mono", MUTE, a, CARD, "mm", maxw=w - 16)
        c.box(x + 20, y + 74, w - 40, 26, "#E7EDF9", r=6, a=a, on=CARD)
        c.text(x + w / 2, y + 87, "world.wasm", 14, "monob", BLUE, a, "#E7EDF9", "mm")
    node(60, 200, 270, "ann's client", "web/client.mjs", BLUE, ease(t, 0.3))
    node(505, 200, 270, "operator", "host/operator.mjs", ORANGE, ease(t, 0.6))
    node(950, 200, 270, "bob's client", "web/client.mjs", BLUE, ease(t, 0.9))
    node(425, 440, 430, "four validators", "host/node.mjs", GREEN, ease(t, 1.2))
    c.arrow(336, 236, 499, 236, BLUE, p=ease(t, 2.6))
    c.text(417, 210, "1  signed move", 15, "bold", BLUE, ease(t, 2.8), anchor="ma")
    c.arrow(499, 284, 336, 284, ORANGE, p=ease(t, 4.0))
    c.arrow(781, 284, 944, 284, ORANGE, p=ease(t, 4.0))
    c.text(417, 292, "2  signed tick", 15, "bold", ORANGE, ease(t, 4.2), anchor="ma")
    c.text(862, 292, "2  signed tick", 15, "bold", ORANGE, ease(t, 4.2), anchor="ma")
    c.arrow(640, 318, 640, 434, GREEN, p=ease(t, 5.4))
    c.text(656, 368, "3  whole match, once", 15, "bold", GREEN, ease(t, 5.6))
    c.text(60, 130, f"The engine: {E['wasm']['bytes']:,} bytes, no imports. JavaScript handles the I/O around it.", 18, a=ease(t, 6.6), maxw=1160)
    c.source(f"README.md:39, web/world.mjs:89–110 at {SHA}. Clients and the operator can each submit the settlement")


def e_sign(c, t):
    c.head("1  Ann signs the move and the history before it")
    excerpt(c, 60, 124, 1160, "digest", (62, 63, 64, 65) if t > 1.5 else ())
    cells = [("id", short(ACT["body"]["id"], 8), "this match", BLUE, 250), ("base", str(ACT["body"]["base"]), "tick it follows", INK, 170),
             ("head", short(ACT["body"]["id"], 8), "hash of all earlier ticks", INK, 270), ("action", f"{ACT['body']['action']} = down", "the move", ORANGE, 190)]
    x = 60
    for i, (k, v, note, color, w) in enumerate(cells):
        a = ease(t, 2.0 + i * 0.6)
        c.box(x, 390, w, 96, CARD, color, a=a)
        c.text(x + 16, 402, k, 15, "monob", color, a, CARD)
        c.text(x + 16, 426, v, 20, "bold", a=a, on=CARD, maxw=w - 24)
        c.text(x + 16, 456, note, 14.5, fill=MUTE, a=a, on=CARD, maxw=w - 24)
        x += w + 12
    c.arrow(x - 4, 438, x + 34, 438, MUTE, p=ease(t, 5.0))
    a = ease(t, 5.4)
    c.box(x + 42, 390, 1220 - x - 42, 96, NIGHT, a=a)
    c.text((x + 42 + 1220) / 2, 422, "SHA-256", 17, "monob", DARKTEXT, a, NIGHT, "mm")
    c.text((x + 42 + 1220) / 2, 454, "Ed25519", 17, "monob", DARKTEXT, a, NIGHT, "mm")
    a = ease(t, 7.6)
    c.text(60, 520, "This is the first tick, so the head is still the match id itself.", 18, a=a)
    c.text(60, 550, f"The request is POST /act with {ACT['bytes']} bytes of JSON.", 18, a=a)
    c.source(f"src/channel.blood:60–67, web/client.mjs:517–525 at {SHA}. Values from our run, 25 Dec 2026")


def e_offer(c, t):
    c.head("2  The operator checks it and puts it in a queue")
    excerpt(c, 60, 124, 1160, "offer", {445} if 1 < t < 5.6 else {447} if t < 9 else {448}, size=16)
    c.text(60, 312, "How late may a move land?", 19, "bold", a=ease(t, 2))
    for i in range(12):
        a, x = ease(t, 2.2 + i * 0.08), 60 + i * 97
        ok = i <= 7
        c.box(x, 380, 88, 60, "#DDEFE7" if ok else "#F3DEDA", GREEN if ok else RED, a=a, r=6)
        c.text(x + 44, 410, f"tick {i}", 15, "mono", GREEN if ok else RED, a, "#DDEFE7" if ok else "#F3DEDA", "mm")
    a = ease(t, 3.6)
    c.poly([(104, 372), (96, 360), (112, 360)], BLUE, a)
    c.text(60, 338, "signed on the head before tick 0", 15, fill=BLUE, a=a)
    c.line([(60, 454), (827, 454)], GREEN, 2, a)
    c.text(60, 462, "accepted: at most 7 ticks late (LAG = 7)", 16, fill=GREEN, a=a)
    c.text(836, 462, "too old, refused", 16, fill=RED, a=a)
    c.text(60, 520, f"In our run, ann's move landed on tick {ACT['tick']}, the earliest it could.", 18, a=ease(t, 7.0))
    c.text(60, 550, f"{E['acts']['landed']} of the {E['acts']['posted']} moves she posted landed in a tick.", 18, a=ease(t, 7.6))
    c.source(f"src/channel.blood:14,441–449 (function offer), host/operator.mjs:307–312 at {SHA}")


def e_tick(c, t):
    c.head("3  Every 100 ms, the operator signs a tick")
    excerpt(c, 60, 114, 1160, "tick", (471,) if t < 4 else ())
    excerpt(c, 60, 230, 1160, "step", (221,) if t > 6.2 else ())
    names = ["head 0", "head 1", "head 2", "head 3"]
    for i, n in enumerate(names):
        a, x = ease(t, 1.6 + i * 1.0), 60 + i * 300
        c.box(x, 386, 140, 60, NIGHT, a=a)
        c.text(x + 70, 416, n, 17, "monob", DARKTEXT, a, NIGHT, "mm")
        if i < 3:
            q = ease(t, 2.1 + i * 1.0)
            c.arrow(x + 146, 416, x + 294, 416, ORANGE, p=q)
            c.text(x + 220, 388, f"tick {i}", 15, "bold", ORANGE, q, anchor="ma")
            c.text(x + 220, 428, "moves + board", 14, fill=MUTE, a=q, anchor="ma")
    a = ease(t, 5.4)
    c.text(60, 470, "Each head is a hash of the previous head, both moves and the new board.", 18, a=a, maxw=1160)
    c.text(60, 500, "So one signature on the latest head covers every tick before it.", 18, a=a, maxw=1160)
    c.text(60, 548, "The operator saves the tick before sending it, so a restart cannot sign a different one.", 18, fill=ORANGE, a=ease(t, 7.2), maxw=1160)
    c.source(f"src/channel.blood:69–79,461–475 (function tick), host/operator.mjs:216–223 at {SHA}")


def e_commit(c, t):
    c.head("4  Ann's client runs the tick again, and compares")
    hot = {492, 493} if 1 < t < 3.6 else {495} if 3.6 <= t < 5.6 else {497} if t >= 5.6 else ()
    excerpt(c, 60, 118, 1160, "commit", hot, size=16)
    p = ease(t, 1.2, 4.5)
    c.text(60, 352, "Time from sending the move to a verified tick, on one machine", 16, fill=MUTE)
    c.line([(60, 392), (640, 392)], RULE, 8)
    c.line([(60, 392), (60 + 580 * p, 392)], BLUE, 8)
    c.dot(60 + 580 * p, 392, 9, BLUE, CARD)
    c.text(60, 410, "POST /act", 15, "mono", MUTE)
    c.text(640, 410, "tick verified", 15, "mono", MUTE, anchor="ra")
    c.text(60, 446, f"{round(TOOK * p)} ms", 46, "bold", BLUE)
    c.text(60, 516, "Running a tick takes each side about 1 ms or less here. The rest is", 17, a=ease(t, 5.6), maxw=625)
    c.text(60, 542, "waiting, other checks and I/O. No real network delay is included.", 17, a=ease(t, 5.6), maxw=625)
    a = ease(t, 6.6)
    c.box(700, 350, 520, 226, CARD, RULE, a=a)
    c.text(722, 366, "We altered the tick to test this step", 18, "bold", a=a, on=CARD)
    for i, (l, k) in enumerate([("Different board hash", "alteredRoot"), ("Different move", "alteredAction"), ("Same tick sent twice", "sameTickTwice")]):
        a = ease(t, 7.0 + i * 0.6)
        c.text(722, 414 + i * 50, l, 17, a=a, on=CARD)
        c.text(1198, 414 + i * 50, REF[k], 17, "monob", RED, a, CARD, "ra")
    c.source(f"src/channel.blood:491–499 (function commit) at {SHA}. Timing and refusals from our run, 25 Dec 2026")


def e_cost(c, t):
    c.head("Why a tick costs more as the match goes on")
    X, Y = (lambda v: 120 + v / 64 * 620), (lambda v: 530 - v / 5 * 360)
    c.text(120, 122, "Engine time per tick, in ms", 16, fill=MUTE)
    for v in range(6):
        c.line([(120, Y(v)), (740, Y(v))], RULE, 1)
        c.text(108, Y(v), str(v), 14, "mono", MUTE, anchor="rm")
    for v in (0, 16, 32, 48, 64):
        c.text(X(v), 540, str(v), 14, "mono", MUTE, anchor="ma")
    c.text(430, 562, "Ticks already played", 15, fill=MUTE, anchor="ma")
    n, rows = ease(t, 0.8, 3.0) * 63, E["cost"]["rows"]
    for key, color, label in (("seat", BLUE, "client"), ("hub", ORANGE, "operator")):
        pts = [(X(r["tick"]), Y(r[key])) for r in rows if r["tick"] <= n + 0.01]
        c.line(pts, color, 3)
        for x, y in pts:
            c.dot(x, y, 5, color, PAPER)
        a = ease(t, 3.8)
        c.text(756, Y(rows[-1][key]), f"{rows[-1][key]:.1f} ms  {label}", 16, "bold", color, a, anchor="lm")
    a = ease(t, 5.0)
    excerpt(c, 780, 350, 440, "decode", (), a, 14)
    c.text(780, 460, "Each call gets a fresh engine and", 16, a=a, maxw=440)
    c.text(780, 484, "replays the saved log first.", 16, a=a, maxw=440)
    c.text(780, 516, "A match stops at 64 ticks, so this", 16, fill=GREEN, a=ease(t, 7.0), maxw=440)
    c.text(780, 540, "stays far below the 100 ms step.", 16, fill=GREEN, a=ease(t, 7.0), maxw=440)
    c.source(f"our timing, median of {E['cost']['runs']} calls on a shared Linux machine, 25 Dec 2026. src/channel.blood:391–414")


def e_settle(c, t):
    c.head("5  The whole match settles in one transaction")
    excerpt(c, 60, 116, 1160, "settle", (779,) if t > 1.2 else ())
    c.text(60, 262, "Bytes in each block of our run", 16, fill=MUTE)
    base = 540
    names = {"BOND": "bond", "JOIN": "join", "PUBLISH": "publish", "OPEN": "open", "SETTLE": "settle"}
    for i, b in enumerate(E["chain"]):
        x = 60 + i * 68
        h = b["bytes"] / 1200 * 220 * ease(t, 1.6 + i * 0.22)
        kinds = [k["kind"] for k in b["txs"]]
        color = GREEN if "SETTLE" in kinds else BLUE if kinds else "#B9B4A6"
        c.box(x, base - h, 56, h, color, r=3)
        a = ease(t, 2.0 + i * 0.22)
        c.text(x + 28, base - h - 8, f"{b['bytes']:,}", 14, "mono", color if kinds else MUTE, a, anchor="mb")
        c.text(x + 28, base + 6, f"{len(kinds)} txs" if len(kinds) > 1 else names[kinds[0]] if kinds else "–", 14, fill=MUTE, a=a, anchor="ma")
        c.text(x + 28, base + 25, str(b["height"]), 14, "mono", MUTE, a, anchor="ma")
    moves, sigs = sum(SET["moves"]), sum(SET["receipts"])
    for i, (n, l1, l2, color) in enumerate([
        (str(moves), "signed moves in the match", "during play, blocks carried none of them", ORANGE),
        (str(sigs), "move signatures in the settlement", "later signatures cover the other moves", BLUE),
        (f"{SET['bytes']} bytes", "for the settlement transaction", f"including the {SET['game']}-byte game itself", GREEN)]):
        a, y = ease(t, 5.4 + i * 1.6), 262 + i * 108
        c.box(780, y, 440, 98, CARD, RULE, a=a)
        c.text(798, y + 49, n, 28 if i < 2 else 23, "bold", color, a, CARD, "lm")
        x = 878 if i < 2 else 944
        c.text(x, y + 24, l1, 16 if i < 2 else 15.5, a=a, on=CARD, maxw=1212 - x)
        c.text(x, y + 54, l2, 14 if i < 2 else 13.5, fill=MUTE, a=a, on=CARD, maxw=1212 - x)
    c.source(f"src/chain.blood:774–792, src/channel.blood:3–6 at {SHA}. Chain journal of our run, 25 Dec 2026")


def e_end(c, t):
    title(c, t, "THE DESIGN IN ONE LINE", "Sign small steps,", "replay them once", [], ORANGE)
    for i, (h, s) in enumerate([("Players", "check every tick as it arrives"), ("Validators", "replay the match before adding points"), ("The operator", "can still delay or drop moves")]):
        a = ease(t, 1.0 + i * 0.6)
        c.text(90, 380 + i * 46, h, 21, "bold", RED if i == 2 else ORANGE, a)
        c.text(290, 380 + i * 46, s, 21, a=a)


ENGINEERING = [
    ("title", 6, e_title, [(0.3, 5.8, f"This is one player move, followed through the source. It took {TOOK} milliseconds.")]),
    ("map", 10, e_map, [(0.3, 4.6, "Every role runs the same engine, written in Blood and built to WebAssembly."),
                        (4.8, 9.8, "Moves and ticks go through the operator. Validators see the match only at the end.")]),
    ("sign", 11.5, e_sign, [(0.3, 5.4, "Ann's move is not signed alone. The signature also names the history before it."),
                            (5.6, 11.3, "That stops anyone from reusing the move in another match or at another point.")]),
    ("offer", 11, e_offer, [(0.3, 5.4, "The operator checks that the move is recent, then checks its signature."),
                            (5.6, 10.8, "A move can land up to 7 ticks late, so a slow connection can still play.")]),
    ("tick", 11.5, e_tick, [(0.3, 5.4, "Both moves run through the game rules, and the result is hashed into a chain."),
                            (5.6, 11.3, "The operator signs the newest link, and saves it before anyone else sees it.")]),
    ("commit", 11, e_commit, [(0.3, 5.4, "Ann's client checks the signatures, then runs the same rules on its own copy."),
                              (5.6, 10.8, "It accepts the tick only if both boards match. Altered ticks are refused.")]),
    ("cost", 10, e_cost, [(0.3, 4.6, "Each tick takes a little longer than the last to process."),
                          (4.8, 9.8, "Every call replays the saved match first. The 64-tick limit keeps that cheap.")]),
    ("settle", 12, e_settle, [(0.3, 5.4, "At the end, validators check the game file and replay the whole match."),
                              (5.6, 11.8, "The chain never carried the 126 moves one by one. It got one 921-byte transaction.")]),
    ("end", 6, e_end, [(0.3, 5.8, "The operator can slow a match down, but it cannot invent a move or a score.")]),
]

VIDEOS = {"state": STATE, "product": PRODUCT, "engineering": ENGINEERING}


def length(video):
    return sum(s[1] for s in VIDEOS[video])


def cues(video):
    """Captions in video time."""
    at, out = 0.0, []
    for _, dur, _, caps in VIDEOS[video]:
        out += [(at + a, at + b, s) for a, b, s in caps]
        at += dur
    return out


def paint(c, video, t):
    """Paints the scene at video time `t` and returns its name."""
    at = 0.0
    for name, dur, draw, _ in VIDEOS[video]:
        if t < at + dur or name == VIDEOS[video][-1][0]:
            draw(c, t - at)
            return name
        at += dur
