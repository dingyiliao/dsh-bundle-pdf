import type { SessionModelInfo } from './model-cache-identity.js'

export interface DshImageReference {
  attachmentId: string
  mediaType: string
  bytes: number
  width: number
  height: number
}

export interface DshImageAttachmentStore<M extends string = string> {
  saveImage(input: { data: Uint8Array; mediaType: M; name?: string }): Promise<DshImageReference>
}

export interface DshStreamChunk {
  type: string
  index?: number
  blockType?: string
  text?: string
  block?: { type: string; text?: string }
  reason?: { kind: string; failure?: { code: string; message: string } }
}

export interface DshVisionStreamLlm {
  resolveModelInfo(provider: string, model: string, signal?: AbortSignal): Promise<SessionModelInfo>
  stream(options: {
    provider: string
    model: string
    reasoningEffort?: string
    sessionId: string
    system: string
    messages: { role: 'user'; content: ({ type: 'text'; text: string } | { type: 'image'; attachment: DshImageReference })[] }[]
    maxTokens: number
    signal: AbortSignal
  }): AsyncIterable<DshStreamChunk>
}

export interface DshStreamErrors {
  invalidBlock(): Error
  tooManyBlocks(): Error
  limitExceeded(): Error
  incomplete(): Error
  toolCall(): Error
  invalidDelta(): Error
  invalidBlockText(): Error
}

export async function waitForAbort<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted()
  let onAbort!: () => void
  const cancelled = new Promise<never>((_, reject) => {
    onAbort = () => reject(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()
  })
  try { return await Promise.race([operation, cancelled]) }
  finally { signal.removeEventListener('abort', onAbort) }
}

/** Accumulate indexed DSH text blocks under strict count/character budgets and always close the iterator. */
export async function consumeDshTextStream(
  iterator: AsyncIterator<DshStreamChunk>,
  signal: AbortSignal,
  maxOutputCharacters: number,
  errors: DshStreamErrors,
): Promise<{ text: string; reason: DshStreamChunk['reason'] }> {
  const blocks = new Map<number, string>()
  let total = 0
  const setBlock = (index: number | undefined, value: string, append: boolean): void => {
    if (!Number.isSafeInteger(index) || index! < 0 || index! > 1_000_000) throw errors.invalidBlock()
    if (!blocks.has(index!) && blocks.size >= 128) throw errors.tooManyBlocks()
    const previous = blocks.get(index!) ?? ''
    const next = append ? previous + value : value
    total += next.length - previous.length
    if (total > maxOutputCharacters) throw errors.limitExceeded()
    blocks.set(index!, next)
  }
  try {
    while (true) {
      signal.throwIfAborted()
      const item = await waitForAbort(iterator.next(), signal)
      signal.throwIfAborted()
      if (item.done) throw errors.incomplete()
      const chunk = item.value
      if (chunk.type === 'tool-call-delta' || chunk.blockType === 'tool-call' || chunk.block?.type === 'tool-call') {
        throw errors.toolCall()
      }
      if (chunk.type === 'text-delta') {
        if (typeof chunk.text !== 'string') throw errors.invalidDelta()
        setBlock(chunk.index, chunk.text, true)
      } else if (chunk.type === 'block-end' && chunk.block?.type === 'text') {
        if (typeof chunk.block.text !== 'string') throw errors.invalidBlockText()
        setBlock(chunk.index, chunk.block.text, false)
      } else if (chunk.type === 'finish') {
        const text = [...blocks].sort(([a], [b]) => a - b).map(([, value]) => value).join('')
        return { text, reason: chunk.reason }
      }
    }
  } finally {
    try { void Promise.resolve(iterator.return?.()).catch(() => undefined) } catch { /* Ignore cleanup failure. */ }
  }
}
