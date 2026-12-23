# Deterministic simulation testing in the browser

A bug in a distributed system usually needs a particular interleaving: a message that arrives late, a crash between two votes, a partition that heals one heartbeat too early. Run the same test again and the interleaving is gone. Logs tell you what happened once, and you cannot ask the system to do it again.

Deterministic simulation testing (DST) removes that problem by taking away every source of nondeterminism. The whole cluster runs in one thread, against a fake clock, a fake network and seeded random numbers. A run becomes a function of its inputs. If a seed fails once, it fails every time, on any machine, and you can replay it, step through it and cut it down.

I built [consensus-lab](../README.md) to show the technique on Raft, running entirely in a browser tab. Each section links to the files that implement it.

## What a run depends on

Nothing in [`src/sim`](../src/sim) reads the wall clock or calls `Math.random`. A run depends on four things, collected in a `Session` in [`session.ts`](../src/sim/session.ts):

- the seed;
- the configuration (a timing profile, which injected bugs are on, and which optional Raft extensions are on);
- faults scheduled at fixed virtual times;
- operator actions recorded against the number of events processed so far.

Clicks in the UI are recorded against the event count, not the clock, because two events can share a timestamp and the UI may pause between them. The session plus the current time, encoded into the URL fragment, is the share link.

## The seeded scheduler

The scheduler in [`cluster.ts`](../src/sim/cluster.ts) is a priority queue of events: message deliveries, timer firings, scheduled faults and client writes. The queue is a binary min-heap ([`heap.ts`](../src/sim/heap.ts)) ordered by time, with ties broken by a sequence number that only ever increases:

```ts
const queue = new MinHeap<Scheduled>((a, b) => a.time < b.time || (a.time === b.time && a.seq < b.seq))
```

That comparator is a strict total order, so two runs with the same inputs pop events in the same order. Virtual time jumps from one event to the next, and six seconds of cluster time takes milliseconds.

A Raft node resets its election timer constantly, and removing an entry from the middle of a heap is awkward. So each timer on each node carries a generation number. Setting a timer bumps the generation and schedules an event tagged with it; an event that pops with an old generation is ignored.

The Raft node in [`raft.ts`](../src/sim/raft.ts) never touches the network or the clock. Each handler takes a message or a timeout and returns a list of effects (send this, set that timer, commit up to here), which the cluster applies. Its unit tests need no simulator at all.

## Randomness in separate streams

All randomness comes from xoshiro128\*\* generators in [`rng.ts`](../src/sim/rng.ts), forked from the root seed by hashing a label: one per directed link (`link:2:4`), one per node for election timeouts, one for the client workload, one for choices the nemesis makes at run time, and one for the fault schedule. No stream is derived from another stream's state.

With a single shared generator, removing one fault changes how many numbers are drawn before every later message, and the rest of the run diverges. A shrinker that deletes a fault would be testing a different run. With a stream per link, deleting a fault changes the random draws only where its effects actually reach. [DESIGN.md](DESIGN.md) records that switching to per-link streams made shrunk counterexamples noticeably smaller.

## The network fault model

Every message goes through `send` in [`cluster.ts`](../src/sim/cluster.ts), which draws from the stream for that link:

- whether to send a duplicate;
- a latency, uniform between `latencyMin` and `latencyMax` (a wide spread reorders messages);
- whether the network drops this copy.

Partitions and crashes are checked at delivery time, so a message sent just before a partition is lost if the partition is still up when it lands.

The fuzzing profile in [`config.ts`](../src/sim/config.ts) is deliberately hostile: latency from 5 to 45 ms, 2% loss, 1% duplication, a client write every 20 to 120 ms, and a narrow election-timeout window of 150 to 220 ms so split votes are common.

[`nemesis.ts`](../src/sim/nemesis.ts) generates a Jepsen-style fault schedule up front. Faults arrive with exponentially distributed gaps (mean 300 ms) and are one of: crash the current leader, crash a random node, isolate the leader with up to two followers, split the cluster in two, or change the loss rate. With 15% probability a slot becomes a flapping node instead: one server crashing every 15 to 60 ms and restarting after 2 to 20 ms, which exposes lost-vote bugs.

Each fault is self-contained (a crash carries its own restart delay, a partition its own heal delay), so any subset of a schedule is still a valid schedule. And "crash the leader" is resolved when it fires, so it still means something after the faults before it are removed. Both choices exist for the shrinker.

## The safety oracle

[`invariants.ts`](../src/sim/invariants.ts) holds a global observer that sees every node at once, which no real node can. It checks the five properties from Figure 3 of the Raft paper after every relevant event:

| Property             | How the oracle checks it                                                                                                                         |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------ |
| Election Safety      | a map from term to the node elected in it; a second winner in the same term is a violation                                                       |
| Leader Append-Only   | any log truncation while the node is leader                                                                                                      |
| Log Matching         | after every log change, the changed log is compared with every other: if two logs hold the same term at an index, all earlier entries must match |
| Leader Completeness  | a new leader's log, as it was when it won, must contain every entry ever committed                                                               |
| State Machine Safety | a global record of committed entries by index; committing a different entry at a known index is a violation                                      |

In a fuzz run the first violation stops the run; its virtual time and event index let the UI jump straight to it.

An oracle that never fires looks the same as one that cannot fire. Every property has a positive control in [`tests/invariants.test.ts`](../tests/invariants.test.ts): a hand-built bad state the check must report. For Leader Append-Only that control is the only evidence, because none of the injected bugs break it.

To show the fuzzer finds real bugs, three classic Raft mistakes can be switched on, each behind one flag in [`raft.ts`](../src/sim/raft.ts): committing entries from earlier terms (the paper's Figure 8), forgetting `votedFor` on restart, and granting votes without the up-to-date check.

## The fuzzer

In [`fuzz.ts`](../src/sim/fuzz.ts), `makeCase` turns a seed into a fault schedule, `runCase` builds a cluster on the fuzzing profile and runs it for six seconds of virtual time, and `hunt` walks seeds in order until one breaks a property. In the browser, [`fuzz.worker.ts`](../src/worker/fuzz.worker.ts) runs the hunt in a Web Worker in slices of 25 seeds and yields between slices, so a Stop request is seen promptly.

## The shrinker

A failing schedule typically carries dozens of faults, which makes a poor bug report. `shrink` in [`fuzz.ts`](../src/sim/fuzz.ts) is a complement-only variant of Zeller's delta debugging:

1. Drop every fault scheduled after the violation. It never fired.
2. Split the remaining faults into chunks and try removing each chunk. If the run still breaks the same property, keep the smaller schedule and coarsen the split; if no chunk can go, refine the split, down to single faults.
3. Trim the duration to just past the violation.

The seed stays fixed, so every candidate replays deterministically. Requiring the same property, not just any violation, stops the shrinker drifting to an unrelated failure. When it finishes inside its 400-replay budget, the result is 1-minimal: removing any single remaining fault means the run no longer fails with that property. A globally minimal schedule could still be shorter; finding it would mean searching every subset.

## A worked example

I ran the fuzzer against the forget-`votedFor` bug with this script, saved as `dst-example.ts` in the repository root:

```ts
import { hunt, runCase, shrink } from './src/sim/fuzz'
import { describeAction } from './src/sim/nemesis'
import { onlyBug } from './src/sim/scenarios'
import type { BugName } from './src/sim/types'

const bug = (process.argv[2] ?? 'forgetVoteOnRestart') as BugName
const { found, tried } = hunt({ bugs: onlyBug(bug), seeds: 1000 })
if (!found) throw new Error(`no violation in ${tried} seeds`)
const before = runCase(found.fuzzCase)
console.log(`seed ${found.fuzzCase.seed} fails after ${tried} seeds: ${found.violation.message}`)
console.log(
  `before: ${found.fuzzCase.faults.length} faults, ${before.events} events, violation at ${found.violation.time.toFixed(1)} ms`,
)

const { shrunk, runs } = shrink(found)
const after = runCase(shrunk.fuzzCase)
console.log(`after:  ${shrunk.fuzzCase.faults.length} faults, ${after.events} events, ${runs} replays`)
for (const f of shrunk.fuzzCase.faults) console.log(`  t=${f.at} ms  ${describeAction(f.action)}`)
console.log(shrunk.violation.message)
```

```sh
npm ci
npx --yes tsx dst-example.ts forgetVoteOnRestart
```

The output:

```text
seed 213 fails after 213 seeds: S3 and S4 were both elected leader of term 5.
before: 39 faults, 273 events, violation at 1177.0 ms
after:  4 faults, 265 events, 22 replays
  t=650 ms  crash the leader, restart after 18 ms
  t=908 ms  crash the leader, restart after 30 ms
  t=1043 ms  crash S5, restart after 12 ms
  t=1116 ms  crash S5, restart after 13 ms
S3 and S4 were both elected leader of term 5.
```

Seed 213 is the first failing seed, matching the table in [DESIGN.md](DESIGN.md). Its schedule had 39 faults, 31 of them after the violation, so step 1 alone left 8. Delta debugging took those 8 down to 4 in 22 replays. The event count barely moved, from 273 to 265, because the shrinker removes faults, not time: the heartbeats, writes and elections of the first 1.2 seconds remain.

Replaying the shrunk case with the trace on, plus a log of vote grants, shows what happened. S4 and S3 start elections for term 5 at 1,097 ms and 1,101 ms. S5 votes for S4 at 1,109.5 ms, crashes at 1,116 ms, restarts at 1,129 ms with its vote forgotten, and votes for S3 at 1,133.4 ms. S2 also votes for S3 and S1 for S4, so each candidate has three of five. S3 wins term 5 at about 1,170 ms and S4 wins it again at 1,177 ms. Because the result is 1-minimal, removing any one of the four faults stops the run failing this way, including the two leader crashes hundreds of milliseconds earlier.

With `commitPriorTerm` the same script finds seed 77 and shrinks 29 faults to 11 in 92 replays: the Figure 8 bug needs a longer chain of elections and crashes.

## Applying it to your own system

The parts I would carry over:

- **Inject the clock, the network and randomness.** One call to real time or a global random generator breaks determinism, and no seed brings it back.
- **Write nodes as state machines that return effects.** Tests can then drive a node directly, with no network.
- **Give each component its own random stream, and draw nothing for features that are off.** Removed faults stay local, and old seeds keep their meaning. [`tests/golden.test.ts`](../tests/golden.test.ts) pins run fingerprints so that runs with the Raft extensions off match runs from before the extensions existed.
- **Make faults data.** A schedule of self-contained faults can be generated, saved, shrunk and replayed.
- **Check properties with a global view, and prove each check can fire.** Plant known bugs; require the fuzzer to find them. The pinned counterexamples in [`scenarios.ts`](../src/sim/scenarios.ts) must fail with their bug on and pass with it off.

The simulator tests the algorithm and the code above the network boundary; a bug in a real TCP stack, a disk or a serialiser is outside what it models. And a clean hunt proves only what the oracle checks, over the seeds you ran. With PreVote alone switched on, the Figure 8 bug first appears at seed 9,303, so a clean 5,000-seed hunt there says very little. The fuzzer panel ([`FuzzPanel.tsx`](../src/ui/FuzzPanel.tsx)) warns about this case, using the measured table in [`scenarios.ts`](../src/sim/scenarios.ts).

FoundationDB and TigerBeetle test this way; the README links to a talk on one and a write-up on the other. What the browser adds is the replay: the counterexample above is one share link away from someone else watching S5 vote twice.
