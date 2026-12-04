import type { PdfRect } from '../../../../shared/pdf-types.ts'
import { hasPositionedTextGap, splitsScalar, wordAtOffset } from '../../../../shared/page-text.js'
import type { NativeTextContent } from '../../../../shared/native.ts'
import type { NativeViewport } from '../../../../shared/geometry/native-viewport.ts'
import type { TextFidelity } from './text-policy.ts'

export function positionedTextSegments(item: NativeTextContent['items'][number]): [text: string, x: number, y: number, width: number][] {
  const characters = Array.from(item.str)
  if (item.glyphs?.length === characters.length) {
    return characters.map((character, index) => [character, ...item.glyphs![index]])
  }
  return [[item.str, item.transform[4], item.transform[5], item.width]]
}

function textSegments(item: NativeTextContent['items'][number], fidelity: TextFidelity):
  [text: string, x: number, y: number, width: number][] {
  return fidelity === 'run'
    ? [[item.str, item.transform[4], item.transform[5], item.width]]
    : positionedTextSegments(item)
}

/** Build selectable spans directly from PDFium's positioned text runs. */
export function renderNativeTextLayer(host: HTMLElement, content: NativeTextContent, viewport: NativeViewport,
  fidelity: TextFidelity = 'glyph'): HTMLSpanElement[] {
  const spans: HTMLSpanElement[] = []
  const fragment = document.createDocumentFragment()
  const measure = document.createElement('canvas').getContext('2d')
  const [va, vb, vc, vd, ve, vf] = viewport.transform
  const fontSize = 100
  for (const [runIndex, item] of content.items.entries()) {
    if (!item.str) continue
    const [a, b, c, d] = item.transform
    const xAxis = va * a + vc * b, yAxis = vb * a + vd * b
    // CSS glyphs grow downward; PDF glyph-space Y grows upward.
    const crossX = -(va * c + vc * d), crossY = -(vb * c + vd * d)
    if (![xAxis, yAxis, crossX, crossY].every(Number.isFinite)) continue
    const style = content.styles[item.fontName]
    const family = style?.fontFamily || 'sans-serif'
    if (measure) measure.font = `${fontSize}px ${family}`
    const previous = content.items[runIndex - 1]
    let gapBefore = previous && !previous.hasEOL && hasPositionedTextGap(previous, item)
    const addSpan = (value: string, originX: number, originY: number, width: number) => {
      const x = va * originX + vc * originY + ve, y = vb * originX + vd * originY + vf
      if (!Number.isFinite(x) || !Number.isFinite(y)) return
      const span = document.createElement('span')
      span.textContent = value
      // Keep the original PDFium run identifiable after positioning each glyph
      // separately, so selections can recover only genuine neighboring text.
      span.dataset.pdfRun = String(runIndex)
      if (gapBefore) { span.dataset.pdfTextGap = ''; gapBefore = false }
      span.style.position = 'absolute'
      span.style.left = `${x}px`
      span.style.top = `${y}px`
      span.style.fontFamily = family
      span.style.fontSize = `${fontSize}px`
      span.style.lineHeight = '1'
      span.style.whiteSpace = 'pre'
      const naturalWidth = measure?.measureText(value).width ?? 0
      const projectedWidth = naturalWidth * Math.hypot(xAxis, yAxis) / fontSize
      const targetWidth = width * viewport.scale * viewport.userUnit
      const stretch = projectedWidth > 0 && targetWidth > 0 ? targetWidth / projectedWidth : 1
      span.style.transform = `matrix(${xAxis * stretch / fontSize},${yAxis * stretch / fontSize},${crossX / fontSize},${crossY / fontSize},0,0) translateY(${-fontSize * (style?.ascent ?? 0.8)}px)`
      fragment.append(span)
      spans.push(span)
    }
    // A run-wide scale matches the end of a line but drifts inside it when
    // the PDF font and the browser's substitute have different glyph widths.
    for (const [text, x, y, width] of textSegments(item, fidelity)) addSpan(text, x, y, width)
    if (item.hasEOL) fragment.append(document.createElement('br'))
  }
  host.replaceChildren(fragment)
  return spans
}

/** A caret is an insertion position. Its neighbouring characters can belong to different words. */
function characterAtPoint(node: Text, x: number, y: number): number | null {
  const text = node.data
  if (text.length === (text.codePointAt(0)! > 0xffff ? 2 : 1)) return 0
  const doc = node.ownerDocument
  const caret = doc.caretPositionFromPoint?.(x, y)
  const legacy = caret ? null : doc.caretRangeFromPoint?.(x, y)
  if ((caret?.offsetNode ?? legacy?.startContainer) !== node) return null
  const offset = caret?.offset ?? legacy!.startOffset
  const range = doc.createRange()
  let hit: number | null = null, nearest = Infinity
  for (const index of [offset - 1, offset]) {
    if (index < 0 || index >= text.length) continue
    const start = splitsScalar(text, index) ? index - 1 : index
    range.setStart(node, start)
    range.setEnd(node, start + (text.codePointAt(start)! > 0xffff ? 2 : 1))
    const box = range.getBoundingClientRect()
    if (x < box.left || x > box.right || y < box.top || y > box.bottom) continue
    const distance = Math.hypot(x - box.left - box.width / 2, y - box.top - box.height / 2)
    if (distance < nearest) { hit = start; nearest = distance }
  }
  return hit
}

/** Expand a double-click across positioned glyphs and touching PDF text runs. */
export function selectTextLayerWord(span: HTMLElement, x: number, y: number): boolean {
  const hit = span.firstChild as Text | null
  const selection = span.ownerDocument.getSelection()
  if (!hit?.length || !selection) return false
  const localOffset = characterAtPoint(hit, x, y)
  if (localOffset === null) return false

  // A <br> marks a source line ending. A geometric gap separates runs even
  // when PDFium supplied neither a space character nor a line break.
  let first: Element = span
  while (!first.hasAttribute('data-pdf-text-gap') && first.previousElementSibling?.hasAttribute('data-pdf-run')) {
    first = first.previousElementSibling
  }
  const nodes: Text[] = []
  let text = '', offset = localOffset
  for (let part: Element | null = first; part?.hasAttribute('data-pdf-run'); part = part.nextElementSibling) {
    if (part !== first && part.hasAttribute('data-pdf-text-gap')) break
    const node = part.firstChild as Text
    if (node === hit) offset += text.length
    nodes.push(node)
    text += node.data
  }
  const word = wordAtOffset(text, offset)
  selection.removeAllRanges()
  if (!word) return true
  const range = span.ownerDocument.createRange()
  let start = 0
  for (const node of nodes) {
    const end = start + node.length
    if (start <= word.start && word.start < end) range.setStart(node, word.start - start)
    if (word.end <= end) {
      range.setEnd(node, word.end - start)
      selection.addRange(range)
      break
    }
    start = end
  }
  return true
}

/**
 * Hit-test boxes from native text geometry. This replaces per-span DOM
 * measurement, which forced a full document layout for every glyph.
 */
export function computeTextLayerBoxes(content: NativeTextContent, viewport: NativeViewport,
  fidelity: TextFidelity = 'glyph'): PdfRect[] {
  const boxes: PdfRect[] = []
  const [va, vb, vc, vd, ve, vf] = viewport.transform
  for (const item of content.items) {
    if (!item.str) continue
    const [a, b, c, d] = item.transform
    const fontScale = Math.hypot(a, b)
    if (!(fontScale > 0) || !Number.isFinite(fontScale)) continue
    const xAxis = va * a + vc * b, yAxis = vb * a + vd * b
    const crossX = -(va * c + vc * d), crossY = -(vb * c + vd * d)
    if (![xAxis, yAxis, crossX, crossY].every(Number.isFinite)) continue
    const style = content.styles[item.fontName]
    const ascent = Math.min(1, Math.max(0, style?.ascent ?? 0.8))
    const descent = Math.min(1, Math.max(0, style?.descent ?? 0.2))
    const height = item.height / fontScale
    const downX = crossX * height, downY = crossY * height
    for (const [text, x, y, width] of textSegments(item, fidelity)) {
      if (!text) continue
      const originX = va * x + vc * y + ve, originY = vb * x + vd * y + vf
      const advanceX = xAxis * width / fontScale, advanceY = yAxis * width / fontScale
      const topLeftX = originX - downX * ascent, topLeftY = originY - downY * ascent
      const bottomLeftX = originX + downX * descent, bottomLeftY = originY + downY * descent
      const rightTopX = topLeftX + advanceX, rightTopY = topLeftY + advanceY
      const rightBottomX = bottomLeftX + advanceX, rightBottomY = bottomLeftY + advanceY
      boxes.push([
        Math.min(topLeftX, bottomLeftX, rightTopX, rightBottomX),
        Math.min(topLeftY, bottomLeftY, rightTopY, rightBottomY),
        Math.max(topLeftX, bottomLeftX, rightTopX, rightBottomX),
        Math.max(topLeftY, bottomLeftY, rightTopY, rightBottomY),
      ])
    }
  }
  return boxes
}
