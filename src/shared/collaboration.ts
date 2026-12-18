import type { DelegationEngineId, TurnStatus, Usage } from './types.js'

export interface CollaborationOptions {
  autoDelegate?: boolean
  delegationEngines?: DelegationEngineId[]
  /** Zero removes the task count cap. The plan byte limit and scheduler still apply. */
  maxTasks?: number
}

export type CollaborationPhase = 'planning' | 'waiting' | 'synthesizing' | 'completed' | 'failed' | 'cancelled' | 'interrupted'
export type CollaborationStageKind = 'plan' | 'child' | 'synthesis'

export interface CollaborationStage {
  id: string
  turnId: string
  kind: CollaborationStageKind
  engineId?: string
  ordinal: number
  title: string
  prompt: string
  /** Planner-local identity; dependencies refer to these identities, never arbitrary stages. */
  taskId?: string
  required?: boolean
  dependsOn?: string[]
  materialScope?: string
  deliverable?: string
  blockedBy?: string[]
  /** Reused evidence retains its original receipt but is not charged to this attempt. */
  reusedFrom?: { turnId: string; stageId: string }
  result: string
  baseCommit?: string
  worktree?: string
  commit?: string
  branch?: string
  delegation?: { question: string; result: string; status: 'running' | 'completed' | 'failed'; error?: string }
  status: TurnStatus
  usage: Usage
  error: string | null
  createdAt: string
  startedAt: string | null
  completedAt: string | null
}

export interface CollaborationDetail {
  turnId: string
  phase: CollaborationPhase
  createdAt: string
  startedAt: string | null
  deadlineAt: string | null
  outcome?: 'partial'
  rootTurnId?: string
  previousTurnId?: string
  /** Actual settled usage across this root's attempts; missing measurements stay unknown. */
  totalUsage?: Usage
  stages: CollaborationStage[]
}

export interface ProjectToolDefinition {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

/** Workspace-bound reference tools. Each instance belongs to one execution stage. */
export interface ProjectReadContext {
  instructions: string
  definitions: ProjectToolDefinition[]
  call(name: string, args: Record<string, unknown>, signal?: AbortSignal): Promise<import('./evolution.js').JsonValue>
  mcp?: { command: string; args: string[]; env: Record<string, string> }
}
