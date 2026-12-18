import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createEngines, type ExecutionRequest } from '../src/server/engines.js'
import { listenHttp } from '../src/server/http-port.js'
import { classifyUpstreamError, isContextFailure, sanitizeDiagnostic, withTransientRecovery } from '../src/server/recovery.js'

test('recovery retries bounded transient failures before any output or tool side effect', async () => {
  let attempts = 0
  const result = await withTransientRecovery(() => {
    attempts++
    if (attempts < 3) throw Object.assign(new Error('HTTP 503 temporary upstream outage'), { status: 503 })
    return 'ok'
  }, { maxRetries: 2 })
  assert.equal(result, 'ok')
  assert.equal(attempts, 3)
})

test('recovery never retries after output or tools have started', async () => {
  let attempts = 0
  await assert.rejects(withTransientRecovery(() => {
    attempts++
    throw Object.assign(new Error('HTTP 503 temporary upstream outage'), { status: 503 })
  }, { maxRetries: 2, hasOutput: () => true }), /503/)
  assert.equal(attempts, 1)
})

test('recovery identifies context failures and sanitizes provider diagnostics', () => {
  const error = Object.assign(new Error('context window exceeded for sk-secret-token\nprovider detail'), { status: 400 })
  assert.equal(isContextFailure(error), true)
  assert.equal(classifyUpstreamError(error), 'context')
  assert.doesNotMatch(sanitizeDiagnostic(error, ['sk-secret-token']), /sk-secret-token/)
  assert.doesNotMatch(sanitizeDiagnostic(error, ['sk-secret-token']), /\n/)
})

const fixtureRequest = (overrides: Partial<ExecutionRequest> = {}): ExecutionRequest => ({
  workspace: { id: 'fixture', name: 'fixture', path: process.cwd(), isGit: false, createdAt: '' },
  prompt: 'Review the current request.', context: [], memory: '', signal: new AbortController().signal, timeoutMs: 5000, codexModel: '', ...overrides,
})
async function provider(handle: (body: any, response: ServerResponse) => void) {
  const requests: any[] = []
  const server = createServer(async (incoming, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of incoming) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')); requests.push(body); handle(body, response)
  })
  await listenHttp(server, 0, '127.0.0.1')
  const config = { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, apiKey: 'dummy-recovery-key', model: 'fixture-model', contextTokens: 4096 }
  const engine = (await createEngines({ apiConfig: () => config })).get('openai')!
  return { engine, config, requests, async close() { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) } }
}
function answer(response: ServerResponse, content = 'Recovered result') {
  response.writeHead(200, { 'content-type': 'application/json' })
  response.end(JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }], usage: { prompt_tokens: 20, completion_tokens: 4 } }))
}

test('API recovery downsizes context once on an upstream context rejection and reserves output tokens', async () => {
  let attempts = 0
  const f = await provider((_body, response) => {
    if (++attempts === 1) { response.writeHead(400, { 'content-type': 'application/json' }); response.end('{"error":{"code":"context_length_exceeded","message":"maximum context window exceeded"}}') }
    else answer(response)
  })
  try {
    const context = Array.from({ length: 14 }, (_, index) => ({ id: String(index), sessionId: 's', turnId: String(index), role: 'user' as const, content: `source ${index} `.repeat(120), createdAt: '' }))
    const result = await f.engine.execute(fixtureRequest({ context }))
    assert.equal(result.content, 'Recovered result')
    assert.equal(f.requests.length, 2)
    assert.ok(JSON.stringify(f.requests[1]).length < JSON.stringify(f.requests[0]).length)
    assert.ok(f.requests[0].max_tokens > 0)
  } finally { await f.close() }
})

test('API recovery retries transient HTTP responses but does not replay a tool after a later failure', async () => {
  let attempts = 0, tools = 0
  const f = await provider((_body, response) => {
    attempts++
    if (attempts === 1) { response.writeHead(503, { 'content-type': 'application/json' }); response.end('{"error":{"message":"temporary outage"}}') }
    else if (attempts === 2) { response.writeHead(200, { 'content-type': 'application/json' }); response.end('{"choices":[{"message":{"tool_calls":[{"id":"tool-1","type":"function","function":{"name":"capability_search","arguments":"{\\"query\\":\\"fixture\\"}"}}]},"finish_reason":"tool_calls"}],"usage":{"prompt_tokens":17,"completion_tokens":3}}') }
    else { response.writeHead(503, { 'content-type': 'application/json' }); response.end('{"error":{"message":"temporary later outage"}}') }
  })
  try {
    await assert.rejects(f.engine.execute(fixtureRequest({ capabilities: { catalog: '', async call() { tools++; return { found: true } } } })), (error: any) => {
      assert.match(error.message, /503/)
      assert.deepEqual(error.usage, { inputTokens: 17, outputTokens: 3, cachedTokens: null, costUsd: null })
      return true
    })
    assert.equal(attempts, 3)
    assert.equal(tools, 1)
  } finally { await f.close() }
})

test('API recovery rejects stream failures after a text delta without any automatic replay', async () => {
  const f = await provider((_body, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end('data: {"choices":[{"index":0,"delta":{"content":"partial"}}]}\n\ndata: {"error":{"code":"server_error","message":"temporary outage"}}\n\n')
  })
  try {
    const deltas: string[] = []
    await assert.rejects(f.engine.execute(fixtureRequest({ onDelta: text => deltas.push(text) })), /stream error/i)
    assert.deepEqual(deltas, ['partial'])
    assert.equal(f.requests.length, 1)
  } finally { await f.close() }
})

test('image parts map to the compatible chat payload without embedding binary data in the prompt', async () => {
  const f = await provider((body, response) => {
    assert.deepEqual(body.messages.at(-1).content, [
      { type: 'text', text: 'Review the current request.' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
    ])
    answer(response)
  })
  try {
    const engine = (await createEngines({ apiConfig: () => ({ ...f.config, contextTokens: 8192 }) })).get('openai')!
    const result = await engine.execute(fixtureRequest({ images: [{ name: 'diagram.png', mimeType: 'image/png', data: 'iVBORw0KGgo=' }] }))
    assert.equal(result.content, 'Recovered result')
  } finally { await f.close() }
})

test('explicit read-only backup uses the alternate profile only after a safe transient failure', async () => {
  let primary = 0, backup = 0
  const f = await provider((body, response) => {
    if (body.model === 'primary-model') {
      primary++
      response.writeHead(503, { 'content-type': 'application/json' }); response.end('{"error":{"message":"temporary outage"}}')
    } else { backup++; answer(response, 'Backup response') }
  })
  try {
    const adapter = (await createEngines({ apiConfig: () => ({
      ...f.config, model: 'primary-model',
      profileId: 'primary', protocol: 'chat-completions' as const, pricing: { inputUsdPerMillionTokens: 1, outputUsdPerMillionTokens: 2 }, lowCostModel: null, lowCostPricing: null, useLowCostModelForReadOnly: false,
      backupProfile: { profileId: 'backup', baseUrl: f.config.baseUrl, apiKey: f.config.apiKey, model: 'backup-model', protocol: 'chat-completions' as const, contextTokens: 3072, pricing: { inputUsdPerMillionTokens: 3, outputUsdPerMillionTokens: 4 } }, allowReadOnlyBackup: true,
    }) })).get('openai')!
    const result = await adapter.execute(fixtureRequest({ readOnly: true }))
    assert.equal(result.content, 'Backup response')
    assert.equal(primary, 3)
    assert.equal(backup, 1)
    assert.equal(result.usage.costUsd, 0.000076)
  } finally { await f.close() }
})

test('backup never sends a rejected credential request to another provider', async () => {
  let backup = 0
  const f = await provider((body, response) => {
    if (body.model === 'backup-model') { backup++; answer(response) }
    else { response.writeHead(401, { 'content-type': 'application/json' }); response.end('{"error":{"message":"invalid credentials"}}') }
  })
  try {
    const adapter = (await createEngines({ apiConfig: () => ({ ...f.config,
      backupProfile: { profileId: 'backup', baseUrl: f.config.baseUrl, apiKey: f.config.apiKey, model: 'backup-model', protocol: 'chat-completions' as const, contextTokens: 3072, pricing: { inputUsdPerMillionTokens: null, outputUsdPerMillionTokens: null } }, allowReadOnlyBackup: true,
    }) })).get('openai')!
    await assert.rejects(adapter.execute(fixtureRequest({ readOnly: true })), /401/)
    assert.equal(backup, 0)
    assert.equal(f.requests.length, 1)
  } finally { await f.close() }
})

test('a configured backup profile stays unused until read-only backup is explicitly authorized', async () => {
  let primary = 0, backup = 0
  const f = await provider((body, response) => {
    if (body.model === 'backup-model') { backup++; answer(response) }
    else { primary++; response.writeHead(503, { 'content-type': 'application/json' }); response.end('{"error":{"message":"temporary outage"}}') }
  })
  try {
    const adapter = (await createEngines({ apiConfig: () => ({ ...f.config,
      backupProfile: { profileId: 'backup', baseUrl: f.config.baseUrl, apiKey: f.config.apiKey, model: 'backup-model', protocol: 'chat-completions' as const, contextTokens: 3072, pricing: { inputUsdPerMillionTokens: null, outputUsdPerMillionTokens: null } },
      allowReadOnlyBackup: false,
    }) })).get('openai')!
    await assert.rejects(adapter.execute(fixtureRequest({ readOnly: true })), /503/)
    assert.equal(primary, 3)
    assert.equal(backup, 0)
  } finally { await f.close() }
})

test('a structured temporary error before output is retried within the same bound', async () => {
  let attempts = 0
  const f = await provider((_body, response) => {
    if (++attempts < 3) { response.writeHead(200, { 'content-type': 'application/json' }); response.end('{"error":{"code":"server_error","message":"provider unavailable"}}') }
    else answer(response)
  })
  try {
    assert.equal((await f.engine.execute(fixtureRequest())).content, 'Recovered result')
    assert.equal(attempts, 3)
  } finally { await f.close() }
})

test('a second upstream context rejection stops after the one downsized attempt', async () => {
  const f = await provider((_body, response) => {
    response.writeHead(400, { 'content-type': 'application/json' }); response.end('{"error":{"code":"context_length_exceeded","message":"maximum context window exceeded"}}')
  })
  try {
    await assert.rejects(f.engine.execute(fixtureRequest()), /400/)
    assert.equal(f.requests.length, 2)
  } finally { await f.close() }
})

test('a continued failed request remains whole after API context downsizing', async () => {
  let attempts = 0
  const failedPrompt = `Export the audit with the original formatting. ${'keep-important-row '.repeat(25)}`
  const f = await provider((_body, response) => {
    if (++attempts === 1) { response.writeHead(400, { 'content-type': 'application/json' }); response.end('{"error":{"code":"context_length_exceeded","message":"maximum context window exceeded"}}') }
    else answer(response)
  })
  try {
    const result = await f.engine.execute({ ...fixtureRequest({ prompt: 'Continue.' }), latestFailedRequest: { prompt: failedPrompt, diagnostic: 'HTTP 503 temporary outage' } })
    assert.equal(result.content, 'Recovered result')
    assert.equal(attempts, 2)
    for (const body of f.requests) assert.ok(body.messages.map((message: any) => message.content).join('\n').includes(failedPrompt))
  } finally { await f.close() }
})

test('primary and backup attempts share one total deadline', async () => {
  let backup = 0
  const f = await provider((body, response) => {
    if (body.model === 'backup-model') { backup++; setTimeout(() => answer(response), 150) }
    else setTimeout(() => { response.writeHead(503, { 'content-type': 'application/json' }); response.end('{"error":{"message":"temporary outage"}}') }, 10)
  })
  try {
    const adapter = (await createEngines({ apiConfig: () => ({ ...f.config,
      backupProfile: { profileId: 'backup', baseUrl: f.config.baseUrl, apiKey: f.config.apiKey, model: 'backup-model', protocol: 'chat-completions' as const, contextTokens: 3072, pricing: { inputUsdPerMillionTokens: null, outputUsdPerMillionTokens: null } }, allowReadOnlyBackup: true,
    }) })).get('openai')!
    await assert.rejects(adapter.execute(fixtureRequest({ readOnly: true, timeoutMs: 420 })), /timeout|deadline|aborted/i)
    assert.equal(backup, 1)
  } finally { await f.close() }
})

test('low-cost model routing is opt-in, applies only to read-only requests and preserves unknown pricing', async () => {
  const f = await provider((_body, response) => answer(response))
  try {
    const adapter = (await createEngines({ apiConfig: () => ({ ...f.config,
      pricing: { inputUsdPerMillionTokens: 4, outputUsdPerMillionTokens: 8 }, lowCostModel: 'cheap-model', lowCostContextTokens: 2048,
      lowCostPricing: { inputUsdPerMillionTokens: null, outputUsdPerMillionTokens: null }, useLowCostModelForReadOnly: true,
    }) })).get('openai')!
    const cheap = await adapter.execute(fixtureRequest({ readOnly: true }))
    const ordinary = await adapter.execute(fixtureRequest())
    const override = await adapter.execute(fixtureRequest({ readOnly: true, apiModel: 'explicit-model' }))
    assert.deepEqual(f.requests.map(body => body.model), ['cheap-model', 'fixture-model', 'explicit-model'])
    assert.equal(cheap.usage.costUsd, null)
    assert.equal(ordinary.usage.costUsd, 0.000112)
    assert.equal(override.usage.costUsd, null)
  } finally { await f.close() }
})

test('workflow model preference selects low-cost only when the active profile explicitly enables it', async () => {
  const f = await provider((_body, response) => answer(response))
  try {
    const enabled = (await createEngines({ apiConfig: () => ({ ...f.config,
      model: 'primary-model', lowCostModel: 'cheap-model', lowCostContextTokens: 2048,
      lowCostPricing: { inputUsdPerMillionTokens: 2, outputUsdPerMillionTokens: 3 }, useLowCostModelForReadOnly: true,
    }) })).get('openai')!
    const disabled = (await createEngines({ apiConfig: () => ({ ...f.config,
      model: 'primary-model', lowCostModel: 'configured-but-disabled', useLowCostModelForReadOnly: false,
    }) })).get('openai')!
    const routes: any[] = []
    const requestFor = (modelRoute: 'main' | 'low-cost') => Object.assign(fixtureRequest(), {
      modelRoute, onModelRoute: (route: unknown) => routes.push(route),
    })
    await enabled.execute(requestFor('low-cost'))
    await enabled.execute(requestFor('main'))
    await disabled.execute(requestFor('low-cost'))
    assert.deepEqual(f.requests.map(body => body.model), ['cheap-model', 'primary-model', 'primary-model'])
    assert.deepEqual(routes, [
      { requested: 'low-cost', selected: 'low-cost', model: 'cheap-model', reason: null },
      { requested: 'main', selected: 'main', model: 'primary-model', reason: null },
      { requested: 'low-cost', selected: 'main', model: 'primary-model', reason: 'Low-cost model routing is not enabled for the active profile.' },
    ])
  } finally { await f.close() }
})
