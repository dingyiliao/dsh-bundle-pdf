import type { HostWorkspaceSnapshot, WorkingCopyAgent, WorkingCopyFilePort } from '../../document/working-copy/index.js'
import { evidenceSha256 } from './provenance.js'

/** Host-only file read under the caller's session and filesystem policy.
 * The adapter returns an exact content digest, not a stat-derived version.
 */
export type FreshSourceRead = (sessionId: string, snapshot: HostWorkspaceSnapshot,
  signal: AbortSignal) => Promise<{ path: string; digest: string }>

/** Bridge the pure evidence check to the same session-scoped, policy-checked
 * file adapter used to open and save the working copy. No raw host fs bypass.
 */
export function freshSourceReader(files: Pick<WorkingCopyFilePort, 'read'>,
  agent: WorkingCopyAgent): FreshSourceRead {
  return async (sessionId, snapshot, signal) => {
    if (sessionId !== agent.session.id) throw Object.assign(new Error('PDF session identity changed'),
      { code: 'pdf/session-mismatch' })
    const source = await files.read(agent, snapshot.path, signal)
    return { path: source.path, digest: source.version }
  }
}

function stale(message: string): never {
  throw Object.assign(new Error(message), { code: 'pdf/stale-reader' })
}

/** A working copy can remain unchanged while its source is overwritten or removed. */
export async function assertFreshSource(sessionId: string, snapshot: HostWorkspaceSnapshot,
  readSource: FreshSourceRead, signal: AbortSignal, baselineDigest?: string): Promise<void> {
  signal.throwIfAborted()
  let current: Awaited<ReturnType<FreshSourceRead>>
  try { current = await readSource(sessionId, snapshot, signal) }
  catch {
    signal.throwIfAborted()
    return stale('The PDF source can no longer be verified; reopen the document')
  }
  signal.throwIfAborted()
  if (current.path !== snapshot.path || current.digest !== (baselineDigest ?? evidenceSha256(snapshot.bytes))) {
    stale('The PDF source changed outside this working copy; reopen the document')
  }
}
