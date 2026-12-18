import { GENERATION_CHECK_TIMEOUT_MS, type ApiModelRuntimeProfile, type ApiProtocol, type ModelGenerationCheckResult } from '../shared/model-config.js'

const GENERATION_CHECK_REQUEST_BYTES = 16 * 1024
const GENERATION_CHECK_RESPONSE_BYTES = 256 * 1024
const GENERATION_CHECK_OUTPUT_CHARS = 1024
const GENERATION_CHECK_MAX_OUTPUT_TOKENS = 128
const GENERATION_CHECK_MARKER = 'OMNIS_GENERATION_CHECK_OK'
const GENERATION_CHECK_CHALLENGE = 'Reply with exactly: OMNIS_GENERATION_CHECK_OK'

function endpoint(profile: ApiModelRuntimeProfile): string {
  return profile.baseUrl.replace(/\/+$/, '') + (profile.protocol === 'responses' ? '/responses' : '/chat/completions')
}

function payload(profile: ApiModelRuntimeProfile): Record<string, unknown> {
  if (profile.protocol === 'responses') {
    return {
      model: profile.model,
      instructions: 'Return only the requested short verification marker. Do not use tools or external context.',
      input: [{ role: 'user', content: GENERATION_CHECK_CHALLENGE }],
      stream: true,
      store: false,
      max_output_tokens: GENERATION_CHECK_MAX_OUTPUT_TOKENS,
    }
  }
  return {
    model: profile.model,
    messages: [{ role: 'user', content: GENERATION_CHECK_CHALLENGE }],
    stream: false,
    max_tokens: GENERATION_CHECK_MAX_OUTPUT_TOKENS,
  }
}

async function readChunk(reader: ReadableStreamDefaultReader<Uint8Array>, signal: AbortSignal): Promise<ReadableStreamReadResult<Uint8Array>> {
  if (signal.aborted) throw new Error('generation check timeout')
  return new Promise((resolve, reject) => {
    const abort = () => { void reader.cancel().catch(() => {}); reject(new Error('generation check timeout')) }
    signal.addEventListener('abort', abort, { once: true })
    reader.read().then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
  })
}

async function boundedBody(response: Response, signal: AbortSignal): Promise<string> {
  const length = response.headers.get('content-length')
  if (length && Number.isFinite(Number(length)) && Number(length) > GENERATION_CHECK_RESPONSE_BYTES) {
    await response.body?.cancel()
    throw new Error('response size limit exceeded')
  }
  if (!response.body) return ''
  const reader = response.body.getReader(), chunks: Uint8Array[] = []
  let size = 0
  try {
    while (true) {
      const next = await readChunk(reader, signal)
      if (next.done) break
      size += next.value.byteLength
      if (size > GENERATION_CHECK_RESPONSE_BYTES) {
        await reader.cancel()
        throw new Error('response size limit exceeded')
      }
      chunks.push(next.value)
    }
  } finally { reader.releaseLock() }
  return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}
function matchesChallenge(value: unknown): boolean {
  return typeof value === 'string' && value.length <= GENERATION_CHECK_OUTPUT_CHARS && value.trim() === GENERATION_CHECK_MARKER
}
function responsesText(value: unknown): string | null {
  const response = record(value)
  if (!response || response.status !== 'completed' || response.error) return null
  if (!Array.isArray(response.output)) return typeof response.output_text === 'string' ? response.output_text : null
  let text = ''
  for (const value of response.output) {
    const item = record(value)
    if (!item) return null
    if (item.type === 'reasoning') continue
    if (item.type !== 'message' || (item.role !== undefined && item.role !== 'assistant') || !Array.isArray(item.content)) return null
    for (const value of item.content) {
      const part = record(value)
      if (!part || part.type !== 'output_text' || typeof part.text !== 'string') return null
      text += part.text
      if (text.length > GENERATION_CHECK_OUTPUT_CHARS) return null
    }
  }
  return text
}
function chatText(value: unknown): string | null {
  const response = record(value), choices = response?.choices
  if (response?.error || !Array.isArray(choices) || choices.length !== 1) return null
  const choice = record(choices[0]), message = record(choice?.message)
  if (!choice || !message || choice.finish_reason !== 'stop' || (message.role !== undefined && message.role !== 'assistant') || message.function_call || message.refusal) return null
  if (message.tool_calls !== undefined && (!Array.isArray(message.tool_calls) || message.tool_calls.length > 0)) return null
  return typeof message.content === 'string' ? message.content : null
}

function hasResponsesSseOutput(body: string): boolean {
  let completed = false, delta = ''
  for (const block of body.split(/\r?\n\r?\n/)) {
    const lines = block.split(/\r?\n/), data = lines.filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')
    if (!data || data === '[DONE]') continue
    let event: Record<string, unknown> | null
    try { event = record(JSON.parse(data)) } catch { return false }
    if (!event) return false
    const name = typeof event.type === 'string' ? event.type : lines.find(line => line.startsWith('event:'))?.slice(6).trim()
    if (event.error || ['error', 'response.failed', 'response.incomplete'].includes(name ?? '') || name?.startsWith('response.function_call_arguments.')) return false
    if (name === 'response.output_item.added' || name === 'response.output_item.done') {
      const item = record(event.item)
      if (!item || !['message', 'reasoning'].includes(String(item.type))) return false
    }
    if (name === 'response.output_text.delta') {
      if (typeof event.delta !== 'string') return false
      delta += event.delta
      if (delta.length > GENERATION_CHECK_OUTPUT_CHARS) return false
    }
    if (name === 'response.completed') {
      if (completed || !matchesChallenge(responsesText(event.response))) return false
      completed = true
    }
  }
  return completed && (!delta || matchesChallenge(delta))
}

function hasGenerationOutput(body: string, protocol: ApiProtocol): boolean {
  try {
    const decoded: unknown = JSON.parse(body)
    return matchesChallenge(protocol === 'responses' ? responsesText(decoded) : chatText(decoded))
  } catch { return protocol === 'responses' && hasResponsesSseOutput(body) }
}

/** Execute the single fixed, tool-free request used by the settings UI. */
export async function checkModelGeneration(profile: ApiModelRuntimeProfile): Promise<ModelGenerationCheckResult> {
  const body = JSON.stringify(payload(profile))
  if (Buffer.byteLength(body, 'utf8') > GENERATION_CHECK_REQUEST_BYTES) return { ok: false, message: '生成验证请求超过大小限制。' }
  const controller = new AbortController()
  let stream: ReadableStream<Uint8Array> | null = null
  const timeout = setTimeout(() => { controller.abort(); void stream?.cancel().catch(() => {}) }, GENERATION_CHECK_TIMEOUT_MS)
  try {
    const response = await fetch(endpoint(profile), {
      method: 'POST', redirect: 'error', signal: controller.signal,
      headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: `Bearer ${profile.apiKey}` },
      body,
    })
    if (!response.ok) {
      await response.body?.cancel()
      const hint = response.status === 401 ? 'API 密钥鉴权失败，请检查密钥'
        : response.status === 403 ? '无权访问此模型，请检查模型权限'
        : response.status === 429 ? '请求受限，请检查服务额度或稍后再试'
        : '请检查服务地址、协议和模型 ID'
      return { ok: false, message: `生成验证失败（HTTP ${response.status}）：${hint}。` }
    }
    stream = response.body
    const responseBody = await boundedBody(response, controller.signal)
    if (!hasGenerationOutput(responseBody, profile.protocol)) return { ok: false, message: '生成验证未返回完整挑战结果、包含意外调用或超过输出上限。' }
    return { ok: true, message: '生成验证成功；此请求可能产生模型费用。' }
  } catch (error) {
    if (controller.signal.aborted) return { ok: false, message: `生成验证超时，${GENERATION_CHECK_TIMEOUT_MS / 1000} 秒内未收到完整回复。可以稍后再试。` }
    if (error instanceof Error && /size limit|output limit/i.test(error.message)) return { ok: false, message: '生成验证响应超过大小限制。' }
    return { ok: false, message: '生成验证失败或服务不支持该协议。' }
  } finally { clearTimeout(timeout) }
}
