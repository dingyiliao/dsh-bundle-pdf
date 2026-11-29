import assert from 'node:assert/strict'
import test from 'node:test'
import { EMBEDDING_TEST_METHOD } from '../../../../../src/contracts/embedding-check.ts'
import { createEmbeddingTestApi } from '../../../../../src/surfaces/client/adapters/remote/embedding-check.ts'

test('embedding server check calls the stateless RPC method with optional caller signal and validates responses', async () => {
  const requests: unknown[][] = []
  let status: 'available' | 'disabled' | 'not-configured' | 'unavailable' = 'available'
  const lifetime = new AbortController()
  const api = createEmbeddingTestApi({ rpc: { async call(...input) {
    requests.push(input)
    return { ok: true, value: { status } }
  } } }, lifetime.signal)
  assert.deepEqual(await api.test(), { status: 'available' })
  assert.deepEqual(requests[0]!.slice(0, 3), ['/api', EMBEDDING_TEST_METHOD, {}])
  assert.equal(requests[0]![3], lifetime.signal)

  status = 'not-configured'
  const caller = new AbortController()
  assert.deepEqual(await api.test(caller.signal), { status: 'not-configured' })
  assert.notEqual(requests[1]![3], lifetime.signal)
  assert.ok(requests[1]![3] instanceof AbortSignal)

  const failing = createEmbeddingTestApi({ rpc: { async call() {
    return { ok: false, error: { code: 'pdf/embedding-test-failed', message: 'Connection refused' } }
  } } }, lifetime.signal)
  await assert.rejects(failing.test(), { code: 'pdf/embedding-test-failed', message: 'Connection refused' })
})
