import { describe, expect, it } from 'vitest'
import { Cluster } from '../src/sim/cluster'
import { fuzzConfig, interactiveConfig } from '../src/sim/config'
import { hunt, makeCase } from '../src/sim/fuzz'
import { NO_BUGS } from '../src/sim/types'
import { fingerprint } from './helpers'

// Fingerprints computed on main before any Raft extension existed. With every
// extension switched off, a run must stay byte-identical to textbook Raft, or
// the pinned counterexamples, the tour and old share links would drift.
const FUZZ_PROFILE: Record<number, number> = {
  1: 4147998738,
  7: 792502053,
  42: 1866483521,
  2829: 2714134746,
}
const INTERACTIVE_PROFILE: Record<number, number> = { 3: 1816614528, 12: 3692522757, 99: 293775383 }
const HUNT_50_EVENTS = 113939

function scripted(seed: number): Cluster {
  const cluster = new Cluster(interactiveConfig(seed))
  cluster.runUntil(700)
  cluster.act({ type: 'write' })
  cluster.act({ type: 'isolateLeader', withFollowers: 1, healAfter: 900 })
  cluster.act({ type: 'write' })
  cluster.runUntil(2500)
  cluster.act({ type: 'crashLeader', restartAfter: 400 })
  cluster.act({ type: 'write' })
  cluster.runUntil(5000)
  return cluster
}

describe('runs with every extension off match main', () => {
  it.each(Object.entries(FUZZ_PROFILE))('fuzzing profile, seed %s', (seed, expected) => {
    const cluster = new Cluster(fuzzConfig(Number(seed)), {
      timed: makeCase(Number(seed), NO_BUGS).faults,
    })
    cluster.runUntil(6000)
    expect(fingerprint(cluster)).toBe(expected)
  })

  it.each(Object.entries(INTERACTIVE_PROFILE))('interactive profile, seed %s', (seed, expected) => {
    expect(fingerprint(scripted(Number(seed)))).toBe(expected)
  })

  it('a 50-seed hunt processes the same number of events', () => {
    expect(hunt({ bugs: NO_BUGS, seeds: 50 }).events).toBe(HUNT_50_EVENTS)
  })
})
