import { NavigationHistory, type NavigationPosition } from '../../../../shared/navigation-history.js'
import type { PdfOcrTextPart } from '../../../../engines/ocr/sdk/index.js'
import type { PdfRect } from '../../../../shared/pdf-types.js'
import type { WorkspaceSnapshot } from '../../../../shared/contracts.js'
import type { HostOcrRecognition } from '../ports/ocr.js'
import type { BookmarkPanelViewState } from '../components/BookmarkPanel.js'
import type { AnnotationListViewState } from '../components/AnnotationList.js'
import type { PageThumbnailViewState } from '../components/PageThumbnailPanel.js'
import type { PanelScrollPositions } from '../components/ScrollablePanel.js'
import type { ReaderSearchState } from './use-reader-search.js'
import type { ReaderTranslationState } from './use-reader-translation.js'
import type { AnnotationSelectionView } from './use-reader-annotations.js'

export interface OcrPage { words: PdfOcrTextPart[]; text: string; engine: string; warnings: string[] }
export interface OcrTranscript { result: HostOcrRecognition; region?: PdfRect }
export interface ReaderLifetime {
  history: NavigationHistory
  position?: NavigationPosition
  contentVersion?: string
  ocrPages: Map<number, OcrPage>
  ocrTranscript?: OcrTranscript | null
  search?: ReaderSearchState
  translation?: ReaderTranslationState
  sidebar?: AnnotationSelectionView & {
    documentId: string
    contentVersion: string
    bookmarks: BookmarkPanelViewState
    pages: PageThumbnailViewState
    annotations: AnnotationListViewState
    scrollPositions: PanelScrollPositions
  }
}

export function sidebarViewForDocument(lifetime: ReaderLifetime, snapshot: WorkspaceSnapshot | null) {
  if (!snapshot) return
  const { id: documentId, contentVersion } = snapshot
  if (lifetime.sidebar?.documentId !== documentId || lifetime.sidebar.contentVersion !== contentVersion) {
    lifetime.sidebar = { documentId, contentVersion, pages: {}, bookmarks: {}, annotations: {}, scrollPositions: new WeakMap() }
  }
  return lifetime.sidebar
}

const tabs = new Map<string, { signal: AbortSignal; state: ReaderLifetime }>()

/** Tab hide/unmount preserves navigation; closing the tab occurrence disposes it. */
export function readerLifetime(sessionId: string, tabId: string, signal: AbortSignal, capacity: number): ReaderLifetime {
  const key = `${sessionId}:${tabId}`
  const existing = tabs.get(key)
  if (existing?.signal === signal) return existing.state
  const state: ReaderLifetime = { history: new NavigationHistory({ capacity }), ocrPages: new Map() }
  tabs.set(key, { signal, state })
  const release = () => {
    state.history.clear()
    state.ocrPages.clear()
    state.ocrTranscript = null
    delete state.search
    delete state.translation
    delete state.sidebar
    if (tabs.get(key)?.state === state) tabs.delete(key)
  }
  if (signal.aborted) release()
  else signal.addEventListener('abort', release, { once: true })
  return state
}
