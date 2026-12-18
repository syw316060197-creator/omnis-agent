import type { Repository } from './repository.js'
import type { NativeEngineId, EngineEvidenceCategory, EngineEvidenceSummary } from '../shared/types.js'
export type { NativeEngineId, EngineEvidenceCategory, EngineEvidenceSummary } from '../shared/types.js'

export const nativeEvidenceEngineIds = ['codex', 'claude', 'gemini', 'deepseek'] as const
export const engineEvidenceCategories = ['resume', 'read', 'write', 'cancel', 'usage'] as const
type StoredEvidence = Partial<Record<NativeEngineId, EngineEvidenceSummary>>

const engines = new Set<string>(nativeEvidenceEngineIds)
const categories = new Set<string>(engineEvidenceCategories)
const validTimestamp = (value: unknown): value is string => typeof value === 'string' && Number.isFinite(Date.parse(value)) && value.length <= 40

function storedEvidence(repository: Repository): StoredEvidence {
  const raw = repository.setting<unknown>('engineEvidence', {})
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const result: StoredEvidence = {}
  for (const [engineId, value] of Object.entries(raw)) {
    if (!engines.has(engineId) || !value || typeof value !== 'object' || Array.isArray(value)) continue
    const summary: EngineEvidenceSummary = {}
    for (const [category, timestamp] of Object.entries(value)) {
      if (categories.has(category) && validTimestamp(timestamp)) summary[category as EngineEvidenceCategory] = timestamp
    }
    if (Object.keys(summary).length) result[engineId as NativeEngineId] = summary
  }
  return result
}

/** Store only the latest timestamp for each observed engine capability. */
export function recordEngineEvidence(repository: Repository, engineId: string, observed: readonly EngineEvidenceCategory[], at = new Date().toISOString()): void {
  if (!engines.has(engineId) || !validTimestamp(at)) return
  const all = storedEvidence(repository)
  const summary = all[engineId as NativeEngineId] ?? {}
  for (const category of observed) {
    if (!categories.has(category)) continue
    const previous = summary[category]
    if (!previous || previous < at) summary[category] = at
  }
  all[engineId as NativeEngineId] = summary
  repository.setSetting('engineEvidence', all)
}

export function allEngineEvidence(repository: Repository): Record<string, EngineEvidenceSummary> {
  const stored = storedEvidence(repository)
  return Object.fromEntries(nativeEvidenceEngineIds.map(id => [id, stored[id] ?? {}]))
}

/** Public summaries contain only observed category timestamps and no execution data. */
export function engineEvidence(repository: Repository, engineId: NativeEngineId): EngineEvidenceSummary {
  return { ...(storedEvidence(repository)[engineId] ?? {}) }
}
