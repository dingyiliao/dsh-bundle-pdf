import type React from 'react'
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { ConfigForm as DshConfigForm, ConfigFormSnapshot as DshConfigFormSnapshot } from '@deepseek-ai/dsh-client-ui-settings/client'
import { defaultSettings, effectiveTranslationEngine, type PdfSettings } from '../../../shared/contracts.js'
import { migrateEngineConfigurations, migrateImageEngine } from '../../../shared/engine-configuration-migration.js'
import { defaultExplanationPromptTemplate, explanationTemplateIssue,
  MAX_EXPLANATION_INSTRUCTION_LENGTH } from '../../../shared/explanation-template.js'
import { configuredModelRoute, engineBinding, modelRouteConfigurationFields, validateEngineConfiguration,
  type EngineCatalogSnapshot, type EngineConfiguration, type EngineConfigurations, type EngineDescriptor,
  type EngineKind } from '../../../engines/spi/index.js'
import type { ModelOptionsStore } from '../adapters/remote/model-options.js'
import type { SettingsLocaleKey } from './locales.js'
import { waitForSettingsAcknowledgement } from './settings-ack.js'
import { mergeSettingsValue } from './settings-draft-merge.js'

// `mode` was removed from DSH's snapshot. Keep only the stable public fields so
// the editor works with both older and newer Host connections.
export type ConfigFormSnapshot = Pick<DshConfigFormSnapshot<PdfSettings>,
  'status' | 'value' | 'base' | 'user' | 'revision' | 'writable'>
/** The PDF settings card uses only these operations of DSH's public form. */
export type ConfigForm = Pick<DshConfigForm<PdfSettings>, 'subscribe' | 'mutate'> & {
  getSnapshot(): ConfigFormSnapshot
}
export interface SettingsProps {
  form: ConfigForm
  t: (key: string) => string
  translationEngines: readonly { id: string; label: string }[]
  engineCatalog?: EngineCatalogSnapshot
  modelOptions?: ModelOptionsStore
  translationModelOptions?: ModelOptionsStore
  rebuildRetrievalIndex?: (signal: AbortSignal) => Promise<void>
  testEmbedding?: (signal: AbortSignal) => Promise<{ status: 'available' | 'disabled' | 'not-configured' | 'unavailable' }>
}

export const promptFields = ['explanationGeneralInstruction', 'explanationTextInstruction', 'explanationImageInstruction'] as const
export const fields = ['ocrEngine', 'imageEngine', 'embeddingEngine', 'engineConfigurations', 'translationEngine', 'translationTimeoutMs', 'historyCapacity', ...promptFields,
  'explanationPromptTemplate'] as const
export type Field = typeof fields[number]
export const fieldHints: Partial<Record<Field, SettingsLocaleKey>> = {
  ocrEngine: 'settings.ocrHelp', imageEngine: 'settings.imageHelp', translationEngine: 'settings.translationHelp',
  embeddingEngine: 'settings.embeddingHelp',
  translationTimeoutMs: 'settings.translationTimeoutHelp', historyCapacity: 'settings.historyHelp',
}

type Draft = Record<Field, string>
interface Editor {
  source: Draft; draft: Draft; revision: number | undefined; conflict: boolean; unsets: Field[]
  sourceModes: Record<ModelKind, ModelMode>
  modes: Record<ModelKind, ModelMode>
}

export const modelEngines = { image: 'dsh-vision', translation: 'dsh-model' } as const
export type ModelKind = keyof typeof modelEngines
export type ModelMode = 'follow' | 'specified'

export const modelRouteKeys = modelRouteConfigurationFields().map(field => field.key)
const modelKinds = Object.keys(modelEngines) as ModelKind[]
function modelModes(draft: Draft): Editor['modes'] {
  const configs: EngineConfigurations = JSON.parse(draft.engineConfigurations)
  const mode = (kind: ModelKind): ModelMode => {
    const binding = configs[kind]?.[modelEngines[kind]]
    return configuredModelRoute(binding) ? 'specified' : 'follow'
  }
  return { image: mode('image'), translation: mode('translation') }
}
const unavailableModelOptions: ReturnType<ModelOptionsStore['getSnapshot']> = { status: 'error' }

function useModelDirectory(options?: ModelOptionsStore) {
  const subscribe = useCallback((listener: () => void) => options?.subscribe(listener) ?? (() => {}), [options])
  const getSnapshot = useCallback(() => options?.getSnapshot() ?? unavailableModelOptions, [options])
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}

function toDraft(settings: PdfSettings): Draft {
  const complete = { ...defaultSettings, ...settings }
  complete.translationEngine = effectiveTranslationEngine(complete.translationEngine)
  complete.imageEngine = migrateImageEngine(complete.imageEngine!, complete.engineConfigurations)
  return Object.fromEntries(fields.map(field => [field, field === 'engineConfigurations'
    ? JSON.stringify(migrateEngineConfigurations(complete.engineConfigurations, settings.imageEngine)) : String(complete[field])])) as Draft
}
function isDirty(editor: Editor | null): boolean {
  return editor !== null && (editor.unsets.length > 0 || fields.some(field => editor.source[field] !== editor.draft[field])
    || modelKinds.some(kind => editor.draft[engineFieldsByKind[kind]] === modelEngines[kind] && editor.modes[kind] !== editor.sourceModes[kind]))
}
function acceptedEditor(snapshot: ConfigFormSnapshot): Editor | null {
  if (snapshot.value === undefined) return null
  const draft = toDraft(snapshot.value)
  const modes = modelModes(draft)
  return { source: draft, draft: { ...draft }, revision: snapshot.revision, conflict: false, unsets: [], sourceModes: modes, modes }
}

const engineFieldsByKind = { ocr: 'ocrEngine', image: 'imageEngine', translation: 'translationEngine', embedding: 'embeddingEngine' } as const
interface Submission { editor: Editor; accepted: Draft; fields: readonly Field[]; kinds: readonly EngineKind[] }
function rebaseEditor(editor: Editor, snapshot: ConfigFormSnapshot, submission?: Submission): Editor {
  const accepted = acceptedEditor(snapshot)
  if (!accepted) return editor
  let conflict = editor.conflict
  const draft = { ...editor.draft }
  for (const field of fields) {
    const base = editor.source[field], local = editor.draft[field], remote = accepted.source[field]
    if (field === 'engineConfigurations') {
      const before = JSON.parse(base as string), current = JSON.parse(local as string), latest = JSON.parse(remote as string)
      const acknowledged = submission && JSON.parse(submission.editor.draft.engineConfigurations)
      const committed = submission && JSON.parse(submission.accepted.engineConfigurations)
      const result: EngineConfigurations = {}
      for (const kind of Object.keys(engineFieldsByKind) as EngineKind[]) {
        const merged = mergeSettingsValue(before[kind], current[kind], latest[kind],
          submission?.kinds.includes(kind) ? { value: acknowledged[kind], accepted: committed[kind] } : undefined)
        if (merged.value !== undefined) result[kind] = merged.value as EngineConfigurations[EngineKind]
        conflict ||= merged.conflict
      }
      draft.engineConfigurations = JSON.stringify(result)
    } else {
      const merged = mergeSettingsValue(base, local, remote,
        submission?.fields.includes(field) ? { value: submission.editor.draft[field], accepted: submission.accepted[field] } : undefined)
      Object.assign(draft, { [field]: merged.value })
      conflict ||= merged.conflict
    }
  }
  const modes = { ...accepted.modes }
  for (const kind of modelKinds) {
    const modeSubmitted = submission && (submission.fields.includes(engineFieldsByKind[kind]) || submission.kinds.includes(kind))
    const baseline = modeSubmitted ? submission.editor.modes[kind] : editor.sourceModes[kind]
    if (editor.modes[kind] !== baseline) modes[kind] = editor.modes[kind]
  }
  return { ...accepted, draft, conflict, modes,
    unsets: editor.unsets.filter(field => !submission?.fields.includes(field) || !submission.editor.unsets.includes(field)
      || editor.draft[field] !== submission.editor.draft[field]) }
}

interface EditorOwner {
  editor: Editor | null; inFlight: boolean; queued: boolean; failed: boolean
  notice: string; error: string; submitted: boolean; version: number
  listeners: Set<() => void>; flush(): Promise<void>
  accepted?: Submission
}
// The ConfigForm, rather than its mounted settings view, owns pending writes.
// Weak keys retain failed edits for a reopened view without retaining dead connections.
const editors = new WeakMap<ConfigForm, EditorOwner>()
function editorFor(form: ConfigForm, snapshot: ConfigFormSnapshot): EditorOwner {
  let owner = editors.get(form)
  if (!owner) {
    owner = { editor: acceptedEditor(snapshot), inFlight: false, queued: false, failed: false,
      notice: '', error: '', submitted: false, version: 0, listeners: new Set(), async flush() {} }
    editors.set(form, owner)
  }
  return owner
}

export function useSettingsEditor(
  { form, translationEngines, engineCatalog, modelOptions, translationModelOptions, rebuildRetrievalIndex, testEmbedding }: Omit<SettingsProps, 't'>,
  tr: (key: SettingsLocaleKey) => string,
) {
  const snapshot = useSyncExternalStore(
    useCallback(listener => form.subscribe(listener), [form]),
    useCallback(() => form.getSnapshot(), [form]),
    useCallback(() => form.getSnapshot(), [form]),
  )
  const owner = useMemo(() => editorFor(form, snapshot), [form])
  useSyncExternalStore(useCallback(listener => { owner.listeners.add(listener); return () => { owner.listeners.delete(listener) } }, [owner]),
    useCallback(() => owner.version, [owner]), useCallback(() => owner.version, [owner]))
  const editor = owner.editor
  const { inFlight: saving, notice, error, submitted } = owner
  function updateOwner(change: Partial<EditorOwner>) {
    Object.assign(owner, change); owner.version++
    for (const listener of [...owner.listeners]) listener()
  }
  function setEditor(update: React.SetStateAction<Editor | null>) {
    const next = typeof update === 'function' ? update(owner.editor) : update
    if (next !== owner.editor) updateOwner({ editor: next })
  }
  const setSaving = (inFlight: boolean) => updateOwner({ inFlight })
  const setNotice = (notice: string) => updateOwner({ notice })
  const setError = (error: string) => updateOwner({ error })
  const setSubmitted = (submitted: boolean) => updateOwner({ submitted })
  const descriptors = (kind: EngineKind): readonly EngineDescriptor[] => engineCatalog?.engines[kind]
    ?? (kind === 'translation' ? translationEngines.filter(engine => engine.id !== 'none').map(engine => ({
      id: engine.id, name: engine.label, version: '1', execution: 'remote' as const,
      ...(engine.id === modelEngines.translation && { configurationFields: modelRouteConfigurationFields() }),
    })) : [])
  const specifying = (kind: ModelKind) => editor?.draft[engineFieldsByKind[kind]] === modelEngines[kind] && editor.modes[kind] === 'specified'
    && descriptors(kind).some(engine => engine.id === modelEngines[kind])
  const imageDirectory = useModelDirectory(specifying('image') ? modelOptions : undefined)
  const translationDirectory = useModelDirectory(specifying('translation') ? translationModelOptions : undefined)
  const directories = { image: imageDirectory, translation: translationDirectory }
  const [saveRequest, setSaveRequest] = useState(0)
  const immediateSave = useRef(false)
  const [rebuildingIndex, setRebuildingIndex] = useState(false)
  const [indexNotice, setIndexNotice] = useState('')
  const [indexError, setIndexError] = useState('')
  const [testingEmbedding, setTestingEmbedding] = useState(false)
  const [embeddingTest, setEmbeddingTest] = useState('')
  const [embeddingTestError, setEmbeddingTestError] = useState('')
  const embeddingRequest = useRef<AbortController | undefined>(undefined)
  const indexRequest = useRef<AbortController | undefined>(undefined)
  const formIdentity = useRef(form)
  const mounted = useRef(true)

  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  useEffect(() => {
    setRebuildingIndex(false); setIndexNotice(''); setIndexError(''); setTestingEmbedding(false); setEmbeddingTest(''); setEmbeddingTestError('')
    return () => { indexRequest.current?.abort(); indexRequest.current = undefined; embeddingRequest.current?.abort(); embeddingRequest.current = undefined }
  }, [form, rebuildRetrievalIndex])
  useEffect(() => { formIdentity.current = form }, [form])
  useEffect(() => () => { void owner.flush() }, [owner])
  useEffect(() => {
    if (snapshot.status !== 'ready' || snapshot.value === undefined) return
    if (owner.accepted && !owner.inFlight) {
      if (snapshot.revision === undefined || snapshot.revision <= owner.accepted.editor.revision!) return
      const submission = owner.accepted
      owner.accepted = undefined
      const rebased = owner.editor && rebaseEditor(owner.editor, snapshot, submission)
      setEditor(rebased)
      if (!isDirty(rebased)) {
        owner.failed = false; setError(''); setNotice(tr('settings.saved'))
      }
      return
    }
    setEditor(current => {
      if (owner.inFlight) return current
      if (current === null || !isDirty(current)) return acceptedEditor(snapshot)
      if (snapshot.revision !== current.revision) return rebaseEditor(current, snapshot)
      return current
    })
  }, [owner, snapshot])

  const dirty = isDirty(editor)
  useEffect(() => {
    if (!dirty) return
    const onUnload = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = '' }
    window.addEventListener('beforeunload', onUnload)
    return () => window.removeEventListener('beforeunload', onUnload)
  }, [dirty])

  const disabled = rebuildingIndex || snapshot.status !== 'ready' || !snapshot.writable || snapshot.revision === undefined
  function validateEditor(editor: Editor | null) {
    const validation: Partial<Record<Field, string>> = {}
    const invalidKinds = new Set<EngineKind>()
    const configurations: EngineConfigurations = editor ? JSON.parse(editor.draft.engineConfigurations) : {}
    const modelErrors: Partial<Record<ModelKind, string>> = {}
    if (editor) {
      const sourceConfigurations: EngineConfigurations = JSON.parse(editor.source.engineConfigurations)
      for (const field of ['translationTimeoutMs', 'historyCapacity'] as const) {
        const value = Number(editor.draft[field])
        if (!/^\d+$/.test(editor.draft[field]) || !Number.isSafeInteger(value) || value < 1) validation[field] = tr('settings.invalidNumber')
        if (field === 'translationTimeoutMs' && (value < 1000 || value > 600000)) {
          validation[field] = tr('settings.invalidTimeout')
        }
      }
      for (const [kind, field] of [['ocr', 'ocrEngine'], ['image', 'imageEngine'], ['translation', 'translationEngine'], ['embedding', 'embeddingEngine']] as const) {
        const touched = editor.draft[field] !== editor.source[field]
          || JSON.stringify(configurations[kind]?.[editor.draft[field]])
            !== JSON.stringify(sourceConfigurations[kind]?.[editor.source[field]])
        const descriptor = descriptors(kind).find(engine => engine.id === editor.draft[field])
        if (!descriptor && touched) { validation[field] = tr('settings.invalidEngine'); invalidKinds.add(kind) }
        if (descriptor && touched) {
          try { validateEngineConfiguration(descriptor, engineBinding(kind, descriptor.id, configurations).config) }
          catch { validation.engineConfigurations = tr('settings.engineConfigInvalid'); invalidKinds.add(kind) }
        }
      }
      for (const kind of modelKinds) {
        const id = modelEngines[kind], field = engineFieldsByKind[kind]
        if (editor.draft[field] !== id || editor.modes[kind] !== 'specified') continue
        const config = configurations[kind]?.[id] ?? {}, source = sourceConfigurations[kind]?.[id] ?? {}
        const touched = editor.modes[kind] !== editor.sourceModes[kind] || editor.draft[field] !== editor.source[field]
          || modelRouteKeys.some(key => config[key] !== source[key])
        if (!touched) continue
        const directory = directories[kind]
        const route = configuredModelRoute(config)
        const model = directory.catalog?.groups.find(group => group.id === route?.provider)?.models.find(item => item.id === route?.model)
        if (!model || directory.status !== 'ready') {
          modelErrors[kind] = tr(kind === 'image' ? 'settings.visionSelectionRequired' : 'settings.translationSelectionRequired')
        } else if (route?.reasoningEffort && !model.reasoning?.efforts.some(effort => effort.id === route.reasoningEffort)) {
          modelErrors[kind] = tr('settings.modelEffortInvalid')
        }
        if (modelErrors[kind]) invalidKinds.add(kind)
      }
      for (const field of promptFields) {
        if (editor.draft[field].length > MAX_EXPLANATION_INSTRUCTION_LENGTH) {
          validation[field] = tr('settings.invalidInstruction')
        }
      }
      if (explanationTemplateIssue(editor.draft.explanationPromptTemplate)) {
        validation.explanationPromptTemplate = tr('settings.invalidTemplate')
      }
    }
    return { validation, invalidKinds, configurations, modelErrors }
  }
  const { validation, configurations, modelErrors } = validateEditor(editor)

  const legacyPromptActive = !!editor && editor.draft.explanationPromptTemplate !== defaultExplanationPromptTemplate
    && promptFields.every(field => !editor.draft[field].trim())
  const remoteDraft = snapshot.value === undefined ? undefined : toDraft(snapshot.value)

  async function testEmbeddingServer() {
    if (!testEmbedding || disabled || dirty || !editor || editor.conflict || embeddingRequest.current) return
    const controller = new AbortController(), currentForm = form
    embeddingRequest.current = controller
    setTestingEmbedding(true); setEmbeddingTest(''); setEmbeddingTestError('')
    try {
      const result = await testEmbedding(controller.signal)
      if (mounted.current && !controller.signal.aborted && formIdentity.current === currentForm && embeddingRequest.current === controller) {
        setEmbeddingTest(tr(result.status === 'available' ? 'settings.embeddingAvailable' : result.status === 'disabled' ? 'settings.embeddingDisabled' : result.status === 'not-configured' ? 'settings.embeddingNotConfigured' : 'settings.embeddingUnavailable'))
      }
    } catch (failure) {
      if (mounted.current && !controller.signal.aborted && formIdentity.current === currentForm && embeddingRequest.current === controller) setEmbeddingTestError(`${tr('settings.embeddingTestFailed')}${failure instanceof Error ? failure.message : String(failure)}`)
    } finally {
      if (embeddingRequest.current === controller) { embeddingRequest.current = undefined; if (mounted.current) setTestingEmbedding(false) }
    }
  }

  async function rebuildIndex() {
    if (!rebuildRetrievalIndex || disabled || dirty || !editor || editor.conflict || indexRequest.current) return
    const controller = new AbortController(), currentForm = form
    indexRequest.current = controller
    setRebuildingIndex(true); setIndexNotice(''); setIndexError('')
    try {
      await rebuildRetrievalIndex(controller.signal)
      if (mounted.current && !controller.signal.aborted && formIdentity.current === currentForm
          && indexRequest.current === controller) setIndexNotice(tr('settings.indexRebuilt'))
    } catch (failure) {
      if (mounted.current && !controller.signal.aborted && formIdentity.current === currentForm
          && indexRequest.current === controller) {
        setIndexError(`${tr('settings.rebuildIndexFailed')}${failure instanceof Error ? failure.message : String(failure)}`)
      }
    } finally {
      if (indexRequest.current === controller) {
        indexRequest.current = undefined
        if (mounted.current) setRebuildingIndex(false)
      }
    }
  }

  function edit<F extends Field>(field: F, value: Draft[F]) {
    const splitPromptEdited = promptFields.some(prompt => prompt === field)
    setEditor(current => current && ({ ...current,
      draft: { ...current.draft, [field]: value,
        ...(splitPromptEdited && current.source.explanationPromptTemplate !== defaultExplanationPromptTemplate
          ? { explanationPromptTemplate: defaultExplanationPromptTemplate } : {}) },
      unsets: current.unsets.filter(key => key !== field
        && (!splitPromptEdited || key !== 'explanationPromptTemplate')) }))
    setNotice(''); setError('')
  }
  function requestSave(immediate = true) {
    immediateSave.current = immediate
    owner.failed = false
    setSaveRequest(value => value + 1)
  }
  function changeModelMode(kind: ModelKind, mode: ModelMode) {
    setEditor(current => {
      if (!current) return current
      const next: EngineConfigurations = JSON.parse(current.draft.engineConfigurations)
      const id = modelEngines[kind], saved = next[kind]?.[id]
      if (mode === 'follow' && saved && modelRouteKeys.some(key => Object.hasOwn(saved, key))) {
        const config = { ...saved }, bindings = { ...next[kind] }
        for (const key of modelRouteKeys) delete config[key]
        if (Object.keys(config).length) bindings[id] = config
        else delete bindings[id]
        if (Object.keys(bindings).length) next[kind] = bindings
        else delete next[kind]
      }
      return { ...current, modes: { ...current.modes, [kind]: mode },
        draft: { ...current.draft, engineConfigurations: JSON.stringify(next) },
        unsets: current.unsets.filter(field => field !== 'engineConfigurations') }
    })
    setNotice(''); setError('')
  }
  function changeModelConfiguration(kind: ModelKind, config: EngineConfiguration) {
    const current = owner.editor
    if (!current) return
    const next: EngineConfigurations = JSON.parse(current.draft.engineConfigurations)
    next[kind] = { ...next[kind], [modelEngines[kind]]: config }
    edit('engineConfigurations', JSON.stringify(next))
  }
  function useSplitPrompts() {
    setEditor(current => current && ({ ...current,
      draft: { ...current.draft, explanationPromptTemplate: defaultExplanationPromptTemplate },
      unsets: current.unsets.filter(key => key !== 'explanationPromptTemplate') }))
    setNotice(''); setError('')
    requestSave()
  }
  function loadLatest() {
    const latest = form.getSnapshot()
    if (latest.status !== 'ready') return
    setEditor(acceptedEditor(latest)); setError(''); setNotice(''); setSubmitted(false)
    owner.accepted = undefined
    owner.failed = false; owner.queued = false
  }
  function keepChanges() {
    const latest = form.getSnapshot()
    if (latest.status !== 'ready' || latest.value === undefined) return
    const source = toDraft(latest.value)
    const base = latest.base && typeof latest.base === 'object' ? latest.base as Partial<PdfSettings> : {}
    const defaults = toDraft({ ...defaultSettings, ...base })
    setEditor(current => {
      if (!current) return current
      const draft = Object.fromEntries(fields.map(field => [field, current.unsets.includes(field) ? defaults[field]
        : field === 'engineConfigurations' ? JSON.stringify(mergeSettingsValue(
          JSON.parse(current.source[field]), JSON.parse(current.draft[field]), JSON.parse(source[field])).value)
        : current.draft[field] !== current.source[field] ? current.draft[field] : source[field]])) as Draft
      const modes = modelModes(draft)
      for (const kind of modelKinds) {
        if (current.modes[kind] !== current.sourceModes[kind]) modes[kind] = current.modes[kind]
      }
      return { source, revision: latest.revision, conflict: false, unsets: current.unsets, draft, sourceModes: modelModes(source), modes }
    })
    setError(''); setNotice(tr('settings.keepHint'))
    requestSave()
  }
  function restoreDefaults() {
    const base = snapshot.base && typeof snapshot.base === 'object' ? snapshot.base as Partial<PdfSettings> : {}
    const defaults = toDraft({ ...defaultSettings, ...base })
    setEditor(current => current && ({ ...current, draft: defaults, unsets: [...fields], modes: modelModes(defaults) }))
    setError(''); setNotice(tr('settings.resetHint')); setSubmitted(false)
    requestSave()
  }
  async function save() {
    if (owner.inFlight) { owner.queued = true; return }
    const editor = owner.editor, latest = form.getSnapshot()
    if (!editor || owner.failed || !isDirty(editor) || editor.conflict || latest.status !== 'ready' || latest.value === undefined
      || !latest.writable || latest.revision === undefined) return
    if (owner.accepted) {
      owner.queued = true
      await runSave(finishAcceptance)
      return
    }
    setSubmitted(true)
    const { validation, invalidKinds, configurations } = validateEditor(editor)
    if (latest.revision !== editor.revision) {
      setEditor(current => current && rebaseEditor(current, latest))
      void owner.flush()
      return
    }
    const kinds = (Object.keys(engineFieldsByKind) as EngineKind[]).filter(kind => !invalidKinds.has(kind))
    const sourceConfigurations: EngineConfigurations = JSON.parse(editor.source.engineConfigurations)
    const nextConfigurations = { ...sourceConfigurations }
    for (const kind of kinds) {
      if (configurations[kind]) nextConfigurations[kind] = configurations[kind]
      else delete nextConfigurations[kind]
    }
    const captured = { ...editor, draft: { ...editor.draft, engineConfigurations: JSON.stringify(nextConfigurations) } }
    const selectedFields = fields.filter(field => {
      if (validation[field] && field !== 'engineConfigurations') return false
      const kind = (Object.keys(engineFieldsByKind) as EngineKind[]).find(kind => engineFieldsByKind[kind] === field)
      if (kind && invalidKinds.has(kind)) return false
      if (field === 'engineConfigurations' && invalidKinds.size && editor.unsets.includes(field)) return false
      return editor.unsets.includes(field) || captured.draft[field] !== editor.source[field]
    })
    if (!selectedFields.length) return
    const ops = selectedFields.map(field =>
      editor.unsets.includes(field) ? { op: 'unset' as const, path: [field] } : {
        op: 'set' as const, path: [field],
        value: field === 'translationTimeoutMs' || field === 'historyCapacity'
          ? Number(captured.draft[field]) : field === 'engineConfigurations'
            ? JSON.parse(captured.draft[field]) : captured.draft[field].trim(),
      })
    const expected = { ...latest.value } as Record<string, unknown>
    const inherited = { ...defaultSettings, ...(latest.base as Partial<PdfSettings>) }
    for (const operation of ops) {
      const field = operation.path[0]!
      expected[field] = operation.op === 'set' ? operation.value : inherited[field as keyof PdfSettings]
    }
    const acceptedDraft = toDraft(expected as unknown as PdfSettings)
    const submission: Submission = { editor: captured, accepted: acceptedDraft, fields: selectedFields,
      kinds: selectedFields.includes('engineConfigurations') ? kinds : [] }
    const user = latest.user && typeof latest.user === 'object' ? latest.user as Record<string, unknown> : {}
    const base = latest.base && typeof latest.base === 'object' ? latest.base as Record<string, unknown> : {}
    const currentDraft = toDraft(latest.value)
    const changedOps = ops.filter(operation => {
      const field = operation.path[0]!, value = operation.op === 'set' ? operation.value : base[field]
      const present = operation.op === 'set' || value !== undefined
      return Object.hasOwn(user, field) !== present || JSON.stringify(user[field]) !== JSON.stringify(value)
        || currentDraft[field] !== acceptedDraft[field]
    })
    if (!changedOps.length) {
      setEditor(previous => previous && rebaseEditor(previous, latest, submission))
      setNotice(tr('settings.saved'))
      return
    }
    await runSave(async () => {
      if (await form.mutate(changedOps, editor.revision)) {
        owner.accepted = submission
        await finishAcceptance()
      } else {
        owner.failed = true
        setEditor(previous => previous && rebaseEditor(previous, form.getSnapshot()))
        setError(tr('settings.refused'))
      }
    })
  }
  async function finishAcceptance() {
    const submission = owner.accepted!
    const current = await waitForSettingsAcknowledgement(form, submission.editor.revision!)
    setEditor(previous => previous && rebaseEditor(previous, current, submission))
    owner.accepted = undefined
    setNotice(tr('settings.saved'))
  }
  async function runSave(operation: () => Promise<void>) {
    setSaving(true); setError(''); setNotice('')
    try { await operation() }
    catch (cause) {
      owner.failed = true
      setError(`${tr('settings.failed')}${cause instanceof Error ? cause.message : String(cause)}`)
    } finally {
      setSaving(false)
      if (owner.queued && !owner.failed) { owner.queued = false; void owner.flush() }
    }
  }
  owner.flush = save
  useEffect(() => {
    if (owner.failed || !saveRequest) return
    if (immediateSave.current) { void owner.flush(); return }
    const timer = setTimeout(() => { void owner.flush() }, 400)
    return () => clearTimeout(timer)
  }, [saveRequest, owner, snapshot.status, snapshot.writable, engineCatalog, imageDirectory, translationDirectory])

  return {
    snapshot, editor, saving, notice, error, submitted, dirty, disabled,
    validation, configurations, modelErrors, legacyPromptActive, remoteDraft,
    rebuildingIndex, indexNotice, indexError, testingEmbedding, embeddingTest, embeddingTestError,
    descriptors, edit, requestSave, directories, changeModelMode, changeModelConfiguration,
    useSplitPrompts, loadLatest, keepChanges, restoreDefaults, testEmbeddingServer, rebuildIndex,
  }
}
