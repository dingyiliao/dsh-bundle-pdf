import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { existsSync } from 'node:fs'
import { type Context } from '@deepseek-ai/cordis'
import { type ToolExecutionInput, type ToolExecutionResult } from '@deepseek-ai/dsh-tools'
import { expect } from 'vitest'

export { assertFixtureInventory, captureStableAria, compareOrRefreshGolden, launchWebScaffold, seedSession, watchConsole, webSnapshotMode } from '../../../../deepseek-harness/apps/web/tests/scaffold.ts'
export { expandOwningTurnProcess, newEnglishPage, openSettings, saveFailureShot } from '../../../../deepseek-harness/apps/web/tests/support.ts'

export const ROOT = fileURLToPath(new URL('../../../', import.meta.url))

export const DSH_ROOT = join(ROOT, '..', 'deepseek-harness')

export const SESSION = join(DSH_ROOT, 'snapshots', 'web', 'seeded-history', 'session.v3.jsonl')

export const EXPECTED = join(ROOT, 'tests', 'expected', 'web-pdf')

export async function executeScaffoldTool(tools: Pick<Context['tools'], 'execute'>, input: ToolExecutionInput): Promise<ToolExecutionResult> {
  const batch = await tools.execute({ signal: input.signal, agent: input.agent,
    calls: [{ type: 'tool-call', id: input.callId, name: input.name, arguments: JSON.stringify(input.arguments) }] })
  expect(batch.results).toHaveLength(1)
  expect(batch.results[0]!.callId).toBe(input.callId)
  return batch.results[0]!.result
}

export const MODEL_FIXTURE = join(DSH_ROOT, 'apps/web/tests/fixtures/model-badge/session.v4.jsonl')
export const MODEL_FIXTURE_AVAILABLE = existsSync(MODEL_FIXTURE)
