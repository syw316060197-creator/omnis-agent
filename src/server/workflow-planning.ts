import type { WorkflowNodeDefinition } from '../shared/workflows.js'
import { WORKFLOW_LIMITS } from '../shared/workflows.js'
import { HttpError } from './errors.js'

const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)

function allowed(value: Record<string, unknown>, keys: string[], label: string): void {
  if (Object.keys(value).some(key => !keys.includes(key))) throw new HttpError(400, `${label} contains an unsupported field`)
}

function identifier(value: unknown, label: string): string {
  if (typeof value !== 'string' || !/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(value)) throw new HttpError(400, `${label} must be a bounded workflow id`)
  return value
}

function text(value: unknown, label: string, maximum: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > maximum || /\0/.test(value)) throw new HttpError(400, `${label} must contain 1–${maximum} characters`)
  return value.trim()
}

function assertDag(nodes: WorkflowNodeDefinition[]): void {
  const byId = new Map(nodes.map(node => [node.id, node]))
  if (byId.size !== nodes.length) throw new HttpError(400, 'Adaptive plan task ids must be unique')
  const visiting = new Set<string>(), complete = new Set<string>()
  const visit = (id: string) => {
    if (visiting.has(id)) throw new HttpError(400, 'Adaptive plan dependencies must be acyclic')
    if (complete.has(id)) return
    const node = byId.get(id)
    if (!node) throw new HttpError(400, `Adaptive plan dependency ${id} must name a task in the new plan`)
    visiting.add(id)
    for (const dependency of node.dependsOn) visit(dependency)
    visiting.delete(id)
    complete.add(id)
  }
  for (const node of nodes) visit(node.id)
}

export interface AdaptiveWorkflowPlan {
  keepTaskIds: string[]
  tasks: WorkflowNodeDefinition[]
}

/** Parse a model's bounded revision of only the tasks that have not started. */
export function parseAdaptiveWorkflowPlan(
  output: string,
  options: { plannerId: string; pendingTaskIds: readonly string[]; reservedIds: readonly string[]; maxNewTasks?: number },
): AdaptiveWorkflowPlan {
  if (Buffer.byteLength(output, 'utf8') > WORKFLOW_LIMITS.planBytes) throw new HttpError(400, 'Adaptive plan output limit exceeds 16 KiB')
  let value: unknown
  try { value = JSON.parse(output.trim().replace(/^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i, '$1').trim()) }
  catch { throw new HttpError(400, 'Adaptive planner must return a strict JSON object') }
  if (!object(value)) throw new HttpError(400, 'Adaptive plan must be an object')
  allowed(value, ['keepTaskIds', 'tasks'], 'Adaptive plan')
  if (!Array.isArray(value.keepTaskIds)) throw new HttpError(400, 'keepTaskIds must be an array of pending task ids')
  const pending = new Set(options.pendingTaskIds)
  const keepTaskIds = value.keepTaskIds.map(item => identifier(item, 'Kept task id'))
  if (new Set(keepTaskIds).size !== keepTaskIds.length) throw new HttpError(400, 'Adaptive plan cannot keep duplicate task ids')
  if (keepTaskIds.some(id => !pending.has(id))) throw new HttpError(400, 'Adaptive plan may keep only unstarted read-only goal tasks')
  if (!Array.isArray(value.tasks)) throw new HttpError(400, 'Adaptive plan tasks must be an array')
  const maxNewTasks = options.maxNewTasks === undefined
    ? Number.POSITIVE_INFINITY
    : Number.isFinite(options.maxNewTasks) ? Math.max(0, Math.floor(options.maxNewTasks)) : 0
  if (value.tasks.length > maxNewTasks) throw new HttpError(400, `Adaptive plan may contain at most ${maxNewTasks} new tasks at current graph capacity`)
  const reserved = new Set(options.reservedIds)
  const ids = new Set<string>()
  const tasks: WorkflowNodeDefinition[] = value.tasks.map(raw => {
    if (!object(raw)) throw new HttpError(400, 'Adaptive plan task must be an object')
    allowed(raw, ['id', 'title', 'prompt', 'dependsOn'], 'Adaptive plan task')
    const id = identifier(raw.id, 'Adaptive task id')
    if (id === options.plannerId || reserved.has(id) || ids.has(id)) throw new HttpError(400, 'Adaptive task id must be new and unique')
    ids.add(id)
    const dependsOnValue = raw.dependsOn ?? []
    if (!Array.isArray(dependsOnValue)) throw new HttpError(400, 'Adaptive task dependencies must be an array')
    const dependsOn = dependsOnValue.map(item => identifier(item, 'Adaptive dependency id'))
    if (new Set(dependsOn).size !== dependsOn.length) throw new HttpError(400, 'Adaptive task dependencies cannot contain duplicates')
    return { id, title: text(raw.title, 'Adaptive task title', 120), prompt: text(raw.prompt, 'Adaptive task prompt', 8000), kind: 'task', taskKind: 'analysis', dependsOn }
  })
  if (keepTaskIds.some(id => ids.has(id))) throw new HttpError(400, 'Adaptive task ids cannot replace retained task ids')
  assertDag(tasks)
  return { keepTaskIds, tasks: tasks.map(task => ({ ...task, dependsOn: [options.plannerId, ...task.dependsOn] })) }
}

export function workflowTaskAllowance(input: { maxAttempts?: number; attemptsUsed: number; adaptiveReplanning: boolean }): number {
  if (input.maxAttempts === undefined) return Number.POSITIVE_INFINITY
  const remaining = Math.max(0, input.maxAttempts - input.attemptsUsed)
  // Keep at least one task in a low-budget plan so the existing explicit
  // pause/resume path can continue after the user authorizes more attempts.
  const reviewReserve = remaining >= 2 ? 1 : 0
  const correctionReserve = remaining >= 3 ? 1 : 0
  const replanReserve = input.adaptiveReplanning && remaining >= 4 ? 1 : 0
  return Math.max(1, remaining - reviewReserve - correctionReserve - replanReserve)
}

/** Give the planner a transparent task allowance while the controller remains authoritative. */
export function plannerBudgetGuidance(input: { maxAttempts?: number; attemptsUsed: number; adaptiveReplanning: boolean }): string {
  if (input.maxAttempts === undefined) return 'Budget guidance: use the fewest checks needed, leaving room for the independent reviewer and a bounded correction if the evidence permits.'
  const remaining = Math.max(0, input.maxAttempts - input.attemptsUsed)
  const reviewReserve = remaining >= 2 ? 1 : 0
  const correctionReserve = remaining >= 3 ? 1 : 0
  const replanReserve = input.adaptiveReplanning && remaining >= 4 ? 1 : 0
  const taskAllowance = workflowTaskAllowance(input)
  return `Budget-aware planning guidance (the server enforces the limit): total attempt ceiling ${input.maxAttempts}; attempts already used ${input.attemptsUsed}; available after this planner ${remaining}. Reserve ${reviewReserve ? 'one final reviewer attempt' : 'no reviewer attempt is currently available'} and ${correctionReserve ? 'one correction attempt' : 'no correction attempt is currently available'}${input.adaptiveReplanning ? ` and ${replanReserve ? 'one adaptive replan attempt' : 'no adaptive replan attempt is currently available'}` : ''} when the budget allows. Plan no more than ${taskAllowance} task${taskAllowance === 1 ? '' : 's'}; if that minimum cannot fit, the workflow will pause at the existing ceiling. The budget will not be increased automatically.`
}
