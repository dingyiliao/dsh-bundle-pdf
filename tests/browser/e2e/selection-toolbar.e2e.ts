import { build } from 'esbuild'
import { fileURLToPath } from 'node:url'
import type { Browser, Locator, Page } from 'playwright'
import { beforeAll, expect, it } from 'vitest'
import { launchPdfBrowser } from '../launch.ts'

let fixtureScript: string
beforeAll(async () => {
  const entry = new URL('../../surfaces/client/viewer/fixtures/sidebar-file-switch.web.fixture.tsx', import.meta.url)
  const bundle = await build({ entryPoints: [fileURLToPath(entry)], bundle: true, write: false,
    format: 'iife', platform: 'browser', loader: { '.css': 'text' } })
  fixtureScript = bundle.outputFiles[0]!.text
})

async function openFixture(browser: Browser, query = '', beforeMount?: (page: Page) => Promise<void>) {
  const page = await browser.newPage({ viewport: { width: 1120, height: 740 },
    permissions: ['clipboard-read', 'clipboard-write'] })
  page.setDefaultTimeout(5_000)
  await page.context().route('http://localhost/**', route => route.fulfill({ contentType: 'text/html',
    body: '<style>:root { --dsw-alias-bg-document-selection: rgba(100, 160, 240, .45) }</style><div id="root"></div>' }))
  await page.goto('http://localhost/' + query)
  await beforeMount?.(page)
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

async function openGeometryFixture(browser: Browser, layout: 'run' | 'glyphs', delay?: Promise<void>) {
  const requests: unknown[] = []
  const text = 'alphabeta阅读文章'
  const page = await openFixture(browser, '?geometry', async page => {
    await page.route('**/fixture/rpc', async route => {
      requests.push(route.request().postDataJSON())
      await delay
      const glyphs = Array.from(text, (char, index) => {
        const x = 30 + index * 10 + (index >= 5 ? 28 : 0)
        return { index, end: index + 1, line: 0, text: char, quad: [x, 411, x + 8, 411, x, 397, x + 8, 397] }
      })
      await route.fulfill({ json: { ok: true, value: { charCount: glyphs.length, offset: 0, nextOffset: null, unmapped: 0, glyphs } } })
    })
  })
  const reader = page.locator('.dsh-pdf-reader')
  if (layout === 'run') {
    await reader.locator('.dsh-pdf-toolbar-zoom summary').click()
    await reader.locator('.dsh-pdf-zoom-menu').getByRole('button', { name: '75%', exact: true }).click()
  }
  const runs = reader.locator('.dsh-pdf-text-layer [data-pdf-run="0"]')
  await expect.poll(() => runs.count()).toBe(layout === 'glyphs' ? text.length : 1)
  await runs.first().evaluate(el => el.scrollIntoView({ block: 'center' }))
  expect(await reader.locator('[data-pdf-selection="native-preview"]').count()).toBe(0)
  const doubleClick = async (pdfX: number) => {
    const point = await reader.locator('[data-pdf-page="1"]').evaluate((surface, x) => {
      const rect = surface.getBoundingClientRect()
      return { x: rect.left + x * rect.width / 400, y: rect.top + (600 - 404) * rect.height / 600 }
    }, pdfX)
    await page.mouse.dblclick(point.x, point.y)
  }
  const selected = () => page.evaluate(() => {
    const selection = window.getSelection()
    return selection?.rangeCount ? selection.getRangeAt(0).toString() : ''
  })
  return { page, requests, runs, doubleClick, selected, toolbar: reader.getByRole('toolbar', { name: 'Selected text actions' }) }
}

async function dragFirstThreeLetters(page: Page, runs: Locator) {
  const { x1, x2, y } = await runs.evaluateAll(spans => {
    const range = document.createRange()
    range.setStart(spans[0]!.firstChild!, 0)
    range.setEnd(spans.length === 1 ? spans[0]!.firstChild! : spans[2]!.firstChild!, spans.length === 1 ? 3 : 1)
    const rect = range.getBoundingClientRect()
    return { x1: rect.left + .5, x2: rect.right - .5, y: rect.top + rect.height / 2 }
  })
  await page.mouse.move(x1, y)
  await page.mouse.down()
  await page.mouse.move(x2, y, { steps: 8 })
  await page.mouse.up()
}

it.each(['run', 'glyphs'] as const)('uses native ink quads to split visually separated words in %s mode', async layout => {
  const browser = await launchPdfBrowser()
  try {
    const { page, requests, runs, doubleClick, selected, toolbar } = await openGeometryFixture(browser, layout)
    for (const [pdfX, word] of [[53, 'alpha'], [121, 'beta'], [171, '文章'], [152, '阅读'], [182, '文章']] as const) {
      await doubleClick(pdfX)
      await expect.poll(selected).toBe(word)
      if (word === 'alpha') {
        const highlight = () => page.locator('svg.dsh-pdf-selection-overlay path').evaluateAll(paths => {
          const paintedAt = (pdfX: number) => paths.some(element => {
            const path = element as SVGPathElement, svg = path.ownerSVGElement!
            return path.isPointInFill(new DOMPoint(pdfX * svg.width.baseVal.value / 400,
              (600 - 404) * svg.height.baseVal.value / 600))
          })
          return { lastLetter: paintedAt(74), gap: paintedAt(92) }
        })
        await expect.poll(highlight).toEqual({ lastLetter: true, gap: false })
        await page.keyboard.press('ControlOrMeta+c')
        await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(word)
        await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
        await expect.poll(highlight).toEqual({ lastLetter: true, gap: false })
      }
      await toolbar.getByRole('button', { name: 'Copy text', exact: true }).click()
      await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(word)
    }
    expect(requests).toEqual([{ path: '/api', method: 'pdf.native', payload: {
      action: 'selectionGeometry', sessionId: 'files', id: 'alpha.pdf', bytesHash: 'alpha.pdf', page: 1, offset: 0,
    } }])
    // This point is inside the stretched advance and outside every ink quad.
    await doubleClick(92)
    await expect.poll(selected).toBe('')
    await toolbar.waitFor({ state: 'hidden' })
    await dragFirstThreeLetters(page, runs)
    await expect.poll(selected).toBe('alp')
    await page.keyboard.press('ControlOrMeta+c')
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('alp')
  } finally { await browser.close() }
})

it('keeps a newer text drag when a double-click geometry request completes late', async () => {
  const browser = await launchPdfBrowser()
  let release!: () => void
  const delay = new Promise<void>(resolve => { release = resolve })
  try {
    const { page, requests, runs, doubleClick, selected, toolbar } = await openGeometryFixture(browser, 'glyphs', delay)
    await doubleClick(121)
    await expect.poll(() => requests.length).toBe(1)
    await dragFirstThreeLetters(page, runs)
    await expect.poll(selected).toBe('alp')
    const reply = page.waitForResponse('**/fixture/rpc')
    release()
    await (await reply).finished()
    await page.evaluate(() => new Promise<void>(done => requestAnimationFrame(() => requestAnimationFrame(() => done()))))
    expect(await selected()).toBe('alp')
    await toolbar.getByRole('button', { name: 'Copy text', exact: true }).click()
    await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe('alp')
  } finally { release(); await browser.close() }
})

it.each(['native', 'DOM'])('double-click keeps words on their own visual line with %s geometry', async mode => {
  const browser = await launchPdfBrowser()
  try {
    // Only the first visual line ending has a newline in the extracted text.
    const rows = [
      { text: 'Green forest', hasEOL: true },
      { text: 'paper maps', hasEOL: false },
      { text: 'lemon trees', hasEOL: false },
    ]
    const query = new URLSearchParams({ rows: JSON.stringify(rows) })
    if (mode === 'native') query.set('geometry', '1')
    let geometryRequests = 0
    const page = await openFixture(browser, '?' + query, async page => {
      await page.route('**/fixture/rpc', async route => {
        expect(route.request().postDataJSON().payload.action).toBe('selectionGeometry')
        geometryRequests++
        let offset = 0
        const glyphs = rows.flatMap((row, line) => {
          return Array.from(row.text + (row.hasEOL ? '\n' : ''), (text, column) => {
            const x = 30 + column * 10, y = 440 - line * 24, index = offset++
            const quad = /\s/.test(text) ? null : [x, y + 11, x + 8, y + 11, x, y - 3, x + 8, y - 3]
            return { index, end: index + 1, line, text, quad }
          })
        })
        await route.fulfill({ json: { ok: true, value: { offset: 0, charCount: glyphs.length, nextOffset: null, unmapped: 0, glyphs } } })
      })
    })
    const reader = page.locator('.dsh-pdf-reader')
    const toolbar = reader.getByRole('toolbar', { name: 'Selected text actions' })
    const spans = (line: number) => reader.locator(`.dsh-pdf-text-layer [data-pdf-run="${line}"]`)
    await expect.poll(() => spans(0).count()).toBe(rows[0]!.text.length)
    await spans(1).first().evaluate(node => node.scrollIntoView({ block: 'center' }))
    const point = async (line: number, column: number, fraction = .5) => {
      const bounds = (await spans(line).nth(column).boundingBox())!
      return { x: bounds.x + bounds.width * fraction, y: bounds.y + bounds.height / 2 }
    }
    const rangeText = () => page.evaluate(() => window.getSelection()?.getRangeAt(0).toString())
    const copyBoth = async (expected: string) => {
      await page.evaluate(() => navigator.clipboard.writeText('before keyboard copy'))
      await page.keyboard.press('ControlOrMeta+c')
      await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(expected)
      await page.evaluate(() => navigator.clipboard.writeText('before toolbar copy'))
      await toolbar.getByRole('button', { name: /^(Copy text|Copied)$/ }).click()
      await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(expected)
    }
    const words = [[0, 8, 'forest'], [1, 2, 'paper'], [1, 7, 'maps'], [2, 2, 'lemon']] as const
    const probes = await Promise.all([...words.map(([line, column]) => point(line, column)), point(0, 2), point(2, 8)])
    for (const [index, [, , word]] of words.entries()) {
      const hit = probes[index]!
      await page.mouse.dblclick(hit.x, hit.y)
      await expect.poll(rangeText).toBe(word)
      await expect.poll(() => reader.locator('svg.dsh-pdf-selection-overlay path').evaluateAll((paths, points) =>
        points.map(({ x, y }) => paths.some(element => {
          const path = element as SVGPathElement
          return path.isPointInFill(new DOMPoint(x, y).matrixTransform(path.getScreenCTM()!.inverse()))
        })), probes)).toEqual(probes.map((_, i) => i === index))
      await copyBoth(word)
      await toolbar.getByRole('button', { name: 'Clear selection' }).click()
    }
    expect(geometryRequests).toBe(mode === 'native' ? 1 : 0)
    const start = await point(0, 9, .1), end = await point(1, 2, .9)
    await page.mouse.move(start.x, start.y)
    await page.mouse.down()
    await page.mouse.move(end.x, end.y, { steps: 10 })
    await page.mouse.up()
    await expect.poll(rangeText).toBe('estpap')
    await toolbar.getByRole('button', { name: 'Copy text', exact: true }).click()
    await expect.poll(() => page.evaluate(async () => (await navigator.clipboard.readText()).replaceAll('\n', ''))).toBe('estpap')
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
