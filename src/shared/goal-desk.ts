import type { WorkflowRun, WorkflowPauseReason, WorkflowAttempt } from './workflows.js'

export interface GoalNotice {
  id: string
  workspaceId: string
  title: string
  stamp: string
  status: 'completed' | 'paused' | 'failed' | 'interrupted'
  pauseReason?: WorkflowPauseReason
}

export interface GoalEvidenceRecord {
  nodeId: string
  title: string
  kind: string
  number: number
  sessionId: string
  engineId: string
  status: WorkflowAttempt['status']
  startedAt: string | null
  completedAt: string | null
  result: string
  resultTruncated: boolean
  error: string | null
  usage: WorkflowAttempt['usage']
  routing: WorkflowAttempt['routing']
  review: WorkflowAttempt['review']
  toolEvidence: WorkflowAttempt['toolEvidence']
}

/** Only saved attempts appear here. Replaying a record never dispatches another turn. */
export function goalEvidence(run: WorkflowRun): GoalEvidenceRecord[] {
  return run.nodes.flatMap(node => node.attempts.map(attempt => ({
    nodeId: node.id, title: node.title, kind: node.kind, number: attempt.number,
    sessionId: attempt.sessionId, engineId: attempt.engineId, status: attempt.status,
    startedAt: attempt.startedAt, completedAt: attempt.completedAt, result: attempt.result,
    resultTruncated: attempt.resultTruncated === true, error: attempt.error,
    usage: attempt.usage, routing: attempt.routing, review: attempt.review, toolEvidence: attempt.toolEvidence,
  })))
}

function hasSavedExecution(node: WorkflowRun['nodes'][number]): boolean {
  if (node.status !== 'completed' || !node.sessionId || !node.turnId) return false
  const attempt = node.attempts.at(-1)
  return !!attempt && attempt.status === 'completed' && attempt.sessionId === node.sessionId &&
    attempt.turnId === node.turnId && !!attempt.completedAt && !!attempt.result.trim()
}

function isLegitimatelySkippedGoalTask(node: WorkflowRun['nodes'][number]): boolean {
  if (node.status !== 'skipped' || node.workflowRole !== 'goal-task' || node.kind !== 'task' ||
    (node.taskKind !== 'analysis' && node.taskKind !== 'diagnostic') || node.sessionId !== null || node.turnId !== null ||
    node.attempts.length || typeof node.result !== 'string' || node.result.length > 0 || node.resultTruncated === true || !node.completedAt) return false
  const reason = node.error ?? ''
  return /^Skipped before execution because the current attempt budget allows at most \d+ planned tasks?\.$/.test(reason) ||
    /^Skipped because the current attempt budget allows at most \d+ remaining tasks?\.$/.test(reason) ||
    reason === 'Superseded by adaptive replanning before execution.' ||
    reason === 'The independent reviewer approved early completion before this check started.'
}

export function reviewedDelivery(run: WorkflowRun) {
  if (run.templateId !== 'builtin-goal-review' || run.status !== 'completed' ||
    run.nodes.some(node => node.status !== 'completed' && !isLegitimatelySkippedGoalTask(node)) ||
    !run.nodes.some(node => node.workflowRole === 'goal-task' && hasSavedExecution(node))) return null
  const reviewer = run.nodes.find(node => node.workflowRole === 'goal-reviewer')
  const final = reviewer?.attempts.at(-1)
  if (!reviewer || !hasSavedExecution(reviewer) || !final?.sessionId || final.status !== 'completed' || final.review?.verdict !== 'approved' ||
      reviewer?.sessionId !== final.sessionId || !final.review.summary.trim() || final.review.findings.length) return null
  const lines = [run.title, '', '复核结论', final.review.summary, '', '原始目标', run.goal, '', '执行记录']
  for (const node of run.nodes) {
    if (node.workflowRole !== 'goal-task' && node.workflowRole !== 'goal-correction') continue
    if (node.status === 'skipped') {
      lines.push('', node.title, `未执行：${node.error}`)
      continue
    }
    lines.push('', node.title, node.result)
    if (node.resultTruncated) lines.push('（结果已截断，完整记录请打开对应会话）')
  }
  lines.push('', '工作流编号 ' + run.id, '复核会话 ' + final.sessionId)
  const evidence = goalEvidence(run)
  const technicalLines = [run.title, '', `工作流编号 ${run.id}`, `目标：${run.goal}`, '', '技术执行记录']
  for (const item of evidence) {
    technicalLines.push('', `${item.title} · #${item.number} · ${item.status}`, `引擎 ${item.engineId || '未记录'}`, `证据会话 ${item.sessionId || '未记录'}`, item.result || '（未保存结果正文）')
    if (item.resultTruncated) technicalLines.push('（结果已截断，完整记录请打开对应会话）')
    if (item.error) technicalLines.push(`错误：${item.error}`)
    if (item.routing) technicalLines.push(`路由 ${item.routing.requested} → ${item.routing.selected}${item.routing.model ? ` · ${item.routing.model}` : ''}${item.routing.reason ? ` · ${item.routing.reason}` : ''}`)
    if (item.usage) technicalLines.push(`输入 ${item.usage.inputTokens ?? '未知'} · 输出 ${item.usage.outputTokens ?? '未知'} · 费用 ${item.usage.costUsd ?? '未知'}`)
    for (const tool of item.toolEvidence ?? []) technicalLines.push(`已验证工具 ${tool.name ?? tool.toolName} · v${tool.version ?? '?'} · ${tool.status} · ${tool.runtime ?? '未记录'} · SHA-256 ${tool.hash ?? tool.resultSha256 ?? '未记录'} · ${tool.inputSummary}`)
  }
  for (const node of run.nodes) if (node.status === 'skipped' && node.workflowRole === 'goal-task') {
    technicalLines.push('', `${node.title} · 未执行`, node.error ?? '未记录跳过原因')
  }
  const report = (final.review as typeof final.review & { deliverable?: { title: string; body: string } }).deliverable
  const documentText = report?.body?.trim() || [`# ${run.title}`, '', '## 经独立复核的结论', final.review.summary].join('\n')
  return {
    sessionId: final.sessionId,
    title: report?.title?.trim() || run.title,
    documentText,
    formal: !!report?.body?.trim(),
    technicalRecord: technicalLines.join('\n'),
    evidence,
    /** Preserve the historical archive content; new editors use documentText. */
    text: lines.join('\n'),
  }
}
