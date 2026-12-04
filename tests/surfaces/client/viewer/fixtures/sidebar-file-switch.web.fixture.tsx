import { useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Reader } from '../../../../../src/surfaces/client/Reader.js'
import type { ReaderProps } from '../../../../../src/surfaces/client/contracts.js'
import { readerStyles } from '../../../../../src/surfaces/client/reader-styles.js'
import { readerLocales } from '../../../../../src/surfaces/client/viewer/locales.js'
import { defaultSettings, type PdfClientApi, type WorkspaceSnapshot } from '../../../../../src/shared/contracts.js'
import type { NativeTileRequest } from '../../../../../src/shared/native.js'

const style = document.createElement('style')
style.textContent = readerStyles
document.head.append(style)
const noop = () => {}

function documentProps(name: string) {
  const tab = { id: name, signal: new AbortController().signal }
  const wordLayout = new URLSearchParams(location.search).get('wordLayout')
  const snapshot: WorkspaceSnapshot = {
    id: name, path: '/' + name, sourceVersion: name, contentVersion: name, revision: 1,
    dirty: false, canUndo: false, canRedo: false, conflict: false,
    reader: { bytesHash: name, generation: 1, protocolVersion: 1 },
    document: { pageCount: 1, pages: [{ page: 1, cropBox: [0, 0, 400, 600], rotation: 0, userUnit: 1 }],
      outline: [], annotations: [], signed: false, encrypted: false, readOnly: false },
  }
  const api = {
    open: async () => snapshot, subscribe: () => noop, positions: { get: async () => null, set: async () => {} },
    native: {
      async tile(_session: string, _id: string, _reader: unknown, tile: NativeTileRequest) {
        const canvas = new OffscreenCanvas(tile.width, tile.height)
        return { bytes: new Uint8Array(await (await canvas.convertToBlob()).arrayBuffer()),
          width: tile.width, height: tile.height, mime: 'image/png' }
      },
      async text() {
        const str = wordLayout ? 'Read document today 阅读文档内容.' : 'Text from ' + name
        const glyphs = wordLayout === 'glyphs' ? Array.from(str, (_, index) => [30 + index * 9, 400, 9]) : undefined
        return { items: [{ str, glyphs, transform: [14, 0, 0, 14, 30, 400], width: wordLayout ? str.length * 9 : 120, height: 14,
          dir: 'ltr', fontName: 'body', hasEOL: true }], styles: {}, lang: 'en' }
      },
      // The PDF link covers “document” while the text layer receives the pointer.
      links: async () => wordLayout ? [{ id: 'doc-link', subtype: 'Link', rect: [75, 396, 147, 414],
        url: 'http://localhost/linked-document' }] : [],
      outline: async () => [],
    },
  } as unknown as PdfClientApi
  return { tab, props: {
    resourceAddress: 'file:///' + name, sessionId: 'files', api, content: { kind: 'renderer', revision: 1, loaded: noop, failed: noop },
    scrollportRef: noop, t: (key: string) => readerLocales.en[key] ?? key,
    settings: defaultSettings, hostOcr: { availability: async () => ({ status: 'disabled' }) },
    imageUnderstanding: {}, translation: { list: () => [], async translate({ text }: { text: string }) {
      return { text, status: 'complete', warnings: [],
        source: { engineId: 'fixture', engineVersion: '1', instanceId: 'fixture', configurationRevision: '1' } }
    } },
  } as Omit<ReaderProps, 'useTabInfo'> }
}

const files = ['alpha.pdf', 'beta.pdf'].map(documentProps)
function Fixture() {
  const [active, setActive] = useState('alpha.pdf')
  const retainBody = location.search.includes('retained')
  return <><nav>{files.map(({ tab }) => <button key={tab.id} onClick={() => setActive(tab.id)}>{tab.id}</button>)}</nav>
    {files.map(({ tab, props }) => (retainBody || tab.id === active) &&
      <div key={tab.id} hidden={tab.id !== active} style={{ height: 'calc(100vh - 36px)' }}>
        <Reader {...props} useTabInfo={() => ({ tab: { ...tab, visible: tab.id === active } }) as ReturnType<ReaderProps['useTabInfo']>} />
      </div>)}</>
}
createRoot(document.getElementById('root')!).render(<Fixture />)
