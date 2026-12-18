import type { Capability, CapabilityCallContext, CapabilityPolicy, CapabilityUsage, HealthCohort, Metric, ReuseStatistics, ToolInvocation } from '../../shared/evolution.js'
import type { Decision, EvolutionRepository } from './repository.js'

export const metric = (count: number, total: number): Metric => ({ count, total, rate: total ? count / total : null })
export const taskIdentity = (item: { rootTaskId?: string; turnId: string | null; id?: string }) => item.rootTaskId ?? item.turnId ?? item.id ?? ''
export function policyMatches(policy: CapabilityPolicy, capability: Capability, context: CapabilityCallContext): boolean {
  return policy.version === capability.version && policy.hash === capability.hash && (!policy.engineId || policy.engineId === context.engineId) && (!policy.model || policy.model === context.model) && (!policy.taskKind || policy.taskKind === context.taskKind)
}
export function currentPolicy(capability: Capability, context: CapabilityCallContext): CapabilityPolicy | undefined {
  const matching = [...(capability.modelPolicies ?? [])].reverse().filter(policy => policyMatches(policy, capability, context))
  return matching.find(policy => policy.taskKind) ?? matching[0]
}
export function statistics(capability: Capability, repository: EvolutionRepository): ReuseStatistics {
  const until = new Date().toISOString(), since = new Date(Date.now() - 30 * 86400000).toISOString()
  const runs = repository.observations(capability.id, capability.version, since), events = repository.usage(capability.id, capability.version, since)
  const groups = new Map<string, { runs: ToolInvocation[]; events: CapabilityUsage[] }>()
  for (const item of [...runs, ...events]) { if (!item.turnId) continue; const key = taskIdentity(item), group = groups.get(key) ?? { runs: [], events: [] }; if ('clientRequestId' in item) group.runs.push(item); else group.events.push(item); groups.set(key, group) }
  const sourceTasks = new Set([...(capability.originalTaskId ? [capability.originalTaskId] : []), ...capability.traceIds.map(id => { const trace = repository.findTrace(id); return trace?.rootTaskId ?? id })])
  let recommendedTasks = 0, readTasks = 0, adoptedTasks = 0, independentTasks = 0, skippedTasks = 0, retryAttempts = 0, noFeedbackTasks = 0, corrections = 0, rated = 0
  for (const [taskId, group] of groups) {
    if (group.events.some(item => item.kind === 'recommended')) recommendedTasks++
    if (group.events.some(item => item.kind === 'read')) readTasks++
    const adopted = group.runs.length > 0 || group.events.some(item => item.kind === 'adopted')
    if (adopted) { adoptedTasks++; if (!sourceTasks.has(taskId)) independentTasks++ }
    else if (group.events.some(item => item.kind === 'bypass')) skippedTasks++
    retryAttempts += Math.max(0, group.runs.length - 1)
    if (!adopted) continue
    const assessments = [...group.runs, ...group.events.filter(item => item.kind === 'adopted')].filter(item => item.feedback && item.feedback !== 'unrated').sort((a, b) => (b.feedbackAt ?? ('createdAt' in b ? b.createdAt : b.at)).localeCompare(a.feedbackAt ?? ('createdAt' in a ? a.createdAt : a.at)))
    if (!assessments.length) noFeedbackTasks++
    else { rated++; if (assessments[0].feedback === 'corrected') corrections++ }
  }
  return { since, until, recommendedTasks, readTasks, adoptedTasks, independentTasks, skippedTasks, retryAttempts, manualRuns: runs.filter(item => !item.turnId).length, validationRuns: capability.validation?.results.length ?? 0, comparisonRuns: repository.comparisons(capability.id).filter(item => item.at >= since).reduce((count, comparison) => count + comparison.samples.filter(sample => (comparison.candidateId === capability.id ? sample.candidate : sample.baseline).source === 'execution').length, 0), noFeedbackTasks, failures: metric(runs.filter(item => item.status === 'failed').length, runs.length), corrections: metric(corrections, rated), checks: metric(capability.validation?.results.filter(item => item.passed).length ?? 0, capability.validation?.results.length ?? 0), savings: null }
}
export function healthCohorts(capability: Capability, repository: EvolutionRepository, settledOnly = false, scope?: { taskKind?: string; since?: string }): HealthCohort[] {
  const since = new Date(Date.now() - 30 * 86400000).toISOString(), cohorts = new Map<string, { runs: ToolInvocation[]; decisions: Decision[] }>()
  const cutoff = scope?.since && scope.since > since ? scope.since : since
  const includes = (value: { taskKind?: string }) => !scope || value.taskKind === scope.taskKind
  const runs = repository.observations(capability.id, capability.version, cutoff).filter(includes)
  const decisions = repository.decisions(capability.id, capability.version, cutoff).filter(includes).filter(decision => !settledOnly || decision.decision === 'used' || !['queued', 'running'].includes(repository.findTrace(decision.turnId)?.status ?? 'running'))
  for (const item of [...runs, ...decisions]) { const key = JSON.stringify([item.engineId, item.model, item.modelProvenance ?? 'unknown']), group = cohorts.get(key) ?? { runs: [], decisions: [] }; if ('clientRequestId' in item) group.runs.push(item); else group.decisions.push(item); cohorts.set(key, group) }
  return [...cohorts.entries()].map(([key, group]) => {
    const [engineId, model, modelProvenance] = JSON.parse(key), recent = group.runs.slice(0, 100), choices = new Map<string, Decision>()
    for (const choice of group.decisions) { const task = taskIdentity(choice); const prior = choices.get(task); if (!prior || choice.decision === 'used') choices.set(task, choice) }
    const decisions = [...choices.values()].slice(0, 100), feedback = new Map<string, ToolInvocation>()
    for (const run of recent.filter(item => item.feedback !== 'unrated').sort((a, b) => (a.feedbackAt ?? a.createdAt).localeCompare(b.feedbackAt ?? b.createdAt))) feedback.set(taskIdentity(run), run)
    return { engineId, model, modelProvenance, failures: metric(recent.filter(item => item.status === 'failed').length, recent.length), corrections: metric([...feedback.values()].filter(item => item.feedback === 'corrected').length, feedback.size), bypasses: metric(decisions.filter(item => item.decision === 'bypass').length, decisions.length) }
  })
}
