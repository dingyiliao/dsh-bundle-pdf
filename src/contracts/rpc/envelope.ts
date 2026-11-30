import { z } from 'zod'

export const PDF_ENDPOINT = 'pdf.dispatch.v2'

/** Host-authenticated caller identity passed from the RPC surface into PDF operations. */
export interface PdfAgent {
  readonly session: { readonly id: string; readonly header: { readonly cwd?: string } }
}

/** One domain operation dispatched through the authenticated PDF RPC endpoint. */
export type PdfDispatch = (
  sessionId: string,
  input: Record<string, unknown>,
  agent: PdfAgent,
  signal: AbortSignal,
) => Promise<unknown>

/** The Connection carrier authenticates this envelope before resource lookup. */
export const requestEnvelopeSchema = z.object({
  type: z.literal('client-request'),
  rpcId: z.string().min(1).max(256),
  method: z.string(),
  payload: z.unknown(),
}).passthrough()

export const rpcErrorSchema = z.object({ code: z.string(), message: z.string() })

/**
 * Build the single response envelope used by every typed remote route.
 *
 * The transport only knows that a successful value is unknown. Feature
 * adapters provide the route-specific value schema here instead of copying
 * the same `ok/error` union and accidentally drifting its error contract.
 */
export function rpcResponseSchema<
  T extends z.ZodType,
  E extends z.ZodType = typeof rpcErrorSchema,
>(value: T, error: E = rpcErrorSchema as unknown as E) {
  return z.discriminatedUnion('ok', [
    z.object({ ok: z.literal(true), value }),
    z.object({ ok: z.literal(false), error }),
  ])
}

export const responseSchema = rpcResponseSchema(z.unknown())

const anchor = z.object({ x: z.number().finite().min(0).max(1), y: z.number().finite().min(0).max(1) }).strict()

/** Shared location shape for reading-position RPC and durable V1 records. */
export const readingPositionSchema = z.object({
  page: z.number().int().min(1).max(100000), x: z.number().finite(), y: z.number().finite(),
  scale: z.number().finite().positive(), fit: z.enum(['custom', 'width', 'page']),
  viewportAnchor: anchor.optional(),
}).strict()

const binaryTag = Symbol('pdf.binary-response')

/** Internal binary response carried from a host operation to its RPC transport. */
export interface BinaryResult {
  [binaryTag]: true
  value: Record<string, unknown>
  bytes: Uint8Array
  mime: string
}

/** Uses the Connection multipart attachment codec; never Base64 JSON. */
export function binaryResult(value: Record<string, unknown>, bytes: Uint8Array, mime: string): BinaryResult {
  return { [binaryTag]: true, value: { ...value, bytes: null }, bytes, mime }
}

export function isBinaryResult(value: unknown): value is BinaryResult {
  return typeof value === 'object' && value !== null && binaryTag in value
}
