import type { WorkflowPolicy } from '../shared/workflows.js'
import { HttpError } from './errors.js'

const MAX_GUIDANCE = 2000

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function stringValue(value: unknown, name: string, max: number): string {
  if (typeof value !== 'string' || !value.trim() || value.length > max || /\0/.test(value)) throw new HttpError(400, `${name} must contain 1–${max} characters`)
  return value.trim()
}

function integer(value: unknown, name: string, minimum: number, maximum: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < minimum || value > maximum) throw new HttpError(400, `${name} must be an integer from ${minimum} to ${maximum}`)
  return value
}

function optionalInteger(value: unknown, name: string, minimum: number, maximum: number): number | undefined {
  if (value === undefined) return undefined
  return integer(value, name, minimum, maximum)
}

function optionalCost(value: unknown, name: string): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0 || value > 10000) throw new HttpError(400, `${name} must be greater than 0 and at most 10000`)
  return value
}

/** Validate the complete policy accepted when creating a workflow. */
export function validateWorkflowPolicy(value: unknown): WorkflowPolicy {
  if (!object(value)) throw new HttpError(400, 'Workflow policy must be an object')
  const allowed = ['maxAttempts', 'maxTokens', 'maxCostUsd', 'reviewerEngineId', 'roleMaxAttempts', 'allowDiagnostics', 'repairPlan', 'pauseAfterPlan', 'adaptiveReplanning', 'earlyFinish', 'allowVerifiedTools', 'allowedCapabilityIds', 'guidance']
  if (Object.keys(value).some(key => !allowed.includes(key))) throw new HttpError(400, 'Workflow policy contains an unsupported field')
  const maxAttempts = integer(value.maxAttempts, 'maxAttempts', 1, 40)
  const maxTokens = optionalInteger(value.maxTokens, 'maxTokens', 1, 10_000_000)
  const maxCostUsd = optionalCost(value.maxCostUsd, 'maxCostUsd')
  const roleMaxAttempts = parseRoleMaxAttempts(value.roleMaxAttempts, maxAttempts)
  if (value.reviewerEngineId !== undefined && typeof value.reviewerEngineId !== 'string') throw new HttpError(400, 'reviewerEngineId must be a string')
  if (value.allowDiagnostics !== undefined && typeof value.allowDiagnostics !== 'boolean') throw new HttpError(400, 'allowDiagnostics must be a boolean')
  if (value.repairPlan !== undefined && typeof value.repairPlan !== 'boolean') throw new HttpError(400, 'repairPlan must be a boolean')
  if (value.pauseAfterPlan !== undefined && typeof value.pauseAfterPlan !== 'boolean') throw new HttpError(400, 'pauseAfterPlan must be a boolean')
  for (const key of ['adaptiveReplanning', 'earlyFinish', 'allowVerifiedTools'] as const) if (value[key] !== undefined && typeof value[key] !== 'boolean') throw new HttpError(400, `${key} must be a boolean`)
  let allowedCapabilityIds: string[] | undefined
  if (value.allowedCapabilityIds !== undefined) {
    if (!Array.isArray(value.allowedCapabilityIds) || value.allowedCapabilityIds.length > 8) throw new HttpError(400, 'allowedCapabilityIds must contain at most 8 ids')
    allowedCapabilityIds = value.allowedCapabilityIds.map((id, index) => {
      if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(id)) throw new HttpError(400, `allowedCapabilityIds[${index}] must be a 1–128 character capability id`)
      return id
    })
    if (new Set(allowedCapabilityIds).size !== allowedCapabilityIds.length) throw new HttpError(400, 'allowedCapabilityIds cannot contain duplicates')
  }
  if (value.allowVerifiedTools === true && !allowedCapabilityIds?.length) throw new HttpError(400, 'Verified tools require an explicit nonempty allowedCapabilityIds list')
  if (value.allowVerifiedTools !== true && allowedCapabilityIds?.length) throw new HttpError(400, 'allowedCapabilityIds requires allowVerifiedTools authorization')
  const guidance = value.guidance === undefined ? undefined : stringValue(value.guidance, 'guidance', MAX_GUIDANCE)
  return {
    maxAttempts,
    ...(maxTokens === undefined ? {} : { maxTokens }),
    ...(maxCostUsd === undefined ? {} : { maxCostUsd }),
    ...(value.reviewerEngineId === undefined ? {} : { reviewerEngineId: stringValue(value.reviewerEngineId, 'reviewerEngineId', 100) }),
    ...(roleMaxAttempts === undefined ? {} : { roleMaxAttempts }),
    ...(value.allowDiagnostics === undefined ? {} : { allowDiagnostics: value.allowDiagnostics }),
    ...(value.repairPlan === undefined ? {} : { repairPlan: value.repairPlan }),
    ...(value.pauseAfterPlan === undefined ? {} : { pauseAfterPlan: value.pauseAfterPlan }),
    ...(value.adaptiveReplanning === undefined ? {} : { adaptiveReplanning: value.adaptiveReplanning as boolean }),
    ...(value.earlyFinish === undefined ? {} : { earlyFinish: value.earlyFinish as boolean }),
    ...(value.allowVerifiedTools === undefined ? {} : { allowVerifiedTools: value.allowVerifiedTools as boolean }),
    ...(allowedCapabilityIds === undefined ? {} : { allowedCapabilityIds }),
    ...(guidance === undefined ? {} : { guidance }),
  }
}

/** Resume may replace quota values while retaining all role and authorization fields. */
export function replaceWorkflowQuotas(current: WorkflowPolicy, value: unknown): WorkflowPolicy {
  if (!object(value)) throw new HttpError(400, 'Workflow resume policy must be an object')
  const allowed = ['maxAttempts', 'maxTokens', 'maxCostUsd', 'roleMaxAttempts']
  if (Object.keys(value).some(key => !allowed.includes(key))) throw new HttpError(400, 'Workflow resume policy may only contain maxAttempts, maxTokens, maxCostUsd and roleMaxAttempts')
  const maxAttempts = integer(value.maxAttempts, 'maxAttempts', 1, 40)
  const maxTokens = optionalInteger(value.maxTokens, 'maxTokens', 1, 10_000_000)
  const maxCostUsd = optionalCost(value.maxCostUsd, 'maxCostUsd')
  const roleMaxAttempts = updateRoleMaxAttempts(current.roleMaxAttempts, value.roleMaxAttempts, maxAttempts)
  const { maxAttempts: _previousAttempts, maxTokens: _previousTokens, maxCostUsd: _previousCost, roleMaxAttempts: _previousRoleMaxAttempts, ...authorization } = current
  return { ...authorization, maxAttempts, ...(maxTokens === undefined ? {} : { maxTokens }), ...(maxCostUsd === undefined ? {} : { maxCostUsd }), ...(roleMaxAttempts === undefined ? {} : { roleMaxAttempts }) }
}

const WORKFLOW_ROLES = ['planner', 'task', 'reviewer'] as const
type WorkflowRoleLimit = Partial<Record<typeof WORKFLOW_ROLES[number], number>>

function parseRoleMaxAttempts(value: unknown, maximum: number): WorkflowRoleLimit | undefined {
  if (value === undefined) return undefined
  if (!object(value)) throw new HttpError(400, 'roleMaxAttempts must be an object')
  if (Object.keys(value).some(role => !WORKFLOW_ROLES.includes(role as typeof WORKFLOW_ROLES[number]))) throw new HttpError(400, 'roleMaxAttempts contains an unsupported role')
  const result: WorkflowRoleLimit = {}
  for (const role of WORKFLOW_ROLES) if (value[role] !== undefined) result[role] = integer(value[role], `roleMaxAttempts.${role}`, 1, maximum)
  return result
}

/** Resume updates only the role limits supplied; null explicitly removes one ceiling. */
function updateRoleMaxAttempts(current: WorkflowRoleLimit | undefined, value: unknown, maximum: number): WorkflowRoleLimit | undefined {
  const validate = (limits: WorkflowRoleLimit | undefined) => {
    for (const [role, limit] of Object.entries(limits ?? {})) if (limit! > maximum) throw new HttpError(400, `roleMaxAttempts.${role} cannot exceed maxAttempts`)
    return limits
  }
  if (value === undefined) return validate(current)
  if (!object(value)) throw new HttpError(400, 'roleMaxAttempts must be an object')
  if (Object.keys(value).some(role => !WORKFLOW_ROLES.includes(role as typeof WORKFLOW_ROLES[number]))) throw new HttpError(400, 'roleMaxAttempts contains an unsupported role')
  const result: WorkflowRoleLimit = { ...(current ?? {}) }
  for (const role of WORKFLOW_ROLES) {
    if (!(role in value)) continue
    if (value[role] === null) { delete result[role]; continue }
    result[role] = integer(value[role], `roleMaxAttempts.${role}`, 1, maximum)
  }
  return validate(Object.keys(result).length ? result : undefined)
}
