import type { PageView } from '../../surfaces/client/viewer/index.js'
import { splitsScalar, wordAtOffset } from '../../shared/page-text.js'

export function selectionPagePoint(element: EventTarget | null, x: number, y: number, views: Map<number, PageView>) {
  if (!(element instanceof Element) || element.closest('button,a,input,textarea,select,summary,[contenteditable="true"]')) return
  const surface = element.closest<HTMLElement>('[data-pdf-page]')
  const page = Number(surface?.dataset.pdfPage)
  const view = views.get(page)
  if (!view || surface !== view.element) return
  const bounds = surface.getBoundingClientRect()
  if (!bounds.width || !bounds.height) return
  const [pdfX, pdfY] = view.viewport.convertToPdfPoint(
    (x - bounds.left) * view.viewport.width / bounds.width,
    (y - bounds.top) * view.viewport.height / bounds.height,
  )
  return { page, x: pdfX, y: pdfY, tolerance: Math.min(16, 6 / view.viewport.scale / view.viewport.userUnit) }
}

/** A caret is an insertion position. Its neighbouring characters can belong to different words. */
export function characterAtPoint(node: Text, x: number, y: number): number | null {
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

/** Map native UTF-16 offsets to the mounted text layer without confusing repeated words. */
export function nativeWordRange(layer: HTMLElement, text: string, from: number, to: number,
  hit: { target: HTMLElement; x: number; y: number; offset: number }): Range | null {
  const nodes: { node: Text; start: number }[] = []
  let source = '', hitStart = -1
  for (const part of layer.children) {
    if (part.tagName === 'BR') { source += '\n'; continue }
    const node = part.firstChild
    if (node?.nodeType !== Node.TEXT_NODE) return null
    if (part === hit.target) hitStart = source.length
    nodes.push({ node: node as Text, start: source.length })
    source += (node as Text).data
  }
  if (source !== text && source !== text + '\n' && text !== source + '\n') {
    // PDFium can omit cropped glyphs from geometry while the layer retains them.
    // Anchor the word to the clicked character and verify it at that location.
    if (hitStart < 0) return null
    const local = characterAtPoint(hit.target.firstChild as Text, hit.x, hit.y)
    if (local === null) return null
    const shift = hitStart + local - hit.offset
    if (from + shift < 0 || source.slice(from + shift, to + shift) !== text.slice(from, to)) return null
    from += shift
    to += shift
  }
  return rangeFromOffsets(layer.ownerDocument, nodes, from, to)
}

function rangeFromOffsets(doc: Document, nodes: readonly { node: Text; start: number }[], from: number, to: number) {
  const range = doc.createRange()
  for (const { node, start } of nodes) {
    const end = start + node.length
    if (start <= from && from < end) range.setStart(node, from - start)
    if (start < to && to <= end) {
      range.setEnd(node, to - start)
      return range
    }
  }
  return null
}

/** Expand a double-click within one visual line across contiguous positioned spans. */
export function selectTextLayerWord(span: HTMLElement, x: number, y: number): boolean {
  const hit = span.firstChild as Text | null
  const selection = span.ownerDocument.getSelection()
  if (!hit?.length || !selection) return false
  const localOffset = characterAtPoint(hit, x, y)
  if (localOffset === null) return false

  let first: Element = span
  while (!first.hasAttribute('data-pdf-text-gap') && first.previousElementSibling?.hasAttribute('data-pdf-run')) {
    first = first.previousElementSibling
  }
  const nodes: { node: Text; start: number }[] = []
  let text = '', offset = localOffset
  for (let part: Element | null = first; part?.hasAttribute('data-pdf-run'); part = part.nextElementSibling) {
    if (part !== first && part.hasAttribute('data-pdf-text-gap')) break
    const node = part.firstChild as Text
    if (node === hit) offset += text.length
    nodes.push({ node, start: text.length })
    text += node.data
  }
  const word = wordAtOffset(text, offset)
  selection.removeAllRanges()
  if (word) {
    const range = rangeFromOffsets(span.ownerDocument, nodes, word.start, word.end)
    if (range) selection.addRange(range)
  }
  return true
}
