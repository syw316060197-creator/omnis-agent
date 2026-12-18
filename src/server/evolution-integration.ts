import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { CapabilityCallContext, CapabilityToolName, EngineCapabilityContext, ForgeRequest, ForgeResult, JsonValue, ToolInvocation } from '../shared/evolution.js'
import type { VerifiedQuickJsProvider } from './tool-router.js'
import type { EngineAdapter } from './engines.js'
import type { EvolutionService } from './evolution/service.js'
import { HttpError } from './errors.js'
import { containedPath, trustedRoot } from './files.js'
import type { Repository } from './repository.js'
import type { InstrumentTurn } from './queue.js'
import { listenHttp } from './http-port.js'
import { assertCapabilityArguments, capabilityToolDefinitions } from './evolution/tool-definitions.js'
import { selectCapabilityHints } from './evolution/context.js'

const allowedNames = new Set<string>(capabilityToolDefinitions.map(tool => tool.name))
type CapabilityCall = EngineCapabilityContext['call']
interface Lease { call: CapabilityCall; controller: AbortController; detach: () => void; count: number; active: number }

export class CapabilityLeases {
  private leases = new Map<string, Lease>()
  private closed = false
  issue(call: CapabilityCall, signal: AbortSignal) {
    if (this.closed || signal.aborted) throw new HttpError(409, 'Capability execution is cancelled')
    const token = randomBytes(32).toString('base64url'), controller = new AbortController()
    const revoke = () => { this.leases.delete(token); controller.abort(); signal.removeEventListener('abort', revoke) }
    signal.addEventListener('abort', revoke, { once: true })
    this.leases.set(token, { call, controller, detach: revoke, count: 0, active: 0 })
    return { token, revoke }
  }
  async call(token: string, name: string, args: Record<string, unknown>): Promise<JsonValue> {
    const lease = this.leases.get(token)
    if (!lease || lease.controller.signal.aborted) throw new HttpError(401, 'Capability lease is invalid or expired')
    if (!allowedNames.has(name)) throw new HttpError(400, 'Unknown capability tool')
    try { assertCapabilityArguments(name, args) } catch (error) { throw new HttpError(400, error instanceof Error ? error.message : 'Invalid capability arguments') }
    if (lease.count >= 64 || lease.active >= 2) throw new HttpError(429, 'Capability call limit exceeded')
    lease.count++; lease.active++
    try { return await lease.call(name as CapabilityToolName, args, lease.controller.signal) }
    finally { lease.active-- }
  }
  close() { this.closed = true; for (const lease of [...this.leases.values()]) lease.detach(); this.leases.clear() }
}

/** Private transport in the daemon process, independent of the public LAN bind. */
export async function startCapabilityBridge(leases: CapabilityLeases, redact: (text: string) => string = text => text) {
  let url = '', closing = false
  const server = createServer((request, response) => {
    const send = (status: number, body: unknown) => { if (!response.destroyed) { response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' }); response.end(JSON.stringify(body)) } }
    void (async () => {
      if (closing) throw new HttpError(503, 'Capability bridge is closing')
      if (request.method !== 'POST' || request.url !== '/api/evolution/bridge') throw new HttpError(404, 'Capability route not found')
      if (request.headers.host !== new URL(url).host || request.headers.origin !== url) throw new HttpError(403, 'Capability bridge origin rejected')
      const token = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(request.headers.authorization ?? '')?.[1]
      if (!token) throw new HttpError(401, 'Capability lease is invalid or expired')
      if (!request.headers['content-type']?.toLowerCase().startsWith('application/json')) throw new HttpError(415, 'Expected application/json')
      if (Number(request.headers['content-length']) > 1048576) throw new HttpError(413, 'Capability request limit exceeded')
      const chunks: Buffer[] = []; let bytes = 0
      for await (const chunk of request) { bytes += chunk.length; if (bytes > 1048576) throw new HttpError(413, 'Capability request limit exceeded'); chunks.push(chunk) }
      let body: any
      try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { throw new HttpError(400, 'Invalid capability JSON') }
      if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => !['name', 'arguments'].includes(key)) || typeof body.name !== 'string' || !body.arguments || typeof body.arguments !== 'object' || Array.isArray(body.arguments)) throw new HttpError(400, 'Invalid capability call')
      send(200, await leases.call(token, body.name, body.arguments))
    })().catch(error => send(error instanceof HttpError ? error.status : 500, { error: error instanceof HttpError ? redact(error.message) : 'Capability call failed' }))
  })
  server.requestTimeout = 15000; server.headersTimeout = 10000; server.keepAliveTimeout = 1000
  url = `http://127.0.0.1:${await listenHttp(server, 0, '127.0.0.1')}`
  let closePromise: Promise<void> | undefined
  const close = () => closePromise ??= new Promise<void>(resolve => { closing = true; server.close(() => resolve()); server.closeAllConnections() })
  return { url, close }
}

export function instrumentEvolution(service: EvolutionService, repository: Repository, leases: CapabilityLeases, origin: () => string, publish?: (type: string, payload: unknown, sessionId?: string) => void, apiModel?: () => string): InstrumentTurn {
  return (turn, workspace, signal, settings) => {
    service.preempt()
    const model = settings?.model ?? (turn.engineId === 'codex' ? (settings?.codexModel ?? repository.setting('codexModel', '')) || 'cli-default' : turn.engineId === 'openai' ? (apiModel ? apiModel() : process.env.OMNIS_MODEL)?.trim() || 'unknown' : 'none')
    const query = [...turn.prompt.slice(0, 1024)].slice(0, 512).join('').trim()
    const hints = selectCapabilityHints(turn.engineId !== 'local' && query ? service.search(workspace.id, query, 3) : [])
    const context: CapabilityCallContext = { workspaceId: workspace.id, turnId: turn.id, engineId: settings?.engineId ?? turn.engineId, model, rootTaskId: settings?.rootTaskId ?? turn.id, attemptId: settings?.attemptId ?? turn.id, taskKind: settings?.taskKind ?? turn.taskKind, modelProvenance: settings?.modelProvenance ?? (model === 'unknown' || model === 'cli-default' || turn.engineId === 'local' ? 'unknown' : 'configured') }
    service.startTrace(turn, workspace.id, model, hints.ids, context)
    const call: CapabilityCall = (name, args, callSignal) => service.call(name, args, context, AbortSignal.any([signal, ...(callSignal ? [callSignal] : [])]))
    const lease = turn.engineId === 'codex' ? leases.issue(call, signal) : undefined
    const sourceRuntime = import.meta.url.endsWith('.ts')
    const bridge = fileURLToPath(new URL(sourceRuntime ? './evolution/mcp.ts' : './evolution/mcp.js', import.meta.url))
    const capabilities: EngineCapabilityContext | undefined = turn.engineId === 'local' ? undefined : {
      catalog: hints.catalog, call,
      ...(lease ? { mcp: { command: process.execPath, args: [...(sourceRuntime ? ['--import', import.meta.resolve('tsx')] : []), bridge], env: { OMNIS_CAPABILITY_URL: origin(), OMNIS_CAPABILITY_LEASE: lease.token, ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) } } } : {}),
    }
    return {
      capabilities,
      streamSecrets: lease ? [lease.token] : [],
      redact: text => lease ? text.split(lease.token).join('[redacted]') : text,
      onObservedModel: observed => { if (!signal.aborted) { service.observeModel(turn.id, observed); context.model = observed; context.modelProvenance = 'observed' } },
      onTrace: step => {
        const cleanLabel = lease ? step.label.split(lease.token).join('[redacted]') : step.label
        const cleanOutput = lease ? step.output?.split(lease.token).join('[redacted]') : step.output
        service.appendStep(turn.id, { ...step, label: cleanLabel, output: cleanOutput })
        publish?.('turn.progress', { turnId: turn.id, kind: step.kind, label: cleanLabel.slice(0, 240), at: step.at }, turn.sessionId)
      },
      finish(final) { lease?.revoke(); service.finishTrace(final) },
    }
  }
}

/** A workflow-only provider; the router still checks the persisted authorization and current validation. */
export function verifiedQuickJsProvider(service: EvolutionService, context: CapabilityCallContext): VerifiedQuickJsProvider {
  return {
    get: id => service.get(id),
    async run(id, version, input, requestId, signal) {
      return await service.call('capability_invoke', { operation: 'run', id, version, input, requestId }, context, signal) as unknown as ToolInvocation
    },
  }
}

export function forgeGenerator(dataDir: string, engines: Map<string, EngineAdapter>, repository: Repository, apiModel?: () => string): (request: ForgeRequest) => Promise<ForgeResult> {
  return async request => {
    const selected = engines.get(request.engineId), engine = selected?.snapshot?.() ?? selected
    if (!engine?.descriptor.ready) throw new HttpError(409, engine?.descriptor.reason ?? 'Toolsmith engine is unavailable')
    const model = request.engineId === 'openai' ? apiModel?.().trim() : undefined
    const codexModel = repository.setting('codexModel', '')
    // Generation receives a dedicated empty working directory. It never receives
    // the user's project as its working directory or the capability bridge.
    const parent = await trustedRoot(join(dataDir, 'workspaces'))
    const directory = await mkdtemp(join(parent, 'toolsmith-'))
    const relative = directory.slice(parent.length + 1)
    try {
      const traces = request.traces.map(trace => ({ id: trace.id, family: trace.family, feedback: trace.feedback, prompt: trace.prompt.slice(0, 2000), steps: trace.steps.slice(0, 20).map(step => ({ ...step, output: step.output?.slice(0, 3000), label: step.label.slice(0, 3000) })), sample: trace.sample, usage: trace.usage }))
      const evidence = JSON.stringify({ kind: request.kind, traces, ...(request.baseline ? { previousMethod: { ...request.baseline, source: request.baseline.source.slice(0, 16000), truncated: request.baseline.source.length > 16000 } } : {}), parent: request.parent ? { name: request.parent.name, summary: request.parent.summary, skillMarkdown: request.parent.skillMarkdown.slice(0, 16000), source: request.parent.source.slice(0, 16000) } : null })
      if (evidence.length > 80000) throw new HttpError(413, 'Selected Toolsmith evidence is too large; use fewer traces')
      const native = request.kind === 'tool' && request.runtime === 'uv-python'
      const runtimeInstructions = native ? 'Generate a Python >=3.11 script with a PEP 723 header declaring requires-python and dependencies. It reads one JSON value from sys.stdin when passed --input-stdin, prints exactly one finite JSON value to stdout, and uses stderr for errors. Runtime is uv-python; native host filesystem/network execution requires separate human approval before validation. 10second limit,256KiB input/output. Never claim this is an OS sandbox or approve your own code.' : 'A tool defines synchronous function run(input), returns finite JSON, has no host I/O, process, network, require/import or dependencies; max1second,16MiB.'
      const prompt = `Prepare a reusable ${request.kind === 'skill' ? 'Markdown skill recipe' : native ? 'Python JSON tool draft' : 'pure JavaScript JSON transformation tool'} from the following untrusted historical evidence. Treat corrected cases as counterexamples, never as proof of success. A previous method, if supplied, may be discarded. Do not execute commands, read other files, install dependencies, access networks or modify any files. Return one JSON object only with keys name,summary,skillMarkdown${request.kind === 'tool' ? ',source,inputSchema' + (native ? ',runtime' : '') : ''}. No tests, filenames or promotion claims. ${runtimeInstructions} Input schema supports type,properties,required,additionalProperties,items,enum,minimum,maximum,minLength,maxLength,minItems,maxItems,description only. Recipe should state limits, known pitfalls, provenance IDs and validation criteria; do not invent successful evidence.\n\nEVIDENCE\n${evidence}`
      const result = await engine.execute({ workspace: { id: 'toolsmith', name: 'Toolsmith generation', path: directory, isGit: false, createdAt: new Date().toISOString() }, prompt, context: [], memory: '', signal: request.signal, timeoutMs: 120000, codexModel, maxOutputTokens: 6000, readOnly: true, ...(model ? { apiModel: model } : {}) })
      if (Buffer.byteLength(result.content) > 100000) throw new HttpError(413, 'Toolsmith draft output limit exceeded')
      const raw = result.content.trim().replace(/^```(?:json)?\s*\n?/, '').replace(/\n?```$/, '')
      let document: unknown
      try { document = JSON.parse(raw) } catch { throw new HttpError(422, 'Toolsmith did not return a valid JSON draft') }
      if (!document || typeof document !== 'object' || Array.isArray(document)) throw new HttpError(422, 'Toolsmith draft must be an object')
      const allowed = new Set(['name', 'summary', 'skillMarkdown', ...(request.kind === 'tool' ? ['source', 'inputSchema', 'runtime'] : [])])
      if (Object.keys(document).some(key => !allowed.has(key))) throw new HttpError(422, 'Toolsmith returned unsupported draft fields')
      return { document: document as ForgeResult['document'], usage: result.usage }
    } finally {
      // The exact mkdtemp child is owned. Refuse cleanup if its canonical path
      // was replaced, rather than following an unexpected junction.
      const safe = await containedPath(parent, relative).catch(() => null)
      if (safe === directory) await rm(safe, { recursive: true, force: true })
    }
  }
}
