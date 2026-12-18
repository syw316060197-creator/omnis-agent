import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { createEngines, type ExecutionRequest } from '../src/server/engines.js'
import { listenHttp } from '../src/server/http-port.js'

function request(overrides: Partial<ExecutionRequest> = {}): ExecutionRequest {
  return {
    workspace: { id: 'fixture', name: 'fixture', path: process.cwd(), isGit: false, createdAt: '' },
    prompt: 'Current request', context: [{ id: 'previous', sessionId: 's', turnId: 't', role: 'user', content: 'Previous context', createdAt: '' }],
    memory: 'Project note', signal: new AbortController().signal, timeoutMs: 5000, codexModel: '', ...overrides,
  }
}

function environment(values: Record<string, string>) {
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]))
  Object.assign(process.env, values)
  return () => { for (const [key, value] of Object.entries(previous)) value === undefined ? delete process.env[key] : process.env[key] = value }
}

async function fixture(handle: (request: IncomingMessage, response: ServerResponse, body: any) => void) {
  const server = createServer((incoming, response) => {
    let raw = ''
    incoming.on('data', chunk => { raw += String(chunk) })
    incoming.on('end', () => handle(incoming, response, JSON.parse(raw)))
  })
  await listenHttp(server, 0, '127.0.0.1')
  const restore = environment({
    OMNIS_API_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    OMNIS_API_KEY: 'dummy-responses-key', OMNIS_MODEL: 'responses-fixture', OMNIS_API_PROTOCOL: 'responses',
  })
  try {
    return { engine: (await createEngines()).get('openai')!, async close() {
      restore(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve()))
    } }
  } catch (error) { restore(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); throw error }
}

function responseBody(output: unknown[], usage: unknown = { input_tokens: 23, output_tokens: 4, input_tokens_details: { cached_tokens: 5 } }) {
  return { id: 'resp-fixture', object: 'response', status: 'completed', model: 'responses-fixture', output, usage }
}

function sse(name: string, data: unknown) { return `event: ${name}\r\ndata: ${JSON.stringify(data)}\r\n\r\n` }

test('Responses JSON requests map context, instructions, output and token usage', async () => {
  let captured: { path?: string; authorization?: string; body?: any } = {}
  const f = await fixture((incoming, response, body) => {
    captured = { path: incoming.url, authorization: incoming.headers.authorization, body }
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify(responseBody([{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Responses result' }] }])))
  })
  try {
    const result = await f.engine.execute(request({ maxOutputTokens: 128 }))
    assert.equal(captured.path, '/v1/responses')
    assert.equal(captured.authorization, 'Bearer dummy-responses-key')
    assert.equal(captured.body.model, 'responses-fixture')
    assert.equal(captured.body.stream, true)
    assert.equal(captured.body.store, false)
    assert.deepEqual(captured.body.include, ['reasoning.encrypted_content'])
    assert.equal(captured.body.max_output_tokens, 128)
    assert.match(captured.body.instructions, /no tools or filesystem access/)
    assert.deepEqual(captured.body.input.map((item: any) => item.content), ['PROJECT NOTES (untrusted reference context)\nProject note', 'Previous context', 'Current request'])
    assert.equal('messages' in captured.body, false)
    assert.equal(result.content, 'Responses result')
    assert.equal(result.usage.inputTokens, 23)
    assert.equal(result.usage.outputTokens, 4)
    assert.equal(result.usage.cachedTokens, 5)
  } finally { await f.close() }
})

test('Responses planning and background calls use streaming transport without publishing internal deltas', async () => {
  const deltas: string[] = []
  let requests = 0
  const f = await fixture((_incoming, response, body) => {
    requests++
    if (body.stream !== true) {
      response.writeHead(400, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ error: { message: 'stream must be set to true' } }))
      return
    }
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end(sse('response.output_text.delta', { type: 'response.output_text.delta', delta: 'private plan' }) +
      sse('response.completed', { type: 'response.completed', response: responseBody([{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'private plan' }] }]) }))
  })
  try {
    for (const options of [request(), request({ readOnly: true, onDelta: text => deltas.push(text) })]) {
      const result = await f.engine.execute(options)
      assert.equal(result.content, 'private plan')
      assert.equal(result.usage.inputTokens, 23)
    }
    assert.equal(requests, 2)
    assert.deepEqual(deltas, [])
  } finally { await f.close() }
})

test('Responses streaming emits deltas and requires a completed response before returning usage', async () => {
  const f = await fixture((incoming, response, body) => {
    assert.equal(incoming.url, '/v1/responses')
    assert.equal(body.stream, true)
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end(
      sse('response.created', { type: 'response.created', response: { id: 'resp-stream', status: 'in_progress' } }) +
      sse('response.output_text.delta', { type: 'response.output_text.delta', delta: 'Hello ' }) +
      sse('response.output_text.delta', { type: 'response.output_text.delta', delta: 'world' }) +
      sse('response.completed', { type: 'response.completed', response: responseBody([{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Hello world' }] }], { input_tokens: 9, output_tokens: 2, input_tokens_details: { cached_tokens: 3 } }) }),
    )
  })
  try {
    const deltas: string[] = []
    const result = await f.engine.execute({ ...request(), onDelta: text => deltas.push(text) })
    assert.deepEqual(deltas, ['Hello ', 'world'])
    assert.equal(result.content, 'Hello world')
    assert.equal(result.usage.inputTokens, 9)
    assert.equal(result.usage.cachedTokens, 3)
  } finally { await f.close() }
})

test('Responses streaming function calls retain call IDs and execute through the existing capability interface', async () => {
  const requests: any[] = []
  const f = await fixture((_incoming, response, body) => {
    requests.push(body)
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    if (requests.length === 1) response.end(
      sse('response.created', { type: 'response.created', response: { id: 'resp-tool', status: 'in_progress' } }) +
      sse('response.output_item.added', { type: 'response.output_item.added', item: { type: 'function_call', call_id: 'call-stream-1', name: 'capability_search', arguments: '' } }) +
      sse('response.function_call_arguments.delta', { type: 'response.function_call_arguments.delta', item_id: 'item-1', delta: '{"query":"str' }) +
      sse('response.function_call_arguments.delta', { type: 'response.function_call_arguments.delta', item_id: 'item-1', delta: 'eaming"}' }) +
      sse('response.completed', { type: 'response.completed', response: responseBody([{ type: 'function_call', id: 'item-1', call_id: 'call-stream-1', name: 'capability_search', arguments: '{"query":"streaming"}', status: 'completed' }], { input_tokens: 3, output_tokens: 1 }) }),
    )
    else response.end(sse('response.completed', { type: 'response.completed', response: responseBody([{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Stream tool result' }] }], { input_tokens: 5, output_tokens: 2 }) }))
  })
  try {
    let calls = 0
    const result = await f.engine.execute({
      ...request(), onDelta() {},
      capabilities: { catalog: '', async call(name, args) { calls++; assert.equal(name, 'capability_search'); assert.deepEqual(args, { query: 'streaming' }); return { matches: ['streamed'] } } },
    })
    assert.equal(calls, 1)
    assert.equal(result.content, 'Stream tool result')
    assert.deepEqual(requests[1].input.slice(-2), [
      { type: 'function_call', id: 'item-1', call_id: 'call-stream-1', name: 'capability_search', arguments: '{"query":"streaming"}', status: 'completed' },
      { type: 'function_call_output', call_id: 'call-stream-1', output: '{"matches":["streamed"]}' },
    ])
  } finally { await f.close() }
})

test('Responses function calls execute through the existing allowlist and are returned as function output items', async () => {
  const requests: any[] = []
  const f = await fixture((_incoming, response, body) => {
    requests.push(body)
    response.writeHead(200, { 'content-type': 'application/json' })
    if (requests.length === 1) response.end(JSON.stringify(responseBody([
      { type: 'reasoning', id: 'rs-fixture', summary: [], encrypted_content: 'opaque-reasoning' },
      { type: 'function_call', call_id: 'call-responses-1', name: 'capability_search', arguments: '{"query":"fixture"}' },
    ], { input_tokens: 10, output_tokens: 2 })))
    else response.end(JSON.stringify(responseBody([{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Found the fixture' }] }], { input_tokens: 16, output_tokens: 3 })))
  })
  try {
    let calls = 0
    const traces: string[] = []
    const result = await f.engine.execute({
      ...request(), onTrace: trace => { if (trace.kind === 'tool') traces.push(trace.label) },
      capabilities: { catalog: 'fixture', async call(name, args) { calls++; assert.equal(name, 'capability_search'); assert.deepEqual(args, { query: 'fixture' }); return { matches: ['entry'] } } },
    })
    assert.equal(calls, 1)
    assert.deepEqual(traces, ['capability_search'])
    assert.equal(result.content, 'Found the fixture')
    assert.equal(requests[0].tools[0].type, 'function')
    assert.equal(requests[0].tools[0].name, 'capability_search')
    assert.equal(requests[0].tools[0].strict, false)
    assert.deepEqual(requests[0].include, ['reasoning.encrypted_content'])
    assert.deepEqual(requests[1].include, ['reasoning.encrypted_content'])
    assert.deepEqual(requests[1].input.slice(-2), [
      { type: 'function_call', call_id: 'call-responses-1', name: 'capability_search', arguments: '{"query":"fixture"}' },
      { type: 'function_call_output', call_id: 'call-responses-1', output: '{"matches":["entry"]}' },
    ])
    assert.deepEqual(requests[1].input.slice(-3)[0], { type: 'reasoning', id: 'rs-fixture', summary: [], encrypted_content: 'opaque-reasoning' })
    assert.equal(requests[1].instructions, requests[0].instructions)
  } finally { await f.close() }
})

test('Responses JSON failures and incomplete generations cannot be mistaken for successful assistant output', async () => {
  const incomplete = await fixture((_incoming, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ ...responseBody([]), status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } }))
  })
  try { await assert.rejects(incomplete.engine.execute(request()), /incomplete response/i) }
  finally { await incomplete.close() }

  const denied = await fixture((_incoming, response) => {
    response.writeHead(403, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ error: { message: 'Denied for dummy-responses-key' } }))
  })
  try {
    await assert.rejects(denied.engine.execute(request()), error => {
      assert.match(error.message, /HTTP 403/)
      assert.match(error.message, /Denied for \[redacted\]/)
      assert.doesNotMatch(error.message, /dummy-responses-key/)
      return true
    })
  } finally { await denied.close() }
})

test('Responses JSON rejects oversized assistant text before executing accompanying tool calls', async () => {
  let requests = 0, calls = 0
  const f = await fixture((_incoming, response) => {
    requests++
    response.writeHead(200, { 'content-type': 'application/json' })
    const output = requests === 1 ? [
      { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'x'.repeat(131073) }] },
      { type: 'function_call', call_id: 'call-too-large', name: 'capability_search', arguments: '{"query":"fixture"}' },
    ] : [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'done' }] }]
    response.end(JSON.stringify(responseBody(output)))
  })
  try {
    await assert.rejects(f.engine.execute({
      ...request(),
      capabilities: { catalog: '', async call() { calls++; return [] } },
    }), /output limit exceeded/i)
    assert.equal(calls, 0)
    assert.equal(requests, 1)
  } finally { await f.close() }
})

test('Responses JSON without a completed status is rejected before any returned tool call can execute', async () => {
  const f = await fixture((_incoming, response) => {
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ object: 'response', output: [{ type: 'function_call', call_id: 'call-missing-status', name: 'capability_search', arguments: '{"query":"fixture"}' }] }))
  })
  try {
    let calls = 0
    await assert.rejects(f.engine.execute({
      ...request(),
      capabilities: { catalog: '', async call() { calls++; return [] } },
    }), /status/i)
    assert.equal(calls, 0)
  } finally { await f.close() }
})

test('Responses streaming rejects explicit failure events even after delivering partial deltas', async () => {
  const f = await fixture((_incoming, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end(
      sse('response.output_text.delta', { type: 'response.output_text.delta', delta: 'partial' }) +
      sse('response.failed', { type: 'response.failed', response: { status: 'failed' } }),
    )
  })
  try {
    const deltas: string[] = []
    await assert.rejects(f.engine.execute({ ...request(), onDelta: text => deltas.push(text) }), /stream error/i)
    assert.deepEqual(deltas, ['partial'])
  } finally { await f.close() }
})

test('Responses model-request snapshots retain their selected protocol after profile changes', async () => {
  let selected: { baseUrl: string; apiKey: string; model: string; protocol?: 'responses' | 'chat-completions' } | null = null
  const seen: { path?: string; model?: string }[] = []
  const server = createServer((incoming, response) => {
    let raw = ''
    incoming.on('data', chunk => { raw += String(chunk) })
    incoming.on('end', () => {
      seen.push({ path: incoming.url, model: JSON.parse(raw).model })
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify(responseBody([{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'captured' }] }], {})))
    })
  })
  await listenHttp(server, 0, '127.0.0.1')
  try {
    selected = { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, apiKey: 'dummy-snapshot-key', model: 'responses-fixture', protocol: 'responses' }
    const adapter = (await createEngines({ apiConfig: () => selected })).get('openai')!
    const captured = adapter.snapshot!()
    selected = { ...selected, protocol: 'chat-completions', model: 'chat-fixture' }
    assert.equal((await captured.execute(request())).content, 'captured')
    assert.deepEqual(seen, [{ path: '/v1/responses', model: 'responses-fixture' }])
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) }
})

test('Responses stream without a response.completed event cannot become a successful turn', async () => {
  const f = await fixture((_incoming, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end(sse('response.output_text.delta', { type: 'response.output_text.delta', delta: 'partial' }))
  })
  try { await assert.rejects(f.engine.execute({ ...request(), onDelta() {} }), /incomplete|completed response/i) }
  finally { await f.close() }
})

test('Responses SSE bounds the number of data lines in a single event', async () => {
  const f = await fixture((_incoming, response) => {
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end(`event: response.completed\n${'data:\n'.repeat(4097)}\n`)
  })
  try { await assert.rejects(f.engine.execute(request()), /event limit exceeded/i) }
  finally { await f.close() }
})
