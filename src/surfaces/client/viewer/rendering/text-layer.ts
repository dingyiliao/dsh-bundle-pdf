import type { PdfRect } from '../../../../shared/pdf-types.ts'
import { hasPositionedTextGap } from '../../../../shared/page-text.js'
import type { NativeTextContent } from '../../../../shared/native.ts'
import type { NativeViewport } from '../../../../shared/geometry/native-viewport.ts'
import type { TextFidelity } from './text-policy.ts'

export { selectTextLayerWord } from '../../../../native-boundary/client/selection-dom.js'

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

/** A coarse span needs one baseline even if a native item carries glyphs on several rows. */
function* visualRuns(items: NativeTextContent['items']): Generator<[number, NativeTextContent['items'][number]]> {
  for (const [index, item] of items.entries()) {
    const { glyphs, transform } = item
    const [a, b] = transform
    const scale = Math.hypot(a, b)
    const starts: number[] = []
    if (glyphs?.length && scale > 0) {
      const tolerance = Math.max(2, item.height * 0.5) * scale
      let first = glyphs[0]
      for (let i = 1; i < glyphs.length; i++) {
        const [x, y] = glyphs[i]
        if (Math.abs((y - first[1]) * a - (x - first[0]) * b) <= tolerance) continue
        starts.push(i)
        first = glyphs[i]
      }
    }
    if (!starts.length) { yield [index, item]; continue }
    const chars = Array.from(item.str)
    if (!glyphs || glyphs.length !== chars.length) { yield [index, item]; continue }
    let start = 0
    for (const end of [...starts, chars.length]) {
      const row = glyphs.slice(start, end), [x, y] = row[0]
      let left = 0, right = 0
      for (const [gx, gy, advance] of row) {
        const along = ((gx - x) * a + (gy - y) * b) / scale
        left = Math.min(left, along)
        right = Math.max(right, along + advance)
      }
      yield [index, { ...item, str: chars.slice(start, end).join(''), glyphs: row, width: right - left,
        transform: [a, b, transform[2], transform[3], x + left * a / scale, y + left * b / scale],
        hasEOL: end === chars.length && item.hasEOL }]
      start = end
    }
  }
}

/** Build selectable spans directly from PDFium's positioned text runs. */
export function renderNativeTextLayer(host: HTMLElement, content: NativeTextContent, viewport: NativeViewport,
  fidelity: TextFidelity = 'glyph'): HTMLSpanElement[] {
  const spans: HTMLSpanElement[] = []
  const fragment = document.createDocumentFragment()
  const measure = document.createElement('canvas').getContext('2d')
  const [va, vb, vc, vd, ve, vf] = viewport.transform
  const fontSize = 100
  let previous: NativeTextContent['items'][number] | undefined
  for (const [runIndex, item] of visualRuns(content.items)) {
    if (!item.str) continue
    const [a, b, c, d] = item.transform
    const xAxis = va * a + vc * b, yAxis = vb * a + vd * b
    // CSS glyphs grow downward; PDF glyph-space Y grows upward.
    const crossX = -(va * c + vc * d), crossY = -(vb * c + vd * d)
    if (![xAxis, yAxis, crossX, crossY].every(Number.isFinite)) continue
    const style = content.styles[item.fontName]
    const family = style?.fontFamily || 'sans-serif'
    if (measure) measure.font = `${fontSize}px ${family}`
    let gapBefore = previous && !previous.hasEOL && hasPositionedTextGap(previous, item)
    previous = item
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

/**
 * Hit-test boxes from native text geometry. This replaces per-span DOM
 * measurement, which forced a full document layout for every glyph.
 */
export function computeTextLayerBoxes(content: NativeTextContent, viewport: NativeViewport,
  fidelity: TextFidelity = 'glyph'): PdfRect[] {
  const boxes: PdfRect[] = []
  const [va, vb, vc, vd, ve, vf] = viewport.transform
  for (const [, item] of visualRuns(content.items)) {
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
