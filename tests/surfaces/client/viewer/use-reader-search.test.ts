import { createDom } from '../../../support/dom.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import type { PdfPageInfo } from '../../../../src/shared/pdf-types.ts'
import type { NativeDocument } from '../../../../src/surfaces/client/viewer/index.ts'
import { readerLifetime, type OcrPage } from '../../../../src/surfaces/client/viewer/controllers/reader-lifetime.ts'
import { useReaderSearch, type ReaderSearchOptions } from '../../../../src/surfaces/client/viewer/index.ts'

const pages: PdfPageInfo[] = [1, 2].map(page => ({ page, cropBox: [0, 0, 400, 600], rotation: 0, userUnit: 1 }))

function documentWithText(texts: readonly string[]): NativeDocument {
  return { numPages: texts.length, async getPage(number: number) {
    return { async getTextContent() { return { items: [{ str: texts[number - 1], transform: [1, 0, 0, 1, 18, 42],
      width: 80, height: 12, hasEOL: false }] } } }
  } } as unknown as NativeDocument
}

async function withSearch(run: (fixture: {
  state(): ReturnType<typeof useReaderSearch>
  options: ReaderSearchOptions
  close(): void
  render(options: ReaderSearchOptions): Promise<void>
  hide(): Promise<void>
}) => Promise<void>): Promise<void> {
  const { dom, restore: restoreDom, install: installDom } = createDom('<!doctype html><html><body><div id="root"></div></body></html>', { globals: [] })

  installDom({ window: dom, document: dom.document, IS_REACT_ACT_ENVIRONMENT: true })
  const root = createRoot(dom.document.getElementById('root')!)
  const tab = new AbortController()
  let latest: ReturnType<typeof useReaderSearch> | undefined
  const Harness = (props: ReaderSearchOptions) => { latest = useReaderSearch(props); return null }
  const options: ReaderSearchOptions = { document: documentWithText(['An Elephant walks', 'no native hit']), pages,
    lifetime: readerLifetime('session', 'file-a', tab.signal, 10), snapshot: { id: 'file-a', contentVersion: 'v1' },
    ocrPages: new Map<number, OcrPage>([[2, { text: 'ELEPHANT diagram', words: [], engine: 'test', warnings: [] }]]),
    tabSignal: tab.signal, onError: error => { throw error } }
  const render = async (next: ReaderSearchOptions) => { await act(async () => { root.render(React.createElement(Harness, next)) }) }
  const hide = async () => { await act(async () => { root.render(null) }) }
  try { await render(options); await run({ state: () => latest!, options, render, hide, close: () => tab.abort() }) }
  finally {
    await act(async () => root.unmount())
    tab.abort()
    restoreDom()

  }
}

test('search hook owns query, progress, results and UI completion state', async () => {
  await withSearch(async ({ state }) => {
    await act(async () => state().setQuery('elephant'))
    await act(async () => { await state().run() })
    assert.equal(state().query, 'elephant')
    assert.equal(state().searching, false)
    assert.equal(state().searched, true)
    assert.deepEqual(state().hits.map(hit => [hit.page, hit.source]), [[1, 'native'], [2, 'ocr']])
    assert.equal(state().hits[1].x, undefined)
  })
})

test('content reset invalidates prior results without clearing the user query', async () => {
  await withSearch(async ({ state, options, render }) => {
    await act(async () => state().setQuery('elephant'))
    await act(async () => { await state().run() })
    assert.equal(state().hits.length, 2)
    await act(async () => state().invalidateDocument())
    assert.equal(state().searched, false)
    assert.equal(state().hits.length, 0)
    assert.equal(state().query, 'elephant')
    await render({ ...options, document: documentWithText(['another topic']), pages: pages.slice(0, 1), ocrPages: new Map() })
    await act(async () => { await state().run() })
    assert.equal(state().searched, true)
    assert.equal(state().hits.length, 0)
  })
})

test('search restores completed results only for the same open PDF and content version', async () => {
  await withSearch(async ({ options, state, render, hide, close }) => {
    await act(async () => state().setQuery('elephant'))
    await act(async () => { await state().run() })
    const hits = state().hits
    await act(async () => state().setQuery('next query'))
    const other = { ...options, lifetime: {}, snapshot: { id: 'file-b', contentVersion: 'v1' } }
    await render(other)
    assert.equal(state().query, '')
    assert.deepEqual(state().hits, [])
    await act(async () => state().setQuery('another file'))
    await hide()
    await render({ ...options, document: null, snapshot: null })
    assert.equal(state().query, '')
    assert.deepEqual(state().hits, [])
    // The remounted native handle must not read pages just to restore results.
    const reopened = { ...options, document: documentWithText([]) }
    await render(reopened)
    assert.equal(state().query, 'next query')
    assert.equal(state().hits, hits)
    assert.equal(state().searched, true)
    await render({ ...reopened, snapshot: { id: 'file-a', contentVersion: 'v2' } })
    assert.equal(state().query, 'next query')
    assert.deepEqual(state().hits, [])
    assert.equal(state().searched, false)
    await render(other)
    assert.equal(state().query, 'another file')
    await render({ ...other, snapshot: options.snapshot })
    assert.equal(state().query, '', 'a different document identity cannot inherit a previous query')
    close()
    assert.equal(options.lifetime.search, undefined, 'closing releases the query and hit excerpts')
    const nextTab = new AbortController()
    try {
      await render({ ...options, tabSignal: nextTab.signal, lifetime: readerLifetime('session', 'file-a', nextTab.signal, 10) })
      assert.equal(state().query, '', 'a new occurrence has no saved search')
    } finally { nextTab.abort() }
  })
})

test('a remount during a search restores its query without showing a running or completed search', async () => {
  await withSearch(async ({ options, state, render, hide }) => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const document = { numPages: 1, async getPage() {
      await gate
      return { async getTextContent() { return { items: [] } } }
    } } as unknown as NativeDocument
    await render({ ...options, document })
    await act(async () => state().setQuery('target'))
    let pending!: Promise<void>
    await act(async () => { pending = state().run() })
    assert.equal(state().searching, true)
    await hide()
    await render(options)
    assert.equal(state().query, 'target')
    assert.equal(state().searching, false)
    release()
    await act(async () => { await pending })
    assert.equal(state().searched, false)
    assert.deepEqual(state().hits, [])
  })
})

test('search hook preserves the 500-result UI cap', async () => {
  await withSearch(async ({ state, options, render }) => {
    await render({ ...options, document: documentWithText(['target '.repeat(600)]),
      pages: pages.slice(0, 1), ocrPages: new Map() })
    await act(async () => state().setQuery('target'))
    await act(async () => { await state().run() })
    assert.equal(state().hits.length, 500)
    assert.equal(state().searched, true)
  })
})

test('document invalidation cancels an in-flight native search and drops late results', async () => {
  await withSearch(async ({ state, options, render }) => {
    let release: (() => void) | undefined
    const gate = new Promise<void>(resolve => { release = resolve })
    const slow = { numPages: 1, async getPage() {
      return { async getTextContent() { await gate; return { items: [{ str: 'target', transform: [1, 0, 0, 1, 0, 0],
        width: 80, height: 12, hasEOL: false }] } } }
    } } as unknown as NativeDocument
    await render({ ...options, document: slow, pages: pages.slice(0, 1), ocrPages: new Map() })
    await act(async () => state().setQuery('target'))
    let pending: Promise<void> | undefined
    await act(async () => { pending = state().run(); await Promise.resolve() })
    assert.equal(state().searching, true)
    await act(async () => state().invalidateDocument())
    assert.equal(state().searching, false)
    release!()
    await act(async () => { await pending })
    assert.deepEqual(state().hits, [])
    assert.equal(state().searched, false)
  })
})

test('cancelled search leaves the query intact and cannot publish a completion', async () => {
  await withSearch(async ({ state, options, render }) => {
    let release: (() => void) | undefined
    const gate = new Promise<void>(resolve => { release = resolve })
    const slow = { numPages: 1, async getPage() {
      return { async getTextContent() { await gate; return { items: [{ str: 'target', transform: [1, 0, 0, 1, 0, 0],
        width: 80, height: 12, hasEOL: false }] } } }
    } } as unknown as NativeDocument
    await render({ ...options, document: slow, pages: pages.slice(0, 1), ocrPages: new Map() })
    await act(async () => state().setQuery('target'))
    let pending: Promise<void> | undefined
    await act(async () => { pending = state().run(); await Promise.resolve() })
    await act(async () => state().cancel())
    release!()
    await act(async () => { await pending })
    assert.equal(state().query, 'target')
    assert.equal(state().searching, false)
    assert.equal(state().searched, false)
  })
})
