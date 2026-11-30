import { requestEnvelopeSchema } from '../../../contracts/rpc/index.js'
import { readBoundedRequest, RequestTooLarge } from './transport.js'

/** The settings bootstrap is connection-authenticated, but has no resource session. */
export function createPdfInfoRoute(read: (payload: unknown, signal: AbortSignal) => unknown | Promise<unknown>, method = 'pdf.info',
  failure = { code: 'pdf/catalog-unavailable', message: 'Engine catalog request failed.' }) {
  return {
    path: `/api/${method}`, methods: ['POST'] as const, requestBody: 'streaming' as const,
    async fetch(request: Request): Promise<Response> {
      const headers = { 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' }
      const type = request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
      if (type !== 'application/json') return new Response('JSON required', { status: 415, headers })
      let input: unknown
      try { input = JSON.parse(await readBoundedRequest(request, 4096)) } catch (error) {
        return new Response(error instanceof RequestTooLarge ? 'Request too large' : 'Invalid JSON', {
          status: error instanceof RequestTooLarge ? 413 : request.signal.aborted ? 499 : 400, headers,
        })
      }
      // The V1 bootstrap request intentionally has no payload, unlike resource RPCs.
      const parsed = requestEnvelopeSchema.partial({ payload: true }).safeParse(input)
      if (!parsed.success || parsed.data.method !== method) {
        return new Response('Invalid RPC', { status: 400, headers })
      }
      try {
        return Response.json({ type: 'server-response', rpcId: parsed.data.rpcId,
          result: { ok: true, value: await read(parsed.data.payload, request.signal) },
        }, { headers })
      } catch {
        return Response.json({ type: 'server-response', rpcId: parsed.data.rpcId,
          result: { ok: false, error: failure },
        }, { headers, status: request.signal.aborted ? 499 : 200 })
      }
    },
  }
}
