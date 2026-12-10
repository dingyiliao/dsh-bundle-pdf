import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'
import type { Page, Route } from 'playwright'
import { beforeAll, expect, it } from 'vitest'
import { projectWorkingCopyOperations } from '../../../src/layers/document/working-copy/index.js'
import { launchPdfBrowser } from '../launch.js'

let script: string
beforeAll(async () => {
  const entry = new URL('../../surfaces/client/viewer/fixtures/sidebar-file-switch.web.fixture.tsx', import.meta.url)
  const bundle = await build({ entryPoints: [fileURLToPath(entry)], bundle: true, write: false,
    format: 'iife', platform: 'browser', loader: { '.css': 'text' } })
  script = bundle.outputFiles[0]!.text
})

async function openAnnotatedReader(page: Page) {
  page.setDefaultTimeout(5000)
  await page.route('http://localhost/?annotations', route => route.fulfill({ contentType: 'text/html', body: '<div id="root"></div>' }))
  await page.goto('http://localhost/?annotations')
  await page.addScriptTag({ content: script })
  const reader = page.locator('.dsh-pdf-reader:visible')
  await reader.locator('canvas[data-pdf-raster-ready="true"]').first().waitFor()
  return reader
}

async function acceptChange(route: Route) {
  const { document, operations } = route.request().postDataJSON()
  await route.fulfill({ json: projectWorkingCopyOperations(document, operations, '2026-12-05T12:00:00Z') })
}

async function holdNextChange(page: Page) {
  let pending: Route | undefined
  await page.route('**/fixture/change', route => { pending = route }, { times: 1 })
  return async () => {
    await expect.poll(() => !!pending).toBe(true)
    return pending!
  }
}

function near(a: { x: number; y: number }, b: { x: number; y: number }) {
  return Math.abs(a.x - b.x) < 1.5 && Math.abs(a.y - b.y) < 1.5
}

it.each(['note', 'comment', 'marker'])('holds the %s at the drop point through an acknowledged or rejected move', async kind => {
  const browser = await launchPdfBrowser()
  try {
    // Leave room below the cards for both drops, including the comment action bar.
    const page = await browser.newPage({ viewport: { width: 1120, height: 1020 } })
    const reader = await openAnnotatedReader(page)
    const marker = reader.locator(kind === 'comment' ? '.dsh-pdf-comment-marker' : '.dsh-pdf-note-marker')
    if (kind !== 'marker') await marker.click()
    const element = kind === 'marker' ? marker : reader.locator(`.dsh-pdf-page-comment-card[data-card-kind="${kind}"]`)
    const handle = kind === 'marker' ? element : element.getByRole('button', { name: /Move (note|comment) card/ })
    for (const accepted of [true, false]) {
      const pending = await holdNextChange(page)
      const origin = (await element.boundingBox())!
      const grip = (await handle.boundingBox())!
      const x = grip.x + grip.width / 2, y = grip.y + grip.height / 2
      await page.mouse.move(x, y)
      await page.mouse.down()
      await page.mouse.move(x + 40, y + 26, { steps: 5 })
      await expect.poll(async () => near((await element.boundingBox())!, { x: origin.x + 40, y: origin.y + 26 })).toBe(true)
      const drop = (await element.boundingBox())!

      // Start before pointerup so even the first saving frame must keep the same controls and position.
      const observer = await element.evaluateHandle(node => {
        const buttons = [...node.querySelectorAll('button')]
        const samples: { x: number; y: number; controlsIntact: boolean }[] = []
        let raf = 0
        const sample = () => {
          const box = node.getBoundingClientRect()
          samples.push({ x: box.x, y: box.y, controlsIntact: node.isConnected && buttons.every(button => node.contains(button)) })
        }
        const observer = new MutationObserver(sample)
        observer.observe(node, { childList: true, attributes: true, subtree: true })
        const frame = () => { sample(); raf = requestAnimationFrame(frame) }
        frame()
        return { finish() { cancelAnimationFrame(raf); observer.disconnect(); return samples } }
      })
      await page.mouse.up()
      const route = await pending()
      await element.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
      expect(near((await element.boundingBox())!, drop)).toBe(true)
      if (kind !== 'marker') expect(await handle.isDisabled()).toBe(true)
      if (accepted) await acceptChange(route)
      else await route.fulfill({ status: 409, body: 'Rejected' })
      await expect.poll(() => element.getAttribute('data-moving')).toBeNull()
      const expected = accepted ? drop : origin
      await expect.poll(async () => near((await element.boundingBox())!, expected)).toBe(true)
      const samples = await observer.evaluate(probe => probe.finish())
      await observer.dispose()
      expect(samples.filter(frame => !near(frame, drop) && (accepted || !near(frame, origin)))).toEqual([])
      expect(samples.every(frame => frame.controlsIntact)).toBe(true)
      expect(await handle.isEnabled()).toBe(true)
    }
  } finally { await browser.close() }
})

it('retains bookmark rows when a drag moves a bookmark into another chapter', async () => {
  const browser = await launchPdfBrowser()
  try {
    const page = await browser.newPage({ viewport: { width: 1120, height: 740 } })
    const reader = await openAnnotatedReader(page)
    const bookmarks = reader.getByRole('tab', { name: 'Bookmarks', exact: true })
    if (await bookmarks.getAttribute('aria-expanded') !== 'true') await bookmarks.click()
    const rows = reader.locator('.dsh-pdf-bookmark-row')
    await expect.poll(() => rows.count()).toBe(2)
    const original = await rows.locator('.dsh-pdf-outline-grip, .dsh-pdf-outline-more').elementHandles()
    expect(original).toHaveLength(4)
    const pending = await holdNextChange(page)
    const grip = reader.getByRole('button', { name: 'Reorder bookmark: B', exact: true })
    await grip.hover()
    const source = (await grip.boundingBox())!
    await page.mouse.down()
    // Cross the native drag threshold while still over B, then enter A's middle drop zone.
    await page.mouse.move(source.x + source.width / 2 - 10, source.y + source.height / 2, { steps: 5 })
    const target = (await rows.first().boundingBox())!
    await page.mouse.move(target.x + 90, target.y + target.height / 2, { steps: 10 })
    await expect.poll(() => rows.first().getAttribute('data-drop-placement')).toBe('inside')
    await page.mouse.up()
    const route = await pending()
    for (const button of original) expect(await button.evaluate(node => node.isConnected && (node as HTMLButtonElement).disabled)).toBe(true)
    await acceptChange(route)
    await expect.poll(() => rows.nth(1).getAttribute('aria-level')).toBe('2')
    for (const button of original) expect(await button.evaluate(node => node.isConnected && !(node as HTMLButtonElement).disabled)).toBe(true)
  } finally { await browser.close() }
})
