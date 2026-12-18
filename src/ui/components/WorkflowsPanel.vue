<script setup lang="ts">
import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { Engine, Memory, Usage, Workspace } from '../../shared/types'
import type { LibraryReference } from '../../shared/library'
import type { TaskIntentDraft, TaskIntentHandoff } from '../../shared/task-intent'
import type { WorkflowCreateRun, WorkflowNode, WorkflowNodeDefinition, WorkflowPolicy, WorkflowReview, WorkflowRoleEngines, WorkflowRoleProfileId, WorkflowRun, WorkflowTemplate, WorkflowTemplateInput } from '../../shared/workflows'
import { MAX_AUTOMATIC_WORKFLOW_REPLANS, WORKFLOW_LIMITS } from '../../shared/workflows'
import { api, ApiError, errorText } from '../api'
import { statusLabels, SubmissionLedger } from '../state'
import { DEFAULT_GOAL_POLICY, policyDraft as makePolicyDraft, readWorkflowBudget, readWorkflowPolicy, workflowSourceError, workflowTemplateNodeError, type WorkflowPolicyDraft } from '../workflowPolicy'
const ReferencePicker = defineAsyncComponent(() => import('./ReferencePicker.vue'))
import type { DocumentReference } from './ResourcePanel.vue'

const props = withDefaults(defineProps<{ workspaceId: string | null; workspace?: Workspace | null; sessionId?: string | null; engines: Engine[]; revision?: number; online?: boolean; active?: boolean; initialGoal?: boolean; initialRunId?: string; preferredEngineId?: string; intentDraft?: TaskIntentDraft | null }>(), { active: true })
const emit = defineEmits<{ openSession: [sessionId: string]; handoff: [value: TaskIntentHandoff] }>()
const templates = ref<WorkflowTemplate[]>([]), runs = ref<WorkflowRun[]>([]), selectedRun = ref(''), nextCursor = ref<string | null>(null), historyLoading = ref(false)
const templateId = ref('builtin-analysis-review'), title = ref(''), goal = ref(''), engineId = ref('')
const policyDraft = ref<WorkflowPolicyDraft>(makePolicyDraft()), policyAuthorized = ref(false), sources = ref<LibraryReference[]>([]), sourcePickerOpen = ref(false)
const sourceBytes = computed(() => sources.value.reduce((sum, source) => sum + new TextEncoder().encode(source.content).byteLength, 0))
const sourceByteCount = (content: string) => new TextEncoder().encode(content).byteLength
type WorkflowRole = 'planner' | 'task' | 'reviewer'
type RoleDraft = Record<WorkflowRole, { engineId: string; profileId: WorkflowRoleProfileId; model: string }>
const defaultRoleDraft = (): RoleDraft => ({ planner: { engineId: '', profileId: 'synthesizer', model: '' }, task: { engineId: '', profileId: 'researcher', model: '' }, reviewer: { engineId: '', profileId: 'auditor', model: '' } })
const roleEngineDraft = ref<RoleDraft>(defaultRoleDraft())
const savedPreference = ref<{ engineId: string; policy: WorkflowPolicy; roleEngines?: WorkflowRoleEngines } | null>(null), preferenceApplied = ref(false), preferenceError = ref('')
type VerifiedToolOption = { id: string; name: string; version: number; kind: 'tool' | 'skill'; status: string; runtime?: string; stale: boolean; hash: string; validation: { passed: boolean; hash: string } | null }
const capabilities = ref<VerifiedToolOption[]>([]), capabilityLoading = ref(false), capabilityError = ref('')
const resumeMaxAttempts = ref<number | string>(''), resumeMaxTokens = ref<number | string>(''), resumeMaxCostUsd = ref<number | string>('')
const resumeRoleMaxAttempts = ref<Record<WorkflowRole, number | string>>({ planner: '', task: '', reviewer: '' })
const editorName = ref(''), editorDescription = ref(''), editorNodes = ref('[]'), editingId = ref('')
const loading = ref(false), saving = ref(false), error = ref(''), notice = ref('')
const instructions = ref(''), recapTitle = ref(''), recapContent = ref(''), recapConfirmed = ref(false), recapSaving = ref(false), savedMemoryId = ref('')
const pendingCreation = ref<WorkflowCreateRun | null>(null)
const drafts = new Map<string, { title: string; goal: string; engineId: string; templateId: string; policy: WorkflowPolicyDraft; roleEngines: RoleDraft; sources: LibraryReference[]; preferenceApplied: boolean }>()
function browserStorage() {
  try {
    const storage = globalThis.localStorage, key = 'omnis.workflow.pending.v1'
    return storage ? { getItem: (_key: string) => storage.getItem(key), setItem: (_key: string, value: string) => storage.setItem(key, value), removeItem: (_key: string) => storage.removeItem(key) } : undefined
  } catch { return undefined }
}
const submissionLedger = new SubmissionLedger(browserStorage())
const creationKey = (workspaceId: string) => `workflow-create:${workspaceId}`
let poll: ReturnType<typeof setInterval> | undefined, epoch = 0, historyEpoch = 0, actionEpoch = 0, templateContextEpoch = 0, memoryLookupEpoch = 0, capabilityEpoch = 0, preferredEngineApplied = false
let requestedInitialRunId = props.initialRunId ?? ''
const active = (run: WorkflowRun) => ['queued', 'running'].includes(run.status)
const online = computed(() => props.online !== false)
const visible = computed(() => props.active !== false)
const currentRun = computed(() => runs.value.find(run => run.id === selectedRun.value) ?? runs.value[0] ?? null)
const activeRun = currentRun
const recordView = ref<HTMLElement>()
async function focusRecord(id: string) {
  if (!runs.value.some(item => item.id === id)) return
  selectedRun.value = id
  await nextTick()
  recordView.value?.scrollIntoView?.({block:'start'})
}
defineExpose({focusRecord})
const currentReviewNode = computed(() => [...(currentRun.value?.nodes ?? [])].reverse().find(node => node.kind === 'reviewer' && node.status === 'completed' && (node.review || node.result)) ?? null)
const currentReviewAttempt = computed(() => currentReviewNode.value?.attempts.at(-1) ?? null)
const currentReviewSession = computed(() => currentReviewAttempt.value?.sessionId || currentReviewNode.value?.sessionId || '')
const reviewCanBeSaved = computed(() => !!currentRun.value && ['completed', 'failed'].includes(currentRun.value.status) && !!currentReviewNode.value && !!currentReviewSession.value)
const usageAttempts = computed(() => currentRun.value?.nodes.flatMap(node => node.attempts) ?? [])
const completedNodeCount = computed(() => currentRun.value?.nodes.filter(node => node.status === 'completed').length ?? 0)
const revisionRounds = computed(() => currentRun.value?.revisionRounds ?? Math.max(0, ...(currentRun.value?.nodes.map(node => node.review?.round ?? 0) ?? [])))
const currentTemplate = computed(() => templates.value.find(item => item.id === templateId.value) ?? null)
const isGoalTemplate = computed(() => templateId.value === 'builtin-goal-review')
const currentPolicy = computed(() => currentRun.value?.policy ?? null)
const editable = computed(() => !!editingId.value && !currentTemplate.value?.builtin)
const engineOptions = computed(() => {
  const needsProjectRead = currentTemplate.value?.nodes.some(node => node.taskKind === 'analysis' && !node.engineId) ?? true
  return props.engines.filter(engine => engine.id !== 'local' && engine.ready && (!needsProjectRead || engine.capabilities.projectRead))
})
const reviewerEngineOptions = computed(() => props.engines.filter(engine => engine.id !== 'local' && engine.ready && engine.capabilities.projectRead))
const verifiedToolOptions = computed(() => capabilities.value.filter(capability => capability.kind === 'tool' && capability.status === 'active' && capability.runtime === 'quickjs' && !capability.stale && capability.validation?.passed === true && capability.validation.hash === capability.hash))
const selectedToolsValid = computed(() => policyDraft.value.allowedCapabilityIds.every(id => verifiedToolOptions.value.some(item => item.id === id)))
const policyInput = computed(() => readWorkflowPolicy(policyDraft.value))
const policyInputError = computed(() => policyInput.value.error || workflowSourceError(sources.value) || (policyDraft.value.reviewerEngineId && !reviewerEngineOptions.value.some(engine => engine.id === policyDraft.value.reviewerEngineId) ? '所选复核引擎不可用，请重新选择。' : '') || (policyDraft.value.allowVerifiedTools && !selectedToolsValid.value ? '所选 QuickJS 工具已失效或不可用，请重新选择。' : ''))
const resumeInput = computed(() => readWorkflowBudget(resumeMaxAttempts.value, resumeMaxTokens.value, resumeMaxCostUsd.value))
const resumeRoleError = computed(() => {
  const maxAttempts = resumeInput.value.value?.maxAttempts
  for (const role of ['planner', 'task', 'reviewer'] as const) {
    const raw = resumeRoleMaxAttempts.value[role]
    if (raw === '' || raw == null) continue
    const number = Number(raw)
    if (!Number.isInteger(number) || number < 1 || number > 40 || maxAttempts != null && number > maxAttempts) return `${({ planner: '规划', task: '执行', reviewer: '复核' })[role]}角色尝试上限必须是 1–${maxAttempts ?? 40} 的整数，或留空移除已有上限。`
  }
  return ''
})
const resumePolicyError = computed(() => resumeInput.value.error || resumeRoleError.value)
const engineName = (id: string) => props.engines.find(engine => engine.id === id)?.name ?? id
const nodeStatus: Record<string, string> = { queued: '排队中', running: '执行中', completed: '已完成', skipped: '已跳过', failed: '失败', blocked: '等待重试', cancelled: '已取消', interrupted: '已中断' }
const runStatus: Record<string, string> = { queued: '排队中', running: '执行中', paused: '已暂停', completed: '已完成', failed: '失败', cancelled: '已取消', interrupted: '已中断' }
const nodeKind: Record<string, string> = { planner: '动态规划', task: '分析任务', reviewer: '独立复核' }
const bounded = (value: string, limit = 12000) => value.length > limit ? `${value.slice(0, limit)}\n[内容较长，已折叠显示]` : value
const date = (value: string | null) => value ? new Date(value).toLocaleString('zh-CN') : '尚未开始'
const tokenText = (value: number | null | undefined) => value == null ? '未知' : new Intl.NumberFormat('zh-CN').format(value)
const costText = (value: number | null | undefined) => value == null ? '未知' : `$${new Intl.NumberFormat('en-US', { minimumFractionDigits: 4, maximumFractionDigits: 6 }).format(value)}`
const routingLabel = (value: 'main' | 'low-cost') => value === 'main' ? '主模型' : '低成本模型'
const reviewLabel = (review: WorkflowReview) => review.verdict === 'approved' ? '已通过' : review.verdict === 'continue' ? '继续收集证据' : '需修正'
const pauseReasonLabels: Record<string, string> = { plan: '规划检查点需授权', attempts: '尝试次数阈值触发暂停', 'role-attempts': '单个角色尝试上限触发暂停', tokens: 'Token 用量阈值触发暂停', cost: '费用阈值触发暂停', 'unknown-usage': '用量未知，已暂停等待确认' }
const profileOptions: { id: WorkflowRoleProfileId; label: string }[] = [{ id: 'general', label: '通用专业' }, { id: 'researcher', label: '研究员' }, { id: 'auditor', label: '审计员' }, { id: 'skeptic', label: '质疑者' }, { id: 'synthesizer', label: '综合者' }]
function usageTotal(field: keyof Usage | 'tokens') {
  const attempts = usageAttempts.value
  const known = attempts.map(attempt => {
    if (field === 'tokens') {
      const input = attempt.usage?.inputTokens, output = attempt.usage?.outputTokens
      return typeof input === 'number' && Number.isFinite(input) && typeof output === 'number' && Number.isFinite(output) ? input + output : undefined
    }
    return attempt.usage?.[field]
  }).filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
  return { total: known.reduce((sum, value) => sum + value, 0), known: known.length, attempts: attempts.length }
}
function totalUsage(field: keyof Usage): string {
  const value = usageTotal(field)
  if (!value.attempts) return '尚无调用'
  if (!value.known) return '未知'
  return value.known === value.attempts ? String(field === 'costUsd' ? costText(value.total) : tokenText(value.total)) : `至少 ${field === 'costUsd' ? costText(value.total) : tokenText(value.total)}`
}
const budgetWarnings = computed(() => {
  const run = currentRun.value, policy = run?.policy
  if (!run || !policy) return []
  const warnings: string[] = [], attempts = usageAttempts.value.length
  const remainingAttempts = policy.maxAttempts - attempts
  if (remainingAttempts <= 0) warnings.push(`已达到总尝试上限 ${attempts}/${policy.maxAttempts}。`)
  else if (remainingAttempts <= Math.max(1, Math.ceil(policy.maxAttempts * 0.2))) warnings.push(`接近总尝试上限：剩余 ${remainingAttempts}/${policy.maxAttempts} 次。`)
  for (const [field, label, limit] of [['tokens', 'Token', policy.maxTokens], ['costUsd', '费用', policy.maxCostUsd]] as const) {
    if (limit == null) continue
    const measured = usageTotal(field)
    if (measured.known < measured.attempts) warnings.push(`${label}计量不完整；仅显示已报告用量。`)
    if (measured.total >= limit) warnings.push(`${label}已达到已报告上限。`)
    else if (measured.total >= limit * 0.8) warnings.push(`${label}接近已报告上限。`)
  }
  if (run.pauseReason) warnings.unshift(pauseReasonLabels[run.pauseReason] ?? '执行授权阈值已暂停工作流。')
  return [...new Set(warnings)]
})
function memoryMarker(runId: string) { return `来源工作流编号：${runId}` }
function recapBody(run: WorkflowRun, node: WorkflowNode): string {
  const review = node.review
  const attempt = node.attempts.at(-1)
  const summary = review?.summary || node.result
  const findings = review?.findings.length ? review.findings.map(item => {
    const title = run.nodes.find(candidate => candidate.id === item.nodeId)?.title ?? item.nodeId
    return `- ${title}：${item.instruction}${item.evidence ? `\n  依据：${item.evidence}` : ''}`
  }).join('\n') : '无未解决发现。'
  return [`复盘：${run.title}`, `目标：${run.goal}`, `复核结论：${review ? reviewLabel(review) : '已完成'}`, `复核摘要：${summary}`, `复核发现：\n${findings}`, `修正轮次：${run.revisionRounds ?? review?.round ?? 0}/2`, memoryMarker(run.id), `来源模板：${run.templateName}`, `来源复核会话：${attempt?.sessionId || node.sessionId || '未知'}`, `来源尝试：${attempt ? `#${attempt.number}` : '未知'}`].join('\n\n').slice(0, 12000)
}

function defaultEngine() {
  if (pendingCreation.value) return
  const preferred = engineOptions.value.find(engine => engine.id === props.preferredEngineId)
  if (preferred && !preferredEngineApplied) { engineId.value = preferred.id; preferredEngineApplied = true; return }
  if (engineId.value && engineOptions.value.some(engine => engine.id === engineId.value)) return
  engineId.value = preferred?.id ?? engineOptions.value.find(engine => engine.id !== 'local')?.id ?? engineOptions.value[0]?.id ?? ''
}

function roleEnginesPayload(): WorkflowRoleEngines {
  const payload: WorkflowRoleEngines = {}
  for (const role of ['planner', 'task', 'reviewer'] as const) {
    const draft = roleEngineDraft.value[role]
    const engine = role === 'reviewer' ? (draft.engineId || policyDraft.value.reviewerEngineId) : draft.engineId
    payload[role] = { ...(engine ? { engineId: engine } : {}), ...(draft.profileId ? { profileId: draft.profileId } : {}), ...(draft.model.trim() ? { model: draft.model.trim() } : {}) }
  }
  return payload
}
function saveSource(reference: DocumentReference) {
  const sourceError = workflowSourceError([...sources.value, reference])
  if (sourceError) { error.value = sourceError; return }
  if (sources.value.some(item => item.name === reference.name)) { error.value = '已引用同名资料；请先移除旧快照。'; return }
  sources.value = [...sources.value, { name: reference.name, content: reference.content }]
  sourcePickerOpen.value = false; policyAuthorized.value = false; error.value = ''
}
function removeSource(name: string) { sources.value = sources.value.filter(source => source.name !== name); policyAuthorized.value = false }
async function refreshCapabilities(scope: string) {
  const request = ++capabilityEpoch
  if (!online.value || !visible.value) return
  capabilityLoading.value = true; capabilityError.value = ''
  try {
    const data = await api<{ capabilities?: VerifiedToolOption[] }>(`/evolution?workspaceId=${encodeURIComponent(scope)}`)
    if (request === capabilityEpoch && scope === props.workspaceId) capabilities.value = Array.isArray(data?.capabilities) ? data.capabilities : []
  } catch (cause) { if (request === capabilityEpoch && scope === props.workspaceId) capabilityError.value = errorText(cause) }
  finally { if (request === capabilityEpoch && scope === props.workspaceId) capabilityLoading.value = false }
}
function toggleGoalTool(id: string, checked: boolean) {
  const selected = new Set(policyDraft.value.allowedCapabilityIds)
  if (checked) selected.add(id); else selected.delete(id)
  policyDraft.value.allowedCapabilityIds = [...selected]
  if (!selected.size) policyDraft.value.allowVerifiedTools = false
}

function preferenceStorage(): Storage | undefined {
  try { return globalThis.localStorage } catch { return undefined }
}
function preferenceKey(workspaceId: string) { return `omnis.workflow.goal-policy.${workspaceId}.v1` }
function loadPolicyPreference(workspaceId: string | null) {
  savedPreference.value = null; preferenceError.value = ''
  if (!workspaceId) return
  try {
    const raw = preferenceStorage()?.getItem(preferenceKey(workspaceId))
    if (!raw) return
    const stored = JSON.parse(raw) as { workspaceId?: unknown; engineId?: unknown; policy?: unknown; roleEngines?: WorkflowRoleEngines }
    if (!stored || stored.workspaceId !== workspaceId || typeof stored.engineId !== 'string' || !stored.policy || typeof stored.policy !== 'object') throw new Error('Invalid saved preference')
    const policy = stored.policy as WorkflowPolicy
    const validated = readWorkflowPolicy(makePolicyDraft(policy))
    if (!validated.value || validated.error) throw new Error('Invalid saved preference')
    savedPreference.value = { engineId: stored.engineId, policy: validated.value, roleEngines: stored.roleEngines }
  } catch { preferenceError.value = '此工作区的本机偏好无法读取；当前草稿未变更。' }
}
function savePolicyPreference() {
  const workspaceId = props.workspaceId
  if (!workspaceId || !isGoalTemplate.value || pendingCreation.value || !policyInput.value.value || policyInputError.value) return
  const value = { workspaceId, engineId: engineId.value, policy: policyInput.value.value, roleEngines: roleEnginesPayload() }
  try {
    const storage = preferenceStorage()
    if (!storage) throw new Error('Unavailable storage')
    storage.setItem(preferenceKey(workspaceId), JSON.stringify(value))
    savedPreference.value = { engineId: value.engineId, policy: { ...value.policy }, roleEngines: value.roleEngines }; preferenceError.value = ''
    notice.value = '已保存当前工作区的目标授权与预算偏好。'
  } catch { preferenceError.value = '本机偏好暂时无法保存；当前草稿仍保留。' }
}
function applyPolicyPreference() {
  if (!props.workspaceId || pendingCreation.value || saving.value || !savedPreference.value) return
  policyDraft.value = makePolicyDraft({ ...savedPreference.value.policy, allowDiagnostics: false }); policyAuthorized.value = false; preferenceApplied.value = true
  if (savedPreference.value.roleEngines) {
    for (const role of ['planner', 'task', 'reviewer'] as const) {
      const saved = savedPreference.value.roleEngines[role]
      if (saved) roleEngineDraft.value[role] = { engineId: saved.engineId ?? '', profileId: saved.profileId ?? roleEngineDraft.value[role].profileId, model: saved.model ?? '' }
    }
  }
  if (engineOptions.value.some(engine => engine.id === savedPreference.value!.engineId)) engineId.value = savedPreference.value.engineId
  else defaultEngine()
  notice.value = '已套用当前工作区保存的目标偏好；请核对本次授权。'
}
function restoreResumeBudget(run: WorkflowRun | null) {
  const policy = run?.policy
  resumeMaxAttempts.value = policy?.maxAttempts ?? ''
  resumeMaxTokens.value = policy?.maxTokens ?? ''
  resumeMaxCostUsd.value = policy?.maxCostUsd ?? ''
  resumeRoleMaxAttempts.value = { planner: policy?.roleMaxAttempts?.planner ?? '', task: policy?.roleMaxAttempts?.task ?? '', reviewer: policy?.roleMaxAttempts?.reviewer ?? '' }
}
function changedResumeRoleCaps(run: WorkflowRun): Partial<Record<WorkflowRole, number | null>> {
  const changes: Partial<Record<WorkflowRole, number | null>> = {}
  for (const role of ['planner', 'task', 'reviewer'] as const) {
    const old = run.policy?.roleMaxAttempts?.[role]
    const raw = resumeRoleMaxAttempts.value[role]
    if (raw === '' || raw == null) { if (old != null) changes[role] = null; continue }
    const next = Number(raw)
    if (old !== next) changes[role] = next
  }
  return changes
}
function restorePending(workspaceId: string | null) {
  pendingCreation.value = null
  if (!workspaceId) return
  const saved = submissionLedger.pending(creationKey(workspaceId))
  if (!saved) return
  try {
    const request = JSON.parse(saved.prompt) as Partial<WorkflowCreateRun>
    if (request.workspaceId !== workspaceId || typeof request.templateId !== 'string' || typeof request.title !== 'string' || typeof request.goal !== 'string' || typeof request.engineId !== 'string') throw new Error('Invalid workflow request')
    pendingCreation.value = { ...request, clientRequestId: saved.clientRequestId } as WorkflowCreateRun
    title.value = request.title; goal.value = request.goal; engineId.value = request.engineId; templateId.value = request.templateId
    if (request.policy) policyDraft.value = makePolicyDraft(request.policy)
  } catch { submissionLedger.settle(creationKey(workspaceId), saved.clientRequestId) }
}
function templateBody(value: WorkflowTemplate): WorkflowTemplateInput {
  return { name: value.name, description: value.description, nodes: value.nodes.map(node => ({ id: node.id, kind: node.kind, title: node.title, prompt: node.prompt, dependsOn: [...node.dependsOn], taskKind: node.taskKind, ...(node.engineId ? { engineId: node.engineId } : {}), ...(node.workflowRole ? { workflowRole: node.workflowRole } : {}) })) }
}
function editTemplate(value: WorkflowTemplate) {
  templateContextEpoch++
  templateId.value = value.id
  editingId.value = value.builtin ? '' : value.id
  editorName.value = value.name; editorDescription.value = value.description
  editorNodes.value = JSON.stringify(value.nodes.map(node => ({ id: node.id, kind: node.kind, title: node.title, prompt: node.prompt, dependsOn: node.dependsOn, taskKind: node.taskKind, ...(node.engineId ? { engineId: node.engineId } : {}), ...(node.workflowRole ? { workflowRole: node.workflowRole } : {}) })), null, 2)
}
function newTemplate() {
  templateContextEpoch++
  const source = currentTemplate.value ?? templates.value[0]
  if (source) {
    const copy = templateBody(source); editorName.value = `${source.name}（自定义）`; editorDescription.value = source.description
    editorNodes.value = JSON.stringify(copy.nodes, null, 2)
  } else { editorName.value = ''; editorDescription.value = ''; editorNodes.value = '[]' }
  editingId.value = ''
}
async function refresh(quiet = false) {
  if (!props.workspaceId) { templates.value = []; runs.value = []; selectedRun.value = ''; nextCursor.value = null; return }
  if (!online.value || !visible.value) return
  const request = ++epoch
  if (!quiet) { loading.value = true; error.value = '' }
  try {
    const [templateData, runData] = await Promise.all([
      api<{ templates: WorkflowTemplate[] }>('/workflow-templates'),
      api<WorkflowRun[] | { workflows: WorkflowRun[]; nextCursor?: string | null }>(`/workflows?workspaceId=${encodeURIComponent(props.workspaceId)}&limit=25`),
    ])
    if (request !== epoch) return
    const page = Array.isArray(runData) ? { workflows: runData, nextCursor: null } : runData
    templates.value = templateData.templates.filter(template => !template.nodes.some(node => node.taskKind === 'diagnostic'))
    runs.value = mergeRuns(page.workflows, runs.value)
    nextCursor.value = page.nextCursor ?? null
    const key = creationKey(props.workspaceId!)
    if (pendingCreation.value && submissionLedger.reconcile(key, runs.value.filter((run): run is WorkflowRun & { clientRequestId: string } => typeof run.clientRequestId === 'string'))) {
      pendingCreation.value = null; title.value = ''; goal.value = ''
    }
    if (requestedInitialRunId && runs.value.some(value => value.id === requestedInitialRunId)) { selectedRun.value = requestedInitialRunId; requestedInitialRunId = '' }
    if (!templates.value.some(value => value.id === templateId.value)) templateId.value = templates.value[0]?.id ?? ''
    if (!runs.value.some(value => value.id === selectedRun.value)) selectedRun.value = runs.value[0]?.id ?? ''
    if (!editorName.value && currentTemplate.value) editTemplate(currentTemplate.value)
    defaultEngine()
  } catch (cause) { if (request === epoch && !quiet) error.value = errorText(cause) }
  finally { if (request === epoch) loading.value = false }
}
function mergeRuns(primary: WorkflowRun[], existing: WorkflowRun[]): WorkflowRun[] {
  const merged = [...primary]
  for (const run of existing) if (!merged.some(item => item.id === run.id)) merged.push(run)
  return merged
}
async function loadMoreRuns() {
  const cursor = nextCursor.value, scope = props.workspaceId
  if (!online.value || !visible.value || !scope || !cursor || historyLoading.value) return
  const request = ++historyEpoch
  historyLoading.value = true
  try {
    const page = await api<WorkflowRun[] | { workflows: WorkflowRun[]; nextCursor?: string | null }>(`/workflows?workspaceId=${encodeURIComponent(scope)}&limit=25&cursor=${encodeURIComponent(cursor)}`)
    if (request !== historyEpoch || scope !== props.workspaceId) return
    const data = Array.isArray(page) ? { workflows: page, nextCursor: null } : page
    runs.value = mergeRuns(runs.value, data.workflows)
    nextCursor.value = data.nextCursor ?? null
  } catch (cause) { if (request === historyEpoch && scope === props.workspaceId) error.value = errorText(cause) }
  finally { if (request === historyEpoch && scope === props.workspaceId) historyLoading.value = false }
}
function syncPoll() {
  if (poll) clearInterval(poll)
  poll = online.value && visible.value && runs.value.some(active) ? setInterval(() => { void refresh(true) }, 1600) : undefined
}
async function createRun() {
  if (!online.value || !props.workspaceId || saving.value || (!pendingCreation.value && (!templateId.value || !engineId.value || !goal.value.trim()))) return
  if (!pendingCreation.value && isGoalTemplate.value && (!policyAuthorized.value || policyInputError.value || !policyInput.value.value)) return
  const scope = props.workspaceId, key = creationKey(scope), operation = ++actionEpoch
  const policy = isGoalTemplate.value && policyInput.value.value ? { ...policyInput.value.value, allowDiagnostics: false } : undefined
  const payload = pendingCreation.value ?? {
    workspaceId: scope, templateId: templateId.value, title: title.value.trim() || goal.value.trim().slice(0, 80), goal: goal.value.trim(), engineId: engineId.value,
    ...(policy ? { policy } : {}),
    ...(isGoalTemplate.value ? { sources: sources.value.map(source => ({ ...source })), roleEngines: roleEnginesPayload() } : {}),
  }
  const { clientRequestId: _requestId, ...fields } = payload
  const entry = submissionLedger.begin(key, { prompt: JSON.stringify(fields), engineId: fields.engineId })
  const request: WorkflowCreateRun = { ...fields, clientRequestId: entry.clientRequestId }
  pendingCreation.value = request
  saving.value = true; error.value = ''; notice.value = ''
  try {
    const run = await api<WorkflowRun>('/workflows', { method: 'POST', body: request })
    submissionLedger.settle(key, request.clientRequestId)
    if (operation !== actionEpoch || scope !== props.workspaceId) {
      if (scope === props.workspaceId) {
        runs.value = [run, ...runs.value.filter(value => value.id !== run.id)]; selectedRun.value = run.id
        if (pendingCreation.value?.clientRequestId === request.clientRequestId) pendingCreation.value = null
        syncPoll(); void refresh(true)
        return
      }
      const draft = drafts.get(scope)
      if (draft?.goal === request.goal) drafts.set(scope, { ...draft, title: '', goal: '' })
      return
    }
    pendingCreation.value = null
    title.value = ''; goal.value = ''; runs.value = [run, ...runs.value.filter(value => value.id !== run.id)]; selectedRun.value = run.id
    notice.value = '工作流已保存并加入共享执行队列。'; syncPoll(); void refresh(true); void focusRecord(run.id)
  } catch (cause) {
    if (cause instanceof ApiError && cause.status < 500 && cause.status !== 408) submissionLedger.settle(key, request.clientRequestId)
    if (operation !== actionEpoch || scope !== props.workspaceId) return
    if (!submissionLedger.pending(key)) pendingCreation.value = null
    error.value = errorText(cause)
  }
  finally { if (operation === actionEpoch && scope === props.workspaceId) saving.value = false }
}
async function saveTemplate() {
  if (!online.value) return
  const context = templateContextEpoch, scope = props.workspaceId
  let nodes: WorkflowNodeDefinition[]
  try { nodes = JSON.parse(editorNodes.value) as WorkflowNodeDefinition[] }
  catch { error.value = '节点配置必须是有效 JSON。'; return }
  const nodeError = workflowTemplateNodeError(nodes)
  if (nodeError) { error.value = nodeError; return }
  if (nodes.some(node => node.taskKind === 'diagnostic')) { error.value = '新建工作流仅支持模型分析节点；已有诊断记录仍可查看。'; return }
  const body = { name: editorName.value.trim(), description: editorDescription.value.trim(), nodes }
  saving.value = true; error.value = ''; notice.value = ''
  try {
    const saved = await api<WorkflowTemplate>(editingId.value ? `/workflow-templates/${encodeURIComponent(editingId.value)}` : '/workflow-templates', { method: editingId.value ? 'PATCH' : 'POST', body })
    if (scope !== props.workspaceId) return
    templates.value = [...templates.value.filter(item => item.id !== saved.id), saved]
    if (context !== templateContextEpoch) return
    templateId.value = saved.id; editingId.value = saved.id
    notice.value = '可复用工作流模板已保存。'
  } catch (cause) { if (scope === props.workspaceId && context === templateContextEpoch) error.value = errorText(cause) }
  finally { if (scope === props.workspaceId) saving.value = false }
}
async function removeTemplate() {
  if (!online.value || !editingId.value) return
  const context = templateContextEpoch, scope = props.workspaceId, removedId = editingId.value
  saving.value = true; error.value = ''
  try {
    await api(`/workflow-templates/${encodeURIComponent(removedId)}`, { method: 'DELETE' })
    if (scope !== props.workspaceId) return
    templates.value = templates.value.filter(item => item.id !== removedId)
    if (context !== templateContextEpoch || editingId.value !== removedId) return
    editingId.value = ''; templateId.value = templates.value[0]?.id ?? ''
    if (currentTemplate.value) editTemplate(currentTemplate.value)
    notice.value = '自定义模板已删除。'
  } catch (cause) { if (scope === props.workspaceId && context === templateContextEpoch) error.value = errorText(cause) }
  finally { if (scope === props.workspaceId) saving.value = false }
}
async function action(run: WorkflowRun, actionName: 'cancel' | 'retry' | 'pause' | 'resume', extraInstructions = '') {
  if (!online.value || saving.value || run.workspaceId !== props.workspaceId) return
  if (actionName === 'resume' && run.policy && (!resumeInput.value.value || resumePolicyError.value)) return
  const operation = ++actionEpoch, scope = props.workspaceId
  saving.value = true; error.value = ''; notice.value = ''
  try {
    const body: Record<string, unknown> = {}
    if (['pause', 'resume'].includes(actionName) && extraInstructions.trim()) body.instructions = extraInstructions.trim()
    if (actionName === 'resume' && run.policy && resumeInput.value.value) {
      const roleMaxAttempts = changedResumeRoleCaps(run)
      body.policy = { ...resumeInput.value.value, ...(Object.keys(roleMaxAttempts).length ? { roleMaxAttempts } : {}) }
    }
    const result = await api<WorkflowRun>(`/workflows/${encodeURIComponent(run.id)}/${actionName}`, { method: 'POST', body })
    if (operation !== actionEpoch || scope !== props.workspaceId) return
    runs.value = runs.value.map(value => value.id === result.id ? result : value); selectedRun.value = result.id
    if (actionName === 'pause' || actionName === 'resume') { instructions.value = ''; restoreResumeBudget(result) }
    notice.value = actionName === 'cancel' ? '已取消工作流并等待子任务清理完成。' : actionName === 'retry' ? '已从失败检查点继续，成功节点结果已保留。' : actionName === 'pause' ? '工作流已暂停，已完成节点结果继续保留。' : '工作流已恢复，已完成节点结果继续保留。'
    syncPoll(); void refresh(true)
  } catch (cause) { if (operation === actionEpoch && scope === props.workspaceId) error.value = errorText(cause) }
  finally { if (operation === actionEpoch && scope === props.workspaceId) saving.value = false }
}
async function restoreSavedMemory(runId: string, scope: string) {
  const request = ++memoryLookupEpoch, marker = memoryMarker(runId)
  try {
    const memories = await api<Memory[]>(`/memories?workspaceId=${encodeURIComponent(scope)}`)
    if (request !== memoryLookupEpoch || scope !== props.workspaceId || runId !== currentRun.value?.id) return
    const saved = memories.find(memory => memory.content.includes(marker))
    if (saved) savedMemoryId.value = saved.id
  } catch { /* The recap remains saveable; the action checks the project memory list again. */ }
}
async function refreshMemoryCandidates(scope: string, runId: string) {
  try {
    await api('/memory-knowledge/discover', { method: 'POST', body: { workspaceId: scope } })
    if (scope === props.workspaceId && runId === currentRun.value?.id) notice.value += ' 已刷新经验候选；能力配方仍需在项目记忆面板审阅并确认。'
  } catch {
    if (scope === props.workspaceId && runId === currentRun.value?.id) notice.value += ' 候选刷新未完成，可在项目记忆面板重新发现。'
  }
}
async function saveRetrospective() {
  const run = currentRun.value, node = currentReviewNode.value, scope = props.workspaceId, sessionId = currentReviewSession.value
  if (!online.value || !run || !node || !scope || run.workspaceId !== scope || !sessionId || !reviewCanBeSaved.value || !recapConfirmed.value || recapSaving.value || !recapTitle.value.trim() || !recapContent.value.trim()) return
  const marker = memoryMarker(run.id), request = ++memoryLookupEpoch
  recapSaving.value = true; error.value = ''; notice.value = ''
  try {
    const existing = await api<Memory[]>(`/memories?workspaceId=${encodeURIComponent(scope)}`)
    if (scope !== props.workspaceId || run.id !== currentRun.value?.id || request !== memoryLookupEpoch) return
    const saved = existing.find(memory => memory.content.includes(marker))
    if (saved) {
      savedMemoryId.value = saved.id; recapConfirmed.value = false; notice.value = '这次复盘已保存为项目记忆；来源链接到独立复核会话。'
      await refreshMemoryCandidates(scope, run.id)
      return
    }
    const body = recapContent.value.trim().replaceAll(marker, '').trim()
    const content = `${body.slice(0, Math.max(0, 12000 - marker.length - 2))}\n\n${marker}`
    const created = await api<Memory>('/memories', { method: 'POST', body: { sessionId, title: recapTitle.value.trim(), content } })
    if (scope !== props.workspaceId || run.id !== currentRun.value?.id) return
    savedMemoryId.value = created.id; recapConfirmed.value = false
    notice.value = '复盘已保存为项目记忆，来源链接到独立复核会话。'
    await refreshMemoryCandidates(scope, run.id)
  } catch (cause) { if (scope === props.workspaceId && run.id === currentRun.value?.id) error.value = errorText(cause) }
  finally { if (scope === props.workspaceId && run.id === currentRun.value?.id) recapSaving.value = false }
}
function dependencyTitles(node: WorkflowNode, run: WorkflowRun) { return node.dependsOn.map(id => run.nodes.find(value => value.id === id)?.title ?? id).join('、') }
function actualRouteLabel(node: WorkflowNode) {
  const route = node.attempts.at(-1)?.routing
  return route ? `${routingLabel(route.selected)}${route.model ? ` · ${route.model}` : ''}` : ''
}
function openAttempt(attempt: WorkflowNode['attempts'][number]) { if (attempt.sessionId) emit('openSession', attempt.sessionId) }

watch(() => props.workspaceId, (scope, previous) => {
  templateContextEpoch++
  memoryLookupEpoch++; instructions.value = ''; recapConfirmed.value = false; recapSaving.value = false; recapTitle.value = ''; recapContent.value = ''; savedMemoryId.value = ''
  if (previous) drafts.set(previous, { title: title.value, goal: goal.value, engineId: engineId.value, templateId: templateId.value, policy: { ...policyDraft.value, roleMaxAttempts: { ...policyDraft.value.roleMaxAttempts }, allowedCapabilityIds: [...policyDraft.value.allowedCapabilityIds] }, roleEngines: JSON.parse(JSON.stringify(roleEngineDraft.value)) as RoleDraft, sources: sources.value.map(item => ({ ...item })), preferenceApplied: preferenceApplied.value })
  epoch++; historyEpoch++; actionEpoch++; capabilityEpoch++; historyLoading.value = false; saving.value = false; error.value = ''; notice.value = ''; runs.value = []; selectedRun.value = ''; nextCursor.value = null; capabilities.value = []; capabilityError.value = ''
  const draft = scope ? drafts.get(scope) : undefined
  title.value = draft?.title ?? ''; goal.value = draft?.goal ?? ''; engineId.value = draft?.engineId ?? ''; templateId.value = draft?.templateId ?? (props.initialGoal ? 'builtin-goal-review' : 'builtin-analysis-review')
  policyDraft.value = draft?.policy ? { ...draft.policy, roleMaxAttempts: { ...draft.policy.roleMaxAttempts }, allowedCapabilityIds: [...draft.policy.allowedCapabilityIds] } : makePolicyDraft(); roleEngineDraft.value = draft?.roleEngines ? JSON.parse(JSON.stringify(draft.roleEngines)) as RoleDraft : defaultRoleDraft(); sources.value = draft?.sources?.map(item => ({ ...item })) ?? []; preferenceApplied.value = draft?.preferenceApplied ?? false
  preferredEngineApplied = false; policyAuthorized.value = false; loadPolicyPreference(scope); restorePending(scope); void refresh(); syncPoll()
})
watch(() => props.online, (value, previous) => {
  if (value === false) syncPoll()
  else if (previous === false) { void refresh(true); syncPoll() }
})
watch(() => props.active, (value, previous) => {
  if (value === false) { epoch++; historyEpoch++; loading.value = false; historyLoading.value = false }
  else if (previous === false) { void refresh(true); if (isGoalTemplate.value && props.workspaceId) void refreshCapabilities(props.workspaceId) }
  syncPoll()
})
watch(() => `${currentRun.value?.id ?? ''}:${currentReviewNode.value?.id ?? ''}:${currentReviewNode.value?.review?.round ?? ''}:${currentReviewNode.value?.review?.summary ?? currentReviewNode.value?.result ?? ''}`, () => {
  memoryLookupEpoch++; instructions.value = ''; recapConfirmed.value = false; savedMemoryId.value = ''
  const run = currentRun.value, reviewNode = currentReviewNode.value
  recapTitle.value = run ? `复盘：${run.title}`.slice(0, 160) : ''
  recapContent.value = run && reviewNode ? recapBody(run, reviewNode) : ''
  if (run && reviewNode && online.value && run.workspaceId === props.workspaceId) void restoreSavedMemory(run.id, run.workspaceId)
}, { immediate: true })
watch(() => props.revision, () => { void refresh(true) })
watch(() => props.engines, defaultEngine, { deep: true })
watch(runs, syncPoll, { deep: true })
watch(() => currentRun.value?.id, () => restoreResumeBudget(currentRun.value))
watch(() => JSON.stringify([templateId.value, title.value, goal.value, engineId.value, policyDraft.value, roleEngineDraft.value, sources.value]), () => { if (!pendingCreation.value) policyAuthorized.value = false }, { flush: 'sync' })
watch([editorName, editorDescription, editorNodes], () => { templateContextEpoch++ })
watch(templateId, id => { const value = templates.value.find(item => item.id === id); if (value) editTemplate(value); defaultEngine(); if (id === 'builtin-goal-review' && props.workspaceId) void refreshCapabilities(props.workspaceId) })
watch(() => props.initialRunId, id => { requestedInitialRunId = id ?? ''; if (requestedInitialRunId && runs.value.some(run => run.id === requestedInitialRunId)) { selectedRun.value = requestedInitialRunId; requestedInitialRunId = '' } })
watch(() => props.initialGoal, value => { if (value && !pendingCreation.value) { templateId.value = 'builtin-goal-review'; policyAuthorized.value = false } })
watch(() => JSON.stringify(props.intentDraft ?? null), raw => {
  if (!raw || raw === 'null' || pendingCreation.value) return
  let incoming: TaskIntentDraft
  try { incoming = JSON.parse(raw) as TaskIntentDraft } catch { return }
  if (incoming.target !== 'workflow') return
  if (incoming.scope.workspaceId !== props.workspaceId) { notice.value = '此任务草稿属于另一个工作区；切换到对应工作区后再导入。'; return }
  if (!props.workspaceId) return
  templateId.value = 'builtin-goal-review'; title.value = incoming.goal.trim().slice(0, 120); goal.value = incoming.goal.slice(0, 16000)
  sources.value = incoming.sources.slice(0, 4).map(source => ({ name: source.name, content: source.content }))
  policyDraft.value = makePolicyDraft({
    ...DEFAULT_GOAL_POLICY,
    ...(incoming.budget.maxAttempts ? { maxAttempts: incoming.budget.maxAttempts } : {}),
    ...(incoming.budget.maxTokens ? { maxTokens: incoming.budget.maxTokens } : {}),
    ...(incoming.budget.maxCostUsd ? { maxCostUsd: incoming.budget.maxCostUsd } : {}),
    ...(incoming.workflow?.adaptiveReplanning ? { adaptiveReplanning: true } : {}),
    ...(incoming.workflow?.earlyFinish ? { earlyFinish: true } : {}),
  })
  const roles = defaultRoleDraft()
  for (const role of ['planner', 'task', 'reviewer'] as const) {
    const selected = incoming.workflow?.roleEngines?.[role]
    if (selected) roles[role] = { ...roles[role], engineId: selected.engineId ?? '', model: selected.model ?? '', profileId: selected.profileId ?? roles[role].profileId }
  }
  roleEngineDraft.value = roles
  if (engineOptions.value.some(engine => engine.id === incoming.scope.engineId)) engineId.value = incoming.scope.engineId
  policyAuthorized.value = false; preferenceApplied.value = false
  notice.value = '已导入任务卡草稿和文本来源；提交前仍需核对目标、模型和额度并明确授权。'
}, { immediate: true })
onMounted(() => { if (props.initialGoal) templateId.value = 'builtin-goal-review'; loadPolicyPreference(props.workspaceId); restorePending(props.workspaceId); defaultEngine(); void refresh() })
onBeforeUnmount(() => { epoch++; historyEpoch++; actionEpoch++; templateContextEpoch++; memoryLookupEpoch++; capabilityEpoch++; if (poll) clearInterval(poll) })
</script>

<template>
  <section class="workflows-panel" aria-label="团队工作流">
    <header class="wf-head">
      <div><h2>团队工作流</h2><p>任务依赖、独立会话、失败恢复与复核记录</p></div>
      <button class="wf-button secondary" type="button" :disabled="loading || !workspaceId || !online" @click="refresh()">{{ loading ? '读取中…' : '刷新' }}</button>
    </header>
    <p v-if="!workspaceId" class="wf-empty">先选择工作区，再创建可追溯的工作流。</p>
    <template v-else>
      <p v-if="!online" class="wf-note wf-offline" role="status">主机当前离线。已加载的工作流记录保留显示；恢复连接后可刷新、暂停或继续。</p>
      <p v-if="error" class="wf-error" role="alert">{{ error }}</p>
      <p v-if="notice" class="wf-notice" role="status">{{ notice }}</p>

      <section class="wf-card" aria-labelledby="wf-create-title">
        <h3 id="wf-create-title">{{ isGoalTemplate ? '自主目标' : '启动工作流' }}</h3>
        <label>目标<textarea v-model="goal" maxlength="16000" rows="3" placeholder="描述希望团队共同核验的目标和范围" :disabled="saving || !!pendingCreation" /></label>
        <details class="wf-advanced"><summary>模型与模板 · {{ engineName(engineId) || '选择模型' }}</summary><div class="wf-advanced-content">
        <label>工作流模板
          <select v-model="templateId" :disabled="saving || !!pendingCreation || !templates.length">
            <option v-for="template in templates" :key="template.id" :value="template.id">{{ template.name }}{{ template.builtin ? ' · 内置' : '' }}</option>
          </select>
        </label>
        <p v-if="currentTemplate" class="wf-note">{{ currentTemplate.description }} · {{ currentTemplate.nodes.length }} 个初始节点</p>
        <label>执行引擎
          <select v-model="engineId" aria-label="执行引擎" :disabled="saving || !!pendingCreation || !engineOptions.length">
            <option v-for="engine in engineOptions" :key="engine.id" :value="engine.id">{{ engine.name }}</option>
          </select>
        </label>
        <p v-if="!engineOptions.length" class="wf-error">当前模板需要支持受控只读项目访问的模型。请先在设置中连接可用模型。</p>
        <label>名称（可选）<input v-model="title" maxlength="120" placeholder="例如：发布前独立审查" :disabled="saving || !!pendingCreation" /></label>
        </div></details>
        <section class="wf-sources" aria-label="目标引用资料">
        <div class="wf-card-title"><strong>目标引用资料</strong><span class="wf-count">{{ sources.length }}/4 · {{ sourceBytes.toLocaleString() }}/131,072 字节</span></div>
          <ul v-if="sources.length" class="wf-source-list"><li v-for="source in sources" :key="source.name"><span><strong>{{ source.name }}</strong><small>{{ sourceByteCount(source.content).toLocaleString() }} 字节</small></span><button class="wf-link" type="button" :disabled="saving || !!pendingCreation" @click="removeSource(source.name)">移除</button></li></ul>
          <button v-if="workspace" class="wf-button secondary" type="button" :disabled="saving || !!pendingCreation || sources.length >= 4" @click="sourcePickerOpen = true">从项目添加资料</button>
        </section>
        <details v-if="isGoalTemplate" class="wf-advanced wf-role-settings" aria-label="角色引擎与专业角色"><summary>角色与尝试次数（可选）</summary><div class="wf-advanced-content">
          <p class="wf-note">每个角色可使用独立只读引擎和专业提示；模型凭据仍由当前连接设置管理。</p>
          <label>规划引擎<select v-model="roleEngineDraft.planner.engineId" aria-label="规划引擎" :disabled="saving || !!pendingCreation"><option value="">沿用默认执行引擎</option><option v-for="engine in reviewerEngineOptions" :key="engine.id" :value="engine.id">{{ engine.name }}</option></select></label>
          <label>规划专业角色<select v-model="roleEngineDraft.planner.profileId" aria-label="规划专业角色" :disabled="saving || !!pendingCreation"><option v-for="profile in profileOptions" :key="profile.id" :value="profile.id">{{ profile.label }}</option></select></label>
          <label>执行引擎<select v-model="roleEngineDraft.task.engineId" aria-label="执行引擎" :disabled="saving || !!pendingCreation"><option value="">沿用默认执行引擎</option><option v-for="engine in reviewerEngineOptions" :key="engine.id" :value="engine.id">{{ engine.name }}</option></select></label>
          <label>执行专业角色<select v-model="roleEngineDraft.task.profileId" aria-label="执行专业角色" :disabled="saving || !!pendingCreation"><option v-for="profile in profileOptions" :key="profile.id" :value="profile.id">{{ profile.label }}</option></select></label>
          <label>复核引擎<select v-model="policyDraft.reviewerEngineId" aria-label="复核引擎" :disabled="saving || !!pendingCreation"><option value="">沿用执行引擎</option><option v-for="engine in reviewerEngineOptions" :key="engine.id" :value="engine.id">{{ engine.name }}</option><option v-if="policyDraft.reviewerEngineId && !reviewerEngineOptions.some(engine => engine.id === policyDraft.reviewerEngineId)" :value="policyDraft.reviewerEngineId">{{ engineName(policyDraft.reviewerEngineId) }}（不可用）</option></select></label>
          <label>复核专业角色<select v-model="roleEngineDraft.reviewer.profileId" aria-label="复核专业角色" :disabled="saving || !!pendingCreation"><option v-for="profile in profileOptions" :key="profile.id" :value="profile.id">{{ profile.label }}</option></select></label>
          <label v-for="role in (['planner', 'task', 'reviewer'] as const)" :key="role">{{ ({ planner: '规划', task: '执行', reviewer: '复核' })[role] }}尝试上限（可选）<input v-model="policyDraft.roleMaxAttempts[role]" :aria-label="({ planner: '规划', task: '执行', reviewer: '复核' })[role] + '尝试上限'" type="number" min="1" max="40" :disabled="saving || !!pendingCreation" /></label>
        </div></details>
        <section v-if="isGoalTemplate" class="wf-policy" aria-label="执行授权与预算">
          <div class="wf-policy-head"><strong>执行授权与预算</strong><button v-if="savedPreference" class="wf-link" type="button" :disabled="saving || !!pendingCreation" @click="applyPolicyPreference">套用已保存偏好</button></div>
          <p v-if="savedPreference" class="wf-note">此工作区已保存本机偏好。{{ preferenceApplied ? '当前已手动套用；' : '可手动套用；' }}创建前请核对本次授权。</p>
          <p v-if="preferenceError" class="wf-error" role="status">{{ preferenceError }}</p>
          <div class="wf-budget-fields">
          <label>最大尝试次数<input v-model="policyDraft.maxAttempts" aria-label="最大尝试次数" type="number" min="1" max="40" :disabled="saving || !!pendingCreation" /></label>
          <label>最大 Token（可选）<input v-model="policyDraft.maxTokens" aria-label="最大 Token" type="number" min="1" max="10000000" :disabled="saving || !!pendingCreation" /></label>
          <label>最大费用 USD（可选）<input v-model="policyDraft.maxCostUsd" aria-label="最大费用 USD" type="number" min="0.000001" max="10000" step="any" :disabled="saving || !!pendingCreation" /></label>
          </div>
          <p class="wf-note">规划、执行与独立复核会调用模型并可能产生费用。Token 或费用留空表示不设该阈值；用量未知或已达阈值时暂停，单次执行可能超过预算阈值。</p>
          <details class="wf-advanced"><summary>更多执行设置与工具授权</summary><div class="wf-advanced-content">
          <label class="wf-confirm"><input v-model="policyDraft.repairPlan" aria-label="允许修复无效规划" type="checkbox" :disabled="saving || !!pendingCreation" />允许一次无效规划的结构修复（计入尝试和用量）</label>
          <label class="wf-confirm"><input v-model="policyDraft.pauseAfterPlan" aria-label="规划后先暂停" type="checkbox" :disabled="saving || !!pendingCreation" />规划完成后先暂停，确认计划再执行</label>
          <label class="wf-confirm"><input v-model="policyDraft.adaptiveReplanning" aria-label="允许证据驱动重规划" type="checkbox" :disabled="saving || !!pendingCreation" />允许根据新证据追加受额度限制的规划节点</label>
          <label class="wf-confirm"><input v-model="policyDraft.earlyFinish" aria-label="允许复核后提前完成" type="checkbox" :disabled="saving || !!pendingCreation" />允许独立复核在已有证据充分时提前结束</label>
          <label>目标执行偏好（可选）<textarea v-model="policyDraft.guidance" aria-label="目标执行偏好" rows="2" maxlength="2000" placeholder="例如：先列出证据来源，保留未解决问题" :disabled="saving || !!pendingCreation" /></label>
          <section class="wf-tools-opt-in" aria-label="受控工具授权">
            <strong>受控 QuickJS 工具（可选）</strong>
            <p class="wf-note">只列出当前工作区已启用、验证通过且与当前版本匹配的工具。每个工具仍受宿主策略约束。</p>
            <p v-if="capabilityLoading" class="wf-note" role="status">正在读取已验证工具…</p>
            <p v-else-if="capabilityError" class="wf-note">无法确认可用工具：{{ capabilityError }}</p>
            <p v-else-if="!verifiedToolOptions.length" class="wf-note">当前工作区没有可选的已验证 QuickJS 工具。</p>
            <label v-for="tool in verifiedToolOptions" :key="tool.id" class="wf-confirm"><input type="checkbox" :checked="policyDraft.allowedCapabilityIds.includes(tool.id)" :disabled="saving || !!pendingCreation" :aria-label="'选择工具 ' + tool.name" @change="toggleGoalTool(tool.id, ($event.target as HTMLInputElement).checked)" />允许 {{ tool.name }} · v{{ tool.version }}</label>
            <label class="wf-confirm"><input v-model="policyDraft.allowVerifiedTools" aria-label="允许已审核 QuickJS 工具" type="checkbox" :disabled="saving || !!pendingCreation || !verifiedToolOptions.length" />我授权本次目标调用所选的 QuickJS 工具</label>
          </section>
          <p class="wf-note">总尝试次数与角色上限包含重试、规划修复和复核修正。每份引用资料最多 64 KiB，合计最多 128 KiB。</p>
          <button class="wf-button secondary" type="button" :disabled="saving || !!pendingCreation || !!policyInputError" @click="savePolicyPreference">保存为本工作区偏好</button>
          </div></details>
          <label class="wf-confirm"><input v-model="policyAuthorized" aria-label="确认授权目标执行" type="checkbox" :disabled="saving || !!pendingCreation" />我确认授权按上述额度执行目标、规划和独立复核。</label>
          <p v-if="!pendingCreation && policyInputError" class="wf-error" role="alert">{{ policyInputError }}</p>
        </section>
        <button class="wf-button primary" type="button" :disabled="!online || saving || (!pendingCreation && (!engineId || !goal.trim() || !templates.length || (isGoalTemplate && (!policyAuthorized || !!policyInputError))))" @click="createRun">{{ saving ? '处理中…' : pendingCreation ? '重试提交' : '创建并排队' }}</button>
        <p v-if="pendingCreation && !saving" class="wf-note">上一次提交结果尚未确认；重试使用原目标和去重标识。</p>
        <details class="wf-advanced"><summary>执行说明</summary><p class="wf-note">分析节点使用受控只读项目工具。规划每轮输出最多 {{ WORKFLOW_LIMITS.planBytes / 1024 }} KiB；自动重规划最多 {{ MAX_AUTOMATIC_WORKFLOW_REPLANS }} 轮。重规划、修复与复核均计入额度，节点由共享队列调度。</p></details>
      </section>

      <details class="wf-card wf-template-editor" aria-labelledby="wf-template-title"><summary id="wf-template-title">复用与编辑模板</summary><div class="wf-advanced-content">
        <div class="wf-card-title"><button class="wf-link" type="button" @click="newTemplate">复制为自定义模板</button></div>
        <div class="wf-inline"><label>当前模板
          <select v-model="templateId" :disabled="saving || !!pendingCreation"><option v-for="template in templates" :key="template.id" :value="template.id">{{ template.name }}</option></select>
        </label><button class="wf-button secondary" type="button" :disabled="!!pendingCreation" @click="currentTemplate && editTemplate(currentTemplate)">编辑</button></div>
        <label>模板名称<input v-model="editorName" maxlength="120" placeholder="工作流名称" /></label>
        <label>说明<input v-model="editorDescription" maxlength="1000" placeholder="适用范围" /></label>
        <label>节点 DAG（JSON）<textarea v-model="editorNodes" rows="8" spellcheck="false" class="wf-code" aria-label="工作流节点 DAG JSON" /></label>
        <div class="wf-actions"><button class="wf-button secondary" type="button" :disabled="!online || saving || !editorName.trim()" @click="saveTemplate">{{ saving ? '保存中…' : editable ? '保存修改' : '保存为新模板' }}</button><button v-if="editable" class="wf-button danger" type="button" :disabled="!online || saving" @click="removeTemplate">删除自定义模板</button></div>
        <p class="wf-note">支持 task、planner、reviewer 节点及 dependsOn 依赖；新建节点使用只读分析。复制目标模板会保留目标节点用途。</p>
      </div></details>

      <section class="wf-card" aria-labelledby="wf-runs-title">
        <div class="wf-card-title"><h3 id="wf-runs-title">工作流记录</h3><span class="wf-count">已载入 {{ runs.length }} 条</span></div>
        <p v-if="!runs.length" class="wf-empty">此工作区还没有已保存的工作流。</p>
        <div v-else class="wf-layout">
          <nav class="wf-run-list" aria-label="工作流记录">
            <button v-for="run in runs" :key="run.id" class="wf-run-row" :class="{ selected: currentRun?.id === run.id }" :aria-pressed="currentRun?.id === run.id" type="button" @click="selectedRun = run.id">
              <span class="wf-row-top"><strong>{{ run.title }}</strong><span class="wf-pill" :class="run.status">{{ runStatus[run.status] }}</span></span>
              <small>{{ run.templateName }} · {{ date(run.createdAt) }}</small>
              <small>{{ run.nodes.filter(node => node.status === 'completed').length }}/{{ run.nodes.length }} 节点完成</small>
            </button>
          </nav>
          <article v-if="currentRun" ref="recordView" class="wf-run-detail" :data-workflow-id="currentRun.id">
            <header class="wf-run-head"><div><h4>{{ currentRun.title }}</h4><p>{{ currentRun.templateName }} · {{ runStatus[currentRun.status] }}</p></div><div class="wf-actions">
              <button v-if="active(currentRun) || currentRun.status === 'paused'" class="wf-button danger" type="button" :disabled="!online || saving" @click="action(currentRun, 'cancel')">取消</button>
              <button v-else-if="['failed', 'cancelled', 'interrupted'].includes(currentRun.status)" class="wf-button secondary" type="button" :disabled="!online || saving" @click="action(currentRun, 'retry')">从失败节点继续</button>
            </div></header>
            <p class="wf-goal">{{ bounded(currentRun.goal, 2000) }}</p>
            <p v-if="currentRun.error" class="wf-error">{{ currentRun.error }}</p>
            <section class="wf-run-summary" aria-label="目标执行进度与用量">
              <div class="wf-progress"><div class="wf-summary-head"><strong>节点进度</strong><span>{{ completedNodeCount }}/{{ currentRun.nodes.length }} 完成</span></div><progress :value="completedNodeCount" :max="Math.max(1, currentRun.nodes.length)">{{ completedNodeCount }}/{{ currentRun.nodes.length }}</progress><small>修正 {{ revisionRounds }}/2 轮</small></div>
              <div class="wf-usage"><strong>累计实际用量</strong><span>输入 {{ totalUsage('inputTokens') }} · 输出 {{ totalUsage('outputTokens') }}</span><span>费用 {{ totalUsage('costUsd') }}</span><small>包含已保存的尝试记录；“至少”表示有尝试没有可用用量数据。</small></div>
            </section>
            <section v-if="budgetWarnings.length" class="wf-budget-warnings" aria-label="预算提醒">
              <strong>预算提醒</strong><ul><li v-for="warning in budgetWarnings" :key="warning">{{ warning }}</li></ul>
              <small>这里只根据已保存的实际用量提醒，不估算尚未发生的调用；单次调用可能超过阈值。</small>
            </section>
            <section v-if="currentPolicy" class="wf-policy wf-policy-summary" aria-label="本次目标授权摘要">
              <strong>本次目标授权摘要</strong>
              <p class="wf-note">规划：{{ engineName(currentRun.roleEngines?.planner?.engineId || currentRun.engineId) }} · 执行：{{ engineName(currentRun.roleEngines?.task?.engineId || currentRun.engineId) }} · 复核：{{ engineName(currentRun.roleEngines?.reviewer?.engineId || currentPolicy.reviewerEngineId || currentRun.engineId) }}（独立会话）</p>
              <p v-if="currentRun.roleEngines" class="wf-note">专业角色：规划 {{ currentRun.roleEngines.planner?.profileId || '通用' }} · 执行 {{ currentRun.roleEngines.task?.profileId || '通用' }} · 复核 {{ currentRun.roleEngines.reviewer?.profileId || '通用' }}</p>
              <p class="wf-note">{{ usageAttempts.length }}/{{ currentPolicy.maxAttempts }} 次实际尝试（包含失败、重试与修正） · Token 阈值 {{ currentPolicy.maxTokens == null ? '未设置' : tokenText(currentPolicy.maxTokens) }} · 费用阈值 {{ currentPolicy.maxCostUsd == null ? '未设置' : costText(currentPolicy.maxCostUsd) }}</p>
              <p class="wf-note">本机只读诊断{{ currentPolicy.allowDiagnostics ? '已授权' : '未授权' }} · 无效规划结构修复{{ currentPolicy.repairPlan ? '允许一次' : '未授权' }} · 规划后{{ currentPolicy.pauseAfterPlan ? (currentRun.planApproved ? '已确认计划' : '先暂停确认') : '继续执行' }}</p>
              <p class="wf-note">证据驱动重规划{{ currentPolicy.adaptiveReplanning ? '已授权' : '未授权' }} · 复核后提前完成{{ currentPolicy.earlyFinish ? '已授权' : '未授权' }} · QuickJS 工具{{ currentPolicy.allowVerifiedTools ? `已授权 ${currentPolicy.allowedCapabilityIds?.length ?? 0} 项` : '未授权' }}</p>
              <p v-if="currentPolicy.guidance" class="wf-policy-guidance">执行偏好：{{ currentPolicy.guidance }}</p>
              <small class="wf-note">Token 与费用在下次派发前检查；单次执行可能超过预算阈值。</small>
            </section>
            <section v-if="active(currentRun) || currentRun.status === 'paused'" class="wf-intervention" aria-label="暂停与恢复">
              <p v-if="currentRun.pauseReason" class="wf-note wf-pause-reason">{{ pauseReasonLabels[currentRun.pauseReason] || '执行授权阈值触发暂停' }}</p>
              <label>补充要求（可选）<textarea v-model="instructions" rows="2" maxlength="4000" placeholder="补充要求（可选）" :disabled="saving || !online" /></label>
              <template v-if="currentRun.status === 'paused' && currentRun.policy">
                <label>恢复最大尝试次数<input v-model="resumeMaxAttempts" aria-label="恢复最大尝试次数" type="number" min="1" max="40" :disabled="saving || !online" /></label>
                <label>恢复最大 Token<input v-model="resumeMaxTokens" aria-label="恢复最大 Token" type="number" min="1" max="10000000" :disabled="saving || !online" /></label>
                <label>恢复最大费用 USD<input v-model="resumeMaxCostUsd" aria-label="恢复最大费用 USD" type="number" min="0.000001" max="10000" step="any" :disabled="saving || !online" /></label>
                <label v-for="role in (['planner', 'task', 'reviewer'] as const)" :key="role">恢复{{ ({ planner: '规划', task: '执行', reviewer: '复核' })[role] }}角色上限<input v-model="resumeRoleMaxAttempts[role]" :aria-label="'恢复' + ({ planner: '规划', task: '执行', reviewer: '复核' })[role] + '角色上限'" type="number" min="1" max="40" :disabled="saving || !online" /></label>
                <p class="wf-note wf-resume-note">未修改的额度会保留。恢复时完整替换总额度；Token 或费用留空会移除对应阈值，尝试次数必须保留。已发生的用量继续累计；单次执行可能超过预算阈值。</p>
                <p class="wf-note wf-resume-note">角色上限留空会移除该角色已有的上限；未修改角色保留原值。</p>
                <p v-if="resumePolicyError" class="wf-error wf-resume-note" role="alert">{{ resumePolicyError }}</p>
                <p v-if="currentRun.pauseReason === 'plan'" class="wf-note wf-resume-note">请先查看下方规划结果；恢复即确认按当前计划和授权继续执行。</p>
              </template>
              <button v-if="active(currentRun)" class="wf-button secondary" type="button" :disabled="!online || saving" @click="action(currentRun, 'pause', instructions)">{{ saving ? '处理中…' : '暂停并附补充要求' }}</button>
              <button v-else class="wf-button primary" type="button" :disabled="!online || saving || (!!currentRun.policy && !!resumePolicyError)" @click="action(currentRun, 'resume', instructions)">{{ saving ? '处理中…' : '恢复并附补充要求' }}</button>
              <div v-if="currentRun.supplementaryInstructions?.length" class="wf-instruction-history"><strong>补充要求记录</strong><article v-for="(item, index) in currentRun.supplementaryInstructions" :key="`${index}:${item.addedAt}`"><small>{{ item.source === 'pause' ? '暂停时补充' : '恢复时补充' }} · {{ date(item.addedAt) }}</small><p>{{ bounded(item.text, 4000) }}</p></article></div>
            </section>
            <section v-if="$slots.delivery && currentRun.templateId === 'builtin-goal-review' && currentRun.status === 'completed'" class="wf-delivery" aria-label="交付内容"><strong>交付内容</strong><slot name="delivery" :run="activeRun" /></section>
            <ol class="wf-nodes">
              <li v-for="node in currentRun.nodes" :key="node.id" class="wf-node" :class="node.status" :data-node-id="node.id">
                <div class="wf-node-head"><div><span class="wf-kind">{{ nodeKind[node.kind] }}</span><h5>{{ node.title }}</h5></div><span class="wf-pill" :class="node.status">{{ nodeStatus[node.status] }}</span></div>
                <p class="wf-node-meta">{{ node.taskKind === 'diagnostic' ? '本机诊断' : '只读分析' }} · {{ node.engineId || currentRun.engineId }}<template v-if="actualRouteLabel(node)"> · 实际路由：{{ actualRouteLabel(node) }}</template><template v-if="node.dependsOn.length"> · 依赖：{{ dependencyTitles(node, currentRun) }}</template><template v-if="node.generatedBy"> · 由规划节点 {{ node.generatedBy }} 创建</template><template v-if="node.revisionRound"> · 修正第 {{ node.revisionRound }} 轮</template></p>
                <p v-if="node.error" class="wf-error">{{ node.error }}</p>
                <div v-if="node.review" class="wf-review" :class="node.review.verdict" :data-review-round="node.review.round">
                  <strong>第 {{ node.review.round }} 轮复核 · {{ reviewLabel(node.review) }}</strong>
                  <p>{{ node.review.summary }}</p>
                  <ul v-if="node.review.findings.length"><li v-for="finding in node.review.findings" :key="`${node.id}:${finding.nodeId}`"><b>{{ currentRun.nodes.find(candidate => candidate.id === finding.nodeId)?.title ?? finding.nodeId }}</b>：{{ finding.instruction }}<small v-if="finding.evidence">依据：{{ finding.evidence }}</small></li></ul>
                </div>
                <details v-if="node.result || node.attempts.length || node.review" class="wf-evidence">
                  <summary>{{ node.attempts.length }} 次尝试 · {{ node.result ? '查看实际结果' : '查看执行记录' }}</summary>
                  <pre v-if="node.result">{{ bounded(node.result) }}{{ node.resultTruncated ? '\n[结果已截断，完整结果保留在子会话中]' : '' }}</pre>
                  <div v-for="attempt in node.attempts" :key="attempt.number" class="wf-attempt-card">
                    <button class="wf-attempt" type="button" :disabled="!attempt.sessionId" @click="openAttempt(attempt)"><span>#{{ attempt.number }} · {{ statusLabels[attempt.status] || attempt.status }} · {{ date(attempt.startedAt) }}</span><span>{{ attempt.sessionId ? '打开隔离会话 →' : '没有可打开的会话' }}</span></button>
                    <p v-if="attempt.usage" class="wf-attempt-meta">输入 {{ tokenText(attempt.usage.inputTokens) }} · 输出 {{ tokenText(attempt.usage.outputTokens) }} · 缓存 {{ tokenText(attempt.usage.cachedTokens) }} · 费用 {{ costText(attempt.usage.costUsd) }}</p>
                    <p v-if="attempt.routing" class="wf-attempt-meta">路由：请求{{ routingLabel(attempt.routing.requested) }} → 实际{{ routingLabel(attempt.routing.selected) }}<template v-if="attempt.routing.model"> · {{ attempt.routing.model }}</template><template v-if="attempt.routing.reason"> · {{ attempt.routing.reason }}</template></p>
                    <div v-if="attempt.toolEvidence?.length" class="wf-tool-evidence"><strong>受控工具回执</strong><article v-for="evidence in attempt.toolEvidence" :key="evidence.invocationId"><span>{{ evidence.name }} · v{{ evidence.version }} · {{ evidence.status }}</span><small>{{ evidence.source }} · SHA-256 {{ evidence.hash }} · {{ evidence.durationMs }} ms · {{ evidence.resultBytes }} 字节</small><small>{{ evidence.inputSummary }}</small></article></div>
                  </div>
                  <p v-if="node.kind === 'reviewer'" class="wf-note">复核在独立子会话运行；上游证据会作为引用数据提供并限制长度。</p>
                </details>
                <p v-else class="wf-note">等待前置检查点完成。</p>
              </li>
            </ol>
            <section v-if="reviewCanBeSaved" class="wf-recap" aria-labelledby="wf-recap-title">
              <div><h5 id="wf-recap-title">保存复盘为项目记忆</h5><p>内容会保留到当前工作区，来源链接到这次独立复核会话。</p></div>
              <p v-if="savedMemoryId" class="wf-notice" role="status">已保存为项目记忆</p>
              <template v-else>
                <label>记忆标题<input v-model="recapTitle" maxlength="160" :disabled="recapSaving || !online" /></label>
                <label>复盘内容<textarea v-model="recapContent" rows="7" maxlength="12000" :disabled="recapSaving || !online" /></label>
                <p class="wf-note">来源：{{ currentRun.id }} · 独立复核会话 {{ currentReviewSession }}</p>
                <label class="wf-confirm"><input v-model="recapConfirmed" type="checkbox" :disabled="recapSaving || !online" />我确认将这段复盘作为项目记忆保存。</label>
                <button class="wf-button primary" type="button" :disabled="!online || recapSaving || !recapConfirmed || !recapTitle.trim() || !recapContent.trim()" @click="saveRetrospective">{{ recapSaving ? '保存中…' : '保存复盘为项目记忆' }}</button>
              </template>
              <p class="wf-note">保存后会更新可复用经验候选。若要创建能力配方，请到项目记忆面板按现有审核流程核对来源并再次确认。</p>
            </section>
            <footer class="wf-note">创建 {{ date(currentRun.createdAt) }} · 开始 {{ date(currentRun.startedAt) }} · 完成 {{ date(currentRun.completedAt) }}</footer>
          </article>
        </div>
        <button v-if="nextCursor" class="wf-button secondary wf-load-more" type="button" :disabled="!online || historyLoading" @click="loadMoreRuns">{{ historyLoading ? '读取中…' : '加载更多记录' }}</button>
      </section>
    </template>
    <ReferencePicker v-if="sourcePickerOpen && workspace" :workspace="workspace" :selected-names="sources.map(item => item.name)" :disabled="saving || !!pendingCreation" @close="sourcePickerOpen = false" @reference="saveSource" />
  </section>
</template>

<style scoped>
.workflows-panel{--wf-line:#e6e8eb;--wf-muted:#68707a;--wf-ink:#20252b;--wf-blue:#2369d8;display:grid;gap:14px;color:var(--wf-ink);font-size:13px}.wf-head,.wf-card-title,.wf-inline,.wf-run-head,.wf-node-head,.wf-row-top,.wf-actions{display:flex;align-items:center;justify-content:space-between;gap:10px}.wf-head h2,.wf-card h3,.wf-run-head h4,.wf-node h5{margin:0;font-size:15px}.wf-head p,.wf-run-head p{margin:4px 0 0;color:var(--wf-muted)}.wf-card{display:grid;gap:11px;padding:14px;border:1px solid var(--wf-line);border-radius:12px;background:#fff}.wf-card label{display:grid;gap:5px;color:#424950;font-weight:600}.wf-card input,.wf-card select,.wf-card textarea{box-sizing:border-box;width:100%;min-width:0;border:1px solid #d9dde2;border-radius:7px;background:#fff;padding:8px 9px;color:var(--wf-ink);font:inherit;font-weight:400}.wf-card textarea{resize:vertical;line-height:1.5}.wf-card input:focus,.wf-card select:focus,.wf-card textarea:focus{outline:2px solid #9ac2ff;outline-offset:1px}.wf-button{border:1px solid transparent;border-radius:7px;padding:7px 10px;font:inherit;font-weight:600;cursor:pointer}.wf-button:disabled{opacity:.55;cursor:default}.wf-button.primary{background:var(--wf-blue);color:white}.wf-button.secondary{border-color:#d9dde2;background:#fff;color:#30363d}.wf-button.danger{border-color:#f1c1c1;background:#fff7f7;color:#a62727}.wf-link{border:0;background:transparent;color:var(--wf-blue);font:inherit;cursor:pointer}.wf-note,.wf-empty,.wf-goal{margin:0;color:var(--wf-muted);line-height:1.55}.wf-error{margin:0;color:#a62727;line-height:1.5;overflow-wrap:anywhere}.wf-notice{margin:0;color:#256341;line-height:1.5}.wf-count{color:var(--wf-muted)}.wf-code{font-family:ui-monospace,SFMono-Regular,Consolas,monospace;font-size:12px}.wf-inline{align-items:end}.wf-inline label{flex:1}.wf-actions{justify-content:flex-start;flex-wrap:wrap}.wf-layout{display:grid;grid-template-columns:minmax(130px, .72fr) minmax(0,1.8fr);gap:12px;min-width:0}.wf-run-list{display:flex;flex-direction:column;gap:6px;max-height:440px;overflow:auto}.wf-run-row{display:grid;gap:5px;width:100%;padding:9px;border:1px solid transparent;border-radius:8px;background:#f7f8fa;text-align:left;cursor:pointer;color:inherit}.wf-run-row.selected{border-color:#a8c6f5;background:#f1f6ff}.wf-run-row strong{min-width:0;overflow-wrap:anywhere}.wf-run-row small{color:var(--wf-muted);line-height:1.35}.wf-row-top{align-items:flex-start}.wf-pill{flex:none;border-radius:999px;padding:3px 7px;background:#eef0f2;color:#5c636b;font-size:11px;white-space:nowrap}.wf-pill.running{background:#eaf2ff;color:#2059a8}.wf-pill.completed{background:#e9f6ee;color:#256341}.wf-pill.failed,.wf-pill.interrupted{background:#fff0eb;color:#9a3c16}.wf-pill.cancelled,.wf-pill.blocked{background:#f0eef7;color:#64508e}.wf-run-detail{min-width:0}.wf-run-head{align-items:flex-start}.wf-run-head h4{overflow-wrap:anywhere}.wf-goal{margin:10px 0;padding:8px 10px;border-left:3px solid #a8c6f5;background:#f7f9fc;color:#454c55;white-space:pre-wrap}.wf-nodes{position:relative;display:grid;gap:10px;margin:0;padding:0 0 0 18px;list-style:none}.wf-node{position:relative;min-width:0;padding:11px;border:1px solid var(--wf-line);border-radius:9px}.wf-node::before{position:absolute;left:-13px;top:-14px;width:1px;height:24px;background:#dce1e6;content:""}.wf-node:first-child::before{display:none}.wf-node-head h5{margin-top:3px;overflow-wrap:anywhere}.wf-kind,.wf-node-meta{color:var(--wf-muted);font-size:11px}.wf-node-meta{margin:7px 0;line-height:1.45;overflow-wrap:anywhere}.wf-evidence{margin-top:9px;border-top:1px solid var(--wf-line);padding-top:8px}.wf-evidence summary{cursor:pointer;color:#35404b}.wf-evidence pre{max-height:340px;overflow:auto;margin:8px 0;padding:9px;border-radius:7px;background:#f6f7f9;white-space:pre-wrap;overflow-wrap:anywhere;font:12px/1.55 ui-monospace,SFMono-Regular,Consolas,monospace}.wf-attempt{display:flex;justify-content:space-between;gap:8px;width:100%;margin-top:6px;padding:7px;border:1px solid var(--wf-line);border-radius:7px;background:#fff;color:#35404b;text-align:left;cursor:pointer}.wf-attempt span:last-child{color:var(--wf-blue);white-space:nowrap}.wf-run-detail footer{margin-top:12px}@media(max-width:620px){.wf-layout{grid-template-columns:1fr}.wf-run-list{max-height:175px}.wf-attempt{align-items:flex-start;flex-direction:column}.wf-inline{align-items:stretch;flex-direction:column}.wf-run-head{flex-direction:column}}
.wf-offline{padding:8px 10px;border:1px solid #ead8b2;border-radius:8px;background:#fffaf0;color:#76531d}.wf-run-summary{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);gap:10px;margin:12px 0;padding:11px;border:1px solid var(--wf-line);border-radius:9px;background:#fafbfd}.wf-progress,.wf-usage{display:grid;align-content:start;gap:6px;min-width:0}.wf-summary-head{display:flex;justify-content:space-between;gap:8px}.wf-progress progress{width:100%;height:8px;accent-color:var(--wf-blue)}.wf-progress small,.wf-usage small{color:var(--wf-muted);font-size:11px;line-height:1.45}.wf-usage span{overflow-wrap:anywhere}.wf-intervention,.wf-recap{display:grid;gap:9px;min-width:0;padding:11px;border:1px solid var(--wf-line);border-radius:9px;background:#fbfcfe}.wf-intervention{grid-template-columns:minmax(0,1fr) auto;align-items:end;margin:0 0 12px}.wf-intervention label,.wf-recap label{display:grid;gap:5px;color:#424950;font-weight:600}.wf-intervention textarea{box-sizing:border-box;width:100%;min-width:0;border:1px solid #d9dde2;border-radius:7px;padding:8px;color:var(--wf-ink);font:inherit;line-height:1.5}.wf-recap h5{margin:0;font-size:14px}.wf-recap>div>p{margin:4px 0 0;color:var(--wf-muted);line-height:1.5}.wf-recap textarea{resize:vertical;line-height:1.5}.wf-confirm{display:flex!important;grid-template-columns:none!important;align-items:flex-start;gap:7px!important;color:#35404b!important;font-size:12px}.wf-confirm input{flex:none;width:auto!important;margin:2px 0 0}.wf-review{display:grid;gap:5px;margin:8px 0;padding:9px 10px;border-left:3px solid #d2a23f;border-radius:5px;background:#fffaf0}.wf-review.approved{border-left-color:#42926b;background:#f4fbf6}.wf-review.revise{border-left-color:#c28b27;background:#fffaf0}.wf-review strong{font-size:12px}.wf-review p{margin:0;line-height:1.5;white-space:pre-wrap;overflow-wrap:anywhere}.wf-review ul{display:grid;gap:6px;margin:2px 0 0;padding-left:18px}.wf-review li{line-height:1.5;overflow-wrap:anywhere}.wf-review li small{display:block;margin-top:2px;color:var(--wf-muted)}.wf-attempt-card{margin-top:7px}.wf-attempt-card .wf-attempt{margin-top:0}.wf-attempt-meta{margin:4px 2px 0;color:var(--wf-muted);font-size:11px;line-height:1.45;overflow-wrap:anywhere}.wf-attempt:disabled{cursor:default;opacity:.72}.wf-pill.paused{background:#fff5db;color:#76531d}.wf-pill.queued{background:#eef4fc;color:#355b89}@media(max-width:620px){.wf-run-summary{grid-template-columns:1fr}.wf-intervention{grid-template-columns:1fr}.wf-intervention>.wf-button{width:100%}.wf-recap{padding:10px}.wf-recap>.wf-button{width:100%}.wf-run-list{max-height:190px}.wf-run-row{min-width:0}.wf-summary-head{align-items:flex-start}.wf-usage span{font-size:12px}}
.wf-instruction-history{grid-column:1/-1;display:grid;gap:7px;min-width:0;padding-top:8px;border-top:1px solid var(--wf-line)}.wf-instruction-history article{display:grid;gap:3px;padding:7px 8px;border-radius:7px;background:#fff}.wf-instruction-history small{color:var(--wf-muted);font-size:10px}.wf-instruction-history p{margin:0;white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.45}.wf-recap input:not([type=checkbox]),.wf-recap textarea{box-sizing:border-box;width:100%;min-width:0;border:1px solid #d9dde2;border-radius:7px;background:#fff;padding:8px 9px;color:var(--wf-ink);font:inherit;font-weight:400}.wf-recap input:focus,.wf-recap textarea:focus,.wf-intervention textarea:focus{outline:2px solid #9ac2ff;outline-offset:1px}.wf-policy{display:grid;gap:8px;padding:10px;border:1px solid #d9e4f5;border-radius:8px;background:#f7faff}.wf-policy-head{display:flex;justify-content:space-between;gap:8px}.wf-policy label{font-size:12px}.wf-policy input{padding:6px 8px}.wf-delivery{display:grid;gap:6px;margin-top:12px;padding:10px;border:1px dashed var(--wf-line);border-radius:8px;background:#fff}.wf-pause-reason{grid-column:1/-1;padding:7px 8px;background:#fffaf0;border-radius:6px}
.wf-advanced { min-width: 0; padding-block: 7px; }
.wf-card label { margin: 0; }
.wf-advanced > summary, .wf-template-editor > summary { cursor: pointer; color: #35404b; font-size: 12px; line-height: 1.5; }
.wf-advanced-content { display: grid; gap: 10px; min-width: 0; padding-top: 10px; }
.wf-sources { display: grid; gap: 8px; min-width: 0; }
.wf-source-list { display: grid; gap: 6px; margin: 0; padding: 0; list-style: none; }
.wf-source-list li, .wf-source-list li > span { display: flex; align-items: center; gap: 8px; min-width: 0; }
.wf-source-list li { justify-content: space-between; }
.wf-source-list strong { overflow-wrap: anywhere; }
.wf-source-list small { flex: none; color: var(--wf-muted); }
.wf-budget-fields { grid-column: 1/-1; display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; }
.wf-card .wf-policy > .wf-advanced { grid-column: 1/-1; }
.wf-card .wf-confirm, .wf-recap .wf-confirm { display: grid !important; grid-template-columns: 16px minmax(0, 1fr) !important; align-items: start; gap: 7px !important; margin: 0; font-weight: 400; line-height: 1.6; }
.wf-confirm input[type=checkbox] { width: 16px !important; height: 16px; padding: 0; margin: 2px 0 0; }
.wf-policy-options, .wf-tools-opt-in { display: grid; gap: 8px; min-width: 0; }
@media (min-width: 621px) { .wf-sources { grid-template-columns: minmax(0, 1fr) auto; align-items: center; } .wf-sources > .wf-button { grid-column: 2; grid-row: 1; } .wf-source-list { grid-column: 1/-1; } .wf-sources .wf-card-title { justify-content: flex-start; flex-wrap: wrap; } }
@media (max-width: 620px) { .wf-budget-fields { grid-template-columns: 1fr; } .wf-policy-head { flex-wrap: wrap; } }
</style>
