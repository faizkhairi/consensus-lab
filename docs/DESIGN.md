# Design notes

This document explains how consensus-lab is built and why. The short version: the whole cluster runs inside a deterministic discrete-event simulation, a global oracle checks Raft's safety properties after every event, and because every run is a pure function of its inputs, a fuzzer can search thousands of runs for a violation and then shrink the one it finds.

## 1. Deterministic simulation

There is no wall clock and no `Math.random` in `src/sim`. A run is a function of:

- the **seed**,
- the **configuration** (timing profile, injected bugs),
- **timed faults** (fired at fixed virtual times: the nemesis or a scripted scenario),
- **recorded operator actions** (keyed by how many events had been processed when the action was taken).

The scheduler (`cluster.ts`) is a binary min-heap of events ordered by `(time, seq)`, where `seq` increases monotonically, so two events at the same virtual time always pop in the order they were scheduled. Virtual time jumps from one event to the next; a 6-second run takes a few milliseconds.

Randomness comes from xoshiro128\*\* streams (`rng.ts`). Each stream is derived from the root seed and a label, never from another stream's state:

| Stream                                     | Used for                                                                        |
| ------------------------------------------ | ------------------------------------------------------------------------------- |
| `link:<from>:<to>` (one per directed link) | latency, loss, duplication of messages on that link                             |
| `node:<id>`                                | that node's election timeouts                                                   |
| `chaos`                                    | choices the nemesis makes at run time (which followers join an isolated leader) |
| `workload`                                 | arrival times of client writes                                                  |
| `nemesis`                                  | the fault schedule, generated up front                                          |

Separate streams matter for shrinking. With a single network stream, removing one fault changes how many random numbers are drawn before every later message, so the rest of the run diverges completely (the butterfly effect) and a smaller schedule rarely reproduces the same bug. With one stream per link, removing a fault only perturbs the links it actually touched. In practice, switching to per-link streams made shrunk counterexamples noticeably smaller.

Operator actions are recorded against the event count rather than the time, because the UI can pause between two events that share a timestamp. Replaying a recorded action therefore lands at exactly the same point in the event sequence, and `Cluster.seek(eventCount, time)` can reconstruct any position. Stepping back one event passes `advanceClock = false`, so the clock stops at the last replayed event or action instead of jumping forward to `time`.

## 2. The Raft implementation

`raft.ts` implements the core algorithm from the Raft paper (Ongaro and Ousterhout, 2014) as a pure state machine: handlers take a message or timeout and return a list of effects (send, set timer, commit, and so on). The node never touches the network or the clock, which makes it easy to test in isolation.

Implemented:

- leader election with randomized timeouts and the up-to-date check on votes (section 5.4.1);
- log replication with the consistency check, conflict truncation and a fast backtracking hint (`conflictIndex`), so a leader can skip back over a whole conflicting term in one round trip;
- the commit rule of section 5.4.2: a leader commits by counting replicas only for entries from its current term;
- a no-op entry appended when a leader is elected, so entries from earlier terms become committable promptly;
- persistence: `currentTerm`, `votedFor` and the log survive a crash; everything else is volatile.

Optional, off by default: PreVote, CheckQuorum, and log compaction with snapshots (section 9).

Not implemented (see the README roadmap): membership changes, leader leases, client sessions and linearizable reads.

## 3. The oracle

`invariants.ts` is a global observer. It sees every node at once, which no real node can, and checks the five properties from Figure 3 of the paper:

| Invariant            | How it is checked                                                                                                                                                                                                           |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Election Safety      | a map from term to the node elected in it; a second node elected in the same term is a violation                                                                                                                            |
| Leader Append-Only   | any log truncation performed while the node is leader                                                                                                                                                                       |
| Log Matching         | after every log change, the changed log is compared with every other log: if they hold the same term at some index, every earlier entry must match. With snapshots on, a compacted prefix is compared by digest (section 9) |
| Leader Completeness  | when a node wins an election, its log (as it was at that moment, before the new no-op) must contain every entry ever committed, counting its snapshot as the entries it replaced                                            |
| State Machine Safety | a global record of committed entries by index; committing a different entry at a known index is a violation                                                                                                                 |

The oracle reports each invariant once and records the virtual time and event index, so the UI can jump straight to the moment it broke.

A clean fuzz run proves nothing unless the checks can fire. Every invariant has a positive-control test (`tests/invariants.test.ts`) that builds a bad state by hand and asserts the check reports it. Leader Append-Only is the one property none of the injected bugs break: in this implementation a leader always steps down before it accepts entries from another leader, so it never truncates while leading. Its positive control is the evidence that the check works.

## 4. Injected bugs

Each bug is a real, well-known way to get Raft wrong. Each is one flag in `raft.ts`, checked where the rule applies (`skipUpToDateCheck` in both the vote and the pre-vote handler).

| Bug                          | What changes                                                  | Invariant it breaks | Pinned counterexample            |
| ---------------------------- | ------------------------------------------------------------- | ------------------- | -------------------------------- |
| `commitPriorTerm` (Figure 8) | the leader counts replicas for entries from earlier terms too | Leader Completeness | seed 2829: 31 faults shrunk to 6 |
| `forgetVoteOnRestart`        | `votedFor` is lost on restart                                 | Election Safety     | seed 338: 83 faults shrunk to 1  |
| `skipUpToDateCheck`          | votes are granted without comparing logs                      | Leader Completeness | seed 2: 58 faults shrunk to 1    |

`commitPriorTerm` deliberately removes only the 5.4.2 counting rule and keeps the election no-op. With the no-op in place the bug is much harder to hit, because a new leader usually replicates its no-op before anything else. That is the realistic version: implementations that forget the rule usually still append a no-op.

The pinned counterexamples live in `src/sim/scenarios.ts`. The test suite checks that each one still fails, and that the same schedule passes with the bug switched off, which shows the flag is the cause.

## 5. Fuzzing

`nemesis.ts` generates a fault schedule up front, in the style of Jepsen's nemesis. Faults arrive with exponentially distributed gaps (mean 300 ms of virtual time) and are drawn from:

| Fault                                                             | Weight |
| ----------------------------------------------------------------- | ------ |
| crash the current leader, restart after 10 to 600 ms              | 25%    |
| crash a random node, restart after 10 to 600 ms                   | 20%    |
| isolate the leader with 0 to 2 followers, heal after 80 to 900 ms | 20%    |
| random two-way partition, heal after 80 to 900 ms                 | 20%    |
| change message loss to 0%, 5%, 15% or 30%                         | 15%    |

With 15% probability a slot is instead a flapping node: one node crashes every 15 to 60 ms for 200 to 700 ms, restarting after 2 to 20 ms each time. Lost-vote bugs need a node to crash and come back within a single election, and this pattern makes that common.

Every fault is self-contained: a crash carries its own restart delay and a partition its own heal delay. Leader-targeted faults are resolved when they fire rather than when they are generated. Both properties matter for shrinking: any subset of a schedule is still a valid schedule, and "crash the leader" still means something after the faults before it are removed.

The fuzzing profile (`fuzzConfig`) is more hostile than the interactive one: latency spread 5 to 45 ms (heavy reordering), 2% loss, 1% duplication, a client write every 20 to 120 ms, a narrow election-timeout window (150 to 220 ms, more split votes) and one entry per AppendEntries (lagging followers catch up slowly, which widens the windows where logs disagree).

Measured over consecutive seeds starting at 1, with 6 seconds of virtual time per seed:

| Mode                  | Runs with a violation | First seed that fails |
| --------------------- | --------------------- | --------------------- |
| correct (no bugs)     | 0 of 20,000           | none                  |
| `commitPriorTerm`     | 15 of 10,000 (0.15%)  | 77                    |
| `forgetVoteOnRestart` | 40 of 10,000 (0.4%)   | 213                   |
| `skipUpToDateCheck`   | 9,019 of 10,000 (90%) | 1                     |

Throughput on a laptop is about 4 million events per second in a single thread. CI runs 20,000 correct-mode seeds on every push.

## 6. Shrinking

`shrink()` in `fuzz.ts` minimises the fault list with delta debugging (a complement-only variant of Zeller's ddmin):

1. Drop every fault scheduled after the violation; it never fired.
2. Split the list into `n` chunks and try removing each chunk. If the run still breaks **the same invariant**, keep the smaller list and coarsen the split; otherwise refine it, down to single faults.
3. Trim the duration to just past the violation.

The seed stays fixed throughout, so each candidate is replayed deterministically. Requiring the same invariant (not just any violation) keeps the shrinker from wandering to an unrelated failure. The run budget defaults to 400 replays; typical shrinks finish in 20 to 200.

## 7. The UI

`src/ui/controller.ts` owns the running cluster and knows nothing about the DOM. The page drives it from `requestAnimationFrame` (at 1x, 100 ms of virtual time per real second, so individual messages are visible), and React subscribes to a version counter with `useSyncExternalStore`, so there is no React state update per simulation event.

Switching a Raft extension under Controls reloads the current seed and its scheduled faults from t = 0, because an extension changes behaviour from the first event; operator actions recorded so far are dropped. The legend shows an extension's message types only while it is on.

Time travel is re-simulation. Scrubbing backwards rebuilds the cluster from its session and replays to the target, which takes milliseconds at this scale. Acting after scrubbing back discards the old future and starts a new branch. A share link encodes the session and the current time in the URL fragment, and the decoder validates every field before use. Switched-on extensions travel as an optional `x` list of names; a link without `x` is textbook Raft, and an unknown name rejects the link rather than being ignored. Opening a link replays the run synchronously, so links are limited to the first 10 minutes of simulated time (`MAX_SHARED_TIME`); a longer time would freeze the page.

The fuzzer runs in a Web Worker in slices of 25 seeds and yields between slices, so the page stays responsive and a stop request takes effect promptly.

Below the `lg` breakpoint a fixed playback dock (Back, Play or Pause, Step) keeps the controls in reach while the cluster is on screen. At `lg` and above it is `display: none`, which also removes it from the accessibility tree, so each control has one accessible name per viewport.

The social card `public/og.png` is a 1200x630 screenshot of the built site opened on the share link for the pinned Figure 8 counterexample (`PINNED.commitPriorTerm`), taken once the cluster card shows the violation.

## 8. Testing

| Layer                                  | What it covers                                                                                                                                                                                                                                                                                        |
| -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| unit (`tests/raft.test.ts` and others) | node handlers in isolation, the scheduler, replay and seek, the session codec                                                                                                                                                                                                                         |
| positive controls                      | each invariant fires on a hand-built bad state                                                                                                                                                                                                                                                        |
| scenario tests                         | election, replication, leader crash, minority partition and heal (the cut-off leader's uncommitted entries are overwritten, nothing committed is lost)                                                                                                                                                |
| property tests (fast-check)            | random fault schedules never violate safety in either profile; runs are deterministic; after faults stop, a leader is elected and a new write commits everywhere                                                                                                                                      |
| fuzz                                   | 300 seeds in the unit suite; 20,000 in CI; each bug is caught within a seed budget and shrinks to a smaller schedule that still fails                                                                                                                                                                 |
| pinned counterexamples                 | still fail with the bug on, pass with it off                                                                                                                                                                                                                                                          |
| tour                                   | every guided-tour step reaches its end state headlessly                                                                                                                                                                                                                                               |
| end to end (Playwright)                | election on load, share-link replay and its violation banner, crashing a server by clicking it, the Inject a bug shortcut, the phone playback dock (no horizontal scroll at 320 px), tour, fuzz and replay, zero console errors, axe with no serious or critical findings at desktop and phone widths |

Coverage of `src/sim` is enforced at 90% lines, functions and statements and 80% branches.

## 9. Raft extensions

Extensions from Ongaro's PhD thesis, _Consensus: Bridging Theory and Practice_ (Stanford, 2014). Each is a field on `RaftConfig` set by `ExtensionFlags`, and each is off by default in both timing profiles. Off means the code path is not taken and no extra random numbers are drawn, so a run with every extension off is identical to a run from before they existed. `tests/golden.test.ts` pins run fingerprints taken on the commit before the first extension to prove it.

### PreVote

Thesis section 9.6 (and section 4.2.3 on disruptive servers). Without it, a server cut off from the cluster times out again and again, raising its term each time. When it reconnects, its higher term makes the leader step down, even though the leader was healthy and the returning server's log is usually too stale to win.

With `preVote` on, an election timeout makes a follower a **pre-candidate** instead of a candidate. It keeps its term and vote, and sends `PreVote` carrying the term it would use (`currentTerm + 1`) and its last log index and term. A server grants a pre-vote only if all of these hold:

- the proposed term is above its own;
- it is not the leader itself;
- it has not heard from a leader for at least the minimum election timeout;
- the pre-candidate's log is at least as up to date as its own (section 5.4.1).

Granting changes nothing on the voter: not its term, not its vote, not its election timer. A `PreVote` with a higher term does not make the receiver step down, unlike every other message. The reply carries the voter's real term, so a pre-candidate that hears of a higher term steps down as usual. Once a majority (counting itself) grants, the pre-candidate starts a normal election with `currentTerm + 1`. Each pre-vote round carries a counter that the reply echoes, because a pre-candidate keeps its term between rounds and so the proposed term alone cannot tell one round from the next. A reply from an earlier round, or from a server that has moved on, is ignored. The counter survives a crash, so a reply sent before a restart cannot match a round started after it. A crash clears the round and the record of leader contact. A pre-candidate that grants a real `RequestVote` in its own term becomes a follower, since a candidate of that term exists and it has voted for it.

The leader-contact check is what stops the disruption: the servers still talking to the leader refuse, so the returning server never collects a majority and its term stays where it was. `tests/cluster.test.ts` isolates one follower for 3 seconds and heals it. Without PreVote its term climbs from 1 to 15 and the leader steps down on reconnect. With PreVote its term stays at 1, the same leader keeps the same term, and the returning server catches up through ordinary AppendEntries. A crashed leader is still replaced, because then no server hears from a leader.

The `skipUpToDateCheck` bug skips the log comparison for pre-votes as well as votes.

Effect on the fuzzer, measured over consecutive seeds from 1 with the same fault schedules:

| Mode                  | First seed that fails, without PreVote | With PreVote |
| --------------------- | -------------------------------------- | ------------ |
| correct (no bugs)     | none                                   | none         |
| `commitPriorTerm`     | 77                                     | 9,303        |
| `forgetVoteOnRestart` | 213                                    | 164          |
| `skipUpToDateCheck`   | 1                                      | 1            |

PreVote removes most failed elections: over the first 300 correct-mode seeds, the highest term reached falls from 19.4 to 7.7 on average, while the number of leaders elected falls only from 6.6 to 5.4. The Figure 8 schedule behind `commitPriorTerm` needs a run of elections in rising terms with crashes in between, so the fuzzer reaches it far less often. The bug is still there and still caught; the unit suite pins seed 9303 for it, and the deep fuzz gate checks the other two bugs with PreVote on. The fuzzer panel reads the same table as the deep gate (`REACH` in `src/sim/scenarios.ts`) and warns, before and after a hunt, when the chosen bug needs more seeds than the hunt runs, so a clean 5,000-seed hunt for `commitPriorTerm` with PreVote on is not mistaken for a clean bill. A combination of extensions with no row in that table is called unmeasured in the same words: a clean hunt there proves little, and a test walks every combination of extension switches to keep it that way.

### CheckQuorum

Thesis section 6.2. In textbook Raft a leader cut off in a minority keeps its role until it hears a higher term, which can take as long as the partition lasts. It keeps accepting client writes that it can never commit, and a client talking to it sees a live leader while the majority side has already elected another.

With `checkQuorum` on, the leader records which followers answered an AppendEntries in its current term (any reply counts, success or not). Every `ceil(electionTimeoutMax / heartbeatInterval)` heartbeats, a window of at least one full election timeout, it checks that the followers it heard from plus itself form a majority, then starts the next window with an empty set. If they do not, it steps down:

- it becomes a follower in the **same** term (nothing it heard justifies a new term), with no known leader;
- it stops its heartbeat timer and starts an election timer, like any follower;
- client writes sent to it are rejected from then on.

The window is not aligned with the cut: a partition that starts part way through a window still finds replies from before the cut in it, so that window passes and the leader steps down at the end of the next one. The detection time is therefore between one and two windows, at most 2 x `electionTimeoutMax` after the cut, which is what `tests/cluster.test.ts` pins. The check rides on the heartbeat that is already scheduled, so it adds no timer and draws no random numbers while the leader stays in contact. Both the window and the set start over when a node becomes leader and when it crashes. The trace reports the step-down as "lost contact with a majority", distinct from stepping down on a higher term.

`tests/cluster.test.ts` isolates the leader of five with one follower: without CheckQuorum it is still leader 1.5 seconds later and appends a write it cannot commit; with CheckQuorum it steps down within two election timeouts and rejects the write. The control isolates the leader with two followers, three of five, which is a majority, so it keeps leading. Combined with PreVote, the deposed leader also stays at its term: its side of the partition never gathers a majority of pre-votes.

The thesis pairs CheckQuorum with servers ignoring RequestVote while they still hear from a leader (section 4.2.3). That rule is not modelled separately here; PreVote's leader-contact check covers the same ground for pre-votes.

CheckQuorum on its own leaves every bug's first failing seed in the table above unchanged (77, 213 and 1), though it changes about half of the first 300 correct-mode runs. With PreVote as well, `commitPriorTerm` first fails at seed 1,276, `forgetVoteOnRestart` at 164 and `skipUpToDateCheck` at 1.

### Log compaction and snapshots

Raft paper section 7 and thesis chapter 5. Without compaction a log grows forever, and a server that restarts has to replay all of it. With `snapshots` on, each server replaces a committed prefix of its log with a snapshot, and a leader that has discarded entries a follower still needs sends the snapshot instead.

The simulated state machine is the ordered list of applied commands, so a snapshot holds a digest of that list rather than the list itself: `{ lastIncludedIndex, lastIncludedTerm, digest }`, where the digest is FNV-1a over `term:cmd;` for each entry in order (`src/sim/snapshot.ts`). Two servers that applied the same entries hold the same digest. The snapshot is persistent state, like the log, and survives a crash; a restarted server sets its commit index to the snapshot's last index.

A node keeps `entries`, the entries after its snapshot, and every index lookup goes through the snapshot base. Asking for the term of an index below the base throws, so any code path that would read a compacted entry fails loudly instead of reading the wrong slot.

**Taking a snapshot.** Every server compacts independently. When it is about to raise its commit index and at least `snapshotThreshold` committed entries sit in its log (8 in the interactive profile, 3 when fuzzing), it first compacts everything committed before this step, then commits. Compacting only the earlier commits keeps the newly committed entries in the log until the oracle has seen them.

**InstallSnapshot.** When a follower's `nextIndex` falls at or below the leader's snapshot, the leader sends `InstallSnapshot` with the whole snapshot in one message (real systems send it in chunks). The receiver handles the term and leader contact exactly as for AppendEntries, then:

- a snapshot at or below its commit index is old news, whether a duplicate or delayed: nothing changes, and the reply confirms the snapshot's last index;
- otherwise, if its log holds an entry at the snapshot's last index with the same term, it keeps the entries after it; if not, it discards its whole log;
- it adopts the snapshot, commits through its last index, and replies with that index.

The leader treats the reply like a successful AppendEntries reply: it raises `matchIndex` and `nextIndex`, advances its commit index, and sends the entries after the snapshot. Under CheckQuorum the reply counts as contact. The leader keeps at most one snapshot outstanding per peer: it remembers the last index it sent, does not repeat it on later client writes or replies, and resends only on the heartbeat tick, so a lost snapshot is recovered. Only the reply to the outstanding snapshot clears it.

**AppendEntries below a snapshot.** A follower can receive AppendEntries whose `prevLogIndex` lies inside its own snapshot, for example when the leader has not yet heard about an install. Everything up to the snapshot is committed and, by Leader Completeness, also in the leader's log, so the follower drops the entries at or below its snapshot. If nothing remains it replies success at its snapshot index. Otherwise the last dropped entry supplies the leader's term at the snapshot index, and the usual consistency check runs from there. The fast-backtracking walk that skips over a conflicting term stops just above the snapshot.

**The oracle with snapshots.** A snapshot hides individual entries, so each check compares what it can still see, and compares compacted prefixes by digest. The oracle keeps a digest of every committed prefix. It builds them on demand, extending the list the first time a snapshot at a higher index is checked.

- A new snapshot, taken or installed, and the snapshot a server reloads when it restarts, must cover only committed entries, and its digest and last term must match the committed prefix. Anything else is a State Machine Safety violation: the server applied something that was never committed there.
- A commit checks the entries above the snapshot one by one, as before; the snapshot part was already checked.
- Leader Completeness checks the new leader's snapshot against the committed prefix, then the entries above it.
- Log Matching compares two servers above the higher of their two snapshots, entry by entry. When the two logs agree on a term at some index at or above that point, the digests at that point must also match. When one log ends below the other's snapshot there is no entry to compare in place, so the shorter log is checked against the committed entries in the same way as in the next case. When the two logs differ in term at that point, the server without the higher snapshot still shows the entries below it, so they are compared with the committed entries: the highest index below the snapshot where it agrees on term with what was committed must be preceded only by committed entries.

With no snapshot the base is 0 and every check runs exactly as before. `tests/invariants.test.ts` holds positive controls for each case: a snapshot whose digest or last term is wrong, one that reaches past the committed entries, a leader with a forged snapshot, two logs that agree above their snapshots but differ inside them, two logs whose terms differ at the higher snapshot but whose entries below it disagree with what was committed, and a log that ends below the other's snapshot with such an entry.

`tests/cluster.test.ts` crashes a follower, commits 20 writes, and restarts it. The leader has compacted past the follower's log, so the follower catches up from an InstallSnapshot and ends with the same state machine as everyone else. With snapshots off it catches up through AppendEntries and nothing is compacted. Another test tampers with one server's snapshot digest, and the oracle reports a Log Matching violation while that server is still crashed, before any restart, and a State Machine Safety violation when the tampered snapshot is reloaded at the restart.

Snapshot bugs are pinned by `tests/snapshot-bugs.test.ts`. It plants each bug into every node (by replacing one method on the live instances, not through the `BugFlags` of section 4, because those are hunted with every extension off, where a snapshot bug could never fire), runs the seeded fuzzer with snapshots on, and requires the oracle to report it. A digest that is wrong, a last term that is wrong, and a snapshot that reaches past the commit index each fail State Machine Safety at seed 1. Keeping a log suffix that conflicts with an installed snapshot fails Log Matching at seed 16. The same hundred seeds with no planted bug report nothing. `tests/cluster.test.ts` also tampers with a persisted snapshot and checks that the oracle reports it at the restart itself. A stale InstallSnapshot that drops committed entries from a follower is not reachable by the fuzzer, because it does harm only through an unlucky later election; a unit test in `tests/raft.test.ts` pins the correct behaviour instead.

In fuzz runs with snapshots on, followers install a snapshot in 296 of the first 300 seeds. Effect on the fuzzer, measured the same way as the PreVote table:

| Mode                  | Snapshots only | PreVote, CheckQuorum and snapshots |
| --------------------- | -------------- | ---------------------------------- |
| correct (no bugs)     | none           | none                               |
| `commitPriorTerm`     | 2,319          | 569                                |
| `forgetVoteOnRestart` | 198            | 67                                 |
| `skipUpToDateCheck`   | 1              | 1                                  |

A leader sends a follower that needs compacted entries one InstallSnapshot at a time: further writes and replies do not repeat it while it is unanswered, and only the heartbeat tick resends, so a lost snapshot is recovered. With fewer redundant messages the fuzzer reaches different schedules, which is why the first failing seeds above differ from earlier runs that sent a snapshot with every write.

A follower that replies to an AppendEntries that lies wholly inside its snapshot says it matches the leader up to the snapshot, without comparing logs. That is sound only because every leader holds the committed entries (Leader Completeness); with an injected bug that breaks it, first-hit seeds can shift with snapshots on.
