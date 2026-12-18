import type { ScheduleCalendar } from './schedules.js'
import type { TaskKind } from './types.js'

export type TaskIntentMode = 'smart' | 'quick' | 'autonomous'
export type TaskIntentTarget = 'chat' | 'document' | 'workflow' | 'schedule' | 'coding'
export type TaskIntentDelivery = 'answer' | 'document' | 'workflow' | 'schedule'

export interface TaskIntentMaterial {
  assetId?: string
  assetVersion?: number | string
  name: string
  content: string
}

export interface TaskIntentScope {
  workspaceId: string | null
  sessionId: string | null
  taskKind: TaskKind
  engineId: string
}

export interface TaskIntentBudget {
  maxAttempts?: number
  maxTokens?: number
  maxCostUsd?: number
  maxRuns?: number
}

export interface TaskIntentSchedule {
  mode?: 'once' | 'repeat'
  startAt?: string
  intervalMinutes?: number
  maxRuns?: number | null
  calendar?: ScheduleCalendar | null
  timeZone?: string
}

export interface TaskIntentRoleEngine {
  engineId?: string
  /** Optional API model override; supported only by the compatible OpenAI engine. */
  model?: string
  /** An allowlisted professional instruction preset, not a connection profile. */
  profileId?: 'general' | 'researcher' | 'auditor' | 'skeptic' | 'synthesizer'
}

export interface TaskIntentWorkflowOverrides {
  roleEngines?: {
    planner?: TaskIntentRoleEngine
    task?: TaskIntentRoleEngine
    reviewer?: TaskIntentRoleEngine
  }
  adaptiveReplanning?: boolean
  earlyFinish?: boolean
}

export interface TaskIntentDocument {
  title: string
  content: string
  sourceSessionId?: string
  sourceMessageId?: string
}

/** A reviewable draft passed between the entry composer and existing task panels. */
export interface TaskIntentDraft {
  mode: TaskIntentMode
  target: TaskIntentTarget
  goal: string
  sources: TaskIntentMaterial[]
  scope: TaskIntentScope
  budget: TaskIntentBudget
  delivery: TaskIntentDelivery
  schedule?: TaskIntentSchedule
  workflow?: TaskIntentWorkflowOverrides
  document?: TaskIntentDocument
}

/** Routing a draft never starts work. Higher risk routes retain their own review step. */
export type TaskIntentHandoff =
  | { target: 'document' | 'workflow' | 'schedule'; draft: TaskIntentDraft }
  | { target: 'coding'; draft: TaskIntentDraft; authorization?: { isolatedWorktree: true } }

export interface TaskIntentSuggestion {
  target: TaskIntentTarget
  label: string
  reason: string
  requiresReview: boolean
}
