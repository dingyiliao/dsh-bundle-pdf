import { createReadStream } from 'node:fs'
import { mkdir, mkdtemp, open, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { parser, type Token } from 'stream-json/parser.js'
import { stringer } from 'stream-json/core/stringer.js'

async function syncDirectory(path: string) {
  if (process.platform === 'win32') return
  const handle = await open(path, 'r')
  try { await handle.sync() } finally { await handle.close() }
}

/** Stream even the base64 strings inside old records. Publish all keys at once so a partial table never shadows the old file. */
export async function migrateLegacyDraftTable(source: string, directory: string, name: string,
  validateKey: (key: string) => void, signal?: AbortSignal) {
  signal?.throwIfAborted()
  const parent = dirname(directory)
  await mkdir(parent, { recursive: true, mode: 0o700 })
  const staged = await mkdtemp(join(parent, '.drafts-'))
  try {
    await pipeline(createReadStream(source),
      parser.asStream({ streamKeys: false, streamNumbers: false, packStrings: false }),
      async (stream: AsyncIterable<Token>) => {
        const tokens = stream[Symbol.asyncIterator]()
        async function next() {
          const token = await tokens.next()
          if (token.done) throw Error('Unexpected end of legacy draft unit')
          return token.value
        }
        async function object(visit: (key: string) => Promise<void>) {
          if ((await next()).name !== 'startObject') throw Error('Invalid legacy draft table')
          for (;;) {
            const key = await next()
            if (key.name === 'endObject') return
            if (key.name !== 'keyValue') throw Error('Invalid legacy draft key')
            await visit(key.value)
          }
        }
        async function* value() {
          const encode = stringer({ useKeyValues: true, useNumberValues: true })
          let depth = 0, text = ''
          do {
            const token = await next()
            const part = encode(token)
            // JSON escapes preserve surrogate pairs even across output block boundaries.
            if (typeof part === 'string') text += part.replace(/[\uD800-\uDFFF]/g, ch => '\\u' + ch.charCodeAt(0).toString(16))
            if (token.name.startsWith('start')) depth++
            if (token.name.startsWith('end')) depth--
            if (text.length >= 64 * 1024) { yield text; text = '' }
          } while (depth > 0)
          if (text) yield text
        }
        async function skip() { for await (const _ of value()) { /* ignore undeclared fields */ } }
        let header = false, tables = false
        await object(async key => {
          if (key === 'unit') {
            let text = ''
            for await (const part of value()) text += part
            const stamp = JSON.parse(text)
            if (stamp?.name !== name || stamp.version !== 1) throw Error('Invalid legacy draft identity')
            header = true
          } else if (key === 'tables') {
            await object(async table => {
              if (table !== 'drafts') return skip()
              await object(async key => {
                validateKey(key)
                async function* record() {
                  yield '{"version":1,"record":'
                  yield* value()
                  yield '}'
                }
                await writeFile(join(staged, key + '.json'), record(), { mode: 0o600, flag: 'wx', flush: true, signal })
              })
            })
            tables = true
          } else await skip()
        })
        if (!(await tokens.next()).done || !header || !tables) throw Error('Invalid legacy draft unit')
      }, { signal })
    await syncDirectory(staged)
    signal?.throwIfAborted()
    await rename(staged, directory)
    await syncDirectory(parent)
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException)?.code) throw cause
    throw Object.assign(new Error('The saved PDF draft is damaged.', { cause }), { code: 'pdf/draft-damaged' })
  } finally { await rm(staged, { force: true, recursive: true }) }
}
