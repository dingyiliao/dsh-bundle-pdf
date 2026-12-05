import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { draftSchema } from '../../src/layers/document/working-copy/index.ts'

export const spec = defineDomain({ name: 'pdf_drafts_0000000000000000', version: 1, layout: 'per-record',
  tables: { drafts: domainTable(draftSchema) } })

/** Mount the real Loader, routing facility and JSON backend with an isolated root. */
export async function draftJsonHost(path: string) {
  const host = new Context()
  await host.plugin(Loader, { baseUrl: import.meta.url })
  await host.loader.root.update([
    { id: 'storage', name: '@deepseek-ai/dsh-storage' },
    { id: 'files', name: '@deepseek-ai/dsh-storage-json', config: { root: path } },
    { id: 'domains', name: '@deepseek-ai/dsh-storage-domain', config: { backend: 'json' } },
  ])
  await host.loader.await()
  const reader = host.plugin({ inject: ['storageDomain', 'loader'], apply() {} })
  await reader
  return { ctx: reader.ctx, close: () => host.fiber.dispose() }
}
