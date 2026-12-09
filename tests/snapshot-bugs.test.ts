import { describe, expect, it } from 'vitest'
import { Cluster } from '../src/sim/cluster'
import { caseConfig, makeCase } from '../src/sim/fuzz'
import type { Effect, RaftNode } from '../src/sim/raft'
import { extendDigest } from '../src/sim/snapshot'
import { type InstallSnapshot, type InvariantId, NO_BUGS, NO_EXTENSIONS } from '../src/sim/types'

// Snapshot bugs are planted into live nodes here, not through BugFlags: the flags belong to
// the textbook protocol and every flag is hunted with no extension on, where a snapshot bug
// could never fire. Each plant replaces one method of every node, then the seeded fuzzer runs
// with snapshots on, and the oracle has to report the planted bug. docs/DESIGN.md cites these.

/** The private methods a plant overrides or calls. */
interface Internals {
  maybeCompact(effects: Effect[]): void
  handleInstallSnapshot(msg: InstallSnapshot, now: number, effects: Effect[]): void
  acceptLeader(term: number, leaderId: number, now: number, effects: Effect[]): void
  snapshotReply(to: number, matchIndex: number, effects: Effect[]): void
}

type Plant = (node: RaftNode) => void

/** Wrap compaction: run the real one, then corrupt (or extend) the snapshot it just took. */
const afterCompaction =
  (corrupt: (node: RaftNode) => void): Plant =>
  (node) => {
    const internals = node as unknown as Internals
    const compact = internals.maybeCompact.bind(node)
    internals.maybeCompact = (effects) => {
      const before = node.snapshot
      compact(effects)
      if (node.snapshot !== before) corrupt(node)
    }
  }

const PLANTS = {
  'a digest that is wrong': afterCompaction((node) => {
    node.snapshot = { ...node.snapshot, digest: node.snapshot.digest ^ 1 }
  }),
  'a last term that is wrong': afterCompaction((node) => {
    node.snapshot = { ...node.snapshot, lastIncludedTerm: node.snapshot.lastIncludedTerm + 1 }
  }),
  'a snapshot that reaches past the commit index': afterCompaction((node) => {
    const rest = node.entries
    const last = rest.at(-1)
    if (last === undefined) return
    node.snapshot = {
      lastIncludedIndex: node.snapshot.lastIncludedIndex + rest.length,
      lastIncludedTerm: last.term,
      digest: extendDigest(node.snapshot.digest, rest),
    }
    node.entries = []
  }),
  'keeping a log suffix that conflicts with the installed snapshot': (node) => {
    const internals = node as unknown as Internals
    internals.handleInstallSnapshot = (msg, now, effects) => {
      if (msg.term < node.currentTerm) {
        internals.snapshotReply(msg.leaderId, 0, effects)
        return
      }
      internals.acceptLeader(msg.term, msg.leaderId, now, effects)
      const last = msg.lastIncludedIndex
      if (last > node.commitIndex) {
        // BUG: keeps the suffix whenever the log is long enough, without comparing terms at `last`.
        const keep = last <= node.lastLogIndex
        node.entries = keep ? node.entries.slice(last - node.snapshot.lastIncludedIndex) : []
        node.snapshot = {
          lastIncludedIndex: last,
          lastIncludedTerm: msg.lastIncludedTerm,
          digest: msg.digest,
        }
        effects.push(
          { kind: 'snapshot', installed: true },
          { kind: 'commit', from: node.commitIndex, to: last },
        )
        node.commitIndex = last
      }
      internals.snapshotReply(msg.leaderId, last, effects)
    }
  },
} satisfies Record<string, Plant>

const SNAPSHOTS = { ...NO_EXTENSIONS, snapshots: true }

/** Run seeds in order and return the first seed whose run breaks a safety property. */
function firstViolation(seeds: number, plant?: Plant) {
  for (let seed = 1; seed <= seeds; seed++) {
    const fuzzCase = makeCase(seed, NO_BUGS, undefined, SNAPSHOTS)
    const cluster = new Cluster(caseConfig(fuzzCase), {
      timed: fuzzCase.faults,
      recordTrace: false,
      trackMessages: false,
    })
    if (plant) for (const node of cluster.nodes) plant(node)
    cluster.runUntil(fuzzCase.duration)
    if (cluster.violation) return { seed, invariant: cluster.violation.invariant }
  }
  return null
}

const EXPECTED: Record<keyof typeof PLANTS, { invariant: InvariantId; withinSeeds: number }> = {
  'a digest that is wrong': { invariant: 'stateMachineSafety', withinSeeds: 10 },
  'a last term that is wrong': { invariant: 'stateMachineSafety', withinSeeds: 10 },
  'a snapshot that reaches past the commit index': { invariant: 'stateMachineSafety', withinSeeds: 10 },
  'keeping a log suffix that conflicts with the installed snapshot': {
    invariant: 'logMatching',
    withinSeeds: 100,
  },
}

describe('the oracle catches snapshot bugs planted in the nodes', () => {
  it('reports nothing on the same seeds without a planted bug', () => {
    expect(firstViolation(100)).toBeNull()
  })

  it.each(Object.keys(PLANTS) as (keyof typeof PLANTS)[])('%s', { timeout: 30_000 }, (name) => {
    const { invariant, withinSeeds } = EXPECTED[name]
    const found = firstViolation(withinSeeds, PLANTS[name])
    expect(found?.invariant).toBe(invariant)
  })
})
