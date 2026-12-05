import assert from 'node:assert/strict'
import test from 'node:test'
import { createHostTranslations, type TranslationHostContext } from '../../../../src/layers/facade/translation/host-translations.ts'
import { defaultSettings } from '../../../../src/shared/contracts.ts'
import { translationContextLimit, TranslationError } from '../../../../src/engines/translation/sdk/types.ts'
import { createHostTranslationEngine } from '../../../../src/surfaces/client/adapters/remote/translation-api.ts'
import type { EngineConfiguration } from '../../../../src/engines/spi/types.ts'
import type { DshTranslationGenerateOptions } from '../../../../src/engines/translation/backends/session-model.ts'

const input = { sessionId: 'session', engineId: 'dsh-model', text: 'A complete sentence.',
  sourceLanguage: 'auto', targetLanguage: 'zh', timeoutMs: 30_000 }
const agent = { session: { id: 'session', header: {} } }
const signal = () => new AbortController().signal
const hasCode = (code: string) => (error: unknown) => error instanceof TranslationError && error.code === code

/** Real Host/registry/Client composition, with a controlled model stream rather
 * than a semantic-quality assertion about any actual model. */
function controlledModelHost(outputs: readonly object[]) {
  const requests: Array<{ text: string; nearby_text?: { before: string; after: string }; mode?: unknown }> = []
  const context = {
    get(key: string) {
      if (key !== 'llm') return undefined
      return { async *stream(options: { messages: Array<{ content: Array<{ text: string }> }> }) {
        const response = outputs[requests.length]
        assert.ok(response, 'the controlled stream has a response for every request')
        requests.push(JSON.parse(options.messages[0]!.content[0]!.text))
        yield { type: 'text-delta', index: 0, text: JSON.stringify(response) }
        yield { type: 'finish', reason: { kind: 'stop' } }
      } }
    },
    sessionController: { async resolveAgent() { return { agent: { session: {
      requestHeader: () => ({ config: { provider: 'test', model: 'test' } }),
    } } } } },
  } as unknown as TranslationHostContext
  const host = createHostTranslations(context, 'test', () => defaultSettings)
  const client = createHostTranslationEngine({ rpc: { async call(_path, method, payload, active) {
    assert.equal(method, 'pdf.translation')
    assert.ok(active)
    return { ok: true, value: await host.dispatch('session', payload as Record<string, unknown>, agent, active) }
  } } }, signal(), { id: 'dsh-model', name: 'DSH Model', version: '1', execution: 'remote' })
  return { host, client, requests }
}

test('Host translation dispatch rejects payloads attempting to borrow a different session', async () => {
  const translations = createHostTranslations({ get() { return undefined },
    sessionController: { async resolveAgent() { throw new Error('must not resolve') } },
  } as unknown as TranslationHostContext, 'test', () => defaultSettings)
  try {
    await assert.rejects(translations.dispatch('session', { ...input, sessionId: 'other' }, agent, signal()),
      hasCode('invalid-request'))
    await assert.rejects(translations.dispatch('session', { ...input,
      context: { sessionId: 'other' } }, agent, signal()), hasCode('invalid-request'))
  } finally { translations.registry.dispose() }
})

test('Host translation reports invalid context fields safely and retains the shared boundary', async () => {
  const translations = createHostTranslations({ get() { return undefined },
    sessionController: { async resolveAgent() { throw new Error('must not resolve') } },
  } as unknown as TranslationHostContext, 'test', () => defaultSettings)
  try {
    for (const side of ['selectionBefore', 'selectionAfter'] as const) {
      const privateText = 'private source context '.repeat(translationContextLimit)
      await assert.rejects(translations.dispatch('session', { ...input,
        context: { sessionId: 'session', [side]: privateText.slice(0, translationContextLimit + 1) } }, agent, signal()), error => {
        assert.ok(error instanceof TranslationError)
        assert.equal(error.code, 'invalid-request')
        assert.match(error.message, new RegExp(`context\\.${side} \\(too_big\\)`))
        assert.doesNotMatch(error.message, /private source|A complete sentence/)
        return true
      })
    }
  } finally { translations.registry.dispose() }
})

test('Host translation does not return output after its active model settings change', async () => {
  let settings = { ...defaultSettings }
  let updated = settings
  const context = {
    get(key: string) {
      if (key !== 'llm') return undefined
      return { async *stream() {
        yield { type: 'text-delta', index: 0, text: '{"kind":"sentence","translation":"译文。"}' }
        settings = updated
        yield { type: 'finish', reason: { kind: 'stop' } }
      } }
    },
    sessionController: { async resolveAgent() { return { agent: { session: {
      requestHeader: () => ({ config: { provider: 'test', model: 'test' } }),
    } } } } },
  } as unknown as TranslationHostContext
  const translations = createHostTranslations(context, 'test', () => settings)
  try {
    for (updated of [{ ...defaultSettings, translationTimeoutMs: 31_000 },
      { ...defaultSettings, engineConfigurations: { translation: { 'dsh-model': { provider: 'another', model: 'model' } } } }]) {
      settings = defaultSettings
      await assert.rejects(translations.dispatch('session', input, agent, signal()), hasCode('stale-result'))
    }
  } finally { translations.registry.dispose() }
})

test('Host translation resolves a session without a header through the configured default model', async () => {
  let called = false
  const context = {
    get(key: string) {
      if (key === 'agentDefaultModel') return { currentSelection() {
        called = true
        return { provider: 'default-provider', model: 'default-model' }
      } }
      if (key === 'llm') return { async *stream(options: { provider: string; model: string }) {
        assert.equal(options.provider, 'default-provider')
        assert.equal(options.model, 'default-model')
        yield { type: 'text-delta', index: 0, text: '{"kind":"sentence","translation":"译文。"}' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      } }
      return undefined
    },
    sessionController: { async resolveAgent() { return { agent: { session: {} } } } },
  } as unknown as TranslationHostContext
  const translations = createHostTranslations(context, 'test', () => defaultSettings)
  try {
    const result = await translations.dispatch('session', input, agent, signal())
    assert.equal((result as { text: string }).text, '译文。')
    assert.equal(called, true)
  } finally { translations.registry.dispose() }
})

test('Host translation reports absent or failing default model selection as not configured', async () => {
  for (const selection of [undefined, { currentSelection() { throw new Error('private model lookup') } }]) {
    const context = {
      get(key: string) {
        if (key === 'agentDefaultModel') return selection
        if (key === 'llm') return { async *stream() { throw new Error('must not stream') } }
        return undefined
      },
      sessionController: { async resolveAgent() { return { agent: { session: {} } } } },
    } as unknown as TranslationHostContext
    const translations = createHostTranslations(context, 'test', () => defaultSettings)
    try {
      await assert.rejects(translations.dispatch('session', input, agent, signal()), hasCode('not-configured'))
    } finally { translations.registry.dispose() }
  }
})

test('Host translation maps a missing session to its own error contract without model inference', async () => {
  const host = createHostTranslations({
    get(key: string) { return key === 'llm' ? { async *stream() { assert.fail('must not run inference') } } : undefined },
    sessionController: { async resolveAgent() { return { error: new Error('private session failure') } } },
  } as unknown as TranslationHostContext, 'test', () => defaultSettings)
  try {
    await assert.rejects(host.dispatch('session', input, agent, signal()), error => {
      assert.ok(error instanceof TranslationError)
      assert.equal(error.code, 'not-configured')
      assert.equal(error.message, 'The PDF session is unavailable.')
      return true
    })
  } finally { host.registry.dispose() }
})

test('translation consumes the shared pending model route and preserves explicit reasoning effort', async () => {
  const host = createHostTranslations({
    get(key: string) {
      if (key === 'sessionProjections') return { stateOf: () => ({ pending: {
        provider: 'pending-provider', model: 'pending-model', reasoningEffort: 'high',
      } }) }
      if (key === 'llm') return { async *stream(options: { provider: string; model: string; reasoningEffort: string }) {
        assert.deepEqual([options.provider, options.model, options.reasoningEffort],
          ['pending-provider', 'pending-model', 'high'])
        yield { type: 'text-delta', index: 0, text: '{"kind":"sentence","translation":"译文。"}' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      } }
      return undefined
    },
    sessionController: { async resolveAgent() { return { agent: { session: {
      requestHeader: () => ({ config: { provider: 'previous-provider', model: 'previous-model' } }),
    } } } } },
  } as unknown as TranslationHostContext, 'test', () => defaultSettings)
  try { assert.equal((await host.dispatch('session', input, agent, signal()) as { text: string }).text, '译文。') }
  finally { host.registry.dispose() }
})

test('Host translation authenticates explicit routes and never substitutes the session model or its effort', async () => {
  let configuration: EngineConfiguration = { provider: ' pinned ', model: ' text ', reasoningEffort: ' low ' }
  let sessionOpen = true, sessionReads = 0, selections = 0
  const calls: unknown[] = []
  const host = createHostTranslations({
    get(key: string) {
      if (key === 'sessionProjections') {
        selections++
        return { stateOf: () => ({ pending: { provider: 'conversation', model: 'chat', reasoningEffort: 'high' } }) }
      }
      if (key === 'llm') return { async *stream({ provider, model, reasoningEffort }: DshTranslationGenerateOptions) {
        calls.push([provider, model, reasoningEffort])
        if (model === 'removed') {
          yield { type: 'finish', reason: { kind: 'error', failure: { code: 'UNKNOWN_MODEL' } } }
          return
        }
        yield { type: 'text-delta', index: 0, text: '{"kind":"sentence","translation":"ok"}' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      } }
      return undefined
    },
    sessionController: { async resolveAgent(id: string) {
      assert.equal(id, 'session')
      sessionReads++
      return sessionOpen ? { agent } : { error: new Error('session closed') }
    } },
  } as unknown as TranslationHostContext, 'fixture', () => ({ ...defaultSettings,
    engineConfigurations: { translation: { 'dsh-model': configuration } } }))
  // Client fields cannot replace an engine instance's Host-owned configuration.
  const translate = () => host.dispatch('session', { ...input, provider: 'client', model: 'client' }, agent, signal())
  try {
    await translate()
    configuration = { provider: 'pinned', model: 'text' }
    await translate()
    configuration = { provider: 'pinned', model: 'removed' }
    await assert.rejects(translate(), hasCode('engine-unavailable'))
    sessionOpen = false
    await assert.rejects(translate(), hasCode('not-configured'))
    assert.equal(sessionReads, 4)
    assert.equal(selections, 0)
    assert.deepEqual(calls, [['pinned', 'text', 'low'], ['pinned', 'text', undefined], ['pinned', 'removed', undefined]])
    sessionOpen = true
    for (configuration of [{ provider: 'pinned' }, { model: 'text' }]) {
      await assert.rejects(translate(), hasCode('not-configured'))
    }
    assert.equal(calls.length, 3)
    configuration = { provider: ' ', model: '', reasoningEffort: 'low' }
    await translate()
    assert.equal(selections, 1)
    assert.deepEqual(calls.at(-1), ['conversation', 'chat', 'high'])
  } finally { host.registry.dispose() }
})

test('model repair metadata crosses the authenticated Host, registry and Client boundary without replacing the selected text', async () => {
  const interpretation = { text: 'abstraction', kind: 'completion' as const, certainty: 'tentative' as const,
    explanation: 'The nearby discussion makes this a plausible completion.' }
  const { host, client, requests } = controlledModelHost([{ kind: 'word', pronunciation: null,
    meanings: [{ partOfSpeech: '名词', meaning: '抽象',
      example: 'Abstraction hides detail.', exampleTranslation: '抽象隐藏细节。' }], interpretation }])
  try {
    const result = await client.translate({ text: 'btracti', sourceLanguage: 'auto', targetLanguage: 'zh',
      context: { sessionId: 'session', selectionBefore: 'A useful ', selectionAfter: ' hides implementation details.' },
      signal: signal(), timeoutMs: 30_000, maxOutputCharacters: 32768 }, {})
    assert.deepEqual(result.interpretation, interpretation)
    assert.equal(result.detail?.kind, 'word')
    assert.equal(result.detail?.meanings[0]!.meaning, '抽象')
    assert.equal(requests.length, 1)
    assert.equal(requests[0]!.text, 'btracti', 'the original selection remains the request source')
    assert.equal(requests[0]!.mode, undefined, 'the Client must not force a lexical mode')
    assert.deepEqual(requests[0]!.nearby_text, { before: 'A useful ', after: ' hides implementation details.' })
  } finally { host.registry.dispose() }
})

test('a controlled fragment translation crosses Host and wire without a recognition gate or source rewrite', async () => {
  const selected = 'reduces a tensor'
  const interpretation = { text: selected, kind: 'completion' as const, certainty: 'tentative' as const,
    explanation: 'A model-supplied explanation is carried without rejudging the source.' }
  const pronunciation = '/rɪˈdjuːsɪz ə ˈtensə/'
  const { host, client, requests } = controlledModelHost([
    { kind: 'sentence', translation: '对张量进行归约', interpretation },
    { kind: 'phrase', pronunciation, meanings: [{ partOfSpeech: '动词短语', meaning: '对张量进行归约',
      example: 'The operation reduces a tensor.', exampleTranslation: '此操作对张量进行归约。' }] },
  ])
  const request = { text: selected, sourceLanguage: 'auto', targetLanguage: 'zh',
    context: { sessionId: 'session' }, signal: signal(), timeoutMs: 30_000, maxOutputCharacters: 32768 }
  try {
    const sentence = await client.translate(request, {})
    assert.equal(sentence.text, '对张量进行归约')
    assert.deepEqual(sentence.interpretation, interpretation, 'SDK passes even same-text metadata without a semantic veto')
    assert.equal(sentence.detail, undefined)
    const phrase = await client.translate(request, {})
    assert.equal(phrase.detail?.kind, 'phrase')
    assert.equal(phrase.detail?.pronunciation, pronunciation)
    assert.deepEqual(requests.map(value => value.text), [selected, selected])
    assert.ok(requests.every(value => value.mode === undefined))
  } finally { host.registry.dispose() }
})
