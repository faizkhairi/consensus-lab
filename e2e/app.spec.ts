import AxeBuilder from '@axe-core/playwright'
import { test as base, expect, type Page } from '@playwright/test'
import { PINNED } from '../src/sim/scenarios'
import { encodeRun } from '../src/sim/session'
import { BUG_NAMES } from '../src/sim/types'
import { replaySession } from '../src/ui/tour'

const invariant = (page: Page, title: string) => page.getByRole('listitem').filter({ hasText: title })

// Every test fails if the page logs an error or throws.
const test = base.extend<{ errors: string[] }>({
  errors: [
    async ({ page }, use) => {
      const errors: string[] = []
      page.on('pageerror', (error) => errors.push(error.message))
      page.on('console', (message) => {
        if (message.type() === 'error') errors.push(message.text())
      })
      await use(errors)
      expect(errors).toEqual([])
    },
    { auto: true },
  ],
})

test('elects a leader on the landing page', async ({ page }) => {
  await page.goto('./')
  await expect(page).toHaveTitle(/consensus-lab/)
  await expect(page.getByRole('img', { name: /is leader of term \d+/ })).toBeVisible({ timeout: 10_000 })
  await expect(invariant(page, 'Election Safety')).toContainText('Holds')
})

test('arrow keys and the Back button step one event at a time', async ({ page }) => {
  await page.goto('./')
  await expect(page.getByRole('img', { name: /Cluster of 5 servers/ })).toBeVisible()
  const eventNumber = async () =>
    Number((await page.getByText(/^event #\d+$/).textContent())?.replace('event #', ''))
  // The first step also pauses the autoplaying run.
  await page.keyboard.press('ArrowRight')
  await expect(page.getByRole('button', { name: 'Play', exact: true })).toBeVisible()
  const start = await eventNumber()
  await page.keyboard.press('ArrowRight')
  await page.keyboard.press('ArrowRight')
  await expect(page.getByText(`event #${start + 2}`, { exact: true })).toBeVisible()
  await page.keyboard.press('ArrowLeft')
  await expect(page.getByText(`event #${start + 1}`, { exact: true })).toBeVisible()
  await page.getByRole('button', { name: 'Back' }).click()
  await expect(page.getByText(`event #${start}`, { exact: true })).toBeVisible()
})

test('a shared link replays the exact run, including its violation', async ({ page }) => {
  const fuzzCase = PINNED.skipUpToDateCheck
  const hash = encodeRun({ session: replaySession(fuzzCase), time: fuzzCase.duration })
  await page.goto(`./#run=${hash}`)
  await expect(invariant(page, 'Leader Completeness')).toContainText('Violated')
  await expect(invariant(page, 'Election Safety')).toContainText('Holds')
  // The cluster card itself announces the violation, where the eye already is.
  await expect(page.getByRole('region', { name: 'Cluster' })).toContainText(
    /Leader Completeness violated at t = \d+ ms/,
  )
})

const serious = (results: { violations: { id: string; impact?: string | null }[] }) =>
  results.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical').map((v) => v.id)

test('PreVote switches on from Controls and reaches the fuzzer', async ({ page }) => {
  await page.goto('./')
  const cluster = page.getByRole('region', { name: 'Cluster' })
  const toggle = page.getByRole('switch', { name: 'PreVote' })
  await expect(toggle).toHaveAttribute('aria-checked', 'false')
  await expect(toggle).toHaveAccessibleDescription(
    /rejoining after a partition cannot depose a healthy leader/,
  )
  await expect(
    page.getByText('Switching one restarts this seed from t = 0 and clears your recorded actions.'),
  ).toBeVisible()
  await expect(cluster.getByText('Pre-vote granted')).toHaveCount(0)
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-checked', 'true')
  await expect(cluster.getByText('Pre-vote granted')).toBeVisible()
  await expect(page.getByRole('img', { name: /is leader of term \d+/ })).toBeVisible({ timeout: 10_000 })

  await page.getByRole('tab', { name: 'Fuzzer' }).click()
  await expect(
    page.getByText('Hunts with the Raft extensions switched on in Controls: PreVote.'),
  ).toBeVisible()
})

test('CheckQuorum switches on from Controls and reaches the fuzzer', async ({ page }) => {
  await page.goto('./')
  const toggle = page.getByRole('switch', { name: 'CheckQuorum' })
  await expect(toggle).toHaveAttribute('aria-checked', 'false')
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-checked', 'true')
  await expect(page.getByRole('img', { name: /is leader of term \d+/ })).toBeVisible({ timeout: 10_000 })

  await page.getByRole('tab', { name: 'Fuzzer' }).click()
  await expect(
    page.getByText('Hunts with the Raft extensions switched on in Controls: CheckQuorum.'),
  ).toBeVisible()
})

test('Log compaction switches on from Controls and reaches the fuzzer', async ({ page }) => {
  await page.goto('./')
  const cluster = page.getByRole('region', { name: 'Cluster' })
  const toggle = page.getByRole('switch', { name: 'Log compaction' })
  await expect(toggle).toHaveAttribute('aria-checked', 'false')
  await expect(cluster.getByText('InstallSnapshot')).toHaveCount(0)
  await toggle.click()
  await expect(toggle).toHaveAttribute('aria-checked', 'true')
  await expect(cluster.getByText('InstallSnapshot')).toBeVisible()

  await page.getByRole('tab', { name: 'Fuzzer' }).click()
  await expect(
    page.getByText('Hunts with the Raft extensions switched on in Controls: Log compaction.'),
  ).toBeVisible()
})

const allSwitches = ['PreVote', 'CheckQuorum', 'Log compaction'] as const

test('all three extensions survive a share link', async ({ page }) => {
  await page.goto('./')
  for (const name of allSwitches) await page.getByRole('switch', { name }).click()
  // Switching restarts the run: share the one that has a leader, not the half-built restart.
  await expect(page.getByRole('img', { name: /is leader of term \d+/ })).toBeVisible({ timeout: 10_000 })
  await page.getByRole('button', { name: 'Share link' }).click()
  await expect(page).toHaveURL(/#run=/)
  const link = page.url()
  await page.goto('about:blank')
  await page.goto(link)
  for (const name of allSwitches) {
    await expect(page.getByRole('switch', { name })).toHaveAttribute('aria-checked', 'true')
  }
})

test('the extension switches have no serious or critical accessibility violations', async ({ page }) => {
  await page.goto('./')
  for (const name of allSwitches) await page.getByRole('switch', { name }).click()
  // Audit the settled page, not the moment of the restart.
  await expect(page.getByRole('img', { name: /is leader of term \d+/ })).toBeVisible({ timeout: 10_000 })
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
    .analyze()
  expect(serious(results)).toEqual([])
})

test('the fuzzer says when PreVote makes the chosen bug too rare for the hunt', async ({ page }) => {
  // A 1000 seed hunt in the browser takes up to half a minute when every worker is busy.
  test.slow()
  await page.goto('./')
  await page.getByRole('switch', { name: 'PreVote' }).click()
  await page.getByRole('tab', { name: 'Fuzzer' }).click()
  const notice = page.getByRole('note').filter({ hasText: 'rarely found' })
  await expect(notice).toContainText('its first hit is at seed 9,303')
  await expect(notice).toContainText('Hunt 20,000 seeds to reach it')

  await page.getByLabel('Seeds').selectOption('20000')
  await expect(notice).toHaveCount(0)
  await page.getByLabel('Seeds').selectOption('1000')
  await expect(notice).toBeVisible()
  await page.getByRole('button', { name: 'Hunt' }).click()
  await expect(page.getByText('No violation in 1000 seeds.')).toBeVisible({ timeout: 60_000 })
  await expect(page.getByText('This does not show the bug is absent.')).toBeVisible()
  // The same sentence once: the live note steps aside for the one that belongs to the finished hunt.
  await expect(page.getByText('is rarely found')).toHaveCount(1)
  // Changing a picker after the hunt brings the live note back for the new choice.
  await page.getByLabel('Seeds').selectOption('5000')
  await expect(notice).toBeVisible()
  await page.getByLabel('Seeds').selectOption('1000')
  // Back to the hunt that ran: its sentence is under the result again, so the live note is gone.
  await expect(notice).toHaveCount(0)
  await expect(page.getByText('is rarely found')).toHaveCount(1)

  await page.getByLabel('Bug to hunt').selectOption('skipUpToDateCheck')
  await expect(page.getByRole('note').filter({ hasText: 'rarely found' })).toHaveCount(0)
})

test('the fuzzer says when the reach of the chosen extensions is not measured', async ({ page }) => {
  await page.goto('./')
  await page.getByRole('switch', { name: 'PreVote' }).click()
  await page.getByRole('switch', { name: 'Log compaction' }).click()
  await page.getByRole('tab', { name: 'Fuzzer' }).click()
  await expect(page.getByRole('note').filter({ hasText: 'Nobody has measured' })).toContainText(
    'proves little',
  )
})

test('a pinned bug replay says it loads a textbook run, and only when an extension is on', async ({
  page,
}) => {
  const note = page.getByText(
    'Replaying loads a textbook run and switches the Raft extensions off. Switch them on again in Controls afterwards.',
  )
  await page.goto('./')
  const replay = page.getByRole('button', { name: 'Replay a pinned counterexample' })
  await page.getByRole('button', { name: 'Inject a bug' }).click()
  // The Bugs tab is up before the note is counted, so a missing note is not just a slow render.
  await expect(replay.first()).toBeVisible()
  await expect(note).toHaveCount(0)

  await page.getByRole('tab', { name: 'Controls' }).click()
  const toggles = [
    page.getByRole('switch', { name: 'PreVote' }),
    page.getByRole('switch', { name: 'Log compaction' }),
  ]
  for (const toggle of toggles) {
    await toggle.click()
    await expect(toggle).toHaveAttribute('aria-checked', 'true')
  }
  await page.getByRole('button', { name: 'Inject a bug' }).click()
  await expect(note).toBeVisible()
  await expect(replay).toHaveCount(BUG_NAMES.length)
  for (const button of await replay.all()) {
    await expect(button).toHaveAccessibleDescription(/switches the Raft extensions off/)
  }

  // A live bug switch keeps the extensions, so the note must not claim the whole panel is textbook.
  await page.getByRole('switch', { name: 'Commit entries from earlier terms' }).click()
  await page.getByRole('tab', { name: 'Controls' }).click()
  for (const toggle of toggles) await expect(toggle).toHaveAttribute('aria-checked', 'true')

  await page.getByRole('tab', { name: 'Bugs' }).click()
  await replay.first().click()
  await page.getByRole('tab', { name: 'Controls' }).click()
  for (const toggle of toggles) await expect(toggle).toHaveAttribute('aria-checked', 'false')
  await page.getByRole('tab', { name: 'Bugs' }).click()
  await expect(replay.first()).toBeVisible()
  await expect(note).toHaveCount(0)
})

test('the tour says it switched extensions off only on the steps that do', async ({ page }) => {
  const note =
    'This step loads a textbook run and switches the Raft extensions off. Switch them on again in Controls afterwards.'
  await page.goto('./')
  await page.getByRole('switch', { name: 'PreVote' }).click()
  await page.getByRole('button', { name: 'Take the tour' }).click()
  const tour = page.getByRole('region', { name: 'Guided tour' })
  await expect(tour.getByRole('heading', { name: 'Leader election' })).toBeVisible()
  await expect(tour).toContainText(note)
  await expect(tour).toContainText('ready for the next step', { timeout: 30_000 })
  await tour.getByRole('button', { name: 'Next' }).click()
  await expect(tour.getByRole('heading', { name: 'Log replication' })).toBeVisible()
  await expect(tour).not.toContainText(note)
})

test('log compaction shades the compacted prefix of each server log', async ({ page }) => {
  // An election and ten committed writes: past 30 s when every worker is busy.
  test.slow()
  await page.goto('./')
  await page.getByRole('switch', { name: 'Log compaction' }).click()
  await expect(page.getByRole('img', { name: /is leader of term \d+/ })).toBeVisible({ timeout: 10_000 })
  await expect(page.getByText('Compacted into a snapshot')).toHaveCount(0)
  // Past the interactive threshold of 8 committed entries every server compacts.
  const write = page.getByRole('button', { name: 'Client write' })
  for (let i = 0; i < 10; i++) await write.click()
  await expect(page.getByText('Compacted into a snapshot')).toBeVisible({ timeout: 10_000 })
  // One note per server row, not one per compacted cell: up to 120 sentences of noise otherwise.
  await expect(page.getByText(/^snapshot through index \d+$/).first()).toBeAttached()
  await expect(page.getByText(/^index \d+, in S\d+'s snapshot/)).toHaveCount(0)
  const noted = await page.getByText(/^snapshot through index \d+$/).count()
  expect(noted).toBeGreaterThanOrEqual(1)
  expect(noted).toBeLessThanOrEqual(5)
  // Every column keeps a cell, so the compacted ones stay in the accessibility tree.
  await expect(page.locator('td[aria-hidden="true"]')).toHaveCount(0)
})

test('clicking a server crashes it and labels it down', async ({ page }) => {
  await page.goto('./')
  const cluster = page.getByRole('region', { name: 'Cluster' })
  await expect(cluster).toContainText('Click a server to crash it')
  await expect(page.getByRole('img', { name: /is leader of term \d+/ })).toBeVisible({ timeout: 10_000 })
  await expect(cluster.locator('svg text', { hasText: /^DOWN$/ })).toHaveCount(0)
  await cluster.locator('svg g.group').first().click()
  await expect(cluster.locator('svg text', { hasText: /^DOWN$/ })).toHaveCount(1)
  await expect(page.getByRole('img', { name: /S1 is down/ })).toBeVisible()
})

test('Inject a bug opens the Bugs tab', async ({ page }) => {
  await page.goto('./')
  await page.getByRole('button', { name: 'Inject a bug' }).click()
  await expect(page.getByRole('tab', { name: 'Bugs' })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('tab', { name: 'Bugs' })).toBeFocused()
})

test('on a phone, the playback dock plays, pauses and steps back', async ({ page }) => {
  await page.goto('./')
  const dock = page.getByRole('group', { name: 'Quick playback' })
  // Desktop already has the controls beside the cluster, so the dock stays out of the way there.
  await expect(dock).toBeHidden()
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(dock).toBeVisible()
  // The dock must never push the page wider than the smallest supported phone.
  await page.setViewportSize({ width: 320, height: 700 })
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320)
  await page.setViewportSize({ width: 390, height: 844 })
  await dock.getByRole('button', { name: 'Pause' }).click()
  await expect(dock.getByRole('button', { name: 'Play' })).toBeVisible()
  const eventNumber = async () =>
    Number((await page.getByText(/^event #\d+$/).textContent())?.replace('event #', ''))
  await dock.getByRole('button', { name: 'Step' }).click()
  const start = await eventNumber()
  await dock.getByRole('button', { name: 'Back' }).click()
  await expect(page.getByText(`event #${start - 1}`, { exact: true })).toBeVisible()
  const results = await new AxeBuilder({ page })
    .withTags(['wcag2a', 'wcag2aa', 'wcag21aa', 'wcag22aa'])
    .analyze()
  expect(
    results.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical').map((v) => v.id),
  ).toEqual([])
})

test('the guided tour plays a step and advances', async ({ page }) => {
  await page.goto('./')
  await page.getByRole('button', { name: 'Take the tour' }).click()
  const tour = page.getByRole('region', { name: 'Guided tour' })
  await expect(tour).toContainText('Step 1 of 9')
  await expect(tour.getByRole('heading', { name: 'Leader election' })).toBeVisible()
  await expect(tour).toContainText('ready for the next step', { timeout: 15_000 })
  await tour.getByRole('button', { name: 'Next' }).click()
  await expect(tour.getByRole('heading', { name: 'Log replication' })).toBeVisible()
  await expect(tour).toContainText('Step 2 of 9')
})

test('ending the tour mid-step pauses the run', async ({ page }) => {
  await page.goto('./')
  await page.getByRole('button', { name: 'Take the tour' }).click()
  const tour = page.getByRole('region', { name: 'Guided tour' })
  for (let step = 2; step <= 7; step++) {
    await tour.getByRole('button', { name: 'Next' }).click()
    await expect(tour).toContainText(`Step ${step} of 9`)
  }
  // Step 7 plays for several seconds of real time before its violation.
  await page.getByRole('tab', { name: 'Controls' }).click()
  // Quarter speed widens the margin before the violation on a slow runner.
  await page.getByLabel('Speed').selectOption('0.25')
  await expect(page.getByRole('button', { name: 'Pause', exact: true })).toBeVisible()
  await tour.getByRole('button', { name: 'End tour' }).click()
  await expect(tour).toBeHidden()
  await expect(page.getByRole('button', { name: 'Play', exact: true })).toBeVisible({ timeout: 2_000 })
  await expect(invariant(page, 'Leader Completeness')).toContainText('Holds')
})

test('two clicks on Next before a re-render advance two steps, running each step once', async ({ page }) => {
  await page.goto('./')
  await page.getByRole('button', { name: 'Take the tour' }).click()
  const tour = page.getByRole('region', { name: 'Guided tour' })
  await expect(tour).toContainText('ready for the next step', { timeout: 15_000 })
  // Both clicks land in one task, so React has not re-rendered between them.
  await tour.getByRole('button', { name: 'Next' }).evaluate((button: HTMLElement) => {
    button.click()
    button.click()
  })
  await expect(tour).toContainText('Step 3 of 9')
  // Step 2 sends three writes; entering it twice would send six.
  await expect(page.getByText(/^3 writes, 0 rejected$/)).toBeVisible()
})

test('the tour reaches the Figure 8 bug and the event feed shows only that run, newest first', async ({
  page,
}) => {
  await page.goto('./')
  await page.getByRole('button', { name: 'Take the tour' }).click()
  const tour = page.getByRole('region', { name: 'Guided tour' })
  for (let step = 2; step <= 7; step++) {
    await tour.getByRole('button', { name: 'Next' }).click()
    await expect(tour).toContainText(`Step ${step} of 9`)
  }
  await expect(tour).toContainText('the oracle caught a violation', { timeout: 20_000 })
  await expect(invariant(page, 'Leader Completeness')).toContainText('Violated')

  // Earlier steps' rows must not linger: one sim event can emit several trace entries.
  const feed = page.locator('section', { has: page.getByRole('heading', { name: 'Events' }) })
  const rows = await feed.getByRole('listitem').allTextContents()
  expect(rows[0]).toContain('became leader of term 13 without committed entry')
  const times = rows.map((row) => Number(row.match(/t=(\d+)/)?.[1]))
  expect(times.every((t, i) => i === 0 || t <= (times[i - 1] as number))).toBe(true)
  expect(rows.some((row) => row.includes('Client wrote'))).toBe(false)
})

test('the fuzzer finds, shrinks and replays a counterexample', async ({ page }) => {
  await page.goto('./')
  await page.getByRole('tab', { name: 'Fuzzer' }).click()
  await page.getByLabel('Bug to hunt').selectOption({ label: 'Forget the vote on restart' })
  await page.getByRole('button', { name: 'Hunt' }).click()
  await expect(page.getByText(/Found a violation at seed \d+/)).toBeVisible({ timeout: 30_000 })
  await expect(page.getByText(/Shrunk from \d+ to \d+ faults/)).toBeVisible({ timeout: 30_000 })
  await page.getByRole('button', { name: 'Replay counterexample' }).click()
  await expect(invariant(page, 'Election Safety')).toContainText('Violated', { timeout: 20_000 })
})

test('has no serious or critical accessibility violations', async ({ page }) => {
  await page.goto('./')
  await expect(page.getByRole('img', { name: /Cluster of 5 servers/ })).toBeVisible()
  const check = async () => {
    const results = await new AxeBuilder({ page })
      .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa', 'wcag22aa'])
      .analyze()
    return results.violations
      .filter((v) => v.impact === 'serious' || v.impact === 'critical')
      .map((v) => `${v.id}: ${v.nodes.map((n) => n.target.join(' ')).join(', ')}`)
  }
  expect(await check()).toEqual([])
  await page.getByRole('button', { name: 'Take the tour' }).click()
  await page.getByRole('tab', { name: 'Fuzzer' }).click()
  expect(await check()).toEqual([])
})
