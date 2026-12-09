import type { FuzzCase } from './fuzz'
import {
  BUG_NAMES,
  type BugFlags,
  type BugName,
  EXTENSION_NAMES,
  type ExtensionFlags,
  type ExtensionName,
  type InvariantId,
  NO_BUGS,
} from './types'

export interface BugInfo {
  readonly title: string
  readonly summary: string
  /** The invariant the fuzzer reports when it catches this bug. */
  readonly breaks: InvariantId
}

export interface ExtensionInfo {
  readonly title: string
  readonly summary: string
}

/** The optional Raft extensions, each with the thesis section it comes from. */
export const EXTENSION_INFO: Record<ExtensionName, ExtensionInfo> = {
  preVote: {
    title: 'PreVote',
    summary:
      'A server that times out first asks whether it could win before it bumps its term, so a server ' +
      'rejoining after a partition cannot depose a healthy leader (thesis section 9.6).',
  },
  checkQuorum: {
    title: 'CheckQuorum',
    summary:
      'A leader that has not heard from a majority within a window of one election timeout steps down, ' +
      'so a leader cut off in a minority stops accepting writes it could never commit, after at most ' +
      'two election timeouts (thesis section 6.2).',
  },
  snapshots: {
    title: 'Log compaction',
    summary:
      'Servers fold committed entries into a snapshot, and a leader sends its snapshot to a follower that ' +
      'needs entries it has already discarded (paper section 7, thesis chapter 5).',
  },
}

export const BUG_INFO: Record<BugName, BugInfo> = {
  commitPriorTerm: {
    title: 'Commit entries from earlier terms',
    summary:
      'The leader treats any entry stored on a majority as committed, even one from an earlier term. ' +
      "Raft section 5.4.2 forbids this: such an entry can still be overwritten (the paper's Figure 8).",
    breaks: 'leaderCompleteness',
  },
  forgetVoteOnRestart: {
    title: 'Forget the vote on restart',
    summary:
      'votedFor is kept only in memory. A node that votes, crashes and restarts within the same term ' +
      'can vote again, so two candidates can each collect a majority.',
    breaks: 'electionSafety',
  },
  skipUpToDateCheck: {
    title: 'Skip the up-to-date check',
    summary:
      'Voters grant their vote without comparing logs (section 5.4.1), so a candidate missing committed ' +
      'entries can win and later overwrite them.',
    breaks: 'leaderCompleteness',
  },
}

export function onlyBug(name: BugName): BugFlags {
  return { ...NO_BUGS, [name]: true }
}

/**
 * Counterexamples the fuzzer found and shrank, pinned so the suite proves they
 * still reproduce and the tour can replay them. Each one runs on the fuzzing
 * profile (`fuzzConfig`), so the seed also drives network and timer randomness.
 */
export const PINNED: Record<BugName, FuzzCase> = {
  // Found at seed 2829 with 31 faults, shrunk to 6.
  commitPriorTerm: {
    seed: 2829,
    bugs: onlyBug('commitPriorTerm'),
    duration: 3780,
    faults: [
      { at: 556, action: { type: 'isolateLeader', withFollowers: 2, healAfter: 390 } },
      { at: 968, action: { type: 'dropRate', value: 0.05 } },
      { at: 2250, action: { type: 'isolateLeader', withFollowers: 0, healAfter: 702 } },
      { at: 2451, action: { type: 'crash', node: 3, restartAfter: 185 } },
      { at: 2933, action: { type: 'crashLeader', restartAfter: 454 } },
      { at: 3463, action: { type: 'crashLeader', restartAfter: 133 } },
    ],
  },
  // Found at seed 338 with 83 faults, shrunk to 1.
  forgetVoteOnRestart: {
    seed: 338,
    bugs: onlyBug('forgetVoteOnRestart'),
    duration: 414,
    faults: [{ at: 384, action: { type: 'crash', node: 3, restartAfter: 5 } }],
  },
  // Found at seed 2 with 58 faults, shrunk to 1.
  skipUpToDateCheck: {
    seed: 2,
    bugs: onlyBug('skipUpToDateCheck'),
    duration: 1090,
    faults: [
      {
        at: 885,
        action: {
          type: 'partition',
          groups: [
            [1, 3, 0],
            [2, 4],
          ],
          healAfter: 177,
        },
      },
    ],
  },
}

/** Seeds the deep fuzz gate runs, and so how far `REACH.within` is measured. */
export const DEEP_SEEDS = 1000

/**
 * What a fuzz hunt reaches with each combination of extensions switched on. One table feeds both
 * the deep fuzz gate (`tests/deep.fuzz.test.ts`) and the warning in the fuzzer panel, so they
 * cannot disagree. Textbook Raft reaches every bug and has no row. A combination with no row
 * here has not been measured.
 */
export interface Reach {
  readonly extensions: readonly ExtensionName[]
  /** Bugs the fuzzer finds within DEEP_SEEDS seeds. */
  readonly within: readonly BugName[]
  /** Bugs that need more seeds, with the first seed that finds each (pinned in the unit suite). */
  readonly firstHit: Partial<Record<BugName, number>>
}

export const REACH: readonly Reach[] = [
  {
    // PreVote suppresses the failed elections that commitPriorTerm's Figure 8 schedule needs.
    extensions: ['preVote'],
    within: ['forgetVoteOnRestart', 'skipUpToDateCheck'],
    firstHit: { commitPriorTerm: 9303 },
  },
  // CheckQuorum alone leaves every first hit where textbook Raft has it.
  { extensions: ['checkQuorum'], within: BUG_NAMES, firstHit: {} },
  {
    extensions: ['preVote', 'checkQuorum'],
    within: ['forgetVoteOnRestart', 'skipUpToDateCheck'],
    firstHit: { commitPriorTerm: 1276 },
  },
  // A leader sends a lagging follower one snapshot at a time, so there is less message traffic
  // for the Figure 8 schedule to ride on than a snapshot per write would give.
  {
    extensions: ['snapshots'],
    within: ['forgetVoteOnRestart', 'skipUpToDateCheck'],
    firstHit: { commitPriorTerm: 2319 },
  },
  { extensions: ['preVote', 'checkQuorum', 'snapshots'], within: BUG_NAMES, firstHit: {} },
]

const activeNames = (extensions: ExtensionFlags | undefined): readonly ExtensionName[] =>
  EXTENSION_NAMES.filter((name) => extensions?.[name])

/** The measured row for exactly this set of extensions, or undefined for none or an unmeasured one. */
export function reachFor(
  extensions: ExtensionFlags | undefined,
  table: readonly Reach[] = REACH,
): Reach | undefined {
  const active = activeNames(extensions)
  return table.find(
    (r) => r.extensions.length === active.length && r.extensions.every((n) => active.includes(n)),
  )
}

/** The bugs that must be found within DEEP_SEEDS seeds with these extensions on. */
export function deepReachable(extensions: ExtensionFlags | undefined): readonly BugName[] | undefined {
  return activeNames(extensions).length === 0 ? BUG_NAMES : reachFor(extensions)?.within
}

export type HuntOutlook =
  | { readonly kind: 'fine' }
  /** Extensions are on and nobody has measured what a hunt reaches with this combination. */
  | { readonly kind: 'unmeasured' }
  /** The hunt may well come back clean even though the bug exists. */
  | { readonly kind: 'tooShallow'; readonly firstHit: number | null }

/**
 * Whether a hunt of `seeds` seeds for `bug` is expected to find it with these extensions on.
 * Textbook Raft is fine; extensions with no row in the table are 'unmeasured', never 'fine'.
 */
export function huntOutlook(
  extensions: ExtensionFlags | undefined,
  bug: BugName,
  seeds: number,
  table: readonly Reach[] = REACH,
): HuntOutlook {
  if (activeNames(extensions).length === 0) return { kind: 'fine' }
  const reach = reachFor(extensions, table)
  if (reach === undefined) return { kind: 'unmeasured' }
  if (reach.within.includes(bug)) return { kind: 'fine' }
  const firstHit = reach.firstHit[bug]
  if (firstHit !== undefined && seeds >= firstHit) return { kind: 'fine' }
  return { kind: 'tooShallow', firstHit: firstHit ?? null }
}
