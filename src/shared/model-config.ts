/** Public model settings never contain credentials. */
export type ApiProtocol = 'chat-completions' | 'responses'

/** User-entered, per-million-token rates. Null means the provider price is unknown. */
export interface ModelPricing {
  inputUsdPerMillionTokens: number | null
  outputUsdPerMillionTokens: number | null
}

/** Runtime-only connection snapshot; this type contains credentials and must never be sent to clients. */
export interface ApiModelRuntimeProfile {
  profileId: string
  baseUrl: string
  apiKey: string
  model: string
  protocol: ApiProtocol
  contextTokens: number
  pricing: ModelPricing
}

export interface ApiModelRuntimeConfiguration extends ApiModelRuntimeProfile {
  lowCostModel: string | null
  lowCostContextTokens: number | null
  lowCostPricing: ModelPricing | null
  useLowCostModelForReadOnly: boolean
  backupProfile: ApiModelRuntimeProfile | null
  allowReadOnlyBackup: boolean
}

export interface ApiModelProfile {
  id: string
  name: string
  baseUrl: string
  model: string
  protocol: ApiProtocol
  apiKeyConfigured: boolean
  source: 'saved' | 'environment'
  contextTokens: number
  pricing: ModelPricing
  lowCostModel: string | null
  lowCostContextTokens: number | null
  lowCostPricing: ModelPricing | null
  useLowCostModelForReadOnly: boolean
}

export interface ModelConfiguration {
  profiles: ApiModelProfile[]
  activeProfileId: string | null
  archivistModel: string
  toolsmithModel: string
  childAnalysisModel?: string
  backupProfileId: string | null
  allowReadOnlyBackup: boolean
}

/** Returns a cost estimate only when both observed token counts and configured rates are known. */
export function estimateModelCostUsd(usage: { inputTokens: number | null; outputTokens: number | null }, pricing: ModelPricing | null | undefined): number | null {
  if (!pricing || usage.inputTokens === null || usage.outputTokens === null) return null
  const { inputUsdPerMillionTokens, outputUsdPerMillionTokens } = pricing
  if (inputUsdPerMillionTokens === null || outputUsdPerMillionTokens === null) return null
  if (![usage.inputTokens, usage.outputTokens, inputUsdPerMillionTokens, outputUsdPerMillionTokens].every(value => typeof value === 'number' && Number.isFinite(value) && value >= 0)) return null
  const cost = usage.inputTokens * inputUsdPerMillionTokens / 1_000_000 + usage.outputTokens * outputUsdPerMillionTokens / 1_000_000
  return Math.round(cost * 1_000_000_000_000) / 1_000_000_000_000
}

/** Models discovery is a bounded GET request; no conversation is generated. */
export interface ModelProbeResult {
  ok: boolean
  models: string[]
  message: string
}

/** Maximum wait for a complete model reply, independent of directory discovery. */
export const GENERATION_CHECK_TIMEOUT_MS = 30_000

/** Result of the explicit, user-triggered one-request generation check. */
export interface ModelGenerationCheckResult {
  ok: boolean
  message: string
}
