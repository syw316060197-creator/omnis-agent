/** Diagnostic is retained only so historical plans remain readable. */
export type ScheduledTaskKind = 'reminder' | 'analysis' | 'diagnostic'
export type ScheduleMode = 'once' | 'repeat'
export type ScheduleRunStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted' | 'skipped'
export const SCHEDULE_HISTORY_LIMIT = 20

export interface ScheduleCalendar {
  frequency: 'daily' | 'weekly'
  timeZone: string
  localTime: string
  /** Sunday = 0; required for weekly plans. */
  weekday?: number
}

export interface ScheduleDependency {
  kind: 'asset' | 'capability'
  id: string
  /** A plan never silently switches this authorized version. */
  version: string
}

export interface ScheduleAttempt {
  attemptedAt: string
  turnId: string | null
  status: ScheduleRunStatus
  error: string | null
  /** Local reminder text is its persisted result, without creating a model turn. */
  result?: string
  /** Scope and pause generation reviewed when this exact attempt was created. */
  authorization?: { scopeFingerprint: string; pauseRevision: number; singleUseCostAcknowledged?: boolean; reviewToken?: string }
}

export interface ScheduleRun extends ScheduleAttempt {
  scheduledFor: string
  occurrenceId?: string
  /** The missed occurrence is retained alongside its one explicitly requested attempt. */
  makeUp?: ScheduleAttempt
}

/** An explicitly enabled local-host plan; null maxRuns means until paused. */
export interface Schedule {
  id: string
  title: string
  sessionId: string
  engineId: string
  taskKind: ScheduledTaskKind
  prompt: string
  enabled: boolean
  startAt: string
  mode: ScheduleMode
  intervalMinutes: number | null
  maxRuns: number | null
  runCount: number
  nextRunAt: string | null
  createdAt: string
  updatedAt: string
  lastRun: ScheduleRun | null
  /** The most recent bounded occurrence history; old persisted schedules may omit this field. */
  history: ScheduleRun[]
  calendar?: ScheduleCalendar | null
  timeZone?: string
  pausedReason?: string | null
  dependencies?: ScheduleDependency[]
  costAcknowledged?: boolean
  /** This policy is explicit: engine configuration changes may change the chosen model. */
  modelPolicy?: 'follow-engine'
  materialPolicy?: 'snapshot'
  delivery?: 'answer' | 'document'
  clientRequestId?: string
  requestFingerprint?: string
  /** Opaque review of the current execution scope for an explicit single make-up. */
  reviewToken?: string
  consumedThrough?: string
  /** Explicit pauses revoke queued attempts; natural completion does not. */
  pauseRevision?: number
}

export type CreateSchedule = Pick<Schedule, 'title' | 'sessionId' | 'engineId' | 'taskKind' | 'prompt' | 'startAt' | 'mode' | 'maxRuns'> & {
  intervalMinutes?: number
  enabled?: boolean
  calendar?: ScheduleCalendar | null
  timeZone?: string
  dependencies?: ScheduleDependency[]
  costAcknowledged?: boolean
  modelPolicy?: 'follow-engine'
  materialPolicy?: 'snapshot'
  delivery?: 'answer' | 'document'
  clientRequestId?: string
}

export interface ScheduleEventPayload {
  scheduleId: string
  occurrenceId: string
  title: string
  message: string
  sessionId: string
  scheduledFor: string
}
export interface ScheduleEvent {
  type: 'schedule.reminder' | 'schedule.issue' | 'schedule.updated'
  payload: ScheduleEventPayload
  sessionId?: string
}
