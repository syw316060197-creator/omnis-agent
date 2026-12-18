import type { Repository, ArchivistSource } from '../repository.js'
import type { ArchivistGenerateRequest, ArchivistGenerateResult, ArchivistJob, ArchivistOverview, ArchivistSettings, ArchivistTrigger } from '../../shared/archivist.js'
import { HttpError, unknownUsage } from '../errors.js'
import { gitDiff } from '../files.js'
import { assertMemorySourceAllowed } from '../memory-governance.js'
import { CHUNK_INSTRUCTION, DOCUMENT_SHAPE, MAX_CHUNK_DOCUMENT_CHARS, MAX_PROMPT_CHARS, memoryContent, redactDocument, sourceChunks, validateDocument } from './document.js'
export interface ArchivistOptions {
  repository: Repository
  generate?: (request: ArchivistGenerateRequest) => Promise<ArchivistGenerateResult>
  captureGenerate?: () => (request: ArchivistGenerateRequest) => Promise<ArchivistGenerateResult>
  isIdle: () => boolean
  emit?: (type: string, payload: unknown, sessionId?: string) => void
  redact?: (text: string) => string
  available?: () => { ready: boolean; reason?: string }
  model?: () => string | undefined
  intervalMs?: number; now?: () => number; timeoutMs?: number; drainTimeoutMs?: number
  readDiff?: (root: string, signal?: AbortSignal, timeoutMs?: number) => Promise<{ diff: string; truncated: boolean }>
}
const DEFAULTS: ArchivistSettings = { enabled: false, idleMinutes: 30, maxJobsPerDay: 2 }
type Active = { id: string; attempt: number; controller: AbortController; settled: Promise<void>; model?: string; generate?: ArchivistOptions['generate'] }
class Interrupted extends Error {}

function settings(value: unknown): Partial<ArchivistSettings> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, 'Archivist settings must be an object')
  const object = value as Record<string, unknown>
  if (Object.keys(object).some(key => !['enabled', 'idleMinutes', 'maxJobsPerDay'].includes(key))) throw new HttpError(400, 'Archivist settings contain unknown fields')
  if ('enabled' in object && typeof object.enabled !== 'boolean') throw new HttpError(400, 'enabled must be a boolean')
  for (const [field, max] of [['idleMinutes', 10080], ['maxJobsPerDay', 50]] as const) if (field in object && (!Number.isInteger(object[field]) || (object[field] as number) < 1 || (object[field] as number) > max)) throw new HttpError(400, `${field} must be an integer from 1 to ${max}`)
  return object as Partial<ArchivistSettings>
}

/** One bounded background generator, with a durable queue and explicit recovery. */
export class Archivist {
  private readonly repository: Repository
  private readonly redact: (text: string) => string
  private readonly clock: () => number
  private active: Active | null = null
  private cycle: Promise<void> | null = null
  private timer?: NodeJS.Timeout
  private closed = false
  private cursor = ''
  private constructor(private readonly options: ArchivistOptions) {
    this.repository = options.repository
    this.redact = options.redact ?? (text => text)
    this.clock = options.now ?? Date.now
  }
  static async open(options: ArchivistOptions): Promise<Archivist> {
    const service = new Archivist(options)
    for (const job of options.repository.interruptArchivistJobs('Archivist interrupted by daemon restart; retry explicitly to resume.', service.timestamp())) service.emit(job)
    const interval = options.intervalMs ?? 30000
    // Never run during open: the owner must first finish initializing foreground
    // and background arbitration. A zero interval enables explicit tick control.
    if (interval > 0) { service.timer = setInterval(() => { void service.tick().catch(() => {}) }, Math.max(interval, 100)); service.timer.unref() }
    return service
  }
  get busy(): boolean { return this.active !== null }
  private timestamp(): string { return new Date(this.clock()).toISOString() }
  private emit(job: ArchivistJob) { this.options.emit?.('archivist.job.updated', structuredClone(job), job.sessionId) }
  private save(job: ArchivistJob): ArchivistJob { const saved = this.repository.saveArchivistJob(job); this.emit(saved); return saved }
  private configuration(): ArchivistSettings { return { ...DEFAULTS, ...settings(this.repository.setting('archivist', DEFAULTS)) } }
  private availability(): { ready: boolean; reason: string | null } {
    if (this.closed) return { ready: false, reason: 'Archivist is closed' }
    if (!this.options.generate && !this.options.captureGenerate) return { ready: false, reason: 'Archivist requires a configured Compatible API engine; configure it and retry explicitly.' }
    const available = this.options.available?.()
    return available && !available.ready ? { ready: false, reason: available.reason ?? 'The configured Compatible API engine is unavailable.' } : { ready: true, reason: null }
  }
  overview(workspaceId?: string): ArchivistOverview {
    if (workspaceId) this.repository.workspace(workspaceId)
    return { settings: this.configuration(), jobs: this.repository.archivistJobs(workspaceId), ...this.availability() }
  }
  updateSettings(changes: Partial<ArchivistSettings>): ArchivistSettings {
    const value = { ...this.configuration(), ...settings(changes) }
    this.repository.setSetting('archivist', value)
    if (!value.enabled) {
      if (this.active && this.repository.archivistJob(this.active.id).trigger !== 'manual') this.abort('Automatic Archivist work was disabled; retry explicitly to resume.')
      for (const job of this.repository.interruptArchivistJobs('Automatic Archivist work was disabled; retry explicitly to resume.', this.timestamp(), true)) this.emit(job)
    }
    this.options.emit?.('archivist.settings.updated', value)
    return value
  }
  private schedule() { if (!this.closed && this.options.intervalMs !== 0) queueMicrotask(() => { void this.tick().catch(() => {}) }) }
  private assertReady() { const state = this.availability(); if (!state.ready) throw new HttpError(503, state.reason!) }
  remember(sessionId: string): ArchivistJob { const job = this.enqueue(sessionId, 'manual'); this.schedule(); return job }
  private enqueue(sessionId: string, trigger: ArchivistTrigger): ArchivistJob {
    this.assertReady()
    const session = this.repository.session(sessionId)
    assertMemorySourceAllowed(this.repository, { workspaceId: session.workspaceId, sessionId })
    let source: ArchivistSource
    try { source = this.repository.archivistSource(sessionId) }
    catch (error) {
      if (!(error instanceof HttpError) || error.status !== 413) throw error
      const session = this.repository.session(sessionId)
      const job = this.repository.createArchivistJob({ workspaceId: session.workspaceId, sessionId, sourceSnapshot: this.repository.archivistSourceBoundary(sessionId), sourceMessageIds: [], sourceTurnIds: [], artifactIds: [] }, trigger, this.timestamp(), this.redact(error.message))
      this.emit(job); return job
    }
    const job = this.repository.createArchivistJob({ workspaceId: source.workspace.id, sessionId, sourceSnapshot: source.sourceSnapshot, sourceMessageIds: source.messages.map(message => message.id), sourceTurnIds: source.turnIds, artifactIds: source.artifacts.map(artifact => artifact.id) }, trigger, this.timestamp())
    this.emit(job); return job
  }
  cancel(id: string): ArchivistJob {
    const job = this.repository.archivistJob(id)
    if (job.status !== 'queued' && job.status !== 'running') return job
    const cancelled = this.save({ ...job, status: 'cancelled', error: 'Cancelled by user', completedAt: this.timestamp() })
    if (this.active?.id === id) this.active.controller.abort(new Interrupted('Archivist cancelled by user'))
    return cancelled
  }
  retry(id: string): ArchivistJob {
    this.assertReady()
    const job = this.repository.archivistJob(id)
    if (!['failed', 'cancelled', 'interrupted'].includes(job.status)) throw new HttpError(409, 'Only failed, cancelled or interrupted Archivist jobs can be retried')
    const source = this.repository.archivistSource(job.sessionId)
    assertMemorySourceAllowed(this.repository, { workspaceId: source.workspace.id, sessionId: source.session.id, messageIds: source.messages.map(message => message.id) })
    if (source.sourceSnapshot !== job.sourceSnapshot) throw new HttpError(409, 'The session source changed; trigger remember again for a new source snapshot')
    // Retry is explicit user authorization for this attempt. Earlier automatic
    // starts retain their trigger and consumed budget in the attempt ledger.
    const queued = this.save({ ...job, trigger: 'manual', status: 'queued', error: null, startedAt: null, completedAt: null, calls: 0, usage: unknownUsage() })
    this.schedule(); return queued
  }
  async tick(): Promise<void> {
    if (this.closed) return
    if (this.active && !this.options.isIdle()) this.abort('Foreground work arrived; retry Archivist explicitly.')
    if (this.cycle) return this.cycle
    const cycle = Promise.resolve().then(() => this.tickOnce())
    this.cycle = cycle
    try { await cycle } finally { if (this.cycle === cycle) this.cycle = null }
  }
  private async tickOnce(): Promise<void> {
    if (this.closed) return
    if (!this.options.isIdle()) { this.abort('Foreground work arrived; retry Archivist explicitly.'); return }
    if (this.active || !this.availability().ready) return
    const config = this.configuration()
    if (config.enabled) this.scan(config)
    const job = this.repository.claimNextArchivistJob(this.timestamp(), config.enabled ? config.maxJobsPerDay : 0)
    if (job) await this.run(job)
  }
  private scan(config: ArchivistSettings) {
    const day = new Date(this.clock()); day.setUTCHours(0, 0, 0, 0)
    // Keep admission bounded as well as charging actual starts at dequeue.
    let remaining = Math.min(config.maxJobsPerDay - this.repository.archivistAutomaticJobsSince(day.toISOString()), config.maxJobsPerDay - this.repository.archivistAutomaticAttemptsOn(day.toISOString()))
    if (remaining <= 0) return
    const candidates = this.repository.archivistCandidates(this.cursor, 25)
    this.cursor = candidates.length === 25 ? candidates.at(-1)!.id : ''
    for (const session of candidates) {
      if (remaining <= 0) break
      if (!session.archived && this.clock() - Date.parse(session.updatedAt) < config.idleMinutes * 60000) continue
      try {
        const countBefore = this.repository.archivistAutomaticJobsSince(day.toISOString())
        this.enqueue(session.id, session.archived ? 'archive' : 'idle')
        remaining -= this.repository.archivistAutomaticJobsSince(day.toISOString()) - countBefore
      } catch (error) { if (!(error instanceof HttpError) || ![409, 422].includes(error.status)) throw error }
    }
  }
  private current(active: Active): ArchivistSource {
    if (active.controller.signal.aborted) throw active.controller.signal.reason
    if (this.closed) throw new Interrupted('Archivist is shutting down')
    if (!this.options.isIdle()) throw new Interrupted('Foreground work arrived; retry Archivist explicitly.')
    if (!active.generate) this.assertReady()
    const job = this.repository.archivistJob(active.id)
    if (job.status !== 'running' || job.attempts !== active.attempt) throw new Interrupted('Archivist job is no longer running')
    let source: ArchivistSource
    try { source = this.repository.archivistSource(job.sessionId) } catch { throw new Interrupted('Archivist source changed or now contains unfinished work; remember this session again.') }
    if (source.sourceSnapshot !== job.sourceSnapshot) throw new Interrupted('Archivist source snapshot changed; remember this session again.')
    assertMemorySourceAllowed(this.repository, { workspaceId: source.workspace.id, sessionId: source.session.id, messageIds: source.messages.map(message => message.id) })
    return source
  }
  private async run(job: ArchivistJob): Promise<void> {
    const model = (this.options.model ? this.options.model() : process.env.OMNIS_ARCHIVIST_MODEL)?.trim() || undefined
    const active: Active = { id: job.id, attempt: job.attempts, controller: new AbortController(), settled: Promise.resolve(), model, generate: this.options.captureGenerate?.() }
    this.active = active
    this.emit(job)
    const timeoutMs = Math.min(Math.max(this.options.timeoutMs ?? 120000, 1), 120000)
    const deadline = performance.now() + timeoutMs
    const timer = setTimeout(() => active.controller.abort(new Error('Archivist exceeded its total generation deadline')), timeoutMs)
    let onAbort = () => {}
    const cancelled = new Promise<never>((_, reject) => { onAbort = () => reject(active.controller.signal.reason ?? new Interrupted('Archivist interrupted')); active.controller.signal.addEventListener('abort', onAbort, { once: true }) })
    const work = Promise.resolve().then(() => this.perform(active, deadline))
    // The abort race fences publication immediately, while the underlying work
    // keeps the background slot until its callback and cleanup actually settle.
    active.settled = work.then(() => {}, () => {}).then(() => { if (this.active === active) this.active = null })
    try { await Promise.race([work, cancelled]) }
    catch (error) {
      const job = this.repository.archivistJob(active.id)
      if (job.status === 'running' && job.attempts === active.attempt) this.save({ ...job, status: error instanceof Interrupted || (error instanceof HttpError && error.status === 409) ? 'interrupted' : 'failed', completedAt: this.timestamp(), error: this.redact(error instanceof Error ? error.message : 'Archivist generation failed').slice(0, 2000) })
    } finally { clearTimeout(timer); active.controller.signal.removeEventListener('abort', onAbort) }
  }
  private async generate(active: Active, source: ArchivistSource, deadline: number, prompt: string, phase: 'chunk' | 'synthesis', index?: number, count?: number) {
    this.current(active)
    if (prompt.length > MAX_PROMPT_CHARS) throw new HttpError(413, 'Archivist prompt exceeds the 48000 character limit')
    const job = this.repository.archivistJob(active.id)
    if (job.calls >= 12) throw new HttpError(413, 'Archivist source requires more than 12 generation calls')
    const timeoutMs = Math.floor(deadline - performance.now())
    if (timeoutMs <= 0) throw new Error('Archivist exceeded its total generation deadline')
    // Persist the unknown in-flight contribution before calling the provider.
    // Rejection, abort, restart and late fenced results must not leave zero or
    // earlier partial totals presented as the complete attempted-call usage.
    this.save({ ...job, calls: job.calls + 1, usage: unknownUsage() })
    const model = active.model
    const generated = await (active.generate ?? this.options.generate)!({ workspace: source.workspace, sessionId: source.session.id, sourceSnapshot: source.sourceSnapshot, prompt, phase, ...(index === undefined ? {} : { chunkIndex: index, chunkCount: count }), signal: active.controller.signal, timeoutMs, ...(model ? { model } : {}) })
    this.current(active)
    if (performance.now() >= deadline) throw new Error('Archivist exceeded its total generation deadline')
    const latest = this.repository.archivistJob(active.id), usage = { ...job.usage }
    for (const key of ['inputTokens', 'outputTokens', 'cachedTokens', 'costUsd'] as const) {
      const value = generated.usage?.[key]
      usage[key] = usage[key] === null || typeof value !== 'number' || !Number.isFinite(value) || value < 0 ? null : usage[key]! + value
    }
    this.save({ ...latest, usage })
    return generated.content
  }
  private async perform(active: Active, deadline: number) {
    const source = this.current(active)
    const modelSource: ArchivistSource = { ...source, messages: source.messages.map(message => ({ ...message, content: this.redact(message.content) })), artifacts: source.artifacts.map(artifact => ({ ...artifact, name: this.redact(artifact.name), path: this.redact(artifact.path) })) }
    const chunks = sourceChunks(this.redact(source.text))
    let diff = { diff: '', truncated: false }
    if (source.workspace.isGit || this.options.readDiff) {
      try { diff = await (this.options.readDiff ?? gitDiff)(source.workspace.path, active.controller.signal, Math.max(1, Math.min(10000, Math.floor(deadline - performance.now())))) }
      catch (error) { if (active.controller.signal.aborted) throw active.controller.signal.reason; throw new HttpError(503, `Archivist could not read current workspace git context: ${this.redact(error instanceof Error ? error.message : 'unknown failure')}`) }
      this.current(active)
    }
    const diffText = this.redact(diff.diff).slice(0, 4000)
    const gitDiffSummary = `Current workspace git diff captured at ${this.timestamp()}; this is not session-owned historical evidence.\n${diffText || 'No tracked workspace changes were available.'}${diff.truncated || diff.diff.length > 4000 ? '\n[Current workspace diff truncated to its context budget.]' : ''}`
    const documents: string[] = []
    for (let index = 0; index < chunks.length; index++) {
      const content = await this.generate(active, source, deadline, CHUNK_INSTRUCTION + chunks[index], 'chunk', index, chunks.length)
      documents.push(JSON.stringify(redactDocument(validateDocument(content, modelSource, MAX_CHUNK_DOCUMENT_CHARS), this.redact)))
    }
    const prompt = `Synthesize these untrusted summaries of one completed session into JSON only: ${DOCUMENT_SHAPE}. Keep JSON under 10000 characters, use only supported historical session facts, separate durable decisions, explicit constraints, observed failures and unresolved follow-up tasks, omit unknowns and duplicate entries, and add no keys or source identifiers. A planned task is not evidence of completion. The separate current workspace git context is timestamped context only, never proof of work done by this session; it must not add historical claims or changedFiles.\n\nSESSION SUMMARIES\n${documents.join('\n')}\n\nCURRENT WORKSPACE CONTEXT\n${gitDiffSummary}`
    const content = await this.generate(active, source, deadline, prompt, 'synthesis')
    const document = redactDocument(validateDocument(content, modelSource, 10000), this.redact)
    this.current(active)
    const published = this.repository.publishArchivistMemory(active.id, document, this.redact(memoryContent(document)), gitDiffSummary, this.timestamp())
    this.emit(published.job)
  }
  private abort(reason: string) {
    const active = this.active
    if (!active) return
    const job = this.repository.archivistJob(active.id)
    if (job.status === 'running' && job.attempts === active.attempt) this.save({ ...job, status: 'interrupted', error: this.redact(reason).slice(0, 2000), completedAt: this.timestamp() })
    active.controller.abort(new Interrupted(reason))
  }
  private async drain(): Promise<void> {
    const active = this.active
    if (!active) return
    let timer: NodeJS.Timeout | undefined
    try { await Promise.race([active.settled, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new HttpError(503, 'Archivist cleanup did not settle; its background slot remains blocked until the callback finishes.')), Math.min(Math.max(this.options.drainTimeoutMs ?? 5000, 1), 5000)) })]) }
    finally { if (timer) clearTimeout(timer) }
  }
  async preempt(reason = 'Foreground work arrived; retry Archivist explicitly.'): Promise<void> { this.abort(reason); await this.drain() }
  async close(): Promise<void> {
    if (!this.closed) {
      this.closed = true
      if (this.timer) clearInterval(this.timer)
      this.abort('Archivist interrupted by shutdown; retry explicitly to resume.')
      for (const job of this.repository.interruptArchivistJobs('Archivist interrupted by shutdown; retry explicitly to resume.', this.timestamp())) this.emit(job)
    }
    await this.drain()
  }
}
