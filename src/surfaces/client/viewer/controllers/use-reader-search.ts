import { useLayoutEffect, useRef, useState } from 'react'
import type { WorkspaceSnapshot } from '../../../../shared/contracts.js'
import type { PdfPageInfo } from '../../../../shared/pdf-types.js'
import type { NativeDocument } from '../rendering/document.js'
import type { OcrPage, ReaderLifetime } from './reader-lifetime.js'
import { ReaderSearchController, type ReaderSearchHit } from './search-controller.js'

export interface ReaderSearchState {
  documentId?: string
  contentVersion?: string
  query: string
  hits: ReaderSearchHit[]
  searched: boolean
}

export interface ReaderSearchOptions {
  document: NativeDocument | null
  snapshot: Pick<WorkspaceSnapshot, 'id' | 'contentVersion'> | null
  lifetime: Pick<ReaderLifetime, 'search'>
  pages: readonly PdfPageInfo[]
  ocrPages: ReadonlyMap<number, OcrPage>
  tabSignal: AbortSignal
  onError(error: unknown): void
}

function restoreSearch(saved: ReaderSearchState | undefined, snapshot: ReaderSearchOptions['snapshot']): ReaderSearchState {
  const documentId = snapshot?.id, contentVersion = snapshot?.contentVersion
  if (saved && saved.documentId === documentId && saved.contentVersion === contentVersion) return saved
  const query = saved && (!saved.documentId || saved.documentId === documentId) ? saved.query : ''
  return { documentId, contentVersion, query, hits: [], searched: false }
}

/** Results belong to the open PDF. Native reads and their index belong to this mount. */
export function useReaderSearch(options: ReaderSearchOptions) {
  const { lifetime, snapshot, tabSignal } = options
  const [owner, setOwner] = useState(lifetime)
  const [form, setForm] = useState(() => restoreSearch(lifetime.search, snapshot))
  const [searching, setSearching] = useState(false)
  if (owner !== lifetime || snapshot?.id !== form.documentId || snapshot?.contentVersion !== form.contentVersion) {
    setOwner(lifetime)
    setForm(restoreSearch(lifetime.search, snapshot))
  }
  const controller = useRef<ReaderSearchController | null>(null)
  controller.current ??= new ReaderSearchController()

  useLayoutEffect(() => {
    // While opening or unlocking, keep saved results private until the owner is confirmed.
    if (!tabSignal.aborted && (form.documentId || !lifetime.search?.documentId)) lifetime.search = form
  }, [lifetime, form, tabSignal])
  useLayoutEffect(() => {
    const task = controller.current!
    setSearching(false)
    return () => task.invalidateDocument()
  }, [lifetime, options.document, snapshot?.id, snapshot?.contentVersion, tabSignal])

  const setQuery = (query: string) => setForm(previous => ({ ...previous, query }))

  const cancel = () => {
    controller.current?.cancel()
    setSearching(false)
  }

  const invalidateDocument = () => {
    controller.current?.invalidateDocument()
    setSearching(false)
    setForm(previous => ({ ...previous, hits: [], searched: false }))
  }

  const run = async (): Promise<void> => {
    const { document, pages, ocrPages, onError } = options
    const { query } = form
    if (!snapshot || !document || !query.trim() || tabSignal.aborted) return
    setSearching(true)
    setForm(previous => ({ ...previous, hits: [], searched: false }))
    await controller.current!.run({ document, pages, ocrPages, query, signal: tabSignal,
      onProgress: hits => setForm(previous => ({ ...previous, hits })),
      onComplete: hits => setForm(previous => ({ ...previous, hits, searched: true })),
      onError,
      onSettled: () => setSearching(false) })
  }

  return { query: form.query, setQuery, searching, hits: form.hits, searched: form.searched, run, cancel, invalidateDocument }
}
