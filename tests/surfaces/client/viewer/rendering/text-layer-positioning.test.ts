import assert from 'node:assert/strict'
import test from 'node:test'
import { computeTextLayerBoxes, positionedTextSegments, renderNativeTextLayer, selectTextLayerWord } from '../../../../../src/surfaces/client/viewer/rendering/text-layer.ts'
import { NativeViewport } from '../../../../../src/shared/geometry/native-viewport.ts'
import { nativeWordRange } from '../../../../../src/native-boundary/client/selection-dom.ts'
import type { NativeTextContent } from '../../../../../src/shared/native.ts'
import { createDom } from '../../../../support/dom.ts'

const item: NativeTextContent['items'][number] = {
  str: 'Wi\u{1D445}', transform: [24, 0, 0, 24, 32, 96], width: 50, height: 24,
  dir: 'ltr', fontName: 'nativeSans', hasEOL: false,
  glyphs: [[32, 96, 20], [52, 96, 8], [60, 96, 22]],
}

test('selectable spans use PDF character positions, including a supplementary character', () => {
  assert.deepEqual(positionedTextSegments(item), [
    ['W', 32, 96, 20], ['i', 52, 96, 8], ['\u{1D445}', 60, 96, 22],
  ])
})

test('text uses run positions when glyph positions are missing or incomplete', () => {
  assert.deepEqual(positionedTextSegments({ ...item, glyphs: undefined }), [['Wi\u{1D445}', 32, 96, 50]])
  assert.deepEqual(positionedTextSegments({ ...item, glyphs: [[32, 96, 50]] }), [['Wi\u{1D445}', 32, 96, 50]])
})

test('native word ranges count source line breaks and UTF-16 offsets inside a run', () => {
  const { dom, restore } = createDom(undefined, { globals: ['Node'] })
  try {
    const layer = dom.document.body
    layer.innerHTML = '<span>first</span><br><span>𝑅 repeated repeated</span><br>'
    const text = 'first\n𝑅 repeated repeated'
    const target = layer.children[2] as HTMLElement
    const start = text.lastIndexOf('repeated')
    const range = nativeWordRange(layer, text, start, text.length, { target, x: 0, y: 0, offset: start })
    assert.equal(range?.toString(), 'repeated')
    assert.equal(range?.startContainer, target.firstChild)
    assert.equal(range.startOffset, '𝑅 repeated '.length)
  } finally { restore() }
})

test('native word ranges anchor to the clicked glyph when clipped repetitions shift the text layer', () => {
  const { dom, restore } = createDom(undefined, { globals: ['Node'] })
  try {
    const layer = dom.document.body
    layer.innerHTML = '<span>a</span>'.repeat(5) + '<span> test</span>'
    const target = layer.children[4] as HTMLElement
    const hit = { target, x: 0, y: 0, offset: 3 }
    const range = nativeWordRange(layer, 'aaaa test', 0, 4, hit)
    assert.equal(range?.startContainer, layer.children[1]!.firstChild)
    assert.equal(range?.endContainer, target.firstChild)
    assert.equal(range?.toString(), 'aaaa')
    assert.equal(nativeWordRange(layer, 'abaa test', 0, 4, hit), null)
  } finally { restore() }
})

function run(str: string, x: number, y: number, size: number, hasEOL = false): typeof item {
  const glyphs = Array.from(str, (_, i): [number, number, number] => [x + i * size / 2, y, size / 2])
  return { ...item, str, transform: [size, 0, 0, size, x, y], width: glyphs.length * size / 2, height: size, glyphs, hasEOL }
}
const viewport = new NativeViewport({ page: 1, cropBox: [0, 0, 300, 400], rotation: 0, userUnit: 1 }, 1)

test('double-click joins touching runs of different sizes and stops at column gaps', () => {
  const { dom, restore } = createDom(undefined, { globals: ['document', 'Text'] })
  try {
    Object.defineProperty(dom.HTMLCanvasElement.prototype, 'getContext', { value: () => null })
    const spans = renderNativeTextLayer(dom.document.body, { lang: null, styles: {}, items: [
      run('micro', 10, 100, 20), run('scop𝑒', 60, 100, 12), run('far', 180, 100, 12, true), run('next', 10, 84, 12),
    ] }, viewport)
    const select = (glyph: string) => {
      const span = spans.find(element => element.textContent === glyph)!
      assert.ok(selectTextLayerWord(span, 0, 0))
      return dom.getSelection()!.toString()
    }
    assert.equal(select('𝑒'), 'microscop𝑒')
    assert.equal(dom.getSelection()!.getRangeAt(0).endOffset, 2, 'the range includes both UTF-16 units of the final glyph')
    assert.equal(select('f'), 'far')
    assert.equal(select('n'), 'next')
  } finally { restore() }
})

test('double-click in the text layer stops at explicit and visual line ends in both glyph and run modes', () => {
  const { dom, restore } = createDom(undefined, { globals: ['document', 'Text', 'Node'] })
  try {
    Object.defineProperty(dom.HTMLCanvasElement.prototype, 'getContext', { value: () => null })
    dom.Range.prototype.getBoundingClientRect = () => new dom.DOMRect(0, 0, 1, 1)
    const first = run('inter', 10, 100, 12, true), second = run('national', 40, 100, 12)
    const mixed = run('docu𝑚ent', 10, 82, 12)
    mixed.glyphs!.splice(4, 4, ...run('𝑚ent', 10, 64, 12).glyphs!)
    const content = { lang: null, styles: {}, items: [first, second, mixed, run('ary', 34, 64, 12), run('.', 52, 64, 12)] }

    for (const fidelity of ['glyph', 'run'] as const) {
      const spans = renderNativeTextLayer(dom.document.body, content, viewport, fidelity)
      const fragments = spans.filter(span => span.dataset.pdfRun === '2')
      const lower = fragments.find(span => span.textContent!.includes('𝑚'))!
      const source = 'inter\nnationaldocu𝑚entary.', offset = source.indexOf('𝑚')
      assert.equal(nativeWordRange(dom.document.body, source, offset, source.length - 1,
        { target: lower, x: 0, y: 0, offset })?.toString(), '𝑚entary')
      if (fidelity === 'run') {
        assert.deepEqual(fragments.map(span => span.textContent), ['docu', '𝑚ent'])
        assert.deepEqual(fragments.map(span => span.style.top), ['318px', '336px'])
        assert.equal(computeTextLayerBoxes(content, viewport, fidelity).length, 6)
      }
      for (const [target, expected] of [[spans[0]!, 'inter'], [spans.find(s => s.dataset.pdfRun === '1')!, 'national'],
        [fragments[0]!, 'docu'], [lower, '𝑚entary']] as const) {
        Object.defineProperty(dom.document, 'caretPositionFromPoint', { configurable: true,
          value: () => ({ offsetNode: target.firstChild, offset: 0 }) })
        assert.equal(selectTextLayerWord(target, 0.5, 0.5), true)
        assert.equal(dom.getSelection()!.getRangeAt(0).toString(), expected)
      }
      assert.equal(selectTextLayerWord(spans.at(-1)!, 0.5, 0.5), true)
      assert.ok(dom.getSelection()!.isCollapsed)
      assert.equal(selectTextLayerWord(dom.document.createElement('span'), 0.5, 0.5), false)
    }
  } finally { restore() }
})

test('text hit boxes come from native geometry instead of DOM measurement', () => {
  const geometry = { page: 1, cropBox: [0, 0, 300, 400] as [number, number, number, number], rotation: 0, userUnit: 1 }
  const viewport = new NativeViewport(geometry, 1, 0)
  const content = { items: [item], styles: { nativeSans: { fontFamily: 'sans-serif', ascent: 0.8, descent: 0.2, vertical: false } }, lang: null }
  const glyphs = computeTextLayerBoxes(content, viewport)
  assert.equal(glyphs.length, 3)
  const close = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 0.001, `${actual} != ${expected}`)
  close(glyphs[0]![0], 32); close(glyphs[0]![1], 284.8); close(glyphs[0]![2], 52); close(glyphs[0]![3], 308.8)
  close(glyphs[2]![2], 82)
  const runs = computeTextLayerBoxes(content, viewport, 'run')
  assert.equal(runs.length, 1)
  close(runs[0]![0], 32); close(runs[0]![2], 82)
})
