import type { Context, Fiber } from '@deepseek-ai/cordis'
import { descriptorOf, type DomainSpec, type DomainTableSpec } from '@deepseek-ai/dsh-storage-domain'
import type { KvFacet } from '@deepseek-ai/dsh-storage'
import { readFile, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { DraftRecord, V1DraftPort } from '../../../layers/document/working-copy/index.js'
import { migrateLegacyDraftTable } from './legacy-draft-table.js'

interface DraftContext {
  storageDomain: Context['storageDomain']
  fiber?: Pick<Fiber, 'committed'>
  loader: {
    locate(fiber?: Fiber): string | undefined
    resolve(id: string): { options: { name?: string; id: string }; fiber?: Pick<Fiber, 'effectiveConfig'> }
  }
}
type DraftSpec = DomainSpec & { tables: { drafts: DomainTableSpec<string, DraftRecord> } }
type Table = Required<V1DraftPort> & { close(): Promise<void> }
type Medium = { kv: KvFacet; kind: 'json' | 'sqlite'; path: string }
const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT'
const damaged = (cause: unknown) => Object.assign(new Error('The saved PDF draft is damaged.', { cause }), { code: 'pdf/draft-damaged' })

/** Use the actual isolated storage providers and their evaluated Loader config, including domain-specific routes. */
function mediumFor(ctx: DraftContext, name: string): Medium | undefined {
  const domain = ctx.fiber?.committed?.storageDomain?.ctx.fiber
  if (!domain) return
  const entryFor = (fiber: Fiber) => {
    const id = ctx.loader.locate(fiber)
    return id ? ctx.loader.resolve(id) : undefined
  }
  const entry = entryFor(domain)
  if (entry?.options.name !== '@deepseek-ai/dsh-storage-domain') return
  const config = entry.fiber?.effectiveConfig as { backend: string; routes?: Record<string, string> } | undefined
  const kind = config?.routes?.[name] ?? config?.backend
  if (kind !== 'json' && kind !== 'sqlite') return
  const provider = domain.committed?.[`storage.backend.${kind}`]
  if (!provider?.value?.kv) return
  const backend = entryFor(provider.ctx.fiber)
  if (backend?.options.name !== `@deepseek-ai/dsh-storage-${kind}`) return
  const location = backend.fiber?.effectiveConfig as { root?: string; path?: string } | undefined
  const path = kind === 'json' ? location?.root : location?.path
  if (!path || path === ':memory:') return
  return { kv: provider.value.kv, kind, path: resolve(path) }
}

async function exists(path: string) {
  try { await stat(path); return true }
  catch (error) { if (missing(error)) return false; throw error }
}

function validateKey(key: string) {
  if (!/^[a-zA-Z0-9_-]+$/.test(key)) throw damaged(new Error('Invalid key in PDF draft storage'))
}

function parseRecord(spec: DraftSpec, text: string, wrapped: boolean): DraftRecord | undefined {
  let value
  try { value = JSON.parse(text) }
  catch (cause) { if (wrapped) return undefined; throw damaged(cause) }
  if (wrapped) {
    // DSH's per-record JSON backend treats malformed or foreign envelopes as absent.
    if (value?.version !== spec.version || value.record === undefined) return undefined
    value = value.record
  }
  const result = spec.tables.drafts.valueSchema.safeParse(value)
  if (!result.success) throw damaged(result.error)
  return result.data
}

/** Read one key using the official backend's file layout, and leave all durable writes to its KV unit. */
async function openTable(medium: Medium, spec: DraftSpec, signal?: AbortSignal): Promise<Table> {
  const name = spec.name
  const unit = await medium.kv.open(descriptorOf(spec))
  let db: DatabaseSync | undefined
  try {
    signal?.throwIfAborted()
    let get: V1DraftPort['get'], has: NonNullable<V1DraftPort['has']>
    if (medium.kind === 'json') {
      const directory = join(medium.path, name, 'drafts'), legacy = join(medium.path, name + '.json')
      if (!await exists(directory) && await exists(legacy)) {
        await migrateLegacyDraftTable(legacy, directory, name, validateKey, signal)
      }
      const file = (key: string) => join(directory, key + '.json')
      has = key => exists(file(key))
      get = async (key, signal) => {
        try { return parseRecord(spec, await readFile(file(key), { encoding: 'utf8', signal }), true) }
        catch (error) { if (missing(error)) return undefined; throw error }
      }
    } else {
      db = new DatabaseSync(medium.path, { readOnly: true })
      // The official sqlite backend validates the unit stamp and owns u_<unit>_<table>.
      const table = `"u_${name}_drafts"`
      const read = db.prepare(`SELECT value FROM ${table} WHERE key = ?`)
      const present = db.prepare(`SELECT 1 FROM ${table} WHERE key = ?`)
      has = key => !!present.get(key)
      get = key => {
        const row = read.get(key)
        return row ? parseRecord(spec, String(row.value), false) : undefined
      }
    }
    return { get, has, put: (key, record) => unit.putRecord('drafts', key, spec.tables.drafts.valueSchema.parse(record)),
      delete: key => unit.deleteRecord('drafts', key),
      async close() { try { db?.close() } finally { await unit.close() } } }
  } catch (error) {
    try { db?.close() } finally { await unit.close() }
    throw error
  }
}

/** Activation touches no payloads. Preserve order, release transient snapshots and retry failed opens. */
export function createDraftTable(ctx: DraftContext, spec: DraftSpec): Table {
  const name = spec.name
  if (!/^pdf_drafts_[a-f0-9]{16}$/.test(name)) throw new Error('Invalid PDF storage namespace')
  const medium = mediumFor(ctx, name)
  let table: Table | undefined, closing: Promise<void> | undefined, tail = Promise.resolve()
  let storageFailure: unknown
  function use<T>(key: string, fn: (table: V1DraftPort) => T | Promise<T>, signal?: AbortSignal): Promise<T> {
    if (closing) return Promise.reject(new Error('PDF draft storage is closed'))
    if (signal?.aborted) return Promise.reject(signal.reason)
    const task = tail.then(async () => {
      if (storageFailure) throw storageFailure
      validateKey(key)
      signal?.throwIfAborted()
      if (medium) {
        table ??= await openTable(medium, spec, signal)
        signal?.throwIfAborted()
        return fn(table)
      }
      // Other domain providers may expose only whole-table reads. Never retain their snapshots.
      const domain = await ctx.storageDomain.open(spec)
      try { signal?.throwIfAborted(); return await fn(domain.table('drafts')) }
      finally { await domain.close() }
    })
    tail = task.then(() => {}, error => {
      // A failed rollback quarantines the official unit. Its direct reads must reject as well.
      if (error?.code === 'unknown-state') storageFailure = error
    })
    if (!signal) return task
    // A queued reader can leave immediately while an earlier migration still owns the unit.
    let abort!: () => void
    const cancelled = new Promise<never>((_, reject) => {
      abort = () => reject(signal.reason)
      signal.addEventListener('abort', abort, { once: true })
    })
    return Promise.race([task, cancelled]).finally(() => signal.removeEventListener('abort', abort))
  }
  return {
    get: (key, signal) => use(key, t => t.get(key, signal), signal),
    has: (key, signal) => use(key, async t => t.has ? t.has(key, signal) : (await t.get(key, signal)) !== undefined, signal),
    put: (key, record) => use(key, t => t.put(key, record)),
    delete: key => use(key, t => t.delete(key)),
    close() {
      return closing ??= tail.then(async () => {
        const opened = table
        table = undefined
        await opened?.close()
      })
    },
  }
}
