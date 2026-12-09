export type NodeId = number
/** `precandidate` exists only with PreVote: polling for support before it is allowed to bump its term. */
export type Role = 'follower' | 'precandidate' | 'candidate' | 'leader'

/** A log entry. `cmd` is unique per client write ("w12") or "noop" for a leader's term-start entry. */
export interface LogEntry {
  readonly term: number
  readonly cmd: string
}

export interface RequestVote {
  readonly type: 'RequestVote'
  readonly term: number
  readonly candidateId: NodeId
  readonly lastLogIndex: number
  readonly lastLogTerm: number
}

export interface RequestVoteReply {
  readonly type: 'RequestVoteReply'
  readonly term: number
  readonly voteGranted: boolean
}

export interface AppendEntries {
  readonly type: 'AppendEntries'
  readonly term: number
  readonly leaderId: NodeId
  readonly prevLogIndex: number
  readonly prevLogTerm: number
  readonly entries: readonly LogEntry[]
  readonly leaderCommit: number
}

export interface AppendEntriesReply {
  readonly type: 'AppendEntriesReply'
  readonly term: number
  readonly success: boolean
  /** On success: highest index known to match the leader. */
  readonly matchIndex: number
  /** On failure: where the leader should retry from (fast log backtracking). */
  readonly conflictIndex: number
}

/**
 * PreVote (Ongaro's thesis, section 9.6). `term` is the term the sender would
 * stand in (its current term + 1); neither side changes its term or vote.
 */
export interface PreVote {
  readonly type: 'PreVote'
  readonly term: number
  /** The sender's pre-vote round, echoed in the reply so a late reply from an earlier round is ignored. */
  readonly round: number
  readonly candidateId: NodeId
  readonly lastLogIndex: number
  readonly lastLogTerm: number
}

export interface PreVoteReply {
  readonly type: 'PreVoteReply'
  /** The voter's real current term, so a stale precandidate can catch up. */
  readonly term: number
  /** The prospective term this reply answers. */
  readonly prospectiveTerm: number
  /** The pre-vote round this reply answers. */
  readonly round: number
  readonly granted: boolean
}

/**
 * InstallSnapshot (Raft paper, section 7): sent instead of AppendEntries when
 * the entries a follower needs were already compacted into the leader's
 * snapshot. The whole snapshot travels in one message; real systems chunk it.
 */
export interface InstallSnapshot {
  readonly type: 'InstallSnapshot'
  readonly term: number
  readonly leaderId: NodeId
  readonly lastIncludedIndex: number
  readonly lastIncludedTerm: number
  /** Digest of the state machine after applying entries 1..lastIncludedIndex. */
  readonly digest: number
}

export interface InstallSnapshotReply {
  readonly type: 'InstallSnapshotReply'
  readonly term: number
  /** Highest index the follower now holds in agreement with the leader (its snapshot's last index). */
  readonly matchIndex: number
}

export type Message =
  | RequestVote
  | RequestVoteReply
  | AppendEntries
  | AppendEntriesReply
  | PreVote
  | PreVoteReply
  | InstallSnapshot
  | InstallSnapshotReply
export type MessageType = Message['type']

export interface Envelope {
  readonly id: number
  readonly from: NodeId
  readonly to: NodeId
  readonly sentAt: number
  readonly deliverAt: number
  readonly msg: Message
}

export interface RaftConfig {
  readonly electionTimeoutMin: number
  readonly electionTimeoutMax: number
  readonly heartbeatInterval: number
  /** Cap on entries per AppendEntries; small values make lagging followers catch up in chunks. */
  readonly maxEntriesPerAppend: number
  /** Ask for pre-votes before starting an election (thesis 9.6). Absent means off. */
  readonly preVote?: boolean
  /** A leader steps down when it has not heard from a majority within a window of one election timeout (thesis 6.2). Absent means off. */
  readonly checkQuorum?: boolean
  /** Compact committed entries into a snapshot (paper section 7). Absent means off. */
  readonly snapshots?: boolean
  /** With snapshots on: compact once this many committed entries sit in the log. */
  readonly snapshotThreshold?: number
}

export interface NetworkConfig {
  readonly latencyMin: number
  readonly latencyMax: number
  readonly dropRate: number
  readonly duplicateRate: number
}

/** Deliberate, well-known Raft implementation bugs that can be switched on. */
export interface BugFlags {
  /** Figure 8: the leader commits an entry from an earlier term once it is on a majority. */
  readonly commitPriorTerm: boolean
  /** votedFor is kept in memory only, so a restarted node can vote twice in one term. */
  readonly forgetVoteOnRestart: boolean
  /** Voters skip the "candidate log at least as up-to-date" check. */
  readonly skipUpToDateCheck: boolean
}

export const NO_BUGS: BugFlags = Object.freeze({
  commitPriorTerm: false,
  forgetVoteOnRestart: false,
  skipUpToDateCheck: false,
})

export type BugName = keyof BugFlags
export const BUG_NAMES: readonly BugName[] = ['commitPriorTerm', 'forgetVoteOnRestart', 'skipUpToDateCheck']

/**
 * Optional Raft extensions from Ongaro's thesis. All of them default to off, so
 * the default view and every pinned run stay textbook Raft.
 */
export interface ExtensionFlags {
  /** A node polls a majority before bumping its term, so a rejoining node cannot disrupt a healthy leader. */
  readonly preVote: boolean
  /** A leader that loses contact with a majority steps down, so a stale leader stops accepting writes. */
  readonly checkQuorum: boolean
  /** Servers compact committed entries into snapshots, and a leader sends a snapshot to a follower that is too far behind. */
  readonly snapshots: boolean
}

export const NO_EXTENSIONS: ExtensionFlags = Object.freeze({
  preVote: false,
  checkQuorum: false,
  snapshots: false,
})

export type ExtensionName = keyof ExtensionFlags
export const EXTENSION_NAMES: readonly ExtensionName[] = ['preVote', 'checkQuorum', 'snapshots']

/** The switched-on extensions, or undefined when none is on (the textbook default). */
export function activeExtensions(extensions: ExtensionFlags | undefined): ExtensionFlags | undefined {
  return extensions && EXTENSION_NAMES.some((name) => extensions[name]) ? extensions : undefined
}

export interface WorkloadConfig {
  /** Client writes arrive every [min, max] virtual ms; null disables the automatic workload. */
  readonly intervalMin: number
  readonly intervalMax: number
}

export interface SimConfig {
  readonly seed: number
  readonly nodeCount: number
  readonly raft: RaftConfig
  readonly network: NetworkConfig
  readonly bugs: BugFlags
  readonly workload: WorkloadConfig | null
}

/** Something that happens to the cluster from outside: operator, nemesis or client. */
export type Action =
  | { readonly type: 'crash'; readonly node: NodeId; readonly restartAfter?: number }
  | { readonly type: 'restart'; readonly node: NodeId }
  | { readonly type: 'crashLeader'; readonly restartAfter?: number }
  | {
      readonly type: 'partition'
      readonly groups: readonly (readonly NodeId[])[]
      readonly healAfter?: number
    }
  | { readonly type: 'isolateLeader'; readonly withFollowers: number; readonly healAfter?: number }
  | { readonly type: 'heal' }
  | { readonly type: 'write'; readonly target?: NodeId }
  | { readonly type: 'dropRate'; readonly value: number }
  | { readonly type: 'bugs'; readonly bugs: BugFlags }

/** An action fired by the scheduler at a virtual time (nemesis faults, scripted scenarios). */
export interface TimedAction {
  readonly at: number
  readonly action: Action
}

/** An operator action recorded against the number of events processed, so replay is exact. */
export interface RecordedAction {
  readonly afterEvents: number
  readonly at: number
  readonly action: Action
}

export type InvariantId =
  | 'electionSafety'
  | 'leaderAppendOnly'
  | 'logMatching'
  | 'leaderCompleteness'
  | 'stateMachineSafety'

export const INVARIANT_IDS: readonly InvariantId[] = [
  'electionSafety',
  'leaderAppendOnly',
  'logMatching',
  'leaderCompleteness',
  'stateMachineSafety',
]

export interface Violation {
  readonly invariant: InvariantId
  readonly time: number
  readonly eventIndex: number
  readonly message: string
  readonly nodes: readonly NodeId[]
  readonly index?: number
}

export type TraceKind =
  | 'elected'
  | 'candidate'
  | 'preCandidate'
  | 'crash'
  | 'restart'
  | 'partition'
  | 'heal'
  | 'write'
  | 'writeRejected'
  | 'commit'
  | 'snapshot'
  | 'stepDown'
  | 'violation'
  | 'bugs'
  | 'dropRate'

export interface TraceEvent {
  readonly time: number
  readonly eventIndex: number
  readonly kind: TraceKind
  readonly node?: NodeId
  readonly term?: number
  readonly detail: string
}
