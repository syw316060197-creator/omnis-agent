import { localActionFor } from '../shared/local-action.js'
import type { TaskKind } from '../shared/types.js'
import type { TaskIntentBudget, TaskIntentDraft, TaskIntentMaterial, TaskIntentMode, TaskIntentScope, TaskIntentSuggestion, TaskIntentTarget, TaskIntentWorkflowOverrides } from '../shared/task-intent.js'
import { documentDrafts, type EditableDocumentDraft } from './documents.js'

const labels: Record<TaskIntentTarget, string> = {
  chat: '对话', document: '撰写文稿', workflow: '自主目标', schedule: '定时任务草稿', coding: '隔离编程',
}

const scheduleRequest = /每天|每周|每月|每隔|每小时|定时|按计划|提醒我|每早|每晚|每个工作日|每工作日/i
const documentRequest = /(?:写|生成|整理成|起草|帮我做|输出|制作|润色|改写|拟一|准备).{0,24}(?:周报|月报|日报|年报|文稿|文档|报告|总结|论文|邮件|方案|文章|演讲稿|简报|通知|计划书)|撰写/i
const codingRequest = /(?:修复|修改|改动|实现|添加|新增|重构|编写|开发|删除).{0,16}(?:代码|bug|功能|接口|项目|仓库|文件|测试)|(?:代码|bug|功能|接口|项目源码|仓库).{0,16}(?:修复|修改|改动|实现|添加|新增|重构|开发)|(?:fix|implement|refactor|change)\s+.{0,24}(?:code|bug|feature|repository)/i
const workflowRequest = /自主(?:推进|执行|完成)?|工作流|多步|分阶段|拆解目标|拆分目标|先.{1,24}再|随后|独立复核|复核结论|规划.{0,16}执行|目标执行/i

function suggestion(target: TaskIntentTarget, reason: string): TaskIntentSuggestion {
  return { target, label: labels[target], reason, requiresReview: target !== 'chat' && target !== 'document' }
}

/**
 * A deterministic, local-only classifier. It suggests a destination; it never
 * switches task permissions, creates a task, or treats prompt text as consent.
 */
export function inferTaskIntent(goal: string, mode: TaskIntentMode = 'smart'): TaskIntentSuggestion {
  const text = goal.trim()
  if (mode === 'quick' || !text) return suggestion('chat', '没有足够信息时保留普通对话。')
  if (/(?:别|不要|无需|不用|禁止|不必|暂不|停止|取消).{0,10}(?:改|写|建|删|执行|修复|提醒|定时|开发)|^(?:你)?(?:如何|怎么|为什么|怎样)|(?:有空|什么意思|是什么|怎么用)[吗呢？?]*$/.test(text)) return suggestion('chat', '先理解问题，不执行操作。')
  if (localActionFor(text, { taskKind: 'conversation' })) return suggestion('chat', '在本机记录或更新。')
  if (scheduleRequest.test(text)) return suggestion('schedule', '识别到时间或重复执行要求；请在定时任务面板核对计划后再保存。')
  if (documentRequest.test(text)) return suggestion('document', '生成正文后自动保存在成果中。')
  if (codingRequest.test(text)) return suggestion('coding', '识别到代码改动要求；请核对工作区并授权。')
  if (workflowRequest.test(text)) return suggestion('workflow', '目标适合分步骤核验；工作流会先显示范围和预算，并等待明确授权。')
  return suggestion('chat', '保留普通对话；可以在高级设置中改选任务路线。')
}

/** Only an explicit request to inspect the selected project can offer a one-turn read. */
export function isProjectAnalysisRequest(goal: string): boolean {
  const text = goal.trim()
  if (/(?:不要|不必|不得|不用|别|禁止|无需|暂不|仅看|只看|只用|请勿|如何|怎么|翻译|解释这句话|假设|举例)/.test(text)) return false
  return /^(?:请|麻烦)?(?:你)?(?:帮我|给我)?(?:分析|查看|检查|梳理|审查|阅读|看看|读取)(?:一下)?(?:当前的?|这[个份]|本)(?:项目|仓库|工作区|代码库)/.test(text)
}

const encoder = new TextEncoder()
const MAX_SOURCE_COUNT = 4
const MAX_SOURCE_BYTES = 64 * 1024
const MAX_SOURCE_TOTAL_BYTES = 128 * 1024

/** Enforce the same reference bounds as workflow inputs before a handoff. */
export function normalizeTaskIntentSources(sources: TaskIntentMaterial[], includeAsset = false): TaskIntentMaterial[] {
  if (!Array.isArray(sources) || sources.length > MAX_SOURCE_COUNT) throw new Error('工作流最多接收 4 份文本资料。')
  let total = 0
  return sources.map(source => {
    if (!source || typeof source.name !== 'string' || !source.name.trim() || typeof source.content !== 'string') throw new Error('工作流资料必须包含文件名和文本内容。')
    const itemBytes = encoder.encode(source.content).byteLength
    if (itemBytes > MAX_SOURCE_BYTES) throw new Error('单份工作流资料不能超过 64 KiB。')
    total += itemBytes
    if (total > MAX_SOURCE_TOTAL_BYTES) throw new Error('工作流资料合计不能超过 128 KiB。')
    const binding = includeAsset && source.assetId && source.assetVersion !== undefined ? { assetId: source.assetId, assetVersion: source.assetVersion } : {}
    return { name: source.name, content: source.content, ...binding }
  })
}

const allowedModes = new Set<TaskIntentMode>(['smart', 'quick', 'autonomous'])
const allowedTargets = new Set<TaskIntentTarget>(['chat', 'document', 'workflow', 'schedule', 'coding'])
const allowedTaskKinds = new Set<TaskKind>(['conversation', 'coding', 'diagnostic', 'analysis'])
const allowedDelivery = new Set(['answer', 'document', 'workflow', 'schedule'])

export function createTaskIntentDraft(input: {
  mode: TaskIntentMode
  target: TaskIntentTarget
  goal: string
  sources: TaskIntentMaterial[]
  scope: TaskIntentScope
  budget?: TaskIntentBudget
  delivery: TaskIntentDraft['delivery']
  schedule?: TaskIntentDraft['schedule']
  workflow?: TaskIntentWorkflowOverrides
  document?: TaskIntentDraft['document']
}): TaskIntentDraft {
  if (!allowedModes.has(input.mode) || !allowedTargets.has(input.target) || !allowedDelivery.has(input.delivery)) throw new Error('任务草稿路线无效。')
  if (typeof input.goal !== 'string' || !input.goal.trim() || input.goal.length > 32768) throw new Error('任务目标不能为空且最多 32,768 字。')
  if (!input.scope || !allowedTaskKinds.has(input.scope.taskKind) || typeof input.scope.engineId !== 'string') throw new Error('任务范围无效。')
  if (input.document && (typeof input.document.title !== 'string' || input.document.title.length > 200 || typeof input.document.content !== 'string' || encoder.encode(input.document.content).byteLength > 512 * 1024)) throw new Error('文稿草稿标题不能超过 200 字，正文不能超过 512 KiB。')
  return {
    mode: input.mode,
    target: input.target,
    goal: input.goal,
    sources: normalizeTaskIntentSources(input.sources, input.target === 'schedule'),
    scope: { ...input.scope },
    budget: { ...(input.budget ?? {}) },
    delivery: input.delivery,
    ...(input.schedule ? { schedule: { ...input.schedule } } : {}),
    ...(input.workflow ? { workflow: {
      ...(input.workflow.roleEngines ? { roleEngines: Object.fromEntries(Object.entries(input.workflow.roleEngines).map(([role, route]) => [role, route ? { ...route } : route])) as NonNullable<TaskIntentWorkflowOverrides['roleEngines']> } : {}),
      ...(typeof input.workflow.adaptiveReplanning === 'boolean' ? { adaptiveReplanning: input.workflow.adaptiveReplanning } : {}),
      ...(typeof input.workflow.earlyFinish === 'boolean' ? { earlyFinish: input.workflow.earlyFinish } : {}),
    } } : {}),
    ...(input.document ? { document: { ...input.document } } : {}),
  }
}

export interface StagedTaskIntentDocument {
  draftId: string
  title: string
  content: string
  sourceMessage?: { id: string; sessionId: string; content: string; title?: string }
}

/** Seed an editable, unsaved document draft. Source references are attached only when explicit. */
export function stageTaskIntentDocument(draft: TaskIntentDraft, draftId: string, workspaceId: string, sessionId: string): StagedTaskIntentDocument {
  if (!workspaceId || !sessionId || !draftId) throw new Error('打开文稿草稿需要工作区、对话和草稿编号。')
  const explicit = draft.document
  const firstGoalLine = draft.goal.trim().split(/\r?\n/, 1)[0]?.trim() || '文稿草稿'
  const title = explicit?.title.trim() || firstGoalLine.slice(0, 200) || '文稿草稿'
  const content = explicit?.content ?? ''
  if (encoder.encode(content).byteLength > 512 * 1024) throw new Error('文稿草稿正文不能超过 512 KiB。')
  const sourceMessage = explicit?.sourceSessionId && explicit.sourceMessageId
    ? { id: explicit.sourceMessageId, sessionId: explicit.sourceSessionId, content, title }
    : undefined
  const identity = sourceMessage ? `source:${sourceMessage.id}` : `intent:${draftId}`
  const value: EditableDocumentDraft = { title, content, baselineTitle: '', baselineContent: '', snapshot: null, versions: [], baseVersion: 0, conflict: false, pending: null }
  documentDrafts().set(documentDrafts().key(workspaceId, sessionId, identity), value)
  return { draftId: identity, title, content, ...(sourceMessage ? { sourceMessage } : {}) }
}
