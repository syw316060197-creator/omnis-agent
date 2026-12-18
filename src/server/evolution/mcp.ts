import { pathToFileURL } from 'node:url'
import { assertCapabilityArguments, capabilityToolDefinitions } from './tool-definitions.js'
import { assertJsonValue } from './schema.js'

const MAX_LINE_BYTES = 1024 * 1024
const MAX_RUN_RESPONSE_BYTES = 2 * MAX_LINE_BYTES
const HTTP_TIMEOUT_MS = 9000
type RpcId = string | number | null
type RpcResponse = { jsonrpc: '2.0'; id: RpcId; result?: unknown; error?: { code: number; message: string } }
type BridgeConfig = { origin: string; lease: string }
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
const rpcError = (id: RpcId, code: number, message: string): RpcResponse => ({ jsonrpc: '2.0', id, error: { code, message } })

export function readBridgeConfig(env: NodeJS.ProcessEnv): BridgeConfig {
  const origin = env.OMNIS_CAPABILITY_URL, lease = env.OMNIS_CAPABILITY_LEASE
  try {
    if (!origin || !lease || !/^[A-Za-z0-9._~+/=-]{1,512}$/.test(lease)) throw new Error()
    const url = new URL(origin)
    if (url.protocol !== 'http:' || !['127.0.0.1', '[::1]'].includes(url.hostname) || origin !== url.origin || url.username || url.password || url.search || url.hash) throw new Error()
    return { origin, lease }
  } catch { throw new Error('Capability bridge configuration requires an exact loopback HTTP origin and ephemeral lease') }
}

function validateArguments(name: string, args: unknown): args is Record<string, unknown> {
  try { assertCapabilityArguments(name, args); return true } catch { return false }
}

async function forward(config: BridgeConfig, name: string, args: Record<string, unknown>, signal: AbortSignal) {
  const controller = new AbortController()
  const abort = () => controller.abort()
  const running = name === 'capability_invoke' && args.operation === 'run'
  signal.addEventListener('abort', abort, { once: true })
  // Native run budgets include up to ten seconds; leave bounded transport/cleanup headroom.
  const timeout = setTimeout(abort, running ? 15000 : HTTP_TIMEOUT_MS)
  if (signal.aborted) abort()
  try {
    const response = await fetch(`${config.origin}/api/evolution/bridge`, {
      method: 'POST', headers: { authorization: `Bearer ${config.lease}`, origin: config.origin, 'content-type': 'application/json' },
      body: JSON.stringify({ name, arguments: args }), redirect: 'manual', signal: controller.signal,
    })
    // Do not copy server error bodies: they may echo the bearer or local paths.
    if (!response.ok) { await response.body?.cancel(); throw new Error(`Capability bridge rejected request (HTTP ${response.status})`) }
    const chunks: Uint8Array[] = []
    let length = 0
    if (!response.body) throw new Error('Capability bridge returned no JSON response')
    const reader = response.body.getReader()
    try {
      while (true) {
        const chunk = await reader.read()
        if (chunk.done) break
        length += chunk.value.byteLength
        if (length > MAX_LINE_BYTES) { await reader.cancel(); throw new Error('Capability bridge response exceeds size limit') }
        chunks.push(chunk.value)
      }
    } finally { reader.releaseLock() }
    const text = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, length))
    let value: unknown
    try { value = JSON.parse(text) } catch { throw new Error('Capability bridge returned invalid JSON') }
    // This also rejects a malicious numerical overflow (e.g. 1e999) or deep body.
    // A valid depth-16 input/output may be nested in an invocation envelope.
    assertJsonValue(value, 'Capability bridge response', MAX_LINE_BYTES, 24)
    const content = JSON.stringify(value).replaceAll(config.lease, '[redacted]')
    const result = { content: [{ type: 'text', text: content }], isError: false }
    // MCP text adds a second JSON escaping layer. Reserve space for RPC framing
    // and a maximally escaped request ID, not just the upstream body itself.
    // A run receipt holds both input and output, each up to256KiB before this
    // second escaping layer. Search/read retain their existing1MiB envelope.
    if (Buffer.byteLength(JSON.stringify(result), 'utf8') > (running ? MAX_RUN_RESPONSE_BYTES : MAX_LINE_BYTES) - 2048) throw new Error('Capability bridge response exceeds protocol size limit')
    return result
  } catch (error) {
    const message = controller.signal.aborted ? 'Capability bridge request cancelled or timed out' : error instanceof Error && error.message.startsWith('Capability bridge') ? error.message : 'Capability bridge request failed'
    return { content: [{ type: 'text', text: message.replaceAll(config.lease, '[redacted]') }], isError: true }
  } finally { clearTimeout(timeout); signal.removeEventListener('abort', abort) }
}

async function dispatch(value: unknown, config: BridgeConfig, signal: AbortSignal): Promise<RpcResponse | null> {
  if (!object(value) || value.jsonrpc !== '2.0' || typeof value.method !== 'string' || value.method.length > 100 || (Object.hasOwn(value, 'id') && value.id !== null && typeof value.id !== 'string' && typeof value.id !== 'number') || (typeof value.id === 'number' && !Number.isSafeInteger(value.id)) || (typeof value.id === 'string' && value.id.length > 200)) return rpcError(null, -32600, 'Invalid JSON-RPC request')
  const hasId = Object.hasOwn(value, 'id')
  const id = hasId ? value.id as RpcId : null
  if (value.params !== undefined && !object(value.params)) return hasId ? rpcError(id, -32602, 'Invalid method parameters') : null
  if (!hasId) return null
  switch (value.method) {
    case 'initialize':
      if (!object(value.params) || typeof value.params.protocolVersion !== 'string') return rpcError(id, -32602, 'initialize requires protocolVersion')
      return { jsonrpc: '2.0', id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'omnis-capabilities', version: '0.4.0' } } }
    case 'ping': return { jsonrpc: '2.0', id, result: {} }
    case 'tools/list': return { jsonrpc: '2.0', id, result: { tools: capabilityToolDefinitions } }
    case 'tools/call': {
      const params = value.params
      if (!object(params) || typeof params.name !== 'string' || !validateArguments(params.name, params.arguments)) return rpcError(id, -32602, 'Unknown capability tool or invalid arguments')
      return { jsonrpc: '2.0', id, result: await forward(config, params.name, params.arguments, signal) }
    }
    default: return rpcError(id, -32601, 'Method not found')
  }
}

/** Sequential input processing plus stream backpressure keeps outstanding work at one. */
export async function runMcpStdio(config: BridgeConfig): Promise<void> {
  const lifetime = new AbortController()
  const stop = () => { lifetime.abort(); process.stdin.destroy() }
  const outputClosed = () => lifetime.abort()
  process.once('SIGTERM', stop); process.once('SIGINT', stop)
  process.stdin.once('close', outputClosed)
  process.stdout.on('error', outputClosed)
  const write = (response: RpcResponse) => new Promise<void>((resolve, reject) => {
    const encoded = JSON.stringify(response)
    const line = Buffer.byteLength(encoded, 'utf8') <= MAX_RUN_RESPONSE_BYTES ? encoded : JSON.stringify(rpcError(response.id, -32603, 'JSON-RPC response exceeds 2 MiB limit'))
    process.stdout.write(line + '\n', error => error ? reject(error) : resolve())
  })
  const processLine = async (bytes: Buffer) => {
    let value: unknown
    try {
      const line = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
      if (!line.trim()) return
      value = JSON.parse(line)
    } catch { await write(rpcError(null, -32700, 'Invalid JSON')); return }
    const response = await dispatch(value, config, lifetime.signal)
    if (response) await write(response)
  }
  const line = Buffer.alloc(MAX_LINE_BYTES)
  let used = 0, dropping = false
  try {
    for await (const input of process.stdin) {
      if (lifetime.signal.aborted) break
      const chunk = Buffer.isBuffer(input) ? input : Buffer.from(input)
      let offset = 0
      while (offset < chunk.length && !lifetime.signal.aborted) {
        const newline = chunk.indexOf(10, offset)
        const end = newline < 0 ? chunk.length : newline
        if (!dropping) {
          const size = end - offset
          if (used + size > MAX_LINE_BYTES) {
            used = 0; dropping = true
            await write(rpcError(null, -32600, 'JSON-RPC line exceeds 1 MiB limit'))
          } else { chunk.copy(line, used, offset, end); used += size }
        }
        if (newline >= 0) {
          if (!dropping) await processLine(line.subarray(0, used))
          used = 0; dropping = false
        }
        offset = end + (newline >= 0 ? 1 : 0)
      }
    }
    if (used && !dropping && !lifetime.signal.aborted) await processLine(line.subarray(0, used))
  } finally {
    lifetime.abort()
    process.removeListener('SIGTERM', stop); process.removeListener('SIGINT', stop)
    process.stdin.removeListener('close', outputClosed); process.stdout.removeListener('error', outputClosed)
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { await runMcpStdio(readBridgeConfig(process.env)) }
  catch {
    // Deliberately exclude environment values, request data and network errors.
    process.stderr.write('Capability bridge configuration or stdio transport failed\n')
    process.exitCode = 1
  }
}
