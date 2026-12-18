import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'
import { listenHttp } from './http-port.js'
import { pathToFileURL } from 'node:url'
import type { ControlledToolContext } from '../shared/tool-router.js'
import { HttpError } from './errors.js'

const MAX_REQUEST_BYTES = 16384, MAX_RESPONSE_BYTES = 2097152, TIMEOUT_MS = 12000
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
const projectToolNames = ['project_list', 'project_read', 'project_search', 'project_diff']
const taskToolNames = new Set([...projectToolNames, 'source_list', 'source_read', 'source_search', 'verified_tool_list', 'verified_tool_read', 'verified_tool_run'])
type BridgeConfig = { origin: string; token: string; toolNames?: string[] }
type RpcId = string | number | null
type RpcResponse = { jsonrpc: '2.0'; id: RpcId; result?: unknown; error?: { code: number; message: string } }
const rpcError = (id: RpcId, code: number, message: string): RpcResponse => ({ jsonrpc: '2.0', id, error: { code, message } })

/** A separate loopback listener and a random bearer belong to exactly one stage. */
export async function startProjectBridge(context: ControlledToolContext, signal: AbortSignal) {
  signal.throwIfAborted()
  const token = randomBytes(32).toString('base64url'), bearer = Buffer.from(`Bearer ${token}`)
  const names = new Set(context.definitions.map(tool => tool.name))
  let url = '', closed = false
  const server = createServer((request, response) => {
    const send = (status: number, value: unknown) => {
      if (response.destroyed) return
      const encoded = JSON.stringify(value).split(token).join('[redacted]')
      if (Buffer.byteLength(encoded) > MAX_RESPONSE_BYTES) { response.writeHead(500, { 'Content-Type': 'application/json' }); response.end('{"error":"Project response limit exceeded"}'); return }
      response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); response.end(encoded)
    }
    void (async () => {
      if (closed || signal.aborted) throw new HttpError(401, 'Project read lease is closed or revoked')
      if (request.method !== 'POST' || request.url !== '/project') throw new HttpError(404, 'Project route not found')
      if (request.headers.host !== new URL(url).host || request.headers.origin !== url) throw new HttpError(403, 'Project bridge origin rejected')
      const offered = Buffer.from(request.headers.authorization ?? '')
      if (offered.length !== bearer.length || !timingSafeEqual(offered, bearer)) throw new HttpError(401, 'Project read lease is invalid or expired')
      if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] ?? '')) throw new HttpError(415, 'Expected application/json')
      if (Number(request.headers['content-length']) > MAX_REQUEST_BYTES) throw new HttpError(413, 'Project request limit exceeded')
      const chunks: Buffer[] = []; let bytes = 0
      for await (const chunk of request) { signal.throwIfAborted(); bytes += chunk.length; if (bytes > MAX_REQUEST_BYTES) throw new HttpError(413, 'Project request limit exceeded'); chunks.push(chunk) }
      let body: unknown
      try { body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))) } catch { throw new HttpError(400, 'Invalid project JSON') }
      if (!object(body) || Object.keys(body).some(key => !['method', 'params'].includes(key))) throw new HttpError(400, 'Invalid project request')
      signal.throwIfAborted()
      if (body.method === 'tools/list' && body.params === undefined) { send(200, { tools: context.definitions }); return }
      if (body.method !== 'tools/call' || !object(body.params) || Object.keys(body.params).some(key => !['name', 'arguments'].includes(key)) || typeof body.params.name !== 'string' || !names.has(body.params.name) || !object(body.params.arguments)) throw new HttpError(400, 'Unknown task tool or invalid arguments')
      context.assert?.(body.params.name, body.params.arguments)
      send(200, await context.call(body.params.name, body.params.arguments, signal))
    })().catch(error => send(error instanceof HttpError ? error.status : signal.aborted ? 409 : 500, { error: error instanceof HttpError ? error.message : signal.aborted ? 'Project read lease is cancelled or revoked' : 'Project call failed' }))
  })
  server.requestTimeout = TIMEOUT_MS; server.headersTimeout = 5000; server.keepAliveTimeout = 1000; server.maxHeadersCount = 30
  url = `http://127.0.0.1:${await listenHttp(server, 0, '127.0.0.1')}`
  let closing: Promise<void> | undefined
  const close = () => closing ??= new Promise<void>(resolve => { closed = true; signal.removeEventListener('abort', abort); server.close(() => resolve()); server.closeAllConnections() })
  const abort = () => { void close() }
  signal.addEventListener('abort', abort, { once: true }); if (signal.aborted) await close()
  return { url, token, close }
}

export function readProjectBridgeConfig(env: NodeJS.ProcessEnv): BridgeConfig {
  let config: BridgeConfig
  try {
    const origin = env.OMNIS_PROJECT_URL, token = env.OMNIS_PROJECT_LEASE
    if (!origin || !token || !/^[A-Za-z0-9_-]{43}$/.test(token)) throw new Error()
    const url = new URL(origin)
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.origin !== origin || url.username || url.password || url.search || url.hash) throw new Error()
    config = { origin, token }
  } catch { throw new Error('Project bridge requires an exact loopback origin and ephemeral lease') }
  const raw = env.OMNIS_MCP_TOOL_ALLOWLIST
  if (raw === undefined) return config
  try {
    if (raw.length > 4096) throw new Error()
    const names: unknown = JSON.parse(raw)
    if (!Array.isArray(names) || names.length > taskToolNames.size || names.some(name => typeof name !== 'string' || !taskToolNames.has(name)) || new Set(names).size !== names.length) throw new Error()
    return { ...config, toolNames: names }
  } catch { throw new Error('Project bridge requires a bounded task tool allowlist') }
}

async function forward(config: BridgeConfig, request: unknown, signal: AbortSignal): Promise<unknown> {
  const response = await fetch(config.origin + '/project', { method: 'POST', headers: { Origin: config.origin, Authorization: `Bearer ${config.token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(request), redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]) })
  if (!response.ok) { await response.body?.cancel(); throw new Error(`Project bridge rejected request (HTTP ${response.status})`) }
  if (!response.body) throw new Error('Project bridge returned no response')
  let bytes = 0; const chunks: Uint8Array[] = [], reader = response.body.getReader()
  try {
    while (true) { const chunk = await reader.read(); if (chunk.done) break; bytes += chunk.value.byteLength; if (bytes > MAX_RESPONSE_BYTES) { await reader.cancel(); throw new Error('Project bridge response limit exceeded') }; chunks.push(chunk.value) }
  } finally { reader.releaseLock() }
  return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, bytes)).split(config.token).join('[redacted]'))
}

async function dispatch(value: unknown, config: BridgeConfig, signal: AbortSignal): Promise<RpcResponse | null> {
  if (!object(value) || value.jsonrpc !== '2.0' || typeof value.method !== 'string' || value.method.length > 100 || (Object.hasOwn(value, 'id') && value.id !== null && typeof value.id !== 'string' && typeof value.id !== 'number') || (typeof value.id === 'number' && !Number.isSafeInteger(value.id)) || (typeof value.id === 'string' && value.id.length > 200)) return rpcError(null, -32600, 'Invalid JSON-RPC request')
  if (!Object.hasOwn(value, 'id')) return null
  const id = value.id as RpcId
  const names = config.toolNames ?? projectToolNames
  if (value.params !== undefined && !object(value.params)) return rpcError(id, -32602, 'Invalid method parameters')
  if (value.method === 'initialize') {
    if (!object(value.params) || typeof value.params.protocolVersion !== 'string') return rpcError(id, -32602, 'initialize requires protocolVersion')
    return { jsonrpc: '2.0', id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'omnis-project-read', version: '4.0.1' } } }
  }
  if (value.method === 'ping') return { jsonrpc: '2.0', id, result: {} }
  if (value.method === 'tools/list') {
    if (value.params && Object.keys(value.params).length) return rpcError(id, -32602, 'Invalid tools/list parameters')
    try {
      const result = await forward(config, { method: 'tools/list' }, signal)
      if (!object(result) || !Array.isArray(result.tools)) throw new Error('Invalid task tool listing')
      return { jsonrpc: '2.0', id, result: { ...result, tools: result.tools.filter(tool => object(tool) && typeof tool.name === 'string' && names.includes(tool.name)) } }
    } catch { return rpcError(id, -32603, 'Project bridge unavailable or lease revoked') }
  }
  if (value.method === 'tools/call') {
    const params = value.params
    if (!object(params) || Object.keys(params).some(key => !['name', 'arguments'].includes(key)) || typeof params.name !== 'string' || !names.includes(params.name) || !object(params.arguments)) return rpcError(id, -32602, 'Invalid task tool arguments')
    try {
      const result = await forward(config, { method: 'tools/call', params }, signal)
      return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(result) }], isError: false } }
    } catch { return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: 'Project tool request failed, was cancelled, or its lease was revoked' }], isError: true } } }
  }
  return rpcError(id, -32601, 'Method not found')
}

/** Sequential lines and backpressure bound outstanding calls without a shell or SDK. */
export async function runProjectMcpStdio(config: BridgeConfig): Promise<void> {
  const lifetime = new AbortController(), stop = () => { lifetime.abort(); process.stdin.destroy() }, outputClosed = () => lifetime.abort()
  process.once('SIGTERM', stop); process.once('SIGINT', stop); process.stdout.on('error', outputClosed)
  const write = (value: RpcResponse) => new Promise<void>((resolve, reject) => {
    let line = JSON.stringify(value).split(config.token).join('[redacted]')
    if (Buffer.byteLength(line) > MAX_RESPONSE_BYTES) line = JSON.stringify(rpcError(value.id, -32603, 'Project MCP response limit exceeded'))
    process.stdout.write(line + '\n', error => error ? reject(error) : resolve())
  })
  const line = Buffer.alloc(MAX_REQUEST_BYTES); let used = 0, dropping = false
  const processLine = async () => {
    let value: unknown
    try { const decoded = new TextDecoder('utf-8', { fatal: true }).decode(line.subarray(0, used)); if (!decoded.trim()) return; value = JSON.parse(decoded) }
    catch { await write(rpcError(null, -32700, 'Invalid JSON')); return }
    const result = await dispatch(value, config, lifetime.signal); if (result) await write(result)
  }
  try {
    for await (const input of process.stdin) {
      if (lifetime.signal.aborted) break
      const chunk = Buffer.isBuffer(input) ? input : Buffer.from(input); let offset = 0
      while (offset < chunk.length && !lifetime.signal.aborted) {
        const newline = chunk.indexOf(10, offset), end = newline < 0 ? chunk.length : newline, length = end - offset
        if (!dropping) {
          if (used + length > MAX_REQUEST_BYTES) { used = 0; dropping = true; await write(rpcError(null, -32600, 'Project MCP line exceeds 16384 byte limit')) }
          else { chunk.copy(line, used, offset, end); used += length }
        }
        if (newline >= 0) { if (!dropping) await processLine(); used = 0; dropping = false }
        offset = end + (newline >= 0 ? 1 : 0)
      }
    }
    if (used && !dropping && !lifetime.signal.aborted) await processLine()
  } finally { lifetime.abort(); process.removeListener('SIGTERM', stop); process.removeListener('SIGINT', stop); process.stdout.removeListener('error', outputClosed) }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await runProjectMcpStdio(readProjectBridgeConfig(process.env)) }
  catch { process.stderr.write('Project bridge configuration or stdio transport failed\n'); process.exitCode = 1 }
}
