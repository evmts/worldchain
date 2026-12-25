# Sources

All read on 25 December 2026. `wc` is https://github.com/evmts/worldchain at
`c74a20c5ff67ef62e94496443ac438f6fa73d6aa`, committed 23 December 2026.

## State

| Claim | Source |
| --- | --- |
| Ten commits, 22 Dec 14:44 to 23 Dec 14:11 (UTC−8), lines per commit, no tags | `evidence/history.json`, from git history |
| Early spike holds three candidate designs | wc commit `28c0485`, 22 Dec 2026 |
| Private playtest. Public testnet gated | wc `README.md:7`, `docs/devnet.md:3` |
| No npm package | wc `package.json:3` (`"private": true`), https://registry.npmjs.org/worldchain returned "Not found" |
| 190 of 190 Node tests | wc `docs/verification.txt:218`, authors' macOS run of 23 Dec 2026 |
| 82 of 82 tests | Our Linux run: `node --test --test-concurrency=1` on block-limit, cloud-access, consensus, engine, fraud, games, games-chain, matches, physics, rollback, settlement-recovery and share-link |
| MUD: dates, 0 commits in 12 months | https://github.com/latticexyz/mud at `0e49b51ba934438e49c7f098e78d6e3ddf7567fb` (30 Sep 2025) and its README |
| MUD release 2.2.23, 26 Aug 2025 | https://registry.npmjs.org/@latticexyz/world |
| Dojo: dates, 16 commits in 12 months | https://github.com/dojoengine/dojo at `ff8f369ef07a90e490b99a22bd35aa860f6e7c92` (8 Dec 2026) and its README |
| Dojo core 2.0.0, 11 Jul 2026 | https://registry.npmjs.org/@dojoengine/core |
| Phone gate | wc `docs/mobile.md:3,56–58` |
| Unaudited. 256 players, 64 maps, four fixed validators | wc `README.md:7`, `docs/design.md:78` and its consensus section |
| Engine change needs a fresh network | wc `docs/devnet.md:35` |
| Blood is pre-alpha | https://github.com/anomalyco/blood/blob/v0.0.19/README.md, tag of 22 Dec 2026 |

Unavailable: players, matches, downloads, stars, forks, issues, and user counts for MUD and Dojo.
The GitHub API refused this session, and no public Worldchain server exists to measure.

Commit counts cover the default branch only, from 25 Dec 2025 to 25 Dec 2026.

## Product and Engineering

Outputs, scores, hashes, sizes and timings: `evidence/evidence.json`. Rule sentences and the refusal
text are the engine's own words. Source quotes carry file and line on screen, and `check.py --src`
compares them. An ellipsis at the end of a quoted line marks text cut for width.
