import { describe, expect, it } from 'vitest'
import { PINNED } from '../src/sim/scenarios'
import {
  createCluster,
  decodeRun,
  encodeRun,
  isAction,
  MAX_SHARED_TIME,
  type Session,
  sessionConfig,
} from '../src/sim/session'
import { NO_BUGS, NO_EXTENSIONS } from '../src/sim/types'
import { interactiveSession, replaySession } from '../src/ui/tour'

const pinned = PINNED.commitPriorTerm
const session: Session = {
  seed: pinned.seed,
  mode: 'fuzz',
  bugs: pinned.bugs,
  timed: pinned.faults,
  recorded: [{ afterEvents: 12, at: 150.5, action: { type: 'write', target: 2 } }],
}

const encodeJson = (value: unknown) =>
  btoa(JSON.stringify(value)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')

describe('session', () => {
  it('picks the timing profile from the mode', () => {
    expect(sessionConfig(session).workload).not.toBeNull()
    expect(sessionConfig({ ...session, mode: 'interactive' }).workload).toBeNull()
    const cluster = createCluster(session, { recordTrace: false })
    cluster.runUntil(pinned.duration)
    expect(cluster.violation?.invariant).toBe('leaderCompleteness')
  })

  it('round-trips a run through a URL-safe string', () => {
    const encoded = encodeRun({ session, time: 1234.4 })
    expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(decodeRun(encoded)).toEqual({ session, time: 1234 })
    const plain = { ...session, bugs: NO_BUGS, timed: [], recorded: [] }
    expect(decodeRun(encodeRun({ session: plain, time: 0 }))?.session).toEqual(plain)
  })

  it('rejects malformed or hostile payloads instead of trusting them', () => {
    const valid = { v: 1, s: 1, m: 'interactive', b: [], ta: [], ra: [], t: 0 }
    expect(decodeRun(encodeJson(valid))).not.toBeNull()
    const bad: unknown[] = [
      null,
      [],
      { ...valid, v: 2 },
      { ...valid, s: -1 },
      { ...valid, s: 1.5 },
      { ...valid, m: 'chaos' },
      { ...valid, t: -5 },
      { ...valid, t: 'soon' },
      { ...valid, b: ['rmRf'] },
      { ...valid, b: 'commitPriorTerm' },
      { ...valid, ta: [{ at: 1, action: { type: 'crash', node: 9 } }] },
      { ...valid, ta: [{ at: -1, action: { type: 'heal' } }] },
      { ...valid, ta: {} },
      { ...valid, ra: [{ afterEvents: 1.5, at: 0, action: { type: 'heal' } }] },
      { ...valid, ra: [{ afterEvents: 1, at: 0, action: { type: 'dropRate', value: 2 } }] },
      { ...valid, ra: 'x' },
    ]
    for (const payload of bad) expect(decodeRun(encodeJson(payload))).toBeNull()
    expect(decodeRun('%%%not base64%%%')).toBeNull()
    expect(decodeRun(btoa('{not json'))).toBeNull()
  })

  it('carries switched-on extensions in an x list that old links lack', () => {
    const preVote = { ...NO_EXTENSIONS, preVote: true }
    const withExt: Session = { ...session, extensions: preVote }
    const decoded = decodeRun(encodeRun({ session: withExt, time: 10 }))
    expect(decoded?.session).toEqual(withExt)
    expect(sessionConfig(withExt).raft.preVote).toBe(true)
    expect(sessionConfig(session).raft).not.toHaveProperty('preVote')

    // A textbook run encodes exactly as before, so links made before extensions keep working.
    const old = { v: 1, s: 1, m: 'interactive', b: [], ta: [], ra: [], t: 0 }
    expect(encodeRun({ session: { ...session, extensions: NO_EXTENSIONS }, time: 0 })).toBe(
      encodeRun({ session, time: 0 }),
    )
    expect(decodeRun(encodeJson(old))?.session).not.toHaveProperty('extensions')
    expect(decodeRun(encodeJson({ ...old, x: [] }))?.session).not.toHaveProperty('extensions')
    expect(decodeRun(encodeJson({ ...old, x: ['preVote'] }))?.session.extensions).toEqual(preVote)
    const both = { ...NO_EXTENSIONS, preVote: true, checkQuorum: true }
    expect(decodeRun(encodeJson({ ...old, x: ['checkQuorum', 'preVote'] }))?.session.extensions).toEqual(both)
    const all = { preVote: true, checkQuorum: true, snapshots: true }
    expect(
      decodeRun(encodeJson({ ...old, x: ['snapshots', 'checkQuorum', 'preVote'] }))?.session.extensions,
    ).toEqual(all)
    expect(sessionConfig({ ...session, extensions: all }).raft).toMatchObject({
      snapshots: true,
      snapshotThreshold: 3,
    })
    expect(
      decodeRun(encodeRun({ session: { ...session, extensions: both }, time: 0 }))?.session.extensions,
    ).toEqual(both)
    for (const x of [['leaseRead'], 'preVote', [1], {}, null])
      expect(decodeRun(encodeJson({ ...old, x }))).toBeNull()
  })

  it('keeps extensions when a fuzz case or seed is opened in the player', () => {
    const preVote = { ...NO_EXTENSIONS, preVote: true }
    expect(interactiveSession(3)).not.toHaveProperty('extensions')
    expect(interactiveSession(3, NO_EXTENSIONS)).not.toHaveProperty('extensions')
    expect(interactiveSession(3, preVote).extensions).toEqual(preVote)
    const fuzzCase = { seed: 4, bugs: NO_BUGS, faults: [], duration: 100 }
    expect(replaySession(fuzzCase)).not.toHaveProperty('extensions')
    expect(replaySession({ ...fuzzCase, extensions: preVote }).extensions).toEqual(preVote)
  })

  it('refuses a link past the replay limit, which would freeze the page', () => {
    const valid = { v: 1, s: 1, m: 'interactive', b: [], ta: [], ra: [] }
    expect(decodeRun(encodeJson({ ...valid, t: MAX_SHARED_TIME }))?.time).toBe(MAX_SHARED_TIME)
    expect(decodeRun(encodeJson({ ...valid, t: MAX_SHARED_TIME + 1 }))).toBeNull()
    expect(decodeRun(encodeJson({ ...valid, t: 1e12 }))).toBeNull()
  })

  it('validates every action shape', () => {
    const good = [
      { type: 'crash', node: 0, restartAfter: 10 },
      { type: 'crash', node: 4 },
      { type: 'restart', node: 1 },
      { type: 'crashLeader' },
      { type: 'partition', groups: [[0, 1], [2]], healAfter: 5 },
      { type: 'isolateLeader', withFollowers: 1 },
      { type: 'heal' },
      { type: 'write' },
      { type: 'write', target: 3 },
      { type: 'dropRate', value: 0.3 },
      { type: 'bugs', bugs: NO_BUGS },
    ]
    for (const action of good) expect(isAction(action)).toBe(true)
    const bad = [
      'crash',
      { type: 'explode' },
      { type: 'crash', node: 5 },
      { type: 'crash', node: 0, restartAfter: -1 },
      { type: 'restart' },
      { type: 'crashLeader', restartAfter: Number.NaN },
      { type: 'partition', groups: [[7]] },
      { type: 'partition', groups: 'all' },
      { type: 'isolateLeader', withFollowers: -1 },
      { type: 'write', target: 'leader' },
      { type: 'dropRate', value: -0.1 },
      { type: 'bugs', bugs: { commitPriorTerm: true } },
      { type: 'bugs', bugs: null },
    ]
    for (const action of bad) expect(isAction(action)).toBe(false)
  })
})
