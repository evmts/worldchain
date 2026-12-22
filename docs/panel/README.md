# Design record

The panel began with independent designs. Each member then read all three and wrote a synthesis. Will switched the implementation language to Anomaly Blood before coding began. The Blood revisions supersede the earlier language choices.

| Member · xhigh | First design | Synthesis | Blood revision |
| --- | --- | --- | --- |
| GPT-6.3 Astra | [Draft](design/astra.md) | [Synthesis](synthesis/astra.md) | [Revision](blood-design/astra.md) |
| Claude Opus 5.6 | [Draft](design/opus.md) | [Synthesis](synthesis/opus.md) | [Revision](blood-design/opus.md) |
| Gemini 4 Neon | [Draft](design/neon.md) | [Synthesis](synthesis/neon.md) | [Revision](blood-design/neon.md) |

These are proposals preserved for comparison. They include rejected alternatives, planning estimates and experimental observations. Use the implementation and its tests to determine what works. No figures in the drafts are Worldchain benchmarks.

## Selection

Each panel member implemented an independent Blood candidate, then reviewed all three against the designs. All three ranked Opus first, Astra second and Neon third. The complete [candidate snapshot](https://github.com/evmts/worldchain/tree/28c0485856bf94f6e82fa3542241460b7d21dfad/candidates) preserves the exact review targets. Their experimental setup scripts and benchmark notes are historical. Use the [current instructions](../../README.md) for the integrated build.

| Review | What mattered in selection |
| --- | --- |
| [Astra](review/astra.md) | Opus reused the same ECS and verified finality in the browser. The review identified vote ordering and crash recovery gaps. |
| [Opus](review/opus.md) | Astra was smaller, but had a single authority and fixed tables. Its independent registry, build check and corruption tests were worth keeping. |
| [Neon](review/neon.md) | Neon had useful credit accounting and evidence rules. Its original browser relied on the server for chain state and its original validator history was bounded for the lifetime of the chain. |

The candidates were run separately. Astra exercised a two-player board with a single authority. Opus and Neon both completed Gem Rush in Chromium. Those manual checks supplemented the original test suites. The integrated branch includes a [repeatable Chromium test](../../test/net-page.test.mjs).

## Final round

- Astra worked on epoch-bound votes, pressure on the unfinalized tree, checksummed voting state, partial journal batches and restart tests.
- Opus worked on durable offers, verified content delivery, resubmission after a crash, saved evidence and conflicting older ticks.
- Neon worked on supply conservation, reserved stake, placement checks and independent comparisons of table changes.
- The integration added session and receipt checks, penalties for signed impossible actions, an independent wire registry, systematic certificate mutation, isolated builds, browser pinning, a playable mobile view and recovery tests.

The final design keeps round-robin leadership with an explicit liveness limit. It records expiries and penalizes only demonstrated misconduct. Charging for every timeout would attribute outages to the hub. Replacing round-robin with a predictable hash would still need a liveness argument. See the [protocol boundaries](../design.md) for the actual assumptions.
