import { describe, expect, it } from 'vitest'
import { INVARIANT_INFO, type ObservedNode, Oracle } from '../src/sim/invariants'
import { EMPTY_SNAPSHOT, extendDigest, type Snapshot } from '../src/sim/snapshot'
import { INVARIANT_IDS, type LogEntry } from '../src/sim/types'

const node = (id: number, currentTerm: number, entries: LogEntry[] = []): ObservedNode => ({
  id,
  currentTerm,
  entries,
})
const e = (term: number, cmd: string): LogEntry => ({ term, cmd })

// Positive controls: each check must fire on a hand-built bad state, or a
// clean fuzz run proves nothing. The negatives guard against false alarms.
describe('Oracle', () => {
  it('describes every invariant', () => {
    for (const id of INVARIANT_IDS) expect(INVARIANT_INFO[id].title.length).toBeGreaterThan(0)
  })

  it('Election Safety fires when two nodes lead the same term', () => {
    const oracle = new Oracle()
    expect(oracle.onBecomeLeader(node(0, 3), 10, 1)).toEqual([])
    expect(oracle.onBecomeLeader(node(1, 4), 20, 2)).toEqual([])
    const [v] = oracle.onBecomeLeader(node(2, 3), 30, 3)
    expect(v).toMatchObject({ invariant: 'electionSafety', nodes: [0, 2], time: 30, eventIndex: 3 })
    expect(v?.message).toBe('S1 and S3 were both elected leader of term 3.')
  })

  it('Leader Completeness fires when a new leader lacks a committed entry', () => {
    const oracle = new Oracle()
    oracle.onCommit(node(0, 1, [e(1, 'a'), e(1, 'b')]), 0, 2, 5, 1)
    expect(oracle.onBecomeLeader(node(1, 2, [e(1, 'a'), e(1, 'b')]), 6, 2)).toEqual([])

    const short = new Oracle()
    short.onCommit(node(0, 1, [e(1, 'a'), e(1, 'b')]), 0, 2, 5, 1)
    const [missing] = short.onBecomeLeader(node(1, 2, [e(1, 'a')]), 6, 2)
    expect(missing).toMatchObject({ invariant: 'leaderCompleteness', index: 2 })
    expect(missing?.message).toContain('its log ends before that index')

    const different = new Oracle()
    different.onCommit(node(0, 1, [e(1, 'a')]), 0, 1, 5, 1)
    const [replaced] = different.onBecomeLeader(node(1, 2, [e(2, 'x')]), 6, 2)
    expect(replaced?.message).toContain('it has x@t2 there')
  })

  it('Leader Completeness checks the log as it was when the election was won', () => {
    const oracle = new Oracle()
    oracle.onCommit(node(0, 1, [e(1, 'a')]), 0, 1, 5, 1)
    // The node's log already holds its new no-op; logLength says it won with an empty log.
    const [v] = oracle.onBecomeLeader(node(1, 2, [e(2, 'noop')]), 6, 2, 0)
    expect(v).toMatchObject({ invariant: 'leaderCompleteness', index: 1 })
  })

  it('State Machine Safety fires when two different entries commit at one index', () => {
    const oracle = new Oracle()
    expect(oracle.onCommit(node(0, 1, [e(1, 'a')]), 0, 1, 5, 1)).toEqual([])
    expect(oracle.onCommit(node(1, 1, [e(1, 'a')]), 0, 1, 6, 2)).toEqual([])
    const [v] = oracle.onCommit(node(2, 2, [e(2, 'b')]), 0, 1, 7, 3)
    expect(v).toMatchObject({ invariant: 'stateMachineSafety', index: 1, nodes: [2] })
    expect(oracle.committed).toEqual([e(1, 'a')])
  })

  it('refuses a commit past the end of the log instead of skipping it', () => {
    const oracle = new Oracle()
    expect(() => oracle.onCommit(node(0, 1, [e(1, 'a')]), 0, 2, 5, 1)).toThrow(
      'S1 committed index 2 beyond its log',
    )
  })

  it('Leader Append-Only fires when a leader deletes entries, not when a follower does', () => {
    const oracle = new Oracle()
    expect(oracle.onTruncate(node(0, 2), 3, 'follower', 5, 1)).toEqual([])
    const [v] = oracle.onTruncate(node(0, 2), 3, 'leader', 6, 2)
    expect(v).toMatchObject({ invariant: 'leaderAppendOnly', index: 3 })
  })

  it('Log Matching fires when logs agree on a term at an index but differ earlier', () => {
    const oracle = new Oracle()
    const a = node(0, 2, [e(1, 'a'), e(2, 'b')])
    const agree = node(1, 2, [e(1, 'a'), e(2, 'b'), e(2, 'c')])
    const diverged = node(2, 3, [e(1, 'a'), e(3, 'z')]) // different term at index 2: allowed
    expect(oracle.checkLogMatching(a, [a, agree, diverged], 5, 1)).toEqual([])

    const bad = node(3, 2, [e(1, 'x'), e(2, 'b')])
    const [v] = oracle.checkLogMatching(a, [a, bad], 6, 2)
    expect(v).toMatchObject({ invariant: 'logMatching', index: 1, nodes: [0, 3] })
    expect(v?.message).toBe('S1 and S4 agree on term 2 at index 2 but differ at index 1.')
  })

  it('reports each invariant once and keeps the first violation', () => {
    const oracle = new Oracle()
    oracle.onBecomeLeader(node(0, 1), 1, 1)
    oracle.onBecomeLeader(node(1, 1), 2, 2)
    expect(oracle.onBecomeLeader(node(2, 1), 3, 3)).toEqual([])
    oracle.onTruncate(node(0, 1), 1, 'leader', 4, 4)
    expect(oracle.violations.map((v) => v.invariant)).toEqual(['electionSafety', 'leaderAppendOnly'])
    expect(oracle.first?.time).toBe(2)
  })
})

// Snapshots replace a log prefix with a digest, so each check must still fire
// when the bad state hides inside a snapshot, and must not fire on a good one.
describe('Oracle with snapshots', () => {
  const snap = (entries: LogEntry[], lastIncludedTerm = entries.at(-1)?.term ?? 0): Snapshot => ({
    lastIncludedIndex: entries.length,
    lastIncludedTerm,
    digest: extendDigest(EMPTY_SNAPSHOT.digest, entries),
  })
  const withSnap = (
    id: number,
    term: number,
    snapshot: Snapshot,
    entries: LogEntry[] = [],
  ): ObservedNode => ({
    id,
    currentTerm: term,
    entries,
    snapshot,
  })
  const LOG = [e(1, 'a'), e(1, 'b'), e(2, 'c'), e(2, 'd')]
  const committedOracle = () => {
    const oracle = new Oracle()
    oracle.onCommit(node(0, 2, LOG), 0, 4, 1, 1)
    return oracle
  }

  it('accepts a snapshot of exactly the committed entries', () => {
    const oracle = committedOracle()
    expect(oracle.onSnapshot(withSnap(1, 2, snap(LOG.slice(0, 3))), 2, 2)).toEqual([])
    expect(oracle.onSnapshot(node(1, 2, LOG), 2, 2)).toEqual([])
    expect(oracle.violations).toEqual([])
  })

  it('State Machine Safety fires on a snapshot whose contents differ from what was committed', () => {
    const oracle = committedOracle()
    const [v] = oracle.onSnapshot(withSnap(1, 2, snap([e(1, 'a'), e(1, 'x'), e(2, 'c')])), 2, 2)
    expect(v).toMatchObject({ invariant: 'stateMachineSafety', index: 3, nodes: [1] })
    expect(v?.message).toBe(
      'S2 holds a snapshot through index 3 that does not match the entries committed there.',
    )
  })

  it('State Machine Safety fires on a snapshot whose last term differs, even with a matching digest', () => {
    const oracle = committedOracle()
    const [v] = oracle.onSnapshot(withSnap(1, 2, snap(LOG.slice(0, 3), 1)), 2, 2)
    expect(v).toMatchObject({ invariant: 'stateMachineSafety', index: 3 })
  })

  it('State Machine Safety fires on a snapshot that includes entries never committed', () => {
    const oracle = committedOracle()
    const [v] = oracle.onSnapshot(withSnap(1, 2, snap([...LOG, e(2, 'e')])), 2, 2)
    expect(v?.message).toBe(
      'S2 holds a snapshot through index 5 that covers index 5, but only 4 entries were committed.',
    )
  })

  it('checks commits above a snapshot entry by entry and leaves the snapshot to onSnapshot', () => {
    const oracle = committedOracle()
    const follower = withSnap(1, 2, snap(LOG.slice(0, 2)), [e(2, 'c'), e(2, 'd'), e(2, 'e')])
    expect(oracle.onCommit(follower, 0, 5, 2, 2)).toEqual([])
    expect(oracle.committed).toHaveLength(5)
    const wrong = withSnap(2, 2, snap(LOG.slice(0, 2)), [e(2, 'c'), e(2, 'z')])
    const [v] = oracle.onCommit(wrong, 2, 4, 3, 3)
    expect(v).toMatchObject({ invariant: 'stateMachineSafety', index: 4 })
    expect(() => oracle.onCommit(wrong, 4, 5, 4, 4)).toThrow('S3 committed index 5 beyond its log')
  })

  it('Leader Completeness accepts a leader whose snapshot and entries hold every committed entry', () => {
    const oracle = committedOracle()
    const leader = withSnap(1, 3, snap(LOG.slice(0, 2)), [e(2, 'c'), e(2, 'd'), e(3, 'noop')])
    expect(oracle.onBecomeLeader(leader, 5, 5, 4)).toEqual([])
  })

  it('Leader Completeness fires on a leader whose snapshot is wrong or whose entries fall short', () => {
    const badSnap = committedOracle()
    const forged = withSnap(1, 3, snap([e(1, 'a'), e(1, 'x')]), [e(2, 'c'), e(2, 'd')])
    const [v] = badSnap.onBecomeLeader(forged, 5, 5)
    expect(v).toMatchObject({ invariant: 'leaderCompleteness', index: 2 })
    expect(v?.message).toBe(
      'S2 became leader of term 3 with a snapshot through index 2 that does not match the committed entries.',
    )

    const short = committedOracle()
    const [missing] = short.onBecomeLeader(withSnap(1, 3, snap(LOG.slice(0, 2)), [e(2, 'c')]), 5, 5)
    expect(missing).toMatchObject({ invariant: 'leaderCompleteness', index: 4 })
  })

  it('Log Matching compares entries above the higher snapshot and digests at it', () => {
    const oracle = new Oracle()
    const a = withSnap(0, 2, snap(LOG.slice(0, 3)), [e(2, 'd')])
    const b = withSnap(1, 2, snap(LOG.slice(0, 1)), [e(1, 'b'), e(2, 'c'), e(2, 'd'), e(2, 'e')])
    const plain = node(2, 2, LOG)
    const behind = node(3, 2, [e(1, 'a')]) // ends below a's snapshot: nothing to compare
    expect(oracle.checkLogMatching(a, [a, b, plain, behind], 1, 1)).toEqual([])

    // Same term at index 4 but a different prefix hidden in the snapshot.
    const forked = node(4, 2, [e(1, 'a'), e(1, 'x'), e(2, 'c'), e(2, 'd')])
    const [v] = oracle.checkLogMatching(a, [a, forked], 2, 2)
    expect(v).toMatchObject({ invariant: 'logMatching', index: 3, nodes: [0, 4] })
    expect(v?.message).toBe('S1 and S5 agree on term 2 at index 4 but differ at or below index 3.')
  })

  it('Log Matching finds a mismatch under one side snapshot when the terms differ at the floor', () => {
    const oracle = committedOracle()
    const snapshotted = withSnap(0, 2, snap(LOG.slice(0, 3)))
    // The terms differ at index 3 (the floor), so the old search stopped there. Below it this
    // log agrees with the committed entries on term 1 at index 2, but holds a different entry.
    const visible = node(1, 3, [e(1, 'a'), e(1, 'X'), e(3, 'c')])
    const [v] = oracle.checkLogMatching(snapshotted, [snapshotted, visible], 5, 5)
    expect(v).toMatchObject({ invariant: 'logMatching', index: 2, nodes: [1, 0] })
    expect(v?.message).toBe(
      'S2 agrees with the committed entries on term 1 at index 2, which S1 holds inside its snapshot, but differs at index 2.',
    )
    // The same log with the right entry at index 2 is fine, as is the plain case with no snapshot.
    const fine = node(2, 3, [e(1, 'a'), e(1, 'b'), e(3, 'c')])
    expect(committedOracle().checkLogMatching(snapshotted, [snapshotted, fine], 5, 5)).toEqual([])
    const plainA = node(3, 3, [e(1, 'a'), e(1, 'b'), e(2, 'c')])
    expect(committedOracle().checkLogMatching(plainA, [plainA, fine], 5, 5)).toEqual([])
  })

  it('Log Matching compares a log that ends below the other snapshot with the committed entries', () => {
    const snapshotted = withSnap(0, 2, snap(LOG))
    // This log stops at index 2, under the snapshot through index 4, so there is nothing to
    // compare entry by entry. It agrees with the committed entries on term 1 at index 2, yet
    // holds a different entry there.
    const short = node(1, 2, [e(1, 'a'), e(1, 'X')])
    for (const [x, y] of [
      [snapshotted, short],
      [short, snapshotted],
    ] as const) {
      const [v] = committedOracle().checkLogMatching(x, [x, y], 5, 5)
      expect(v).toMatchObject({ invariant: 'logMatching', index: 2, nodes: [1, 0] })
      expect(v?.message).toBe(
        'S2 agrees with the committed entries on term 1 at index 2, which S1 holds inside its snapshot, but differs at index 2.',
      )
    }
    // The same short log with the committed entries is fine, and so is a log with no entry
    // that agrees on term (nothing to say about it).
    const fine = node(2, 2, [e(1, 'a'), e(1, 'b')])
    expect(committedOracle().checkLogMatching(snapshotted, [snapshotted, fine], 5, 5)).toEqual([])
    const unrelated = node(3, 3, [e(3, 'q')])
    expect(committedOracle().checkLogMatching(snapshotted, [snapshotted, unrelated], 5, 5)).toEqual([])
  })

  it('Log Matching compares two snapshots that end at the same index by digest', () => {
    const oracle = new Oracle()
    const a = withSnap(0, 2, snap(LOG.slice(0, 2)))
    const same = withSnap(1, 2, snap(LOG.slice(0, 2)))
    const otherTerm = withSnap(2, 2, snap([e(1, 'a'), e(2, 'q')]))
    expect(oracle.checkLogMatching(a, [a, same, otherTerm], 1, 1)).toEqual([])
    const forged = withSnap(3, 2, snap([e(1, 'z'), e(1, 'b')]))
    const [v] = oracle.checkLogMatching(a, [a, forged], 2, 2)
    expect(v).toMatchObject({ invariant: 'logMatching', index: 2 })
  })

  it('Log Matching still checks entries above a snapshot one by one', () => {
    const oracle = new Oracle()
    const a = withSnap(0, 2, snap(LOG.slice(0, 1)), [e(1, 'b'), e(2, 'c')])
    const b = withSnap(1, 2, snap(LOG.slice(0, 1)), [e(1, 'y'), e(2, 'c')])
    const [v] = oracle.checkLogMatching(a, [a, b], 1, 1)
    expect(v).toMatchObject({ invariant: 'logMatching', index: 2 })
    expect(v?.message).toBe('S1 and S2 agree on term 2 at index 3 but differ at index 2.')
  })
})
