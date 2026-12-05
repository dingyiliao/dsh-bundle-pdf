import { createRoot } from 'react-dom/client'
import { modelRouteConfigurationFields } from '../../../src/engines/spi/index.js'
import { defaultSettings } from '../../../src/shared/contracts.js'
import { createModelOptionsStore } from '../../../src/surfaces/client/adapters/remote/model-options.js'
import type { PdfConnection } from '../../../src/surfaces/client/adapters/remote/pdf-api.js'
import { Settings, settingsLocales, type ConfigForm, type ConfigFormSnapshot } from '../../../src/surfaces/client/settings/Settings.js'

const listeners = new Set<() => void>()
const saved = JSON.parse(localStorage.getItem('pdf-settings') ?? '{}')
let snapshot: ConfigFormSnapshot = { status: 'ready', writable: true, revision: 1,
  base: defaultSettings, user: saved, value: { ...defaultSettings, ...saved } }
const form: ConfigForm = {
  getSnapshot: () => snapshot,
  subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener) } },
  async mutate(ops, revision) {
    if (revision === undefined || revision !== snapshot.revision) return false
    const user = { ...snapshot.user as Record<string, unknown> }
    for (const op of ops) {
      if (op.path.length !== 1) throw new Error('Expected a PDF settings field')
      if (op.op === 'set') user[op.path[0]!] = op.value
      else if (op.op === 'unset') delete user[op.path[0]!]
    }
    localStorage.setItem('pdf-settings', JSON.stringify(user))
    snapshot = { ...snapshot, user, revision: revision + 1, value: { ...defaultSettings, ...user } }
    for (const listener of listeners) listener()
    return true
  },
}
const connection: PdfConnection = { rpc: { async call(path, method, payload, signal) {
  const response = await fetch(path, { method: 'POST', body: JSON.stringify({ method, payload }), signal })
  return response.json()
} } }
const lifetime = new AbortController()
window.addEventListener('pagehide', () => lifetime.abort(), { once: true })
const descriptor = (id: string, name: string) => ({ id, name, version: '1', execution: 'remote' as const,
  configurationFields: modelRouteConfigurationFields() })
createRoot(document.getElementById('root')!).render(<Settings form={form} translationEngines={[]}
  engineCatalog={{ revision: '1', engines: { ocr: [], image: [descriptor('dsh-vision', 'DSH visual model')],
    translation: [descriptor('dsh-model', 'DSH Model')], embedding: [] } }}
  modelOptions={createModelOptionsStore(connection, lifetime.signal)}
  translationModelOptions={createModelOptionsStore(connection, lifetime.signal, 'translation')}
  t={key => (settingsLocales.en as Record<string, string>)[key] ?? key} />)
