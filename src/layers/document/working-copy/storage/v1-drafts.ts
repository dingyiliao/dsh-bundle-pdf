import { createHash } from 'node:crypto'
import { encodePdfBaseline } from '../../content/index.js'
import type { DraftRecord, V1DraftPort, WorkingCopyDraftPort } from '../index.js'

function normalizedPath(path: string): string {
  return process.platform === 'win32' ? path.toLowerCase() : path
}

/** Keep the V1 storage wire shape readable by older plugin releases. */
function legacyRecord(record: DraftRecord): Omit<DraftRecord, 'baselineId'> {
  const { baselineId: _, ...legacy } = record
  return legacy
}

/** V1 keys and write order are deliberately unchanged for old-release rollback. */
export function createV1DraftRepository(table: V1DraftPort): WorkingCopyDraftPort {
  const key = (sessionId: string, path: string) =>
    createHash('sha256').update(JSON.stringify([sessionId, normalizedPath(path)])).digest('hex')
  const samePath = (left: string, right: string) => normalizedPath(left) === normalizedPath(right)
  const deleteBaseline = async (record: DraftRecord): Promise<void> => {
    if (record.baseKey) await table.delete(record.baseKey)
  }
  return {
    // Dispatch through the live table: Storage Domain adapters can be replaced
    // during tests or controlled teardown without pinning stale method closures.
    async get(key, signal) { return table.get(key, signal) },
    async has(key, signal) { return table.has ? table.has(key, signal) : (await table.get(key, signal)) !== undefined },
    put: (key, record) => table.put(key, record),
    delete: key => table.delete(key),
    key, samePath, deleteBaseline,
    async hydrate(saved, signal, recoverMissing) {
      let baseline = saved.original ? saved : undefined
      if (!baseline && saved.baseKey) {
        baseline = await table.get(saved.baseKey, signal)
        if (baseline === undefined && recoverMissing) {
          const bytes = await recoverMissing()
          signal?.throwIfAborted()
          baseline = { ...saved, original: encodePdfBaseline(bytes), baseKey: undefined,
            groups: [], groupDates: [], cursor: 0, renderedHash: undefined }
          await table.put(saved.baseKey, baseline)
        }
      }
      if (!baseline?.original || baseline.sourceHash !== saved.sourceHash
        || baseline.sessionId !== saved.sessionId || !samePath(baseline.path, saved.path)) {
        throw Object.assign(new Error('Saved draft baseline is missing or does not belong to this file'),
          { code: 'pdf/draft-damaged' })
      }
      return { ...saved, baselineId: saved.baselineId === saved.sourceHash ? saved.baselineId : saved.sourceHash, original: baseline.original,
        groupDates: saved.groupDates ?? saved.groups.map(() => new Date().toISOString()) }
    },
    async persist(record, sourceKey, baselineBytes, materializedHash) {
      if (!record.groups.length) {
        await table.delete(sourceKey)
        return record
      }
      const baseKey = record.baseKey ?? `base_${key(record.sessionId, record.path)}_${record.sourceHash.slice(7)}`
      if (!record.baseKey) {
        const base: DraftRecord = {
          ...legacyRecord(record), original: record.original ?? encodePdfBaseline(baselineBytes), baseKey: undefined,
          groups: [], groupDates: [], cursor: 0, renderedHash: undefined,
        }
        await table.put(baseKey, base)
      }
      const persisted: DraftRecord = {
        ...legacyRecord(record), original: undefined, baseKey, renderedHash: materializedHash,
      }
      await table.put(sourceKey, persisted)
      return { ...record, original: undefined, baseKey, renderedHash: materializedHash }
    },
  }
}
