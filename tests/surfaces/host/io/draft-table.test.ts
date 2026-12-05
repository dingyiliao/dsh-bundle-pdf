import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test, { type TestContext } from 'node:test'
import type { KvFacet } from '@deepseek-ai/dsh-storage'
import { draftJsonHost, spec } from '../../../fixtures/draft-table.ts'
import { createDraftTable } from '../../../../src/surfaces/host/io/draft-table.ts'
import { createV1DraftRepository } from '../../../../src/layers/document/working-copy/storage/v1-drafts.ts'
import type { DraftRecord } from '../../../../src/layers/document/working-copy/index.ts'

const name = spec.name
const fixture = async (file: string) => JSON.parse(await readFile(new URL(`../../../fixtures/v1-storage/${file}.json`, import.meta.url), 'utf8'))

async function jsonContext(t: TestContext) {
  const path = await mkdtemp(join(tmpdir(), 'pdf-draft-table-')), host = await draftJsonHost(path)
  t.after(async () => { try { await host.close() } finally { await rm(path, { recursive: true, force: true }) } })
  return { ctx: host.ctx, path, directory: join(path, name, 'drafts') }
}

test('official JSON V1 tables read only the requested files and durably reopen inline and split drafts', async t => {
  const { ctx, directory } = await jsonContext(t)
  const inline = await fixture('inline') as { key: string; record: DraftRecord }
  const split = await fixture('base-key') as { key: string; baseKey: string; records: { key: string; record: DraftRecord }[] }
  const unrelated = 'unrelated'
  await mkdir(directory, { recursive: true })
  const file = (key: string) => join(directory, key + '.json')
  const invalidRecord = JSON.stringify({ version: 1, record: { invalid: 'unrelated draft' } })
  await writeFile(file(unrelated), invalidRecord)
  await writeFile(file(inline.key), JSON.stringify({ version: 1, record: inline.record }))
  // Reading this directory as a record would fail even before publishing the valid document.
  await mkdir(file('obstruction'))
  const table = createDraftTable(ctx, spec)
  t.after(() => table.close())
  assert.equal(await table.has(unrelated), true, 'existence checks need no baseline bytes')
  assert.equal(await table.has('missing'), false)
  assert.equal(await table.get('missing'), undefined)
  assert.deepEqual(await table.get(inline.key), inline.record)
  await assert.rejects(Promise.resolve(table.get(unrelated)), { code: 'pdf/draft-damaged' })
  await assert.rejects(Promise.resolve(table.get('../outside')), { code: 'pdf/draft-damaged' })
  await assert.rejects(Promise.resolve(table.get('obstruction')), /directory|EISDIR|EPERM/i)
  assert.equal(await readFile(file(unrelated), 'utf8'), invalidRecord)

  const drafts = createV1DraftRepository(table)
  const hydrated = await drafts.hydrate(inline.record)
  const bytes = Buffer.from(inline.record.original!, 'base64')
  const saved = await drafts.persist(hydrated, inline.key, bytes)
  const other = { ...hydrated, sessionId: 'another-session', path: '/elsewhere/other.pdf' }
  const otherKey = drafts.key(other.sessionId, other.path)
  const separate = await drafts.persist(other, otherKey, bytes)
  assert.notEqual(separate.baseKey, saved.baseKey)
  assert.ok(saved.baseKey)
  assert.equal((await table.get(saved.baseKey!))?.original, inline.record.original)
  await assert.rejects(table.put('obstruction', inline.record), /directory|EISDIR|EPERM/i)
  assert.equal((await table.get(inline.key))?.baseKey, saved.baseKey)
  await assert.rejects(Promise.resolve(table.get(inline.key, AbortSignal.abort())), { name: 'AbortError' })
  await table.close()
  const reopened = createDraftTable(ctx, spec)
  t.after(() => reopened.close())
  assert.equal((await createV1DraftRepository(reopened).hydrate((await reopened.get(inline.key))!)).original, inline.record.original)
  for (const { key, record } of split.records) await reopened.put(key, record)
  assert.deepEqual(await reopened.get(split.key), split.records.find(row => row.key === split.key)!.record)
  assert.equal((await createV1DraftRepository(reopened).hydrate((await reopened.get(split.key))!)).original,
    split.records.find(row => row.key === split.baseKey)!.record.original)
  await reopened.delete(split.key)
  assert.equal(await reopened.has(split.key), false)
  assert.equal(await reopened.has(split.baseKey), true)
  const otherRestored = await createV1DraftRepository(reopened).hydrate((await reopened.get(otherKey))!)
  assert.equal(otherRestored.original, inline.record.original)
  assert.equal(otherRestored.sessionId, other.sessionId)
})

test('DSH treats unreadable JSON syntax, foreign versions and envelopes without a record as absent', async t => {
  const { ctx, directory } = await jsonContext(t)
  await mkdir(directory, { recursive: true })
  const table = createDraftTable(ctx, spec)
  t.after(() => table.close())
  for (const [key, text] of Object.entries({ malformed: '{', foreign: '{"version":2,"record":{}}',
    wrongStampType: '{"version":"1","record":{}}', missingRecord: '{"version":1}', nonObject: 'null' })) {
    await writeFile(join(directory, key + '.json'), text)
    assert.equal(await table.get(key), undefined, key)
  }
  await writeFile(join(directory, 'nullRecord.json'), '{"version":1,"record":null}')
  await assert.rejects(Promise.resolve(table.get('nullRecord')), { code: 'pdf/draft-damaged' })
})

test('single-file V1 conversion publishes every old key together and retries without hiding records', async t => {
  const { ctx, directory, path } = await jsonContext(t)
  const inline = await fixture('inline') as { key: string; record: DraftRecord }
  const legacy = join(path, name + '.json')
  const encode = (records: Record<string, unknown>) => JSON.stringify({ unit: { name, version: 1 }, global: null, tables: { drafts: records } })
  await writeFile(legacy, encode({ first: inline.record, '../unsafe': inline.record }))
  const table = createDraftTable(ctx, spec)
  t.after(() => table.close())
  await assert.rejects(Promise.resolve(table.get('first')), { code: 'pdf/draft-damaged' })
  await assert.rejects(readdir(directory), { code: 'ENOENT' })
  await writeFile(legacy, encode({ first: inline.record }).slice(0, -1))
  await assert.rejects(Promise.resolve(table.get('first')), { code: 'pdf/draft-damaged' })
  await assert.rejects(readdir(directory), { code: 'ENOENT' })
  const otherPath = '/文档/📕/"second".pdf'
  const source = encode({ first: inline.record, second: { ...inline.record, path: otherPath } })
  await writeFile(legacy, source)
  await table.put('first', { ...inline.record, revision: inline.record.revision + 1 })
  assert.equal((await table.get('second'))?.path, otherPath)
  assert.equal(await readFile(legacy, 'utf8'), source)
  await table.delete('second')
  await table.close()
  const restarted = createDraftTable(ctx, spec)
  t.after(() => restarted.close())
  assert.equal(await restarted.has('second'), false)
})

test('existence checks can cancel while queued behind or streaming the first legacy migration', async t => {
  const { ctx, path, directory } = await jsonContext(t)
  const { record } = await fixture('inline')
  const unit = join(path, name), source = join(path, name + '.json')
  await mkdir(unit)
  async function* legacy() {
    yield JSON.stringify({ unit: { name, version: 1 } }).slice(0, -1) + ',"tables":{"drafts":{"large":{"original":"'
    const block = Buffer.alloc(1024 * 1024, 'a')
    for (let i = 0; i < 16; i++) yield block
    yield '"},"requested":' + JSON.stringify(record) + '}}}'
  }
  await writeFile(source, legacy())
  const table = createDraftTable(ctx, spec), first = new AbortController(), queued = new AbortController()
  let settled = false
  const outcome = Promise.resolve(table.has('requested', first.signal))
    .then(() => undefined, error => error).finally(() => { settled = true })
  try {
    // Wait for the first file to be opened inside the unpublished table.
    for (;;) {
      const entries = await readdir(unit)
      const staged = entries.find(entry => entry.startsWith('.drafts-'))
      if (staged && (await readdir(join(unit, staged))).length) break
      assert.ok(!settled, 'migration finished before it could be cancelled')
    }
    const waiting = Promise.resolve(table.has('large', queued.signal))
    queued.abort()
    await assert.rejects(waiting, { name: 'AbortError' })
  } finally {
    first.abort()
    await table.close()
  }
  assert.equal((await outcome)?.name, 'AbortError')
  await assert.rejects(stat(directory), { code: 'ENOENT' })
  assert.deepEqual(await readdir(unit), [], 'aborted staging files are cleaned up')
  const restarted = createDraftTable(ctx, spec)
  t.after(() => restarted.close())
  assert.deepEqual(await restarted.get('requested'), record)
})

test('first use migrates an 80 MiB legacy unit, including a 64 MiB baseline, under a 48 MiB heap', async t => {
  const { path, directory, ctx } = await jsonContext(t)
  const { record } = await fixture('inline')
  const source = join(path, name + '.json')
  async function* unit() {
    yield JSON.stringify({ unit: { name, version: 1 } }).slice(0, -1) + ',"tables":{"drafts":{'
    const block = Buffer.alloc(1024 * 1024, 'a')
    for (const size of [64, 16]) {
      yield `"large${size}":{"original":"`
      for (let i = 0; i < size; i++) yield block
      yield '"},'
    }
    yield '"requested":' + JSON.stringify(record) + '}}}'
  }
  await writeFile(source, unit())
  const table = createDraftTable(ctx, spec)
  t.after(() => table.close())
  await assert.rejects(stat(directory), { code: 'ENOENT' }, 'activation did not convert the unit')
  const adapterUrl = new URL('../../../../src/surfaces/host/io/draft-table.ts', import.meta.url)
  const fixtureUrl = new URL('../../../fixtures/draft-table.ts', import.meta.url)
  const script = `import assert from 'node:assert/strict'
    import { createDraftTable } from ${JSON.stringify(adapterUrl)}
    import { draftJsonHost, spec } from ${JSON.stringify(fixtureUrl)}
    const host = await draftJsonHost(process.argv[1]), store = createDraftTable(host.ctx, spec)
    try {
      assert.equal((await store.get('requested')).path, process.argv[2])
      assert.equal(await store.has('large64'), true)
    } finally { await store.close(); await host.close() }`
  await promisify(execFile)(process.execPath, ['--max-old-space-size=48', '--import', 'tsx', '--input-type=module',
    '-e', script, path, record.path], { timeout: 60_000 })
  assert.ok((await stat(join(directory, 'large64.json'))).size > 64 * 1024 * 1024)
  assert.deepEqual(await table.get('requested'), record)
  assert.equal(await table.has('large16'), true)
})

test('a configured SQLite draft unit queries one indexed key and leaves mutations to its backend', async () => {
  const path = await mkdtemp(join(tmpdir(), 'pdf-sqlite-drafts-')), dbPath = join(path, 'custom.sqlite')
  const db = new DatabaseSync(dbPath)
  db.exec(`CREATE TABLE "u_${name}_drafts" (key TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT`)
  const write = db.prepare(`INSERT OR REPLACE INTO "u_${name}_drafts" VALUES (?, ?)`)
  const remove = db.prepare(`DELETE FROM "u_${name}_drafts" WHERE key = ?`)
  write.run('broken', '{')
  let opens = 0, closes = 0
  const failure = Object.assign(new Error('rollback failed'), { code: 'unknown-state' })
  const backend = { kv: { async open() { opens++; return {
    async putRecord(_table: string, key: string, record: unknown) { write.run(key, JSON.stringify(record)) },
    async deleteRecord(_table: string, key: string) {
      if (key === 'rollback') throw failure
      remove.run(key)
    },
    async deleteRecords() { assert.fail('no batch mutation requested') }, async setGlobal() { assert.fail('no global slot') },
    async close() { closes++ }, async loadAll() { assert.fail('whole-table reads are forbidden') },
  } } } as KvFacet }
  const backendFiber = { effectiveConfig: { path: dbPath } }
  const domain = { committed: { 'storage.backend.sqlite': { value: backend, ctx: { fiber: backendFiber } } } }
  const ctx = { fiber: { committed: { storageDomain: { ctx: { fiber: domain } } } },
    loader: { locate(fiber: unknown) { return fiber === domain ? 'domain' : 'sqlite' }, resolve(id: string) {
      return id === 'domain' ? { options: { id, name: '@deepseek-ai/dsh-storage-domain' },
        fiber: { effectiveConfig: { backend: 'json', routes: { [name]: 'sqlite' } } } }
        : { options: { id, name: '@deepseek-ai/dsh-storage-sqlite' }, fiber: backendFiber }
    } }, storageDomain: { open: () => assert.fail('the route is bound to SQLite') } } as unknown as Parameters<typeof createDraftTable>[0]
  const table = createDraftTable(ctx, spec)
  try {
    assert.equal(opens, 0)
    assert.equal(await table.has('broken'), true)
    await assert.rejects(Promise.resolve(table.get('broken')), { code: 'pdf/draft-damaged' })
    assert.equal(await table.get('missing'), undefined)
    const { record } = await fixture('inline')
    await table.put('current', record)
    assert.deepEqual(await table.get('current'), record)
    await table.delete('current')
    assert.equal(await table.has('current'), false)
    await assert.rejects(table.delete('rollback'), failure)
    await assert.rejects(Promise.resolve(table.get('broken')), failure)
    await assert.rejects(Promise.resolve(table.has('broken')), failure)
    assert.equal(opens, 1)
  } finally { await table.close(); db.close(); await rm(path, { recursive: true, force: true }) }
  assert.equal(closes, 1)
})
