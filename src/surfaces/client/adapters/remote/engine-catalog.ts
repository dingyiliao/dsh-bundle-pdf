import { z } from 'zod'
import { pauseRemotePoll } from './request.js'
import { engineCatalogSchema, type EngineCatalogSnapshot } from '../../../../engines/spi/index.js'
import type { TranslationEngineDescriptor, TranslationRegistry } from '../../../../engines/translation/sdk/index.js'
import { rpcResponseSchema } from '../../../../contracts/rpc/index.js'
import { createHostTranslationEngine } from './translation-api.js'
import type { PdfConnection } from './pdf-api.js'

// Older DSH versions omit an error code from the long-poll response.
const response = rpcResponseSchema(engineCatalogSchema, z.object({ message: z.string() }))

/** One connection-scoped long poll, retained only while there are subscribers. */
export function createEngineCatalogStore(connection: PdfConnection, lifetime: AbortSignal, initial: EngineCatalogSnapshot) {
  let snapshot = engineCatalogSchema.parse(initial)
  const listeners = new Set<() => void>()
  let watch: AbortController | undefined
  const start = () => {
    if (watch || lifetime.aborted || !listeners.size) return
    const controller = new AbortController()
    watch = controller
    const signal = AbortSignal.any([controller.signal, lifetime])
    void (async () => {
      while (!signal.aborted && listeners.size) {
        try {
          const before = snapshot.revision, started = Date.now()
          const reply = response.parse(await connection.rpc.call('/api', 'pdf.engines', { revision: before }, signal))
          if (signal.aborted) break
          if (!reply.ok) throw new Error(reply.error.message)
          if (reply.value.revision !== snapshot.revision) {
            snapshot = reply.value
            for (const listener of [...listeners]) { try { listener() } catch { /* Isolate observers. */ } }
          }
          if (Date.now() - started < 250) await pauseRemotePoll(signal, 250)
        } catch {
          if (!signal.aborted) await pauseRemotePoll(signal, 1000)
          // Keep the last directory across disconnects; connection loss is not
          // evidence that every installed engine was unregistered.
        }
      }
      if (watch === controller) watch = undefined
    })()
  }
  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener); start()
      return () => { listeners.delete(listener); if (!listeners.size) { watch?.abort(); watch = undefined } }
    },
    dispose() { watch?.abort(); watch = undefined; listeners.clear() },
  }
}

/** Host registrations are authoritative. Unchanged proxies retain active tasks. */
export function createTranslationDirectoryMirror(registry: TranslationRegistry, connection: PdfConnection, lifetime: AbortSignal) {
  const installed = new Map<string, { fingerprint: string; remove(): void }>()
  return {
    update(descriptors: readonly TranslationEngineDescriptor[]) {
      const next = new Set(descriptors.map(item => item.id))
      for (const [id, entry] of installed) if (!next.has(id)) { entry.remove(); installed.delete(id) }
      for (const descriptor of descriptors) {
        const fingerprint = JSON.stringify(descriptor), previous = installed.get(descriptor.id)
        if (previous?.fingerprint === fingerprint) continue
        previous?.remove()
        installed.set(descriptor.id, { fingerprint,
          remove: registry.register(createHostTranslationEngine(connection, lifetime, descriptor)) })
      }
    },
    dispose() { for (const entry of installed.values()) entry.remove(); installed.clear() },
  }
}
