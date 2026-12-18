import { computed, ref, shallowRef, type Ref } from 'vue'
import type { CapabilityComparison, CapabilityDetail, CapabilityDraft, EvolutionOverview, EvolutionSettings, ExecutionTrace, ForgeJob, JsonValue, ToolInvocation, TraceSample } from '../shared/evolution'
import type { ModelConfiguration } from '../shared/model-config'
import { api, errorText } from './api'
import { comparisonLabels, nativeApprovalBlocker, parseJson, replacementBlocker, type ComparisonModelTarget, type ReplacementActivation } from './evolution'
import { SubmissionLedger } from './state'
import { submitWithIdentity } from './submission'

interface StorageLike { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void }
type Verdict = 'accepted' | 'corrected' | 'unrated'
interface RunLedger { ledger: SubmissionLedger; revision: Ref<number> }
const runLedgers = new WeakMap<StorageLike, RunLedger>()
let memoryRunLedger: RunLedger | undefined
function getRunLedger(storage?: StorageLike): RunLedger {
  const existing = storage ? runLedgers.get(storage) : memoryRunLedger
  if (existing) return existing
  // The owner survives panel disposal; all responses mutate this same map and notify remounted views.
  // Its namespace is separate from the chat submission ledger.
  const owner = { ledger: new SubmissionLedger(storage ? { getItem: () => storage.getItem('omnis.evolution.pending.v1'), setItem: (_key, value) => storage.setItem('omnis.evolution.pending.v1', value), removeItem: () => storage.removeItem('omnis.evolution.pending.v1') } : undefined), revision: ref(0) }
  if (storage) runLedgers.set(storage, owner)
  else memoryRunLedger = owner
  return owner
}
export function useEvolution(options: { request?: typeof api; storage?: StorageLike } = {}) {
  const request = options.request ?? api
  let storage = options.storage
  if (!storage) try { storage = window.sessionStorage } catch { /* Browser storage may be unavailable. */ }
  const { ledger, revision: ledgerRevision } = getRunLedger(storage)
  const workspaceId = ref<string | null>(null)
  const overview = shallowRef<EvolutionOverview | null>(null)
  const settings = shallowRef<EvolutionSettings | null>(null)
  const capabilityId = ref<string | null>(null)
  const traceId = ref<string | null>(null)
  const capability = shallowRef<CapabilityDetail | null>(null)
  const trace = shallowRef<ExecutionTrace | null>(null)
  const lastRun = shallowRef<ToolInvocation | null>(null)
  const comparisonTarget = shallowRef<ComparisonModelTarget | null>(null)
  const loading = ref(false), detailLoading = ref(false), action = ref(''), error = ref(''), notice = ref('')
  let workspaceEpoch = 0, selectionEpoch = 0, listEpoch = 0, detailEpoch = 0, actionEpoch = 0, disposed = false
  const runKey = (workspace: string, id: string) => `run:${workspace}:${id}`
  const pendingRun = computed(() => { ledgerRevision.value; return workspaceId.value && capabilityId.value ? ledger.pending(runKey(workspaceId.value, capabilityId.value)) : null })
  const snapshot = () => { const workspace = workspaceEpoch, selection = selectionEpoch; return () => !disposed && workspace === workspaceEpoch && selection === selectionEpoch }
  function invalidateSelection() { selectionEpoch++; detailEpoch++; actionEpoch++; capabilityId.value = null; traceId.value = null; capability.value = null; trace.value = null; lastRun.value = null; comparisonTarget.value = null; detailLoading.value = false; action.value = ''; error.value = ''; notice.value = '' }
  function setWorkspace(id: string | null) {
    if (id === workspaceId.value) return
    workspaceEpoch++; listEpoch++; invalidateSelection(); workspaceId.value = id; overview.value = null; settings.value = null; loading.value = false
  }
  function applyCapability(data: CapabilityDetail) {
    const target = comparisonTarget.value
    if (target && (target.capabilityId !== data.id || target.version !== data.version || target.hash !== data.hash)) comparisonTarget.value = null
    capability.value = data
    if (ledger.reconcile(runKey(data.workspaceId, data.id), data.invocations)) ledgerRevision.value++
    if (overview.value) { const rows = overview.value.capabilities; overview.value = { ...overview.value, capabilities: rows.some(row => row.id === data.id) ? rows.map(row => row.id === data.id ? data : row) : [data, ...rows] } }
  }
  async function refresh() {
    const id = workspaceId.value
    if (!id || disposed) return
    const epoch = workspaceEpoch, sequence = ++listEpoch
    const current = () => !disposed && epoch === workspaceEpoch && sequence === listEpoch
    loading.value = true
    try { const data = await request<EvolutionOverview>(`/evolution?workspaceId=${encodeURIComponent(id)}`); if (current()) { overview.value = data; settings.value = data.settings } }
    catch (cause) { if (current()) error.value = errorText(cause) }
    finally { if (current()) loading.value = false }
  }
  async function loadDetail() {
    const id = capabilityId.value ?? traceId.value, type = capabilityId.value ? 'capabilities' : 'traces'
    if (!id || !workspaceId.value || disposed) return
    const selected = snapshot(), sequence = ++detailEpoch
    const current = () => selected() && sequence === detailEpoch
    detailLoading.value = true
    try {
      if (type === 'capabilities') { const data = await request<CapabilityDetail>(`/evolution/capabilities/${encodeURIComponent(id)}`); if (current() && data.workspaceId === workspaceId.value) applyCapability(data) }
      else { const data = await request<ExecutionTrace>(`/evolution/traces/${encodeURIComponent(id)}`); if (current() && data.workspaceId === workspaceId.value) trace.value = data }
    } catch (cause) { if (current()) error.value = errorText(cause) }
    finally { if (current()) detailLoading.value = false }
  }
  async function selectCapability(id: string) { invalidateSelection(); capabilityId.value = id; await loadDetail() }
  async function selectTrace(id: string) { invalidateSelection(); traceId.value = id; await loadDetail() }
  async function refreshCurrent(options: { details?: boolean } = {}) {
    if (options.details === false) { detailEpoch++; detailLoading.value = false }
    await Promise.all([refresh(), action.value || options.details === false ? Promise.resolve() : loadDetail()])
  }
  async function mutate<T>(label: string, operation: () => Promise<T>, apply: (data: T) => void): Promise<T | null> {
    if (action.value || !workspaceId.value || disposed) return null
    const selected = snapshot(), sequence = ++actionEpoch
    const current = () => selected() && sequence === actionEpoch
    listEpoch++; detailEpoch++; loading.value = false; detailLoading.value = false; action.value = label; error.value = ''; notice.value = ''
    try {
      const result = await operation()
      if (!current()) return null
      listEpoch++; detailEpoch++; loading.value = false; detailLoading.value = false; apply(result); return result
    } catch (cause) { if (current()) error.value = errorText(cause); return null }
    finally { if (current()) { action.value = ''; ledgerRevision.value++ } }
  }
  function capabilityAction(operation: 'validate' | 'promote' | 'review-recipe' | 'melt' | 'archive' | 'restore', body?: unknown) {
    const id = capabilityId.value
    if (!id) return Promise.resolve(null)
    return mutate(operation, () => request<CapabilityDetail>(`/evolution/capabilities/${encodeURIComponent(id)}/${operation}`, { method: 'POST', body, signal: AbortSignal.timeout(30000) }), data => { applyCapability(data); notice.value = '已读取主机确认的最新状态。' })
  }
  function approveNative(displayed: { version: number; hash: string }) {
    const item = capability.value
    if (!item || item.runtime !== 'uv-python' || item.version !== displayed.version || item.hash !== displayed.hash) { error.value = '显示的版本已经改变，请刷新并重新核对源码后批准。'; return Promise.resolve(null) }
    return mutate('approve-native', () => request<CapabilityDetail>(`/evolution/capabilities/${encodeURIComponent(item.id)}/approve-native`, { method: 'POST', body: { version: displayed.version, hash: displayed.hash }, signal: AbortSignal.timeout(30000) }), data => { applyCapability(data); notice.value = '当前原生版本已批准。验证和运行仍需分别操作。' })
  }
  function revise(draft: Partial<CapabilityDraft>) {
    const id = capabilityId.value
    if (!id) return Promise.resolve(null)
    return mutate('revise', () => request<CapabilityDetail>(`/evolution/capabilities/${encodeURIComponent(id)}/revise`, { method: 'POST', body: draft }), data => { applyCapability(data); notice.value = data.kind === 'tool' ? '已保存新草稿版本，请重新验证后启用。' : '已保存并启用新配方版本。' })
  }
  function create(draft: Omit<CapabilityDraft, 'workspaceId'>) {
    const workspace = workspaceId.value!
    return mutate('create', () => request<CapabilityDetail>('/evolution/capabilities', { method: 'POST', body: { ...draft, workspaceId: workspace } }), data => { capabilityId.value = data.id; traceId.value = null; trace.value = null; applyCapability(data); notice.value = '能力已保存。' })
  }
  function createReplacement(draft: Partial<CapabilityDraft>) {
    const id = capabilityId.value
    if (!id) return Promise.resolve(null)
    const allowed = ['name', 'summary', 'skillMarkdown', 'source', 'inputSchema', 'tests', 'runtime', 'traceIds']
    const body = Object.fromEntries(Object.entries(draft).filter(([key, value]) => allowed.includes(key) && value !== undefined))
    return mutate('replacement', () => request<CapabilityDetail>(`/evolution/capabilities/${encodeURIComponent(id)}/replacement`, { method: 'POST', body }), data => { capabilityId.value = data.id; traceId.value = null; trace.value = null; lastRun.value = null; comparisonTarget.value = null; applyCapability(data); notice.value = '替代候选已保存为独立草稿，旧版仍保留。验证与对照后再决定是否启用。' })
  }
  function rebuild(traceIds?: string[]) {
    const id = capabilityId.value
    if (!id) return Promise.resolve(null)
    return mutate('rebuild', () => request<ForgeJob>(`/evolution/capabilities/${encodeURIComponent(id)}/rebuild`, { method: 'POST', body: traceIds ? { traceIds } : {} }), data => { applyJob(data); notice.value = '已读取本组证据对应的重建任务。同一证据沿用原任务，不会重复生成。' })
  }
  function activeComparisonApi(config: ModelConfiguration) {
    const profile = config.profiles.find(row => row.id === config.activeProfileId)
    if (!profile || !profile.apiKeyConfigured || !profile.model.trim() || !profile.baseUrl.trim()) throw new Error('当前没有可用的 API 模型连接。请先连接模型，或使用仅本地对照。')
    return profile
  }
  function prepareModelComparison() {
    const item = capability.value
    if (!item?.replacesId || item.status === 'archived') { error.value = '请选择可用的替代候选后再对照。'; return Promise.resolve(null) }
    comparisonTarget.value = null
    return mutate('comparison-target', async () => activeComparisonApi(await request<ModelConfiguration>('/model-config')), profile => { comparisonTarget.value = { capabilityId: item.id, version: item.version, hash: item.hash, profileId: profile.id, model: profile.model, baseUrl: profile.baseUrl } })
  }
  function applyComparison(result: CapabilityComparison) {
    if (capability.value) capability.value = { ...capability.value, comparisons: [result, ...(capability.value.comparisons ?? []).filter(row => row.id !== result.id)].slice(0, 50) }
    comparisonTarget.value = null
    notice.value = `对照已返回：${comparisonLabels[result.verdict]}。查看逐样本结果后，再决定是否启用。`
  }
  async function finishComparison(operation: () => Promise<CapabilityComparison>) {
    const selected = snapshot()
    const result = await mutate('compare', operation, applyComparison)
    if (result && selected()) await loadDetail()
    return selected() ? result : null
  }
  function compareLocal() {
    const item = capability.value
    if (!item?.replacesId || item.status === 'archived') { error.value = '请选择可用的替代候选后再对照。'; return Promise.resolve(null) }
    return finishComparison(() => request<CapabilityComparison>(`/evolution/capabilities/${encodeURIComponent(item.id)}/compare`, { method: 'POST', body: {}, signal: AbortSignal.timeout(120000) }))
  }
  function compareWithModel(displayed: ComparisonModelTarget) {
    const item = capability.value, target = comparisonTarget.value
    if (!item || !target || !displayed || ['capabilityId', 'version', 'hash', 'profileId', 'model', 'baseUrl'].some(key => displayed[key as keyof ComparisonModelTarget] !== target[key as keyof ComparisonModelTarget]) || item.id !== target.capabilityId || item.version !== target.version || item.hash !== target.hash) { error.value = '显示的候选版本或模型连接已变化，请重新核对后确认。'; return Promise.resolve(null) }
    const selected = snapshot()
    return finishComparison(async () => {
      const profile = activeComparisonApi(await request<ModelConfiguration>('/model-config'))
      if (!selected()) throw new Error('对照已离开原能力。')
      if (profile.id !== target.profileId || profile.model !== target.model || profile.baseUrl !== target.baseUrl) { comparisonTarget.value = null; throw new Error('当前 API 连接已变化，请重新读取模型与地址后确认。') }
      const authorization = await request<{ authorizationId: string }>('/evolution/compare-authorizations', { method: 'POST', body: { capabilityId: item.id, version: item.version, maxSamples: 3, confirmed: true, model: target.model, profileId: target.profileId, baseUrl: target.baseUrl, hash: target.hash } })
      if (!selected()) throw new Error('对照已离开原能力。')
      comparisonTarget.value = null
      return request<CapabilityComparison>(`/evolution/capabilities/${encodeURIComponent(item.id)}/compare`, { method: 'POST', body: { authorizationId: authorization.authorizationId }, signal: AbortSignal.timeout(120000) })
    })
  }
  function activateReplacement(body: ReplacementActivation) {
    const item = capability.value, comparison = item?.comparisons?.find(row => row.id === body.comparisonId)
    const blocker = item && comparison ? replacementBlocker(item, comparison, body.taskKind) : '找不到当前候选的对照，请先完成对照。'
    if (!item || !comparison || blocker || comparison.engineId !== body.engineId || comparison.model !== body.model) { error.value = blocker || '启用范围与对照模型不同，请重新核对。'; return Promise.resolve(null) }
    return mutate('activate-replacement', () => request<CapabilityDetail>(`/evolution/capabilities/${encodeURIComponent(item.id)}/activate-replacement`, { method: 'POST', body, signal: AbortSignal.timeout(30000) }), data => { applyCapability(data); notice.value = '主机已确认此模型范围的候选启用。其他范围按各自策略使用。' })
  }
  function rollback(body: { comparisonId: string; reason: string; taskKind?: string }) {
    const id = capabilityId.value
    if (!id) return Promise.resolve(null)
    const reason = body.reason.trim()
    if (!reason) { error.value = '请填写回退原因。'; return Promise.resolve(null) }
    return mutate('rollback', () => request<CapabilityDetail>(`/evolution/capabilities/${encodeURIComponent(id)}/rollback`, { method: 'POST', body: { comparisonId: body.comparisonId, reason, ...(body.taskKind?.trim() ? { taskKind: body.taskKind.trim() } : {}) }, signal: AbortSignal.timeout(30000) }), data => { applyCapability(data); notice.value = '主机已核对旧版本及权限并完成范围回退。切换记录已保存。' })
  }
  function feedbackTrace(body: { verdict: Verdict; family?: string; sample?: TraceSample | null }) {
    const id = traceId.value
    if (!id) return Promise.resolve(null)
    return mutate('feedback', () => request<ExecutionTrace>(`/evolution/traces/${encodeURIComponent(id)}/feedback`, { method: 'POST', body }), data => { trace.value = data; if (overview.value) overview.value = { ...overview.value, traces: overview.value.traces.map(row => row.id === id ? data : row) }; notice.value = '评价已保存。修改或撤回历史样本会使关联验证失效。' })
  }
  async function run(inputText: string) {
    const item = capability.value
    if (!item) return null
    if (nativeApprovalBlocker(item)) { error.value = nativeApprovalBlocker(item); return null }
    const selected = snapshot()
    let input: JsonValue
    try { input = parseJson(inputText, '运行输入', item.runtime === 'uv-python' ? 256 * 1024 : 65536) } catch (cause) { error.value = errorText(cause); return null }
    const key = runKey(item.workspaceId, item.id), pending = ledger.pending(key)
    if (pending && pending.engineId !== String(item.version)) { error.value = '上次运行结果尚未确认，且能力版本已变化。请刷新运行历史以核对原请求，不能将它提交到新版本。'; return null }
    const result = await mutate('run', () => {
      const operation = submitWithIdentity(ledger, key, { prompt: JSON.stringify(input), engineId: String(item.version) }, submission => request<ToolInvocation>(`/evolution/capabilities/${encodeURIComponent(item.id)}/run`, { method: 'POST', body: { input: JSON.parse(submission.prompt), clientRequestId: submission.clientRequestId }, signal: AbortSignal.timeout(30000) }))
      ledgerRevision.value++; return operation.finally(() => { ledgerRevision.value++ })
    }, data => { lastRun.value = data; if (capability.value) capability.value = { ...capability.value, invocations: [data, ...capability.value.invocations.filter(row => row.id !== data.id)].slice(0, 50) }; notice.value = data.status === 'completed' ? '运行已返回。是否可用仍需你的明确评价。' : '运行失败，请查看主机返回的错误。' })
    if (result && selected()) await loadDetail()
    return selected() ? result : null
  }
  function feedbackInvocation(id: string, verdict: Verdict) {
    const selectedId = capabilityId.value
    if (!selectedId) return Promise.resolve(null)
    return mutate('invocation-feedback', async () => {
      const receipt = await request<ToolInvocation>(`/evolution/invocations/${encodeURIComponent(id)}/feedback`, { method: 'POST', body: { verdict } })
      return { receipt, detail: await request<CapabilityDetail>(`/evolution/capabilities/${encodeURIComponent(selectedId)}`) }
    }, data => { applyCapability(data.detail); if (lastRun.value?.id === data.receipt.id) lastRun.value = data.receipt; notice.value = '运行评价已更新。' })
  }
  function feedbackUsage(id: string, verdict: Verdict) {
    const item = capability.value, event = item?.usage?.find(row => row.id === id)
    if (!item || !event || event.kind !== 'adopted' || event.capabilityId !== item.id) { error.value = '请对具体的采用证据评价。读取和推荐不算采用。'; return Promise.resolve(null) }
    return mutate('usage-feedback', () => request<CapabilityDetail>('/evolution/usage/' + encodeURIComponent(id) + '/feedback', { method: 'POST', body: { verdict } }), data => { applyCapability(data); notice.value = '本次方法采用的评价已更新，原任务的整体评价保留。' })
  }
  function applyJob(data: ForgeJob) { if (overview.value) overview.value = { ...overview.value, jobs: [data, ...overview.value.jobs.filter(row => row.id !== data.id)].slice(0, 100) } }
  function createJob(body: { kind: 'skill' | 'tool'; traceIds: string[]; parentId?: string | null; runtime?: 'quickjs' | 'uv-python' }) {
    const workspace = workspaceId.value!
    return mutate('create-job', () => request<ForgeJob>('/evolution/jobs', { method: 'POST', body: { ...body, workspaceId: workspace } }), data => { applyJob(data); notice.value = '锻造任务已提交，主机空闲时开始。' })
  }
  function jobAction(id: string, operation: 'cancel' | 'retry') { return mutate(`job-${operation}`, () => request<ForgeJob>(`/evolution/jobs/${encodeURIComponent(id)}/${operation}`, { method: 'POST' }), applyJob) }
  function saveSettings(body: EvolutionSettings) { return mutate('settings', () => request<EvolutionSettings>('/evolution/settings', { method: 'PATCH', body }), data => { settings.value = data; if (overview.value) overview.value = { ...overview.value, settings: data }; notice.value = '锻造设置已保存。' }) }
  function dispose() { disposed = true; workspaceEpoch++; listEpoch++; invalidateSelection() }
  return { workspaceId, overview, settings, capabilityId, traceId, capability, trace, lastRun, comparisonTarget, loading, detailLoading, action, error, notice, pendingRun, setWorkspace, refresh, refreshCurrent, selectCapability, selectTrace, clearSelection: invalidateSelection, capabilityAction, approveNative, revise, create, createReplacement, rebuild, prepareModelComparison, compareLocal, compareWithModel, activateReplacement, rollback, feedbackTrace, run, feedbackInvocation, feedbackUsage, createJob, jobAction, saveSettings, dispose }
}
