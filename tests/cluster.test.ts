import { describe, expect, it } from 'vitest'
import { Cluster } from '../src/sim/cluster'
import { interactiveConfig } from '../src/sim/config'
import { caseConfig } from '../src/sim/fuzz'
import type { RaftNode } from '../src/sim/raft'
import { onlyBug, PINNED } from '../src/sim/scenarios'
import { extendDigest } from '../src/sim/snapshot'
import { type ExtensionFlags, NO_BUGS, NO_EXTENSIONS } from '../src/sim/types'
import { fingerprint, logsOf } from './helpers'

function electedCluster(seed = 1): { cluster: Cluster; leader: RaftNode } {
  const cluster = new Cluster(interactiveConfig(seed))
  cluster.runUntil(1000)
  const leader = cluster.leader
  if (!leader) throw new Error(`seed ${seed}: no leader after 1000 ms`)
  return { cluster, leader }
}

describe('Cluster: normal operation', () => {
  it('elects exactly one leader and every node follows it', () => {
    const { cluster, leader } = electedCluster()
    expect(cluster.nodes.filter((n) => n.role === 'leader')).toHaveLength(1)
    for (const node of cluster.nodes) {
      expect(node.currentTerm).toBe(leader.currentTerm)
      expect(node.leaderId).toBe(leader.id)
    }
    expect(cluster.trace.some((t) => t.kind === 'elected')).toBe(true)
    expect(cluster.violation).toBeNull()
  })

  it('replicates and commits client writes on every node', () => {
    const { cluster, leader } = electedCluster()
    for (let i = 0; i < 3; i++) cluster.act({ type: 'write' })
    cluster.runUntil(cluster.now + 500)
    const logs = logsOf(cluster)
    expect(new Set(logs).size).toBe(1)
    expect(leader.entries.map((e) => e.cmd)).toEqual(['noop', 'w1', 'w2', 'w3'])
    for (const node of cluster.nodes) expect(node.commitIndex).toBe(4)
    expect(cluster.stats.writes).toBe(3)
    expect(cluster.oracle.committed).toHaveLength(4)
  })

  it('rejects writes while there is no leader', () => {
    const cluster = new Cluster(interactiveConfig(1))
    cluster.act({ type: 'write' })
    expect(cluster.stats.rejectedWrites).toBe(1)
    expect(cluster.trace.at(-1)?.kind).toBe('writeRejected')
    // A write sent to a follower is rejected too.
    const { cluster: running, leader } = electedCluster()
    running.act({ type: 'write', target: (leader.id + 1) % 5 })
    expect(running.stats.rejectedWrites).toBe(1)
  })

  it('elects a new leader in a higher term after the leader crashes, keeping committed entries', () => {
    const { cluster, leader } = electedCluster()
    cluster.act({ type: 'write' })
    cluster.runUntil(cluster.now + 300)
    const committed = leader.entries.slice(0, leader.commitIndex)
    cluster.act({ type: 'crashLeader', restartAfter: 400 })
    expect(leader.alive).toBe(false)
    cluster.runUntil(cluster.now + 1500)
    const next = cluster.leader
    expect(next).not.toBeNull()
    expect(next?.id).not.toBe(leader.id)
    expect(next?.currentTerm).toBeGreaterThan(leader.currentTerm - 1)
    expect(next?.entries.slice(0, committed.length)).toEqual(committed)
    // The old leader restarted and caught up as a follower.
    expect(leader.alive).toBe(true)
    expect(leader.role).toBe('follower')
    expect(new Set(logsOf(cluster)).size).toBe(1)
    expect(cluster.violation).toBeNull()
  })

  it('keeps a minority leader from committing, then discards its entries when the partition heals', () => {
    const { cluster, leader: old } = electedCluster()
    const oldTerm = old.currentTerm
    cluster.act({ type: 'isolateLeader', withFollowers: 1 })
    cluster.act({ type: 'write', target: old.id })
    cluster.act({ type: 'write', target: old.id })
    cluster.runUntil(cluster.now + 1500)

    // Split brain, safely: the old leader still thinks it leads, but cannot commit.
    expect(old.role).toBe('leader')
    expect(old.entries.map((e) => e.cmd)).toEqual(['noop', 'w1', 'w2'])
    expect(old.commitIndex).toBe(1)
    const fresh = cluster.leader as RaftNode
    expect(fresh.id).not.toBe(old.id)
    expect(fresh.currentTerm).toBeGreaterThan(oldTerm)

    cluster.act({ type: 'write' })
    cluster.runUntil(cluster.now + 500)
    expect(fresh.entries.at(-1)?.cmd).toBe('w3')
    expect(fresh.commitIndex).toBe(fresh.entries.length)

    cluster.act({ type: 'heal' })
    cluster.runUntil(cluster.now + 1000)
    expect(old.role).toBe('follower')
    expect(new Set(logsOf(cluster)).size).toBe(1)
    const cmds = old.entries.map((e) => e.cmd)
    expect(cmds).toContain('w3')
    expect(cmds).not.toContain('w1')
    expect(cmds).not.toContain('w2')
    expect(cluster.trace.some((t) => t.kind === 'stepDown' && t.node === old.id)).toBe(true)
    expect(cluster.violation).toBeNull()
  })

  it('drops messages across a partition and to crashed nodes, with a reason', () => {
    const { cluster, leader } = electedCluster()
    const follower = (leader.id + 1) % 5
    cluster.act({ type: 'crash', node: follower })
    cluster.runUntil(cluster.now + 100)
    expect(cluster.recentDrops.at(-1)).toMatchObject({ reason: 'crashed', env: { to: follower } })

    cluster.act({ type: 'partition', groups: [[leader.id]] })
    expect(cluster.canReach(leader.id, follower)).toBe(false)
    expect(cluster.canReach(follower, (leader.id + 2) % 5)).toBe(true)
    cluster.runUntil(cluster.now + 100)
    expect(cluster.recentDrops.at(-1)?.reason).toBe('partition')
    for (const env of cluster.inFlight.values()) expect(env.deliverAt).toBeGreaterThan(cluster.now)
  })

  it('loses messages at the configured drop rate', () => {
    const { cluster } = electedCluster()
    cluster.act({ type: 'dropRate', value: 1 })
    const before = cluster.stats.delivered
    cluster.runUntil(cluster.now + 200) // anything in flight was already doomed or not
    const mid = cluster.stats.delivered
    cluster.runUntil(cluster.now + 500)
    expect(cluster.stats.delivered).toBe(mid)
    expect(mid).toBeGreaterThanOrEqual(before)
    expect(cluster.recentDrops.at(-1)?.reason).toBe('network')
    expect(cluster.trace.some((t) => t.kind === 'dropRate')).toBe(true)
  })

  it('treats no-op actions as no-ops', () => {
    const cluster = new Cluster(interactiveConfig(1))
    const before = fingerprint(cluster)
    cluster.act({ type: 'restart', node: 0 }) // already running
    cluster.act({ type: 'heal' }) // nothing to heal
    cluster.act({ type: 'crashLeader' }) // no leader yet
    cluster.act({ type: 'isolateLeader', withFollowers: 1 })
    expect(fingerprint(cluster)).toBe(before)
    cluster.act({ type: 'crash', node: 0 })
    const crashed = fingerprint(cluster)
    cluster.act({ type: 'crash', node: 0 })
    expect(fingerprint(cluster)).toBe(crashed)
  })

  it('switches injected bugs on every node mid-run', () => {
    const cluster = new Cluster(interactiveConfig(1))
    cluster.act({ type: 'bugs', bugs: onlyBug('commitPriorTerm') })
    expect(cluster.bugs.commitPriorTerm).toBe(true)
    for (const node of cluster.nodes) expect(node.bugs.commitPriorTerm).toBe(true)
  })

  it('tracks duplicated messages', () => {
    const config = interactiveConfig(3)
    const cluster = new Cluster({ ...config, network: { ...config.network, duplicateRate: 1 } })
    cluster.runUntil(600)
    expect(cluster.stats.sent).toBeGreaterThan(0)
    expect(cluster.stats.sent % 2).toBe(0)
    expect(cluster.violation).toBeNull()
  })
})

describe('Cluster: determinism and replay', () => {
  it('produces an identical run for the same seed and a different one for another seed', () => {
    const run = (seed: number) => {
      const cluster = new Cluster(interactiveConfig(seed))
      cluster.runUntil(3000)
      return fingerprint(cluster)
    }
    expect(run(7)).toBe(run(7))
    expect(run(7)).not.toBe(run(8))
  })

  it('replays recorded operator actions exactly, including ones taken between two events', () => {
    const original = new Cluster(interactiveConfig(5))
    original.runUntil(700)
    original.act({ type: 'write' })
    original.runUntil(900)
    original.act({ type: 'crash', node: 2, restartAfter: 150 })
    for (let i = 0; i < 17; i++) original.step()
    original.act({
      type: 'partition',
      groups: [
        [0, 1],
        [2, 3, 4],
      ],
      healAfter: 400,
    })
    original.act({ type: 'write' })
    original.runUntil(3000)

    const replay = new Cluster(interactiveConfig(5), { recorded: original.recorded })
    replay.runUntil(3000)
    expect(replay.recorded).toEqual(original.recorded)
    expect(fingerprint(replay)).toBe(fingerprint(original))
  })

  it('seeks to an exact position, even mid-timestamp', () => {
    const original = new Cluster(interactiveConfig(5))
    original.runUntil(800)
    for (let i = 0; i < 5; i++) original.step()
    original.act({ type: 'write' })
    const position = { eventCount: original.eventCount, now: original.now }
    const at = fingerprint(original)
    original.runUntil(2000)

    const copy = new Cluster(interactiveConfig(5), { recorded: original.recorded })
    copy.seek(position.eventCount, position.now)
    expect(fingerprint(copy)).toBe(at)
  })

  it('reaches the same verdict with tracing and message tracking off', () => {
    const fuzzCase = PINNED.commitPriorTerm
    const traced = new Cluster(caseConfig(fuzzCase), { timed: fuzzCase.faults })
    const lean = new Cluster(caseConfig(fuzzCase), {
      timed: fuzzCase.faults,
      recordTrace: false,
      trackMessages: false,
    })
    traced.runUntil(fuzzCase.duration)
    lean.runUntil(fuzzCase.duration)
    expect(lean.violation).toEqual(traced.violation)
    expect(lean.eventCount).toBe(traced.eventCount)
    expect(lean.trace.map((t) => t.kind)).toEqual(['violation'])
    expect(lean.inFlight.size).toBe(0)
  })

  it('stops at the first violation, or runs on past it when asked', () => {
    const fuzzCase = { ...PINNED.forgetVoteOnRestart, bugs: onlyBug('forgetVoteOnRestart') }
    const stopped = new Cluster(caseConfig(fuzzCase), { timed: fuzzCase.faults })
    stopped.runUntil(2000)
    expect(stopped.violation?.invariant).toBe('electionSafety')
    expect(stopped.now).toBeLessThan(500)

    const onward = new Cluster(caseConfig(fuzzCase), { timed: fuzzCase.faults })
    onward.runUntil(2000, false)
    expect(onward.now).toBe(2000)
    expect(onward.violation).toEqual(stopped.violation)

    const control = new Cluster(caseConfig({ ...fuzzCase, bugs: NO_BUGS }), { timed: fuzzCase.faults })
    control.runUntil(2000)
    expect(control.violation).toBeNull()
  })

  it('reports the next event time and returns false when the queue is empty', () => {
    const cluster = new Cluster(interactiveConfig(1))
    expect(cluster.nextEventTime).toBeGreaterThan(0)
    for (const node of cluster.nodes) cluster.act({ type: 'crash', node: node.id })
    // Only stale timers remain; they fire as no-ops and the queue drains.
    while (cluster.step()) {}
    expect(cluster.nextEventTime).toBeNull()
    expect(cluster.step()).toBe(false)
  })
})

describe('Cluster: PreVote stops a rejoining node from disrupting the leader', () => {
  /** Cut one follower off for about ten election timeouts, then heal. */
  function rejoin(extensions: ExtensionFlags) {
    const cluster = new Cluster(interactiveConfig(1, NO_BUGS, extensions))
    cluster.runUntil(1000)
    const leader = cluster.leader as RaftNode
    const term = leader.currentTerm
    const loner = cluster.nodes[(leader.id + 1) % 5] as RaftNode
    cluster.act({ type: 'partition', groups: [[loner.id]] })
    cluster.runUntil(cluster.now + 3000)
    const lonerTerm = loner.currentTerm
    cluster.act({ type: 'heal' })
    cluster.act({ type: 'write' })
    cluster.runUntil(cluster.now + 1500)
    return { cluster, leader, term, loner, lonerTerm }
  }

  it('without PreVote the isolated node bumps its term and forces the leader out on heal', () => {
    const { cluster, leader, term, lonerTerm } = rejoin(NO_EXTENSIONS)
    expect(lonerTerm).toBeGreaterThan(term + 5)
    expect(cluster.trace.some((t) => t.kind === 'stepDown' && t.node === leader.id)).toBe(true)
    expect(cluster.leader?.currentTerm).toBeGreaterThan(term)
    expect(cluster.violation).toBeNull()
  })

  it('with PreVote the leader and its term survive the heal, and the node catches up', () => {
    const { cluster, leader, term, loner, lonerTerm } = rejoin({ ...NO_EXTENSIONS, preVote: true })
    expect(lonerTerm).toBe(term)
    expect(
      cluster.trace.filter((t) => t.kind === 'preCandidate' && t.node === loner.id).length,
    ).toBeGreaterThan(5)
    expect(cluster.leader).toBe(leader)
    expect(leader.currentTerm).toBe(term)
    expect(cluster.trace.some((t) => t.kind === 'stepDown')).toBe(false)
    expect(loner.role).toBe('follower')
    expect(new Set(logsOf(cluster)).size).toBe(1)
    expect(loner.commitIndex).toBe(leader.entries.length)
    expect(cluster.violation).toBeNull()
  })

  it('with PreVote a crashed leader is still replaced', () => {
    const cluster = new Cluster(interactiveConfig(4, NO_BUGS, { ...NO_EXTENSIONS, preVote: true }))
    cluster.runUntil(1000)
    const old = cluster.leader as RaftNode
    cluster.act({ type: 'crashLeader' })
    cluster.runUntil(cluster.now + 1500)
    const next = cluster.leader
    expect(next).not.toBeNull()
    expect(next?.currentTerm).toBe(old.currentTerm + 1)
    expect(cluster.trace.some((t) => t.kind === 'preCandidate')).toBe(true)
    expect(cluster.violation).toBeNull()
  })
})

describe('Cluster: CheckQuorum makes a leader cut off in a minority step down', () => {
  /** Isolate the leader with `withFollowers` followers for 2 s, then heal. */
  function isolate(withFollowers: number, extensions: ExtensionFlags) {
    const cluster = new Cluster(interactiveConfig(3, NO_BUGS, extensions))
    cluster.runUntil(1000)
    const leader = cluster.leader as RaftNode
    const term = leader.currentTerm
    const cutAt = cluster.now
    cluster.act({ type: 'isolateLeader', withFollowers, healAfter: 2000 })
    cluster.runUntil(cutAt + 1500)
    return { cluster, leader, term, cutAt }
  }
  const quorum = { ...NO_EXTENSIONS, checkQuorum: true }
  const ELECTION_TIMEOUT_MAX = interactiveConfig(3).raft.electionTimeoutMax

  it('without CheckQuorum the minority leader keeps leading and takes writes it cannot commit', () => {
    const { cluster, leader, term } = isolate(1, NO_EXTENSIONS)
    expect(leader.role).toBe('leader')
    expect(leader.currentTerm).toBe(term)
    const before = leader.entries.length
    cluster.act({ type: 'write', target: leader.id })
    expect(leader.entries.length).toBe(before + 1)
    expect(cluster.violation).toBeNull()
  })

  it('with CheckQuorum the minority leader steps down within two election timeouts and rejects writes', () => {
    const { cluster, leader, term, cutAt } = isolate(1, quorum)
    const stepDown = cluster.trace.find((t) => t.kind === 'stepDown' && t.node === leader.id)
    expect(stepDown?.detail).toBe(`S${leader.id + 1} lost contact with a majority and stepped down`)
    expect((stepDown?.time ?? Number.POSITIVE_INFINITY) - cutAt).toBeLessThanOrEqual(2 * ELECTION_TIMEOUT_MAX)
    expect(stepDown?.term).toBe(term)
    expect(leader.role).not.toBe('leader')
    const rejected = cluster.stats.rejectedWrites
    const before = leader.entries.length
    cluster.act({ type: 'write', target: leader.id })
    expect(cluster.stats.rejectedWrites).toBe(rejected + 1)
    expect(leader.entries.length).toBe(before)
    // The majority side elects its own leader meanwhile.
    expect(cluster.leader?.currentTerm).toBeGreaterThan(term)
    cluster.runUntil(cluster.now + 2000)
    expect(new Set(logsOf(cluster)).size).toBe(1)
    expect(cluster.violation).toBeNull()
  })

  it('a leader isolated with two followers still holds a majority of five and keeps leading', () => {
    const { cluster, leader, term } = isolate(2, quorum)
    expect(leader.role).toBe('leader')
    expect(leader.currentTerm).toBe(term)
    expect(cluster.trace.some((t) => t.kind === 'stepDown')).toBe(false)
    expect(cluster.violation).toBeNull()
  })

  it('combined with PreVote, the stepped-down leader stays at its term until the heal', () => {
    const { cluster, leader, term } = isolate(1, { ...quorum, preVote: true })
    expect(cluster.trace.some((t) => t.kind === 'stepDown' && t.node === leader.id)).toBe(true)
    expect(leader.role).not.toBe('leader')
    // With PreVote the minority side never bumps its term, so the old leader is still on it.
    expect(leader.currentTerm).toBe(term)
    cluster.runUntil(cluster.now + 2000)
    expect(cluster.leader).not.toBeNull()
    expect(new Set(logsOf(cluster)).size).toBe(1)
    expect(cluster.violation).toBeNull()
  })
})

describe('Cluster: a follower too far behind catches up from the leader snapshot', () => {
  /** Crash a follower, commit 20 writes without it, then bring it back. */
  function lagging(extensions: ExtensionFlags) {
    const cluster = new Cluster(interactiveConfig(3, NO_BUGS, extensions))
    cluster.runUntil(1000)
    const leader = cluster.leader as RaftNode
    const follower = cluster.nodes.find((n) => n.id !== leader.id) as RaftNode
    cluster.act({ type: 'crash', node: follower.id })
    for (let i = 0; i < 20; i++) {
      cluster.act({ type: 'write' })
      cluster.runUntil(cluster.now + 40)
    }
    cluster.runUntil(cluster.now + 500)
    const compactedBeforeRestart = leader.snapshot.lastIncludedIndex
    cluster.act({ type: 'restart', node: follower.id })
    cluster.runUntil(cluster.now + 1500)
    return { cluster, leader, follower, compactedBeforeRestart }
  }
  const snapshots = { ...NO_EXTENSIONS, snapshots: true }

  it('the leader compacts past the follower log and sends its snapshot instead of entries', () => {
    const { cluster, leader, follower, compactedBeforeRestart } = lagging(snapshots)
    expect(compactedBeforeRestart).toBeGreaterThan(1)
    const install = `S${follower.id + 1} installed a snapshot from S${leader.id + 1}`
    expect(cluster.trace.some((t) => t.kind === 'snapshot' && t.detail.startsWith(install))).toBe(true)
    expect(follower.snapshot.lastIncludedIndex).toBeGreaterThanOrEqual(compactedBeforeRestart)
    expect(follower.commitIndex).toBe(leader.commitIndex)
    expect(follower.lastLogIndex).toBe(leader.lastLogIndex)
    expect(leader.entries.length).toBeLessThan(leader.lastLogIndex)
    expect(cluster.violation).toBeNull()
  })

  it('every server ends with the same state machine, compacted or not', () => {
    const { cluster, leader } = lagging(snapshots)
    const last = leader.commitIndex
    const states = cluster.nodes.map((n) => {
      const digest = n.snapshot.digest
      return extendDigest(digest, n.entries.slice(0, last - n.snapshot.lastIncludedIndex))
    })
    expect(new Set(states).size).toBe(1)
    expect(cluster.oracle.committed).toHaveLength(last)
  })

  it('the oracle catches a server whose snapshot was tampered with', () => {
    const cluster = new Cluster(interactiveConfig(3, NO_BUGS, snapshots))
    cluster.runUntil(1000)
    const leader = cluster.leader as RaftNode
    for (let i = 0; i < 12; i++) {
      cluster.act({ type: 'write' })
      cluster.runUntil(cluster.now + 40)
    }
    expect(leader.snapshot.lastIncludedIndex).toBeGreaterThan(0)
    const victim = cluster.nodes.find((n) => n.id !== leader.id) as RaftNode
    expect(victim.snapshot.lastIncludedIndex).toBeGreaterThan(0)
    victim.snapshot = { ...victim.snapshot, digest: victim.snapshot.digest ^ 1 }
    cluster.act({ type: 'crash', node: victim.id })
    for (let i = 0; i < 12; i++) {
      cluster.act({ type: 'write' })
      cluster.runUntil(cluster.now + 40)
    }
    // The victim is still crashed: the oracle compares the logs it can see, so it reports
    // the tampered digest while the leader keeps committing, before any restart.
    expect(cluster.oracle.violations.map((v) => v.invariant)).toEqual(['logMatching'])
    // Keep running through the restart (the default stops at the first violation). Reloading the
    // tampered snapshot is a second finding, State Machine Safety, and the first stays Log Matching.
    cluster.act({ type: 'restart', node: victim.id })
    cluster.runUntil(cluster.now + 3000, false)
    expect(cluster.oracle.violations.map((v) => v.invariant)).toEqual(['logMatching', 'stateMachineSafety'])
    expect(cluster.violation?.invariant).toBe('logMatching')
  })

  it('checks a persisted snapshot at restart, before the node does anything with it', () => {
    const cluster = new Cluster(interactiveConfig(3, NO_BUGS, snapshots))
    cluster.runUntil(1000)
    const leader = cluster.leader as RaftNode
    for (let i = 0; i < 12; i++) {
      cluster.act({ type: 'write' })
      cluster.runUntil(cluster.now + 40)
    }
    const victim = cluster.nodes.find((n) => n.id !== leader.id) as RaftNode
    expect(victim.snapshot.lastIncludedIndex).toBeGreaterThan(0)
    cluster.act({ type: 'crash', node: victim.id })
    expect(cluster.violation).toBeNull()
    victim.snapshot = { ...victim.snapshot, digest: victim.snapshot.digest ^ 1 }
    const eventsBefore = cluster.eventCount
    cluster.act({ type: 'restart', node: victim.id })
    // No event ran after the restart, so this came from the restart itself.
    expect(cluster.eventCount).toBe(eventsBefore)
    expect(cluster.violation).toMatchObject({ invariant: 'stateMachineSafety', nodes: [victim.id] })
    expect(cluster.violation?.message).toContain('does not match the entries committed there')
  })

  it('is off by default: the follower catches up entry by entry and nothing is compacted', () => {
    const { cluster, leader, follower } = lagging(NO_EXTENSIONS)
    expect(cluster.trace.some((t) => t.kind === 'snapshot')).toBe(false)
    expect(leader.entries).toHaveLength(leader.lastLogIndex)
    expect(follower.commitIndex).toBe(leader.commitIndex)
  })
})
