import { EMPTY_SNAPSHOT, extendDigest, type Snapshot } from './snapshot'
import type { InvariantId, LogEntry, NodeId, Role, Violation } from './types'

/** The parts of a node the oracle reads. */
export interface ObservedNode {
  readonly id: NodeId
  readonly currentTerm: number
  /** Entries after the snapshot: index (snapshot's last index + 1) is at [0]. */
  readonly entries: readonly LogEntry[]
  /** Absent means no snapshot: the entries start at index 1. */
  readonly snapshot?: Snapshot
}

export const INVARIANT_INFO: Record<InvariantId, { title: string; rule: string }> = {
  electionSafety: {
    title: 'Election Safety',
    rule: 'At most one leader can be elected in a given term.',
  },
  leaderAppendOnly: {
    title: 'Leader Append-Only',
    rule: 'A leader never overwrites or deletes entries in its log; it only appends.',
  },
  logMatching: {
    title: 'Log Matching',
    rule: 'If two logs contain an entry with the same index and term, the logs are identical up to that index.',
  },
  leaderCompleteness: {
    title: 'Leader Completeness',
    rule: 'If an entry is committed in a term, it is present in the log of every leader of later terms.',
  },
  stateMachineSafety: {
    title: 'State Machine Safety',
    rule: 'If a server applies an entry at an index, no server ever applies a different entry at that index.',
  },
}

const name = (id: NodeId) => `S${id + 1}`
const formatEntry = (entry: LogEntry) => `${entry.cmd}@t${entry.term}`

const sameEntry = (a: LogEntry | undefined, b: LogEntry | undefined) =>
  a !== undefined && b !== undefined && a.term === b.term && a.cmd === b.cmd

/** A node's log as the oracle sees it: a snapshot base plus the entries after it. */
class View {
  readonly node: ObservedNode
  readonly snapshot: Snapshot
  readonly base: number
  readonly last: number
  constructor(node: ObservedNode) {
    this.node = node
    this.snapshot = node.snapshot ?? EMPTY_SNAPSHOT
    this.base = this.snapshot.lastIncludedIndex
    this.last = this.base + node.entries.length
  }
  entry(index: number): LogEntry | undefined {
    return this.node.entries[index - this.base - 1]
  }
  /** Term at an index the view still holds (the snapshot's last index or above). */
  term(index: number): number | undefined {
    return index === this.base ? this.snapshot.lastIncludedTerm : this.entry(index)?.term
  }
  /**
   * State-machine digest after applying entries 1..index, for base <= index <= last.
   * Recomputed on every call, one pass over the entries up to `index`, and the oracle asks
   * once per pair of servers per log change. That is cheap at simulator sizes (five servers,
   * logs of tens to hundreds of entries), so nothing is cached: a cache per server would
   * have to be invalidated on every append, truncation and snapshot, and a stale digest
   * would hide exactly the violations this check exists to find.
   */
  digest(index: number): number {
    return extendDigest(this.snapshot.digest, this.node.entries.slice(0, index - this.base))
  }
}

/**
 * A global observer that checks the five safety properties from the Raft paper
 * (Figure 3) as the simulation runs. It sees every node, which no real node
 * can, and that global view is what makes it an oracle.
 */
export class Oracle {
  private readonly leaders = new Map<number, NodeId>()
  /** Every entry any node has ever declared committed, by index (index i at [i - 1]). */
  readonly committed: LogEntry[] = []
  readonly violations: Violation[] = []
  private readonly seen = new Set<InvariantId>()
  /** Digests of committed prefixes, computed on demand: digests[i] covers committed entries 1..i. */
  private readonly digests: number[] = [EMPTY_SNAPSHOT.digest]

  get first(): Violation | null {
    return this.violations[0] ?? null
  }

  onBecomeLeader(
    node: ObservedNode,
    time: number,
    eventIndex: number,
    logLength = (node.snapshot?.lastIncludedIndex ?? 0) + node.entries.length,
  ): Violation[] {
    const found: Violation[] = []
    const term = node.currentTerm
    const incumbent = this.leaders.get(term)
    if (incumbent !== undefined && incumbent !== node.id) {
      this.report(found, {
        invariant: 'electionSafety',
        time,
        eventIndex,
        nodes: [incumbent, node.id],
        message: `${name(incumbent)} and ${name(node.id)} were both elected leader of term ${term}.`,
      })
    } else {
      this.leaders.set(term, node.id)
    }
    const view = new View(node)
    // A snapshot can only stand in for committed entries if it matches them.
    if (view.base > 0 && view.base <= this.committed.length && !this.matchesCommitted(view.snapshot)) {
      this.report(found, {
        invariant: 'leaderCompleteness',
        time,
        eventIndex,
        nodes: [node.id],
        index: view.base,
        message:
          `${name(node.id)} became leader of term ${term} with a snapshot through index ${view.base} ` +
          'that does not match the committed entries.',
      })
    }
    for (let i = view.base + 1; i <= this.committed.length; i++) {
      const committed = this.committed[i - 1]
      if (committed === undefined) continue
      const has = i <= logLength ? view.entry(i) : undefined
      if (!sameEntry(has, committed)) {
        this.report(found, {
          invariant: 'leaderCompleteness',
          time,
          eventIndex,
          nodes: [node.id],
          index: i,
          message:
            `${name(node.id)} became leader of term ${term} without committed entry ` +
            `${formatEntry(committed)} at index ${i}` +
            (has ? ` (it has ${formatEntry(has)} there).` : ' (its log ends before that index).'),
        })
        break
      }
    }
    return found
  }

  onCommit(node: ObservedNode, from: number, to: number, time: number, eventIndex: number): Violation[] {
    const found: Violation[] = []
    const view = new View(node)
    // Indices up to the snapshot were checked as a whole by onSnapshot.
    for (let i = Math.max(from, view.base) + 1; i <= to; i++) {
      const entry = view.entry(i)
      // Committing past the end of the log is a simulator bug, not a Raft property; fail loudly.
      if (entry === undefined) throw new Error(`${name(node.id)} committed index ${i} beyond its log`)
      const known = this.committed[i - 1]
      if (known === undefined) {
        this.committed[i - 1] = entry
      } else if (!sameEntry(known, entry)) {
        this.report(found, {
          invariant: 'stateMachineSafety',
          time,
          eventIndex,
          nodes: [node.id],
          index: i,
          message:
            `${name(node.id)} committed ${formatEntry(entry)} at index ${i}, ` +
            `but ${formatEntry(known)} was already committed there.`,
        })
        break
      }
    }
    return found
  }

  onTruncate(node: ObservedNode, from: number, role: Role, time: number, eventIndex: number): Violation[] {
    const found: Violation[] = []
    if (role === 'leader') {
      this.report(found, {
        invariant: 'leaderAppendOnly',
        time,
        eventIndex,
        nodes: [node.id],
        index: from,
        message: `${name(node.id)} deleted entries from index ${from} while leader of term ${node.currentTerm}.`,
      })
    }
    return found
  }

  /**
   * A node took or installed a snapshot. It may only hold committed entries, and
   * exactly the ones committed: anything else means the state machine applied
   * an entry that was never committed there (State Machine Safety).
   */
  onSnapshot(node: ObservedNode, time: number, eventIndex: number): Violation[] {
    const found: Violation[] = []
    const snapshot = node.snapshot ?? EMPTY_SNAPSHOT
    const last = snapshot.lastIncludedIndex
    if (last === 0) return found
    const reason =
      last > this.committed.length
        ? `covers index ${last}, but only ${this.committed.length} entries were committed`
        : !this.matchesCommitted(snapshot)
          ? 'does not match the entries committed there'
          : null
    if (reason !== null) {
      this.report(found, {
        invariant: 'stateMachineSafety',
        time,
        eventIndex,
        nodes: [node.id],
        index: last,
        message: `${name(node.id)} holds a snapshot through index ${last} that ${reason}.`,
      })
    }
    return found
  }

  /** Compare the changed node's log against every other log. */
  checkLogMatching(
    changed: ObservedNode,
    all: readonly ObservedNode[],
    time: number,
    eventIndex: number,
  ): Violation[] {
    const found: Violation[] = []
    const a = new View(changed)
    for (const other of all) {
      if (other.id === changed.id) continue
      const b = new View(other)
      // Below the higher snapshot one side has only a digest, so entries are
      // compared above it and the compacted prefix is compared by digest.
      const floor = Math.max(a.base, b.base)
      const top = Math.min(a.last, b.last)
      if (top < floor) {
        // One log ends below the other's snapshot, so there is no entry to compare in place.
        // The shorter log still shows entries the other side holds only as a digest, so they
        // are compared with the committed prefix, as for a term mismatch at the floor.
        const [visible, snapshotted] = a.last < floor ? [a, b] : [b, a]
        const hidden = this.checkBelowFloor(visible, snapshotted, floor)
        if (hidden) {
          this.report(found, { ...hidden, time, eventIndex })
          return found
        }
        continue
      }
      // Highest index where both logs hold an entry with the same term.
      let m = top
      while (m > floor && a.term(m) !== b.term(m)) m--
      const agree = () => `${name(changed.id)} and ${name(other.id)} agree on term ${a.term(m)} at index ${m}`
      for (let j = m; j > floor; j--) {
        if (!sameEntry(a.entry(j), b.entry(j))) {
          this.report(found, {
            invariant: 'logMatching',
            time,
            eventIndex,
            nodes: [changed.id, other.id],
            index: j,
            message: `${agree()} but differ at index ${j}.`,
          })
          return found
        }
      }
      if (floor > 0 && a.term(floor) !== b.term(floor)) {
        // The terms differ at the floor, so the logs may still agree further down, but only the
        // side without the higher snapshot shows what is there. Its entries are compared with
        // what was committed, which is what the other side's snapshot must hold.
        const hidden = this.checkBelowFloor(a.base < b.base ? a : b, a.base < b.base ? b : a, floor)
        if (hidden) {
          this.report(found, { ...hidden, time, eventIndex })
          return found
        }
      }
      if (floor > 0 && a.term(m) === b.term(m) && a.digest(floor) !== b.digest(floor)) {
        this.report(found, {
          invariant: 'logMatching',
          time,
          eventIndex,
          nodes: [changed.id, other.id],
          index: floor,
          message: `${agree()} but differ at or below index ${floor}.`,
        })
        return found
      }
    }
    return found
  }

  /**
   * Log Matching below the floor, where `snapshotted` holds only a digest and `visible` still
   * holds entries. Finds the highest index under the floor where `visible` agrees on term with
   * the committed entries, then requires every entry up to it to match them too.
   */
  private checkBelowFloor(
    visible: View,
    snapshotted: View,
    floor: number,
  ): Omit<Violation, 'time' | 'eventIndex'> | null {
    for (let j = floor - 1; j > visible.base; j--) {
      const known = this.committed[j - 1]
      if (known === undefined || visible.entry(j)?.term !== known.term) continue
      for (let i = j; i > visible.base; i--) {
        if (!sameEntry(visible.entry(i), this.committed[i - 1])) {
          return {
            invariant: 'logMatching',
            nodes: [visible.node.id, snapshotted.node.id],
            index: i,
            message:
              `${name(visible.node.id)} agrees with the committed entries on term ${known.term} at index ${j}, ` +
              `which ${name(snapshotted.node.id)} holds inside its snapshot, but differs at index ${i}.`,
          }
        }
      }
      return null
    }
    return null
  }

  /** Whether a snapshot's last term and digest match the committed entries up to its last index. */
  private matchesCommitted(snapshot: Snapshot): boolean {
    const last = snapshot.lastIncludedIndex
    if (this.committed[last - 1]?.term !== snapshot.lastIncludedTerm) return false
    for (let i = this.digests.length; i <= last; i++) {
      const entry = this.committed[i - 1]
      // A gap means a violation was already reported; nothing to compare against.
      if (entry === undefined) return true
      this.digests[i] = extendDigest(this.digests[i - 1] as number, [entry])
    }
    return this.digests[last] === snapshot.digest
  }

  private report(found: Violation[], violation: Violation): void {
    if (this.seen.has(violation.invariant)) return
    this.seen.add(violation.invariant)
    this.violations.push(violation)
    found.push(violation)
  }
}
