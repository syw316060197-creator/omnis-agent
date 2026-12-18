import { computed, onBeforeUnmount, reactive, ref, shallowRef } from 'vue'
import type { AppSettings } from '../shared/types'
import { api, errorText } from './api'

function editable(settings: AppSettings) {
  return { maxParallel: settings.maxParallel, autoArchiveDays: settings.autoArchiveDays, codexModel: settings.codexModel, claudeModel: settings.claudeModel ?? '', geminiModel: settings.geminiModel ?? '', deepseekModel: settings.deepseekModel ?? '', delegationEngines: [...(settings.delegationEngines ?? [])], maxCollaborationTasks: settings.maxCollaborationTasks ?? 0, delegationTokenBudget: settings.delegationTokenBudget ?? 0, defaultEngineId: settings.defaultEngineId ?? 'auto', defaultTimeoutSeconds: settings.defaultTimeoutSeconds ?? 600 }
}
export function useSettingsDefaults(initial: AppSettings, onSaved: () => void = () => {}, request: typeof api = api) {
  const draft = reactive(editable(initial)), saving = ref(false), error = ref(''), notice = ref('')
  const baseline = shallowRef(editable(initial))
  let disposed = false
  const normalized = () => ({ maxParallel: Number(draft.maxParallel), autoArchiveDays: Number(draft.autoArchiveDays), codexModel: draft.codexModel.trim(), claudeModel: draft.claudeModel.trim(), geminiModel: draft.geminiModel.trim(), deepseekModel: draft.deepseekModel.trim(), delegationEngines: [...draft.delegationEngines], maxCollaborationTasks: Number(draft.maxCollaborationTasks), delegationTokenBudget: Number(draft.delegationTokenBudget), defaultEngineId: draft.defaultEngineId, defaultTimeoutSeconds: Number(draft.defaultTimeoutSeconds) })
  const dirty = computed(() => JSON.stringify(normalized()) !== JSON.stringify(baseline.value))
  function sync(settings: AppSettings) {
    if (dirty.value || saving.value) return
    baseline.value = editable(settings); Object.assign(draft, editable(settings))
  }
  async function save() {
    if (saving.value || disposed) return null
    const body = normalized()
    error.value = ''; notice.value = ''
    if (!Number.isInteger(body.defaultTimeoutSeconds) || body.defaultTimeoutSeconds < 1 || body.defaultTimeoutSeconds > 3600) { error.value = '任务时限须为 1–3600 秒的整数。'; return null }
    if (!Number.isInteger(body.maxParallel) || body.maxParallel < 1 || body.maxParallel > 16) { error.value = '同时执行的任务数须为 1–16。'; return null }
    if (!Number.isInteger(body.autoArchiveDays) || body.autoArchiveDays < 0 || body.autoArchiveDays > 365) { error.value = '自动归档天数须为 0–365 的整数。'; return null }
    if (!Number.isSafeInteger(body.maxCollaborationTasks) || body.maxCollaborationTasks < 0) { error.value = '子任务上限须为非负整数，0 表示不限条数。'; return null }
    if (!Number.isInteger(body.delegationTokenBudget) || body.delegationTokenBudget < 0 || body.delegationTokenBudget > 10_000_000) { error.value = '协作 Token 预算须为 0–10000000 的整数，0 表示不限制。'; return null }
    if (body.delegationEngines.some(id => !['codex', 'claude', 'gemini', 'deepseek', 'openai'].includes(id)) || new Set(body.delegationEngines).size !== body.delegationEngines.length) { error.value = '请选择有效且不重复的委派工具。'; return null }
    for (const [name, model] of [['Codex', body.codexModel], ['Claude Code', body.claudeModel], ['Gemini CLI', body.geminiModel], ['DeepSeek Harness', body.deepseekModel]]) {
      if (model.length > 200 || model.startsWith('-') || /[\s\u0000-\u001f\u007f-\u009f]/u.test(model)) { error.value = `${name} 模型 ID 不能以连字符开头、超过 200 个字符或包含空白和控制字符。`; return null }
    }
    saving.value = true
    try {
      const data = await request<AppSettings>('/settings', { method: 'PATCH', body })
      if (disposed) return null
      baseline.value = editable(data); Object.assign(draft, editable(data)); notice.value = '设置已保存。'; onSaved(); return data
    } catch (cause) { if (!disposed) error.value = errorText(cause); return null }
    finally { if (!disposed) saving.value = false }
  }
  onBeforeUnmount(() => { disposed = true })
  return { draft, saving, error, notice, dirty, save, sync }
}
