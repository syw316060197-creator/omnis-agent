import type { ApiProtocol, ModelConfiguration, ModelGenerationCheckResult } from './model-config.js'

/** Public connection identity. Credentials and conversation text never belong here. */
export interface ModelConnectionIdentity {
  profileId: string
  baseUrl: string
  model: string
  protocol: ApiProtocol
}
export interface ApiGenerationSuccess extends ModelConnectionIdentity {
  purpose: 'conversation' | 'generation'
  completedAt: string
}
export interface ModelConnectionStatus extends ModelConnectionIdentity {
  lastTestSuccessAt?: string
  lastConversationSuccessAt?: string
}
export interface ModelConfigurationWithStatus extends ModelConfiguration { connectionStatus?: ModelConnectionStatus[] }
export interface ModelGenerationCheckWithStatus extends ModelGenerationCheckResult { completedAt?: string; connectionStatus?: ModelConnectionStatus[] }

export function modelConnectionIdentity(value: unknown): ModelConnectionIdentity | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const input = value as Record<string, unknown>
  if (typeof input.profileId !== 'string' || !input.profileId.trim() || input.profileId.length > 100 || /[\u0000-\u001f\u007f-\u009f]/.test(input.profileId)) return null
  if (typeof input.model !== 'string' || !input.model.trim() || input.model.length > 200 || /[\u0000-\u001f\u007f-\u009f]/.test(input.model)) return null
  if (input.protocol !== 'chat-completions' && input.protocol !== 'responses') return null
  if (typeof input.baseUrl !== 'string' || input.baseUrl.length > 2048 || /[?#]/.test(input.baseUrl)) return null
  try {
    const url = new URL(input.baseUrl)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) return null
    return { profileId: input.profileId, baseUrl: url.href.replace(/\/+$/, ''), model: input.model.trim(), protocol: input.protocol }
  } catch { return null }
}

export function modelConnectionKey(value: ModelConnectionIdentity): string {
  const identity = modelConnectionIdentity(value)
  return identity ? JSON.stringify([identity.profileId, identity.baseUrl, identity.protocol, identity.model]) : ''
}

export function modelSuccessTimestamp(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 40 || !Number.isFinite(Date.parse(value))) return undefined
  return new Date(value).toISOString()
}
