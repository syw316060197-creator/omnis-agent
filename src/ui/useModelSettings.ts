import { computed, onBeforeUnmount, reactive, ref, shallowRef, watch } from 'vue'
import { GENERATION_CHECK_TIMEOUT_MS, type ApiModelProfile, type ApiProtocol, type ModelConfiguration, type ModelGenerationCheckResult, type ModelProbeResult } from '../shared/model-config'
import { modelConnectionIdentity, modelConnectionKey, modelSuccessTimestamp, type ModelConfigurationWithStatus, type ModelConnectionStatus, type ModelGenerationCheckWithStatus } from '../shared/model-connection-status'
import { api, ApiError, errorText } from './api'

interface ProfileEditor {
  name: string; baseUrl: string; model: string; protocol: ApiProtocol; apiKey: string; clearApiKey: boolean
  contextTokens: number; inputUsdPerMillionTokens: string | number; outputUsdPerMillionTokens: string | number
  lowCostModel: string; lowCostContextTokens: string | number; lowCostInputUsdPerMillionTokens: string | number; lowCostOutputUsdPerMillionTokens: string | number; useLowCostModelForReadOnly: boolean
}
const DEFAULT_CONTEXT_TOKENS = 100_000
const MAX_USD_PER_MILLION_TOKENS = 1_000_000
const blankEditor = (): ProfileEditor => ({ name: '', baseUrl: '', model: '', protocol: 'chat-completions', apiKey: '', clearApiKey: false, contextTokens: DEFAULT_CONTEXT_TOKENS, inputUsdPerMillionTokens: '', outputUsdPerMillionTokens: '', lowCostModel: '', lowCostContextTokens: '', lowCostInputUsdPerMillionTokens: '', lowCostOutputUsdPerMillionTokens: '', useLowCostModelForReadOnly: false })

function connectionUrl(value: string): URL | null {
  try {
    const url = new URL(value)
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && !url.search && !url.hash ? url : null
  } catch { return null }
}

export function useModelSettings(onSaved: () => void = () => {}, request: typeof api = api) {
  const config = shallowRef<ModelConfiguration | null>(null)
  const selectedId = ref<string | null>(null), editor = reactive(blankEditor())
  const backup = reactive({ backupProfileId: '', allowReadOnlyBackup: false })
  const roles = reactive({ archivistModel: '', toolsmithModel: '', childAnalysisModel: '' })
  const loading = ref(false), busy = ref(''), error = ref(''), notice = ref('')
  const probe = shallowRef<ModelProbeResult | null>(null), probing = ref(false), probeError = ref('')
  const generationCheck = shallowRef<ModelGenerationCheckResult | null>(null), checkingGeneration = ref(false), generationError = ref('')
  const connectionHistory = shallowRef<ModelConnectionStatus[]>([])
  let loadVersion = 0, probeVersion = 0, disposed = false, probeController: AbortController | null = null
  let generationVersion = 0, generationController: AbortController | null = null
  const selectedProfile = computed(() => config.value?.profiles.find(profile => profile.id === selectedId.value) ?? null)
  const readOnly = computed(() => selectedProfile.value?.source === 'environment')
  const activeProfile = computed(() => config.value?.profiles.find(profile => profile.id === config.value?.activeProfileId) ?? null)
  const backupProfiles = computed(() => config.value?.profiles.filter(profile => profile.source === 'saved' && profile.id !== config.value?.activeProfileId) ?? [])
  const savedProfileCount = computed(() => config.value?.profiles.filter(profile => profile.source === 'saved').length ?? 0)
  const selectedConnectionStatus = computed(() => {
    const identity = editorConnectionIdentity()
    return identity ? connectionHistory.value.find(status => modelConnectionKey(status) === modelConnectionKey(identity)) ?? null : null
  })
  const editorDirty = computed(() => {
    if (readOnly.value) return false
    const profile = selectedProfile.value
    return editor.name.trim() !== (profile?.name ?? '') || editor.baseUrl.trim() !== (profile?.baseUrl ?? '') || editor.model.trim() !== (profile?.model ?? '') || editor.protocol !== (profile?.protocol ?? 'chat-completions') || editor.contextTokens !== (profile?.contextTokens ?? DEFAULT_CONTEXT_TOKENS) || textValue(editor.inputUsdPerMillionTokens).trim() !== rateText(profile?.pricing?.inputUsdPerMillionTokens) || textValue(editor.outputUsdPerMillionTokens).trim() !== rateText(profile?.pricing?.outputUsdPerMillionTokens) || editor.lowCostModel.trim() !== (profile?.lowCostModel ?? '') || textValue(editor.lowCostContextTokens).trim() !== rateText(profile?.lowCostContextTokens) || textValue(editor.lowCostInputUsdPerMillionTokens).trim() !== rateText(profile?.lowCostPricing?.inputUsdPerMillionTokens) || textValue(editor.lowCostOutputUsdPerMillionTokens).trim() !== rateText(profile?.lowCostPricing?.outputUsdPerMillionTokens) || editor.useLowCostModelForReadOnly !== (profile?.useLowCostModelForReadOnly ?? false) || !!editor.apiKey.trim() || editor.clearApiKey
  })
  const testBlocker = computed(() => {
    const profile = selectedProfile.value
    if (readOnly.value && profile?.id !== config.value?.activeProfileId) return '请先启用此环境连接。'
    if (!connectionUrl(editor.baseUrl.trim())) return '请填写有效的 API 地址。'
    const hasKey = !editor.clearApiKey && (!!editor.apiKey.trim() || (!!profile?.apiKeyConfigured && !originChanged.value))
    if (!hasKey) return '请填写 API 密钥。'
    return editor.model.trim() ? '' : '请选择模型或输入模型 ID。'
  })
  const canCheckGeneration = computed(() => !!config.value && !loading.value && !busy.value && !probing.value && !checkingGeneration.value && !testBlocker.value)
  const rolesDirty = computed(() => !!config.value && (roles.archivistModel.trim() !== config.value.archivistModel || roles.toolsmithModel.trim() !== config.value.toolsmithModel || roles.childAnalysisModel.trim() !== (config.value.childAnalysisModel ?? '')))
  const backupDirty = computed(() => !!config.value && (backup.backupProfileId !== (config.value.backupProfileId ?? '') || backup.allowReadOnlyBackup !== (config.value.allowReadOnlyBackup ?? false)))
  const originChanged = computed(() => {
    const previous = selectedProfile.value, nextUrl = connectionUrl(editor.baseUrl.trim())
    return !!previous && !!nextUrl && connectionUrl(previous.baseUrl)?.origin !== nextUrl.origin
  })

  function textValue(value: string | number): string { return String(value) }
  function rateText(value: number | null | undefined): string { return value === null || value === undefined ? '' : String(value) }
  function rateValue(value: string | number): number | null { const text = textValue(value); return text.trim() ? Number(text) : null }
  function validRate(value: string | number): boolean {
    const text = textValue(value)
    if (!text.trim()) return true
    const number = Number(text)
    return Number.isFinite(number) && number >= 0 && number <= MAX_USD_PER_MILLION_TOKENS
  }

  function safeError(cause: unknown, replacementKey = editor.apiKey.trim()) {
    const message = errorText(cause)
    return replacementKey ? message.split(replacementKey).join('[密钥已隐藏]') : message
  }
  function editorConnectionIdentity() {
    return modelConnectionIdentity({ profileId: selectedId.value ?? 'draft', baseUrl: editor.baseUrl.trim(), model: editor.model.trim(), protocol: editor.protocol })
  }
  function mergeConnectionHistory(value: unknown) {
    if (!Array.isArray(value)) return
    const merged = new Map(connectionHistory.value.map(status => [modelConnectionKey(status), status]))
    for (const item of value) {
      const identity = modelConnectionIdentity(item)
      if (!identity) continue
      const key = modelConnectionKey(identity), previous = merged.get(key), status = { ...identity, ...previous }
      for (const category of ['lastTestSuccessAt', 'lastConversationSuccessAt'] as const) {
        const timestamp = modelSuccessTimestamp(item[category])
        if (timestamp && (!status[category] || status[category]! < timestamp)) status[category] = timestamp
      }
      if (status.lastTestSuccessAt || status.lastConversationSuccessAt) merged.set(key, status)
    }
    connectionHistory.value = [...merged.values()].slice(-200)
  }
  function invalidateProbe() {
    probeVersion++; probeController?.abort(); probeController = null
    probe.value = null; probeError.value = ''; probing.value = false
  }
  function invalidateGeneration() {
    generationVersion++; generationController?.abort(); generationController = null
    generationCheck.value = null; generationError.value = ''; checkingGeneration.value = false
  }
  watch(() => [editor.baseUrl, editor.apiKey, editor.clearApiKey], invalidateProbe, { flush: 'sync' })
  watch([selectedId, config, () => editor.baseUrl, () => editor.protocol, () => editor.apiKey, () => editor.clearApiKey, () => editor.model], invalidateGeneration, { flush: 'sync' })
  function resetEditor(profile: ApiModelProfile | null) {
    Object.assign(editor, profile ? {
      name: profile.name, baseUrl: profile.baseUrl, model: profile.model, protocol: profile.protocol ?? 'chat-completions', apiKey: '', clearApiKey: false,
      contextTokens: profile.contextTokens ?? DEFAULT_CONTEXT_TOKENS,
      inputUsdPerMillionTokens: rateText(profile.pricing?.inputUsdPerMillionTokens), outputUsdPerMillionTokens: rateText(profile.pricing?.outputUsdPerMillionTokens),
      lowCostModel: profile.lowCostModel ?? '', lowCostContextTokens: rateText(profile.lowCostContextTokens), lowCostInputUsdPerMillionTokens: rateText(profile.lowCostPricing?.inputUsdPerMillionTokens), lowCostOutputUsdPerMillionTokens: rateText(profile.lowCostPricing?.outputUsdPerMillionTokens),
      useLowCostModelForReadOnly: profile.useLowCostModelForReadOnly ?? false,
    } : blankEditor())
  }
  function selectProfile(id: string | null) {
    if (busy.value || disposed) return
    selectedId.value = id
    resetEditor(selectedProfile.value); invalidateProbe(); error.value = ''; notice.value = ''
  }
  function preferredProfile(data: ModelConfiguration): string | null {
    return data.profiles.find(profile => profile.id === data.activeProfileId)?.id ?? data.profiles[0]?.id ?? null
  }
  function resetRoles(data: ModelConfiguration) { roles.archivistModel = data.archivistModel; roles.toolsmithModel = data.toolsmithModel; roles.childAnalysisModel = data.childAnalysisModel ?? '' }
  function resetBackup(data: ModelConfiguration) { backup.backupProfileId = data.backupProfileId ?? ''; backup.allowReadOnlyBackup = data.allowReadOnlyBackup ?? false }
  async function refresh() {
    if (busy.value || disposed) return
    const version = ++loadVersion
    loading.value = true; error.value = ''
    try {
      const data = await request<ModelConfigurationWithStatus>('/model-config')
      if (disposed || version !== loadVersion) return
      mergeConnectionHistory(data.connectionStatus)
      const preserveEditor = !!config.value && editorDirty.value && (selectedId.value === null || data.profiles.some(profile => profile.id === selectedId.value))
      const preserveRoles = rolesDirty.value
      const preserveBackup = backupDirty.value
      config.value = data
      if (!preserveEditor) {
        selectedId.value = data.profiles.some(profile => profile.id === selectedId.value) ? selectedId.value : preferredProfile(data)
        resetEditor(selectedProfile.value)
      }
      if (!preserveRoles) resetRoles(data)
      if (!preserveBackup) resetBackup(data)
    } catch (cause) { if (!disposed && version === loadVersion) error.value = safeError(cause) }
    finally { if (!disposed && version === loadVersion) loading.value = false }
  }
  function validateConnection(): boolean {
    if (!connectionUrl(editor.baseUrl.trim())) { error.value = '请输入 http 或 https 连接地址，不要包含账号、查询参数或 #。'; return false }
    if (originChanged.value && selectedProfile.value?.apiKeyConfigured && !editor.apiKey.trim() && !editor.clearApiKey) {
      error.value = '连接地址已更换主机，请重新输入密钥，或明确清除已保存的密钥。'; return false
    }
    return true
  }
  async function mutate(label: string, path: string, method: string, body: unknown, apply: (data: ModelConfiguration) => void, message: string | ((data: ModelConfiguration) => string)) {
    if (!config.value || busy.value || checkingGeneration.value || disposed) return null
    const preserveBackupDraft = backupDirty.value
    loadVersion++; loading.value = false; busy.value = label; error.value = ''; notice.value = ''
    if (probing.value || label === 'delete') invalidateProbe()
    invalidateGeneration()
    const replacementKey = editor.apiKey.trim()
    try {
      const data = await request<ModelConfigurationWithStatus>(path, { method, ...(body === undefined ? {} : { body }) })
      if (disposed) return null
      mergeConnectionHistory(data.connectionStatus)
      config.value = data; apply(data); if (!preserveBackupDraft || label === 'backup') resetBackup(data); notice.value = typeof message === 'function' ? message(data) : message; onSaved()
      return data
    } catch (cause) { if (!disposed) error.value = safeError(cause, replacementKey); return null }
    finally { if (!disposed) busy.value = '' }
  }
  async function saveProfile(activate = false) {
    if (readOnly.value) { error.value = '环境连接只读。请新建连接来保存自己的设置。'; return null }
    const name = editor.name.trim() || (!selectedProfile.value ? editor.model.trim().slice(0, 80) : '')
    if (!editor.model.trim()) { error.value = '请选择模型或输入模型 ID。'; return null }
    if (!name) { error.value = '请填写连接名称。'; return null }
    if (activate && !editor.apiKey.trim()) { error.value = '请填写 API 密钥后再启用。'; return null }
    if (!Number.isInteger(editor.contextTokens) || editor.contextTokens < 1024 || editor.contextTokens > 2_000_000) { error.value = '上下文长度必须是 1024 到 2000000 之间的整数 tokens。'; return null }
    const lowCostContextTokensText = textValue(editor.lowCostContextTokens)
    const lowCostContextTokens = lowCostContextTokensText.trim() ? Number(lowCostContextTokensText) : null
    if (lowCostContextTokens !== null && (!Number.isInteger(lowCostContextTokens) || lowCostContextTokens < 1024 || lowCostContextTokens > 2_000_000)) { error.value = '低成本模型上下文必须是 1024 到 2000000 之间的整数 tokens，或留空跟随当前连接。'; return null }
    if (![editor.inputUsdPerMillionTokens, editor.outputUsdPerMillionTokens, editor.lowCostInputUsdPerMillionTokens, editor.lowCostOutputUsdPerMillionTokens].every(validRate)) { error.value = '模型价格必须是每百万 tokens 的非负数字，留空表示未知。'; return null }
    const lowCostModel = editor.lowCostModel.trim()
    if (lowCostModel.length > 200 || /[\u0000-\u001f\u007f-\u009f]/.test(lowCostModel) || (editor.useLowCostModelForReadOnly && !lowCostModel)) { error.value = '请填写有效的低成本模型 ID 后，再启用只读任务路由。'; return null }
    if (!validateConnection()) return null
    const profile = selectedProfile.value
    if (!profile && savedProfileCount.value >= 20) { error.value = '最多保存 20 个连接，请先删除不再使用的连接。'; return null }
    const previousIds = new Set(config.value?.profiles.map(item => item.id))
    const key = editor.apiKey.trim()
    const testedConnection = selectedConnectionStatus.value
    const directory = probe.value?.ok ? probe.value : null
    const probedUrl = connectionUrl(editor.baseUrl.trim())?.href.replace(/\/+$/, '')
    const body = {
      name, baseUrl: editor.baseUrl.trim(), model: editor.model.trim(), protocol: editor.protocol,
      ...(!profile && activate ? { activate: true } : {}),
      contextTokens: editor.contextTokens,
      pricing: { inputUsdPerMillionTokens: rateValue(editor.inputUsdPerMillionTokens), outputUsdPerMillionTokens: rateValue(editor.outputUsdPerMillionTokens) },
      lowCostModel: lowCostModel || null,
      lowCostContextTokens: lowCostModel ? lowCostContextTokens : null,
      lowCostPricing: lowCostModel ? { inputUsdPerMillionTokens: rateValue(editor.lowCostInputUsdPerMillionTokens), outputUsdPerMillionTokens: rateValue(editor.lowCostOutputUsdPerMillionTokens) } : null,
      useLowCostModelForReadOnly: editor.useLowCostModelForReadOnly,
      ...(key ? { apiKey: key } : profile && editor.clearApiKey ? { clearApiKey: true } : {}),
    }
    return mutate('profile', profile ? `/model-config/profiles/${encodeURIComponent(profile.id)}` : '/model-config/profiles', profile ? 'PATCH' : 'POST', body, data => {
      selectedId.value = profile?.id ?? (activate ? data.activeProfileId : data.profiles.find(item => item.source === 'saved' && !previousIds.has(item.id))?.id ?? null)
      const saved = selectedProfile.value
      resetEditor(saved)
      const savedIdentity = editorConnectionIdentity()
      if (testedConnection?.lastTestSuccessAt && savedIdentity && savedIdentity.baseUrl === testedConnection.baseUrl && savedIdentity.model === testedConnection.model && savedIdentity.protocol === testedConnection.protocol) {
        mergeConnectionHistory([{ ...savedIdentity, lastTestSuccessAt: testedConnection.lastTestSuccessAt }])
      }
      if (directory && saved && saved.baseUrl === probedUrl && (!key || saved.apiKeyConfigured)) probe.value = directory
    }, data => data.activeProfileId === selectedId.value ? '连接已保存并启用。' : '连接已保存。点击「启用连接」后即可使用。')
  }
  function activateProfile(id: string | null) {
    return mutate('activate', '/model-config', 'PATCH', { activeProfileId: id }, () => {}, id === null ? 'API 连接已停用。' : '连接已启用，将用于新的 API 任务。')
  }
  async function deleteProfile() {
    const profile = selectedProfile.value
    if (!profile || profile.source === 'environment') { error.value = '环境连接只读，无法在这里删除。'; return null }
    return mutate('delete', `/model-config/profiles/${encodeURIComponent(profile.id)}`, 'DELETE', undefined, data => {
      selectedId.value = preferredProfile(data); resetEditor(selectedProfile.value)
    }, data => data.activeProfileId === null ? '连接已删除。API 连接已停用，请选择要使用的连接。' : '连接已删除。')
  }
  function saveRoles() {
    const childAnalysisModel = roles.childAnalysisModel.trim()
    if ((childAnalysisModel && childAnalysisModel.startsWith('-')) || roles.childAnalysisModel.length > 128 || /[\u0000-\u001f\u007f-\u009f]/.test(roles.childAnalysisModel)) { error.value = '子分析模型 ID 不能以连字符开头，且不得超过 128 个字符或包含控制字符。'; return null }
    return mutate('roles', '/model-config', 'PATCH', { archivistModel: roles.archivistModel.trim(), toolsmithModel: roles.toolsmithModel.trim(), childAnalysisModel }, resetRoles, '整理、能力生成与子分析的模型设置已保存。')
  }
  function saveBackupSettings() {
    if (!config.value || busy.value || disposed) return null
    if (backup.backupProfileId && !backupProfiles.value.some(profile => profile.id === backup.backupProfileId)) { error.value = '请选择一个已保存且未启用的备用连接。'; return null }
    if (backup.allowReadOnlyBackup && !backup.backupProfileId) { error.value = '先选择备用连接，再明确授权只读安全请求切换到该服务。'; return null }
    return mutate('backup', '/model-config', 'PATCH', { backupProfileId: backup.backupProfileId || null, allowReadOnlyBackup: backup.allowReadOnlyBackup }, resetBackup, '备用连接设置已保存。跨服务只会用于明确授权的只读安全请求。')
  }
  async function probeModels() {
    if (!config.value || busy.value || probing.value || checkingGeneration.value || disposed) return
    error.value = ''; probeError.value = ''
    if (!readOnly.value && !validateConnection()) return
    invalidateProbe()
    const version = ++probeVersion, controller = new AbortController()
    probeController = controller; probing.value = true
    const profile = selectedProfile.value, replacementKey = editor.apiKey.trim()
    const body = readOnly.value ? { profileId: profile!.id } : {
      ...(profile && !editor.clearApiKey && !originChanged.value ? { profileId: profile.id } : {}),
      baseUrl: editor.baseUrl.trim(), ...(replacementKey ? { apiKey: replacementKey } : {}),
    }
    try {
      const result = await request<ModelProbeResult>('/model-config/models', { method: 'POST', body, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15000)]) })
      if (disposed || version !== probeVersion) return
      probe.value = { ...result, message: safeError(new Error(result.message), replacementKey) }
    } catch (cause) { if (!disposed && version === probeVersion) probeError.value = safeError(cause, replacementKey) }
    finally { if (!disposed && version === probeVersion) { probing.value = false; probeController = null } }
  }
  async function checkGeneration() {
    if (disposed || checkingGeneration.value) return
    if (!canCheckGeneration.value) return
    invalidateGeneration()
    const version = ++generationVersion, controller = new AbortController()
    const profile = selectedProfile.value, replacementKey = editor.apiKey.trim()
    const identity = editorConnectionIdentity()
    // Allow the server to return its own timeout result before aborting the HTTP request.
    const deadline = AbortSignal.timeout(GENERATION_CHECK_TIMEOUT_MS + 5_000)
    const useActive = !!profile && profile.id === config.value?.activeProfileId && !editorDirty.value
    const body = useActive ? { profileId: profile.id } : {
      baseUrl: editor.baseUrl.trim(), protocol: editor.protocol, model: editor.model.trim(),
      ...(replacementKey ? { apiKey: replacementKey } : { profileId: profile?.id }),
    }
    generationController = controller; checkingGeneration.value = true
    try {
      const result = await request<ModelGenerationCheckWithStatus>(useActive ? '/model-config/check-generation' : '/model-config/test-connection', {
        method: 'POST', body, signal: AbortSignal.any([controller.signal, deadline]),
      })
      if (disposed || version !== generationVersion) return
      if (typeof result.ok !== 'boolean' || typeof result.message !== 'string') throw new Error('Invalid check response')
      generationCheck.value = { ok: result.ok, message: safeError(new Error(result.message), replacementKey) }
      if (result.ok) {
        if (Array.isArray(result.connectionStatus)) mergeConnectionHistory(result.connectionStatus)
        const completedAt = modelSuccessTimestamp(result.completedAt)
        if (identity && completedAt) mergeConnectionHistory([{ ...identity, lastTestSuccessAt: completedAt }])
        else if (identity && !Array.isArray(result.connectionStatus)) mergeConnectionHistory([{ ...identity, lastTestSuccessAt: new Date().toISOString() }])
      }
    } catch (cause) {
      if (!disposed && version === generationVersion) {
        generationError.value = deadline.aborted || (cause instanceof Error && cause.name === 'TimeoutError') ? '连接测试超时，未收到测试结果。可以稍后再试。'
          : cause instanceof ApiError && cause.status === 401 ? '登录认证已失效，请重新登录后再测试。'
          : cause instanceof ApiError && cause.status === 403 ? '当前登录无权进行测试，请检查访问权限。'
          : cause instanceof ApiError && cause.status === 429 ? '测试请求受限，请稍后手动重试。'
          : cause instanceof ApiError && cause.status === 409 ? '已有生成测试正在进行，请等待结果后再试。'
          : '测试未完成，请检查连接后再试。'
      }
    } finally { if (!disposed && version === generationVersion) { checkingGeneration.value = false; generationController = null } }
  }
  onBeforeUnmount(() => { disposed = true; loadVersion++; invalidateProbe(); invalidateGeneration(); editor.apiKey = '' })
  return { config, selectedId, selectedProfile, activeProfile, readOnly, savedProfileCount, selectedConnectionStatus, editor, editorDirty, originChanged, roles, rolesDirty, backup, backupProfiles, backupDirty, loading, busy, error, notice, probe, probing, probeError, generationCheck, checkingGeneration, generationError, testBlocker, canCheckGeneration, refresh, selectProfile, saveProfile, activateProfile, deleteProfile, saveRoles, saveBackupSettings, probeModels, checkGeneration }
}
