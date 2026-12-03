import assert from 'node:assert/strict'
import test from 'node:test'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { renderToStaticMarkup } from 'react-dom/server'
import { PageThumbnailPanel, thumbnailColumnCount, type PageThumbnailViewState } from '../../../../../src/surfaces/client/viewer/components/PageThumbnailPanel.tsx'
import type { ReaderDocument } from '../../../../../src/surfaces/client/viewer/ports/reader-document.ts'
import { createDom } from '../../../../support/dom.ts'

test('page thumbnails switch to one column only when the sidebar is narrow', () => {
  assert.equal(thumbnailColumnCount(267), 1)
  assert.equal(thumbnailColumnCount(268), 2)
  assert.equal(thumbnailColumnCount(320), 2)
})

test('page thumbnails group consecutive pages into virtual rows without losing the current page', () => {
  const originalError = console.error
  console.error = (...args: unknown[]) => {
    if (String(args[0]).startsWith('Warning: useLayoutEffect does nothing on the server')) return
    originalError(...args)
  }
  let html: string
  try {
    html = renderToStaticMarkup(React.createElement(PageThumbnailPanel, {
      pdf: { numPages: 5 } as ReaderDocument,
      active: true, currentPage: 4, onNavigatePage: () => {}, t: key => key === 'reader.page' ? 'Page' : key,
    }))
  } finally { console.error = originalError }
  assert.equal((html.match(/class="dsh-pdf-thumbnail-grid-row"/g) ?? []).length, 3)
  for (let page = 1; page <= 5; page++) assert.match(html, new RegExp(`aria-label="Page ${page} / 5"`))
  assert.doesNotMatch(html, /aria-label="Page 6 \/ 5"/)
  assert.match(html, /class="dsh-pdf-thumbnail-tile is-current" aria-current="page" aria-label="Page 4 \/ 5"/)
})

test('returning to a file restores the browsed thumbnails across widths and asynchronous reading-page restoration', async () => {
  const { dom, install, restore } = createDom()
  install({ getComputedStyle: dom.getComputedStyle.bind(dom), MutationObserver: dom.MutationObserver,
    ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0),
    cancelAnimationFrame: clearTimeout })
  let width = 310
  Object.defineProperty(dom.HTMLElement.prototype, 'clientWidth', { configurable: true, get: () => width })
  Object.defineProperty(dom.HTMLElement.prototype, 'clientHeight', { configurable: true, get: () => 380 })
  const pdf = { numPages: 100, getPage: () => new Promise(() => {}) } as unknown as ReaderDocument
  const viewState: PageThumbnailViewState = {}
  const root = createRoot(dom.document.getElementById('root')!)
  const render = (currentPage: number, active = true, fileVisible = true) => act(async () => root.render(
    React.createElement(PageThumbnailPanel, { pdf, viewState, currentPage, active, fileVisible, t: key => key, onNavigatePage() {} })))
  const panel = () => dom.document.querySelector<HTMLElement>('.dsh-pdf-thumbnail-scroll')!
  const browse = async (top: number) => {
    panel().scrollTop = top
    await act(async () => panel().dispatchEvent(new dom.Event('scroll')))
  }
  const row = 190
  try {
    await render(4)
    await browse(10 * row + 31)
    assert.deepEqual(viewState.position, { firstPage: 21, offset: 31, readingPage: 4 })
    await render(4, false, false)
    panel().scrollTop = 0
    await render(4)
    assert.equal(panel().scrollTop, 10 * row + 31, 'a retained but hidden file restores its panel')

    await act(async () => root.render(null))
    width = 220
    await render(1)
    assert.equal(panel().scrollTop, 20 * row + 31, 'page 21 is the top row in the new one-column layout')
    await render(4)
    assert.equal(panel().scrollTop, 20 * row + 31, 'restoring the reading page does not undo manual browsing')
    await render(30)
    assert.ok(panel().scrollTop > 27 * row, 'subsequent PDF navigation follows the current page')

    await browse(45 * row)
    await render(30, false)
    await render(30)
    assert.ok(panel().scrollTop < 30 * row, 'ordinary section switching continues to reveal the reading page')
  } finally { await act(async () => root.unmount()); restore() }
})
