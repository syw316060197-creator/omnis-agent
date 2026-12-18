import type { Repository } from './repository.js'
import { modelConnectionIdentity, modelConnectionKey, modelSuccessTimestamp, type ApiGenerationSuccess, type ModelConnectionIdentity, type ModelConnectionStatus } from '../shared/model-connection-status.js'

const SETTING = 'modelConnectionStatus'
const MAX_STATUSES = 200
const mostRecent = (status: ModelConnectionStatus) => [status.lastTestSuccessAt ?? '', status.lastConversationSuccessAt ?? ''].sort().at(-1)!

/** Read only validated public identities and observed timestamps, even from damaged settings. */
export function readModelConnectionStatuses(repository: Repository): ModelConnectionStatus[] {
  const raw = repository.setting<unknown>(SETTING, [])
  if (!Array.isArray(raw)) return []
  const statuses = new Map<string, ModelConnectionStatus>()
  for (const item of raw.slice(0, MAX_STATUSES)) {
    const identity = modelConnectionIdentity(item)
    if (!identity) continue
    const source = item as Record<string, unknown>
    const lastTestSuccessAt = modelSuccessTimestamp(source.lastTestSuccessAt)
    const lastConversationSuccessAt = modelSuccessTimestamp(source.lastConversationSuccessAt)
    if (!lastTestSuccessAt && !lastConversationSuccessAt) continue
    const key = modelConnectionKey(identity), previous = statuses.get(key)
    const current = { ...identity, ...previous }
    if (lastTestSuccessAt && (!current.lastTestSuccessAt || current.lastTestSuccessAt < lastTestSuccessAt)) current.lastTestSuccessAt = lastTestSuccessAt
    if (lastConversationSuccessAt && (!current.lastConversationSuccessAt || current.lastConversationSuccessAt < lastConversationSuccessAt)) current.lastConversationSuccessAt = lastConversationSuccessAt
    statuses.set(key, current)
  }
  return [...statuses.values()]
}

function recordSuccess(repository: Repository, profile: ModelConnectionIdentity, category: 'lastTestSuccessAt' | 'lastConversationSuccessAt', at: string): void {
  const identity = modelConnectionIdentity(profile), timestamp = modelSuccessTimestamp(at)
  if (!identity || !timestamp) return
  const statuses = readModelConnectionStatuses(repository), key = modelConnectionKey(identity)
  const previous = statuses.find(item => modelConnectionKey(item) === key)
  if (previous?.[category] && previous[category]! >= timestamp) return
  if (previous) previous[category] = timestamp
  else statuses.push({ ...identity, [category]: timestamp })
  repository.setSetting(SETTING, statuses.sort((left, right) => mostRecent(right).localeCompare(mostRecent(left))).slice(0, MAX_STATUSES))
}

export function recordModelTestSuccess(repository: Repository, profile: ModelConnectionIdentity, at = new Date().toISOString()): void {
  recordSuccess(repository, profile, 'lastTestSuccessAt', at)
}

/** Background work, discovery and settings tests cannot become daily conversation evidence. */
export function recordConversationSuccess(repository: Repository, success: ApiGenerationSuccess): void {
  if (success.purpose !== 'conversation') return
  recordSuccess(repository, success, 'lastConversationSuccessAt', success.completedAt)
}
