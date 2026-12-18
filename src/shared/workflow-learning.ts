import type { Usage } from './types.js'

/** Durable, workspace-scoped evidence used to draft non-executable skill recipes. */

export type WorkflowLearningSourceKind = 'success' | 'failure'
export type WorkflowLearningOrigin = 'workflow' | 'session' | 'memory'

/** Equal names alone do not make two methods interchangeable. */
export interface WorkflowMethodContext { intent: string; inputs: string; outputs: string; permissions: string }

export interface WorkflowRememberRequest {
  workspaceId: string
  sessionId: string
  /** Omitted when the user asks to remember the preceding finished reply. */
  turnId?: string
  requestId?: string
  title?: string
  intent?: string
  inputs?: string
  outputs?: string
  permissions?: string
  steps?: string[]
  correction?: string
}

export interface WorkflowLearningSource {
  id: string
  workspaceId: string
  runId: string
  nodeId: string
  attempt: number
  sessionId: string | null
  kind: WorkflowLearningSourceKind
  status: string
  title: string
  text: string
  at: string
  origin?: WorkflowLearningOrigin
  /** Retries, delegated steps and derived memories share this original task. */
  originalTaskId?: string
  independence?: 'task' | 'unknown'
  sourceMessageId?: string
  sourceMemoryId?: string
  methodContext?: WorkflowMethodContext
  steps?: string[]
  correction?: string
  counterexample?: boolean
  withdrawnAt?: string
  withdrawalReason?: string
  sourceInvalidated?: boolean
  /** A structured reviewer explicitly approved this attempt or workflow. */
  reviewApproved?: boolean
  textTruncated?: boolean
  usage?: Usage
  durationMs?: number
  intervention?: { retries: number; supplementaryInstructions: number }
}

/** The compatibility field lastUsedAt is the last confirmed read of this recipe version, not adoption. */
export interface WorkflowConfirmedSkillUse { capabilityId: string; name: string; lastUsedAt: string }

export interface WorkflowReuseEvidence {
  kind: 'repeated-success' | 'retry-recovery' | 'mixed-outcome'
  detail: string
  sourceIds: string[]
  count: number
}

export interface WorkflowEffectivenessEvidence {
  kind: 'independent-review' | 'retry-recovery'
  detail: string
  sourceIds: string[]
  count: number
}

export interface WorkflowLearningGap {
  id: string
  workspaceId: string
  key: string
  title: string
  summary: string
  sourceIds: string[]
  successSourceIds: string[]
  failureSourceIds: string[]
  reuseEvidence: WorkflowReuseEvidence[]
  effectivenessEvidence?: WorkflowEffectivenessEvidence[]
  independentTaskCount?: number
  unknownTaskSourceCount?: number
}

export interface WorkflowLearningValidation {
  passed: boolean
  sourceFingerprint: string
  at: string
  sourceCount: number
  successCount: number
  failureCount: number
  reuseCount: number
  reason?: string
}

export interface WorkflowSkillDraft {
  id: string
  workspaceId: string
  gapId: string
  name: string
  summary: string
  /** Markdown instructions only. It must never contain executable source. */
  skillMarkdown: string
  sourceIds: string[]
  successSourceIds: string[]
  failureSourceIds: string[]
  reuseEvidence: WorkflowReuseEvidence[]
  effectivenessEvidence?: WorkflowEffectivenessEvidence[]
  independentTaskCount?: number
  unknownTaskSourceCount?: number
  sourceFingerprint: string
  /** Snapshot only the sources used by this recipe; new independent evidence does not revoke it. */
  sourceSnapshots?: { id: string; fingerprint: string }[]
  validation: WorkflowLearningValidation | null
  reviewState: 'pending' | 'dismissed' | 'saved'
  createdAt: string
  updatedAt: string
  capabilityId?: string
  stale?: boolean
  error?: string
  creationStatus?: 'creating' | 'created' | 'interrupted'
  dependencyInvalidatedAt?: string
}

/** Alias used by consumers that call all generated documents drafts. */
export type WorkflowLearningDraft = WorkflowSkillDraft

export interface WorkflowLearningOverview {
  workspaceId: string
  sources: WorkflowLearningSource[]
  gaps: WorkflowLearningGap[]
  drafts: WorkflowSkillDraft[]
  sourceCount: number
  successCount: number
  failureCount: number
  /** Existing recipes only; presence requires a recorded successful read timestamp. */
  confirmedSkillUses: WorkflowConfirmedSkillUse[]
  independentTaskCount?: number
  activeSourceCount?: number
  /** Discovery is deterministic local work; it never grants paid generation. */
  analysisMode?: 'local'
}

export interface WorkflowLearningReviewRequest {
  workspaceId: string
  draftId: string
  verdict: 'accepted' | 'dismissed'
  sourceFingerprint: string
  approved?: boolean
}

export const WORKFLOW_SKILL_RECIPE_LIMITS = { nameBytes: 100, summaryBytes: 500, markdownBytes: 16_384 } as const

export function workflowLearningTextByteLength(value: string): number {
  return new TextEncoder().encode(value).byteLength
}

export function workflowSkillDraftLimitProblem(value: Pick<WorkflowSkillDraft, 'name' | 'summary' | 'skillMarkdown'>): string | null {
  if (!value.name.trim() || workflowLearningTextByteLength(value.name) > WORKFLOW_SKILL_RECIPE_LIMITS.nameBytes) return `Skill name must be 1–${WORKFLOW_SKILL_RECIPE_LIMITS.nameBytes} UTF-8 bytes`
  if (workflowLearningTextByteLength(value.summary) > WORKFLOW_SKILL_RECIPE_LIMITS.summaryBytes) return `Skill summary must be at most ${WORKFLOW_SKILL_RECIPE_LIMITS.summaryBytes} UTF-8 bytes`
  if (!value.skillMarkdown.trim() || workflowLearningTextByteLength(value.skillMarkdown) > WORKFLOW_SKILL_RECIPE_LIMITS.markdownBytes) return `Skill body must be 1–${WORKFLOW_SKILL_RECIPE_LIMITS.markdownBytes} UTF-8 bytes`
  return null
}
