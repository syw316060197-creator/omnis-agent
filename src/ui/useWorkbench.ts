import { computed, onBeforeUnmount, ref, watch } from 'vue'
import type { AppEvent, Bootstrap, Session, SessionDetail, SessionHistoryPage, TaskKind, Attachment, Turn, Workspace, CompletionCriteria } from '../shared/types'
import { chooseDefaultEngine } from '../shared/default-engine'
import { hasFixedGeminiModel } from '../shared/native-models'
import { api, ApiError, errorText } from './api'
import { createAttachmentManifest, createRefreshQueue, recoverAttachments, restoreCriteria, restoreAttachmentManifest, restoreAttachments, sameAttachmentManifest, SubmissionLedger, summarizeUsage, visibleSessions, type AttachmentManifestItem, type ChildEngineId, type PendingSubmission } from './state'
import { submitWithIdentity } from './submission'
import { localActionFor } from '../shared/local-action.js'
import { analysisChildEngineBlocker, automaticDelegationBlocker, childModelBlocker, codingCollaborationBlocker, defaultTaskKind, engineNames, taskKindBlocker } from './workbench'
import { appendHistory, refreshControls, refreshHistory } from './history'
import { useCollaboration } from './useCollaboration'

export interface LiveProgressStep { kind: string; label: string; at: string; output?: string; exitCode?: number | null; durationMs?: number | null }
const draftStorageKey = 'omnis.drafts.v1'
const composerStorageKey = 'omnis.composer.v2'

// Older clients submitted these defaults even for a plain greeting.
const legacyCriteria: Record<TaskKind, string> = { conversation: '回答问题；说明关键依据，并标出无法确认的事项。', analysis: '给出结论、支持结论的证据，以及主要限制或不确定项。', coding: '完成目标变更；说明改动文件、行为变化及实际运行的验证。', diagnostic: '说明检查范围、观察到的证据，以及未能检查的部分。' }
const criteriaSuggestions: Record<TaskKind, string> = {
  conversation: '例如，用三句话说明原因，并给出下一步建议。',
  analysis: '例如，列出结论和依据，标明还不能确定的地方。',
  coding: '例如，修复问题并提供测试结果。',
  diagnostic: '例如，说明检查范围、发现的问题和处理建议。',
}
export function hasExplicitCriteria(turn: Turn): boolean {
  const criteria = turn.completionCriteria
  if (!criteria) return false
  if (criteria.requiredFiles.length || (turn.acceptance && turn.acceptance.status !== 'pending')) return true
  const text = criteria.text.trim()
  return !!text && text !== legacyCriteria[turn.taskKind ?? defaultTaskKind(turn.engineId)]
}

export function useWorkbench() {
  const bootstrap = ref<Bootstrap | null>(null)
  const detail = ref<SessionDetail | null>(null)
  const authenticated = ref(false)
  const initialized = ref(false)
  const connection = ref<'connecting' | 'online' | 'reconnecting' | 'offline'>('connecting')
  const error = ref('')
  const busy = ref(false)
  const loadingSession = ref(false)
  const historyLoading = ref(false), historyError = ref('')
  const workspaceId = ref<string | null>(null)
  const sessionId = ref<string | null>(null)
  const archived = ref(false)
  const query = ref('')
  const prompt = ref('')
  const engineId = ref('')
  const taskKind = ref<TaskKind>('coding')
  const collaboration = ref(false)
  const autoDelegate = ref(false)
  const childEngineId = ref<ChildEngineId | ''>('')
  const childModel = ref('')
  const nestedAnalysis = ref(false)
  const attachments = ref<Attachment[]>([])
  const streamingDrafts = ref<Record<string, string>>({})
  const revision = ref(0)
  const pendingRevision = ref(0)
  const turnProgress = ref<Record<string, LiveProgressStep[]>>({})
  let localStore: Storage | undefined
  try { localStore = window.sessionStorage } catch { /* In-memory fallback. */ }
  const ledger = new SubmissionLedger(localStore)
  const drafts = new Map<string, string>()
  type ComposerDraft = { attachmentManifest: AttachmentManifestItem[]; attachmentsRequired: boolean; taskKind: TaskKind; engineId: string; collaboration: boolean; autoDelegate: boolean; childEngineId: ChildEngineId | ''; childModel: string; nestedAnalysis: boolean; completionCriteria?: CompletionCriteria }
  const composerDrafts = new Map<string, ComposerDraft>()
  const criteriaDraft = ref<CompletionCriteria | null>(null)
  const criteriaSuggestion = computed(() => criteriaSuggestions[taskKind.value])
  const completionCriteria = computed<CompletionCriteria>(() => criteriaDraft.value ?? { text: '', requiredFiles: [] })
  const composerAttachments = new Map<string, Attachment[]>()
  const attachmentManifest = ref<AttachmentManifestItem[]>([])
  const attachmentRecovery = ref<{ key: string; manifest: AttachmentManifestItem[]; pending: boolean } | null>(null)
  const attachmentRecoveryMessage = ref('')
  let restoringComposer = false
  let sanitizeComposerStorage = false
  const seenDeltas = new Set<number>()
  try {
    const raw: unknown = JSON.parse(localStore?.getItem(draftStorageKey) ?? '[]')
    if (Array.isArray(raw)) for (const entry of raw) if (Array.isArray(entry) && typeof entry[0] === 'string' && typeof entry[1] === 'string') drafts.set(entry[0], entry[1])
    const composers: unknown = JSON.parse(localStore?.getItem(composerStorageKey) ?? '[]')
    if (Array.isArray(composers)) for (const entry of composers) {
      if (!Array.isArray(entry) || typeof entry[0] !== 'string' || !entry[1] || typeof entry[1] !== 'object') continue
      const value = entry[1]
      if (typeof value.engineId !== 'string' || !['conversation', 'coding', 'diagnostic', 'analysis'].includes(value.taskKind)) continue
      const files: unknown = value.attachments
      const attachments = restoreAttachments(files)
      let manifest = restoreAttachmentManifest(value.attachmentManifest)
      if (!manifest && attachments) manifest = createAttachmentManifest(attachments)
      if (Array.isArray(files) && files.length) {
        sanitizeComposerStorage = true
      }
      const childEngineId = value.childEngineId === 'codex' || value.childEngineId === 'openai' ? value.childEngineId : ''
      const criteria = restoreCriteria(value.completionCriteria)
      composerDrafts.set(entry[0], { engineId: value.engineId, taskKind: value.taskKind, attachmentManifest: manifest ?? [], attachmentsRequired: typeof value.attachmentsRequired === 'boolean' ? value.attachmentsRequired : Array.isArray(files) && files.length > 0, collaboration: value.collaboration === true && value.autoDelegate !== true, autoDelegate: value.autoDelegate === true, childEngineId, childModel: typeof value.childModel === 'string' ? value.childModel : '', nestedAnalysis: value.autoDelegate !== true && value.nestedAnalysis === true, ...(criteria ? { completionCriteria: criteria } : {}) })
    }
  } catch { /* Ignore invalid or unavailable storage. */ }
  function persistDrafts() {
    try {
      localStore?.setItem(draftStorageKey, JSON.stringify([...drafts].slice(-40)))
      localStore?.setItem(composerStorageKey, JSON.stringify([...composerDrafts].slice(-40)))
    } catch { /* Best effort. */ }
  }
  function setCriteriaDraft(value: CompletionCriteria | null) {
    criteriaDraft.value = value ? { text: value.text, requiredFiles: [...value.requiredFiles] } : null
  }
  if (sanitizeComposerStorage) persistDrafts()
  function clearDraft(id: string) {
    composerDrafts.delete(id); composerAttachments.delete(id); drafts.delete(id)
    if (attachmentRecovery.value?.key === id) { attachmentRecovery.value = null; attachmentRecoveryMessage.value = '' }
    persistDrafts()
  }
  function draftScope() { return 'workspace:' + (workspaceId.value ?? 'general') }
  function saveComposer() {
    const id = sessionId.value ?? draftScope()
    if (restoringComposer || !authenticated.value || ledger.pending(id)) return
    if (prompt.value) drafts.set(id, prompt.value)
    else drafts.delete(id)
    const recovery = attachmentRecovery.value?.key === id ? attachmentRecovery.value : null
    if (!recovery) composerAttachments.set(id, attachments.value.map(item => ({ ...item })))
    composerDrafts.set(id, { attachmentManifest: recovery?.manifest ?? attachmentManifest.value.map(item => ({ ...item })), attachmentsRequired: recovery ? true : attachmentManifest.value.length > 0, taskKind: taskKind.value, engineId: engineId.value, collaboration: collaboration.value, autoDelegate: autoDelegate.value, childEngineId: childEngineId.value, childModel: childModel.value, nestedAnalysis: nestedAnalysis.value, ...(criteriaDraft.value ? { completionCriteria: restoreCriteria(criteriaDraft.value) } : {}) })
    persistDrafts()
  }
  watch(attachments, () => { attachmentManifest.value = createAttachmentManifest(attachments.value) }, { flush: 'sync', deep: true })
  watch([prompt, engineId, taskKind, collaboration, autoDelegate, childEngineId, childModel, nestedAnalysis, attachments, criteriaDraft], saveComposer, { flush: 'sync', deep: true })
  watch(taskKind, (next, previous) => {
    if (restoringComposer || next === previous) return
    collaboration.value = false
    autoDelegate.value = false
    childEngineId.value = ''
    childModel.value = ''
    nestedAnalysis.value = false
  }, { flush: 'sync' })
  watch(collaboration, (enabled) => {
    if (restoringComposer) return
    if (enabled) autoDelegate.value = false
    else nestedAnalysis.value = false
  }, { flush: 'sync' })
  watch(autoDelegate, enabled => {
    if (restoringComposer || !enabled) return
    collaboration.value = false; childEngineId.value = ''; childModel.value = ''; nestedAnalysis.value = false
  }, { flush: 'sync' })
  let events: EventSource | undefined
  let refreshTimer: ReturnType<typeof setTimeout> | undefined
  let retryTimer: ReturnType<typeof setInterval> | undefined
  let initializing: Promise<void> | undefined
  let stopped = false
  let connectionError = ''
  let selectionVersion = 0
  let historyVersion = 0
  let controlRequestOrder = 0, appliedControlOrder = 0, latestControlSnapshot: SessionDetail | null = null

  const workspace = computed(() => bootstrap.value?.workspaces.find(row => row.id === workspaceId.value) ?? null)
  const sessions = computed(() => visibleSessions(bootstrap.value?.sessions ?? [], workspaceId.value, archived.value, query.value))
  const sessionStates = computed(() => bootstrap.value?.sessionStates ?? {})
  const engines = computed(() => bootstrap.value?.engines ?? [])
  const selectedEngine = computed(() => engines.value.find(row => row.id === engineId.value))
  const compatibilityError = computed(() => {
    const blocker = taskKindBlocker(selectedEngine.value, taskKind.value)
    if (blocker) return blocker
    if (engineId.value === 'gemini' && taskKind.value === 'coding' && !hasFixedGeminiModel(bootstrap.value?.settings.geminiModel)) {
      return '请先在设置中为 Gemini CLI 指定固定模型 ID。'
    }
    return ''
  })
  const codingCollaborationError = computed(() => codingCollaborationBlocker(workspace.value, selectedEngine.value))
  const codingCollaborationAvailable = computed(() => !codingCollaborationError.value)
  const autoDelegationError = computed(() => automaticDelegationBlocker(selectedEngine.value, taskKind.value, engines.value, bootstrap.value?.settings.delegationEngines ?? []))
  const autoDelegationAvailable = computed(() => !autoDelegationError.value && !attachments.value.some(file => file.kind === 'image'))
  const analysisChildEngines = computed(() => engines.value.filter(engine => ['codex', 'openai'].includes(engine.id) && engine.ready && engine.capabilities.projectRead))
  const collaborationError = computed(() => {
    if (taskKind.value !== 'analysis' || !collaboration.value) return ''
    if (childEngineId.value) {
      const blocker = analysisChildEngineBlocker(engines.value.find(engine => engine.id === childEngineId.value))
      if (blocker) return blocker
    }
    return childModelBlocker(childModel.value)
  })
  const localAction = computed(() => localActionFor(prompt.value, { taskKind: taskKind.value, collaboration: collaboration.value, autoDelegate: autoDelegate.value, attachments: attachments.value, completionCriteria: criteriaDraft.value ?? undefined }))
  const notices = ref<{ id: string; text: string; sessionId?: string }[]>([])
  const submissionError = computed(() => {
    if (localAction.value) return ''
    if (compatibilityError.value) return compatibilityError.value
    if (attachments.value.some(file => file.kind === 'image') && (engineId.value !== 'openai' || collaboration.value || autoDelegate.value || taskKind.value !== 'conversation')) return '请在 API 对话中使用图片，并关闭协作。'
    if (autoDelegate.value && autoDelegationError.value) return autoDelegationError.value
    if (taskKind.value === 'coding' && collaboration.value && codingCollaborationError.value) return codingCollaborationError.value
    return collaborationError.value
  })
  const needsAttachmentRecovery = computed(() => attachmentRecovery.value !== null)
  const attachmentRecoveryError = computed(() => {
    const recovery = attachmentRecovery.value
    if (!recovery) return ''
    if (attachmentRecoveryMessage.value) return attachmentRecoveryMessage.value
    const names = recovery.manifest.map(item => item.name).filter(Boolean)
    return names.length
      ? `刷新后需要重新选择并核对附件：${names.join('、')}。核对前不会发送。`
      : '刷新前的附件记录无法核对。请恢复原附件后再提交；当前提交会保持暂停。'
  })
  const pending = computed(() => { pendingRevision.value; return sessionId.value ? ledger.pending(sessionId.value) : null })
  const usage = computed(() => summarizeUsage(detail.value?.turns.map(turn => turn.usage) ?? []))
  const activeTurns = computed(() => detail.value?.turns.filter(turn => turn.status === 'running' || turn.status === 'queued') ?? [])
  const usableEngine = (id?: string) => !id || id === 'local' ? defaultEngine() : id
  const defaultEngine = () => chooseDefaultEngine(engines.value, bootstrap.value?.settings.defaultEngineId)
  const collaborationState = useCollaboration(sessionId, detail, authenticated, handleFailure)
  const { details: collaborationDetails, loading: collaborationLoading, errors: collaborationErrors } = collaborationState

  function restoreComposerAttachments(key: string, uncertain?: PendingSubmission | null, draft?: ComposerDraft) {
    // A pending request owns its entire payload, including the absence of files.
    const source = uncertain ?? draft
    const available = (uncertain ? uncertain.attachments : composerAttachments.get(key)) ?? []
    const expected = source?.attachmentManifest ?? []
    const required = source?.attachmentsRequired === true || expected.length > 0
    const actual = createAttachmentManifest(available)
    attachments.value = available.map(item => ({ ...item }))
    attachmentManifest.value = actual
    if (required && (!available.length || !sameAttachmentManifest(expected, actual))) {
      attachmentRecovery.value = { key, manifest: expected.map(item => ({ ...item })), pending: !!uncertain }
      attachmentRecoveryMessage.value = ''
    } else {
      attachmentRecovery.value = null
      attachmentRecoveryMessage.value = ''
    }
  }
  function restoreMissingAttachments(selected: Attachment[]): boolean {
    const recovery = attachmentRecovery.value
    const key = sessionId.value ?? draftScope()
    if (!recovery || recovery.key !== key) return false
    const restored = recoverAttachments(recovery.manifest, selected)
    if (!restored) {
      attachmentRecoveryMessage.value = '所选附件与原提交不匹配，请重新选择原来的全部附件；核对通过前不会发送。'
      return false
    }
    if (recovery.pending && !ledger.provideAttachments(recovery.key, restored)) {
      attachmentRecoveryMessage.value = '无法核对待确认提交的附件，请重新载入该会话后重试。'
      return false
    }
    composerAttachments.set(recovery.key, restored.map(item => ({ ...item })))
    attachmentManifest.value = recovery.manifest
    attachmentRecovery.value = null
    attachmentRecoveryMessage.value = ''
    attachments.value = restored.map(item => ({ ...item }))
    return true
  }

  function resetHistory() { historyVersion++; historyLoading.value = false; historyError.value = '' }

  function invalidateSelection() {
    selectionVersion++
    collaborationState.reset()
    resetHistory()
    latestControlSnapshot = null
    loadingSession.value = false
    streamingDrafts.value = {}; turnProgress.value = {}; seenDeltas.clear()
  }
  function pruneProgress(data: SessionDetail) {
    const runningIds = new Set(data.turns.filter(t => t.status === 'running').map(t => t.id))
    let changed = false
    const next = { ...turnProgress.value }
    for (const key of Object.keys(next)) {
      if (data.turns.some(t => t.id === key) && !runningIds.has(key)) { delete next[key]; changed = true }
    }
    if (changed) turnProgress.value = next
    for (const turn of data.turns) if (!['queued', 'running'].includes(turn.status)) delete streamingDrafts.value[turn.id]
  }
  // A restored submission describes the outstanding request, never a new grant.
  let restoredSubmission: { sessionId: string; clientRequestId: string; engineId: string } | undefined
  function releaseRestoredSubmission(id: string) {
    const restored = restoredSubmission
    if (!restored || restored.sessionId !== id || sessionId.value !== id || ledger.pending(id)?.clientRequestId === restored.clientRequestId) return
    restoredSubmission = undefined
    restoringComposer = true
    taskKind.value = 'conversation'
    engineId.value = usableEngine(restored.engineId)
    collaboration.value = autoDelegate.value = nestedAnalysis.value = false
    childEngineId.value = childModel.value = ''
    restoringComposer = false
  }
  function receipt(data: SessionDetail) {
    pruneProgress(data)
    if (ledger.reconcile(data.session.id, data.turns)) {
      releaseRestoredSubmission(data.session.id)
      clearDraft(data.session.id)
      if (sessionId.value === data.session.id) { prompt.value = ''; attachments.value = []; setCriteriaDraft(null); archived.value = data.session.archived }
      pendingRevision.value++
    }
    for (const turn of data.turns) if (ledger.reconcile(`retry:${turn.id}`, data.turns)) pendingRevision.value++
  }
  function handleFailure(cause: unknown) {
    if (cause instanceof ApiError && cause.status === 401) {
      invalidateSelection()
      authenticated.value = false
      events?.close(); events = undefined
      detail.value = null; bootstrap.value = null
      error.value = '连接凭据已失效，请重新配对。'
    } else {
      error.value = errorText(cause)
      if (!(cause instanceof ApiError)) { connection.value = 'offline'; connectionError = error.value }
    }
  }
  const refresh = createRefreshQueue(async () => {
    if (!authenticated.value || stopped) return
    const version = selectionVersion
    const historyEpoch = historyVersion
    const controlOrder = ++controlRequestOrder
    try {
      const selected = sessionId.value
      const [data, selectedDetail] = await Promise.all([
        api<Bootstrap>('/bootstrap'),
        selected ? api<SessionDetail>(`/sessions/${encodeURIComponent(selected)}`) : Promise.resolve(null),
      ])
      if (stopped || !authenticated.value) return
      const initial = !bootstrap.value && !sessionId.value
      const localizedEngines = data.engines.filter(engine => engine.id !== 'local').map(engine => {
        const localized = { ...engine, name: engineNames[engine.id] ?? engine.name }
        if (engine.id === 'openai') {
          localized.description = '支持对话、工坊能力和只读项目分析。'
          if (engine.reason?.startsWith('Configure and activate')) localized.reason = '请在“模型”中配置并启用 API 连接。'
        } else if (engine.reason?.includes('executable not found')) localized.reason = '主机未找到命令，请安装后重启服务。'
        return localized
      })
      bootstrap.value = { ...data, settings: { ...data.settings, defaultEngineId: data.settings.defaultEngineId === 'local' ? 'auto' : data.settings.defaultEngineId }, engines: localizedEngines }
      if (!workspaceId.value || !data.workspaces.some(row => row.id === workspaceId.value)) workspaceId.value = data.workspaces[0]?.id ?? null
      if (initial) restoreWorkspaceComposer()
      else if (!sessionId.value && !busy.value && !composerDrafts.has(draftScope()) && !prompt.value && !attachments.value.length && !criteriaDraft.value && engineId.value !== defaultEngine()) {
        restoreWorkspaceComposer()
      }
      if (selectedDetail && selectionVersion === version && sessionId.value === selected && controlOrder >= appliedControlOrder) {
        receipt(selectedDetail); latestControlSnapshot = selectedDetail; appliedControlOrder = controlOrder
        if (historyVersion === historyEpoch && !historyLoading.value) detail.value = refreshHistory(detail.value, selectedDetail)
        else if (detail.value) detail.value = refreshControls(detail.value, selectedDetail)
      }
      revision.value++
      connection.value = events?.readyState === EventSource.OPEN ? 'online' : 'reconnecting'
      if (connectionError && error.value === connectionError) error.value = ''
      connectionError = ''
    } catch (cause) { if (!stopped && selectionVersion === version && historyVersion === historyEpoch) handleFailure(cause) }
  })
  function scheduleRefresh() {
    if (refreshTimer) return
    refreshTimer = setTimeout(() => { refreshTimer = undefined; void refresh() }, 180)
  }
  function startEvents() {
    if (events || stopped || !authenticated.value) return
    events = new EventSource('/api/events', { withCredentials: true })
    events.onopen = () => { connection.value = 'online'; void refresh(); void collaborationState.refresh() }
    events.onmessage = event => {
      try {
        const data = JSON.parse(event.data) as AppEvent
        if (['schedule.reminder', 'schedule.issue', 'task.issue'].includes(data.type)) {
          const item = data.payload as { title?: string; message?: string; occurrenceId?: string }
          const id = item.occurrenceId ?? String(data.id)
          if (item.message && !notices.value.some(n => n.id === id)) notices.value = [...notices.value.slice(-9), { id, text: [item.title, item.message].filter(Boolean).join(' · '), sessionId: data.sessionId }]
        }
        if (data.type === 'collaboration.updated') {
          if (data.sessionId === sessionId.value) {
            const payload = data.payload as { turnId?: unknown } | null
            void collaborationState.refresh(typeof payload?.turnId === 'string' ? payload.turnId : undefined)
          }
          return
        }
        if (data.type === 'message.delta' && data.sessionId === sessionId.value) {
          const payload = data.payload as { turnId?: string; content?: string }
          const turn = detail.value?.turns.find(row => row.id === payload.turnId)
          if (payload.turnId && typeof payload.content === 'string' && (!turn || ['running', 'queued'].includes(turn.status)) && (!data.id || !seenDeltas.has(data.id))) {
            if (data.id) { seenDeltas.add(data.id); if (seenDeltas.size > 10000) seenDeltas.delete(seenDeltas.values().next().value!) }
            streamingDrafts.value = { ...streamingDrafts.value, [payload.turnId]: ((streamingDrafts.value[payload.turnId] ?? '') + payload.content).slice(0, 1024 * 1024) }
          }
          return
        }
        if (data.type === 'turn.progress') {
          const payload = data.payload as { turnId?: string; kind?: string; label?: string; at?: string; output?: string; exitCode?: number | null; durationMs?: number | null }
          if (data.sessionId === sessionId.value && payload.turnId && typeof payload.label === 'string' && typeof payload.kind === 'string') {
            const existing = turnProgress.value[payload.turnId] ?? []
            turnProgress.value = {
              ...turnProgress.value,
              [payload.turnId]: [...existing, { kind: payload.kind, label: payload.label, at: payload.at ?? data.createdAt, output: payload.output, exitCode: payload.exitCode, durationMs: payload.durationMs }].slice(-100),
            }
          }
          return
        }
      } catch { /* A malformed event still triggers an authoritative refresh. */ }
      scheduleRefresh()
    }
    events.onerror = () => {
      if (stopped || !authenticated.value) return
      connection.value = 'reconnecting'
      void api('/health', { signal: AbortSignal.timeout(4000) }).catch(() => { if (!stopped) connection.value = 'offline' })
    }
  }
  function initialize() {
    if (initializing) return initializing
    initializing = (async () => {
      try {
        const auth = await api<{ authenticated: boolean }>('/auth', { signal: AbortSignal.timeout(6000) })
        if (stopped) return
        authenticated.value = auth.authenticated
        if (authenticated.value) { await refresh(); startEvents() }
        else { invalidateSelection(); events?.close(); events = undefined; connection.value = 'online'; bootstrap.value = null; detail.value = null }
      } catch (cause) { handleFailure(cause) }
      finally { initialized.value = true }
    })().finally(() => { initializing = undefined })
    return initializing
  }
  async function login(token: string) {
    busy.value = true; error.value = ''
    try {
      await api('/auth', { method: 'POST', body: { token: token.trim() } })
      authenticated.value = true
      await refresh(); startEvents()
    } catch (cause) { handleFailure(cause) }
    finally { busy.value = false; initialized.value = true }
  }
  async function logout() {
    try {
      await api('/auth', { method: 'DELETE' })
      invalidateSelection()
      events?.close(); events = undefined
      authenticated.value = false; bootstrap.value = null; detail.value = null; sessionId.value = null; prompt.value = ''; attachments.value = []; setCriteriaDraft(null); composerDrafts.clear(); composerAttachments.clear(); attachmentRecovery.value = null; attachmentRecoveryMessage.value = ''; error.value = ''
    } catch (cause) { handleFailure(cause) }
  }
  async function selectSession(id: string) {
    saveComposer()
    collaborationState.reset()
    resetHistory()
    latestControlSnapshot = null
    streamingDrafts.value = {}; turnProgress.value = {}; seenDeltas.clear()
    const version = ++selectionVersion
    const historyEpoch = historyVersion, controlOrder = ++controlRequestOrder
    const isCurrent = () => !stopped && selectionVersion === version && sessionId.value === id
    restoringComposer = true
    sessionId.value = id; detail.value = null; loadingSession.value = true; error.value = ''
    const summary = bootstrap.value?.sessions.find(row => row.id === id)
    const uncertain = ledger.pending(id), draft = composerDrafts.get(id)
    restoredSubmission = uncertain ? { sessionId: id, clientRequestId: uncertain.clientRequestId, engineId: draft?.engineId ?? summary?.engineId ?? defaultEngine() } : undefined
    if (summary) { workspaceId.value = summary.workspaceId; archived.value = summary.archived; engineId.value = uncertain?.engineId ?? usableEngine(draft?.engineId ?? summary.engineId) }
    prompt.value = uncertain?.prompt ?? drafts.get(id) ?? ''
    setCriteriaDraft(uncertain ? uncertain.completionCriteria ?? { text: '', requiredFiles: [] } : draft?.completionCriteria ?? null)
    restoreComposerAttachments(id, uncertain, draft)
    taskKind.value = uncertain ? uncertain.taskKind ?? defaultTaskKind(uncertain.engineId) : draft?.taskKind === 'diagnostic' ? 'conversation' : draft?.taskKind ?? 'conversation'
    collaboration.value = uncertain ? uncertain.collaboration === true : draft?.collaboration ?? false
    autoDelegate.value = uncertain ? uncertain.autoDelegate === true : draft?.autoDelegate ?? false
    const routing = uncertain ?? draft
    childEngineId.value = routing?.childEngineId ?? ''
    childModel.value = routing?.childModel ?? ''
    nestedAnalysis.value = routing?.nestedAnalysis === true
    restoringComposer = false
    try {
      const data = await api<SessionDetail>(`/sessions/${encodeURIComponent(id)}`)
      if (isCurrent() && historyEpoch === historyVersion && controlOrder >= appliedControlOrder) { receipt(data); detail.value = data; latestControlSnapshot = data; appliedControlOrder = controlOrder; engineId.value = ledger.pending(id)?.engineId ?? usableEngine(composerDrafts.get(id)?.engineId ?? data.session.engineId) }
    } catch (cause) { if (isCurrent() && historyEpoch === historyVersion && controlOrder >= appliedControlOrder) handleFailure(cause) }
    finally { if (isCurrent()) loadingSession.value = false }
  }
  async function requestHistory(direction: 'older' | 'newer' | 'latest' | 'anchor', anchor?: string): Promise<boolean> {
    const selected = sessionId.value, snapshot = detail.value
    if (!selected || !snapshot || snapshot.session.id !== selected) return false
    if ((direction === 'older' || direction === 'newer') && historyLoading.value) return false
    const cursor = direction === 'older' ? snapshot.history?.oldestId : snapshot.history?.newestId
    if (direction === 'older' && (!snapshot.history?.hasOlder || !cursor) || direction === 'newer' && (!snapshot.history?.hasNewer || !cursor)) return false
    const version = selectionVersion, epoch = ++historyVersion, controlOrder = ++controlRequestOrder
    const current = () => !stopped && authenticated.value && sessionId.value === selected && selectionVersion === version && historyVersion === epoch
    historyLoading.value = true; historyError.value = ''
    const query = new URLSearchParams()
    if (direction === 'anchor') query.set('anchor', anchor!)
    else if (direction !== 'latest') query.set(direction === 'older' ? 'before' : 'after', cursor!)
    try {
      const page = await api<SessionHistoryPage>(`/sessions/${encodeURIComponent(selected)}/history${query.size ? `?${query}` : ''}`)
      if (!current()) return false
      if (direction === 'anchor' && !page.messages.some(message => message.id === anchor)) throw new Error('无法定位来源消息，请重试。')
      let updated = direction === 'older' || direction === 'newer'
        ? appendHistory(detail.value!, page, direction)
        : { ...detail.value!, messages: page.messages, turns: page.turns, history: page.page }
      if (controlOrder < appliedControlOrder && latestControlSnapshot?.session.id === selected) updated = refreshHistory(updated, latestControlSnapshot)
      else { latestControlSnapshot = updated; appliedControlOrder = controlOrder }
      receipt(updated); detail.value = updated
      return true
    } catch (cause) {
      if (current()) {
        if (cause instanceof ApiError && cause.status === 401) handleFailure(cause)
        else historyError.value = errorText(cause)
      }
      return false
    } finally { if (current()) historyLoading.value = false }
  }
  function loadHistory(direction: 'older' | 'newer' | 'latest') { return requestHistory(direction) }
  function loadSource(messageId: string): Promise<boolean> {
    if (detail.value?.messages.some(message => message.id === messageId)) { resetHistory(); return Promise.resolve(true) }
    return requestHistory('anchor', messageId)
  }
  function selectWorkspace(id: string) {
    saveComposer()
    invalidateSelection()
    restoringComposer = true
    workspaceId.value = id; sessionId.value = null; detail.value = null; archived.value = false; query.value = ''
    restoreWorkspaceComposer()
  }
  function restoreWorkspaceComposer() {
    restoringComposer = true
    const key = draftScope(), draft = composerDrafts.get(key)
    prompt.value = drafts.get(key) ?? ''
    setCriteriaDraft(draft?.completionCriteria ?? null)
    restoreComposerAttachments(key, null, draft)
    engineId.value = usableEngine(draft?.engineId)
    taskKind.value = draft?.taskKind === 'diagnostic' ? 'conversation' : draft?.taskKind ?? 'conversation'
    collaboration.value = draft?.collaboration ?? false
    autoDelegate.value = draft?.autoDelegate ?? false
    childEngineId.value = draft?.childEngineId ?? ''
    childModel.value = draft?.childModel ?? ''
    nestedAnalysis.value = draft?.nestedAnalysis ?? false
    restoringComposer = false
  }
  async function startGeneral() {
    if (busy.value) return
    const version = selectionVersion
    busy.value = true; error.value = ''
    try {
      const target = await api<Workspace>('/workspaces/general', { method: 'POST', body: {} })
      await refresh()
      if (version !== selectionVersion || stopped || !authenticated.value) return
      selectWorkspace(target.id)
      if (!composerDrafts.has(draftScope()) && engineId.value !== 'local') taskKind.value = 'conversation'
    } catch (cause) { if (version === selectionVersion) handleFailure(cause) }
    finally { busy.value = false }
  }
  async function createWorkspace(name: string, path?: string) {
    const row = await api<Workspace>('/workspaces', { method: 'POST', body: { name: name.trim(), ...(path?.trim() ? { path: path.trim() } : {}) } })
    await refresh(); selectWorkspace(row.id)
    return row
  }
  async function updateWorkspace(id: string, name: string) {
    const row = await api<Workspace>(`/workspaces/${encodeURIComponent(id)}`, { method: 'PATCH', body: { name: name.trim() } })
    await refresh()
    return row
  }
  async function createSession() {
    if (!workspaceId.value || busy.value) return
    const version = selectionVersion
    busy.value = true; error.value = ''
    try {
      const row = await api<Session>('/sessions', { method: 'POST', body: { workspaceId: workspaceId.value, title: '新对话', engineId: defaultEngine() } })
      await refresh()
      if (selectionVersion === version && authenticated.value && !stopped) {
        await selectSession(row.id)
        if (sessionId.value === row.id) return row.id
      }
    } catch (cause) { handleFailure(cause) }
    finally { busy.value = false }
  }
  async function updateSession(changes: { title?: string; archived?: boolean }, targetId = sessionId.value) {
    if (!targetId) return
    await api(`/sessions/${encodeURIComponent(targetId)}`, { method: 'PATCH', body: changes })
    if (targetId === sessionId.value && changes.archived !== undefined) archived.value = changes.archived
    await refresh()
  }
  async function submit(delivery?: Turn['delivery'], scope?: 'analysis' | 'isolatedCoding') {
    let id = sessionId.value
    if (busy.value || !prompt.value.trim()) return
    if (needsAttachmentRecovery.value) { error.value = attachmentRecoveryError.value; return }
    const isolated = scope === 'isolatedCoding'
    const selectedKind = isolated ? 'coding' : scope === 'analysis' ? 'analysis' : taskKind.value
    const selectedId = isolated ? 'codex' : engineId.value
    const blocker = isolated ? codingCollaborationBlocker(workspace.value, engines.value.find(engine => engine.id === selectedId))
      : scope === 'analysis' ? taskKindBlocker(selectedEngine.value, 'analysis') : submissionError.value
    if (!pending.value && blocker) { error.value = blocker; return }
    if (scope && attachments.value.some(item => item.kind === 'image')) { error.value = '当前任务只支持文本资料。'; return }
    const submittedCriteria = { text: completionCriteria.value.text, requiredFiles: [...completionCriteria.value.requiredFiles] }
    const version = selectionVersion
    busy.value = true; error.value = ''
    try {
      if (!id) {
        const key = draftScope()
        const current = () => !stopped && authenticated.value && selectionVersion === version
        const target = workspaceId.value ?? (await api<Workspace>('/workspaces/general', { method: 'POST', body: {} })).id
        if (!current()) return
        const row = await api<Session>('/sessions', { method: 'POST', body: { workspaceId: target, engineId: engineId.value, title: '新对话' } })
        if (!current()) return
        id = row.id
        invalidateSelection()
        sessionId.value = id; workspaceId.value = target; archived.value = false
        detail.value = { session: row, messages: [], turns: [] }
        clearDraft(key)
        saveComposer()
      }
      const destination = id
      const collaborationEnabled = isolated || (!scope && collaboration.value && (selectedKind === 'analysis' || selectedKind === 'coding'))
      const childAnalysis = collaborationEnabled && selectedKind === 'analysis'
      const request = submitWithIdentity(ledger, id, ledger.pending(id) ?? {
        ...(delivery ? { delivery } : {}), prompt: prompt.value.trim(), engineId: selectedId, taskKind: selectedKind,
        ...(submittedCriteria.text.trim() || submittedCriteria.requiredFiles.length ? { completionCriteria: submittedCriteria } : {}),
        collaboration: collaborationEnabled, ...(!scope && autoDelegate.value ? { autoDelegate: true } : {}),
        ...(childAnalysis && childEngineId.value ? { childEngineId: childEngineId.value } : {}),
        ...(childAnalysis && childModel.value ? { childModel: childModel.value } : {}),
        ...(childAnalysis && nestedAnalysis.value ? { nestedAnalysis: true } : {}),
        attachments: attachments.value,
      }, submission =>
        api<Turn>(`/sessions/${encodeURIComponent(destination)}/turns`, { method: 'POST', body: submission, signal: AbortSignal.timeout(20000) }))
      pendingRevision.value++
      try { await request } finally { releaseRestoredSubmission(id) }
      clearDraft(id)
      if (sessionId.value === id) { prompt.value = ''; attachments.value = []; setCriteriaDraft(null); archived.value = false }
      await refresh()
    } catch (cause) {
      if (sessionId.value === id && (id || version === selectionVersion)) handleFailure(cause)
    } finally { busy.value = false; pendingRevision.value++ }
  }
  async function cancel(turn: Turn) {
    await api(`/turns/${encodeURIComponent(turn.id)}/cancel`, { method: 'POST' }); await refresh()
  }
  async function retry(turn: Turn) {
    const key = `retry:${turn.id}`
    await submitWithIdentity(ledger, key, ledger.pending(key) ?? { prompt: turn.prompt, engineId: turn.engineId, ...(turn.taskKind ? { taskKind: turn.taskKind } : {}), ...(turn.completionCriteria ? { completionCriteria: { text: turn.completionCriteria.text, requiredFiles: [...turn.completionCriteria.requiredFiles] } } : {}), ...(typeof turn.collaboration === 'boolean' ? { collaboration: turn.collaboration } : {}), ...(turn.autoDelegate ? { autoDelegate: true } : {}), ...(turn.delegationEngines ? { delegationEngines: [...turn.delegationEngines] } : {}), ...(turn.maxTasks !== undefined ? { maxTasks: turn.maxTasks } : {}), ...(turn.childEngineId ? { childEngineId: turn.childEngineId } : {}), ...(turn.childModel ? { childModel: turn.childModel } : {}), ...(turn.nestedAnalysis ? { nestedAnalysis: true } : {}) }, submission =>
      api(`/turns/${encodeURIComponent(turn.id)}/retry`, { method: 'POST', body: { clientRequestId: submission.clientRequestId }, signal: AbortSignal.timeout(20000) }))
    await refresh()
  }
  async function run(action: () => Promise<unknown>) {
    error.value = ''
    try { return await action() } catch (cause) { handleFailure(cause) }
  }
  const onOnline = () => { void initialize() }
  const onOffline = () => { connection.value = 'offline' }
  window.addEventListener('online', onOnline); window.addEventListener('offline', onOffline)
  retryTimer = setInterval(() => { if (connection.value !== 'online') void initialize() }, 8000)
  onBeforeUnmount(() => {
    stopped = true; invalidateSelection(); events?.close(); clearTimeout(refreshTimer); clearInterval(retryTimer)
    window.removeEventListener('online', onOnline); window.removeEventListener('offline', onOffline)
  })
  void initialize()
  return { localAction, notices, bootstrap, detail, authenticated, initialized, connection, error, busy, loadingSession, historyLoading, historyError, workspaceId, sessionId, archived, query, prompt, engineId, taskKind, collaboration, autoDelegate, autoDelegationError, autoDelegationAvailable, childEngineId, childModel, nestedAnalysis, attachments, criteriaDraft, criteriaSuggestion, completionCriteria, setCriteriaDraft, attachmentRecoveryError, needsAttachmentRecovery, restoreMissingAttachments, streamingDrafts, collaborationDetails, collaborationLoading, collaborationErrors, refreshCollaboration: collaborationState.refresh, compatibilityError, codingCollaborationError, codingCollaborationAvailable, analysisChildEngines, collaborationError, submissionError, revision, workspace, sessions, sessionStates, engines, selectedEngine, pending, usage, activeTurns, turnProgress, refresh, initialize, login, logout, selectSession, loadHistory, loadSource, selectWorkspace, createWorkspace, updateWorkspace, startGeneral, createSession, updateSession, submit, cancel, retry, run }
}
