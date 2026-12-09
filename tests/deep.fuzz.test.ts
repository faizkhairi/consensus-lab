import { describe, expect, it } from 'vitest'
import { hunt } from '../src/sim/fuzz'
import { BUG_INFO, deepReachable, onlyBug, REACH } from '../src/sim/scenarios'
import { BUG_NAMES, type BugName, NO_BUGS, NO_EXTENSIONS } from '../src/sim/types'
import { EXTENSION_SETS } from './helpers'

// The deep gate. CI runs it with a larger FUZZ_SEEDS than the unit suite's smoke test.
const SEEDS = Number(process.env.FUZZ_SEEDS ?? 1000)

describe(`deep fuzz (${SEEDS} seeds)`, () => {
  it('finds no safety violation in correct mode', () => {
    const started = performance.now()
    const result = hunt({ bugs: NO_BUGS, seeds: SEEDS })
    const seconds = (performance.now() - started) / 1000
    console.log(
      `correct mode: ${result.tried} seeds, ${result.events} events, ${seconds.toFixed(1)} s ` +
        `(${Math.round(result.events / seconds).toLocaleString('en-US')} events/s)`,
    )
    expect(result.found).toBeNull()
  })

  it.each(BUG_NAMES)('catches %s', (name) => {
    const result = hunt({ bugs: onlyBug(name), seeds: SEEDS })
    expect(result.found?.violation.invariant).toBe(BUG_INFO[name].breaks)
  })
})

describe.each(Object.entries(EXTENSION_SETS))(`deep fuzz with %s (${SEEDS} seeds)`, (label, extensions) => {
  it('finds no safety violation in correct mode', () => {
    const result = hunt({ bugs: NO_BUGS, seeds: SEEDS, extensions })
    console.log(`${label}: ${result.tried} seeds, ${result.events} events`)
    expect(result.found).toBeNull()
  })

  // A set with no measured row must fail here, not quietly run no bug hunts.
  it('has a measured row of reachable bugs', () => {
    expect(deepReachable(extensions), `no REACH row for "${label}"`).toBeDefined()
  })

  it.each(deepReachable(extensions) ?? [])('catches %s', (name) => {
    const result = hunt({ bugs: onlyBug(name), seeds: SEEDS, extensions })
    expect(result.found?.violation.invariant).toBe(BUG_INFO[name].breaks)
  })
})

// REACH says the first hit of each slower bug is at seed N. The unit suite checks seed N hits and
// seed N - 1 misses; this checks that every seed before N misses too, so N really is the first.
// Each row is its own test, so each has the full 600 s testTimeout. Measured on this machine: the
// PreVote row, 9,302 seeds, takes about 32 s, and all three rows together (about 17,000 seeds) take
// about 47 s, far under the limit, so the rows are not split further.
describe('deep fuzz: recorded first hits are first', () => {
  const rows = REACH.flatMap((row) =>
    (Object.entries(row.firstHit) as [BugName, number][]).map(
      ([bug, seed]) => [`${row.extensions.join(' and ')} ${bug} at seed ${seed}`, row, bug, seed] as const,
    ),
  )

  it.each(rows)('has nothing earlier than %s', (_label, row, bug, seed) => {
    const extensions = { ...NO_EXTENSIONS, ...Object.fromEntries(row.extensions.map((n) => [n, true])) }
    const result = hunt({ bugs: onlyBug(bug), seeds: seed - 1, extensions })
    expect(result.found).toBeNull()
  })
})
