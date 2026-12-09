import type { Cluster } from '../src/sim/cluster'
import { hashString } from '../src/sim/rng'
import { type ExtensionFlags, NO_EXTENSIONS } from '../src/sim/types'

/** Every extension combination the property and fuzz suites cover. */
export const EXTENSION_SETS: Record<string, ExtensionFlags> = {
  PreVote: { ...NO_EXTENSIONS, preVote: true },
  CheckQuorum: { ...NO_EXTENSIONS, checkQuorum: true },
  'PreVote and CheckQuorum': { ...NO_EXTENSIONS, preVote: true, checkQuorum: true },
  Snapshots: { ...NO_EXTENSIONS, snapshots: true },
  'All three': { preVote: true, checkQuorum: true, snapshots: true },
}

/** A fingerprint of everything observable about a run: its trace and every node's state. */
export function fingerprint(cluster: Cluster): number {
  const nodes = cluster.nodes.map((n) => ({
    term: n.currentTerm,
    voted: n.votedFor,
    role: n.role,
    alive: n.alive,
    commit: n.commitIndex,
    log: n.entries,
    // Only present once a snapshot exists, so runs without one hash as they always did.
    ...(n.snapshot.lastIncludedIndex > 0 ? { snapshot: n.snapshot } : {}),
  }))
  return hashString(
    JSON.stringify({
      now: cluster.now,
      events: cluster.eventCount,
      trace: cluster.trace,
      nodes,
      stats: cluster.stats,
    }),
  )
}

export const logsOf = (cluster: Cluster) =>
  cluster.nodes.map((n) => n.entries.map((e) => `${e.cmd}@${e.term}`).join(' '))
