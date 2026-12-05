import { useEffect } from 'react'
import { configuredModelRoute, type EngineConfiguration, type EngineJson } from '../../../engines/spi/index.js'
import type { ModelOptionsStore } from '../adapters/remote/model-options.js'
import type { SettingsLocaleKey } from './locales.js'
import type { ModelKind, ModelMode } from './use-settings-editor.js'

const selectionKey = (provider: string, model: string) => JSON.stringify([provider, model])

/** PDF-local model selection over DSH's read-only catalog; never changes the chat model. */
export function DshModelSettings({ kind, mode, config, options, directory, disabled, prefix, t, error,
  changeMode, changeConfig }: {
  kind: ModelKind
  mode: ModelMode
  config: EngineConfiguration
  options?: ModelOptionsStore
  directory: ReturnType<ModelOptionsStore['getSnapshot']>
  disabled: boolean
  prefix: string
  t(key: SettingsLocaleKey): string
  error?: string
  changeMode(mode: ModelMode): void
  changeConfig(config: EngineConfiguration): void
}) {
  useEffect(() => {
    if (mode === 'specified') void options?.refresh().catch(() => {})
  }, [mode, options])
  const groups = directory.catalog?.groups ?? []
  const choices = groups.flatMap(group => group.models.map(model => ({ group, model,
    key: selectionKey(group.id, model.id) })))
  const route = configuredModelRoute(config)
  const provider = route?.provider ?? '', model = route?.model ?? ''
  const key = provider && model ? selectionKey(provider, model) : ''
  const current = choices.find(choice => choice.key === key)
  const effort = route?.reasoningEffort ?? ''
  const efforts = current?.model.reasoning?.efforts ?? []
  const missingEffort = effort && !efforts.some(choice => choice.id === effort)
  const refresh = () => { void options?.refresh().catch(() => {}) }
  const control = 'dsh-pdf-settings-control'
  const labels = kind === 'image' ? 'settings.vision' : 'settings.translation'
  return <>
    <div className="dsh-pdf-settings-field">
      <label className="dsh-pdf-settings-label" htmlFor={`${prefix}-source`}>{t(`${labels}ModelSource`)}</label>
      <select id={`${prefix}-source`} className={control} disabled={disabled} value={mode}
        onChange={event => changeMode(event.target.value === 'specified' ? 'specified' : 'follow')}>
        <option value="follow">{t('settings.modelFollow')}</option>
        <option value="specified">{t('settings.modelSpecified')}</option>
      </select>
      {mode === 'follow' && <small className="dsh-pdf-settings-hint">{t(`${labels}FollowHelp`)}</small>}
    </div>
    {mode === 'specified' && <>
      <div className="dsh-pdf-settings-field">
        <div className="dsh-pdf-settings-field-heading">
          <label className="dsh-pdf-settings-label" htmlFor={`${prefix}-model`}>{t(`${labels}Model`)}</label>
          <button type="button" className="dsh-pdf-settings-quiet" disabled={disabled || directory.status === 'loading' || !options}
            onClick={refresh}>{t('settings.modelRefresh')}</button>
        </div>
        <select id={`${prefix}-model`} className={control} disabled={disabled || choices.length === 0}
          value={key} aria-invalid={Boolean(error)} aria-describedby={error ? `${prefix}-error` : undefined}
          onChange={event => {
            const selected = choices.find(choice => choice.key === event.target.value)
            if (!selected) return
            const next: Record<string, EngineJson> = { ...config, provider: selected.group.id, model: selected.model.id }
            delete next.reasoningEffort
            if (selected.model.reasoning?.defaultEffort) next.reasoningEffort = selected.model.reasoning.defaultEffort
            changeConfig(next)
          }}>
          {!current && <option value={key} disabled>{key
            ? `${t('settings.modelUnavailableModel')}: ${provider} / ${model}` : t(`${labels}ChooseModel`)}</option>}
          {groups.map(group => <optgroup key={group.id} label={group.name}>
            {group.models.map(item => <option key={item.id} value={selectionKey(group.id, item.id)}>{item.name}</option>)}
          </optgroup>)}
        </select>
        {(directory.status === 'idle' || directory.status === 'loading') && <small role="status" className="dsh-pdf-settings-hint">{t(`${labels}Loading`)}</small>}
        {directory.status === 'error' && <small role="status" className="dsh-pdf-settings-error">{t(`${labels}CatalogError`)}</small>}
        {!!directory.catalog?.failures.length && <small role="status" className="dsh-pdf-settings-hint">{t('settings.modelPartialCatalog')}</small>}
        {directory.status === 'ready' && choices.length === 0 && <small role="status" className="dsh-pdf-settings-hint">{t(`${labels}EmptyCatalog`)}</small>}
        {error && <small id={`${prefix}-error`} role="alert" className="dsh-pdf-settings-error">{error}</small>}
      </div>
      {(efforts.length > 0 || missingEffort) && <div className="dsh-pdf-settings-field">
        <label className="dsh-pdf-settings-label" htmlFor={`${prefix}-effort`}>{t('settings.modelEffort')}</label>
        <select id={`${prefix}-effort`} className={control} value={effort} disabled={disabled || !current}
          onChange={event => {
            const next: Record<string, EngineJson> = { ...config, provider, model }
            if (event.target.value) next.reasoningEffort = event.target.value
            else delete next.reasoningEffort
            changeConfig(next)
          }}>
          <option value="">{t('settings.modelDefaultEffort')}</option>
          {missingEffort && <option value={effort} disabled>{t('settings.modelUnavailableEffort')}: {effort}</option>}
          {efforts.map(choice => <option key={choice.id} value={choice.id}>{choice.name}</option>)}
        </select>
      </div>}
    </>}
  </>
}
