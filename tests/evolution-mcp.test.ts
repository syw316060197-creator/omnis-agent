import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { spawn } from 'node:child_process'
import { listenHttp } from '../src/server/http-port.js'
import { StringDecoder } from 'node:string_decoder'
import { fileURLToPath } from 'node:url'

type Reply = { jsonrpc: string; id: number | string | null; result?: any; error?: { code: number; message: string } }
const entrypoint = fileURLToPath(new URL('../src/server/evolution/mcp.ts', import.meta.url))

async function bridgeServer(handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>) {
  const server = createServer((req, res) => { Promise.resolve(handler(req, res)).catch(() => { res.writeHead(500).end() }) })
  await listenHttp(server, 0, '127.0.0.1')
  const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  return { origin, async close() { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) } }
}

function client(origin: string, lease = 'temporary-unit-test-lease') {
  const child = spawn(process.execPath, ['--import', 'tsx', entrypoint], {
    cwd: fileURLToPath(new URL('..', import.meta.url)), windowsHide: true,
    env: { ...process.env, OMNIS_CAPABILITY_URL: origin, OMNIS_CAPABILITY_LEASE: lease, OMNIS_TOKEN: 'app-token-must-not-be-forwarded' },
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let stdout = '', stderr = '', partial = ''
  const stdoutDecoder = new StringDecoder('utf8')
  const replies: Reply[] = []
  const waiters = new Set<() => void>()
  let exited = false
  const finished = new Promise<void>(resolve => child.once('close', () => { exited = true; for (const wake of waiters) wake(); resolve() }))
  child.stdout.on('data', chunk => {
    const text = stdoutDecoder.write(chunk)
    stdout += text; partial += text
    let newline: number
    while ((newline = partial.indexOf('\n')) >= 0) {
      const line = partial.slice(0, newline); partial = partial.slice(newline + 1)
      try { replies.push(JSON.parse(line)) } catch { replies.push({ jsonrpc: 'invalid-output', id: null }) }
    }
    for (const wake of waiters) wake()
  })
  child.stderr.on('data', chunk => { stderr += chunk.toString() })
  child.stdin.on('error', () => {})
  return {
    child, finished, text: () => ({ stdout, stderr }),
    send(value: unknown) { child.stdin.write(JSON.stringify(value) + '\n') },
    raw(value: string) { child.stdin.write(value) },
    async reply(id: number | string | null, timeout = 12000): Promise<Reply> {
      const end = Date.now() + timeout
      while (true) {
        const index = replies.findIndex(reply => reply.id === id)
        if (index >= 0) return replies.splice(index, 1)[0]
        if (exited) throw new Error(`MCP exited before reply: ${stderr}`)
        if (Date.now() >= end) throw new Error(`MCP reply timed out: ${stderr}`)
        await new Promise<void>(resolve => {
          const wake = () => { clearTimeout(timer); waiters.delete(wake); resolve() }
          const timer = setTimeout(wake, Math.min(1000, end - Date.now()))
          waiters.add(wake)
        })
      }
    },
    async close() { child.kill(); await finished },
  }
}

test('actual MCP subprocess initializes, lists two fixed meta tools and forwards a scoped lease over local HTTP', { timeout: 20000 }, async () => {
  const observed: { method?: string; url?: string; authorization?: string; origin?: string; body: any }[] = []
  const server = await bridgeServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk
    observed.push({ method: req.method, url: req.url, authorization: req.headers.authorization, origin: req.headers.origin, body: JSON.parse(body) })
    res.setHeader('content-type', 'application/json'); res.end(JSON.stringify([{ id: 'tool-1', name: '真实工具', version: 1 }]))
  })
  const mcp = client(server.origin)
  try {
    mcp.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1' } } })
    const initialized = await mcp.reply(1)
    assert.equal(initialized.result.protocolVersion, '2024-11-05')
    assert.deepEqual(initialized.result.capabilities, { tools: {} })
    mcp.send({ jsonrpc: '2.0', method: 'notifications/initialized' })
    mcp.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
    const list = await mcp.reply(2)
    assert.deepEqual(list.result.tools.map((tool: any) => tool.name), ['capability_search', 'capability_invoke'])
    const run = list.result.tools.find((tool: any) => tool.name === 'capability_invoke')
    assert.deepEqual(run.inputSchema.required, ['operation'])
    mcp.send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'capability_search', arguments: { query: 'normalize' } } })
    const called = await mcp.reply(3)
    assert.equal(called.result.isError, false)
    assert.deepEqual(JSON.parse(called.result.content[0].text), [{ id: 'tool-1', name: '真实工具', version: 1 }])
    assert.deepEqual(observed, [{ method: 'POST', url: '/api/evolution/bridge', authorization: 'Bearer temporary-unit-test-lease', origin: server.origin, body: { name: 'capability_search', arguments: { query: 'normalize' } } }])
    assert.ok(!mcp.text().stdout.includes('app-token-must-not-be-forwarded'))
    assert.equal(mcp.text().stderr, '')
  } finally { await mcp.close(); await server.close() }
})

test('MCP returns lease expiry as tool error without disclosing bearer or following redirects', { timeout: 20000 }, async () => {
  let requests = 0
  const server = await bridgeServer((req, res) => {
    requests++
    if (requests === 1) res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: `expired ${req.headers.authorization}` }))
    else res.writeHead(302, { location: '/must-not-follow' }).end()
  })
  const mcp = client(server.origin)
  try {
    for (const id of [1, 2]) {
      mcp.send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'capability_invoke', arguments: { operation: 'read', id: 'tool-1' } } })
      const reply = await mcp.reply(id)
      assert.equal(reply.result.isError, true)
      assert.ok(!reply.result.content[0].text.includes('temporary-unit-test-lease'))
    }
    assert.equal(requests, 2)
    assert.ok(!mcp.text().stderr.includes('temporary-unit-test-lease'))
  } finally { await mcp.close(); await server.close() }
})

test('MCP rejects malformed JSON/protocol and oversized lines then continues serving valid requests', { timeout: 20000 }, async () => {
  const mcp = client('http://127.0.0.1:1')
  try {
    mcp.raw('{broken\n')
    assert.equal((await mcp.reply(null)).error?.code, -32700)
    mcp.send({ id: 1, method: 'ping' })
    assert.equal((await mcp.reply(null)).error?.code, -32600)
    mcp.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'unknown', arguments: {} } })
    assert.equal((await mcp.reply(2)).error?.code, -32602)
    mcp.raw(' '.repeat(1024 * 1024 + 1) + '\n')
    assert.equal((await mcp.reply(null)).error?.code, -32600)
    mcp.send({ jsonrpc: '2.0', id: 3, method: 'ping' })
    assert.deepEqual((await mcp.reply(3)).result, {})
  } finally { await mcp.close() }
})

test('MCP bounds upstream response bodies and times out an unresponsive local bridge', { timeout: 25000 }, async () => {
  let count = 0
  const server = await bridgeServer((_req, res) => {
    count++
    if (count === 1) res.writeHead(200, { 'content-type': 'application/json' }).end('"' + 'x'.repeat(1024 * 1024) + '"')
  })
  const mcp = client(server.origin)
  try {
    for (const id of [1, 2]) {
      const start = Date.now()
      mcp.send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'capability_search', arguments: { query: 'normalize' } } })
      const reply = await mcp.reply(id)
      assert.equal(reply.result.isError, true)
      assert.ok(Date.now() - start < 11000)
    }
    mcp.send({ jsonrpc: '2.0', id: 3, method: 'ping' })
    assert.deepEqual((await mcp.reply(3)).result, {})
  } finally { await mcp.close(); await server.close() }
})

test('MCP bounds the final escaped protocol line as well as the HTTP response', { timeout: 15000 }, async () => {
  const server = await bridgeServer((_req, res) => { res.end(JSON.stringify('"'.repeat(300000))) })
  const mcp = client(server.origin)
  try {
    mcp.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'capability_search', arguments: { query: 'normalize' } } })
    const response = await mcp.reply(1)
    assert.equal(response.result.isError, true)
    for (const line of mcp.text().stdout.split('\n')) assert.ok(Buffer.byteLength(line, 'utf8') <= 1024 * 1024)
  } finally { await mcp.close(); await server.close() }
})

test('MCP preserves a valid maximum-depth output inside its invocation envelope', { timeout: 15000 }, async () => {
  let nested: unknown = null
  for (let i = 0; i < 16; i++) nested = { value: nested }
  const invocation = { id: 'receipt', output: nested, status: 'completed' }
  const server = await bridgeServer((_req, res) => { res.end(JSON.stringify(invocation)) })
  const mcp = client(server.origin)
  try {
    mcp.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'capability_invoke', arguments: { operation: 'run', id: 'tool', version: 1, requestId: 'request', input: {} } } })
    const response = await mcp.reply(1)
    assert.equal(response.result.isError, false)
    assert.deepEqual(JSON.parse(response.result.content[0].text), invocation)
  } finally { await mcp.close(); await server.close() }
})

test('MCP allows a native invocation to finish within its ten second execution budget', { timeout: 15000 }, async () => {
  const server = await bridgeServer(async (_req, res) => { await new Promise(resolve => setTimeout(resolve, 9500)); res.end(JSON.stringify({ status: 'completed', output: 7 })) })
  const mcp = client(server.origin)
  try {
    mcp.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'capability_invoke', arguments: { operation: 'run', id: 'tool', version: 1, requestId: 'request', input: {} } } })
    const response = await mcp.reply(1)
    assert.equal(response.result.isError, false); assert.equal(JSON.parse(response.result.content[0].text).output, 7)
  } finally { await mcp.close(); await server.close() }
})

test('MCP carries native maximum-size input and output within the bounded protocol envelope', { timeout: 15000 }, async () => {
  const input = '界'.repeat(87380) + 'aa', invocation = { input, output: input, status: 'completed' }
  assert.equal(Buffer.byteLength(JSON.stringify(input)), 262144)
  const server = await bridgeServer(async (req, res) => { const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(chunk); assert.equal(JSON.parse(Buffer.concat(chunks).toString('utf8')).arguments.input, input); res.end(JSON.stringify(invocation)) })
  const mcp = client(server.origin)
  try {
    mcp.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'capability_invoke', arguments: { operation: 'run', id: 'tool', version: 1, requestId: 'request', input } } })
    const response = await mcp.reply(1)
    assert.equal(response.result.isError, false)
    const actual = JSON.parse(response.result.content[0].text)
    assert.equal(actual.status, invocation.status)
    assert.ok(actual.input === input, 'native input survives UTF-8 stream chunk boundaries')
    assert.ok(actual.output === input, 'native output survives UTF-8 stream chunk boundaries')
  } finally { await mcp.close(); await server.close() }
})

test('MCP allows double escaping of two maximum native JSON values within a two MiB run response', { timeout: 15000 }, async () => {
  const input = '"'.repeat(131071), invocation = { input, output: input, status: 'completed' }
  assert.equal(Buffer.byteLength(JSON.stringify(input)), 262144)
  const server = await bridgeServer((_req, res) => { res.end(JSON.stringify(invocation)) })
  const mcp = client(server.origin)
  try {
    mcp.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'capability_invoke', arguments: { operation: 'run', id: 'tool', version: 1, requestId: 'request', input } } })
    const response = await mcp.reply(1)
    assert.equal(response.result.isError, false)
    const actual = JSON.parse(response.result.content[0].text)
    assert.ok(actual.input === input && actual.output === input, 'full-size native JSON values are preserved')
    assert.ok(Buffer.byteLength(mcp.text().stdout) <= 2 * 1024 * 1024)
  } finally { await mcp.close(); await server.close() }
})

test('MCP transports an invocation containing maximum-size input and output arrays', { timeout: 15000 }, async () => {
  const input = Array(32767).fill(0), output = Array(32767).fill(1)
  assert.equal(Buffer.byteLength(JSON.stringify(input)), 65535)
  assert.equal(Buffer.byteLength(JSON.stringify(output)), 65535)
  const invocation = {
    id: 'receipt', capabilityId: 'tool', version: 1, workspaceId: 'workspace', turnId: 'turn', clientRequestId: 'request',
    engineId: 'codex', model: 'test', input, output, status: 'completed', error: null, durationMs: 1,
    createdAt: '2026-12-08T00:00:00.000Z', feedback: 'unrated',
  }
  let observedInput: unknown
  const server = await bridgeServer(async (req, res) => {
    let body = ''; for await (const chunk of req) body += chunk
    observedInput = JSON.parse(body).arguments.input
    res.end(JSON.stringify(invocation))
  })
  const mcp = client(server.origin)
  try {
    mcp.send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'capability_invoke', arguments: { operation: 'run', id: 'tool', version: 1, requestId: 'request', input } } })
    const response = await mcp.reply(1)
    assert.deepEqual(observedInput, input)
    assert.equal(response.result.isError, false)
    assert.deepEqual(JSON.parse(response.result.content[0].text), invocation)
  } finally { await mcp.close(); await server.close() }
})

test('MCP serializes a burst instead of creating an unbounded HTTP request queue', { timeout: 20000 }, async () => {
  let active = 0, peak = 0, total = 0
  const server = await bridgeServer(async (_req, res) => {
    active++; peak = Math.max(peak, active); total++
    await new Promise(resolve => setTimeout(resolve, 10))
    active--; res.end('[]')
  })
  const mcp = client(server.origin)
  try {
    for (let id = 1; id <= 24; id++) mcp.send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'capability_search', arguments: { query: 'normalize' } } })
    for (let id = 1; id <= 24; id++) assert.equal((await mcp.reply(id)).result.isError, false)
    assert.equal(total, 24)
    assert.ok(peak <= 16)
  } finally { await mcp.close(); await server.close() }
})

test('MCP refuses non-loopback, credentialed and non-origin URLs without leaking configuration', { timeout: 20000 }, async () => {
  for (const origin of ['http://example.com', 'http://127.0.0.1/path', 'http://user:password@127.0.0.1', 'http://127.0.0.1/?query=secret']) {
    const mcp = client(origin)
    const timer = setTimeout(() => mcp.child.kill(), 3000)
    try {
      await mcp.finished
      assert.notEqual(mcp.child.exitCode, 0)
      assert.equal(mcp.text().stdout, '')
      assert.match(mcp.text().stderr, /Capability bridge configuration/)
      assert.ok(!mcp.text().stderr.includes('temporary-unit-test-lease'))
      assert.ok(!mcp.text().stderr.includes('password'))
    } finally { clearTimeout(timer); await mcp.close() }
  }
})
