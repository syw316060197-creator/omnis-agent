import { randomUUID } from 'node:crypto'
import { mkdir, open, rename, rm } from 'node:fs/promises'
import { join } from 'node:path'
import type { ApiModelProfile, ApiModelRuntimeConfiguration, ApiModelRuntimeProfile, ModelConfiguration, ModelGenerationCheckResult, ModelPricing, ModelProbeResult } from '../shared/model-config.js'
import { createCredentialProtector } from './credential-protection.js'
import { HttpError } from './errors.js'
import { checkModelGeneration } from './model-check.js'

type ApiProtocol = ApiModelProfile['protocol']
interface Profile { id: string; name: string; baseUrl: string; model: string; protocol: ApiProtocol; contextTokens: number; pricing: ModelPricing; lowCostModel: string | null; lowCostContextTokens: number | null; lowCostPricing: ModelPricing | null; useLowCostModelForReadOnly: boolean; apiKey: string; protectedApiKey: string }
interface State { profiles: Profile[]; activeProfileId?: string | null; archivistModel: string; toolsmithModel: string; childAnalysisModel: string; backupProfileId: string | null; allowReadOnlyBackup: boolean }
interface StoredState { version: 1; profiles: Omit<Profile, 'apiKey'>[]; activeProfileId?: string | null; archivistModel: string; toolsmithModel: string; childAnalysisModel: string; backupProfileId?: string | null; allowReadOnlyBackup?: boolean }
const ENVIRONMENT_ID = 'environment'
const MAX_FILE_BYTES = 1048576
function object(value: unknown, allowed: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, 'Model configuration must be an object')
  if (Object.keys(value).some(key => !allowed.includes(key))) throw new HttpError(400, 'Model configuration contains unknown fields')
  return value as Record<string, unknown>
}
function text(value: unknown, name: string, maximum: number, empty = false): string {
  if (typeof value !== 'string' || value.length > maximum || (!empty && !value.trim()) || /[\u0000-\u001f\u007f]/.test(value)) throw new HttpError(400, `${name} must contain ${empty ? '0' : '1'}–${maximum} characters without control characters`)
  return value.trim()
}
function baseUrl(value: unknown): string {
  const input = text(value, 'baseUrl', 2048)
  try {
    const url = new URL(input)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || /^[a-z][a-z0-9+.-]*:\/\/[^/\\]*@/i.test(input) || input.includes('?') || input.includes('#')) throw new Error()
    const canonical = url.href.replace(/\/+$/, '')
    if (canonical.length > 2048) throw new Error()
    return canonical
  } catch { throw new HttpError(400, 'baseUrl must be an http/https URL without credentials, query or fragment') }
}
function secret(value: unknown): string { return text(value, 'apiKey', 8192, true) }
function childAnalysisModel(value: unknown): string {
  if (typeof value !== 'string' || value.length > 128 || /[\u0000-\u001f\u007f-\u009f]/.test(value)) throw new HttpError(400, 'childAnalysisModel must be at most 128 characters without control characters')
  const model = value.trim()
  if (model.startsWith('-')) throw new HttpError(400, 'childAnalysisModel cannot start with a hyphen')
  return model
}
function apiProtocol(value: unknown, fallback: ApiProtocol = 'chat-completions'): ApiProtocol {
  if (value === undefined) return fallback
  if (value === 'chat-completions' || value === 'responses') return value
  throw new HttpError(400, 'protocol must be chat-completions or responses')
}
const DEFAULT_CONTEXT_TOKENS = 100_000
function contextTokens(value: unknown, fallback = DEFAULT_CONTEXT_TOKENS): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1024 || value > 2_000_000) throw new HttpError(400, 'contextTokens must be an integer from 1024 to 2000000')
  return value
}
function pricing(value: unknown, field: string, fallback: ModelPricing = { inputUsdPerMillionTokens: null, outputUsdPerMillionTokens: null }): ModelPricing {
  if (value === undefined || value === null) return { ...fallback }
  const rates = object(value, ['inputUsdPerMillionTokens', 'outputUsdPerMillionTokens'])
  const parse = (rate: unknown, name: string): number | null => {
    if (rate === null) return null
    if (typeof rate !== 'number' || !Number.isFinite(rate) || rate < 0 || rate > 1_000_000) throw new HttpError(400, `${field}.${name} must be a non-negative price per million tokens or null`)
    return rate
  }
  return { inputUsdPerMillionTokens: parse(rates.inputUsdPerMillionTokens ?? null, 'inputUsdPerMillionTokens'), outputUsdPerMillionTokens: parse(rates.outputUsdPerMillionTokens ?? null, 'outputUsdPerMillionTokens') }
}
function lowCostPricing(value: unknown, model: string | null): ModelPricing | null {
  if (model) return pricing(value, 'lowCostPricing')
  if (value !== undefined && value !== null) {
    const supplied = object(value, ['inputUsdPerMillionTokens', 'outputUsdPerMillionTokens'])
    if (supplied.inputUsdPerMillionTokens != null || supplied.outputUsdPerMillionTokens != null) throw new HttpError(400, 'lowCostPricing requires a low-cost model ID')
  }
  return null
}
function lowCostModel(value: unknown, fallback: string | null = null): string | null {
  if (value === undefined) return fallback
  if (value === null || value === '') return null
  if (typeof value !== 'string' || value.length > 200 || /[\u0000-\u001f\u007f-\u009f]/.test(value)) throw new HttpError(400, 'lowCostModel must be an empty value or model ID of at most 200 characters')
  return text(value, 'lowCostModel', 200)
}
function lowCostContextTokens(value: unknown): number | null { return value === null || value === undefined ? null : contextTokens(value) }
function boolean(value: unknown, field: string, fallback = false): boolean {
  if (value === undefined) return fallback
  if (typeof value !== 'boolean') throw new HttpError(400, `${field} must be a boolean`)
  return value
}
function sameOrigin(left: string, right: string) { try { return new URL(left).origin === new URL(right).origin } catch { return false } }
function missingProfile(): never { throw new HttpError(404, 'Saved model profile was not found') }

/** One serialized atomic file contains metadata and protected keys, never plaintext keys. */
export class ModelConfigStore {
  private pending: Promise<unknown> = Promise.resolve()
  private generationCheckPending = false
  private readonly knownSecrets = new Set<string>()
  private constructor(private directory: string, private protector: Awaited<ReturnType<typeof createCredentialProtector>>, private state: State, private environment: Profile | null) {
    for (const profile of [...state.profiles, ...(environment ? [environment] : [])]) if (profile.apiKey) this.knownSecrets.add(profile.apiKey)
  }
  static async open(directory: string): Promise<ModelConfigStore> {
    await mkdir(directory, { recursive: true, mode: 0o700 })
    const protector = await createCredentialProtector(directory)
    let state: State = { profiles: [], archivistModel: '', toolsmithModel: '', childAnalysisModel: '', backupProfileId: null, allowReadOnlyBackup: false }
    try {
      const file = await open(join(directory, 'model-config.json'), 'r')
      let bytes: Buffer
      try {
        bytes = Buffer.alloc(MAX_FILE_BYTES + 1)
        let offset = 0
        while (offset < bytes.length) { const read = await file.read(bytes, offset, bytes.length - offset, null); if (!read.bytesRead) break; offset += read.bytesRead }
        if (offset > MAX_FILE_BYTES) throw new Error()
        bytes = bytes.subarray(0, offset)
      } finally { await file.close() }
      const saved = object(JSON.parse(bytes.toString('utf8')), ['version', 'profiles', 'activeProfileId', 'archivistModel', 'toolsmithModel', 'childAnalysisModel', 'backupProfileId', 'allowReadOnlyBackup'])
      if (saved.version !== 1 || !Array.isArray(saved.profiles) || saved.profiles.length > 20) throw new Error()
      const profiles: Profile[] = []
      for (const value of saved.profiles) {
        const profile = object(value, ['id', 'name', 'baseUrl', 'model', 'protocol', 'contextTokens', 'pricing', 'lowCostModel', 'lowCostContextTokens', 'lowCostPricing', 'useLowCostModelForReadOnly', 'protectedApiKey'])
        const id = text(profile.id, 'id', 100)
        if (id === ENVIRONMENT_ID || profiles.some(other => other.id === id)) throw new Error()
        const protectedApiKey = text(profile.protectedApiKey, 'protectedApiKey', 131072, true)
        const cheapModel = lowCostModel(profile.lowCostModel)
        const useCheap = boolean(profile.useLowCostModelForReadOnly, 'useLowCostModelForReadOnly')
        if (useCheap && !cheapModel) throw new Error()
        profiles.push({ id, name: text(profile.name, 'name', 100), baseUrl: baseUrl(profile.baseUrl), model: text(profile.model, 'model', 200), protocol: apiProtocol(profile.protocol), contextTokens: contextTokens(profile.contextTokens), pricing: pricing(profile.pricing, 'pricing'), lowCostModel: cheapModel, lowCostContextTokens: lowCostContextTokens(profile.lowCostContextTokens), lowCostPricing: lowCostPricing(profile.lowCostPricing, cheapModel), useLowCostModelForReadOnly: useCheap, protectedApiKey, apiKey: protectedApiKey ? secret(await protector.unprotect(protectedApiKey)) : '' })
      }
      state = { profiles, archivistModel: text(saved.archivistModel, 'archivistModel', 200, true), toolsmithModel: text(saved.toolsmithModel, 'toolsmithModel', 200, true), childAnalysisModel: Object.hasOwn(saved, 'childAnalysisModel') ? childAnalysisModel(saved.childAnalysisModel) : '', backupProfileId: saved.backupProfileId === undefined || saved.backupProfileId === null ? null : text(saved.backupProfileId, 'backupProfileId', 100), allowReadOnlyBackup: boolean(saved.allowReadOnlyBackup, 'allowReadOnlyBackup') }
      if ('activeProfileId' in saved) {
        if (saved.activeProfileId !== null && (typeof saved.activeProfileId !== 'string' || (saved.activeProfileId !== ENVIRONMENT_ID && !profiles.some(profile => profile.id === saved.activeProfileId)))) throw new Error()
        state.activeProfileId = saved.activeProfileId as string | null
      }
      if (state.backupProfileId && (!profiles.some(profile => profile.id === state.backupProfileId) || state.backupProfileId === (state.activeProfileId === undefined ? ENVIRONMENT_ID : state.activeProfileId))) throw new Error()
      if (state.allowReadOnlyBackup && !state.backupProfileId) throw new Error()
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new HttpError(503, 'Saved model configuration could not be read or unlocked; the original file was preserved')
      try { state.archivistModel = text(process.env.OMNIS_ARCHIVIST_MODEL ?? '', 'archivistModel', 200, true) } catch { state.archivistModel = '' }
    }
    const apiBase = process.env.OMNIS_API_BASE_URL?.trim() ?? '', apiKey = process.env.OMNIS_API_KEY?.trim() ?? '', model = process.env.OMNIS_MODEL?.trim() ?? ''
    let environment: Profile | null = null
    if (apiBase || apiKey || model) {
      let validBase = ''
      try { validBase = baseUrl(apiBase) } catch {}
      let apiWireProtocol: ApiProtocol = 'chat-completions'
      try { apiWireProtocol = apiProtocol(process.env.OMNIS_API_PROTOCOL) } catch { /* An invalid optional setting must not prevent local startup. */ }
      environment = { id: ENVIRONMENT_ID, name: 'Environment configuration', baseUrl: validBase, model: model.slice(0, 200), protocol: apiWireProtocol, contextTokens: DEFAULT_CONTEXT_TOKENS, pricing: pricing(undefined, 'pricing'), lowCostModel: null, lowCostContextTokens: null, lowCostPricing: null, useLowCostModelForReadOnly: false, apiKey, protectedApiKey: '' }
    }
    return new ModelConfigStore(directory, protector, state, environment)
  }
  private selectedId(): string | null { return this.state.activeProfileId === undefined ? this.environment?.id ?? null : this.state.activeProfileId }
  private profile(id: string): Profile {
    if (id === ENVIRONMENT_ID && this.environment) return this.environment
    return this.state.profiles.find(profile => profile.id === id) ?? missingProfile()
  }
  view(): ModelConfiguration {
    const profiles: ApiModelProfile[] = [...(this.environment ? [this.environment] : []), ...this.state.profiles].map(profile => ({ id: profile.id, name: this.redact(profile.name), baseUrl: this.redact(profile.baseUrl), model: this.redact(profile.model), protocol: profile.protocol, apiKeyConfigured: Boolean(profile.apiKey), source: profile.id === ENVIRONMENT_ID ? 'environment' : 'saved', contextTokens: profile.contextTokens, pricing: { ...profile.pricing }, lowCostModel: profile.lowCostModel ? this.redact(profile.lowCostModel) : null, lowCostContextTokens: profile.lowCostContextTokens, lowCostPricing: profile.lowCostPricing ? { ...profile.lowCostPricing } : null, useLowCostModelForReadOnly: profile.useLowCostModelForReadOnly }))
    return { profiles, activeProfileId: this.selectedId(), archivistModel: this.redact(this.state.archivistModel), toolsmithModel: this.redact(this.state.toolsmithModel), childAnalysisModel: this.redact(this.state.childAnalysisModel), backupProfileId: this.state.backupProfileId, allowReadOnlyBackup: this.state.allowReadOnlyBackup }
  }
  private runtimeProfile(profile: Profile): ApiModelRuntimeProfile {
    if (profile.apiKey) this.knownSecrets.add(profile.apiKey)
    return { profileId: profile.id, baseUrl: profile.baseUrl, apiKey: profile.apiKey, model: profile.model, protocol: profile.protocol, contextTokens: profile.contextTokens, pricing: { ...profile.pricing } }
  }
  active(): ApiModelRuntimeConfiguration | null {
    const id = this.selectedId(), profile = id ? this.state.profiles.find(profile => profile.id === id) ?? (id === ENVIRONMENT_ID ? this.environment : null) : null
    if (!profile) return null
    const backup = this.state.backupProfileId ? this.state.profiles.find(item => item.id === this.state.backupProfileId) : null
    const primary = this.runtimeProfile(profile)
    const cheap = profile.lowCostModel
    const allowReadOnlyBackup = this.state.allowReadOnlyBackup && !!backup
    return { ...primary, lowCostModel: cheap, lowCostContextTokens: profile.lowCostContextTokens, lowCostPricing: cheap ? { ...(profile.lowCostPricing ?? pricing(undefined, 'lowCostPricing')) } : null, useLowCostModelForReadOnly: profile.useLowCostModelForReadOnly, backupProfile: allowReadOnlyBackup ? this.runtimeProfile(backup!) : null, allowReadOnlyBackup }
  }
  secrets(): string[] { return [...this.knownSecrets] }
  redact(value: string): string { for (const key of this.secrets().sort((a, b) => b.length - a.length)) value = value.split(key).join('[redacted]'); return value }
  private mutate(change: (state: State) => void | Promise<void>): Promise<ModelConfiguration> {
    const operation = this.pending.then(async () => {
      const state = structuredClone(this.state)
      await change(state)
      const stored: StoredState = { version: 1, profiles: state.profiles.map(({ apiKey: _, ...profile }) => profile), archivistModel: state.archivistModel, toolsmithModel: state.toolsmithModel, childAnalysisModel: state.childAnalysisModel, backupProfileId: state.backupProfileId, allowReadOnlyBackup: state.allowReadOnlyBackup, ...(state.activeProfileId === undefined ? {} : { activeProfileId: state.activeProfileId }) }
      const temporary = join(this.directory, `.model-config.${randomUUID()}.tmp`)
      try {
        const file = await open(temporary, 'wx', 0o600)
        try { await file.writeFile(JSON.stringify(stored)); await file.sync() } finally { await file.close() }
        await rename(temporary, join(this.directory, 'model-config.json'))
      } catch { throw new HttpError(503, 'Model configuration could not be saved; previous settings are unchanged') }
      finally { await rm(temporary, { force: true }).catch(() => {}) }
      this.state = state
      for (const profile of state.profiles) if (profile.apiKey) this.knownSecrets.add(profile.apiKey)
      return this.view()
    })
    this.pending = operation.catch(() => {})
    return operation
  }
  async configure(value: unknown): Promise<ModelConfiguration> {
    const body = object(value, ['activeProfileId', 'archivistModel', 'toolsmithModel', 'childAnalysisModel', 'backupProfileId', 'allowReadOnlyBackup'])
    return this.mutate(state => {
      if ('activeProfileId' in body) {
        if (body.activeProfileId !== null) { const id = text(body.activeProfileId, 'activeProfileId', 100); if (!state.profiles.some(profile => profile.id === id) && !(id === ENVIRONMENT_ID && this.environment)) throw new HttpError(400, 'Selected model profile was not found'); state.activeProfileId = id }
        else state.activeProfileId = null
      }
      for (const field of ['archivistModel', 'toolsmithModel'] as const) if (field in body) state[field] = text(body[field], field, 200, true)
      if ('childAnalysisModel' in body) state.childAnalysisModel = childAnalysisModel(body.childAnalysisModel)
      if ('backupProfileId' in body) {
        if (body.backupProfileId === null || body.backupProfileId === '') state.backupProfileId = null
        else {
          const id = text(body.backupProfileId, 'backupProfileId', 100)
          if (!state.profiles.some(profile => profile.id === id)) throw new HttpError(400, 'Selected backup profile was not found')
          state.backupProfileId = id
        }
      }
      if ('allowReadOnlyBackup' in body) state.allowReadOnlyBackup = boolean(body.allowReadOnlyBackup, 'allowReadOnlyBackup')
      const activeId = state.activeProfileId === undefined ? this.environment?.id ?? null : state.activeProfileId
      if (state.backupProfileId && state.backupProfileId === activeId) {
        if ('backupProfileId' in body) throw new HttpError(400, 'Backup profile must be different from the active profile')
        state.backupProfileId = null; state.allowReadOnlyBackup = false
      }
      if (state.allowReadOnlyBackup && !state.backupProfileId) throw new HttpError(400, 'Select a backup profile before authorizing read-only backup requests')
    })
  }
  async create(value: unknown): Promise<ModelConfiguration> {
    const body = object(value, ['name', 'baseUrl', 'model', 'protocol', 'apiKey', 'activate', 'contextTokens', 'pricing', 'lowCostModel', 'lowCostContextTokens', 'lowCostPricing', 'useLowCostModelForReadOnly'])
    return this.mutate(async state => {
      if (state.profiles.length >= 20) throw new HttpError(400, 'A maximum of 20 saved model profiles is supported')
      const key = 'apiKey' in body ? secret(body.apiKey) : ''
      const activate = boolean(body.activate, 'activate')
      if (activate && !key) throw new HttpError(400, 'An apiKey is required to save and activate a connection')
      const cheapModel = lowCostModel(body.lowCostModel)
      const useCheap = boolean(body.useLowCostModelForReadOnly, 'useLowCostModelForReadOnly')
      if (useCheap && !cheapModel) throw new HttpError(400, 'A low-cost model ID is required before enabling read-only routing')
      const profile: Profile = { id: randomUUID(), name: text(body.name, 'name', 100), baseUrl: baseUrl(body.baseUrl), model: text(body.model, 'model', 200), protocol: apiProtocol(body.protocol), contextTokens: contextTokens(body.contextTokens), pricing: pricing(body.pricing, 'pricing'), lowCostModel: cheapModel, lowCostContextTokens: lowCostContextTokens(body.lowCostContextTokens), lowCostPricing: lowCostPricing(body.lowCostPricing, cheapModel), useLowCostModelForReadOnly: useCheap, apiKey: key, protectedApiKey: '' }
      if (key) { this.knownSecrets.add(key); try { profile.protectedApiKey = await this.protector.protect(key) } catch { throw new HttpError(503, 'API key could not be protected for this operating-system user') } }
      state.profiles.push(profile)
      if (activate) state.activeProfileId = profile.id
    })
  }
  async update(id: string, value: unknown): Promise<ModelConfiguration> {
    if (id === ENVIRONMENT_ID) throw new HttpError(400, 'The environment profile is read-only')
    const body = object(value, ['name', 'baseUrl', 'model', 'protocol', 'apiKey', 'clearApiKey', 'contextTokens', 'pricing', 'lowCostModel', 'lowCostContextTokens', 'lowCostPricing', 'useLowCostModelForReadOnly'])
    return this.mutate(async state => {
      const profile = state.profiles.find(profile => profile.id === id) ?? missingProfile()
      if ('clearApiKey' in body && typeof body.clearApiKey !== 'boolean') throw new HttpError(400, 'clearApiKey must be a boolean')
      const key = 'apiKey' in body ? secret(body.apiKey) : ''
      if (body.clearApiKey && key) throw new HttpError(400, 'Choose either a replacement API key or explicit clearing')
      const nextBase = 'baseUrl' in body ? baseUrl(body.baseUrl) : profile.baseUrl
      if (profile.apiKey && !sameOrigin(profile.baseUrl, nextBase) && !key && !body.clearApiKey) throw new HttpError(400, 'Provider origin changed; re-enter the API key or explicitly clear it before saving')
      if ('name' in body) profile.name = text(body.name, 'name', 100)
      if ('model' in body) profile.model = text(body.model, 'model', 200)
      if ('protocol' in body) profile.protocol = apiProtocol(body.protocol)
      if ('contextTokens' in body) profile.contextTokens = contextTokens(body.contextTokens)
      if ('pricing' in body) profile.pricing = pricing(body.pricing, 'pricing')
      if ('lowCostModel' in body) profile.lowCostModel = lowCostModel(body.lowCostModel)
      if ('lowCostContextTokens' in body) profile.lowCostContextTokens = lowCostContextTokens(body.lowCostContextTokens)
      if ('lowCostPricing' in body || 'lowCostModel' in body) profile.lowCostPricing = lowCostPricing(body.lowCostPricing ?? null, profile.lowCostModel)
      if ('useLowCostModelForReadOnly' in body) profile.useLowCostModelForReadOnly = boolean(body.useLowCostModelForReadOnly, 'useLowCostModelForReadOnly')
      if (profile.useLowCostModelForReadOnly && !profile.lowCostModel) throw new HttpError(400, 'A low-cost model ID is required before enabling read-only routing')
      profile.baseUrl = nextBase
      if (body.clearApiKey) { profile.apiKey = ''; profile.protectedApiKey = '' }
      else if (key) { this.knownSecrets.add(key); try { profile.protectedApiKey = await this.protector.protect(key) } catch { throw new HttpError(503, 'API key could not be protected for this operating-system user') }; profile.apiKey = key }
    })
  }
  async remove(id: string): Promise<ModelConfiguration> {
    if (id === ENVIRONMENT_ID) throw new HttpError(400, 'The environment profile is read-only')
    return this.mutate(state => { const index = state.profiles.findIndex(profile => profile.id === id); if (index < 0) missingProfile(); state.profiles.splice(index, 1); if (state.activeProfileId === id) state.activeProfileId = null; if (state.backupProfileId === id) { state.backupProfileId = null; state.allowReadOnlyBackup = false } })
  }
  async probe(value: unknown): Promise<ModelProbeResult> {
    const body = object(value, ['profileId', 'baseUrl', 'apiKey'])
    const profile = 'profileId' in body ? this.profile(text(body.profileId, 'profileId', 100)) : null
    const target = 'baseUrl' in body ? baseUrl(body.baseUrl) : profile?.baseUrl || baseUrl(undefined)
    const replacement = 'apiKey' in body ? secret(body.apiKey) : ''
    const failed = (message: string): ModelProbeResult => ({ ok: false, models: [], message: `${message} You can enter a model ID manually.` })
    if (profile?.apiKey && !replacement && !sameOrigin(profile.baseUrl, target)) return failed('Provider origin changed; re-enter the API key to discover models.')
    const key = replacement || profile?.apiKey || ''
    if (key) this.knownSecrets.add(key)
    const signal = AbortSignal.timeout(10000)
    try {
      const response = await fetch(target + '/models', { method: 'GET', redirect: 'error', headers: { Accept: 'application/json', ...(key ? { Authorization: `Bearer ${key}` } : {}) }, signal })
      if (!response.ok) { await response.body?.cancel(); return failed(`Model discovery is unavailable (HTTP ${response.status}).`) }
      const length = response.headers.get('content-length')
      if (length && Number(length) > MAX_FILE_BYTES) { await response.body?.cancel(); return failed('Model discovery response exceeds its size limit.') }
      if (!response.body) return failed('Model discovery returned no response body.')
      const reader = response.body.getReader(), chunks: Uint8Array[] = []
      let size = 0
      try { while (true) { const result = await reader.read(); if (result.done) break; size += result.value.byteLength; if (size > MAX_FILE_BYTES) { await reader.cancel(); return failed('Model discovery response exceeds its size limit.') }; chunks.push(result.value) } }
      finally { reader.releaseLock() }
      const result: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
      if (!result || typeof result !== 'object' || !Array.isArray((result as { data?: unknown }).data)) return failed('This provider does not support compatible model discovery.')
      const models: string[] = []
      for (const value of (result as { data: unknown[] }).data) {
        if (!value || typeof value !== 'object') continue
        const id = (value as { id?: unknown }).id
        if (typeof id !== 'string' || !id.trim() || id.length > 200 || /[\u0000-\u001f\u007f]/.test(id)) continue
        const clean = this.redact(id.trim())
        if (!models.includes(clean)) models.push(clean)
        if (models.length >= 1000) break
      }
      return { ok: true, models, message: models.length ? 'Model discovery completed. You can also enter a model ID manually.' : 'No models were returned. You can enter a model ID manually.' }
    } catch { return failed(signal.aborted ? 'Model discovery timed out after 10 seconds.' : 'Model discovery failed or is unsupported by this provider.') }
  }
  async checkGeneration(value: unknown): Promise<ModelGenerationCheckResult> {
    const body = object(value, ['profileId'])
    const id = text(body.profileId, 'profileId', 100)
    const activeId = this.selectedId()
    if (!activeId || activeId !== id) throw new HttpError(409, 'Only the active saved or environment model connection can be checked')
    const profile = this.profile(id)
    if (!profile.baseUrl || !profile.apiKey || !profile.model) return { ok: false, message: '当前活动连接尚未配置完整，无法进行生成验证。' }
    return this.runGenerationCheck(this.runtimeProfile(profile), 'A generation check is already in progress; wait for its result before checking again')
  }
  async testConnection(value: unknown): Promise<ModelGenerationCheckResult> {
    const body = object(value, ['baseUrl', 'protocol', 'model', 'apiKey', 'profileId'])
    if (!Object.hasOwn(body, 'protocol') || body.protocol === undefined) throw new HttpError(400, '请选择 API 协议。')
    const targetBaseUrl = baseUrl(body.baseUrl)
    const protocol = apiProtocol(body.protocol)
    const model = text(body.model, 'model', 200)
    const profileId = Object.hasOwn(body, 'profileId') ? text(body.profileId, 'profileId', 100) : null
    const hasApiKey = Object.hasOwn(body, 'apiKey')
    let apiKey = hasApiKey ? secret(body.apiKey) : ''
    const saved = profileId ? this.state.profiles.find(profile => profile.id === profileId) ?? missingProfile() : null
    if (saved && !hasApiKey) {
      if (saved.apiKey && !sameOrigin(saved.baseUrl, targetBaseUrl)) {
        return { ok: false, message: '服务地址已变更，请重新输入 API Key 后再测试。' }
      }
      apiKey = saved.apiKey
    }
    if (!apiKey) return { ok: false, message: '请填写 API 密钥后再测试。' }
    const transient: ApiModelRuntimeProfile = {
      profileId: profileId ?? 'draft', baseUrl: targetBaseUrl, apiKey, model, protocol,
      contextTokens: DEFAULT_CONTEXT_TOKENS, pricing: pricing(undefined, 'pricing'),
    }
    return this.runGenerationCheck(transient, '已有生成测试正在进行，请等待完成后重试。')
  }
  private async runGenerationCheck(profile: ApiModelRuntimeProfile, pendingMessage: string): Promise<ModelGenerationCheckResult> {
    if (this.generationCheckPending) throw new HttpError(409, pendingMessage)
    this.generationCheckPending = true
    try { return await checkModelGeneration(profile) }
    finally { this.generationCheckPending = false }
  }
}
