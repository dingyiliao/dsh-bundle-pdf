import { useCallback, useEffect, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react'
import type { PdfRect } from '../../../../shared/pdf-types.js'
import type { WorkspaceSnapshot } from '../../../../shared/contracts.js'
import { nativeWordRange, selectionPagePoint } from '../../../../native-boundary/client/selection-dom.js'
import { resolveSelection } from '../../../../native-boundary/client/selection.js'
import { captureTextSelection, pdfRectToViewport, type PageView, type ReaderSelection } from '../model/reader-selection.js'
import type { NativeDocument } from '../rendering/document.js'
import { selectTextLayerWord } from '../rendering/text-layer.js'

export interface ReaderSelectionOptions {
  mode: 'text' | 'region' | 'note'
  scrollRoot: HTMLElement | null
  snapshot: WorkspaceSnapshot | null
  views: MutableRefObject<Map<number, PageView>>
  wordPages?: NativeDocument['selectionPages']
  ownerSequence: MutableRefObject<number>
  currentSnapshot(): WorkspaceSnapshot | null
  tabSignal: AbortSignal
  setDraggingPage: Dispatch<SetStateAction<number | null>>
  shouldIgnore(selection: ReaderSelection | null): boolean
  onCaptured(selection: ReaderSelection | null): void
  /** The reader scrolled a text selection completely out of its viewport. */
  onOutOfView?(): void
  onError(error: Error): void
  t(key: string): string
}

/** Owns transient text selection, settled pointer capture, copy feedback, and PDF-to-screen anchors. */
export function useReaderSelection(options: ReaderSelectionOptions) {
  const latest = useRef(options)
  latest.current = options
  const [selection, setSelection] = useState<ReaderSelection | null>(null)
  const [textCopied, setTextCopied] = useState(false)
  const currentSelection = useRef(selection)
  currentSelection.current = selection
  const frame = useRef<number | null>(null)
  const generation = useRef(0)

  const invalidate = useCallback(() => {
    generation.current++
    if (frame.current !== null) cancelAnimationFrame(frame.current)
    frame.current = null
  }, [])
  useEffect(() => () => invalidate(), [invalidate, options.wordPages, options.mode])
  useEffect(() => {
    if (!textCopied) return
    const timer = setTimeout(() => setTextCopied(false), 1500)
    return () => clearTimeout(timer)
  }, [textCopied])
  useEffect(() => { setTextCopied(false) }, [selection])

  const reset = useCallback(() => { invalidate(); setSelection(null) }, [invalidate])
  const clear = useCallback(() => {
    invalidate()
    setSelection(null)
    const browser = window.getSelection(), root = latest.current.scrollRoot
    if (browser?.rangeCount && root?.contains(browser.getRangeAt(0).commonAncestorContainer)) browser.removeAllRanges()
  }, [invalidate])
  const accept = useCallback((next: ReaderSelection | null) => {
    const current = latest.current
    if (current.shouldIgnore(next)) return
    setSelection(next)
    current.onCaptured(next)
  }, [])
  const capture = useCallback(() => {
    invalidate()
    const current = latest.current
    if (current.mode !== 'text' || !current.scrollRoot || !current.snapshot) return
    accept(captureTextSelection(current.scrollRoot, current.views.current, current.snapshot.revision))
  }, [accept, invalidate])
  const scheduleCapture = useCallback(() => {
    if (frame.current !== null) cancelAnimationFrame(frame.current)
    const current = latest.current
    const scheduledGeneration = generation.current
    const owner = current.ownerSequence.current
    const documentId = current.snapshot?.id, revision = current.snapshot?.revision
    // Native drag and double-click selection may finish on mouseup, after pointerup.
    frame.current = requestAnimationFrame(() => {
      frame.current = null
      const latestOptions = latest.current
      latestOptions.setDraggingPage(null)
      const now = latestOptions.currentSnapshot()
      if (scheduledGeneration !== generation.current || owner !== latestOptions.ownerSequence.current
        || now?.id !== documentId || now?.revision !== revision) return
      capture()
    })
  }, [capture])
  const selectWord = useCallback(async (target: HTMLElement, x: number, y: number) => {
    const current = latest.current
    const layer = target.closest<HTMLElement>('.dsh-pdf-text-layer[data-pdf-text="active"]')
    if (!layer || current.mode !== 'text' || !current.snapshot) return
    const fallback = () => {
      if (target.hasAttribute('data-pdf-run') && selectTextLayerWord(target, x, y)) scheduleCapture()
    }
    const pages = current.wordPages
    const point = pages && selectionPagePoint(target, x, y, current.views.current)
    if (!pages || !point) { fallback(); return }

    // Pointerup may already have scheduled a capture of the browser's provisional word.
    clear()
    current.setDraggingPage(null)
    const token = generation.current, owner = current.ownerSequence.current
    const { id, revision } = current.snapshot
    let page = pages.get(point.page)
    if (!page) {
      try { page = await pages.load(point.page) ?? undefined } catch { /* Geometry is optional for browser selection. */ }
    }
    const now = latest.current
    const snapshot = now.currentSnapshot()
    if (token !== generation.current || pages !== now.wordPages || owner !== now.ownerSequence.current
      || snapshot?.id !== id || snapshot.revision !== revision || now.tabSignal.aborted || now.mode !== 'text'
      || !now.scrollRoot?.contains(target) || layer.dataset.pdfText !== 'active') return
    if (!page) { fallback(); return }
    const hit = page.hit(point.x, point.y)
    const word = hit && page.word(hit.glyphOffset)
    if (!word) { accept(null); return }
    const [start, end] = word
    const range = nativeWordRange(layer, page.text, start.offset, end.offset, { target, x, y, offset: hit.glyphOffset })
    if (range) {
      const browser = layer.ownerDocument.getSelection()
      browser?.removeAllRanges()
      browser?.addRange(range)
    } else now.scrollRoot.focus({ preventScroll: true })
    accept(resolveSelection(start, end, () => page, revision))
  }, [accept, clear, scheduleCapture])
  const copyText = useCallback(async (clipboardData?: DataTransfer) => {
    const current = latest.current
    const copiedSelection = currentSelection.current
    if (copiedSelection?.kind !== 'text' || copiedSelection.revision !== current.snapshot?.revision) return
    try {
      if (clipboardData) clipboardData.setData('text/plain', copiedSelection.text)
      else await navigator.clipboard.writeText(copiedSelection.text)
      if (!current.tabSignal.aborted && currentSelection.current === copiedSelection) setTextCopied(true)
    } catch { current.onError(new Error(current.t('reader.copyTextFailed'))) }
  }, [])
  const fragmentAnchor = useCallback((fragments: readonly {
    page: number; rect: PdfRect; quadPoints: readonly number[]
  }[]) => {
    const root = latest.current.scrollRoot
    if (!root) return null
    const bounds = root.getBoundingClientRect()
    let anchor: DOMRect | null = null
    for (const fragment of fragments) {
      const view = latest.current.views.current.get(fragment.page)
      if (!view) continue
      const pageBounds = view.element.getBoundingClientRect()
      const rectangles: PdfRect[] = []
      for (let index = 0; index + 7 < fragment.quadPoints.length; index += 8) {
        const points = Array.from({ length: 4 }, (_, offset) => view.viewport.convertToViewportPoint(
          fragment.quadPoints[index + offset * 2], fragment.quadPoints[index + offset * 2 + 1]))
        rectangles.push([Math.min(...points.map(point => point[0])), Math.min(...points.map(point => point[1])),
          Math.max(...points.map(point => point[0])), Math.max(...points.map(point => point[1]))])
      }
      if (!rectangles.length) rectangles.push(pdfRectToViewport(view.viewport, fragment.rect))
      for (const box of rectangles) {
        const rect = new DOMRect(pageBounds.left + box[0], pageBounds.top + box[1], box[2] - box[0], box[3] - box[1])
        if (rect.bottom > bounds.top && rect.top < bounds.bottom && rect.right > bounds.left && rect.left < bounds.right) anchor = rect
      }
    }
    return anchor
  }, [])

  // A selection the reader can no longer see is no longer actionable. Drop it
  // instead of leaving a toolbar for content scrolled out of the viewport.
  useEffect(() => {
    const root = latest.current.scrollRoot
    if (!selection || selection.kind !== 'text' || !root) return
    let frame: number | null = null
    const check = () => {
      frame = null
      if (fragmentAnchor(selection.fragments)) return
      latest.current.onOutOfView?.()
      clear()
    }
    const schedule = () => { if (frame === null) frame = requestAnimationFrame(check) }
    root.addEventListener('scroll', schedule, { passive: true })
    return () => {
      root.removeEventListener('scroll', schedule)
      if (frame !== null) cancelAnimationFrame(frame)
    }
  }, [selection, fragmentAnchor, clear])

  return {
    selection, setSelection, textCopied,
    hasTextSelection: selection?.kind === 'text' && selection.revision === options.snapshot?.revision,
    invalidate, reset, clear, accept, capture, scheduleCapture, selectWord, copyText, fragmentAnchor,
  }
}
