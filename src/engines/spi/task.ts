/** Track an in-flight engine operation with caller cancellation, deadline and disposal cleanup. */
export async function runEngineTask<T, P>(
  tasks: Map<AbortController, P>,
  provider: P,
  signal: AbortSignal | undefined,
  timeoutMs: number,
  errors: { cancelled(reason: unknown): unknown; timeout(): Error; wrap?(error: unknown): unknown },
  operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController()
  tasks.set(controller, provider)
  const abort = () => controller.abort(errors.cancelled(signal?.reason))
  const timer = setTimeout(() => controller.abort(errors.timeout()), timeoutMs)
  signal?.addEventListener('abort', abort, { once: true })
  if (signal?.aborted) abort()
  let rejectAbort: (() => void) | undefined
  try {
    controller.signal.throwIfAborted()
    const cancellation = new Promise<never>((_, reject) => {
      rejectAbort = () => reject(controller.signal.reason)
      controller.signal.addEventListener('abort', rejectAbort, { once: true })
    })
    return await Promise.race([operation(controller.signal), cancellation])
  } catch (error) {
    if (controller.signal.aborted) throw controller.signal.reason
    throw errors.wrap ? errors.wrap(error) : error
  } finally {
    clearTimeout(timer); signal?.removeEventListener('abort', abort)
    if (rejectAbort) controller.signal.removeEventListener('abort', rejectAbort)
    tasks.delete(controller)
  }
}

/** Bound availability probes too: a removed plugin must not retain a hanging RPC. */
export function engineProbe<T, P>(tasks: Map<AbortController, P>, provider: P, signal: AbortSignal,
  errors: { cancelled(): Error; timeout(): Error }, operation: (signal: AbortSignal) => Promise<T>): Promise<T> {
  return runEngineTask(tasks, provider, signal, 30_000,
    { cancelled: () => errors.cancelled(), timeout: errors.timeout }, operation)
}
