import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { type ExtensionFlags, NO_EXTENSIONS } from '../src/sim/types'
import { SimController } from '../src/ui/controller'
import { enterStep, interactiveSession, TEXTBOOK_NOTE, TOUR, TOUR_NOTE, TOUR_SEED } from '../src/ui/tour'

/** Walk the tour headlessly and report how each step ended. */
function walk() {
  const ctl = new SimController(interactiveSession(TOUR_SEED))
  const steps = TOUR.map((step) => {
    step.enter(ctl)
    const stop = step.panel === 'fuzz' ? 'none' : ctl.runHeadless(10_000)
    const candidacies = ctl.cluster.trace.filter((t) => t.kind === 'candidate').length
    return { title: step.title, stop, candidacies }
  })
  return { ctl, steps }
}

describe('guided tour', () => {
  it('reaches the end of every step: conditions in the correct runs, violations in the buggy ones', () => {
    const { steps } = walk()
    expect(steps.map((s) => s.stop)).toEqual([
      'condition',
      'condition',
      'condition',
      'condition',
      'condition',
      'condition',
      'violation',
      'violation',
      'none',
    ])
  })

  it('tells the partition story: the cut-off writes are discarded, the majority writes survive', () => {
    const ctl = new SimController(interactiveSession(TOUR_SEED))
    for (const step of TOUR.slice(0, 6)) {
      step.enter(ctl)
      ctl.runHeadless(10_000)
    }
    const cmds = ctl.cluster.nodes.map((n) => n.entries.map((e) => e.cmd).join(' '))
    expect(new Set(cmds).size).toBe(1)
    expect(cmds[0]).toContain('w6')
    expect(cmds[0]).toContain('w7')
    expect(cmds[0]).not.toContain('w4')
    expect(cmds[0]).not.toContain('w5')
    expect(ctl.cluster.violation).toBeNull()
  })

  it('starts with a single candidate winning the first election', () => {
    const { steps } = walk()
    expect(steps[0]?.candidacies).toBe(1)
  })
})

describe('guided tour with extensions on', () => {
  const titlesThatDrop = (extensions?: ExtensionFlags) =>
    TOUR.filter((step) => enterStep(new SimController(interactiveSession(TOUR_SEED, extensions)), step)).map(
      (step) => step.title,
    )

  it('reports a dropped extension for the steps that load a textbook run, and only for them', () => {
    expect(titlesThatDrop({ ...NO_EXTENSIONS, preVote: true })).toEqual([
      'Leader election',
      'A subtle bug: Figure 8',
      'One crash, two leaders',
    ])
  })

  it('reports nothing when no extension is on, so the note is not shown for nothing', () => {
    expect(titlesThatDrop()).toEqual([])
  })

  it('keeps the note out of the step text and words it as a statement about replaying', () => {
    for (const step of TOUR) {
      expect(step.body).not.toContain(TEXTBOOK_NOTE)
      expect(step.body).not.toContain(TOUR_NOTE)
    }
    expect(TOUR_NOTE).toBe(
      'This step loads a textbook run and switches the Raft extensions off. Switch them on again in Controls afterwards.',
    )
    expect(TEXTBOOK_NOTE).toBe(
      'Replaying loads a textbook run and switches the Raft extensions off. Switch them on again in Controls afterwards.',
    )
  })

  // A source lint, not a StrictMode render test: there is no DOM environment here to render the
  // component in. main.tsx renders in StrictMode, which calls a state updater twice in development,
  // so a step entered inside one would run twice. It is entered first and only its result stored.
  // The scan takes the whole text of each call by matching parentheses, so a wrapped or
  // block-bodied updater is caught as well as a one-line one.
  const callArguments = (source: string, fn: string): string[] => {
    const found: string[] = []
    for (let at = source.indexOf(`${fn}(`); at !== -1; at = source.indexOf(`${fn}(`, at + 1)) {
      let depth = 0
      for (let i = at + fn.length; i < source.length; i++) {
        if (source[i] === '(') depth++
        if (source[i] === ')' && --depth === 0) {
          found.push(source.slice(at, i + 1))
          break
        }
      }
    }
    return found
  }
  const entersInsideUpdater = (source: string) =>
    // An updater is the function form; a plain value such as `setDropped({ 0: enterStep(...) })` is fine.
    callArguments(source, 'setDropped').some((call) => call.includes('=>') && call.includes('enterStep'))

  it('enters a step outside the state updater that records it', () => {
    const source = readFileSync(new URL('../src/ui/TourBar.tsx', import.meta.url), 'utf8')
    expect(callArguments(source, 'setDropped').length).toBeGreaterThanOrEqual(3)
    expect(source).toContain('enterStep(')
    expect(entersInsideUpdater(source)).toBe(false)
  })

  it('sees a step entered inside an updater, however the updater is written', () => {
    const oneLine = 'setDropped((d) => ({ ...d, [target]: enterStep(ctl, nextStep) }))'
    const block = `setDropped((d: Record<number, boolean>): Record<number, boolean> => {
      const did = enterStep(
        ctl,
        nextStep,
      )
      return { ...d, [target]: did }
    })`
    const outside = 'const did = enterStep(ctl, nextStep)\n setDropped((d) => ({ ...d, [target]: did }))'
    expect(entersInsideUpdater(oneLine)).toBe(true)
    expect(entersInsideUpdater(block)).toBe(true)
    expect(entersInsideUpdater(outside)).toBe(false)
  })
})
