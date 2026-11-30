import { createHash } from 'node:crypto'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { engineCacheIdentity } from '../../spi/index.js'
import type { OcrProducerIdentity } from '../../../layers/derived/content/index.js'
import type { HostOcrBackend } from '../service/index.js'
import { normalizeTesseractOutput, OcrError, type OcrOutput } from '../sdk/index.js'

// Both Host entrances use the same pinned dispatcher, OEM 1, eng+chi_sim,
// empty initialize/recognize options, and normalizeTesseractOutput contract.
export const LOCAL_OCR_VERSION = 'tesseract.js/7.0.0;eng/1.0.0;chi_sim/1.0.0'
export const LOCAL_OCR_ATTESTATION = 'bundled-tesseract-7.0.0-eng-chi_sim-1.0.0-v1'
export const BUNDLED_LOCAL_OCR_PRODUCER: Readonly<OcrProducerIdentity> = Object.freeze({
  id: 'local-tesseract', version: LOCAL_OCR_VERSION, reusable: true,
  fingerprint: engineCacheIdentity({ id: 'local-tesseract', name: 'Local Tesseract OCR', version: LOCAL_OCR_VERSION,
    execution: 'local', capabilities: ['ocr-text'] }, {}, '', '', LOCAL_OCR_ATTESTATION,
  canonical => createHash('sha256').update(canonical).digest('hex')).fingerprint,
})

export interface TextRecovery {
  /** Only attested assets/configuration may share persistent recognition results. */
  readonly producer?: OcrProducerIdentity
  recognize(png: Uint8Array, width: number, height: number, signal: AbortSignal): Promise<OcrOutput>
  dispose(): Promise<void>
}

/** Lazy, local-only recognition; the page artifact owner coalesces and caches work. */
export function createLocalTextRecovery(assetRoot?: string): TextRecovery {
  const root = assetRoot ?? fileURLToPath(new URL(import.meta.url.endsWith('.ts')
    ? '../../../../dist/assets/ocr/' : './assets/ocr/', import.meta.url))
  const active = new Set<AbortController>()
  const threads = new Set<Promise<number>>()
  let closed = false
  return {
    ...(assetRoot === undefined ? { producer: BUNDLED_LOCAL_OCR_PRODUCER } : {}),
    async recognize(png, width, height, signal) {
      signal.throwIfAborted()
      if (closed) throw new Error('PDF text recovery is closed')
      const stop = new AbortController(); active.add(stop)
      const abort = AbortSignal.any([signal, stop.signal, AbortSignal.timeout(60000)])
      let worker: Worker
      try {
        worker = new Worker(join(root, 'text-recovery.mjs'), { execArgv: [],
          workerData: { core: join(root, 'core', 'tesseract-core-lstm.js') }, stdout: true, stderr: true })
      } catch {
        active.delete(stop)
        throw new Error('Local PDF text recovery could not start')
      }
      worker.stdout?.resume(); worker.stderr?.resume()
      const exited = new Promise<number>(resolve => { worker.once('exit', resolve) })
      threads.add(exited)
      let sequence = 0
      const request = (action: string, payload: object): Promise<unknown> => new Promise((resolve, reject) => {
        const jobId = String(++sequence)
        const cleanup = () => {
          worker.off('message', message); worker.off('error', error); worker.off('exit', exit)
          abort.removeEventListener('abort', cancel)
        }
        const error = () => { cleanup(); reject(new Error('Local PDF text recovery failed')) }
        const exit = () => error()
        const cancel = () => { cleanup(); reject(abort.reason) }
        const message = (value: { jobId?: string; status?: string; data?: unknown }) => {
          if (value.jobId !== jobId || value.status === 'progress') return
          cleanup()
          if (value.status === 'resolve') resolve(value.data)
          else reject(new Error('Local PDF text recovery failed'))
        }
        worker.on('message', message); worker.once('error', error); worker.once('exit', exit)
        abort.addEventListener('abort', cancel, { once: true })
        if (abort.aborted) { cancel(); return }
        worker.postMessage({ workerId: 'pdf-text-recovery', jobId, action, payload })
      })
      try {
        await request('load', { options: { lstmOnly: true, logging: false } })
        await request('loadLanguage', { langs: ['eng', 'chi_sim'], options: {
          langPath: join(root, 'lang'), cacheMethod: 'none', gzip: true, lstmOnly: true } })
        await request('initialize', { langs: ['eng', 'chi_sim'], oem: 1, config: {} })
        const output = await request('recognize', { image: png, options: {}, output: { text: true, blocks: true } })
        return normalizeTesseractOutput(output, width, height)
      } finally {
        active.delete(stop)
        await worker.terminate()
        await exited
        threads.delete(exited)
      }
    },
    async dispose() {
      closed = true
      for (const controller of active) controller.abort(new Error('PDF text recovery is unloading'))
      await Promise.allSettled([...threads])
    },
  }
}

/** The owner disposes the shared local worker adapter after unregistering this backend. */
export function createLocalTesseractOcrBackend(recovery: TextRecovery): HostOcrBackend {
  return {
    descriptor: { id: 'local-tesseract', name: 'Local Tesseract OCR', version: LOCAL_OCR_VERSION,
      execution: 'local', capabilities: ['ocr-text'], languages: ['auto', 'en', 'eng', 'zh', 'chi_sim'], geometry: ['block', 'line', 'word'], confidence: true },
    async availability(_sessionId, signal) { signal.throwIfAborted(); return { status: 'available' } },
    async cacheIdentity(_sessionId, signal) {
      signal.throwIfAborted()
      const producer = recovery.producer
      return producer?.reusable && producer.id === BUNDLED_LOCAL_OCR_PRODUCER.id
        && producer.version === BUNDLED_LOCAL_OCR_PRODUCER.version
        && producer.fingerprint === BUNDLED_LOCAL_OCR_PRODUCER.fingerprint ? LOCAL_OCR_ATTESTATION
        : { identity: recovery.producer?.fingerprint ?? 'unattested-text-recovery', reusable: false }
    },
    async recognize(request) {
      const signal = request.signal ?? new AbortController().signal
      signal.throwIfAborted()
      if (request.mediaType !== 'image/png') throw new OcrError('invalid-request', 'Local Tesseract OCR requires a PNG image.')
      if (request.languages.some(language => !['auto', 'en', 'eng', 'zh', 'chi_sim'].includes(language))) {
        throw new OcrError('not-configured', 'Local Tesseract OCR includes English and Simplified Chinese only.')
      }
      const bytes = request.image instanceof Uint8Array ? request.image : new Uint8Array(await request.image.arrayBuffer())
      signal.throwIfAborted()
      return recovery.recognize(bytes, request.width, request.height, signal)
    },
  }
}
