# Changelog

## 1.0.0 (2026-12-24)

First tagged release. The simulator has been live at https://faizkhairi.github.io/consensus-lab/ since September 2026; this tag marks the feature set below.

- A five-node Raft cluster in the browser: leader election and log replication, with crash, restart, partition, message loss and client writes.
- A safety oracle for the five properties from Figure 3 of the Raft paper. It runs the relevant check whenever the cluster state changes and pauses playback on the event that broke a property.
- Three injectable bugs: committing entries from earlier terms (Figure 8), forgetting `votedFor` on restart, and granting votes without the up-to-date check.
- A seeded fuzzer in a Web Worker, with delta debugging that shrinks a failing fault schedule, and step-by-step replay of the result.
- Deterministic runs: timeline scrubbing, stepping back one event, and share links that reproduce a run on another machine.
- Optional extensions from the Raft thesis: PreVote, CheckQuorum and log compaction with InstallSnapshot.
- A guided tour and a playback dock for phone widths.
- Tests: a positive control for each safety check, fast-check property tests, pinned counterexamples, and Playwright tests of the built site with an axe scan at desktop and phone widths.
- Write-up: [Deterministic simulation testing in the browser](docs/deterministic-simulation-testing.md).
