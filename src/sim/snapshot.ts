import type { LogEntry } from './types'

/**
 * A snapshot of the state machine after applying entries 1..lastIncludedIndex
 * (Raft paper, section 7). The simulated state machine is the ordered list of
 * applied commands, so its state is summarised by a digest of that list. Two
 * servers that applied the same entries hold the same digest, which is what
 * lets the oracle check snapshots against what was committed.
 */
export interface Snapshot {
  readonly lastIncludedIndex: number
  readonly lastIncludedTerm: number
  readonly digest: number
}

/** FNV-1a offset basis: the digest of a state machine that has applied nothing. */
const EMPTY_DIGEST = 0x811c9dc5

export const EMPTY_SNAPSHOT: Snapshot = Object.freeze({
  lastIncludedIndex: 0,
  lastIncludedTerm: 0,
  digest: EMPTY_DIGEST,
})

/**
 * Apply entries to a digest. It is FNV-1a over "term:cmd;" for each entry, so
 * extending in two steps gives the same digest as extending once.
 */
export function extendDigest(digest: number, entries: readonly LogEntry[]): number {
  let h = digest
  for (const entry of entries) {
    const text = `${entry.term}:${entry.cmd};`
    for (let i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i)
      h = Math.imul(h, 0x01000193) >>> 0
    }
  }
  return h
}
