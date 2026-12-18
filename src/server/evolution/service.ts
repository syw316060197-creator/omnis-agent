import { randomUUID, createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'
import type { Session, Turn, Usage, Workspace } from '../../shared/types.js'
import type { Capability, CapabilityCallContext, CapabilityComparison, CapabilityDetail, CapabilityDraft, CapabilityPolicy, CapabilityRuntime, CapabilitySummary, CapabilitySwitch, CapabilityTest, CapabilityToolName, CapabilityUsage, ComparisonResult, EvolutionOverview, EvolutionSettings, ExecutionTrace, ForgeJob, ForgeRequest, ForgeResult, HealthCohort, InputSchema, JsonValue, ModelProvenance, SandboxResult, ToolInvocation, TraceSample, TraceStep, UsageEvidence } from '../../shared/evolution.js'
import { HttpError, unknownUsage } from '../errors.js'
import { EvolutionRepository, type StoredCapability, type TrustedEvidence } from './repository.js'
import { Toolsmith, forgeDocument, jsonValue, keys, object, textValue } from './toolsmith.js'
import { assertInput, assertSchema, MAX_JSON_BYTES, MAX_NATIVE_JSON_BYTES } from './schema.js'
import { assertNativeSource, checkNativeRuntime, runNative, runtimeInfo } from './native-runtime.js'
import { currentPolicy, healthCohorts, statistics, taskIdentity } from './governance.js'

export interface DirectComparisonContext { workspaceId: string; capabilityId: string; version: number; comparisonId: string; sampleId: string; signal: AbortSignal; authorizationId: string; taskDescription: string }
export interface DirectComparisonResult { output: JsonValue; engineId: string; model: string; modelProvenance: ModelProvenance; durationMs: number; usage: Usage }
interface Options {
  dataDir: string; emit?: (type: string, payload: unknown, sessionId?: string) => void; redact?: (text: string) => string
  resolveTurn: (turnId: string) => { turn: Turn; session: Session; workspace: Workspace }
  workspaceExists: (id: string) => boolean; generate?: (request: ForgeRequest) => Promise<ForgeResult>; isIdle?: () => boolean
  compareDirect?: (input: JsonValue, context: DirectComparisonContext) => Promise<DirectComparisonResult>
  resolveUsageEvidence?: (evidence: UsageEvidence, context: CapabilityCallContext) => boolean
}
const defaults: EvolutionSettings = { autoForge: false, autoPromote: false, toolsmithEngine: 'codex', minAcceptedTraces: 3, minKnownTokens: 2000, maxJobsPerDay: 2, staleDays: 30 }
const now = () => new Date().toISOString()
const defaultSchema: InputSchema = { type: 'object', additionalProperties: true }
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object') return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, child]) => `${JSON.stringify(key)}:${canonical(child)}`).join(',')}}`
  return JSON.stringify(value)
}
const digest = (value: unknown) => createHash('sha256').update(canonical(value)).digest('hex')
// Omitted or explicit QuickJS retains the legacy hash and manifest byte format.
const capabilityHash = (value: Pick<Capability, 'source' | 'inputSchema' | 'tests' | 'skillMarkdown' | 'runtime'>) => digest({ source: value.source, inputSchema: value.inputSchema, tests: value.tests, skillMarkdown: value.skillMarkdown, ...(value.runtime === 'uv-python' ? { runtime: 'uv-python' } : {}) })
const valueLimit = (c: Pick<Capability, 'runtime'>) => c.runtime === 'uv-python' ? MAX_NATIVE_JSON_BYTES : MAX_JSON_BYTES
function byteSlice(value: string, maximum: number): string { if (Buffer.byteLength(value) <= maximum) return value; return new TextDecoder('utf-8', { fatal: false }).decode(Buffer.from(value).subarray(0, Math.max(0, maximum - 3))).replace(/\uFFFD$/u, '') }
function usage(value: unknown): Usage {
  object(value, 'usage'); keys(value, ['inputTokens', 'outputTokens', 'cachedTokens', 'costUsd'], 'usage')
  const result = unknownUsage() as Usage
  for (const name of Object.keys(result) as (keyof Usage)[]) {
    const number = value[name]
    if (number !== null && number !== undefined && (typeof number !== 'number' || !Number.isFinite(number) || number < 0 || (name !== 'costUsd' && !Number.isInteger(number)))) throw new HttpError(400, `Invalid usage ${name}`)
    result[name] = typeof number === 'number' ? number : null
  }
  return result
}
function verdict(value: unknown): asserts value is ExecutionTrace['feedback'] { if (!['accepted', 'corrected', 'unrated'].includes(String(value))) throw new HttpError(400, 'verdict must be accepted, corrected or unrated') }

export class EvolutionService {
  private readonly repository: EvolutionRepository
  private readonly base: string
  private readonly locks = new Map<string, Promise<unknown>>()
  private readonly executions = new Set<AbortController>()
  private readonly runtimeTasks = new Set<Promise<unknown>>()
  private readonly toolsmith = new Toolsmith()
  private readonly stoppedJobs = new Map<string, 'cancelled' | 'interrupted'>()
  private activeJob: { id: string; controller: AbortController } | null = null
  private timer: NodeJS.Timeout
  private ticking: Promise<void> | null = null
  private closed = false
  private closePromise: Promise<void> | null = null
  private constructor(private options: Options) {
    mkdirSync(options.dataDir, { recursive: true, mode: 0o700 })
    this.base = realpathSync(resolve(options.dataDir))
    this.owned('skills', true)
    this.repository = new EvolutionRepository(this.owned('evolution.sqlite'))
    this.timer = setInterval(() => { void this.tick().catch(() => {}) }, 60000)
    this.timer.unref()
  }
  static async open(options: Options): Promise<EvolutionService> { return new EvolutionService(options) }
  private available() { if (this.closed) throw new HttpError(503, 'Evolution service is shutting down') }
  private workspace(id: string) { this.available(); textValue(id, 'workspaceId', 200); if (!this.options.workspaceExists(id)) throw new HttpError(404, 'Workspace not found') }
  private emit(type: string, payload: unknown, sessionId?: string) { try { this.options.emit?.(type, payload, sessionId) } catch { /* A disconnected event subscriber cannot undo a durable write. */ } }
  private redact(text: string) { return this.options.redact?.(text) ?? text }
  private error(error: unknown) { return byteSlice(this.redact(error instanceof Error ? error.message : String(error)), 4000) }
  private cleanJson<T extends JsonValue>(value: T, maxBytes = MAX_JSON_BYTES): T {
    const clean = (item: JsonValue): JsonValue => typeof item === 'string' ? this.redact(item) : Array.isArray(item) ? item.map(clean) : item && typeof item === 'object' ? Object.fromEntries(Object.entries(item).map(([key, child]) => [this.redact(key), clean(child)])) : item
    const result = clean(value); jsonValue(result, 'JSON', maxBytes); return result as T
  }
  private owned(path: string, directory = false): string {
    const target = resolve(this.base, path), rel = relative(this.base, target)
    if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`)) throw new HttpError(403, 'Artifact path escapes the owned directory')
    if (lstatSync(this.base).isSymbolicLink() || realpathSync(this.base) !== this.base) throw new HttpError(403, 'Owned data directory changed')
    let cursor = this.base
    const parts = rel.split(sep).filter(Boolean)
    for (let index = 0; index < parts.length; index++) {
      cursor = join(cursor, parts[index]); const needsDirectory = index < parts.length - 1 || directory
      if (!existsSync(cursor)) { if (needsDirectory) mkdirSync(cursor, { mode: 0o700 }); else continue }
      const stat = lstatSync(cursor)
      if (stat.isSymbolicLink() || (needsDirectory && !stat.isDirectory()) || (!needsDirectory && !stat.isFile())) throw new HttpError(403, 'Artifact path contains an unowned link or invalid file')
      const real = relative(this.base, realpathSync(cursor))
      if (isAbsolute(real) || real === '..' || real.startsWith(`..${sep}`)) throw new HttpError(403, 'Artifact path is not owned')
    }
    return target
  }
  private artifactDir(c: Capability) { return join('skills', c.kind === 'skill' ? 'recipes' : 'forged', c.id, `v${c.version}`) }
  private manifest(c: Capability) { return JSON.stringify({ id: c.id, version: c.version, hash: c.hash, inputSchema: c.inputSchema, tests: c.tests, traceIds: c.traceIds, ...(c.runtime === 'uv-python' ? { runtime: 'uv-python', uvVersion: '>=0.4.0', pythonVersion: '>=3.11', hostFilesystem: true, hostNetwork: true } : {}) }, null, 2) + '\n' }
  private sourceName(c: Capability) { return c.kind === 'tool' ? c.runtime === 'uv-python' ? 'source.py' : 'source.js' : 'SKILL.md' }
  private writeArtifacts(c: StoredCapability) {
    const dir = this.artifactDir(c)
    this.owned(dir, true)
    writeFileSync(this.owned(join(dir, 'SKILL.md')), c.skillMarkdown, { flag: 'wx', mode: 0o600 })
    if (c.kind === 'tool') { writeFileSync(this.owned(join(dir, this.sourceName(c))), c.source, { flag: 'wx', mode: 0o600 }); writeFileSync(this.owned(join(dir, 'manifest.json')), this.manifest(c), { flag: 'wx', mode: 0o600 }) }
    c.sourcePath = this.owned(join(dir, this.sourceName(c)))
  }
  private verifyArtifacts(c: Capability) {
    try {
      const dir = this.artifactDir(c)
      const expected = this.owned(join(dir, this.sourceName(c)))
      if (c.sourcePath !== expected || c.hash !== capabilityHash(c) || readFileSync(this.owned(join(dir, 'SKILL.md')), 'utf8') !== c.skillMarkdown || (c.kind === 'tool' && (readFileSync(expected, 'utf8') !== c.source || readFileSync(this.owned(join(dir, 'manifest.json')), 'utf8') !== this.manifest(c)))) throw new Error('mismatch')
    } catch { throw new HttpError(409, 'Immutable artifact integrity check failed; create a new revision before validation or execution') }
  }
  private serial<T>(id: string, task: () => Promise<T>): Promise<T> {
    this.available()
    const prior = this.locks.get(id) ?? Promise.resolve()
    const pending = prior.catch(() => {}).then(() => { this.available(); return task() })
    this.locks.set(id, pending)
    void pending.finally(() => { if (this.locks.get(id) === pending) this.locks.delete(id) }).catch(() => {})
    return pending
  }
  private current(id: string): StoredCapability { this.available(); textValue(id, 'id', 200); const c = this.repository.capability(id); this.workspace(c.workspaceId); return c }
  private sourceIds(value: unknown): string[] {
    if (!Array.isArray(value) || value.length > 100) throw new HttpError(400, 'sourceIds must contain at most 100 identifiers')
    for (const id of value) textValue(id, 'sourceId', 200)
    return [...new Set(value)]
  }
  private assertSources(c: Capability): void {
    const visited = new Set<string>()
    let current: Capability | undefined = c
    while (current) {
      if (visited.has(current.id)) throw new HttpError(409, 'Capability parent chain is invalid')
      visited.add(current.id)
      for (const id of current.sourceIds ?? []) if (this.repository.withdrawn(c.workspaceId, id)) throw new HttpError(409, 'Source was withdrawn; rebuild from current valid evidence')
      if (!current.parentId) return
      const parent = this.repository.capability(current.parentId)
      if (parent.workspaceId !== c.workspaceId) throw new HttpError(409, 'Parent source is outside this workspace')
      current = parent
    }
  }
  invalidateSources(workspaceId: string, sourceIds: string[], reason: string): void {
    this.workspace(workspaceId); textValue(reason, 'reason', 500); const ids = this.sourceIds(sourceIds)
    for (const id of ids) this.repository.withdrawSource(workspaceId, id, this.redact(reason))
    const affected = new Set(this.repository.sourceDependents(workspaceId, ids).map(c => c.id))
    const capabilities = this.repository.capabilities(workspaceId, -1)
    for (let previous = -1; previous !== affected.size;) { previous = affected.size; for (const c of capabilities) if (c.parentId && affected.has(c.parentId)) affected.add(c.id) }
    for (const c of capabilities.filter(item => affected.has(item.id))) {
      c.validation = null; delete c.validationEvidence
      if (c.status !== 'archived') c.status = c.kind === 'skill' ? 'melted' : 'draft'
      c.reason = this.redact('Source withdrawn: ' + reason); c.updatedAt = now(); this.repository.saveCapability(c); this.emit('evolution.capability', this.present(c))
    }
  }
  private assertPolicy(c: Capability, context: CapabilityCallContext): void {
    const policy = currentPolicy(c, context)
    if (policy?.state === 'paused') throw new HttpError(409, 'Capability is paused for this model and version: ' + policy.reason)
    if (policy?.state === 'replaced') throw new HttpError(409, 'Capability was replaced for this model by ' + policy.replacementId)
    if (c.replacesId && (context.modelProvenance !== 'observed' || policy?.state !== 'allowed')) throw new HttpError(409, 'Replacement is not activated for this model and task scope')
  }
  private usageEvent(c: Capability, kind: CapabilityUsage['kind'], context: CapabilityCallContext, evidence?: UsageEvidence): void {
    if (!context.turnId) return
    const id = digest({ capabilityId: c.id, version: c.version, turnId: context.turnId, kind })
    this.repository.saveUsage({ ...context, id, capabilityId: c.id, version: c.version, kind, at: now(), rootTaskId: context.rootTaskId ?? context.turnId, modelProvenance: context.modelProvenance ?? 'unknown', ...(evidence ? { evidence } : {}) })
  }
  private present(c: StoredCapability): Capability {
    const { validationEvidence: _evidence, archivedStatus: _archive, recipeEvidence: _recipe, ...result } = c
    result.stale = Date.now() - Date.parse(c.lastUsedAt ?? c.createdAt) >= this.settings().staleDays * 86400000
    result.health = this.health(c)
    result.modelPolicies = c.modelPolicies ?? []
    if (c.kind === 'tool') result.runtimeInfo = runtimeInfo(c.runtime)
    return result
  }
  recentRecipeReads(workspaceId: string) {
    this.workspace(workspaceId)
    return this.repository.recentRecipeReads(workspaceId)
  }
  overview(workspaceId: string): EvolutionOverview {
    this.workspace(workspaceId)
    return { traces: this.repository.traces(workspaceId), capabilities: this.repository.capabilities(workspaceId).map(c => this.present(c)), jobs: this.repository.jobs(workspaceId), settings: this.settings(), runtime: 'quickjs-wasm' }
  }
  trace(id: string): ExecutionTrace { this.available(); textValue(id, 'id', 200); const trace = this.repository.trace(id); this.workspace(trace.workspaceId); return trace }
  startTrace(turn: Turn, workspaceId: string, model: string, offeredIds: string[] = [], identity: Partial<CapabilityCallContext> = {}): void {
    this.workspace(workspaceId); textValue(model, 'model', 200, true)
    const resolved = this.options.resolveTurn(turn.id)
    if (resolved.workspace.id !== workspaceId || resolved.session.workspaceId !== workspaceId || resolved.turn.sessionId !== turn.sessionId) throw new HttpError(403, 'Turn does not belong to this workspace')
    if (this.repository.findTrace(turn.id)) return
    if (!Array.isArray(offeredIds) || offeredIds.length > 20) throw new HttpError(400, 'At most 20 offered capabilities are allowed')
    const offered = [...new Set(offeredIds)].map(id => { const c = this.current(id); if (c.workspaceId !== workspaceId || c.status === 'archived') throw new HttpError(403, 'Offered capability does not belong to this workspace'); return c })
    const persisted = resolved.turn
    const trace: ExecutionTrace = { id: persisted.id, turnId: persisted.id, sessionId: persisted.sessionId, workspaceId, prompt: byteSlice(this.redact(persisted.userPrompt ?? persisted.prompt), 65536), engineId: persisted.engineId, model: this.redact(model), status: persisted.status, startedAt: persisted.startedAt ?? persisted.createdAt, completedAt: null, durationMs: null, usage: unknownUsage(), capture: 'unavailable', steps: [], feedback: 'unrated', family: '', sample: null, offeredCapabilityIds: offered.map(c => c.id), error: null }
    trace.rootTaskId = identity.rootTaskId ?? turn.id; trace.attemptId = identity.attemptId ?? turn.id; trace.taskKind = identity.taskKind ?? turn.taskKind; trace.modelProvenance = identity.modelProvenance ?? 'unknown'
    this.repository.saveTrace(trace)
    for (const c of offered) this.usageEvent(c, 'recommended', { workspaceId, turnId: turn.id, engineId: turn.engineId, model, ...identity })
    for (const c of offered) this.repository.offer(c.id, c.version, trace.id)
    this.emit('evolution.trace', trace, trace.sessionId)
  }
  /** Called only by the trusted engine callback; model tools and HTTP bodies never set provenance. */
  observeModel(turnId: string, model: string): void {
    textValue(model, 'observed model', 200)
    const trace = this.trace(turnId), actual = this.options.resolveTurn(turnId)
    if (actual.turn.status !== 'running' || actual.workspace.id !== trace.workspaceId || trace.status !== 'running') return
    trace.model = this.redact(model); trace.modelProvenance = 'observed'; this.repository.saveTrace(trace); this.emit('evolution.trace', trace, trace.sessionId)
  }
  appendStep(turnId: string, step: TraceStep): void {
    const trace = this.trace(turnId)
    object(step, 'step'); keys(step as unknown as Record<string, unknown>, ['id', 'kind', 'label', 'output', 'exitCode', 'durationMs', 'at'], 'step')
    if (step.id !== undefined) textValue(step.id, 'step id', 200)
    if (!['command', 'file', 'tool', 'message'].includes(step.kind) || typeof step.label !== 'string' || !Number.isFinite(Date.parse(step.at))) throw new HttpError(400, 'Invalid trace step')
    if (step.output !== undefined && typeof step.output !== 'string') throw new HttpError(400, 'Invalid trace step output')
    for (const field of ['exitCode', 'durationMs'] as const) if (step[field] !== undefined && step[field] !== null && (typeof step[field] !== 'number' || !Number.isFinite(step[field]) || (field === 'durationMs' && step[field]! < 0))) throw new HttpError(400, `Invalid ${field}`)
    const embeddedEvidence = step.id ?? (() => {
      if (step.kind !== 'tool' || !step.output) return undefined
      try {
        const value = JSON.parse(step.output) as Record<string, any>, result = value?.result as Record<string, any> | undefined
        const id = result?.evidence?.kind === 'step' ? result.evidence.id : value?.evidence?.kind === 'step' ? value.evidence.id : undefined
        return typeof id === 'string' && id.length <= 200 ? id : undefined
      } catch { return undefined }
    })()
    const reusable = embeddedEvidence && trace.steps.some(item => item.id === embeddedEvidence) ? embeddedEvidence : undefined
    const id = step.id ?? reusable ?? randomUUID(), existing = trace.steps.findIndex(item => item.id === id)
    const remaining = 65536 - trace.steps.reduce((total, item, index) => index === existing ? total : total + Buffer.byteLength(item.output ?? ''), 0)
    const output = step.output === undefined ? undefined : this.redact(step.output)
    const label = this.redact(step.label)
    const truncated = (existing < 0 && trace.steps.length >= 64) || Buffer.byteLength(output ?? '') > remaining || Buffer.byteLength(label) > 500
    const succeeded = step.exitCode === 0 || (step.kind === 'tool' && (() => {
      try {
        const value = JSON.parse(step.output ?? ''), result = value?.result ?? value
        return result?.status === 'completed' && result?.evidence?.kind === 'step' && result.evidence.id === id
      } catch { return false }
    })())
    const stored = { ...step, id, ...(succeeded ? { succeeded: true } : {}), label: byteSlice(label, 500), ...(output === undefined ? {} : { output: byteSlice(output, Math.max(0, remaining)) }) }
    if (existing >= 0) trace.steps[existing] = stored
    else if (trace.steps.length < 64) trace.steps.push(stored)
    trace.capture = truncated || trace.capture === 'partial' ? 'partial' : 'observed'
    this.repository.saveTrace(trace)
  }
  private capabilityStep(context: CapabilityCallContext, label: string, result: Record<string, unknown>, durationMs: number): UsageEvidence | undefined {
    if (!context.turnId) return undefined
    const trace = this.repository.findTrace(context.turnId)
    if (!trace || trace.workspaceId !== context.workspaceId || trace.status !== 'running') return undefined
    const evidence: UsageEvidence = { kind: 'step', id: randomUUID() }
    this.appendStep(context.turnId, { id: evidence.id, kind: 'tool', label, output: JSON.stringify({ ...result, status: 'completed', evidence }), durationMs, at: now() })
    return this.hasSuccessfulStep(context.turnId, evidence.id) ? evidence : undefined
  }
  hasSuccessfulStep(turnId: string, stepId: string): boolean {
    if (typeof turnId !== 'string' || typeof stepId !== 'string' || !turnId || !stepId) return false
    const trace = this.repository.findTrace(turnId)
    if (!trace || trace.turnId !== turnId) return false
    const step = trace.steps.find(item => item.id === stepId)
    if (!step) return false
    if (step.succeeded === true) return true
    if (step.exitCode !== undefined && step.exitCode !== null) return step.exitCode === 0
    if (step.kind !== 'tool' || !step.output) return false
    try {
      const value = JSON.parse(step.output) as Record<string, any>, result = value?.result as Record<string, any> | undefined
      const receipt = result ?? value
      return receipt?.status === 'completed' && receipt?.evidence?.kind === 'step' && receipt.evidence.id === step.id
    } catch { return false }
  }
  finishTrace(turn: Turn): void {
    const trace = this.trace(turn.id), persisted = this.options.resolveTurn(turn.id).turn
    trace.status = persisted.status; trace.completedAt = persisted.completedAt; trace.usage = usage(persisted.usage)
    trace.durationMs = persisted.completedAt ? Math.max(0, Date.parse(persisted.completedAt) - Date.parse(trace.startedAt)) : null
    trace.error = persisted.error ? this.error(persisted.error) : null
    if ((persisted as Turn & { collaborationOutcome?: string }).collaborationOutcome === 'partial') trace.outcome = 'partial'
    this.repository.saveTrace(trace)
    for (const decision of this.repository.turnDecisions(trace.id)) this.checkHealth(decision.capabilityId, decision.version, decision)
    this.emit('evolution.trace', trace, trace.sessionId)
  }
  feedbackTrace(id: string, body: { verdict: 'accepted' | 'corrected' | 'unrated'; family?: string; sample?: TraceSample | null }): ExecutionTrace {
    object(body, 'feedback'); keys(body as unknown as Record<string, unknown>, ['verdict', 'family', 'sample'], 'feedback'); verdict(body.verdict)
    const trace = this.trace(id), actual = this.options.resolveTurn(trace.turnId)
    if (actual.turn.status !== 'completed' || actual.workspace.id !== trace.workspaceId || trace.outcome === 'partial') throw new HttpError(409, 'Only an actually completed, complete-result trace can receive feedback')
    if (body.family !== undefined) textValue(body.family, 'family', 100, true)
    let sample = trace.sample
    if (body.sample !== undefined) {
      if (body.sample === null) sample = null
      else { object(body.sample, 'sample'); keys(body.sample as unknown as Record<string, unknown>, ['input', 'expected'], 'sample'); jsonValue(body.sample.input, 'sample.input'); jsonValue(body.sample.expected, 'sample.expected'); sample = { input: this.cleanJson(body.sample.input), expected: this.cleanJson(body.sample.expected) }; jsonValue(sample as unknown as JsonValue, 'sample') }
    }
    const changed = trace.feedback !== body.verdict || digest(trace.sample) !== digest(sample)
    trace.status = actual.turn.status; trace.feedback = body.verdict; trace.family = body.family === undefined ? trace.family : this.redact(body.family); trace.sample = sample
    this.repository.saveTrace(trace)
    if (changed) for (const c of this.repository.dependentCapabilities(trace.id)) {
      c.validation = null; delete c.validationEvidence
      if (c.status === 'archived') c.archivedStatus = 'draft'
      else if (c.status === 'active') c.status = 'draft'
      c.reason = c.kind === 'skill' ? '原始反馈已变化，请核对来源后修订配方。' : 'Historical validation evidence changed or was withdrawn; validate the current evidence again.'
      c.updatedAt = now(); this.repository.saveCapability(c); this.emit('evolution.capability', this.present(c))
    }
    const affected = this.repository.linkedInvocations(trace.id)
    for (const item of affected) this.checkHealth(item.capabilityId, item.version, item)
    this.emit('evolution.trace', trace, trace.sessionId)
    return trace
  }
  private traceIds(value: unknown, workspaceId: string): string[] {
    if (value === undefined) return []
    if (!Array.isArray(value) || value.length > 20 || value.some(id => typeof id !== 'string')) throw new HttpError(400, 'traceIds must contain at most 20 IDs')
    if (new Set(value).size !== value.length) throw new HttpError(400, 'traceIds must be distinct')
    for (const id of value) if (this.trace(id).workspaceId !== workspaceId) throw new HttpError(403, 'Trace belongs to a different workspace')
    return [...value]
  }
  private trustedTrace(id: string, workspaceId: string): ExecutionTrace | null {
    const trace = this.trace(id)
    if (trace.workspaceId !== workspaceId || trace.feedback !== 'accepted' || !trace.sample || trace.outcome === 'partial') return null
    try { const actual = this.options.resolveTurn(id); if (actual.turn.status !== 'completed' || actual.workspace.id !== workspaceId) return null } catch { return null }
    return trace
  }
  private tests(userTests: unknown, traceIds: string[], workspaceId: string, maxBytes = MAX_JSON_BYTES): CapabilityTest[] {
    if (!Array.isArray(userTests) || userTests.length > 20) throw new HttpError(400, 'tests must contain at most 20 explicit samples')
    const tests: CapabilityTest[] = userTests.map((item: unknown) => {
      object(item, 'test'); keys(item, ['name', 'input', 'expected'], 'test'); textValue(item.name, 'test.name', 100); jsonValue(item.input, 'test.input', maxBytes); jsonValue(item.expected, 'test.expected', maxBytes)
      return { id: randomUUID(), name: this.redact(item.name as string), input: this.cleanJson(item.input, maxBytes), expected: this.cleanJson(item.expected, maxBytes), provenance: 'user' }
    })
    for (const id of traceIds) { const trace = this.trustedTrace(id, workspaceId); if (trace?.sample) tests.push({ id: randomUUID(), name: `Historical ${id}`, input: trace.sample.input, expected: trace.sample.expected, provenance: 'trace', traceId: id }) }
    if (tests.length > 20) throw new HttpError(400, 'Combined user and historical samples exceed 20 tests')
    jsonValue(tests as unknown as JsonValue, 'tests', maxBytes * (maxBytes === MAX_NATIVE_JSON_BYTES ? 2 : 1)); return tests
  }
  async create(draft: CapabilityDraft): Promise<CapabilityDetail> { return this.storeDraft(draft, false) }
  private async storeDraft(draft: CapabilityDraft, generated: boolean): Promise<CapabilityDetail> {
    object(draft, 'draft'); keys(draft as unknown as Record<string, unknown>, ['workspaceId', 'name', 'summary', 'kind', 'skillMarkdown', 'source', 'inputSchema', 'traceIds', 'parentId', 'family', 'tests', 'runtime', 'sourceIds', 'originalTaskId'], 'draft')
    this.workspace(draft.workspaceId)
    if (draft.kind !== 'skill' && draft.kind !== 'tool') throw new HttpError(400, 'kind must be skill or tool')
    const fields = this.fields(draft, draft.kind)
    const sourceIds = this.sourceIds(draft.sourceIds ?? [])
    for (const sourceId of sourceIds) if (this.repository.withdrawn(draft.workspaceId, sourceId)) throw new HttpError(409, 'Source was withdrawn; provide current valid evidence')
    if (draft.originalTaskId !== undefined) textValue(draft.originalTaskId, 'originalTaskId', 200)
    const ids = this.traceIds(draft.traceIds, draft.workspaceId)
    const parentId = draft.parentId ?? null
    if (parentId !== null) { const parent = this.current(parentId); if (parent.workspaceId !== draft.workspaceId || parent.kind !== 'skill') throw new HttpError(400, 'Parent must be a liquid recipe in this workspace'); this.assertSources(parent) }
    textValue(draft.family ?? '', 'family', 100, true)
    const at = now(), c: StoredCapability = { id: randomUUID(), workspaceId: draft.workspaceId, ...fields, kind: draft.kind, status: draft.kind === 'skill' && !generated ? 'active' : 'draft', version: 1, parentId, traceIds: ids, family: this.redact(draft.family ?? ''), tests: this.tests(draft.tests ?? [], ids, draft.workspaceId, valueLimit(fields)), hash: '', validation: null, createdAt: at, updatedAt: at, lastUsedAt: null, reason: null, sourcePath: '', stale: false, health: [] }
    if (generated && draft.kind === 'skill') {
      c.recipeEvidence = this.recipeEvidence(ids)
      c.reason = '自动提炼的配方待审阅。确认前不会随任务推荐或供模型读取。'
    }
    c.sourceIds = sourceIds; if (draft.originalTaskId) c.originalTaskId = draft.originalTaskId
    c.hash = capabilityHash(c); this.writeArtifacts(c); this.repository.saveCapability(c); this.emit('evolution.capability', this.present(c)); return this.get(c.id)
  }
  private fields(draft: Pick<CapabilityDraft, 'name' | 'summary' | 'skillMarkdown' | 'source' | 'inputSchema' | 'runtime'>, kind: Capability['kind']) {
    textValue(draft.name, 'name', 100); textValue(draft.summary, 'summary', 500, true); textValue(draft.skillMarkdown, 'skillMarkdown', 16384)
    if (draft.runtime !== undefined && draft.runtime !== 'quickjs' && draft.runtime !== 'uv-python') throw new HttpError(400, 'runtime must be quickjs or uv-python')
    if (kind === 'skill' && draft.runtime !== undefined) throw new HttpError(400, 'Liquid recipes cannot select an execution runtime')
    const source = draft.source ?? ''; textValue(source, 'source', valueLimit(draft), kind === 'skill')
    if (kind === 'skill' && source) throw new HttpError(400, 'Liquid recipes store instructions; executable source requires kind tool')
    const schema = draft.inputSchema ?? defaultSchema; jsonValue(schema as unknown as JsonValue, 'inputSchema'); assertSchema(schema)
    if (draft.runtime === 'uv-python') assertNativeSource(source)
    return { name: this.redact(draft.name), summary: this.redact(draft.summary), skillMarkdown: this.redact(draft.skillMarkdown), source: this.redact(source), inputSchema: structuredClone(schema), ...(draft.runtime === undefined ? {} : { runtime: draft.runtime }) }
  }
  get(id: string): CapabilityDetail {
    const c = this.current(id)
    return { ...this.present(c), history: this.repository.history(id).map(v => ({ version: v.version, hash: v.hash, status: v.status, createdAt: v.createdAt, reason: v.reason })), invocations: this.repository.invocations(id), usage: this.repository.usageEvents(id), reuse: statistics(c, this.repository), comparisons: this.repository.comparisons(id), switches: this.repository.switches(id) }
  }
  private recipeEvidence(ids: string[]) {
    return digest(ids.map(id => { const { feedback, sample } = this.trace(id); return { id, feedback, sample } }))
  }
  async reviewRecipe(id: string, body: { version: number; hash: string }): Promise<CapabilityDetail> {
    object(body, 'recipe review'); keys(body as unknown as Record<string, unknown>, ['version', 'hash'], 'recipe review')
    return this.serial(id, async () => {
      const c = this.current(id)
      if (c.kind !== 'skill' || c.status !== 'draft' || c.hash !== body.hash || c.version !== body.version) throw new HttpError(409, '配方版本或状态已变化，请重新审阅。')
      this.assertSources(c); this.verifyArtifacts(c)
      if (c.recipeEvidence !== this.recipeEvidence(c.traceIds)) throw new HttpError(409, '原始反馈已变化，请核对来源后修订配方。')
      c.status = 'active'; c.reason = null; c.updatedAt = now()
      this.repository.saveCapability(c); this.emit('evolution.capability', this.present(c)); return this.get(id)
    })
  }
  async revise(id: string, draft: Partial<CapabilityDraft>): Promise<CapabilityDetail> {
    object(draft, 'revision'); keys(draft as Record<string, unknown>, ['name', 'summary', 'skillMarkdown', 'source', 'inputSchema', 'tests', 'runtime'], 'revision; provenance fields are immutable')
    const snapshot = structuredClone(draft)
    return this.serial(id, async () => {
      const c = this.current(id), fields = this.fields({ ...c, ...snapshot }, c.kind)
      const userTests = snapshot.tests ?? c.tests.filter(test => test.provenance === 'user').map(({ name, input, expected }) => ({ name, input, expected }))
      this.assertSources(c)
      const revised: StoredCapability = { ...c, ...fields, tests: this.tests(userTests, c.traceIds, c.workspaceId, valueLimit(fields)), version: c.version + 1, status: c.kind === 'skill' ? 'active' : 'draft', validation: null, reason: null, createdAt: now(), updatedAt: now(), lastUsedAt: null, health: [], modelPolicies: [] }
      if (c.recipeEvidence) revised.recipeEvidence = this.recipeEvidence(c.traceIds)
      delete revised.validationEvidence; delete revised.archivedStatus; delete revised.nativeApproval; delete revised.runtimeInfo
      revised.hash = capabilityHash(revised); this.writeArtifacts(revised); this.repository.saveCapability(revised); this.emit('evolution.capability', this.present(revised)); return this.get(id)
    })
  }
  async createReplacement(id: string, draft: Partial<CapabilityDraft> = {}): Promise<CapabilityDetail> {
    object(draft, 'replacement'); keys(draft as Record<string, unknown>, ['name', 'summary', 'skillMarkdown', 'source', 'inputSchema', 'tests', 'runtime', 'traceIds'], 'replacement')
    const snapshot = structuredClone(draft)
    return this.serial(id, async () => {
      const baseline = this.current(id)
      if (baseline.kind !== 'tool' || baseline.status === 'archived') throw new HttpError(409, 'Replacement needs an unarchived tool; the old version is retained')
      this.assertSources(baseline)
      const inheritedTests = baseline.tests.filter(test => test.provenance === 'user').map(({ name, input, expected }) => ({ name, input, expected }))
      const tests = [...inheritedTests, ...(snapshot.tests ?? [])]
      const created = await this.create({ workspaceId: baseline.workspaceId, kind: 'tool', name: baseline.name + ' candidate', summary: baseline.summary, skillMarkdown: baseline.skillMarkdown, source: baseline.source, inputSchema: baseline.inputSchema, runtime: baseline.runtime, traceIds: baseline.traceIds, parentId: baseline.parentId, family: baseline.family, sourceIds: baseline.sourceIds, originalTaskId: baseline.originalTaskId, ...snapshot, tests })
      const candidate = this.current(created.id); candidate.replacesId = baseline.id; candidate.replacesVersion = baseline.version
      this.repository.saveCapability(candidate); this.emit('evolution.capability', this.present(candidate)); return this.get(candidate.id)
    })
  }
  private serialPair<T>(first: string, second: string, task: () => Promise<T>): Promise<T> {
    const [a, b] = [first, second].sort(); return a === b ? this.serial(a, task) : this.serial(a, () => this.serial(b, task))
  }
  private comparisonEvidence(candidate: StoredCapability, baseline: StoredCapability): string {
    this.assertSources(candidate); this.assertSources(baseline)
    return digest({ candidate: { id: candidate.id, version: candidate.version, hash: candidate.hash, evidence: this.evidence(candidate) }, baseline: { id: baseline.id, version: baseline.version, hash: baseline.hash, evidence: this.evidence(baseline) } })
  }
  private coversBenchmarks(candidate: StoredCapability, baseline: StoredCapability): boolean {
    const covered = new Set(this.evidence(candidate).map(item => item.digest))
    return this.evidence(baseline).every(item => covered.has(item.digest))
  }
  private async comparisonResult(c: StoredCapability, sample: CapabilityTest, allowExecution: boolean, context: CapabilityCallContext | undefined, signal: AbortSignal): Promise<ComparisonResult> {
    let executionAllowed = false
    try { this.validated(c); if (context) this.assertPolicy(c, context); executionAllowed = allowExecution && c.status !== 'melted' && c.runtime !== 'uv-python' } catch { /* Disabled versions are represented only by safe, existing receipts. */ }
    if (executionAllowed) {
      try { const result = await this.execute(c, sample.input, signal); return { passed: canonical(result.output) === canonical(sample.expected), output: this.cleanJson(result.output, valueLimit(c)), durationMs: result.durationMs, source: 'execution' } }
      catch (error) { return { passed: false, error: this.error(error), durationMs: null, source: 'execution' } }
    }
    this.verifyArtifacts(c)
    const previous = this.repository.observations(c.id, c.version, '').find(item => item.hash === c.hash && item.status === 'completed' && item.feedback === 'accepted' && canonical(item.input) === canonical(sample.input))
    if (previous) return { passed: canonical(previous.output) === canonical(sample.expected), output: previous.output, durationMs: previous.durationMs, source: 'historical' }
    const previousTest = c.tests.find(test => canonical(test.input) === canonical(sample.input) && canonical(test.expected) === canonical(sample.expected))
    const result = c.validation?.hash === c.hash ? c.validation.results.find(result => result.testId === previousTest?.id) : undefined
    if (result && Object.hasOwn(result, 'actual')) return { passed: canonical(result.actual) === canonical(sample.expected), output: result.actual, durationMs: result.durationMs, source: 'historical' }
    return { passed: null, durationMs: null, source: 'unavailable', error: 'No safe result for this exact version and input; inactive/native versions are not replayed' }
  }
  async compare(id: string, body: { authorizationId?: string } = {}): Promise<CapabilityComparison> {
    object(body, 'comparison'); keys(body as Record<string, unknown>, ['authorizationId'], 'comparison')
    if (body.authorizationId !== undefined) textValue(body.authorizationId, 'authorizationId', 200)
    const initial = this.current(id)
    if (!initial.replacesId || initial.kind !== 'tool' || initial.status === 'archived') throw new HttpError(409, 'Comparison requires an unarchived replacement candidate')
    // QuickJS is pure. Native validation is always a separate human action; a comparison never repeats host effects.
    if (initial.runtime !== 'uv-python' && initial.status !== 'melted') await this.validateDraft(id)
    return this.serialPair(id, initial.replacesId, async () => {
      const candidate = this.current(id), baseline = this.current(initial.replacesId!)
      if (candidate.replacesVersion !== baseline.version) throw new HttpError(409, 'Baseline version changed; create a replacement for the current version')
      const evidenceDigest = this.comparisonEvidence(candidate, baseline)
      const comparison: CapabilityComparison = { id: randomUUID(), workspaceId: candidate.workspaceId, candidateId: candidate.id, candidateVersion: candidate.version, candidateHash: candidate.hash, baselineId: baseline.id, baselineVersion: baseline.version, baselineHash: baseline.hash, at: now(), engineId: null, model: null, modelProvenance: 'unknown', verdict: 'insufficient', reason: 'Direct model comparison requires explicit authorization and an available direct comparison provider', evidenceDigest, samples: [] }
      // The retained baseline's benchmarks cannot be replaced by candidate answers.
      const distinct = new Map<string, CapabilityTest>()
      for (const test of [...baseline.tests, ...candidate.tests]) {
        const key = digest(test.input)
        if (!distinct.has(key)) distinct.set(key, test)
      }
      const samples = [...distinct.values()].slice(0, 3)
      if (!samples.length) comparison.reason = 'No trusted comparison samples are available'
      else {
        await this.runtimeTask(async signal => {
          for (const sample of samples) {
            if (signal.aborted) throw new HttpError(409, 'Comparison cancelled')
            let direct: ComparisonResult = { passed: null, durationMs: null, source: 'unavailable' }
            let context: CapabilityCallContext | undefined
            try {
              if (!this.options.compareDirect || !body.authorizationId) throw new HttpError(409, 'Direct comparison was not authorized or its provider is unavailable')
              const value = await this.options.compareDirect!(structuredClone(sample.input), { workspaceId: candidate.workspaceId, capabilityId: candidate.id, version: candidate.version, comparisonId: comparison.id, sampleId: sample.id, signal, authorizationId: body.authorizationId!, taskDescription: candidate.summary || candidate.name })
              jsonValue(value.output, 'Direct comparison output', valueLimit(candidate)); textValue(value.engineId, 'engineId', 100); textValue(value.model, 'model', 200)
              if (!['observed', 'configured', 'unknown'].includes(value.modelProvenance) || !Number.isFinite(value.durationMs) || value.durationMs < 0) throw new HttpError(422, 'Invalid direct comparison identity or timing')
              if (comparison.engineId !== null && (comparison.engineId !== value.engineId || comparison.model !== value.model || comparison.modelProvenance !== value.modelProvenance)) throw new HttpError(409, 'Direct model identity changed during comparison')
              comparison.engineId = value.engineId; comparison.model = value.model; comparison.modelProvenance = value.modelProvenance
              context = { workspaceId: candidate.workspaceId, turnId: null, engineId: value.engineId, model: value.model, modelProvenance: value.modelProvenance }
              direct = { passed: canonical(value.output) === canonical(sample.expected), output: this.cleanJson(value.output, valueLimit(candidate)), durationMs: value.durationMs, usage: usage(value.usage), source: 'execution' }
            } catch (error) { direct.error = this.error(error) }
            const candidateResult = await this.comparisonResult(candidate, sample, true, undefined, signal)
            const baselineResult = await this.comparisonResult(baseline, sample, baseline.status === 'active', context, signal)
            comparison.samples.push({ testId: sample.id, inputHash: digest(sample.input), candidate: candidateResult, baseline: baselineResult, direct })
          }
        })
        const failed = candidate.validation?.passed === false || comparison.samples.some(sample => sample.candidate.passed === false)
        const complete = comparison.modelProvenance === 'observed' && comparison.samples.every(sample => sample.candidate.passed !== null && sample.baseline.passed !== null && sample.direct.passed !== null)
        if (failed) { comparison.verdict = 'regressed'; comparison.reason = 'Candidate failed at least one trusted critical sample; retain the old method' }
        else if (!candidate.validation?.passed || !this.coversBenchmarks(candidate, baseline)) comparison.reason = 'Candidate validation does not cover every original trusted input and expected answer'
        else if (complete) {
          comparison.verdict = comparison.samples.some(sample => sample.baseline.passed === false || sample.direct.passed === false) ? 'improved' : 'equivalent'
          comparison.reason = comparison.verdict === 'improved' ? 'Candidate passed all selected trusted samples where an alternative failed; costs remain separate observations' : 'All three methods passed the selected trusted samples; no proven overall savings or automatic replacement'
        } else comparison.reason = 'Insufficient direct model identity or safe comparison evidence; no replacement is authorized'
      }
      if (this.comparisonEvidence(this.current(id), this.current(baseline.id)) !== evidenceDigest) { comparison.verdict = 'insufficient'; comparison.reason = 'Evidence or version changed during comparison; compare current evidence again' }
      this.repository.saveComparison(comparison); this.emit('evolution.comparison', comparison); return comparison
    })
  }
  async activateReplacement(id: string, body: { comparisonId: string; engineId: string; model: string; taskKind?: string }): Promise<CapabilityDetail> {
    object(body, 'activation'); keys(body as Record<string, unknown>, ['comparisonId', 'engineId', 'model', 'taskKind'], 'activation')
    for (const field of ['comparisonId', 'engineId', 'model'] as const) textValue(body[field], field, 200)
    if (body.taskKind !== undefined) textValue(body.taskKind, 'taskKind', 200)
    const initial = this.current(id); if (!initial.replacesId) throw new HttpError(409, 'Not a replacement candidate')
    return this.serialPair(id, initial.replacesId, async () => {
      const candidate = this.current(id), baseline = this.current(initial.replacesId!), comparison = this.repository.comparison(body.comparisonId)
      if (candidate.status === 'archived' || baseline.status === 'archived' || comparison.candidateId !== candidate.id || comparison.candidateVersion !== candidate.version || comparison.candidateHash !== candidate.hash || comparison.baselineId !== baseline.id || comparison.baselineVersion !== baseline.version || comparison.baselineHash !== baseline.hash || comparison.evidenceDigest !== this.comparisonEvidence(candidate, baseline)) throw new HttpError(409, 'Comparison evidence no longer matches these versions')
      if (candidate.status === 'melted' || !this.coversBenchmarks(candidate, baseline) || !['improved', 'equivalent'].includes(comparison.verdict) || comparison.modelProvenance !== 'observed' || comparison.engineId !== body.engineId || comparison.model !== body.model) throw new HttpError(409, 'Insufficient comparison evidence for this model scope')
      this.validated(candidate)
      const scope = { engineId: body.engineId, model: body.model, ...(body.taskKind ? { taskKind: body.taskKind } : {}) }, at = now()
      const overlaps = (policy: CapabilityPolicy) => policy.engineId === scope.engineId && policy.model === scope.model && (!policy.taskKind || !scope.taskKind || policy.taskKind === scope.taskKind)
      if (candidate.modelPolicies?.some(policy => overlaps(policy) && policy.comparisonId === comparison.id)) throw new HttpError(409, 'Comparison already used in an overlapping scope; compare again before reactivation')
      const context = { ...scope, workspaceId: baseline.workspaceId, turnId: null }
      if (currentPolicy(baseline, context)?.state === 'replaced' || (!scope.taskKind && baseline.modelPolicies?.some(p => overlaps(p) && p.taskKind))) throw new HttpError(409, 'This scope already has a replacement or more specific policies')
      const rollbackEligible = baseline.status === 'active' && currentPolicy(baseline, context)?.state !== 'paused' && (!baseline.replacesId || currentPolicy(baseline, context)?.state === 'allowed')
      candidate.status = 'active'; candidate.updatedAt = at; candidate.modelPolicies = [...(candidate.modelPolicies ?? []), { ...scope, version: candidate.version, hash: candidate.hash, state: 'allowed', reason: '已根据对照结果在所选范围启用。', at, comparisonId: comparison.id }]
      baseline.updatedAt = at; baseline.modelPolicies = [...(baseline.modelPolicies ?? []), { ...scope, version: baseline.version, hash: baseline.hash, state: 'replaced', rollbackEligible, reason: '已在这个模型和任务范围改用新方法。', at, replacementId: candidate.id, comparisonId: comparison.id }]
      this.repository.saveTransition(baseline, candidate, { id: randomUUID(), at, kind: 'activate', fromId: baseline.id, toId: candidate.id, reason: '已根据对照结果在所选范围启用。', comparisonId: comparison.id, ...scope })
      this.emit('evolution.capability', this.present(candidate)); this.emit('evolution.capability', this.present(baseline)); return this.get(id)
    })
  }
  async rollback(id: string, body: { comparisonId: string; reason: string; taskKind?: string }): Promise<CapabilityDetail> {
    object(body, 'rollback'); keys(body as Record<string, unknown>, ['comparisonId', 'reason', 'taskKind'], 'rollback'); textValue(body.comparisonId, 'comparisonId', 200); textValue(body.reason, 'reason', 500)
    if (body.taskKind !== undefined) textValue(body.taskKind, 'taskKind', 200)
    const initial = this.current(id); if (!initial.replacesId) throw new HttpError(409, 'Not a replacement candidate')
    return this.serialPair(id, initial.replacesId, async () => {
      const candidate = this.current(id), baseline = this.current(initial.replacesId!)
      const activations = this.repository.switches(candidate.id).filter(item => item.kind === 'activate' && item.toId === candidate.id && item.comparisonId === body.comparisonId)
      const matching = body.taskKind === undefined ? activations : activations.filter(item => item.taskKind === body.taskKind)
      const scopes = new Map(matching.map(item => [canonical({ engineId: item.engineId, model: item.model, taskKind: item.taskKind }), item]))
      if (body.taskKind === undefined && scopes.size > 1) throw new HttpError(409, 'Rollback taskKind is required because this comparison has multiple activation scopes')
      if (scopes.size > 1) throw new HttpError(409, 'Rollback activation scope is ambiguous')
      const activation = scopes.values().next().value as CapabilitySwitch | undefined
      if (!activation?.engineId || !activation.model) throw new HttpError(409, 'Rollback requires a recorded activation')
      const context = { workspaceId: candidate.workspaceId, turnId: null, engineId: activation.engineId, model: activation.model, taskKind: activation.taskKind }
      this.checkRollback(candidate, baseline, context, body.comparisonId)
      this.restoreBaseline(candidate, baseline, context, body.comparisonId, this.redact(body.reason))
      return this.get(id)
    })
  }
  private checkRollback(candidate: StoredCapability, baseline: StoredCapability, context: CapabilityCallContext, comparisonId: string) {
    const comparison = this.repository.comparison(comparisonId)
    if (baseline.status !== 'active' || baseline.workspaceId !== candidate.workspaceId || candidate.replacesId !== baseline.id ||
        comparison.candidateId !== candidate.id || comparison.candidateVersion !== candidate.version || comparison.candidateHash !== candidate.hash ||
        comparison.baselineId !== baseline.id || comparison.baselineVersion !== baseline.version || comparison.baselineHash !== baseline.hash ||
        comparison.engineId !== context.engineId || comparison.model !== context.model || comparison.modelProvenance !== 'observed') {
      throw new HttpError(409, 'Rollback requires the exact retained active version from a recorded activation')
    }
    const policy = currentPolicy(baseline, context), activated = currentPolicy(candidate, context)
    if (policy?.state !== 'replaced' || !policy.rollbackEligible || policy.comparisonId !== comparisonId || policy.replacementId !== candidate.id || activated?.state !== 'allowed' || activated.comparisonId !== comparisonId) throw new HttpError(409, 'Rollback cannot override a newer policy or revoked permission')
    this.validated(baseline)
  }
  private restoreBaseline(candidate: StoredCapability, baseline: StoredCapability, context: CapabilityCallContext, comparisonId: string, reason: string) {
    const scope = { engineId: context.engineId, model: context.model, ...(context.taskKind ? { taskKind: context.taskKind } : {}) }, at = now()
    baseline.modelPolicies = [...(baseline.modelPolicies ?? []), { ...scope, version: baseline.version, hash: baseline.hash, state: 'allowed', reason, at, comparisonId }]; baseline.updatedAt = at
    candidate.modelPolicies = [...(candidate.modelPolicies ?? []), { ...scope, version: candidate.version, hash: candidate.hash, state: 'paused', reason, at, comparisonId }]; candidate.updatedAt = at
    this.repository.saveTransition(candidate, baseline, { id: randomUUID(), at, kind: 'rollback', fromId: candidate.id, toId: baseline.id, reason, comparisonId, ...scope })
    this.emit('evolution.capability', this.present(baseline)); this.emit('evolution.capability', this.present(candidate))
  }
  private evidence(c: Capability): TrustedEvidence[] {
    return c.tests.map(test => {
      const fingerprint = digest({ input: test.input, expected: test.expected })
      if (test.provenance === 'user') return { testId: test.id, origin: 'user', digest: fingerprint }
      const trace = test.traceId ? this.trustedTrace(test.traceId, c.workspaceId) : null
      if (!trace?.sample || digest(trace.sample) !== fingerprint) throw new HttpError(409, 'Historical sample is no longer trusted or changed; revise from the current evidence before validation')
      return { testId: test.id, origin: 'trace', traceId: trace.id, digest: fingerprint }
    })
  }
  private validated(c: StoredCapability) {
    this.assertSources(c)
    this.verifyArtifacts(c)
    this.nativeApproved(c)
    if (!c.validation?.passed || c.validation.runtime !== (c.runtime === 'uv-python' ? 'uv-python' : 'quickjs-wasm') || c.validation.hash !== c.hash || c.validation.results.length !== c.tests.length || !c.tests.length || c.validation.results.some(test => !test.passed) || !c.validationEvidence || canonical(c.validationEvidence) !== canonical(this.evidence(c))) throw new HttpError(409, 'Current source requires successful validation against at least one trusted test')
  }
  private nativeApproved(c: Pick<Capability, 'runtime' | 'version' | 'hash' | 'nativeApproval'>): void {
    if (c.runtime === 'uv-python' && (!c.nativeApproval || c.nativeApproval.version !== c.version || c.nativeApproval.hash !== c.hash)) throw new HttpError(409, 'Native execution requires explicit user approval for this version and hash before validation or execution')
  }
  async approveNative(id: string, body: { version: number; hash: string }): Promise<CapabilityDetail> {
    object(body, 'native approval'); keys(body as unknown as Record<string, unknown>, ['version', 'hash'], 'native approval')
    if (!Number.isSafeInteger(body.version) || body.version < 1 || typeof body.hash !== 'string' || !/^[a-f0-9]{64}$/.test(body.hash)) throw new HttpError(400, 'Native approval requires the displayed version and SHA-256 hash')
    return this.serial(id, async () => {
      const c = this.current(id)
      if (c.kind !== 'tool' || c.runtime !== 'uv-python' || c.status === 'archived') throw new HttpError(409, 'Only an unarchived uv-python native capability can be approved')
      if (c.version !== body.version || c.hash !== body.hash) throw new HttpError(409, 'Capability version or hash changed; review the current source before approving')
      this.verifyArtifacts(c)
      const installed = await this.checkNative()
      this.available(); this.verifyArtifacts(c)
      c.nativeApproval = { version: c.version, hash: c.hash, approvedAt: now(), ...installed }; c.updatedAt = now()
      this.repository.saveCapability(c); this.emit('evolution.capability', this.present(c)); return this.get(id)
    })
  }
  private runtimeTask<T>(run: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
    this.available(); const controller = new AbortController(); this.executions.add(controller)
    const abort = () => controller.abort(signal?.reason)
    if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort, { once: true })
    const pending = (async () => {
      try { return await run(controller.signal) }
      finally { signal?.removeEventListener('abort', abort); this.executions.delete(controller) }
    })()
    this.runtimeTasks.add(pending)
    void pending.finally(() => this.runtimeTasks.delete(pending)).catch(() => {})
    return pending
  }
  private checkNative(signal?: AbortSignal) { return this.runtimeTask(control => checkNativeRuntime(this.owned('native-runs', true), control), signal) }
  private execute(c: Pick<Capability, 'source' | 'inputSchema' | 'runtime'> & Partial<Pick<Capability, 'version' | 'hash' | 'nativeApproval'>>, input: JsonValue, signal?: AbortSignal, validation = false): Promise<SandboxResult> {
    if (c.runtime === 'uv-python') this.nativeApproved(c as Capability)
    return this.runtimeTask(async control => {
      if (c.runtime === 'uv-python') return runNative(c.source, input, c.inputSchema, this.owned('native-runs', true), validation, control)
      const { runSolid } = await import('./runtime.js'); return runSolid(c.source, input, c.inputSchema, control)
    }, signal)
  }
  async validate(id: string, signal?: AbortSignal): Promise<CapabilityDetail> {
    return this.validateDraft(id, signal)
  }
  async validateDraft(id: string, signal?: AbortSignal): Promise<CapabilityDetail> {
    return this.serial(id, async () => {
      const c = this.current(id); if (c.kind !== 'tool' || c.status === 'archived') throw new HttpError(409, 'Only an unarchived solid tool can be validated')
      this.assertSources(c); this.verifyArtifacts(c); this.nativeApproved(c)
      if (c.runtime === 'uv-python') await this.checkNative(signal)
      const trusted = this.evidence(c)
      const results = []
      for (const test of c.tests) {
        if (signal?.aborted || this.closed) throw new HttpError(409, 'Validation interrupted')
        const started = performance.now()
        try { const result = await this.execute(c, test.input, signal, true); results.push({ testId: test.id, passed: canonical(result.output) === canonical(test.expected), actual: this.cleanJson(result.output, valueLimit(c)), durationMs: result.durationMs }) }
        catch (error) { if (signal?.aborted || this.closed) throw new HttpError(409, 'Validation interrupted'); if (error instanceof HttpError && error.status === 429) throw error; results.push({ testId: test.id, passed: false, error: this.error(error), durationMs: Math.max(0, performance.now() - started) }) }
      }
      // Feedback is synchronous and can change during an execution await; never reinstate its old trust.
      this.assertSources(c)
      if (canonical(this.evidence(c)) !== canonical(trusted)) throw new HttpError(409, 'Validation evidence changed while tests ran')
      const current = this.current(id)
      if (current.version !== c.version || current.hash !== c.hash) throw new HttpError(409, 'Capability version changed during validation')
      current.validation = { hash: c.hash, at: now(), passed: results.length > 0 && results.every(result => result.passed), results, historicalSamples: new Set(trusted.filter(e => e.origin === 'trace').map(e => e.traceId)).size, runtime: c.runtime === 'uv-python' ? 'uv-python' : 'quickjs-wasm' }; current.validationEvidence = trusted; current.updatedAt = now()
      if (!current.validation.passed && current.status === 'active') { current.status = 'draft'; current.reason = 'Validation failed; execution withdrawn.' }
      this.repository.saveCapability(current); this.emit('evolution.capability', this.present(current)); return this.get(id)
    })
  }
  async promote(id: string): Promise<CapabilityDetail> { return this.serial(id, async () => { const c = this.current(id); if (c.kind !== 'tool' || c.status === 'archived') throw new HttpError(409, 'Only an unarchived solid draft can be promoted'); if (c.replacesId) throw new HttpError(409, 'Replacement requires an authorized comparison and explicit scoped activation'); this.validated(c); if (c.runtime === 'uv-python') await this.checkNative(); this.available(); this.validated(this.current(id)); c.status = 'active'; c.reason = null; c.updatedAt = now(); this.repository.saveCapability(c); this.emit('evolution.capability', this.present(c)); return this.get(id) }) }
  async melt(id: string, reason: string): Promise<CapabilityDetail> { textValue(reason, 'reason', 500); return this.serial(id, async () => { const c = this.current(id); if (c.status === 'archived') throw new HttpError(409, 'Restore the capability before melting'); c.status = 'melted'; c.reason = this.redact(reason); c.updatedAt = now(); this.repository.saveCapability(c); this.emit('evolution.capability', this.present(c)); return this.get(id) }) }
  async archive(id: string): Promise<CapabilityDetail> { return this.serial(id, async () => { const c = this.current(id); if (c.status !== 'archived') { c.archivedStatus = c.status; c.status = 'archived'; c.updatedAt = now(); this.repository.saveCapability(c); this.emit('evolution.capability', this.present(c)) } return this.get(id) }) }
  async restore(id: string): Promise<CapabilityDetail> { return this.serial(id, async () => { const c = this.current(id); if (c.status === 'archived') { c.status = c.archivedStatus ?? (c.kind === 'skill' ? 'active' : 'draft'); if (c.status === 'active' && c.kind === 'tool') { try { this.validated(c) } catch { c.status = 'draft'; c.reason = 'Restored; revalidate current artifacts and evidence before promotion.' } } delete c.archivedStatus; c.updatedAt = now(); this.repository.saveCapability(c); this.emit('evolution.capability', this.present(c)) } return this.get(id) }) }
  private context(context: CapabilityCallContext) {
    object(context, 'context'); this.workspace(context.workspaceId); textValue(context.engineId, 'engineId', 100); textValue(context.model, 'model', 200, true)
    if (context.turnId !== null) { textValue(context.turnId, 'turnId', 200); const actual = this.options.resolveTurn(context.turnId); if (actual.workspace.id !== context.workspaceId || actual.turn.engineId !== context.engineId || actual.turn.status !== 'running') throw new HttpError(403, 'Capability context must belong to this running workspace turn') }
    for (const field of ['rootTaskId', 'attemptId', 'retryOf', 'taskKind'] as const) if (context[field] !== undefined) textValue(context[field], field, 200)
    if (context.modelProvenance !== undefined && !['observed', 'configured', 'unknown'].includes(context.modelProvenance)) throw new HttpError(400, 'Invalid model provenance')
    if (context.turnId) {
      const trace = this.repository.findTrace(context.turnId)
      context.modelProvenance = trace?.modelProvenance ?? 'unknown'
      if (trace) { context.model = trace.model; context.rootTaskId = trace.rootTaskId ?? trace.turnId; context.attemptId = trace.attemptId ?? trace.turnId; context.taskKind = trace.taskKind }
    } else context.modelProvenance = 'unknown'
  }
  async invoke(id: string, input: JsonValue, requestId: string, context: CapabilityCallContext, signal?: AbortSignal): Promise<ToolInvocation> {
    return this.invokeVersion(id, input, requestId, context, signal)
  }
  async adopt(id: string, body: { version: number; evidence: UsageEvidence }, context: CapabilityCallContext): Promise<CapabilityDetail> {
    object(body, 'adoption'); keys(body as unknown as Record<string, unknown>, ['version', 'evidence'], 'adoption'); this.context(context)
    if (!context.turnId || !Number.isSafeInteger(body.version) || body.version < 1) throw new HttpError(400, 'Adoption requires a running task and exact capability version')
    object(body.evidence, 'evidence'); keys(body.evidence as unknown as Record<string, unknown>, ['kind', 'id'], 'evidence')
    if (!['step', 'artifact'].includes(body.evidence.kind)) throw new HttpError(400, 'Adoption requires a real step or artifact')
    textValue(body.evidence.id, 'evidence id', 200)
    const ctx = structuredClone(context), evidence = structuredClone(body.evidence)
    return this.serial(id, async () => {
      this.context(ctx)
      const c = this.current(id)
      if (c.workspaceId !== ctx.workspaceId || c.version !== body.version || c.status !== 'active') throw new HttpError(409, 'Only the active current version in this workspace can be adopted')
      this.assertSources(c); this.assertPolicy(c, ctx)
      if (!this.repository.offered(c.id, c.version, ctx.turnId!) || !this.options.resolveUsageEvidence?.(evidence, ctx)) throw new HttpError(409, 'Adoption evidence must be an actual linked step or artifact in this task')
      this.usageEvent(c, 'adopted', ctx, evidence)
      c.lastUsedAt = now(); c.updatedAt = now(); this.repository.saveCapability(c); this.emit('evolution.capability', this.present(c)); return this.get(id)
    })
  }
  private async invokeVersion(id: string, input: JsonValue, requestId: string, context: CapabilityCallContext, signal?: AbortSignal, expectedVersion?: number): Promise<ToolInvocation> {
    jsonValue(input, 'input', MAX_NATIVE_JSON_BYTES); textValue(requestId, 'requestId', 200); this.context(context)
    const snapshot = structuredClone(input), ctx = structuredClone(context)
    return this.serial(id, async () => {
      this.context(ctx)
      const c = this.current(id); if (c.workspaceId !== ctx.workspaceId) throw new HttpError(403, 'Capability belongs to a different workspace')
      if (expectedVersion !== undefined && c.version !== expectedVersion) throw new HttpError(409, 'Capability version changed; search or read the current version before running')
      const binding = digest({ id, version: c.version, hash: c.hash, input: snapshot, context: ctx })
      const prior = this.repository.request(requestId)
      if (prior) { if (prior.binding !== binding) throw new HttpError(409, 'requestId is bound to a different workspace, version, input or context'); if (prior.pending) throw new HttpError(409, 'This request is already executing'); return prior.receipt }
      if (c.kind !== 'tool' || c.status !== 'active') throw new HttpError(409, 'Only an active validated solid tool can execute')
      this.assertPolicy(c, ctx)
      this.validated(c); assertInput(c.inputSchema, snapshot, valueLimit(c))
      if (signal?.aborted) throw new HttpError(409, 'Execution cancelled before starting')
      const receipt: ToolInvocation = { id: randomUUID(), capabilityId: c.id, version: c.version, workspaceId: c.workspaceId, turnId: ctx.turnId, clientRequestId: requestId, engineId: ctx.engineId, model: ctx.model, input: this.cleanJson(snapshot, valueLimit(c)), output: null, status: 'failed', error: null, durationMs: 0, createdAt: now(), feedback: 'unrated' }
      Object.assign(receipt, Object.fromEntries(Object.entries({ hash: c.hash, rootTaskId: ctx.rootTaskId ?? ctx.turnId ?? undefined, attemptId: ctx.attemptId, retryOf: ctx.retryOf, taskKind: ctx.taskKind, modelProvenance: ctx.modelProvenance ?? 'unknown' }).filter(([, value]) => value !== undefined)))
      try { this.repository.beginInvocation(receipt, binding) } catch { throw new HttpError(409, 'requestId is already bound to another request') }
      const started = performance.now()
      try { const result = await this.execute(c, snapshot, signal); receipt.output = this.cleanJson(result.output, valueLimit(c)); receipt.durationMs = result.durationMs; receipt.status = 'completed' }
      catch (error) { if (error instanceof HttpError && error.status === 429) { this.repository.discardUnstartedInvocation(receipt.id); throw new HttpError(429, this.error(error)) } receipt.error = this.error(error); receipt.durationMs = Math.max(0, performance.now() - started) }
      if (receipt.status === 'completed') { const evidence = this.capabilityStep(ctx, 'capabilities_run', { capabilityId: c.id, version: c.version, output: receipt.output }, receipt.durationMs); if (evidence) receipt.evidence = evidence }
      this.repository.finishInvocation(receipt)
      const current = this.repository.capability(id)
      if (current.version === c.version) { current.lastUsedAt = now(); current.updatedAt = now(); this.repository.saveCapability(current) }
      if (ctx.turnId) this.repository.decision({ capabilityId: id, version: c.version, turnId: ctx.turnId, engineId: ctx.engineId, model: ctx.model, rootTaskId: ctx.rootTaskId, taskKind: ctx.taskKind, modelProvenance: ctx.modelProvenance ?? 'unknown', decision: 'used', reason: null, at: receipt.createdAt })
      this.checkHealth(id, c.version, ctx); this.emit('evolution.invocation', receipt); return receipt
    })
  }
  feedbackInvocation(id: string, value: 'accepted' | 'corrected' | 'unrated'): ToolInvocation { verdict(value); this.available(); const receipt = this.repository.invocation(id); this.workspace(receipt.workspaceId); receipt.feedback = value; receipt.feedbackAt = now(); this.repository.finishInvocation(receipt); this.checkHealth(receipt.capabilityId, receipt.version, receipt); this.emit('evolution.invocation', receipt); return receipt }
  feedbackUsage(id: string, value: 'accepted' | 'corrected' | 'unrated'): CapabilityDetail {
    verdict(value); this.available(); textValue(id, 'usage event id', 200)
    const event = this.repository.usageEvent(id)
    if (!event) throw new HttpError(404, 'Usage event not found')
    this.workspace(event.workspaceId)
    if (event.kind !== 'adopted') throw new HttpError(409, 'Feedback requires a specific adoption event')
    const c = this.current(event.capabilityId)
    if (c.workspaceId !== event.workspaceId) throw new HttpError(409, 'Adoption event workspace does not match the capability')
    event.feedback = value; event.feedbackAt = now(); this.repository.updateUsageEvent(event)
    this.emit('evolution.usage', event)
    return this.get(c.id)
  }
  private health(c: Capability, settledOnly = false): HealthCohort[] {
    return healthCohorts(c, this.repository, settledOnly)
  }
  private checkHealth(id: string, version: number, observed: Pick<CapabilityCallContext, 'engineId' | 'model' | 'taskKind' | 'modelProvenance'>) {
    const { engineId, model, taskKind } = observed
    if (observed.modelProvenance !== 'observed' || ['', 'cli-default', 'unknown'].includes(model.trim().toLowerCase())) return
    const c = this.repository.capability(id); if (c.version !== version || c.status !== 'active') return
    const context = { workspaceId: c.workspaceId, turnId: null, engineId, model, taskKind }
    const active = currentPolicy(c, context)
    if (active?.state === 'paused' || active?.state === 'replaced' || (c.replacesId && !active)) return
    const cohort = healthCohorts(c, this.repository, true, { taskKind, since: active?.at }).find(item => item.engineId === engineId && item.model === model && item.modelProvenance === 'observed'); if (!cohort) return
    const unhealthy = ([['failures', 0.5], ['corrections', 0.4], ['bypasses', 0.6]] as const).find(([name, threshold]) => cohort[name].total >= 5 && (cohort[name].rate ?? 0) >= threshold)
    if (!unhealthy) return
    const indicator = { failures: '执行失败', corrections: '需要纠正', bypasses: '明确跳过' }[unhealthy[0]]
    const metric = cohort[unhealthy[0]]
    const reason = this.redact(`近 30 天内，该范围的 ${metric.total} 次记录中有 ${metric.count} 次${indicator}，已达到暂停条件。`)
    if (c.replacesId && active?.comparisonId) {
      let retained: StoredCapability | undefined
      try {
        const baseline = this.current(c.replacesId)
        this.checkRollback(c, baseline, context, active.comparisonId)
        if (baseline.runtime !== 'uv-python') retained = baseline
      } catch { /* Missing sources, changed versions or expired validation must never re-enable a tool. */ }
      if (retained) {
        this.restoreBaseline(c, retained, context, active.comparisonId, reason)
        return
      }
    }
    const policy: CapabilityPolicy = { version: c.version, hash: c.hash, engineId, model, taskKind, state: 'paused', reason, at: now(), comparisonId: active?.comparisonId }
    c.modelPolicies = [...(c.modelPolicies ?? []), policy]; c.updatedAt = now(); this.repository.saveCapability(c); this.emit('evolution.capability', this.present(c))
  }
  catalog(workspaceId: string): CapabilitySummary[] { this.workspace(workspaceId); return this.repository.catalog(workspaceId).map(({ id, name, summary, kind, status, version, runtime }) => ({ id, name, summary, kind, status, version, ...(runtime ? { runtime } : {}) })) }
  search(workspaceId: string, query: string, limit = 5): CapabilitySummary[] {
    this.workspace(workspaceId)
    if (typeof query !== 'string' || !query.trim() || [...query].length > 512) throw new HttpError(400, 'query must be 1–512 characters')
    if (!Number.isInteger(limit) || limit < 1 || limit > 8) throw new HttpError(400, 'limit must be an integer from 1 to 8')
    const results: CapabilitySummary[] = []
    for (const item of this.repository.search(workspaceId, query, limit)) {
      const summary = { ...item, name: byteSlice(item.name, 120), summary: byteSlice(item.summary, 320) }
      if (Buffer.byteLength(JSON.stringify([...results, summary])) > 8192) break
      results.push(summary)
    }
    return results
  }
  private offer(capabilities: CapabilitySummary[], context: CapabilityCallContext) {
    if (!context.turnId || !capabilities.length) return
    for (const c of capabilities) { this.repository.offer(c.id, c.version, context.turnId); this.usageEvent(this.current(c.id), 'recommended', context) }
    const trace = this.repository.findTrace(context.turnId)
    if (trace?.workspaceId === context.workspaceId) {
      trace.offeredCapabilityIds = [...new Set([...trace.offeredCapabilityIds, ...capabilities.map(c => c.id)])]
      this.repository.saveTrace(trace)
    }
  }
  private async bypass(id: string, reason: string, context: CapabilityCallContext, expectedVersion?: number): Promise<JsonValue> {
    textValue(reason, 'reason', 500)
    const ctx = structuredClone(context)
    return this.serial(id, async () => {
      this.context(ctx)
      const c = this.current(id)
      if (c.workspaceId !== ctx.workspaceId) throw new HttpError(403, 'Capability belongs to a different workspace')
      if (expectedVersion !== undefined && c.version !== expectedVersion) throw new HttpError(409, 'Capability version changed; search or read the current version before bypassing')
      if (c.status === 'archived') throw new HttpError(404, 'Capability is archived')
      if (!ctx.turnId || !this.repository.offered(c.id, c.version, ctx.turnId)) throw new HttpError(409, 'Bypass requires a capability offered or read in this turn')
      this.repository.decision({ capabilityId: c.id, version: c.version, turnId: ctx.turnId, engineId: ctx.engineId, model: ctx.model, rootTaskId: ctx.rootTaskId, taskKind: ctx.taskKind, modelProvenance: ctx.modelProvenance ?? 'unknown', decision: 'bypass', reason: this.redact(reason), at: now() })
      this.usageEvent(c, 'bypass', ctx)
      return { recorded: true }
    })
  }
  async call(name: CapabilityToolName, args: Record<string, unknown>, context: CapabilityCallContext, signal?: AbortSignal): Promise<JsonValue> {
    object(args, 'arguments'); this.context(context)
    if (name === 'capability_search') { keys(args, ['query', 'limit'], 'arguments'); const results = this.search(context.workspaceId, args.query as string, args.limit as number | undefined); this.offer(results, context); return results as unknown as JsonValue }
    let expectedVersion: number | undefined
    if (name === 'capability_invoke') {
      const operation = args.operation
      if (operation !== 'read' && operation !== 'run' && operation !== 'bypass' && operation !== 'scratch' && operation !== 'adopt') throw new HttpError(400, 'operation must be read, run, bypass, adopt or scratch')
      const fields = { read: ['id'], run: ['id', 'version', 'input', 'requestId'], bypass: ['id', 'version', 'reason'], scratch: ['source', 'input', 'inputSchema'], adopt: ['id', 'version', 'evidence'] }
      keys(args, ['operation', ...fields[operation]], 'arguments')
      if (operation === 'adopt') { const detail = await this.adopt(args.id as string, { version: args.version as number, evidence: args.evidence as UsageEvidence }, context); return { recorded: true, id: detail.id, version: detail.version } }
      if (operation === 'scratch' && args.inputSchema !== undefined) assertSchema(args.inputSchema)
      if (operation === 'run' || operation === 'bypass') {
        if (!Number.isSafeInteger(args.version) || (args.version as number) < 1) throw new HttpError(400, 'version must be a positive safe integer')
        expectedVersion = args.version as number
      }
      const { operation: _operation, version: _version, ...parameters } = args
      args = parameters; name = `capabilities_${operation}`
    }
    if (name === 'capabilities_list') { keys(args, [], 'arguments'); const list = this.catalog(context.workspaceId); this.offer(list, context); return list as unknown as JsonValue }
    if (name === 'capabilities_scratch') { keys(args, ['source', 'input', 'inputSchema'], 'arguments'); textValue(args.source, 'source', 65536); jsonValue(args.input, 'input'); const schema = args.inputSchema ?? defaultSchema; assertSchema(schema); try { const result = await this.execute({ source: args.source as string, inputSchema: schema }, args.input, signal); const output = this.cleanJson(result.output), durationMs = result.durationMs, evidence = this.capabilityStep(context, 'capabilities_scratch', { output, durationMs }, durationMs); return { output, durationMs, status: 'completed', ...(evidence ? { evidence } : {}) } as unknown as JsonValue } catch (error) { throw new HttpError(error instanceof HttpError ? error.status : 400, this.error(error)) } }
    if (!['capabilities_read', 'capabilities_run', 'capabilities_bypass'].includes(name)) throw new HttpError(400, 'Unknown capability tool')
    keys(args, name === 'capabilities_read' ? ['id'] : name === 'capabilities_run' ? ['id', 'input', 'requestId'] : ['id', 'reason'], 'arguments')
    textValue(args.id, 'id', 200); const c = this.current(args.id as string)
    if (c.workspaceId !== context.workspaceId) throw new HttpError(403, 'Capability belongs to a different workspace')
    if (c.status === 'archived') throw new HttpError(404, 'Capability is archived')
    if (name === 'capabilities_read') { if (c.status !== 'active' && c.status !== 'melted') throw new HttpError(409, 'Only active or melted capabilities are readable'); this.assertSources(c); this.offer([c], context); this.usageEvent(c, 'read', context); return { id: c.id, name: c.name, kind: c.kind, status: c.status, version: c.version, skillMarkdown: c.skillMarkdown, source: c.source, inputSchema: c.inputSchema as unknown as JsonValue, policy: currentPolicy(c, context) as unknown as JsonValue ?? null, ...(c.kind === 'tool' ? { runtime: c.runtime ?? 'quickjs', runtimeInfo: runtimeInfo(c.runtime) as unknown as JsonValue } : {}) } }
    if (name === 'capabilities_run') return await this.invokeVersion(c.id, args.input as JsonValue, args.requestId as string, context, signal, expectedVersion) as unknown as JsonValue
    return this.bypass(c.id, args.reason as string, context, expectedVersion)
  }
  settings(): EvolutionSettings { this.available(); return this.repository.settings({ ...defaults }) }
  updateSettings(body: Partial<EvolutionSettings>): EvolutionSettings {
    this.available(); object(body, 'settings'); keys(body as Record<string, unknown>, Object.keys(defaults), 'settings')
    const value = { ...this.settings(), ...body }
    if (typeof value.autoForge !== 'boolean' || typeof value.autoPromote !== 'boolean') throw new HttpError(400, 'autoForge and autoPromote must be booleans')
    if (!['codex', 'openai'].includes(value.toolsmithEngine)) throw new HttpError(400, 'toolsmithEngine must be codex or openai')
    for (const [name, min, max] of [['minAcceptedTraces', 3, 20], ['minKnownTokens', 0, 1000000], ['maxJobsPerDay', 1, 10], ['staleDays', 7, 365]] as const) if (!Number.isInteger(value[name]) || value[name] < min || value[name] > max) throw new HttpError(400, `${name} must be an integer from ${min} to ${max}`)
    this.repository.saveSettings(value)
    if (!value.autoForge) for (const job of this.repository.queuedAutomatic()) { job.status = 'cancelled'; job.completedAt = now(); job.error = 'Automatic generation disabled before this job started; retry explicitly to run it manually.'; this.repository.saveJob(job); this.emit('evolution.job', job) }
    this.emit('evolution.settings', value); return value
  }
  createJob(body: { workspaceId: string; kind: 'skill' | 'tool'; traceIds: string[]; parentId?: string | null; runtime?: CapabilityRuntime }): ForgeJob {
    return this.enqueueJob(body, 'manual')
  }
  rebuild(id: string, body: { traceIds?: string[] } = {}): ForgeJob {
    object(body, 'rebuild'); keys(body as Record<string, unknown>, ['traceIds'], 'rebuild'); return this.enqueueRebuild(id, body.traceIds, 'manual')
  }
  private enqueueRebuild(id: string, traceIds: string[] | undefined, origin: 'manual' | 'automatic'): ForgeJob {
    const c = this.current(id)
    if (c.kind !== 'tool' || c.status === 'archived' || !c.parentId) throw new HttpError(409, 'Rebuild requires an unarchived tool with its retained recipe')
    this.assertSources(c)
    const ids = this.traceIds(traceIds ?? c.traceIds, c.workspaceId)
    const traces = ids.map(traceId => this.trace(traceId))
    if (!traces.length || traces.some(trace => trace.status !== 'completed' || trace.outcome === 'partial' || trace.feedback === 'unrated' || !trace.sample || this.options.resolveTurn(trace.turnId).turn.status !== 'completed')) throw new HttpError(409, 'Rebuild needs complete, explicitly assessed evidence including a bounded sample')
    const evidenceDigest = digest({ capabilityId: c.id, version: c.version, hash: c.hash, traces: traces.map(trace => ({ id: trace.id, rootTaskId: trace.rootTaskId ?? trace.id, feedback: trace.feedback, sample: trace.sample, prompt: trace.prompt, steps: trace.steps, engineId: trace.engineId, model: trace.model, modelProvenance: trace.modelProvenance ?? 'unknown' })).sort((a, b) => a.id.localeCompare(b.id)) })
    const previous = this.repository.rebuildJob(c.id, evidenceDigest)
    if (previous) return previous
    const job = this.enqueueJob({ workspaceId: c.workspaceId, kind: 'tool', parentId: c.parentId, traceIds: ids, ...(c.runtime ? { runtime: c.runtime } : {}) }, origin, { replacesId: c.id, evidenceDigest })
    this.repository.saveRebuild(c.id, evidenceDigest, job.id); return job
  }
  private enqueueJob(body: { workspaceId: string; kind: 'skill' | 'tool'; traceIds: string[]; parentId?: string | null; runtime?: CapabilityRuntime }, origin: 'manual' | 'automatic', replacement: Pick<ForgeJob, 'replacesId' | 'evidenceDigest'> = {}): ForgeJob {
    object(body, 'job'); keys(body as unknown as Record<string, unknown>, ['workspaceId', 'kind', 'traceIds', 'parentId', 'runtime'], 'job'); this.workspace(body.workspaceId)
    if (body.kind !== 'skill' && body.kind !== 'tool') throw new HttpError(400, 'Job kind must be skill or tool')
    if (body.runtime !== undefined && (body.kind !== 'tool' || !['quickjs', 'uv-python'].includes(body.runtime))) throw new HttpError(400, 'Only tool jobs may select quickjs or uv-python runtime')
    const ids = this.traceIds(body.traceIds, body.workspaceId)
    if (!ids.length) throw new HttpError(400, 'Toolsmith needs at least one source trace')
    const parentId = body.parentId ?? null
    if (parentId !== null) textValue(parentId, 'parentId', 200)
    if (parentId) { const parent = this.current(parentId); if (parent.kind !== 'skill' || parent.workspaceId !== body.workspaceId || (parent.status !== 'active' && !(origin === 'automatic' && parent.status === 'draft'))) throw new HttpError(400, 'Parent must be an active recipe in this workspace'); this.assertSources(parent) }
    if (body.kind === 'tool' && !parentId) throw new HttpError(400, 'Solid generation requires a parent liquid recipe')
    if (this.repository.queuedCount() >= 100) throw new HttpError(429, 'Toolsmith queue limit reached')
    const job: ForgeJob = { id: randomUUID(), workspaceId: body.workspaceId, kind: body.kind, traceIds: ids, parentId, status: 'queued', engineId: this.settings().toolsmithEngine, createdAt: now(), startedAt: null, completedAt: null, capabilityId: null, error: null, usage: unknownUsage(), ...(body.runtime ? { runtime: body.runtime } : {}), generationDurationMs: null, validationDurationMs: null }
    Object.assign(job, replacement)
    if (origin === 'automatic' || job.replacesId) job.sourceDigest = this.forgeEvidence(job)
    this.repository.saveOriginJob(job, origin); this.emit('evolution.job', job); setImmediate(() => { if (!this.closed) void this.tick().catch(() => {}) }); return job
  }
  async cancelJob(id: string): Promise<ForgeJob> { this.available(); const job = this.repository.job(id); this.workspace(job.workspaceId); if (job.status === 'queued') { job.status = 'cancelled'; job.completedAt = now(); job.error = 'Cancelled by user'; this.repository.saveJob(job); this.emit('evolution.job', job) } else if (job.status === 'running') { this.stoppedJobs.set(id, 'cancelled'); this.activeJob?.controller.abort(new Error('Toolsmith cancelled by user')); this.toolsmith.abort('Toolsmith cancelled by user'); await this.ticking } return this.repository.job(id) }
  retryJob(id: string): ForgeJob { this.available(); const job = this.repository.job(id); this.workspace(job.workspaceId); if (!['failed', 'cancelled', 'interrupted'].includes(job.status)) throw new HttpError(409, 'Only failed, cancelled or interrupted jobs can be retried'); if (this.repository.queuedCount() >= 100) throw new HttpError(429, 'Toolsmith queue limit reached'); job.status = 'queued'; job.startedAt = null; job.completedAt = null; job.error = null; job.capabilityId = null; job.usage = unknownUsage(); delete job.phase; job.generationDurationMs = null; job.validationDurationMs = null; this.repository.saveOriginJob(job, 'manual'); setImmediate(() => { if (!this.closed) void this.tick().catch(() => {}) }); return job }
  private forgeEvidence(job: ForgeJob): string {
    const traces = job.traceIds.map(id => {
      const trace = this.trace(id), source = this.options.resolveTurn(trace.turnId)
      if (source.workspace.id !== job.workspaceId || source.turn.status !== 'completed' || trace.workspaceId !== job.workspaceId || trace.outcome === 'partial') throw new HttpError(409, '来源任务已失效。')
      return { id, root: trace.rootTaskId, family: trace.family, feedback: trace.feedback, sample: trace.sample, model: trace.model, provenance: trace.modelProvenance, steps: trace.steps, prompt: trace.prompt }
    })
    const version = (id: string | null | undefined) => {
      if (!id) return null
      const capability = this.current(id)
      this.assertSources(capability)
      return { id, version: capability.version, hash: capability.hash, status: capability.status }
    }
    return digest({ traces, parent: version(job.parentId), baseline: version(job.replacesId) })
  }
  private forgeSourcesValid(job: ForgeJob): boolean {
    try {
      if (this.repository.automaticJob(job.id) && (!this.settings().autoForge || !job.sourceDigest || job.traceIds.some(id => this.trace(id).feedback !== 'accepted'))) return false
      return job.sourceDigest ? job.sourceDigest === this.forgeEvidence(job) : !job.replacesId
    } catch { return false }
  }
  private discover() {
    const settings = this.settings(); if (!settings.autoForge || this.repository.queuedCount() >= 100) return
    for (const records of this.repository.discoveryGroups()) {
      if (this.repository.queuedCount() >= 100) break
      const traces: ExecutionTrace[] = [], roots = new Set<string>()
      for (const record of records) {
        const trace = JSON.parse(String(record.data)) as ExecutionTrace
        if (trace.outcome === 'partial' || !this.options.workspaceExists(trace.workspaceId)) continue
        const root = trace.rootTaskId ?? trace.id
        if (roots.has(root)) continue
        try { if (this.options.resolveTurn(trace.id).turn.status !== 'completed') continue } catch { continue }
        roots.add(root); traces.push(trace)
        if (traces.length === 20) break
      }
      if (traces.length < settings.minAcceptedTraces) continue
      const known = traces.reduce((sum, trace) => sum + (trace.usage.inputTokens ?? 0) + (trace.usage.outputTokens ?? 0), 0)
      if (known < settings.minKnownTokens) continue
      const workspaceId = traces[0].workspaceId, family = traces[0].family
      const recipe = this.repository.familyRecipe(workspaceId, family)
      const ids = traces.map(trace => trace.id)
      if (!recipe) { if (!this.repository.represented(workspaceId, 'skill', null, ids)) this.enqueueJob({ workspaceId, kind: 'skill', traceIds: ids }, 'automatic'); continue }
      if (recipe.recipeEvidence && recipe.recipeEvidence !== this.recipeEvidence(recipe.traceIds)) continue
      try { this.assertSources(recipe) } catch { continue }
      const accepted = traces.filter(trace => Boolean(this.trustedTrace(trace.id, workspaceId)))
      if (accepted.length < 3) continue
      const samples = accepted.map(trace => trace.id)
      const oldTools = this.repository.capabilities(workspaceId, -1).filter(c => c.kind === 'tool' && c.parentId === recipe.id && c.status !== 'archived' && !c.replacesId)
      if (oldTools.length) {
        for (const old of oldTools) {
          if (old.status !== 'melted' && !(old.modelPolicies ?? []).some(policy => policy.version === old.version && policy.hash === old.hash && policy.state === 'paused')) continue
          const previousEvidence = new Set(old.traceIds)
          // Newly accepted independent evidence may rebuild a retained disabled version. A snapshot is never retried automatically.
          if (!samples.some(id => !previousEvidence.has(id))) continue
          try { this.enqueueRebuild(old.id, samples, 'automatic') } catch { /* Invalid or withdrawn evidence stays reviewable and cannot execute. */ }
        }
        continue
      }
      if (!this.repository.represented(workspaceId, 'tool', recipe.id, samples)) this.enqueueJob({ workspaceId, kind: 'tool', traceIds: samples, parentId: recipe.id }, 'automatic')
    }
  }
  async generateDraft(id: string, request: Omit<ForgeRequest, 'signal'>): Promise<ForgeResult> {
    this.available()
    const generated = await this.toolsmith.generateDraft(id, request, this.options.generate)
    object(generated, 'Generator result'); keys(generated as unknown as Record<string, unknown>, ['document', 'usage'], 'Generator result')
    const document = forgeDocument(generated.document, request.kind)
    if ((document.runtime ?? 'quickjs') !== (request.runtime ?? 'quickjs')) throw new HttpError(400, 'Generated document runtime must match the requested runtime')
    return { document, usage: usage(generated.usage) }
  }
  private phase(job: ForgeJob, phase: 'generate' | 'validate', status: 'started' | 'completed' | 'failed', durationMs?: number, error?: string) {
    job.phase = phase
    if (durationMs !== undefined) job[phase === 'generate' ? 'generationDurationMs' : 'validationDurationMs'] = durationMs
    this.repository.saveJob(job); this.emit('evolution.job', job)
    this.emit('evolution.phase', { jobId: job.id, workspaceId: job.workspaceId, phase, status, label: `[toolsmith:${phase}]`, ...(durationMs === undefined ? {} : { durationMs }), ...(error === undefined ? {} : { error }) })
  }
  tick(): Promise<void> {
    if (this.closed) return Promise.resolve()
    if (this.ticking) return this.ticking
    this.ticking = Promise.resolve().then(async () => {
      if (this.closed || this.toolsmith.active || !(this.options.isIdle?.() ?? false)) return
      this.discover()
      if (!(this.options.isIdle?.() ?? false) || this.repository.attempts(now().slice(0, 10)) >= this.settings().maxJobsPerDay) return
      const job = this.repository.nextQueued(this.settings().autoForge); if (!job) return
      if (!this.forgeSourcesValid(job)) {
        job.status = 'cancelled'; job.completedAt = now(); job.error = '来源、版本或后台授权已变化，已取消生成。'
        this.repository.saveJob(job); this.emit('evolution.job', job); return
      }
      job.status = 'running'; job.startedAt = now(); job.completedAt = null; job.error = null; this.repository.beginAttempt(job); this.emit('evolution.job', job)
      const controller = new AbortController(); this.activeJob = { id: job.id, controller }
      const deadline = setTimeout(() => { controller.abort(new Error('Toolsmith exceeded its 120 second deadline')); this.toolsmith.abort('Toolsmith exceeded its 120 second deadline') }, 120000); deadline.unref()
      let phaseStarted = performance.now(), phaseFinished = false
      try {
        this.phase(job, 'generate', 'started')
        this.workspace(job.workspaceId)
        const traces = job.traceIds.map(id => this.trace(id)), recipe = job.parentId ? this.current(job.parentId) : null
        // Discovery may continue from the accepted traces, without feeding unreviewed recipe text to another model.
        const parent = recipe?.status === 'active' ? this.present(recipe) : null
        const previous = job.replacesId ? this.current(job.replacesId) : null
        const baseline = previous ? { id: previous.id, version: previous.version, hash: previous.hash, name: previous.name, source: previous.source, inputSchema: previous.inputSchema, runtime: previous.runtime } : undefined
        const generated = await this.generateDraft(job.id, { kind: job.kind, traces, parent, baseline, engineId: job.engineId, ...(job.runtime ? { runtime: job.runtime } : {}) })
        job.usage = generated.usage
        this.phase(job, 'generate', 'completed', performance.now() - phaseStarted); phaseFinished = true
        if (controller.signal.aborted) throw controller.signal.reason
        if (this.closed || this.stoppedJobs.has(job.id) || !(this.options.isIdle?.() ?? false)) throw new Error('Toolsmith interrupted before publishing its draft')
        if (!this.forgeSourcesValid(job)) { this.stoppedJobs.set(job.id, 'cancelled'); throw new Error('生成期间来源、版本或授权发生变化，已停止发布。') }
        const document = generated.document
        const family = traces.every(trace => trace.family === traces[0].family) ? traces[0].family : ''
        const capability = await this.storeDraft({ ...document, workspaceId: job.workspaceId, kind: job.kind, traceIds: job.traceIds, parentId: job.parentId, family,
          ...(previous ? { sourceIds: previous.sourceIds, originalTaskId: previous.originalTaskId, tests: previous.tests.filter(test => test.provenance === 'user').map(({ name, input, expected }) => ({ name, input, expected })) } : {}),
        }, true)
        if (job.replacesId) { const candidate = this.current(capability.id), baseline = this.current(job.replacesId); candidate.replacesId = baseline.id; candidate.replacesVersion = baseline.version; this.repository.saveCapability(candidate); this.emit('evolution.capability', this.present(candidate)) }
        job.capabilityId = capability.id
        // Native source remains a reviewable draft. Generation can neither approve nor execute it.
        if (job.kind === 'tool' && capability.runtime !== 'uv-python' && capability.tests.length) {
          phaseStarted = performance.now(); phaseFinished = false; this.phase(job, 'validate', 'started')
          const validated = await this.validateDraft(capability.id, controller.signal)
          if (controller.signal.aborted) throw controller.signal.reason
          if (this.closed || this.stoppedJobs.has(job.id) || !(this.options.isIdle?.() ?? false)) throw new Error('Toolsmith interrupted during validation')
          const trusted = traces.filter(trace => this.trustedTrace(trace.id, job.workspaceId))
          const roots = new Set(trusted.map(trace => trace.rootTaskId ?? trace.id))
          const inputs = new Set(trusted.map(trace => digest(trace.sample!.input)))
          if (!job.replacesId && this.settings().autoPromote && validated.validation?.passed && validated.validation.historicalSamples >= 3 && roots.size >= 3 && inputs.size >= 3 && this.forgeSourcesValid(job)) await this.promote(capability.id)
          const validationError = validated.validation?.passed ? undefined : 'Trusted validation samples did not pass'
          this.phase(job, 'validate', validationError ? 'failed' : 'completed', performance.now() - phaseStarted, validationError); phaseFinished = true
          if (validationError) throw new Error(validationError)
        }
        job.status = 'completed'; job.completedAt = now()
      } catch (error) {
        job.status = this.stoppedJobs.get(job.id) ?? (this.closed ? 'interrupted' : 'failed'); job.error = `[toolsmith:${job.phase ?? 'generate'}] ${this.error(controller.signal.aborted ? controller.signal.reason : error)}`; job.completedAt = now()
        if (!phaseFinished) this.phase(job, job.phase ?? 'generate', 'failed', performance.now() - phaseStarted, job.error)
      }
      finally { clearTimeout(deadline); this.activeJob = null; this.stoppedJobs.delete(job.id); this.repository.saveJob(job); this.emit('evolution.job', job) }
    }).finally(() => { this.ticking = null })
    return this.ticking
  }
  preempt(): void { const active = this.activeJob; if (active) { this.stoppedJobs.set(active.id, 'interrupted'); active.controller.abort(new Error('Toolsmith interrupted by foreground execution')); this.toolsmith.abort('Toolsmith interrupted by foreground execution') } }
  async preemptAndDrain(): Promise<void> {
    this.preempt()
    let timer: NodeJS.Timeout | undefined
    try {
      await Promise.race([
        (async () => { await this.ticking; await this.toolsmith.drain() })(),
        new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new HttpError(503, 'Toolsmith cleanup did not settle within 5 seconds; foreground execution must wait until its callback finishes.')), 5000) }),
      ])
    } finally { if (timer) clearTimeout(timer) }
  }
  isBusy(): boolean { return this.activeJob !== null || this.toolsmith.active !== null }
  close(): Promise<void> {
    if (this.closePromise) return this.closePromise
    this.closed = true; clearInterval(this.timer); this.activeJob?.controller.abort(new Error('Toolsmith interrupted by shutdown')); this.toolsmith.abort('Toolsmith interrupted by shutdown'); for (const controller of this.executions) controller.abort(new Error('Evolution service shutdown'))
    this.closePromise = (async () => {
      await this.ticking?.catch(() => {})
      try { await this.toolsmith.drain() }
      finally { await Promise.allSettled([...this.runtimeTasks]); await Promise.allSettled([...this.locks.values()]); this.repository.close() }
    })()
    return this.closePromise
  }
}
