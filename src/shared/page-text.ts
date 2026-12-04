import type { NativeTextContent } from './native.js'

type PositionedTextItem = Pick<NativeTextContent['items'][number], 'str' | 'transform' | 'width' | 'height' | 'hasEOL'>

let words: Intl.Segmenter | undefined

/** UTF-16 offsets shared by native selection endpoints and browser text nodes. */
export function wordAtOffset(text: string, offset: number) {
  if (!Number.isInteger(offset) || offset < 0 || offset >= text.length) return null
  words ??= new Intl.Segmenter(undefined, { granularity: 'word' })
  const word = words.segment(text).containing(offset)
  return word?.isWordLike ? { start: word.index, end: word.index + word.segment.length } : null
}

export function hasPositionedTextGap(previous: PositionedTextItem, next: PositionedTextItem): boolean {
  const [a, b, , , x, y] = previous.transform
  const norm = Math.hypot(a, b) || 1
  const dx = next.transform[4] - x, dy = next.transform[5] - y
  const gap = (dx * a + dy * b) / norm - previous.width
  const cross = Math.abs((dx * -b + dy * a) / norm)
  return gap > Math.max(0.5, previous.height * 0.15) || cross > Math.max(2, previous.height * 0.5)
}

/** Join positioned PDF text runs; optionally record each run's UTF-16 start for UI hit mapping. */
export function joinPositionedText(items: readonly PositionedTextItem[], starts?: number[]): string {
  let text = ''
  for (let index = 0; index < items.length; index++) {
    const item = items[index], previous = items[index - 1]
    if (previous) {
      if (previous.hasEOL) text += '\n'
      else if (!/\s$/.test(text) && !/^\s/.test(item.str) && hasPositionedTextGap(previous, item)) text += ' '
    }
    starts?.push(text.length)
    text += item.str
  }
  return text
}

/** Join positioned PDF text runs without allocating a source-offset map. */
export function joinPageText(items: readonly PositionedTextItem[]): string {
  return joinPositionedText(items)
}

/** True when a UTF-16 offset splits a surrogate pair. */
export function splitsScalar(text: string, offset: number): boolean {
  const before = text.charCodeAt(offset - 1), after = text.charCodeAt(offset)
  return before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff
}
