import { describe, expect, it } from 'vitest'
import { Cluster } from '../src/sim/cluster'
import { caseConfig, DEFAULT_FUZZ_DURATION, hunt, makeCase, runCase, shrink } from '../src/sim/fuzz'
import { BUG_INFO, huntOutlook, onlyBug, PINNED, REACH, reachFor } from '../src/sim/scenarios'
import {
  BUG_NAMES,
  type BugName,
  EXTENSION_NAMES,
  type ExtensionFlags,
  NO_BUGS,
  NO_EXTENSIONS,
} from '../src/sim/types'
import { EXTENSION_SETS, fingerprint } from './helpers'

// Hunts take about a second each, and five or more under coverage instrumentation
// while the other test files compete for the CPU.
// The 300-seed correct-mode hunt has the same median runtime (about 1.0 s, 6 runs each, no
// coverage) on main and on this branch, so the budget covers instrumentation, not a regression.
const SLOW = 30_000

describe('fuzz: correct mode', () => {
  // The same harness as the deep `npm run fuzz` gate, at a depth that fits the unit suite.
  it('finds no violation in 300 seeds', { timeout: SLOW }, () => {
    const result = hunt({ bugs: NO_BUGS, seeds: 300 })
    expect(result.found).toBeNull()
    expect(result.tried).toBe(300)
    expect(result.events).toBeGreaterThan(300 * 1000)
  })

  it('builds the same fault schedule for the same seed', () => {
    expect(makeCase(12, NO_BUGS)).toEqual(makeCase(12, NO_BUGS))
    expect(makeCase(12, NO_BUGS).faults).not.toEqual(makeCase(13, NO_BUGS).faults)
  })
})

// Seed budgets are several times the first hit today, so they catch a regression
// in the fuzzer's reach without pinning exact seeds.
const BUDGET = { commitPriorTerm: 600, forgetVoteOnRestart: 600, skipUpToDateCheck: 50 } as const

describe.each(BUG_NAMES)('fuzz: %s', (name) => {
  const bugs = onlyBug(name)
  const expected = BUG_INFO[name].breaks

  it(`is caught within ${BUDGET[name]} seeds and shrinks to a smaller schedule that still fails`, {
    timeout: SLOW,
  }, () => {
    const { found } = hunt({ bugs, seeds: BUDGET[name] })
    expect(found).not.toBeNull()
    if (!found) return
    expect(found.violation.invariant).toBe(expected)

    const { shrunk, runs } = shrink(found)
    expect(runs).toBeGreaterThan(0)
    expect(shrunk.violation.invariant).toBe(expected)
    expect(shrunk.fuzzCase.faults.length).toBeLessThan(found.fuzzCase.faults.length)
    expect(shrunk.fuzzCase.duration).toBe(Math.ceil(shrunk.violation.time) + 1)
    // The shrunk case is itself a deterministic reproduction.
    expect(runCase(shrunk.fuzzCase).violation).toEqual(shrunk.violation)
  })

  it('pinned counterexample still fails, and passes with the bug switched off', () => {
    const pinned = PINNED[name]
    expect(runCase(pinned).violation?.invariant).toBe(expected)
    const control = runCase({ ...pinned, bugs: NO_BUGS, duration: pinned.duration + 3000 })
    expect(control.violation).toBeNull()
  })
})

describe('shrink', () => {
  it('respects its run budget', () => {
    const { found } = hunt({ bugs: onlyBug('commitPriorTerm'), seeds: BUDGET.commitPriorTerm })
    if (!found) throw new Error('expected a counterexample')
    const { shrunk, runs } = shrink(found, 3)
    expect(runs).toBeLessThanOrEqual(4) // three candidates plus the final duration trim
    expect(shrunk.violation.invariant).toBe(found.violation.invariant)
  })
})

describe('fuzz: extensions in a case', () => {
  const preVote = EXTENSION_SETS.PreVote

  it('leaves the fault schedule alone and records only switched-on extensions', () => {
    const plain = makeCase(12, NO_BUGS)
    expect(makeCase(12, NO_BUGS, DEFAULT_FUZZ_DURATION, NO_EXTENSIONS)).toEqual(plain)
    expect(plain).not.toHaveProperty('extensions')
    const withPreVote = makeCase(12, NO_BUGS, DEFAULT_FUZZ_DURATION, preVote)
    expect(withPreVote.faults).toEqual(plain.faults)
    expect(withPreVote.extensions).toEqual(preVote)
  })

  it('changes the run it replays', () => {
    const plain = runCase(makeCase(12, NO_BUGS))
    const withPreVote = runCase(makeCase(12, NO_BUGS, DEFAULT_FUZZ_DURATION, preVote))
    expect(withPreVote.events).not.toBe(plain.events)
  })
})

// Per extension set: seed budgets for the bugs the unit suite hunts (several times the
// first hit), and pinned seeds for the bugs whose first hit is too deep for it.
// PreVote suppresses most failed elections, and the Figure 8 schedule behind
// commitPriorTerm needs a run of them, so its first hit moves from seed 77 to 9303
// (1276 with CheckQuorum as well). CheckQuorum alone leaves every first hit in place.
// Snapshots alone move commitPriorTerm from 77 to 2319 and forgetVoteOnRestart from 213 to
// 198; with all three on, commitPriorTerm is found at 569.
interface ExtensionFuzz {
  readonly budget: Partial<Record<BugName, number>>
  readonly pinned: Partial<Record<BugName, number>>
}
// The pinned seeds come from the REACH table, which the deep gate and the fuzzer panel read too.
const firstHits = (name: string) => reachFor(EXTENSION_SETS[name])?.firstHit ?? {}
const EXTENSION_FUZZ: Record<string, ExtensionFuzz> = {
  PreVote: { budget: { forgetVoteOnRestart: 600, skipUpToDateCheck: 50 }, pinned: firstHits('PreVote') },
  CheckQuorum: { budget: BUDGET, pinned: firstHits('CheckQuorum') },
  'PreVote and CheckQuorum': {
    budget: { forgetVoteOnRestart: 600, skipUpToDateCheck: 50 },
    pinned: firstHits('PreVote and CheckQuorum'),
  },
  Snapshots: {
    budget: { forgetVoteOnRestart: 600, skipUpToDateCheck: 50 },
    pinned: firstHits('Snapshots'),
  },
  'All three': {
    budget: { commitPriorTerm: 1000, forgetVoteOnRestart: 600, skipUpToDateCheck: 50 },
    pinned: {},
  },
}

describe.each(Object.entries(EXTENSION_SETS))('fuzz: with %s', (label, extensions) => {
  const plan = EXTENSION_FUZZ[label] as ExtensionFuzz

  it('covers every bug, by budget or by a pinned seed', () => {
    for (const name of BUG_NAMES) expect(plan.budget[name] ?? plan.pinned[name]).toBeDefined()
  })

  it('finds no violation in 300 seeds', { timeout: SLOW }, () => {
    const result = hunt({ bugs: NO_BUGS, seeds: 300, extensions })
    expect(result.found).toBeNull()
    expect(result.tried).toBe(300)
  })

  it.each(Object.entries(plan.budget))(
    'catches %s within %i seeds, and shrinks with the extensions kept',
    (name, budget) => {
      const bug = name as BugName
      const { found } = hunt({ bugs: onlyBug(bug), seeds: budget, extensions })
      expect(found?.violation.invariant).toBe(BUG_INFO[bug].breaks)
      if (!found) return
      // A short shrink is enough to show the extensions survive it; the full shrink is covered above.
      const { shrunk } = shrink(found, 40)
      expect(shrunk.fuzzCase.extensions).toEqual(extensions)
      expect(runCase(shrunk.fuzzCase).violation).toEqual(shrunk.violation)
    },
    SLOW,
  )

  it.each(Object.entries(plan.pinned))('catches %s at pinned seed %i', (name, seed) => {
    const bug = name as BugName
    const fuzzCase = makeCase(seed, onlyBug(bug), DEFAULT_FUZZ_DURATION, extensions)
    expect(runCase(fuzzCase).violation?.invariant).toBe(BUG_INFO[bug].breaks)
    expect(runCase({ ...fuzzCase, bugs: NO_BUGS }).violation).toBeNull()
  })
})

describe('fuzz: what each hunt can be expected to reach', () => {
  const preVote = EXTENSION_SETS.PreVote

  it('warns that a 5,000 seed commitPriorTerm hunt with PreVote is too shallow, and not a deeper one', () => {
    expect(huntOutlook(preVote, 'commitPriorTerm', 5000)).toEqual({ kind: 'tooShallow', firstHit: 9303 })
    expect(huntOutlook(preVote, 'commitPriorTerm', 9302)).toEqual({ kind: 'tooShallow', firstHit: 9303 })
    expect(huntOutlook(preVote, 'commitPriorTerm', 9303)).toEqual({ kind: 'fine' })
    expect(huntOutlook(preVote, 'commitPriorTerm', 20000)).toEqual({ kind: 'fine' })
  })

  it('has nothing to say about bugs PreVote leaves reachable or textbook Raft, and calls an unmeasured set unmeasured', () => {
    expect(huntOutlook(preVote, 'forgetVoteOnRestart', 1000)).toEqual({ kind: 'fine' })
    expect(huntOutlook(preVote, 'skipUpToDateCheck', 1000)).toEqual({ kind: 'fine' })
    expect(huntOutlook(undefined, 'commitPriorTerm', 1000)).toEqual({ kind: 'fine' })
    expect(huntOutlook(NO_EXTENSIONS, 'commitPriorTerm', 1000)).toEqual({ kind: 'fine' })
    // The same flags against a table that has no PreVote row are an unmeasured set, not a fine one.
    expect(huntOutlook(preVote, 'forgetVoteOnRestart', 1000, [])).toEqual({ kind: 'unmeasured' })
    expect(huntOutlook(preVote, 'commitPriorTerm', 20000, [])).toEqual({ kind: 'unmeasured' })
  })

  // Every combination of extensions the UI can produce, as flags.
  const nonEmptySubsets: ExtensionFlags[] = Array.from(
    { length: 2 ** EXTENSION_NAMES.length - 1 },
    (_, i) => ({
      ...NO_EXTENSIONS,
      ...Object.fromEntries(EXTENSION_NAMES.map((name, bit) => [name, ((i + 1) >> bit) % 2 === 1])),
    }),
  )

  it('gives every non-empty combination of extensions a measured row or an unmeasured outlook', () => {
    expect(nonEmptySubsets).toHaveLength(2 ** EXTENSION_NAMES.length - 1)
    for (const flags of nonEmptySubsets) {
      for (const bug of BUG_NAMES) {
        const outlook = huntOutlook(flags, bug, 1000)
        if (reachFor(flags) === undefined) expect(outlook).toEqual({ kind: 'unmeasured' })
        else expect(outlook.kind).not.toBe('unmeasured')
      }
    }
  })

  it('calls every combination unmeasured when the table has no row for it, whatever the bug and depth', () => {
    for (const flags of nonEmptySubsets) {
      for (const bug of BUG_NAMES) {
        expect(huntOutlook(flags, bug, 100_000, [])).toEqual({ kind: 'unmeasured' })
      }
    }
    expect(huntOutlook(NO_EXTENSIONS, 'commitPriorTerm', 1000, [])).toEqual({ kind: 'fine' })
  })

  it('calls the pairs of extensions without a measured row unmeasured, whatever the bug', () => {
    const unmeasured = [
      { ...NO_EXTENSIONS, preVote: true, snapshots: true },
      { ...NO_EXTENSIONS, checkQuorum: true, snapshots: true },
    ]
    for (const flags of unmeasured) {
      expect(reachFor(flags)).toBeUndefined()
      for (const bug of BUG_NAMES) expect(huntOutlook(flags, bug, 20000)).toEqual({ kind: 'unmeasured' })
    }
  })

  it('has every recorded first hit find its bug at that seed and miss it at the seed just before, and are not also in the within list', () => {
    for (const row of REACH) {
      const extensions = Object.fromEntries(row.extensions.map((n) => [n, true]))
      const flags = { ...NO_EXTENSIONS, ...extensions }
      for (const [bug, seed] of Object.entries(row.firstHit) as [BugName, number][]) {
        const fuzzCase = makeCase(seed, onlyBug(bug), DEFAULT_FUZZ_DURATION, flags)
        expect(runCase(fuzzCase).violation?.invariant).toBe(BUG_INFO[bug].breaks)
        const before = makeCase(seed - 1, onlyBug(bug), DEFAULT_FUZZ_DURATION, flags)
        expect(runCase(before).violation).toBeNull()
        expect(row.within).not.toContain(bug)
      }
    }
  })
})

// The numbers quoted in docs/DESIGN.md for CheckQuorum. Hunts count seeds from 1, so the first
// failing seed is exactly where `hunt` stops.
describe('fuzz: the CheckQuorum figures in DESIGN.md', () => {
  const firstSeed = (bug: BugName, extensions: ExtensionFlags) => {
    const result = hunt({ bugs: onlyBug(bug), seeds: 400, extensions })
    return result.found?.fuzzCase.seed
  }

  it('leaves the first failing seed of every bug as it is in textbook Raft: 77, 213 and 1', {
    timeout: SLOW,
  }, () => {
    const quorum = EXTENSION_SETS.CheckQuorum as ExtensionFlags
    expect(firstSeed('commitPriorTerm', quorum)).toBe(77)
    expect(firstSeed('forgetVoteOnRestart', quorum)).toBe(213)
    expect(firstSeed('skipUpToDateCheck', quorum)).toBe(1)
    expect(firstSeed('commitPriorTerm', NO_EXTENSIONS)).toBe(77)
  })

  it('with PreVote as well, first fails forgetVoteOnRestart at 164 and skipUpToDateCheck at 1', {
    timeout: SLOW,
  }, () => {
    const both = EXTENSION_SETS['PreVote and CheckQuorum'] as ExtensionFlags
    expect(firstSeed('forgetVoteOnRestart', both)).toBe(164)
    expect(firstSeed('skipUpToDateCheck', both)).toBe(1)
  })

  it(
    'changes about half of the first 300 correct-mode runs: 158 of them',
    () => {
      const quorum = EXTENSION_SETS.CheckQuorum as ExtensionFlags
      const print = (seed: number, extensions?: ExtensionFlags) => {
        const fuzzCase = makeCase(seed, NO_BUGS, DEFAULT_FUZZ_DURATION, extensions)
        const cluster = new Cluster(caseConfig(fuzzCase), { timed: fuzzCase.faults, recordTrace: false })
        cluster.runUntil(fuzzCase.duration)
        return fingerprint(cluster)
      }
      let changed = 0
      for (let seed = 1; seed <= 300; seed++) if (print(seed) !== print(seed, quorum)) changed++
      expect(changed).toBe(158)
    },
    SLOW,
  )
})
