"""Reads dated repository facts from bare clones. No network, no API.

    git clone --bare --filter=blob:none https://github.com/evmts/worldchain  worldchain.git
    git clone --bare --filter=tree:0    https://github.com/latticexyz/mud    mud.git
    git clone --bare --filter=tree:0    https://github.com/dojoengine/dojo   dojo.git
    python3 history.py <dir with the clones> history.json

Counts are pinned to the SHAs below, so a later clone gives the same answer.
"""
import json
import subprocess
import sys

PINS = {
    "worldchain": "c74a20c5ff67ef62e94496443ac438f6fa73d6aa",
    "mud": "0e49b51ba934438e49c7f098e78d6e3ddf7567fb",
    "dojo": "ff8f369ef07a90e490b99a22bd35aa860f6e7c92",
}
SINCE = "2025-12-25T00:00:00Z"


def git(repo, *args):
    return subprocess.run(["git", "-C", f"{sys.argv[1]}/{repo}.git", *args], check=True, capture_output=True).stdout.decode("utf8", "replace")


def kind(path):
    if path.endswith(".blood"):
        return "tests" if "_tests" in path else "blood"
    if path.endswith(".mjs"):
        return "tests" if path.startswith("test/") or "/test/" in path else "js"
    return None


out = {"since": SINCE, "repos": {}, "growth": []}
for name, sha in PINS.items():
    dates = git(name, "log", "--format=%cI", sha).split()
    out["repos"][name] = {"sha": sha, "commits": len(dates), "first": dates[-1], "last": dates[0],
                          "last12": int(git(name, "rev-list", "--count", f"--since={SINCE}", sha))}
for sha in git("worldchain", "rev-list", "--reverse", PINS["worldchain"]).split():
    row = {"sha": sha[:7], "at": git("worldchain", "log", "-1", "--format=%cI", sha).strip(), "blood": 0, "js": 0, "tests": 0}
    for path in git("worldchain", "ls-tree", "-r", "--name-only", sha).splitlines():
        if kind(path):
            row[kind(path)] += git("worldchain", "show", f"{sha}:{path}").count("\n")
    out["growth"].append(row)
out["tags"] = len(git("worldchain", "tag").split())
with open(sys.argv[2], "w") as f:
    f.write("{\n" + ",\n".join(f"{json.dumps(k)}: {json.dumps(v)}" for k, v in out.items()) + "\n}\n")
