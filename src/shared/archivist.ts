import type { Usage, Workspace } from './types.js'
import type { MemoryDocument } from './memory-layers.js'

export interface ArchivistSettings { enabled: boolean; idleMinutes: number; maxJobsPerDay: number }
export type ArchivistJobStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'interrupted'
export type ArchivistTrigger = 'manual' | 'idle' | 'archive'
export interface ArchivistJob {
  id: string; workspaceId: string; sessionId: string; sourceSnapshot: string
  sourceMessageIds: string[]; sourceTurnIds: string[]; artifactIds: string[]
  trigger: ArchivistTrigger; status: ArchivistJobStatus; attempts: number; calls: number
  createdAt: string; startedAt: string | null; completedAt: string | null
  error: string | null; memoryId: string | null; usage: Usage
}
export interface ArchivistOverview { settings: ArchivistSettings; jobs: ArchivistJob[]; ready: boolean; reason: string | null }
export type ArchivistDocument = MemoryDocument
export interface ArchivistGenerateRequest {
  workspace: Workspace; sessionId: string; sourceSnapshot: string
  phase: 'chunk' | 'synthesis'; chunkIndex?: number; chunkCount?: number
  prompt: string; signal: AbortSignal; timeoutMs: number; model?: string
}
export interface ArchivistGenerateResult { content: string; usage?: Usage }
