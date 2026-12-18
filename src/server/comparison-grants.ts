import { createHash, randomUUID } from 'node:crypto'
import type { Capability, JsonValue } from '../shared/evolution.js'
import { estimateModelCostUsd, type ApiModelRuntimeProfile } from '../shared/model-config.js'
import type { Usage } from '../shared/types.js'
import { readCompletion, readResponses } from './completion.js'
import { HttpError, unknownUsage } from './errors.js'
import type { DirectComparisonContext, DirectComparisonResult } from './evolution/service.js'

type Candidate = Pick<Capability, 'id' | 'workspaceId' | 'version' | 'hash' | 'replacesId' | 'kind' | 'status'>
interface Grant {
  id: string; workspaceId: string; version: number; hash: string; connection: string; expires: number
  round?: string; samples: Set<string>
}
interface Receipt {
  comparisonId: string; sampleId: string; capabilityId: string; version: number; workspaceId: string
  status: 'completed' | 'failed'; at: string; model: string; durationMs: number; usage: Usage
}
const identity = (p: ApiModelRuntimeProfile) => createHash('sha256').update(JSON.stringify([p.profileId, p.baseUrl, p.protocol, p.model, p.apiKey, p.contextTokens, p.pricing])).digest('hex')
const tokens = (n: unknown) => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : null
const invalid = () => new HttpError(409, '本次对照授权已失效或已使用，请核对候选版本和当前模型。')

/** One human confirmation, one comparison, at most three attempts. Nothing survives a restart. */
export class ComparisonGrants {
  private readonly grants = new Map<string, Grant>()
  constructor(private readonly active: () => ApiModelRuntimeProfile | null, private readonly candidate: (id: string) => Candidate,
    private readonly record: (receipt: Receipt) => void, private readonly send: typeof fetch = fetch) {}

  authorize(body: Record<string, unknown>) {
    if (body.confirmed !== true || body.maxSamples !== 3 || typeof body.capabilityId !== 'string' || !body.capabilityId || !Number.isSafeInteger(body.version)) throw new HttpError(400, '请确认本轮向当前模型发送最多 3 个样例。')
    const profile = this.active(), candidate = this.candidate(body.capabilityId)
    if (!profile || !profile.apiKey || !profile.model || body.model !== profile.model || body.profileId !== profile.profileId || body.baseUrl !== profile.baseUrl || body.hash !== candidate.hash || candidate.id !== body.capabilityId || candidate.status !== 'draft' || candidate.kind !== 'tool' || !candidate.replacesId || candidate.version !== body.version) throw invalid()
    const now = Date.now(), expires = now + 5 * 60_000
    for (const [key, grant] of this.grants) if (grant.expires <= now) this.grants.delete(key)
    if (this.grants.size >= 100) throw new HttpError(429, '待处理的对照过多，请稍后再试。')
    const authorizationId = randomUUID()
    this.grants.set(authorizationId, { id: candidate.id, workspaceId: candidate.workspaceId, version: candidate.version, hash: candidate.hash, connection: identity(profile), expires, samples: new Set() })
    return { authorizationId, model: profile.model, maxSamples: 3, expiresAt: new Date(expires).toISOString() }
  }

  async execute(input: JsonValue, context: DirectComparisonContext): Promise<DirectComparisonResult> {
    const { comparisonId, sampleId, capabilityId, version, workspaceId, authorizationId } = context
    const grant = this.grants.get(authorizationId)
    if (!grant || grant.id !== capabilityId || grant.workspaceId !== workspaceId || grant.version !== version || !comparisonId || !sampleId || (grant.round && grant.round !== comparisonId) || grant.samples.size >= 3 || grant.samples.has(sampleId)) throw invalid()
    const current = () => {
      const profile = this.active(), c = this.candidate(capabilityId)
      if (grant.expires <= Date.now() || !profile || identity(profile) !== grant.connection || c.id !== capabilityId || c.status !== 'draft' || c.version !== version || c.workspaceId !== workspaceId || c.hash !== grant.hash || !c.replacesId) throw invalid()
      return profile
    }
    const profile = current(), responses = profile.protocol === 'responses'
    const signal = AbortSignal.any([context.signal, AbortSignal.timeout(30_000)])
    signal.throwIfAborted()
    grant.round = comparisonId
    grant.samples.add(sampleId)
    const start = performance.now(), usage: Usage = unknownUsage()
    let model = 'unknown', success = false
    try {
      const question = JSON.stringify({ task: context.taskDescription, input })
      const instructions = 'Complete the task for the supplied JSON input. Return only a single JSON value without Markdown.'
      const body = responses
        ? { model: profile.model, instructions, input: question, stream: true, store: false, max_output_tokens: 2048 }
        : { model: profile.model, messages: [{ role: 'system', content: instructions }, { role: 'user', content: question }], stream: false, max_tokens: 2048 }
      const url = profile.baseUrl.replace(/\/+$/, '') + (responses ? '/responses' : '/chat/completions')
      const response = await this.send(url, { signal, method: 'POST', redirect: 'error', headers: { Authorization: 'Bearer ' + profile.apiKey, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
      const { json } = await (responses ? readResponses : readCompletion)(response, 1_048_576)
      if (!response.ok || json?.error) throw new HttpError(502, '模型对照请求未成功，已停止该样例。')
      const observed = typeof json?.model === 'string' && /^[^\x00-\x1f]{1,200}$/.test(json.model) ? json.model.trim() : ''
      if (observed && !observed.includes(profile.apiKey)) model = observed
      usage.inputTokens = tokens(json?.usage?.prompt_tokens)
      usage.outputTokens = tokens(json?.usage?.completion_tokens)
      usage.cachedTokens = tokens(json?.usage?.prompt_tokens_details?.cached_tokens)
      usage.costUsd = estimateModelCostUsd(usage, profile.pricing)
      const choice = json?.choices?.[0]
      if (choice?.message?.tool_calls?.length || choice?.message?.refusal || (choice?.finish_reason && choice.finish_reason !== 'stop') || typeof choice?.message?.content !== 'string') throw new HttpError(422, '模型未返回完整的对照结果。')
      const output: JsonValue = JSON.parse(choice.message.content)
      signal.throwIfAborted()
      current()
      success = true
      return { output, engineId: 'openai', model, modelProvenance: model === 'unknown' ? 'unknown' : 'observed', durationMs: Math.round(performance.now() - start), usage }
    } catch (error) {
      if (error instanceof HttpError) throw error
      throw new HttpError(502, signal.aborted ? '本次样例对照超时或已取消。' : '模型对照失败，请检查连接和返回格式。')
    } finally {
      this.record({ comparisonId, sampleId, capabilityId, version, workspaceId, at: new Date().toISOString(), status: success ? 'completed' : 'failed', model, durationMs: Math.round(performance.now() - start), usage })
    }
  }
}
