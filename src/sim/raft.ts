import type { Rng } from './rng'
import type {
  AppendEntries,
  AppendEntriesReply,
  BugFlags,
  LogEntry,
  Message,
  NodeId,
  PreVote,
  PreVoteReply,
  RaftConfig,
  RequestVote,
  RequestVoteReply,
  Role,
} from './types'

/**
 * Side effects a node asks the cluster to perform. Handlers never touch the
 * network, clock or scheduler directly; they return effects, which keeps the
 * node a deterministic state machine that is easy to test in isolation.
 */
export type Effect =
  | { readonly kind: 'send'; readonly to: NodeId; readonly msg: Message }
  | { readonly kind: 'electionTimer'; readonly at: number | null }
  | { readonly kind: 'heartbeatTimer'; readonly at: number | null }
  | { readonly kind: 'becameCandidate' }
  | { readonly kind: 'becamePreCandidate' }
  /** `logLength` is the log length at the moment of winning, before the term-start no-op. */
  | { readonly kind: 'becameLeader'; readonly logLength: number }
  /** `lostQuorum` marks a CheckQuorum step-down, which keeps the term (thesis 6.2). */
  | { readonly kind: 'steppedDown'; readonly from: Role; readonly lostQuorum?: true }
  | { readonly kind: 'commit'; readonly from: number; readonly to: number }
  | { readonly kind: 'logAppended'; readonly from: number }
  | { readonly kind: 'logTruncated'; readonly from: number; readonly role: Role }

export class RaftNode {
  readonly id: NodeId
  readonly peers: readonly NodeId[]
  readonly clusterSize: number
  config: RaftConfig
  bugs: BugFlags
  private readonly rng: Rng

  // Persistent state (survives crashes).
  currentTerm = 0
  votedFor: NodeId | null = null
  log: LogEntry[] = []

  // Volatile state (lost on crash).
  alive = true
  role: Role = 'follower'
  leaderId: NodeId | null = null
  commitIndex = 0
  readonly votes = new Set<NodeId>()
  /** PreVote: peers that granted a pre-vote in the current round (self included). */
  readonly preVotes = new Set<NodeId>()
  /**
   * PreVote: counts pre-vote rounds, so a reply can be matched to the round that asked.
   * A pre-candidate keeps its term between rounds, so the prospective term alone cannot
   * tell round N from round N+1. Never reset, not even by a crash: a reply sent before a
   * restart must not match a round started after it.
   */
  preVoteRound = 0
  /**
   * PreVote: virtual time this node last heard from a leader of its current term.
   * -Infinity means never, so a fresh or restarted node can grant pre-votes at once.
   */
  lastLeaderContact = Number.NEGATIVE_INFINITY
  /** CheckQuorum: peers that answered an AppendEntries in the current check window. */
  readonly heardFrom = new Set<NodeId>()
  /** CheckQuorum: heartbeats sent since the last check. */
  quorumBeats = 0
  readonly nextIndex: number[]
  readonly matchIndex: number[]

  /** Election timer window, exposed for visualisation. */
  electionStart = 0
  electionDeadline = 0

  constructor(id: NodeId, clusterSize: number, config: RaftConfig, bugs: BugFlags, rng: Rng) {
    this.id = id
    this.clusterSize = clusterSize
    this.peers = Array.from({ length: clusterSize }, (_, i) => i).filter((i) => i !== id)
    this.config = config
    this.bugs = bugs
    this.rng = rng
    this.nextIndex = new Array<number>(clusterSize).fill(1)
    this.matchIndex = new Array<number>(clusterSize).fill(0)
  }

  get lastLogIndex(): number {
    return this.log.length
  }

  get lastLogTerm(): number {
    return this.termAt(this.log.length)
  }

  /** Term of the entry at a 1-based index; 0 for index 0, -1 past the end. */
  termAt(index: number): number {
    if (index <= 0) return 0
    return this.log[index - 1]?.term ?? -1
  }

  start(now: number): Effect[] {
    return [this.resetElectionTimer(now)]
  }

  crash(): void {
    this.alive = false
    this.role = 'follower'
    this.leaderId = null
    this.votes.clear()
    this.preVotes.clear()
    this.lastLeaderContact = Number.NEGATIVE_INFINITY
    this.heardFrom.clear()
    this.quorumBeats = 0
  }

  restart(now: number): Effect[] {
    this.alive = true
    this.role = 'follower'
    this.leaderId = null
    this.commitIndex = 0
    this.votes.clear()
    // BUG forgetVoteOnRestart: votedFor was only held in memory, so it is lost.
    if (this.bugs.forgetVoteOnRestart) this.votedFor = null
    return [this.resetElectionTimer(now)]
  }

  onElectionTimeout(now: number): Effect[] {
    if (!this.alive || this.role === 'leader') return []
    const effects: Effect[] = []
    if (this.config.preVote) this.startPreVote(now, effects)
    else this.startElection(now, effects)
    return effects
  }

  /**
   * PreVote round (thesis 9.6): ask whether a majority would vote for us in the
   * next term, without touching currentTerm or votedFor. Only a majority of
   * grants leads to a real election, so a node that cannot win (cut off, or
   * with a stale log) never bumps its term and never disrupts a working leader.
   */
  private startPreVote(now: number, effects: Effect[]): void {
    this.role = 'precandidate'
    this.leaderId = null
    this.votes.clear()
    this.preVotes.clear()
    this.preVotes.add(this.id)
    this.preVoteRound += 1
    effects.push({ kind: 'becamePreCandidate' }, this.resetElectionTimer(now))
    const request: PreVote = {
      type: 'PreVote',
      term: this.currentTerm + 1,
      round: this.preVoteRound,
      candidateId: this.id,
      lastLogIndex: this.lastLogIndex,
      lastLogTerm: this.lastLogTerm,
    }
    for (const peer of this.peers) effects.push({ kind: 'send', to: peer, msg: request })
    if (this.hasMajority(this.preVotes.size)) this.startElection(now, effects)
  }

  private startElection(now: number, effects: Effect[]): void {
    this.preVotes.clear()
    this.currentTerm += 1
    this.role = 'candidate'
    this.votedFor = this.id
    this.leaderId = null
    this.votes.clear()
    this.votes.add(this.id)
    effects.push({ kind: 'becameCandidate' }, this.resetElectionTimer(now))
    const request: RequestVote = {
      type: 'RequestVote',
      term: this.currentTerm,
      candidateId: this.id,
      lastLogIndex: this.lastLogIndex,
      lastLogTerm: this.lastLogTerm,
    }
    for (const peer of this.peers) effects.push({ kind: 'send', to: peer, msg: request })
    if (this.hasMajority(this.votes.size)) this.becomeLeader(now, effects)
  }

  onHeartbeatTimeout(now: number): Effect[] {
    if (!this.alive || this.role !== 'leader') return []
    const effects: Effect[] = []
    if (this.config.checkQuorum && this.lostQuorum()) {
      this.stepDownForQuorum(now, effects)
      return effects
    }
    for (const peer of this.peers) this.sendAppend(peer, effects)
    effects.push({ kind: 'heartbeatTimer', at: now + this.config.heartbeatInterval })
    return effects
  }

  /**
   * CheckQuorum (thesis 6.2): every ceil(electionTimeoutMax / heartbeatInterval)
   * heartbeats, which spans at least one full election timeout, the leader
   * checks that a majority (itself included) answered it during that window.
   * Counting beats instead of setting another timer keeps the event stream and
   * the random draws unchanged while the leader stays in contact.
   */
  private lostQuorum(): boolean {
    this.quorumBeats++
    const window = Math.ceil(this.config.electionTimeoutMax / this.config.heartbeatInterval)
    if (this.quorumBeats < window) return false
    const lost = !this.hasMajority(this.heardFrom.size + 1)
    this.quorumBeats = 0
    this.heardFrom.clear()
    return lost
  }

  /**
   * A leader cut off from a majority cannot commit anything, and a new leader
   * may already be serving on the majority side. It steps down in its own
   * term, so it stops accepting writes, and waits for an election timeout like
   * any follower.
   */
  private stepDownForQuorum(now: number, effects: Effect[]): void {
    this.role = 'follower'
    this.leaderId = null
    this.votes.clear()
    effects.push(
      { kind: 'steppedDown', from: 'leader', lostQuorum: true },
      { kind: 'heartbeatTimer', at: null },
      this.resetElectionTimer(now),
    )
  }

  /** Returns null when this node cannot accept writes (not the leader, or down). */
  onClientRequest(cmd: string): Effect[] | null {
    if (!this.alive || this.role !== 'leader') return null
    const effects: Effect[] = []
    this.appendLocal({ term: this.currentTerm, cmd }, effects)
    for (const peer of this.peers) this.sendAppend(peer, effects)
    this.advanceCommit(effects)
    return effects
  }

  onMessage(from: NodeId, msg: Message, now: number): Effect[] {
    if (!this.alive) return []
    const effects: Effect[] = []
    // Rules for all servers: a higher term always wins and demotes us to follower.
    // A PreVote's term is only prospective, so it must not demote anyone (thesis 9.6).
    if (msg.type !== 'PreVote' && msg.term > this.currentTerm) this.becomeFollower(msg.term, now, effects)
    switch (msg.type) {
      case 'RequestVote':
        this.handleRequestVote(msg, now, effects)
        break
      case 'RequestVoteReply':
        this.handleRequestVoteReply(from, msg, now, effects)
        break
      case 'AppendEntries':
        this.handleAppendEntries(msg, now, effects)
        break
      case 'AppendEntriesReply':
        this.handleAppendEntriesReply(from, msg, effects)
        break
      case 'PreVote':
        this.handlePreVote(msg, now, effects)
        break
      case 'PreVoteReply':
        this.handlePreVoteReply(from, msg, now, effects)
        break
    }
    return effects
  }

  /**
   * Grant a pre-vote only if a real vote in that term could be granted on log
   * grounds AND this node has not heard from a leader within the minimum
   * election timeout (thesis 4.2.3 and 9.6). Without the second condition a
   * rejoining node with an equally long log would still win a pre-vote and
   * disrupt the cluster. A leader never grants one: it is the leader. Nothing
   * here changes the voter's term, vote or election timer.
   */
  private handlePreVote(msg: PreVote, now: number, effects: Effect[]): void {
    const upToDate =
      msg.lastLogTerm > this.lastLogTerm ||
      (msg.lastLogTerm === this.lastLogTerm && msg.lastLogIndex >= this.lastLogIndex)
    const leaderRecentlySeen = now - this.lastLeaderContact < this.config.electionTimeoutMin
    const granted =
      msg.term > this.currentTerm &&
      this.role !== 'leader' &&
      !leaderRecentlySeen &&
      (upToDate || this.bugs.skipUpToDateCheck)
    const reply: PreVoteReply = {
      type: 'PreVoteReply',
      term: this.currentTerm,
      prospectiveTerm: msg.term,
      round: msg.round,
      granted,
    }
    effects.push({ kind: 'send', to: msg.candidateId, msg: reply })
  }

  private handlePreVoteReply(from: NodeId, msg: PreVoteReply, now: number, effects: Effect[]): void {
    // A reply from an earlier round, or one that arrives after we moved on, is ignored.
    if (this.role !== 'precandidate' || msg.round !== this.preVoteRound) return
    if (msg.prospectiveTerm !== this.currentTerm + 1 || !msg.granted) return
    this.preVotes.add(from)
    if (this.hasMajority(this.preVotes.size)) this.startElection(now, effects)
  }

  private handleRequestVote(msg: RequestVote, now: number, effects: Effect[]): void {
    let granted = false
    if (msg.term === this.currentTerm && (this.votedFor === null || this.votedFor === msg.candidateId)) {
      const upToDate =
        msg.lastLogTerm > this.lastLogTerm ||
        (msg.lastLogTerm === this.lastLogTerm && msg.lastLogIndex >= this.lastLogIndex)
      // BUG skipUpToDateCheck: grant the vote without comparing logs (5.4.1).
      if (upToDate || this.bugs.skipUpToDateCheck) {
        this.votedFor = msg.candidateId
        granted = true
        effects.push(this.resetElectionTimer(now))
        // A candidate of this term exists and we have voted for it: stop polling for the next term.
        if (this.role === 'precandidate') this.becomeFollower(msg.term, now, effects)
      }
    }
    const reply: RequestVoteReply = { type: 'RequestVoteReply', term: this.currentTerm, voteGranted: granted }
    effects.push({ kind: 'send', to: msg.candidateId, msg: reply })
  }

  private handleRequestVoteReply(from: NodeId, msg: RequestVoteReply, now: number, effects: Effect[]): void {
    if (this.role !== 'candidate' || msg.term !== this.currentTerm || !msg.voteGranted) return
    this.votes.add(from)
    if (this.hasMajority(this.votes.size)) this.becomeLeader(now, effects)
  }

  private handleAppendEntries(msg: AppendEntries, now: number, effects: Effect[]): void {
    if (msg.term < this.currentTerm) {
      this.reply(msg.leaderId, false, 0, 0, effects)
      return
    }
    // Same term: whoever sent this won the election, so candidates (and, only
    // when election safety is already broken by a bug, a rival leader) yield.
    if (this.role !== 'follower') this.becomeFollower(msg.term, now, effects)
    this.leaderId = msg.leaderId
    this.lastLeaderContact = now
    effects.push(this.resetElectionTimer(now))

    // Consistency check (5.3), with a conflict hint so the leader can skip back a whole term.
    if (msg.prevLogIndex > this.lastLogIndex) {
      this.reply(msg.leaderId, false, 0, this.lastLogIndex + 1, effects)
      return
    }
    if (this.termAt(msg.prevLogIndex) !== msg.prevLogTerm) {
      const conflictTerm = this.termAt(msg.prevLogIndex)
      let conflictIndex = msg.prevLogIndex
      while (conflictIndex > 1 && this.termAt(conflictIndex - 1) === conflictTerm) conflictIndex--
      this.reply(msg.leaderId, false, 0, conflictIndex, effects)
      return
    }

    let index = msg.prevLogIndex
    let appendedFrom = 0
    for (const entry of msg.entries) {
      index++
      if (index <= this.log.length) {
        if (this.termAt(index) === entry.term) continue // already have it (Log Matching)
        this.log.length = index - 1
        effects.push({ kind: 'logTruncated', from: index, role: this.role })
      }
      this.log.push(entry)
      if (appendedFrom === 0) appendedFrom = index
    }
    if (appendedFrom > 0) effects.push({ kind: 'logAppended', from: appendedFrom })

    const lastNewIndex = msg.prevLogIndex + msg.entries.length
    if (msg.leaderCommit > this.commitIndex) {
      const target = Math.min(msg.leaderCommit, lastNewIndex)
      if (target > this.commitIndex) this.commitTo(target, effects)
    }
    this.reply(msg.leaderId, true, lastNewIndex, 0, effects)
  }

  private handleAppendEntriesReply(from: NodeId, msg: AppendEntriesReply, effects: Effect[]): void {
    if (this.role !== 'leader' || msg.term !== this.currentTerm) return
    // Any reply in our term, success or not, shows the peer still accepts us as leader.
    if (this.config.checkQuorum) this.heardFrom.add(from)
    if (msg.success) {
      const previousMatch = this.matchIndex[from] ?? 0
      if (msg.matchIndex <= previousMatch) return // stale or duplicate reply: no progress
      this.matchIndex[from] = msg.matchIndex
      this.nextIndex[from] = Math.max(this.nextIndex[from] ?? 1, msg.matchIndex + 1)
      this.advanceCommit(effects)
      if ((this.nextIndex[from] ?? 1) <= this.lastLogIndex) this.sendAppend(from, effects)
      return
    }
    const floor = (this.matchIndex[from] ?? 0) + 1
    const next = Math.min((this.nextIndex[from] ?? 1) - 1, msg.conflictIndex)
    this.nextIndex[from] = Math.max(floor, next, 1)
    this.sendAppend(from, effects)
  }

  private becomeFollower(term: number, now: number, effects: Effect[]): void {
    if (term > this.currentTerm) {
      this.currentTerm = term
      this.votedFor = null
    }
    const previous = this.role
    if (previous === 'follower') return
    this.role = 'follower'
    this.votes.clear()
    this.preVotes.clear()
    effects.push({ kind: 'steppedDown', from: previous })
    if (previous === 'leader') {
      effects.push({ kind: 'heartbeatTimer', at: null }, this.resetElectionTimer(now))
    }
  }

  private becomeLeader(now: number, effects: Effect[]): void {
    this.role = 'leader'
    this.leaderId = this.id
    this.heardFrom.clear()
    this.quorumBeats = 0
    for (const peer of this.peers) {
      this.nextIndex[peer] = this.lastLogIndex + 1
      this.matchIndex[peer] = 0
    }
    effects.push({ kind: 'becameLeader', logLength: this.lastLogIndex }, { kind: 'electionTimer', at: null })
    // A no-op entry from the new term lets the leader commit earlier entries safely.
    this.appendLocal({ term: this.currentTerm, cmd: 'noop' }, effects)
    for (const peer of this.peers) this.sendAppend(peer, effects)
    effects.push({ kind: 'heartbeatTimer', at: now + this.config.heartbeatInterval })
    this.advanceCommit(effects)
  }

  private advanceCommit(effects: Effect[]): void {
    for (let n = this.lastLogIndex; n > this.commitIndex; n--) {
      // 5.4.2: only entries from the leader's current term are committed by counting replicas.
      // BUG commitPriorTerm: count replicas for older-term entries too (Figure 8).
      if (this.termAt(n) !== this.currentTerm && !this.bugs.commitPriorTerm) break
      let replicas = 1
      for (const peer of this.peers) if ((this.matchIndex[peer] ?? 0) >= n) replicas++
      if (this.hasMajority(replicas)) {
        this.commitTo(n, effects)
        return
      }
    }
  }

  private commitTo(index: number, effects: Effect[]): void {
    effects.push({ kind: 'commit', from: this.commitIndex, to: index })
    this.commitIndex = index
  }

  private appendLocal(entry: LogEntry, effects: Effect[]): void {
    this.log.push(entry)
    this.matchIndex[this.id] = this.log.length
    effects.push({ kind: 'logAppended', from: this.log.length })
  }

  private sendAppend(peer: NodeId, effects: Effect[]): void {
    const prevLogIndex = (this.nextIndex[peer] ?? 1) - 1
    const msg: AppendEntries = {
      type: 'AppendEntries',
      term: this.currentTerm,
      leaderId: this.id,
      prevLogIndex,
      prevLogTerm: this.termAt(prevLogIndex),
      entries: this.log.slice(prevLogIndex, prevLogIndex + this.config.maxEntriesPerAppend),
      leaderCommit: this.commitIndex,
    }
    effects.push({ kind: 'send', to: peer, msg })
  }

  private reply(
    to: NodeId,
    success: boolean,
    matchIndex: number,
    conflictIndex: number,
    effects: Effect[],
  ): void {
    const msg: AppendEntriesReply = {
      type: 'AppendEntriesReply',
      term: this.currentTerm,
      success,
      matchIndex,
      conflictIndex,
    }
    effects.push({ kind: 'send', to, msg })
  }

  private resetElectionTimer(now: number): Effect {
    const timeout = this.rng.range(this.config.electionTimeoutMin, this.config.electionTimeoutMax)
    this.electionStart = now
    this.electionDeadline = now + timeout
    return { kind: 'electionTimer', at: this.electionDeadline }
  }

  private hasMajority(count: number): boolean {
    return count * 2 > this.clusterSize
  }
}
