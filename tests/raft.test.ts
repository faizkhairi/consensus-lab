import { describe, expect, it } from 'vitest'
import { type Effect, RaftNode } from '../src/sim/raft'
import { Rng } from '../src/sim/rng'
import { onlyBug } from '../src/sim/scenarios'
import {
  type AppendEntries,
  type AppendEntriesReply,
  type BugFlags,
  type LogEntry,
  type Message,
  NO_BUGS,
  type PreVote,
  type PreVoteReply,
  type RaftConfig,
  type RequestVote,
  type RequestVoteReply,
} from '../src/sim/types'

const CONFIG: RaftConfig = {
  electionTimeoutMin: 150,
  electionTimeoutMax: 300,
  heartbeatInterval: 50,
  maxEntriesPerAppend: 4,
}

function makeNode(id = 0, bugs: BugFlags = NO_BUGS, config: RaftConfig = CONFIG): RaftNode {
  return new RaftNode(id, 5, config, bugs, new Rng(id + 1))
}

function only<T extends Message['type']>(
  effects: readonly Effect[],
  type: T,
): Extract<Message, { type: T }>[] {
  const out: Extract<Message, { type: T }>[] = []
  for (const e of effects) {
    if (e.kind === 'send' && e.msg.type === type) out.push(e.msg as Extract<Message, { type: T }>)
  }
  return out
}

const vote = (term: number, voteGranted = true): RequestVoteReply => ({
  type: 'RequestVoteReply',
  term,
  voteGranted,
})

const requestVote = (term: number, candidateId: number, lastLogIndex = 0, lastLogTerm = 0): RequestVote => ({
  type: 'RequestVote',
  term,
  candidateId,
  lastLogIndex,
  lastLogTerm,
})

const append = (
  term: number,
  prevLogIndex: number,
  prevLogTerm: number,
  entries: LogEntry[],
  leaderCommit = 0,
): AppendEntries => ({
  type: 'AppendEntries',
  term,
  leaderId: 1,
  prevLogIndex,
  prevLogTerm,
  entries,
  leaderCommit,
})

const ok = (term: number, matchIndex: number): AppendEntriesReply => ({
  type: 'AppendEntriesReply',
  term,
  success: true,
  matchIndex,
  conflictIndex: 0,
})

const granted = (effects: readonly Effect[]) => only(effects, 'RequestVoteReply')[0]?.voteGranted

/** Node 0 times out and collects votes from nodes 1 and 2: a majority of five. */
function elect(node: RaftNode, now = 0): Effect[] {
  node.onElectionTimeout(now)
  node.onMessage(1, vote(node.currentTerm), now)
  return node.onMessage(2, vote(node.currentTerm), now)
}

describe('RaftNode: elections', () => {
  it('starts as a follower with an election deadline inside the configured window', () => {
    const node = makeNode()
    const [timer] = node.start(0)
    expect(node.role).toBe('follower')
    expect(timer).toMatchObject({ kind: 'electionTimer' })
    expect(node.electionDeadline).toBeGreaterThanOrEqual(150)
    expect(node.electionDeadline).toBeLessThan(300)
  })

  it('becomes a candidate on timeout: new term, votes for itself, asks every peer', () => {
    const node = makeNode()
    node.log = [{ term: 1, cmd: 'a' }]
    node.currentTerm = 1
    const effects = node.onElectionTimeout(100)
    expect(node.role).toBe('candidate')
    expect(node.currentTerm).toBe(2)
    expect(node.votedFor).toBe(0)
    const requests = only(effects, 'RequestVote')
    expect(requests).toHaveLength(4)
    expect(requests[0]).toMatchObject({ term: 2, candidateId: 0, lastLogIndex: 1, lastLogTerm: 1 })
    expect(effects.some((e) => e.kind === 'becameCandidate')).toBe(true)
  })

  it('wins with a majority, appends a no-op and starts heartbeats', () => {
    const node = makeNode()
    node.onElectionTimeout(0)
    expect(node.onMessage(1, vote(1), 0).some((e) => e.kind === 'becameLeader')).toBe(false)
    node.onMessage(1, vote(1), 0) // a duplicate vote from the same peer counts once
    expect(node.role).toBe('candidate')
    const effects = node.onMessage(2, vote(1), 0)
    expect(node.role).toBe('leader')
    expect(node.log).toEqual([{ term: 1, cmd: 'noop' }])
    expect(effects).toContainEqual({ kind: 'becameLeader', logLength: 0 })
    expect(effects).toContainEqual({ kind: 'electionTimer', at: null })
    expect(effects).toContainEqual({ kind: 'heartbeatTimer', at: 50 })
    expect(only(effects, 'AppendEntries')).toHaveLength(4)
  })

  it('ignores refused votes and votes from an old term', () => {
    const node = makeNode()
    node.onElectionTimeout(0)
    node.onElectionTimeout(300) // term 2
    node.onMessage(1, vote(1), 0)
    node.onMessage(2, vote(2, false), 0)
    node.onMessage(3, vote(2, false), 0)
    expect(node.role).toBe('candidate')
  })

  it('grants one vote per term', () => {
    const node = makeNode(4)
    expect(only(node.onMessage(0, requestVote(1, 0), 10), 'RequestVoteReply')[0]).toEqual({
      type: 'RequestVoteReply',
      term: 1,
      voteGranted: true,
    })
    expect(granted(node.onMessage(0, requestVote(1, 0), 11))).toBe(true)
    expect(granted(node.onMessage(1, requestVote(1, 1), 12))).toBe(false)
    // A new term clears the vote.
    expect(granted(node.onMessage(1, requestVote(2, 1), 13))).toBe(true)
  })

  it('rejects candidates from an older term and tells them the current term', () => {
    const node = makeNode(4)
    node.currentTerm = 5
    const reply = only(node.onMessage(0, requestVote(3, 0), 0), 'RequestVoteReply')[0]
    expect(reply).toEqual({ type: 'RequestVoteReply', term: 5, voteGranted: false })
  })

  it('only votes for candidates whose log is at least as up to date (5.4.1)', () => {
    const voter = () => {
      const node = makeNode(4)
      node.log = [
        { term: 1, cmd: 'a' },
        { term: 1, cmd: 'b' },
        { term: 2, cmd: 'c' },
      ]
      node.currentTerm = 2
      return node
    }
    const ask = (node: RaftNode, lastLogIndex: number, lastLogTerm: number) =>
      granted(node.onMessage(0, requestVote(3, 0, lastLogIndex, lastLogTerm), 0))

    expect(ask(voter(), 5, 1)).toBe(false) // longer, but an older last term
    expect(ask(voter(), 2, 2)).toBe(false) // same last term, shorter
    expect(ask(voter(), 3, 2)).toBe(true)
    expect(ask(voter(), 1, 3)).toBe(true) // a newer last term wins regardless of length

    const buggy = voter()
    buggy.bugs = onlyBug('skipUpToDateCheck')
    expect(ask(buggy, 0, 0)).toBe(true)
  })

  it('steps down from leader when it sees a higher term', () => {
    const node = makeNode()
    elect(node)
    const effects = node.onMessage(3, vote(7, false), 500)
    expect(node.role).toBe('follower')
    expect(node.currentTerm).toBe(7)
    expect(node.votedFor).toBeNull()
    expect(effects).toContainEqual({ kind: 'steppedDown', from: 'leader' })
    expect(effects).toContainEqual({ kind: 'heartbeatTimer', at: null })
    expect(effects.some((e) => e.kind === 'electionTimer' && e.at !== null)).toBe(true)
  })

  it('does nothing while leader (timeouts) or crashed (everything)', () => {
    const node = makeNode()
    elect(node)
    expect(node.onElectionTimeout(1000)).toEqual([])
    node.crash()
    expect(node.onElectionTimeout(1000)).toEqual([])
    expect(node.onHeartbeatTimeout(1000)).toEqual([])
    expect(node.onMessage(1, vote(9), 1000)).toEqual([])
    expect(node.onClientRequest('w1')).toBeNull()
  })
})

describe('RaftNode: persistence across restarts', () => {
  it('keeps term, vote and log, and forgets volatile state', () => {
    const node = makeNode(4)
    node.onMessage(0, requestVote(3, 0), 0)
    node.log = [{ term: 3, cmd: 'x' }]
    node.commitIndex = 1
    node.crash()
    expect(node.alive).toBe(false)
    node.restart(100)
    expect(node).toMatchObject({ alive: true, role: 'follower', currentTerm: 3, votedFor: 0, commitIndex: 0 })
    expect(node.log).toEqual([{ term: 3, cmd: 'x' }])
    expect(granted(node.onMessage(1, requestVote(3, 1), 101))).toBe(false)
  })

  it('with forgetVoteOnRestart, a restarted node votes twice in one term', () => {
    const node = makeNode(4, onlyBug('forgetVoteOnRestart'))
    node.onMessage(0, requestVote(3, 0), 0)
    node.crash()
    node.restart(5)
    expect(node.votedFor).toBeNull()
    expect(granted(node.onMessage(1, requestVote(3, 1), 6))).toBe(true)
  })
})

describe('RaftNode: AppendEntries on a follower', () => {
  it('rejects a leader from an older term', () => {
    const node = makeNode(4)
    node.currentTerm = 4
    const reply = only(node.onMessage(1, append(3, 0, 0, []), 0), 'AppendEntriesReply')[0]
    expect(reply).toMatchObject({ term: 4, success: false })
  })

  it('asks the leader to back up when its log is too short', () => {
    const node = makeNode(4)
    node.log = [{ term: 1, cmd: 'a' }]
    const reply = only(node.onMessage(1, append(1, 5, 1, []), 0), 'AppendEntriesReply')[0]
    expect(reply).toMatchObject({ success: false, conflictIndex: 2 })
  })

  it('skips back over a whole conflicting term (fast backtracking)', () => {
    const node = makeNode(4)
    node.log = [
      { term: 1, cmd: 'a' },
      { term: 2, cmd: 'b' },
      { term: 2, cmd: 'c' },
      { term: 2, cmd: 'd' },
    ]
    node.currentTerm = 2
    const reply = only(node.onMessage(1, append(3, 4, 3, []), 0), 'AppendEntriesReply')[0]
    expect(reply).toMatchObject({ success: false, conflictIndex: 2 })
  })

  it('appends new entries, is idempotent on redelivery and follows the leader commit', () => {
    const node = makeNode(4)
    const entries = [
      { term: 1, cmd: 'a' },
      { term: 1, cmd: 'b' },
    ]
    const first = node.onMessage(1, append(1, 0, 0, entries, 1), 0)
    expect(node.log).toEqual(entries)
    expect(first).toContainEqual({ kind: 'logAppended', from: 1 })
    expect(first).toContainEqual({ kind: 'commit', from: 0, to: 1 })
    expect(only(first, 'AppendEntriesReply')[0]).toMatchObject({ success: true, matchIndex: 2 })

    const again = node.onMessage(1, append(1, 0, 0, entries, 1), 1)
    expect(node.log).toEqual(entries)
    expect(again.some((e) => e.kind === 'logAppended' || e.kind === 'logTruncated')).toBe(false)
  })

  it('never commits past the entries this message has verified', () => {
    const node = makeNode(4)
    node.log = [
      { term: 1, cmd: 'a' },
      { term: 1, cmd: 'stale-1' },
      { term: 1, cmd: 'stale-2' },
    ]
    node.onMessage(1, append(2, 1, 1, [], 3), 0)
    expect(node.commitIndex).toBe(1)
  })

  it('truncates a conflicting suffix and replaces it', () => {
    const node = makeNode(4)
    node.log = [
      { term: 1, cmd: 'a' },
      { term: 2, cmd: 'lost' },
      { term: 2, cmd: 'lost-too' },
    ]
    node.currentTerm = 2
    const effects = node.onMessage(1, append(3, 1, 1, [{ term: 3, cmd: 'b' }]), 0)
    expect(node.log).toEqual([
      { term: 1, cmd: 'a' },
      { term: 3, cmd: 'b' },
    ])
    expect(effects).toContainEqual({ kind: 'logTruncated', from: 2, role: 'follower' })
  })

  it('makes a rival leader of the same term step down before its log is truncated', () => {
    // Only reachable once election safety is broken, but it is why Leader
    // Append-Only holds: truncation always happens as a follower.
    const node = makeNode(0)
    node.log = [{ term: 1, cmd: 'a' }]
    node.currentTerm = 1
    elect(node)
    expect(node.role).toBe('leader')
    const effects = node.onMessage(
      1,
      append(2, 1, 1, [
        { term: 1, cmd: 'b' },
        { term: 2, cmd: 'c' },
      ]),
      0,
    )
    const steppedDown = effects.findIndex((e) => e.kind === 'steppedDown')
    const truncated = effects.findIndex((e) => e.kind === 'logTruncated')
    expect(effects[steppedDown]).toEqual({ kind: 'steppedDown', from: 'leader' })
    expect(effects[truncated]).toEqual({ kind: 'logTruncated', from: 2, role: 'follower' })
    expect(steppedDown).toBeLessThan(truncated)
    expect(node.role).toBe('follower')
    expect(node.log.map((e) => e.cmd)).toEqual(['a', 'b', 'c'])
  })

  it('makes a candidate of the same term step down', () => {
    const node = makeNode(4)
    node.onElectionTimeout(0)
    const effects = node.onMessage(1, append(1, 0, 0, []), 10)
    expect(node.role).toBe('follower')
    expect(node.leaderId).toBe(1)
    expect(effects).toContainEqual({ kind: 'steppedDown', from: 'candidate' })
  })
})

describe('RaftNode: replication and commit on the leader', () => {
  it('replicates a client write and commits it once a majority has it', () => {
    const node = makeNode()
    elect(node)
    expect(node.onClientRequest('w1')).not.toBeNull()
    expect(node.log.map((e) => e.cmd)).toEqual(['noop', 'w1'])
    expect(node.commitIndex).toBe(0)
    node.onMessage(1, ok(1, 2), 10)
    expect(node.commitIndex).toBe(0)
    const commit = node.onMessage(2, ok(1, 2), 11)
    expect(commit).toContainEqual({ kind: 'commit', from: 0, to: 2 })
    expect(node.commitIndex).toBe(2)
  })

  it('ignores stale and duplicate success replies', () => {
    const node = makeNode()
    elect(node)
    node.onMessage(1, ok(1, 1), 10)
    expect(node.onMessage(1, ok(1, 1), 11)).toEqual([])
    expect(node.onMessage(1, ok(1, 0), 12)).toEqual([])
    expect(node.matchIndex[1]).toBe(1)
  })

  it('backs nextIndex up to the conflict hint and resends', () => {
    const node = makeNode()
    node.log = [
      { term: 1, cmd: 'a' },
      { term: 1, cmd: 'b' },
      { term: 1, cmd: 'c' },
    ]
    node.currentTerm = 1
    elect(node)
    expect(node.nextIndex[3]).toBe(4)
    const reply: AppendEntriesReply = {
      type: 'AppendEntriesReply',
      term: 2,
      success: false,
      matchIndex: 0,
      conflictIndex: 2,
    }
    const effects = node.onMessage(3, reply, 20)
    expect(node.nextIndex[3]).toBe(2)
    expect(only(effects, 'AppendEntries')[0]).toMatchObject({ prevLogIndex: 1, prevLogTerm: 1 })
  })

  it('sends heartbeats to every peer and reschedules itself', () => {
    const node = makeNode()
    elect(node)
    const effects = node.onHeartbeatTimeout(50)
    expect(only(effects, 'AppendEntries')).toHaveLength(4)
    expect(effects).toContainEqual({ kind: 'heartbeatTimer', at: 100 })
    expect(makeNode(3).onHeartbeatTimeout(50)).toEqual([])
  })

  it('does not commit an earlier-term entry by counting replicas (5.4.2)', () => {
    const setup = (bugs: BugFlags) => {
      const node = makeNode(0, bugs)
      node.log = [{ term: 2, cmd: 'old' }]
      node.currentTerm = 2
      elect(node) // term 3, no-op at index 2
      node.onMessage(1, ok(3, 1), 10)
      node.onMessage(2, ok(3, 1), 10)
      return node
    }
    // The term-2 entry sits on three of five nodes, but only the current term may be counted.
    const correct = setup(NO_BUGS)
    expect(correct.commitIndex).toBe(0)
    correct.onMessage(1, ok(3, 2), 20)
    correct.onMessage(2, ok(3, 2), 20)
    expect(correct.commitIndex).toBe(2) // committing the no-op commits everything before it

    const buggy = setup(onlyBug('commitPriorTerm'))
    expect(buggy.commitIndex).toBe(1)
  })
})

describe('RaftNode: PreVote (thesis 9.6)', () => {
  const PRE_VOTE: RaftConfig = { ...CONFIG, preVote: true }
  const preNode = (id = 0, bugs: BugFlags = NO_BUGS) => makeNode(id, bugs, PRE_VOTE)
  const preVote = (
    term: number,
    candidateId: number,
    lastLogIndex = 0,
    lastLogTerm = 0,
    round = 1,
  ): PreVote => ({
    type: 'PreVote',
    term,
    round,
    candidateId,
    lastLogIndex,
    lastLogTerm,
  })
  const preGrant = (term: number, prospectiveTerm: number, granted = true, round = 1): PreVoteReply => ({
    type: 'PreVoteReply',
    term,
    prospectiveTerm,
    round,
    granted,
  })
  const preGranted = (effects: readonly Effect[]) => only(effects, 'PreVoteReply')[0]?.granted

  it('on timeout polls for the next term without bumping its own term or vote', () => {
    const node = preNode()
    node.currentTerm = 3
    node.votedFor = 2
    const effects = node.onElectionTimeout(100)
    expect(node.role).toBe('precandidate')
    expect(node.currentTerm).toBe(3)
    expect(node.votedFor).toBe(2)
    expect(only(effects, 'RequestVote')).toHaveLength(0)
    const polls = only(effects, 'PreVote')
    expect(polls).toHaveLength(4)
    expect(polls[0]).toEqual(preVote(4, 0))
    expect(effects).toContainEqual({ kind: 'becamePreCandidate' })
  })

  it('starts a real election once a majority grants, counting each peer once', () => {
    const node = preNode()
    node.onElectionTimeout(0)
    node.onMessage(1, preGrant(0, 1), 5)
    node.onMessage(1, preGrant(0, 1), 6) // duplicate
    expect(node.role).toBe('precandidate')
    const effects = node.onMessage(2, preGrant(0, 1), 7)
    expect(node.role).toBe('candidate')
    expect(node.currentTerm).toBe(1)
    expect(node.votedFor).toBe(0)
    expect(only(effects, 'RequestVote')).toHaveLength(4)
    expect(effects).toContainEqual({ kind: 'becameCandidate' })
    // A timeout while a candidate polls again rather than bumping the term blindly.
    node.onElectionTimeout(400)
    expect(node.role).toBe('precandidate')
    expect(node.currentTerm).toBe(1)
  })

  it('never changes the voter term, vote or election timer', () => {
    const voter = preNode(4)
    voter.currentTerm = 2
    const before = voter.electionDeadline
    const effects = voter.onMessage(0, preVote(9, 0), 500)
    expect(preGranted(effects)).toBe(true)
    expect(only(effects, 'PreVoteReply')[0]).toEqual(preGrant(2, 9))
    expect(voter.currentTerm).toBe(2)
    expect(voter.votedFor).toBeNull()
    expect(voter.role).toBe('follower')
    expect(voter.electionDeadline).toBe(before)
    expect(effects.some((e) => e.kind === 'electionTimer')).toBe(false)
  })

  it('denies while a leader was heard from within the minimum election timeout', () => {
    const voter = preNode(4)
    voter.onMessage(1, append(1, 0, 0, []), 100) // heartbeat from leader S2 at t = 100
    expect(preGranted(voter.onMessage(0, preVote(2, 0), 200))).toBe(false) // 100 ms later
    expect(preGranted(voter.onMessage(0, preVote(2, 0), 249))).toBe(false)
    expect(preGranted(voter.onMessage(0, preVote(2, 0), 250))).toBe(true) // 150 ms: lease over
  })

  it('a leader always denies, however long since it heard from anyone', () => {
    // The pre-vote's log is as up to date as the leader's, and the leader has never
    // heard from anyone, so only the role check can deny it.
    const leader = preNode(0)
    leader.config = CONFIG
    elect(leader)
    leader.config = PRE_VOTE
    expect(leader.role).toBe('leader')
    expect(leader.lastLogIndex).toBe(1)
    expect(leader.lastLogTerm).toBe(1)
    expect(preGranted(leader.onMessage(3, preVote(2, 3, 1, 1), 10_000))).toBe(false)
    expect(leader.role).toBe('leader')
    expect(leader.currentTerm).toBe(1)

    // The same request, to a follower with the same log and no recent leader contact, is granted.
    const follower = preNode(0)
    follower.log = [{ term: 1, cmd: 'a' }]
    follower.currentTerm = 1
    expect(preGranted(follower.onMessage(3, preVote(2, 3, 1, 1), 10_000))).toBe(true)
  })

  it('denies a stale log and a prospective term that is not ahead', () => {
    const voter = preNode(4)
    voter.log = [{ term: 2, cmd: 'a' }]
    voter.currentTerm = 2
    expect(preGranted(voter.onMessage(0, preVote(3, 0, 5, 1), 0))).toBe(false) // older last term
    expect(preGranted(voter.onMessage(0, preVote(2, 0, 1, 2), 0))).toBe(false) // term not ahead
    expect(preGranted(voter.onMessage(0, preVote(3, 0, 1, 2), 0))).toBe(true)
    const buggy = preNode(4, onlyBug('skipUpToDateCheck'))
    buggy.log = [{ term: 2, cmd: 'a' }]
    expect(preGranted(buggy.onMessage(0, preVote(3, 0, 0, 0), 0))).toBe(true)
  })

  it('ignores a late grant from an earlier round, even for the same prospective term', () => {
    const node = preNode()
    node.onElectionTimeout(0) // round 1, polls for term 1
    node.onElectionTimeout(200) // round 2: the term did not move, so the prospective term is still 1
    expect(node.currentTerm).toBe(0)
    expect(only(node.onElectionTimeout(400), 'PreVote')[0]?.round).toBe(3)
    node.onMessage(1, preGrant(0, 1, true, 1), 410) // delayed from round 1
    node.onMessage(2, preGrant(0, 1, true, 2), 411) // delayed from round 2
    expect(node.role).toBe('precandidate')
    expect(node.preVotes.size).toBe(1) // only itself
    node.onMessage(1, preGrant(0, 1, true, 3), 412)
    expect(node.role).toBe('precandidate')
    node.onMessage(2, preGrant(0, 1, true, 3), 413)
    expect(node.role).toBe('candidate')
    expect(node.currentTerm).toBe(1)
  })

  it('echoes the round it was asked in', () => {
    const voter = preNode(4)
    expect(only(voter.onMessage(0, preVote(2, 0, 0, 0, 7), 0), 'PreVoteReply')[0]?.round).toBe(7)
  })

  it('ignores replies from an earlier round or after it has moved on', () => {
    const node = preNode()
    node.onElectionTimeout(0) // polls for term 1
    node.onMessage(1, preGrant(0, 1), 1)
    node.onMessage(2, preGrant(0, 3), 2) // answers a different prospective term
    node.onMessage(3, preGrant(0, 1, false), 3) // a denial
    expect(node.role).toBe('precandidate')
    expect(node.preVotes.size).toBe(2)

    const moved = preNode()
    moved.onElectionTimeout(0)
    moved.onMessage(1, append(0, 0, 0, []), 1) // a leader of term 0 appears: back to follower
    expect(moved.role).toBe('follower')
    // Four grants would be a majority of five on their own, so only the role check can ignore them.
    for (const peer of [1, 2, 3, 4]) expect(moved.onMessage(peer, preGrant(0, 1), 2 + peer)).toEqual([])
    expect(moved.role).toBe('follower')
    expect(moved.currentTerm).toBe(0)
    expect(moved.preVotes.size).toBe(0)
  })

  it('becomes a follower when it grants a real vote in its own term', () => {
    const node = preNode()
    node.currentTerm = 2
    node.onElectionTimeout(0)
    expect(node.role).toBe('precandidate')
    const effects = node.onMessage(3, requestVote(2, 3), 5) // a candidate of term 2 exists
    expect(granted(effects)).toBe(true)
    expect(node.votedFor).toBe(3)
    expect(node.role).toBe('follower')
    expect(node.preVotes.size).toBe(0)
    expect(effects).toContainEqual({ kind: 'steppedDown', from: 'precandidate' })
    // Pre-vote grants that arrive afterwards cannot start an election in the term it has voted in.
    for (const peer of [1, 2, 4]) expect(node.onMessage(peer, preGrant(2, 3), 6)).toEqual([])
    expect(node.role).toBe('follower')
    expect(node.currentTerm).toBe(2)
  })

  it('stays a pre-candidate when it refuses the vote', () => {
    const node = preNode()
    node.currentTerm = 2
    node.log = [{ term: 2, cmd: 'a' }]
    node.onElectionTimeout(0)
    const effects = node.onMessage(3, requestVote(2, 3, 0, 0), 5) // its log is behind ours
    expect(granted(effects)).toBe(false)
    expect(node.role).toBe('precandidate')
    expect(node.votedFor).toBeNull()
  })

  it('learns a higher term from a reply and steps down to follower', () => {
    const node = preNode()
    node.onElectionTimeout(0)
    const effects = node.onMessage(1, preGrant(6, 7, false), 5)
    expect(node.role).toBe('follower')
    expect(node.currentTerm).toBe(6)
    expect(effects).toContainEqual({ kind: 'steppedDown', from: 'precandidate' })
  })

  it('forgets leader contact on a crash, so a restarted node can grant at once', () => {
    const voter = preNode(4)
    voter.onMessage(1, append(1, 0, 0, []), 100)
    expect(preGranted(voter.onMessage(0, preVote(2, 0), 120))).toBe(false)
    voter.crash()
    voter.restart(130)
    expect(preGranted(voter.onMessage(0, preVote(2, 0), 131))).toBe(true)
    // A crash mid-round abandons it.
    const node = preNode()
    node.onElectionTimeout(0)
    node.onMessage(1, preGrant(0, 1), 1)
    node.crash()
    node.restart(10)
    expect(node.role).toBe('follower')
    expect(node.preVotes.size).toBe(0)
  })
})

describe('RaftNode: CheckQuorum (thesis 6.2)', () => {
  const QUORUM: RaftConfig = { ...CONFIG, checkQuorum: true }
  // ceil(electionTimeoutMax 300 / heartbeatInterval 50): one check per election timeout.
  const WINDOW = 6

  /** Run heartbeats 1..beats after an election at t = 0, letting `reply` answer each one. */
  function beat(node: RaftNode, beats: number, reply: (now: number) => void = () => {}): Effect[] {
    let effects: Effect[] = []
    for (let i = 1; i <= beats; i++) {
      const now = i * 50
      reply(now)
      effects = node.onHeartbeatTimeout(now)
    }
    return effects
  }

  it('steps down in its own term once a full window passes without a majority', () => {
    const node = makeNode(0, NO_BUGS, QUORUM)
    elect(node)
    const term = node.currentTerm
    expect(only(beat(node, WINDOW - 1), 'AppendEntries')).toHaveLength(4)
    expect(node.role).toBe('leader')
    const effects = node.onHeartbeatTimeout(WINDOW * 50)
    expect(effects).toContainEqual({ kind: 'steppedDown', from: 'leader', lostQuorum: true })
    expect(effects).toContainEqual({ kind: 'heartbeatTimer', at: null })
    expect(effects.some((e) => e.kind === 'electionTimer' && e.at !== null)).toBe(true)
    expect(only(effects, 'AppendEntries')).toEqual([])
    expect(node.role).toBe('follower')
    expect(node.leaderId).toBeNull()
    expect(node.currentTerm).toBe(term)
    expect(node.votedFor).toBe(0)
    expect(node.onClientRequest('w1')).toBeNull()
  })

  it('stays leader while two of four followers answer, success or not', () => {
    const node = makeNode(0, NO_BUGS, QUORUM)
    elect(node)
    const rejected: AppendEntriesReply = { ...ok(1, 0), success: false, conflictIndex: 1 }
    beat(node, WINDOW * 3, (now) => {
      node.onMessage(1, ok(1, 1), now)
      node.onMessage(2, rejected, now)
    })
    expect(node.role).toBe('leader')
  })

  it('needs a majority: one follower is not enough, and neither are replies from an old term', () => {
    const lone = makeNode(0, NO_BUGS, QUORUM)
    elect(lone)
    beat(lone, WINDOW, (now) => lone.onMessage(1, ok(1, 1), now))
    expect(lone.role).toBe('follower')

    const node = makeNode(0, NO_BUGS, QUORUM)
    node.currentTerm = 1
    elect(node)
    expect(node.currentTerm).toBe(2)
    beat(node, WINDOW, (now) => {
      node.onMessage(1, ok(1, 1), now)
      node.onMessage(2, ok(1, 1), now)
    })
    expect(node.role).toBe('follower')
  })

  it('starts each window afresh: contact in an earlier window does not carry over', () => {
    const node = makeNode(0, NO_BUGS, QUORUM)
    elect(node)
    beat(node, WINDOW, (now) => {
      node.onMessage(1, ok(1, 1), now)
      node.onMessage(2, ok(1, 1), now)
    })
    expect(node.role).toBe('leader')
    for (let i = WINDOW + 1; i < 2 * WINDOW; i++) node.onHeartbeatTimeout(i * 50)
    expect(node.role).toBe('leader')
    node.onHeartbeatTimeout(2 * WINDOW * 50)
    expect(node.role).toBe('follower')
  })

  it('is off by default: a leader with no replies keeps leading', () => {
    const node = makeNode()
    elect(node)
    beat(node, WINDOW * 4)
    expect(node.role).toBe('leader')
    expect(node.heardFrom.size).toBe(0)
  })

  it('forgets the window on a crash and on a new term as leader', () => {
    const node = makeNode(0, NO_BUGS, QUORUM)
    elect(node)
    beat(node, 3, (now) => node.onMessage(1, ok(1, 1), now))
    expect(node.heardFrom.size).toBe(1)
    expect(node.quorumBeats).toBe(3)
    node.crash()
    expect(node.heardFrom.size).toBe(0)
    expect(node.quorumBeats).toBe(0)
    node.restart(1000)
    elect(node, 1000)
    expect(node.quorumBeats).toBe(0)
  })

  it('forgets the window when it leads again after a higher term deposed it, with no crash between', () => {
    const node = makeNode(0, NO_BUGS, QUORUM)
    elect(node)
    beat(node, 3, (now) => node.onMessage(1, ok(1, 1), now))
    expect(node.heardFrom.size).toBe(1)
    expect(node.quorumBeats).toBe(3)

    // A reply from a higher term deposes it. The window is only read by a leader and only
    // becomeLeader starts it, so nothing clears it on the way down.
    node.onMessage(3, ok(5, 0), 200)
    expect(node.role).toBe('follower')
    expect(node.currentTerm).toBe(5)

    elect(node, 1000)
    expect(node.role).toBe('leader')
    expect(node.currentTerm).toBe(6)
    expect(node.heardFrom.size).toBe(0)
    expect(node.quorumBeats).toBe(0)
  })

  it('clears the votes it collected when it steps down for lack of a quorum, as any step-down does', () => {
    const node = makeNode(0, NO_BUGS, QUORUM)
    elect(node)
    expect(node.votes.size).toBe(3)
    beat(node, WINDOW)
    expect(node.role).toBe('follower')
    expect(node.votes.size).toBe(0)
  })
})
