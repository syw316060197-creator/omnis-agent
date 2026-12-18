import type { WorkflowBudget, WorkflowPolicy } from '../shared/workflows'

/** Safe, UI-facing defaults for the built-in goal workflow. */
export const DEFAULT_GOAL_POLICY: WorkflowPolicy = {
  maxAttempts: 8,
  maxTokens: 50000,
  allowDiagnostics: false,
  repairPlan: true,
  pauseAfterPlan: false,
}

const integer = (value: unknown, minimum: number, maximum: number): number | undefined => {
  if (typeof value !== 'number' && typeof value !== 'string') return undefined
  const numberValue = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(numberValue)) return undefined
  return Math.min(maximum, Math.max(minimum, Math.round(numberValue)))
}

const positive = (value: unknown, maximum: number): number | undefined => {
  if (typeof value !== 'number' && typeof value !== 'string') return undefined
  const numberValue = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(numberValue) || numberValue <= 0) return undefined
  return Math.min(maximum, numberValue)
}

/** Normalize persisted or server-provided policy data without widening its authority. */
export function normalizeWorkflowPolicy(input: Partial<WorkflowPolicy> | null | undefined, fallback: WorkflowPolicy = DEFAULT_GOAL_POLICY): WorkflowPolicy {
  const source = input ?? {}
  const maxAttempts = integer(source.maxAttempts, 1, 40) ?? fallback.maxAttempts
  const maxTokens = source.maxTokens == null ? fallback.maxTokens : integer(source.maxTokens, 1, 10000000)
  const maxCostUsd = source.maxCostUsd == null ? fallback.maxCostUsd : positive(source.maxCostUsd, 10000)
  const guidance = typeof source.guidance === 'string' ? source.guidance.slice(0, 2000) : fallback.guidance
  const reviewerEngineId = typeof source.reviewerEngineId === 'string' && source.reviewerEngineId.trim() ? source.reviewerEngineId.trim() : fallback.reviewerEngineId
  const roleMaxAttempts = Object.fromEntries((['planner', 'task', 'reviewer'] as const).flatMap(role => {
    const normalized = integer(source.roleMaxAttempts?.[role], 1, 40)
    return normalized == null ? [] : [[role, normalized]]
  })) as WorkflowPolicy['roleMaxAttempts']
  const allowedCapabilityIds = Array.isArray(source.allowedCapabilityIds)
    ? [...new Set(source.allowedCapabilityIds.filter((id): id is string => typeof id === 'string').map(id => id.trim()).filter(Boolean))].slice(0, 8)
    : []
  return {
    maxAttempts,
    ...(maxTokens == null ? {} : { maxTokens }),
    ...(maxCostUsd == null ? {} : { maxCostUsd }),
    ...(reviewerEngineId ? { reviewerEngineId } : {}),
    ...(roleMaxAttempts && Object.keys(roleMaxAttempts).length ? { roleMaxAttempts } : {}),
    ...(typeof source.allowDiagnostics === 'boolean' ? { allowDiagnostics: source.allowDiagnostics } : fallback.allowDiagnostics === undefined ? {} : { allowDiagnostics: fallback.allowDiagnostics }),
    ...(typeof source.repairPlan === 'boolean' ? { repairPlan: source.repairPlan } : fallback.repairPlan === undefined ? {} : { repairPlan: fallback.repairPlan }),
    ...(typeof source.pauseAfterPlan === 'boolean' ? { pauseAfterPlan: source.pauseAfterPlan } : fallback.pauseAfterPlan === undefined ? {} : { pauseAfterPlan: fallback.pauseAfterPlan }),
    ...(source.adaptiveReplanning === true ? { adaptiveReplanning: true } : {}),
    ...(source.earlyFinish === true ? { earlyFinish: true } : {}),
    ...(source.allowVerifiedTools === true ? { allowVerifiedTools: true } : {}),
    ...(allowedCapabilityIds.length ? { allowedCapabilityIds } : {}),
    ...(guidance ? { guidance } : {}),
  }
}

export interface WorkflowPolicyDraft {
  maxAttempts: number | string
  maxTokens: number | string
  maxCostUsd: number | string
  reviewerEngineId: string
  allowDiagnostics: boolean
  repairPlan: boolean
  pauseAfterPlan: boolean
  guidance: string
  roleMaxAttempts: Record<'planner' | 'task' | 'reviewer', number | string>
  adaptiveReplanning: boolean
  earlyFinish: boolean
  allowVerifiedTools: boolean
  allowedCapabilityIds: string[]
}

export function policyDraft(policy: WorkflowPolicy = DEFAULT_GOAL_POLICY): WorkflowPolicyDraft {
  return { maxAttempts: policy.maxAttempts, maxTokens: policy.maxTokens ?? '', maxCostUsd: policy.maxCostUsd ?? '', reviewerEngineId: policy.reviewerEngineId ?? '', allowDiagnostics: policy.allowDiagnostics === true, repairPlan: policy.repairPlan !== false, pauseAfterPlan: policy.pauseAfterPlan === true, guidance: policy.guidance ?? '', roleMaxAttempts: { planner: policy.roleMaxAttempts?.planner ?? '', task: policy.roleMaxAttempts?.task ?? '', reviewer: policy.roleMaxAttempts?.reviewer ?? '' }, adaptiveReplanning: policy.adaptiveReplanning === true, earlyFinish: policy.earlyFinish === true, allowVerifiedTools: policy.allowVerifiedTools === true, allowedCapabilityIds: [...(policy.allowedCapabilityIds ?? [])] }
}

function quotaNumber(value: unknown): number | undefined {
  if ((typeof value !== 'number' && typeof value !== 'string') || value === '' || typeof value === 'string' && !value.trim()) return undefined
  const numberValue = Number(value)
  return Number.isFinite(numberValue) ? numberValue : undefined
}

/** Creation and resume share quota validation; blanks remove optional thresholds. */
export function readWorkflowBudget(maxAttemptsValue: unknown, maxTokensValue: unknown, maxCostValue: unknown): { value: WorkflowBudget | null; error: string } {
  const maxAttempts = quotaNumber(maxAttemptsValue), maxTokens = quotaNumber(maxTokensValue), maxCostUsd = quotaNumber(maxCostValue)
  if (maxAttempts == null || !Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 40) return { value: null, error: '最大尝试次数必须是 1–40 的整数。' }
  if (maxTokensValue !== '' && maxTokensValue != null && (maxTokens == null || !Number.isInteger(maxTokens) || maxTokens < 1 || maxTokens > 10000000)) return { value: null, error: '最大 Token 必须是 1–10,000,000 的整数，或留空。' }
  if (maxCostValue !== '' && maxCostValue != null && (maxCostUsd == null || maxCostUsd <= 0 || maxCostUsd > 10000)) return { value: null, error: '最大费用必须大于 0 且不超过 10,000 USD，或留空。' }
  return { value: { maxAttempts, ...(maxTokens == null ? {} : { maxTokens }), ...(maxCostUsd == null ? {} : { maxCostUsd }) }, error: '' }
}

export function readWorkflowPolicy(draft: WorkflowPolicyDraft): { value: WorkflowPolicy | null; error: string } {
  const budget = readWorkflowBudget(draft.maxAttempts, draft.maxTokens, draft.maxCostUsd)
  if (!budget.value) return budget
  if (draft.guidance.length > 2000) return { value: null, error: '目标执行偏好不能超过 2,000 字。' }
  const roleMaxAttempts: NonNullable<WorkflowPolicy['roleMaxAttempts']> = {}
  for (const role of ['planner', 'task', 'reviewer'] as const) {
    const raw = draft.roleMaxAttempts[role]
    if (raw === '' || raw == null) continue
    const number = quotaNumber(raw)
    if (number == null || !Number.isInteger(number) || number < 1 || number > budget.value.maxAttempts) return { value: null, error: `${({ planner: '规划', task: '执行', reviewer: '复核' })[role]}尝试上限必须是 1–${budget.value.maxAttempts} 的整数。` }
    roleMaxAttempts[role] = number
  }
  const allowedCapabilityIds = [...new Set(draft.allowedCapabilityIds.map(id => id.trim()).filter(Boolean))]
  if (allowedCapabilityIds.length > 8) return { value: null, error: '一次目标最多允许 8 个 QuickJS 工具。' }
  if (draft.allowVerifiedTools && !allowedCapabilityIds.length) return { value: null, error: '先选择至少一个已审核的 QuickJS 工具。' }
  return { value: {
    ...budget.value,
    ...(draft.reviewerEngineId ? { reviewerEngineId: draft.reviewerEngineId } : {}),
    ...(Object.keys(roleMaxAttempts).length ? { roleMaxAttempts } : {}),
    allowDiagnostics: draft.allowDiagnostics,
    repairPlan: draft.repairPlan,
    pauseAfterPlan: draft.pauseAfterPlan,
    ...(draft.adaptiveReplanning ? { adaptiveReplanning: true } : {}),
    ...(draft.earlyFinish ? { earlyFinish: true } : {}),
    ...(draft.allowVerifiedTools ? { allowVerifiedTools: true, allowedCapabilityIds } : {}),
    ...(draft.guidance.trim() ? { guidance: draft.guidance.trim() } : {}),
  }, error: '' }
}

/** Require a non-empty initial graph before submitting it to the host API. */
export function workflowTemplateNodeError(nodes: unknown): string {
  if (!Array.isArray(nodes) || !nodes.length) return '工作流模板至少需要 1 个初始节点。'
  return ''
}

/** Validate snapshots by UTF-8 bytes because these limits are enforced by the host API. */
export function workflowSourceError(sources: readonly { name: string; content: string }[]): string {
  if (sources.length > 4) return '每个目标最多引用 4 份资料。'
  let totalBytes = 0
  for (const source of sources) {
    const bytes = new TextEncoder().encode(source.content).byteLength
    if (bytes > 64 * 1024) return `「${source.name}」超过 64 KiB。`
    totalBytes += bytes
  }
  return totalBytes > 128 * 1024 ? '引用资料合计不能超过 128 KiB。' : ''
}
