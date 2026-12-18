import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { listenHttp } from '../src/server/http-port.js'
import { handleModelConfigRoute } from '../src/server/model-config-routes.js'

function env(values: Record<string, string>) {
  const keys = ['OMNIS_API_BASE_URL', 'OMNIS_API_KEY', 'OMNIS_MODEL', 'OMNIS_API_PROTOCOL', 'OMNIS_ARCHIVIST_MODEL']
  const before = Object.fromEntries(keys.map(key => [key, process.env[key]]))
  for (const key of keys) process.env[key] = values[key] ?? ''
  return () => { for (const key of keys) before[key] === undefined ? delete process.env[key] : process.env[key] = before[key] }
}

async function provider(handler: (request: IncomingMessage, response: ServerResponse, body: any) => void) {
  const server = createServer((request, response) => {
    let raw = ''
    request.on('data', chunk => { raw += String(chunk) })
    request.on('end', () => handler(request, response, JSON.parse(raw)))
  })
  await listenHttp(server, 0, '127.0.0.1')
  return { server, baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, async close() { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) } }
}

async function fixture(protocol: 'chat-completions' | 'responses', handler: (request: IncomingMessage, response: ServerResponse, body: any) => void) {
  const server = await provider(handler), restore = env({ OMNIS_API_BASE_URL: '', OMNIS_API_KEY: '', OMNIS_MODEL: '', OMNIS_API_PROTOCOL: '', OMNIS_ARCHIVIST_MODEL: '' })
  const directory = await mkdtemp(join(tmpdir(), 'omnis-model-check-'))
  try {
    const { ModelConfigStore } = await import('../src/server/model-config.js')
    const store = await ModelConfigStore.open(directory)
    const config = await store.create({ name: 'fixture', baseUrl: server.baseUrl, model: `${protocol}-model`, protocol, apiKey: 'dummy-check-key' })
    await store.configure({ activeProfileId: config.profiles[0].id })
    return { store, id: config.profiles[0].id, directory, baseUrl: server.baseUrl, async close() { restore(); await server.close(); await rm(directory, { recursive: true, force: true }) } }
  } catch (error) { restore(); await server.close(); await rm(directory, { recursive: true, force: true }); throw error }
}

test('generation check sends one fixed tool-free chat completion and never returns provider text', async () => {
  let calls = 0, body: any, authorization = ''
  const f = await fixture('chat-completions', (request, response, parsed) => {
    calls++; body = parsed; authorization = String(request.headers.authorization)
    response.setHeader('content-type', 'application/json'); response.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OMNIS_GENERATION_CHECK_OK' }, finish_reason: 'stop' }] }))
  })
  try {
    const result = await f.store.checkGeneration({ profileId: f.id })
    assert.equal(result.ok, true)
    assert.equal(result.message.includes('fixture provider output'), false)
    assert.equal(calls, 1)
    assert.equal(authorization, 'Bearer dummy-check-key')
    assert.equal(body.model, 'chat-completions-model')
    assert.equal(body.stream, false)
    assert.equal(body.tools, undefined)
    assert.equal(body.messages.length, 1)
    assert.equal(body.messages[0].role, 'user')
    assert.equal(body.messages[0].content.includes('fixture provider output'), false)
    assert.ok(body.messages[0].content.length < 256)
    assert.ok(body.max_tokens > 0 && body.max_tokens <= 128)
  } finally { await f.close() }
})

test('generation check uses responses protocol and rejects an inactive profile without probing it', async () => {
  let calls = 0, body: any
  const f = await fixture('responses', (_request, response, parsed) => {
    calls++; body = parsed; response.setHeader('content-type', 'application/json'); response.end(JSON.stringify({ status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'OMNIS_GENERATION_CHECK_OK' }] }] }))
  })
  try {
    const result = await f.store.checkGeneration({ profileId: f.id })
    assert.equal(result.ok, true)
    assert.equal(calls, 1)
    assert.equal(body.model, 'responses-model')
    assert.equal(body.stream, true)
    assert.equal(body.store, false)
    assert.equal(body.tools, undefined)
    assert.equal(body.max_output_tokens > 0, true)
    assert.match(body.instructions, /tools/i)
    assert.deepEqual(body.input, [{ role: 'user', content: 'Reply with exactly: OMNIS_GENERATION_CHECK_OK' }])
    assert.equal('prompt' in body, false)
    await f.store.configure({ activeProfileId: null })
    await assert.rejects(f.store.checkGeneration({ profileId: f.id }), /active/i)
    assert.equal(calls, 1)
  } finally { await f.close() }
})

test('generation check requires the challenge response and rejects tools, incomplete or excessive output', async () => {
  const bad = [
    { status: 'completed', output_text: 'dummy-check-key arbitrary provider output' },
    { status: 'incomplete', output_text: 'OMNIS_GENERATION_CHECK_OK' },
    { status: 'completed', error: { message: 'dummy-check-key provider error' }, output_text: 'OMNIS_GENERATION_CHECK_OK' },
    { status: 'completed', output: [{ type: 'function_call', name: 'unrequested_tool', arguments: '{}' }, { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'OMNIS_GENERATION_CHECK_OK' }] }] },
    { status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'OMNIS_GENERATION_CHECK_OK' }, { type: 'output_text', text: 'x'.repeat(20_000) }] }] },
  ]
  let calls = 0
  const f = await fixture('responses', (_request, response) => { response.end(JSON.stringify(bad[calls++])) })
  try {
    for (let index = 0; index < bad.length; index++) {
      const result = await f.store.checkGeneration({ profileId: f.id })
      assert.equal(result.ok, false, `invalid response ${index} must fail`)
      assert.doesNotMatch(JSON.stringify(result), /dummy-check-key|arbitrary provider output|provider error|unrequested_tool/)
    }
    assert.equal(calls, bad.length)
  } finally { await f.close() }
})

test('responses generation check reads fragmented SSE through completion and rejects a partial stream', async () => {
  let calls = 0
  const f = await fixture('responses', (_request, response) => {
    calls++
    response.setHeader('content-type', 'text/event-stream')
    response.write('event: response.output_text.delta\r\ndata: {"type":"response.output_text.delta","delta":"OMNIS_')
    response.write('GENERATION_CHECK_OK"}\r\n\r\n')
    if (calls === 1) response.write('event: response.completed\r\ndata: {"type":"response.completed","response":{"status":"completed","output":[{"type":"message","role":"assistant","content":[{"type":"output_text","text":"OMNIS_GENERATION_CHECK_OK"}]}]}}\r\n\r\n')
    response.end()
  })
  try {
    assert.equal((await f.store.checkGeneration({ profileId: f.id })).ok, true)
    const partial = await f.store.checkGeneration({ profileId: f.id })
    assert.equal(partial.ok, false)
    assert.equal(calls, 2)
  } finally { await f.close() }
})

test('generation check cannot accept a response from the wrong protocol or a chat tool offer', async () => {
  let calls = 0
  const f = await fixture('chat-completions', (_request, response) => {
    calls++
    const body = calls === 1 ? { status: 'completed', output_text: 'OMNIS_GENERATION_CHECK_OK' }
      : { choices: [{ message: { content: 'OMNIS_GENERATION_CHECK_OK', tool_calls: [{ id: 'tool-1', function: { name: 'unrequested_tool', arguments: '{}' } }] }, finish_reason: 'tool_calls' }] }
    response.end(JSON.stringify(body))
  })
  try {
    assert.equal((await f.store.checkGeneration({ profileId: f.id })).ok, false)
    assert.equal((await f.store.checkGeneration({ profileId: f.id })).ok, false)
    assert.equal(calls, 2)
  } finally { await f.close() }
})

test('generation check accepts only profileId and performs no retry after an upstream failure', async () => {
  let calls = 0
  const f = await fixture('chat-completions', (_request, response) => { calls++; response.writeHead(503); response.end('dummy-check-key provider failure') })
  try {
    await assert.rejects(f.store.checkGeneration({ profileId: f.id, baseUrl: 'https://attacker.invalid', prompt: 'secret user prompt' }), /profileId|unknown|field/i)
    const result = await f.store.checkGeneration({ profileId: f.id })
    assert.equal(result.ok, false)
    assert.doesNotMatch(JSON.stringify(result), /dummy-check-key|provider failure|secret user prompt/)
    assert.equal(calls, 1)
  } finally { await f.close() }
})

test('generation check fails closed on an oversized provider response', async () => {
  const f = await fixture('responses', (_request, response) => {
    response.setHeader('content-type', 'application/json'); response.end(JSON.stringify({ output_text: 'x'.repeat(300_000) }))
  })
  try {
    const result = await f.store.checkGeneration({ profileId: f.id })
    assert.equal(result.ok, false)
    assert.match(result.message, /大小|输出|响应/i)
  }
  finally { await f.close() }
})

test('generation check does not follow redirects, retry, choose a low-cost model or call the configured backup', async () => {
  const seen: { path: string | undefined; model: string }[] = []
  const f = await fixture('responses', (request, response, body) => {
    seen.push({ path: request.url, model: body.model })
    response.writeHead(307, { location: '/v1/redirected' }); response.end()
  })
  try {
    const config = await f.store.create({ name: 'backup', baseUrl: f.store.active()!.baseUrl + '/backup', model: 'backup-model', protocol: 'responses', apiKey: 'dummy-backup-key' })
    const backupId = config.profiles.find(profile => profile.id !== f.id)!.id
    await f.store.configure({ backupProfileId: backupId, allowReadOnlyBackup: true })
    await f.store.update(f.id, { lowCostModel: 'low-cost-model', useLowCostModelForReadOnly: true })
    assert.equal((await f.store.checkGeneration({ profileId: f.id })).ok, false)
    assert.deepEqual(seen, [{ path: '/v1/responses', model: 'responses-model' }])
  } finally { await f.close() }
})

test('generation check rejects malformed selectors and never sends incomplete environment credentials', async () => {
  let calls = 0
  const f = await fixture('chat-completions', (_request, response) => { calls++; response.end('{}') })
  try {
    for (const body of [null, [], {}, { profileId: '' }, { profileId: 7 }, { profileId: 'x'.repeat(101) }, { profileId: f.id, apiKey: 'dummy-unsaved' }, { profileId: f.id, model: 'other-model' }]) {
      await assert.rejects(f.store.checkGeneration(body))
    }
    assert.equal(calls, 0)
  } finally { await f.close() }

  const restore = env({ OMNIS_API_KEY: 'dummy-incomplete-key' }), directory = await mkdtemp(join(tmpdir(), 'omnis-model-check-env-'))
  try {
    const { ModelConfigStore } = await import('../src/server/model-config.js')
    const store = await ModelConfigStore.open(directory)
    assert.equal((await store.checkGeneration({ profileId: 'environment' })).ok, false)
  } finally { restore(); await rm(directory, { recursive: true, force: true }) }
})

test('model configuration route exposes generation check at its dedicated POST path only', async () => {
  const f = await fixture('chat-completions', (_request, response) => response.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OMNIS_GENERATION_CHECK_OK' }, finish_reason: 'stop' }] })))
  try {
    const route = (method: string, path: string, body: unknown = {}) => handleModelConfigRoute(f.store, { method, path, body })
    assert.equal(await route('GET', '/api/model-config/check-generation'), null)
    assert.equal(await route('POST', '/api/model-config/generation-check'), null)
    const result = await route('POST', '/api/model-config/check-generation', { profileId: f.id })
    assert.deepEqual(result?.body, { ok: true, message: '生成验证成功；此请求可能产生模型费用。' })
  } finally { await f.close() }
})

test('test connection checks unsaved form values once without saving or activating them', async () => {
  let calls = 0, authorization = '', requestedPath = '', body: any
  const target = await provider((request, response, parsed) => {
    calls++; authorization = String(request.headers.authorization); requestedPath = request.url ?? ''; body = parsed
    response.end(JSON.stringify({ status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'OMNIS_GENERATION_CHECK_OK' }] }] }))
  })
  const f = await fixture('chat-completions', (_request, response) => response.end('{}'))
  try {
    const before = await readFile(join(f.directory, 'model-config.json'))
    const previous = f.store.view()
    const result = await handleModelConfigRoute(f.store, {
      method: 'POST', path: '/api/model-config/test-connection',
      body: { baseUrl: target.baseUrl, protocol: 'responses', model: 'draft-form-model', apiKey: 'dummy-draft-test-key' },
    })
    assert.deepEqual(result?.body, { ok: true, message: '生成验证成功；此请求可能产生模型费用。' })
    assert.equal(calls, 1)
    assert.equal(requestedPath, '/v1/responses')
    assert.equal(authorization, 'Bearer dummy-draft-test-key')
    assert.equal(body.model, 'draft-form-model')
    assert.equal(body.stream, true)
    assert.equal(body.tools, undefined)
    assert.equal('prompt' in body, false)
    assert.deepEqual(f.store.view(), previous)
    assert.deepEqual(await readFile(join(f.directory, 'model-config.json')), before)
  } finally { await target.close(); await f.close() }
})

test('test connection can reuse an inactive saved profile key only for the same origin while using current form values', async () => {
  let calls = 0, authorization = '', body: any
  const f = await fixture('chat-completions', (request, response, parsed) => {
    calls++; authorization = String(request.headers.authorization); body = parsed
    response.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OMNIS_GENERATION_CHECK_OK' }, finish_reason: 'stop' }] }))
  })
  try {
    const saved = await f.store.create({ name: 'Inactive profile', baseUrl: f.baseUrl, model: 'saved-model', protocol: 'chat-completions', apiKey: 'dummy-inactive-saved-key' })
    const inactiveId = saved.profiles.find(profile => profile.id !== f.id)!.id
    const previousActive = f.store.view().activeProfileId
    const result = await f.store.testConnection({ baseUrl: f.baseUrl, protocol: 'chat-completions', model: 'current-form-model', profileId: inactiveId })
    assert.equal(result.ok, true)
    assert.equal(calls, 1)
    assert.equal(authorization, 'Bearer dummy-inactive-saved-key')
    assert.equal(body.model, 'current-form-model')
    assert.equal(f.store.view().activeProfileId, previousActive)
  } finally { await f.close() }
})

test('test connection refuses to send a saved key to a changed origin when the form omits a replacement key', async () => {
  let originalCalls = 0, changedOriginCalls = 0
  const target = await provider((_request, response) => { changedOriginCalls++; response.end(JSON.stringify({ choices: [{ message: { content: 'OMNIS_GENERATION_CHECK_OK' }, finish_reason: 'stop' }] })) })
  const f = await fixture('chat-completions', (_request, response) => { originalCalls++; response.end('{}') })
  try {
    const result = await f.store.testConnection({ baseUrl: target.baseUrl, protocol: 'chat-completions', model: 'changed-origin-model', profileId: f.id })
    assert.equal(result.ok, false)
    assert.match(result.message, /地址|来源|API Key|密钥|原点/i)
    assert.equal(originalCalls, 0)
    assert.equal(changedOriginCalls, 0)
    assert.doesNotMatch(JSON.stringify(result), /dummy-check-key/)
  } finally { await target.close(); await f.close() }
})

test('test connection never uses environment credentials when a draft omits its key', async () => {
  let calls = 0, authorization = ''
  const target = await provider((request, response) => {
    calls++; authorization = String(request.headers.authorization)
    response.end(JSON.stringify({ choices: [{ message: { content: 'OMNIS_GENERATION_CHECK_OK' }, finish_reason: 'stop' }] }))
  })
  const restore = env({ OMNIS_API_BASE_URL: target.baseUrl, OMNIS_API_KEY: 'dummy-environment-only-key', OMNIS_MODEL: 'environment-model' })
  const directory = await mkdtemp(join(tmpdir(), 'omnis-model-check-env-test-'))
  try {
    const { ModelConfigStore } = await import('../src/server/model-config.js')
    const store = await ModelConfigStore.open(directory), previous = store.view()
    const result = await store.testConnection({ baseUrl: target.baseUrl, protocol: 'chat-completions', model: 'draft-without-key' })
    assert.equal(result.ok, false)
    assert.match(result.message, /密钥/)
    assert.equal(authorization, '')
    assert.equal(calls, 0)
    assert.deepEqual(store.view(), previous)
    await assert.rejects(store.testConnection({ baseUrl: target.baseUrl, protocol: 'chat-completions', model: 'environment-id', profileId: 'environment' }), /saved|profile|found/i)
    assert.equal(calls, 0)
  } finally { restore(); await target.close(); await rm(directory, { recursive: true, force: true }) }
})

test('test connection rejects arbitrary prompts, headers, and unknown form fields before network I/O', async () => {
  let calls = 0
  const f = await fixture('chat-completions', (_request, response) => { calls++; response.end('{}') })
  try {
    for (const extra of [{ prompt: 'caller controlled prompt' }, { headers: { Authorization: 'Bearer attacker-key' } }]) {
      await assert.rejects(f.store.testConnection({ baseUrl: f.baseUrl, protocol: 'chat-completions', model: 'valid-model', ...extra }), /unknown|field/i)
    }
    await assert.rejects(f.store.testConnection({ baseUrl: f.baseUrl, model: 'missing-protocol' }), /协议/)
    assert.equal(calls, 0)
  } finally { await f.close() }
})

test('active generation checks and test connection share the same concurrency gate', async () => {
  let calls = 0, respond: (() => void) | undefined
  const f = await fixture('responses', (_request, response) => {
    calls++; respond = () => response.end(JSON.stringify({ status: 'completed', output_text: 'OMNIS_GENERATION_CHECK_OK' }))
  })
  try {
    const pending = f.store.checkGeneration({ profileId: f.id })
    for (let index = 0; !respond && index < 100; index++) await new Promise(resolve => setImmediate(resolve))
    assert.ok(respond)
    await assert.rejects(f.store.testConnection({ baseUrl: f.baseUrl, protocol: 'responses', model: 'draft-overlap', profileId: f.id }), /already|progress|pending|正在进行|等待/i)
    respond()
    assert.equal((await pending).ok, true)
    assert.equal(calls, 1)
  } finally { respond?.(); await f.close() }
})

test('generation check supports the explicitly active environment connection without changing its saved state', async () => {
  let calls = 0
  const local = await provider((_request, response, body) => {
    calls++; assert.equal(body.model, 'environment-fixture')
    response.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'OMNIS_GENERATION_CHECK_OK' }, finish_reason: 'stop' }] }))
  })
  const restore = env({ OMNIS_API_BASE_URL: local.baseUrl, OMNIS_API_KEY: 'dummy-env-check-key', OMNIS_MODEL: 'environment-fixture' }), directory = await mkdtemp(join(tmpdir(), 'omnis-model-check-env-'))
  try {
    const { ModelConfigStore } = await import('../src/server/model-config.js')
    const store = await ModelConfigStore.open(directory), before = store.view()
    assert.equal((await store.checkGeneration({ profileId: 'environment' })).ok, true)
    assert.deepEqual(store.view(), before)
    assert.equal(calls, 1)
  } finally { restore(); await local.close(); await rm(directory, { recursive: true, force: true }) }
})

test('generation checks reject overlap while the one provider request is still pending', async () => {
  let calls = 0, respond: (() => void) | undefined
  const f = await fixture('responses', (_request, response) => {
    calls++; respond = () => response.end(JSON.stringify({ status: 'completed', output_text: 'OMNIS_GENERATION_CHECK_OK' }))
  })
  try {
    const pending = f.store.checkGeneration({ profileId: f.id })
    for (let index = 0; !respond && index < 100; index++) await new Promise(resolve => setImmediate(resolve))
    assert.ok(respond)
    await assert.rejects(f.store.checkGeneration({ profileId: f.id }), /already|progress|pending/i)
    respond(); assert.equal((await pending).ok, true)
    assert.equal(calls, 1)
  } finally { respond?.(); await f.close() }
})

for (const stalled of [false, true]) {
  test(stalled ? 'generation check stops a stalled stream at 30 seconds without retrying' : 'generation check accepts a full reply after 18 seconds without retrying', { timeout: 10_000 }, async t => {
    let calls = 0
    const started = Promise.withResolvers<ServerResponse>()
    const f = await fixture('responses', (_request, response) => {
      calls++
      response.writeHead(200, { 'content-type': 'text/event-stream' })
      response.write(': waiting\n\n', () => started.resolve(response))
    })
    try {
      t.mock.timers.enable({ apis: ['setTimeout'] })
      let finished = false
      const pending = f.store.checkGeneration({ profileId: f.id }).finally(() => { finished = true })
      const stream = await started.promise
      t.mock.timers.tick(stalled ? 29_999 : 18_000)
      await new Promise(resolve => setImmediate(resolve))
      assert.equal(finished, false, 'the former ten-second cutoff must not discard a slow reply')
      if (stalled) t.mock.timers.tick(1)
      else stream.end('data: {"type":"response.completed","response":{"status":"completed","output_text":"OMNIS_GENERATION_CHECK_OK"}}\n\n')
      const result = await pending
      assert.equal(result.ok, !stalled)
      if (stalled) {
        assert.match(result.message, /超时.*30 秒.*完整回复/)
        assert.doesNotMatch(result.message, /密钥|权限/)
      }
      assert.equal(calls, 1)
    } finally { t.mock.timers.reset(); await f.close() }
  })
}

test('generation checks distinguish authentication, model permissions and rate limits without retry or provider text', async () => {
  let calls = 0
  const statuses = [401, 403, 429]
  const f = await fixture('chat-completions', (_request, response) => {
    response.writeHead(statuses[calls++]!); response.end('dummy-check-key private upstream explanation')
  })
  try {
    for (const [index, hint] of [/密钥|鉴权/, /权限|访问/, /限流|请求受限/].entries()) {
      const result = await f.store.checkGeneration({ profileId: f.id })
      assert.equal(result.ok, false)
      assert.match(result.message, hint)
      assert.match(result.message, new RegExp(`HTTP ${statuses[index]}`))
      assert.doesNotMatch(result.message, /dummy-check-key|private upstream/)
      assert.equal(calls, index + 1)
    }
  } finally { await f.close() }
})
