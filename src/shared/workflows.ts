import type { TaskKind, TurnStatus, Usage } from './types.js'
import type { LibraryReference } from './library.js'
import type { ToolInvocationEvidence } from './tool-router.js'

/** Model-generated plans stay within a byte budget; task and graph counts are data-driven. */
export const WORKFLOW_LIMITS = { planBytes: 16 * 1024 } as const
/** Keep automatic replanning finite without coupling its rounds to task counts. */
export const MAX_AUTOMATIC_WORKFLOW_REPLANS = 16

/** Executable workflow nodes are deliberately limited to analysis and local diagnostics. */
export type WorkflowNodeKind = 'planner' | 'task' | 'reviewer'
export type WorkflowNodeStatus = 'queued' | 'running' | 'completed' | 'skipped' | 'failed' | 'blocked' | 'cancelled' | 'interrupted'
export type WorkflowRunStatus = 'queued' | 'running' | 'paused' | 'completed' | 'failed' | 'cancelled' | 'interrupted'
export type WorkflowTaskKind = Extract<TaskKind, 'analysis' | 'diagnostic'>
export type WorkflowRole = 'goal-planner' | 'goal-task' | 'goal-reviewer' | 'goal-correction' | 'goal-replanner'

export interface WorkflowReviewFinding {
  nodeId: string
  instruction: string
  evidence?: string
}

export interface WorkflowReview {
  verdict: 'approved' | 'revise' | 'continue'
  summary: string
  findings: WorkflowReviewFinding[]
  round: number
  /** Optional user-facing report, kept separate from machine evidence and findings. */
  deliverable?: { title: string; body: string }
}

export interface WorkflowRoutingEvidence {
  requested: 'main' | 'low-cost'
  selected: 'main' | 'low-cost'
  model: string | null
  reason: string | null
}

export interface WorkflowSupplementaryInstruction {
  text: string
  addedAt: string
  source: 'pause' | 'resume'
}

export interface WorkflowNodeDefinition {
  id: string
  kind: WorkflowNodeKind
  title: string
  prompt: string
  dependsOn: string[]
  taskKind: WorkflowTaskKind
  engineId?: string
  workflowRole?: WorkflowRole
}

export interface WorkflowTemplateInput {
  name: string
  description: string
  nodes: WorkflowNodeDefinition[]
}

export interface WorkflowTemplate extends WorkflowTemplateInput {
  id: string
  builtin: boolean
  createdAt: string
  updatedAt: string
}

export interface WorkflowAttempt {
  number: number
  requestId: string
  sessionId: string
  turnId: string | null
  engineId: string
  model?: string
  profileId?: WorkflowRoleProfileId
  status: TurnStatus
  startedAt: string | null
  completedAt: string | null
  error: string | null
  result: string
  resultTruncated?: boolean
  usage?: Usage
  routing?: WorkflowRoutingEvidence | null
  review?: WorkflowReview
  toolEvidence?: ToolInvocationEvidence[]
}

export interface WorkflowNode extends WorkflowNodeDefinition {
  status: WorkflowNodeStatus
  attempts: WorkflowAttempt[]
  sessionId: string | null
  turnId: string | null
  result: string
  resultTruncated?: boolean
  error: string | null
  completedAt: string | null
  generatedBy?: string
  expanded?: boolean
  review?: WorkflowReview
  revisionRound?: number
  adaptiveReplanAttempt?: number
}

export interface WorkflowBudget {
  maxAttempts: number
  maxTokens?: number
  maxCostUsd?: number
}
export interface WorkflowPolicy extends WorkflowBudget {
  reviewerEngineId?: string
  roleMaxAttempts?: Partial<Record<'planner' | 'task' | 'reviewer', number>>
  allowDiagnostics?: boolean
  repairPlan?: boolean
  pauseAfterPlan?: boolean
  adaptiveReplanning?: boolean
  earlyFinish?: boolean
  allowVerifiedTools?: boolean
  allowedCapabilityIds?: string[]
  guidance?: string
}

export type WorkflowRoleProfileId = 'general' | 'researcher' | 'auditor' | 'skeptic' | 'synthesizer'
export interface WorkflowRoleEngine {
  engineId?: string
  profileId?: WorkflowRoleProfileId
  model?: string
}
export interface WorkflowRoleEngines {
  planner?: WorkflowRoleEngine
  task?: WorkflowRoleEngine
  reviewer?: WorkflowRoleEngine
}
export type WorkflowPauseReason = 'plan' | 'attempts' | 'role-attempts' | 'tokens' | 'cost' | 'unknown-usage'

export interface WorkflowRun {
  originalTaskId?: string
  policy?: WorkflowPolicy
  roleEngines?: WorkflowRoleEngines
  sources?: LibraryReference[]
  pauseReason?: WorkflowPauseReason
  pauseRole?: 'planner' | 'task' | 'reviewer'
  planApproved?: boolean
  id: string
  clientRequestId?: string
  requestFingerprint?: string
  workspaceId: string
  templateId: string
  templateName: string
  title: string
  goal: string
  engineId: string
  status: WorkflowRunStatus
  nodes: WorkflowNode[]
  createdAt: string
  startedAt: string | null
  completedAt: string | null
  error: string | null
  schemaVersion: 1
  revisionRounds?: number
  adaptiveReplans?: number
  supplementaryInstructions?: WorkflowSupplementaryInstruction[]
}

export interface WorkflowCreateRun {
  policy?: WorkflowPolicy
  clientRequestId?: string
  workspaceId: string
  templateId?: string
  /** An ad hoc graph may be supplied instead of a saved template. */
  template?: WorkflowTemplateInput
  title: string
  goal: string
  engineId: string
  sources?: LibraryReference[]
  roleEngines?: WorkflowRoleEngines
}
