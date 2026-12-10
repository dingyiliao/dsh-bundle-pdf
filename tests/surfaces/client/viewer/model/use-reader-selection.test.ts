import { createDom } from '../../../../support/dom.ts'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import type { ReaderSelection, PageView } from '../../../../../src/surfaces/client/viewer/model/reader-selection.ts'
import type { WorkspaceSnapshot } from '../../../../../src/shared/contracts.ts'
import { useReaderSelection, type ReaderSelectionOptions } from '../../../../../src/surfaces/client/viewer/index.ts'
import { createSelectionPage } from '../../../../../src/native-boundary/client/selection.ts'
import { NativeViewport } from '../../../../../src/shared/geometry/native-viewport.ts'

const initial = { id: 'doc-1', revision: 4 } as WorkspaceSnapshot
const selected: ReaderSelection = {
  revision: 4, kind: 'text', text: 'copied words',
  fragments: [{ page: 1, rect: [10, 20, 30, 40], quadPoints: [] }],
}

async function withSelection(run: (fixture: {
  state(): ReturnType<typeof useReaderSelection>
  options: ReaderSelectionOptions
  render(options: ReaderSelectionOptions): Promise<void>
  root: HTMLElement
  frames: Map<number, FrameRequestCallback>
  flushFrame(): Promise<void>
  captured: (ReaderSelection | null)[]
  dragging(): number | null
}) => Promise<void>): Promise<void> {
  const { dom, restore: restoreDom, install: installDom } = createDom('<!doctype html><html><body><div id="root"></div><div id="scroll"><span>inside</span></div><div id="outside">outside</div></body></html>', { globals: [] })
  const frames = new Map<number, FrameRequestCallback>()
  let nextFrame = 0

  installDom({
    window: dom, document: dom.document, navigator: dom.navigator, DOMRect: dom.DOMRect, Node: dom.Node, Element: dom.Element,
    requestAnimationFrame: (callback: FrameRequestCallback) => { frames.set(++nextFrame, callback); return nextFrame },
    cancelAnimationFrame: (id: number) => { frames.delete(id) },
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  const mount = createRoot(dom.document.getElementById('root')!)
  const scroll = dom.document.getElementById('scroll')!
  const tab = new AbortController()
  const ownerSequence = { current: 1 }
  let current = initial
  let dragging: number | null = 1
  const captured: (ReaderSelection | null)[] = []
  let latest: ReturnType<typeof useReaderSelection> | undefined
  const Harness = (props: ReaderSelectionOptions) => { latest = useReaderSelection(props); return null }
  const options: ReaderSelectionOptions = {
    mode: 'text', scrollRoot: scroll, snapshot: initial, views: { current: new Map<number, PageView>() },
    ownerSequence, currentSnapshot: () => current, tabSignal: tab.signal,
    setDraggingPage: value => { dragging = typeof value === 'function' ? value(dragging) : value },
    shouldIgnore: () => false, onCaptured: value => { captured.push(value) },
    onError: error => { throw error }, t: key => key,
  }
  const render = async (next: ReaderSelectionOptions) => {
    current = next.snapshot ?? current
    await act(async () => { mount.render(React.createElement(Harness, next)) })
  }
  const flushFrame = async () => {
    const pending = [...frames.values()]
    frames.clear()
    await act(async () => { for (const callback of pending) callback(0) })
  }
  try {
    await render(options)
    await run({ state: () => latest!, options, render, root: scroll, frames, flushFrame, captured,
      dragging: () => dragging })
  } finally {
    await act(async () => mount.unmount())
    tab.abort()
    restoreDom()

  }
}

test('pointer capture waits for the next frame and drops stale owner or revision', async () => {
  await withSelection(async ({ state, options, render, flushFrame, captured, dragging }) => {
    await act(async () => state().scheduleCapture())
    assert.deepEqual(captured, [])
    await flushFrame()
    assert.deepEqual(captured, [null])
    assert.equal(dragging(), null)

    await act(async () => state().scheduleCapture())
    options.ownerSequence.current++
    await flushFrame()
    assert.equal(captured.length, 1)

    await act(async () => state().scheduleCapture())
    await render({ ...options, snapshot: { ...initial, revision: 5 } })
    await flushFrame()
    assert.equal(captured.length, 1)
  })
})

test('reset and clear invalidate queued capture; clear removes only this reader’s native range', async () => {
  await withSelection(async ({ state, root, frames, flushFrame, captured }) => {
    await act(async () => state().scheduleCapture())
    await act(async () => state().reset())
    assert.equal(frames.size, 0)
    await flushFrame()
    assert.deepEqual(captured, [])

    const range = document.createRange()
    range.selectNodeContents(root.firstElementChild!)
    window.getSelection()!.addRange(range)
    assert.equal(window.getSelection()?.rangeCount, 1)
    await act(async () => state().clear())
    assert.equal(window.getSelection()?.rangeCount, 0)

    const outside = document.getElementById('outside')!
    range.selectNodeContents(outside)
    window.getSelection()!.addRange(range)
    await act(async () => state().clear())
    assert.equal(window.getSelection()?.rangeCount, 1)
    window.getSelection()!.removeAllRanges()
  })
})

test('double-click selects the hit word in PDF coordinates even when the text layer cannot represent it', async () => {
  await withSelection(async ({ state, options, render, root, captured }) => {
    root.tabIndex = 0
    root.innerHTML = '<div data-pdf-page="1"><div class="dsh-pdf-text-layer" data-pdf-text="active"></div></div>'
    const surface = root.firstElementChild as HTMLElement
    const layer = surface.firstElementChild!
    const text = 'hi hi'
    for (const character of text) {
      const glyph = document.createElement('span')
      glyph.dataset.pdfRun = '0'
      glyph.textContent = character
      layer.append(glyph)
    }
    surface.getBoundingClientRect = () => new DOMRect(0, 0, 100, 100)
    const viewport = new NativeViewport({ page: 1, cropBox: [0, 0, 100, 100], rotation: 0, userUnit: 1 }, 1)
    options.views.current.set(1, { element: surface, viewport, page: {} as PageView['page'] })
    const page = createSelectionPage(1, Array.from(text, (character, index) => {
      const x = 10 + index * 5
      return { index, end: index + 1, text: character, line: 0, quad: [x, 20, x + 5, 20, x, 10, x + 5, 10] }
    }))
    await render({ ...options, wordPages: { get: () => page, load: async () => page } })

    const hit = layer.lastElementChild as HTMLElement
    const expected = { kind: 'text', revision: 4, text: 'hi', selectionBefore: 'hi ', selectionAfter: '',
      fragments: [{ page: 1, rect: [25, 10, 35, 20], quadPoints: [25, 20, 35, 20, 25, 10, 35, 10] }] }
    await act(async () => { await state().selectWord(hit, 32, 85) })
    const selection = window.getSelection()!
    assert.equal(selection.toString(), 'hi')
    const range = selection.getRangeAt(0)
    assert.equal(range.startContainer, hit.previousElementSibling!.firstChild)
    assert.equal(range.endContainer, hit.firstChild)
    assert.deepEqual(state().selection, expected)

    hit.textContent = 'x'
    await act(async () => { await state().selectWord(hit, 32, 85) })
    assert.equal(selection.toString(), '')
    assert.equal(document.activeElement, root)
    assert.deepEqual(captured, [expected, expected])

    await act(async () => { await state().selectWord(layer as HTMLElement, 80, 85) })
    assert.equal(state().selection, null)
    assert.equal(captured.at(-1), null)
  })
})

for (const outcome of ['hidden', 'new owner', 'geometry unavailable'] as const) {
  test(`browser double-click while waiting for native word geometry: ${outcome}`, async () => {
    await withSelection(async ({ state, options, render, root, captured, frames }) => {
      root.innerHTML = '<div data-pdf-page="1"><div class="dsh-pdf-text-layer" data-pdf-text="active"><span data-pdf-run="0">h</span><span data-pdf-run="0">i</span></div></div>'
      const surface = root.firstElementChild as HTMLElement, hit = surface.querySelector('span')!
      surface.getBoundingClientRect = () => new DOMRect(0, 0, 100, 100)
      const viewport = new NativeViewport({ page: 1, cropBox: [0, 0, 100, 100], rotation: 0, userUnit: 1 }, 1)
      options.views.current.set(1, { element: surface, viewport, page: {} as PageView['page'] })
      const page = createSelectionPage(1, [{ index: 0, end: 1, text: 'h', line: 0, quad: [10, 20, 15, 20, 10, 10, 15, 10] },
        { index: 1, end: 2, text: 'i', line: 0, quad: [15, 20, 20, 20, 15, 10, 20, 10] }])
      let finish!: () => void
      const wordPages = { get: () => undefined, load: () => new Promise<typeof page>((resolve, reject) => {
        finish = () => outcome === 'geometry unavailable' ? reject(new Error('Geometry unavailable')) : resolve(page)
      }) }
      await render({ ...options, wordPages })
      let pending!: Promise<void>
      await act(async () => { pending = state().selectWord(hit, 12, 85) })
      assert.ok(finish, 'the double-click is waiting for page geometry')
      if (outcome === 'hidden') await render({ ...options, wordPages: undefined })
      if (outcome === 'new owner') options.ownerSequence.current++
      if (outcome !== 'geometry unavailable') {
        const range = document.createRange()
        range.selectNodeContents(document.getElementById('outside')!)
        window.getSelection()!.addRange(range)
      }
      await act(async () => { finish(); await pending })
      if (outcome === 'geometry unavailable') {
        assert.equal(window.getSelection()?.toString(), 'hi', 'the active reader selects the word across its glyph spans')
        assert.equal(frames.size, 1, 'the reader schedules capture of the browser range')
      } else {
        assert.equal(window.getSelection()?.toString(), 'outside', 'a stale reply must not replace the new selection')
        assert.deepEqual(captured, [])
        assert.equal(frames.size, 0)
      }
    })
  })
}

test('copy feedback belongs to the same selection, not a later one', async () => {
  await withSelection(async ({ state, options, render }) => {
    let finish: (() => void) | undefined
    const pending = new Promise<void>(resolve => { finish = resolve })
    const writes: string[] = []
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      writeText: async (text: string) => { writes.push(text); await pending },
    } })
    await act(async () => state().setSelection(selected))
    assert.equal(state().hasTextSelection, true)
    let copy: Promise<void> | undefined
    await act(async () => { copy = state().copyText(); await Promise.resolve() })
    await act(async () => state().setSelection({ ...selected, text: 'replacement' }))
    await act(async () => { finish!(); await copy })
    assert.deepEqual(writes, ['copied words'])
    assert.equal(state().textCopied, false)

    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: {
      writeText: async (text: string) => { writes.push(text) },
    } })
    await act(async () => { await state().copyText() })
    assert.deepEqual(writes, ['copied words', 'replacement'])
    assert.equal(state().textCopied, true)
    await render({ ...options, snapshot: { ...initial, revision: 5 } })
    assert.equal(state().hasTextSelection, false)
  })
})

test('scrolling a text selection fully out of view cancels it', async () => {
  await withSelection(async ({ state, options, render, root, flushFrame }) => {
    root.getBoundingClientRect = () => new DOMRect(0, 0, 500, 500)
    const element = document.createElement('div')
    element.getBoundingClientRect = () => new DOMRect(100, 200, 200, 200)
    const viewport = { convertToViewportPoint: (x: number, y: number) => [x, y] } as PageView['viewport']
    const view = { element, viewport, page: {} } as unknown as PageView
    let outOfView = 0
    await render({ ...options, views: { current: new Map([[1, view]]) }, onOutOfView: () => { outOfView++ } })
    await act(async () => state().setSelection(selected))
    const scroll = () => {
      const event = root.ownerDocument.createEvent('Event')
      event.initEvent('scroll', false, false)
      root.dispatchEvent(event)
    }
    await act(async () => scroll())
    await flushFrame()
    assert.equal(state().selection?.kind, 'text', 'a visible selection survives scrolling')
    assert.equal(outOfView, 0)

    element.getBoundingClientRect = () => new DOMRect(100, 600, 200, 200)
    await act(async () => scroll())
    await flushFrame()
    assert.equal(state().selection, null, 'a selection scrolled out of the viewport is cancelled')
    assert.equal(outOfView, 1)
  })
})

test('PDF fragment anchors use page geometry and ignore offscreen fragments', async () => {
  await withSelection(async ({ state, options, render, root }) => {
    root.getBoundingClientRect = () => new DOMRect(0, 0, 500, 500)
    const element = document.createElement('div')
    element.getBoundingClientRect = () => new DOMRect(100, 200, 200, 200)
    const viewport = { convertToViewportPoint: (x: number, y: number) => [x, y] } as PageView['viewport']
    const view = { element, viewport, page: {} } as unknown as PageView
    const views = { current: new Map([[1, view]]) }
    await render({ ...options, views })
    const anchor = state().fragmentAnchor([{ page: 1, rect: [10, 20, 30, 40], quadPoints: [] }])
    assert.deepEqual(anchor && [anchor.left, anchor.top, anchor.width, anchor.height], [110, 220, 20, 20])
    element.getBoundingClientRect = () => new DOMRect(100, 600, 200, 200)
    assert.equal(state().fragmentAnchor([{ page: 1, rect: [10, 20, 30, 40], quadPoints: [] }]), null)
  })
})
