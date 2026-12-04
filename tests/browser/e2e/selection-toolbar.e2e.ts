import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'
import type { Browser } from 'playwright'
import { beforeAll, expect, it } from 'vitest'
import { launchPdfBrowser } from '../launch.ts'

let fixtureScript: string
beforeAll(async () => {
  const entry = new URL('../../surfaces/client/viewer/fixtures/sidebar-file-switch.web.fixture.tsx', import.meta.url)
  const bundle = await build({ entryPoints: [fileURLToPath(entry)], bundle: true, write: false,
    format: 'iife', platform: 'browser', loader: { '.css': 'text' } })
  fixtureScript = bundle.outputFiles[0]!.text
})

async function openFixture(browser: Browser, query = '') {
  const page = await browser.newPage({ viewport: { width: 1120, height: 740 },
    permissions: ['clipboard-read', 'clipboard-write'] })
  page.setDefaultTimeout(5_000)
  await page.context().route('http://localhost/**', route => route.fulfill({ contentType: 'text/html',
    body: '<style>:root { --dsw-alias-bg-document-selection: rgba(100, 160, 240, .45) }</style><div id="root"></div>' }))
  await page.goto('http://localhost/' + query)
  await page.addScriptTag({ content: fixtureScript })
  return page
}

it.each(['background', 'copy', 'color menu', 'translation'])('keeps the dragged PDF selection visible during %s interaction', async action => {
  const browser = await launchPdfBrowser()
  try {
    const page = await openFixture(browser)
    const reader = page.locator('.dsh-pdf-reader')
    if (action === 'translation') {
      const annotations = reader.getByRole('tab', { name: 'Annotations' })
      if (await annotations.getAttribute('aria-expanded') === 'true') {
        await annotations.click()
        await reader.locator('.dsh-pdf-sidebar').evaluate(async sidebar => {
          await Promise.allSettled(sidebar.getAnimations().map(animation => animation.finished))
        })
      }
    }
    const run = reader.locator('.dsh-pdf-text-layer [data-pdf-run]').first()
    await expect.poll(() => run.evaluate(element => {
      const layer = element.closest<HTMLElement>('.dsh-pdf-text-layer')!
      const pageBox = element.closest('[data-pdf-page]')!.getBoundingClientRect()
      return !layer.style.transform && Math.abs(parseFloat(layer.style.width) - pageBox.width) < 2
    })).toBe(true)
    await run.evaluate(element => element.scrollIntoView({ block: 'nearest', inline: 'nearest' }))
    const glyphs = (await run.boundingBox())!
    const y = glyphs.y + glyphs.height / 2
    await page.mouse.move(glyphs.x + glyphs.width * .25, y)
    await page.mouse.down()
    await page.mouse.move(glyphs.x + glyphs.width * .8, y, { steps: 12 })
    await page.mouse.up()

    const toolbar = reader.getByRole('toolbar', { name: 'Selected text actions' })
    await toolbar.waitFor()
    const selected = await page.evaluate(() => window.getSelection()?.toString() ?? '')
    expect(selected.trim()).not.toBe('')
    const state = () => reader.evaluate(async (element, text) => {
      // The browser dispatches selectionchange after pointer activation; the
      // page paints its geometry in the following animation frame.
      await new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())))
      const node = element.querySelector('[data-pdf-run]')!.firstChild!
      const range = document.createRange()
      const start = node.textContent!.indexOf(text)
      range.setStart(node, start)
      range.setEnd(node, start + text.length)
      const expected = range.getBoundingClientRect()
      const x = expected.left + expected.width / 2, y = expected.top + expected.height / 2
      return {
        highlighted: [...element.querySelectorAll('.dsh-pdf-selection-box, svg.dsh-pdf-selection-overlay path')].some(box => {
          const rect = box.getBoundingClientRect()
          const style = getComputedStyle(box)
          return rect.left < x && x < rect.right && rect.top < y && y < rect.bottom && (box instanceof SVGElement
            ? style.fill !== 'none' : style.backgroundColor !== 'rgba(0, 0, 0, 0)')
        }),
        toolbar: element.querySelector('[aria-label="Selected text actions"]')?.getAttribute('data-visible') === 'true',
      }
    }, selected)
    const active = { highlighted: true, toolbar: true }
    expect(await state()).toEqual(active)
    if (action === 'background') {
      await toolbar.locator('.dsh-pdf-selection-actions-divider').first().click()
      expect(await page.evaluate(() => window.getSelection()?.toString())).toBe(selected)
    } else if (action === 'copy') {
      await toolbar.getByRole('button', { name: 'Copy text', exact: true }).click()
      await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(selected)
    } else if (action === 'color menu') {
      const colors = toolbar.getByRole('button', { name: 'Highlight colors' })
      await colors.click()
      const palette = reader.getByRole('dialog', { name: 'Highlight colors' })
      await palette.waitFor()
      expect(await state()).toEqual(active)
      await palette.locator('.dsh-pdf-selection-highlight-menu-title').click()
      expect(await state()).toEqual(active)
      await colors.click()
    } else {
      const previousRun = await run.elementHandle()
      const source = reader.locator('.dsh-pdf-translation-source-text')
      await toolbar.getByRole('button', { name: 'Translate', exact: true }).click()
      await expect.poll(() => source.textContent()).toBe(selected)
      await expect.poll(() => previousRun!.evaluate(element => element.isConnected)).toBe(false)
      await expect.poll(async () => (await run.boundingBox())?.width ?? Infinity).toBeLessThan(glyphs.width - 1)
      await page.evaluate(() => navigator.clipboard.writeText('before keyboard copy'))
      await page.keyboard.press('ControlOrMeta+c')
      await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(selected)
      expect(await state()).toEqual(active)
      await page.evaluate(() => navigator.clipboard.writeText('before toolbar copy'))
      await toolbar.getByRole('button', { name: 'Copy text', exact: true }).click()
      await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(selected)
      await previousRun!.dispose()
    }
    expect(await state()).toEqual(active)
    await toolbar.getByRole('button', { name: 'Clear selection' }).click()
    await expect.poll(state).toEqual({ highlighted: false, toolbar: false })
  } finally { await browser.close() }
})

it.each(['glyphs', 'run'])('double-click selects complete words in %s text without opening their PDF link', async layout => {
  const browser = await launchPdfBrowser()
  try {
    const page = await openFixture(browser, '?wordLayout=' + layout)
    const reader = page.locator('.dsh-pdf-reader')
    const runs = reader.locator('.dsh-pdf-text-layer [data-pdf-run]')
    await expect.poll(() => runs.count()).toBe(layout === 'run' ? 1 : 'Read document today 阅读文档内容.'.length)
    await runs.first().evaluate(element => element.scrollIntoView({ block: 'center' }))
    const toolbar = reader.getByRole('toolbar', { name: 'Selected text actions', includeHidden: true })
    const point = (character: string, fraction = .5) => runs.evaluateAll((spans, { character, fraction }) => {
      const text = spans.find(span => span.textContent!.includes(character))!.firstChild!
      const start = text.textContent!.indexOf(character), range = document.createRange()
      range.setStart(text, start)
      range.setEnd(text, start + character.length)
      const box = range.getBoundingClientRect()
      return { x: box.left + box.width * fraction, y: box.top + box.height / 2 }
    }, { character, fraction })

    // At the trailing edge of “document” the nearest caret can lie on the following space.
    for (const [character, fraction, word] of [['u', .5, 'document'], ['t', .9, 'document'], ['阅', .5, '阅读']] as const) {
      const { x, y } = await point(character, fraction)
      await page.mouse.move(x, y)
      if (character === 'u') {
        await expect.poll(() => page.evaluate(({ x, y }) => getComputedStyle(document.elementFromPoint(x, y)!).cursor,
          { x, y })).toBe('pointer')
      }
      await page.mouse.dblclick(x, y)
      await expect.poll(() => toolbar.getAttribute('data-visible')).toBe('true')
      const rangeText = await page.evaluate(() => window.getSelection()?.getRangeAt(0).toString())
      expect(rangeText).toBe(word)

      await page.evaluate(() => navigator.clipboard.writeText('before keyboard copy'))
      await page.keyboard.press('ControlOrMeta+c')
      await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(word)
      await page.evaluate(() => navigator.clipboard.writeText('before toolbar copy'))
      await toolbar.getByRole('button', { name: 'Copy text', exact: true }).click()
      await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(word)
      if (character === 'u') {
        // The page defers single-click navigation for 500 ms. Allow the timer
        // to fire before any further page pointerdown could cancel it.
        await page.waitForTimeout(550)
        expect(page.context().pages()).toHaveLength(1)
      }
    }

    for (const character of ['.', ' ']) {
      const { x, y } = await point(character)
      await page.mouse.dblclick(x, y)
      const state = await reader.evaluate(async element => {
        await new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done())))
        return { collapsed: window.getSelection()?.isCollapsed,
          toolbar: element.querySelector('[aria-label="Selected text actions"]')?.getAttribute('data-visible') }
      })
      expect(state).toEqual({ collapsed: true, toolbar: 'false' })
    }

    // A single click must still follow the very same link.
    const { x, y } = await point('u')
    const popup = page.waitForEvent('popup')
    await page.mouse.click(x, y)
    await (await popup).waitForURL('http://localhost/linked-document')
    expect(page.context().pages()).toHaveLength(2)
  } finally { await browser.close() }
})
