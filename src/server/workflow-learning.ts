import { createHash } from 'node:crypto'
import type { CapabilityDraft } from '../shared/evolution.js'
import type { WorkflowAttempt, WorkflowNode, WorkflowRun } from '../shared/workflows.js'
import type { Message, Session, Turn } from '../shared/types.js'
import type { WorkflowConfirmedSkillUse, WorkflowEffectivenessEvidence, WorkflowLearningGap, WorkflowLearningOverview, WorkflowLearningReviewRequest, WorkflowLearningSource, WorkflowMethodContext, WorkflowRememberRequest, WorkflowReuseEvidence, WorkflowSkillDraft } from '../shared/workflow-learning.js'
import { workflowSkillDraftLimitProblem, WORKFLOW_SKILL_RECIPE_LIMITS } from '../shared/workflow-learning.js'
import { HttpError } from './errors.js'
import { memoryEvidenceSourceId } from './memory-source-id.js'

const KEY = 'workflowLearning.v1'
const MAX_WORKSPACES = 200, MAX_DRAFTS = 100, MAX_SOURCES = 2000, MAX_SOURCE_TEXT_BYTES = 6000, MAX_GAP_SOURCES = 40
const now = () => new Date().toISOString()
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const record = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const normalized = (value: string) => value.normalize('NFKC').toLocaleLowerCase().replace(/[\p{P}\p{Z}\s]+/gu, ' ').trim()
const stamp = (value: unknown) => typeof value === 'string' && value.length <= 100 ? value : ''

interface RepositoryPort {
  workspace(id: string): unknown
  workflowRunsForWorkspace(workspaceId: string): WorkflowRun[]
  setting<T>(key: string, fallback: T): T
  setSetting(key: string, value: unknown): void
  session?(id: string): Session
  getTurn?(id: string): Turn
  messages?(sessionId: string, limit?: number): Message[]
  memoryTaskRoot?(turnId: string): { turnId: string; sessionId: string }
}
/** The workshop can only receive liquid Markdown recipes through this service. */
interface WorkshopPort {
  create(draft: CapabilityDraft): Promise<{ id: string }>
  recentRecipeReads?(workspaceId: string): WorkflowConfirmedSkillUse[]
  invalidateSources?(workspaceId: string, sourceIds: string[], reason: string): unknown
}
export interface WorkflowMemoryEvidence {
  memoryId: string; workspaceId: string; sessionId: string; sourceMessageId: string | null; layer: string; text: string
  originTaskId?: string; sourceTurnId?: string; sourceSnapshot?: string; sourceRevisionId?: string
}
export interface WorkflowLearningOptions { memoryEvidence?: (workspaceId: string) => WorkflowMemoryEvidence[] }
type EventSink = (type: string, payload: unknown, sessionId?: string) => void
interface ObservedMethod { source: WorkflowLearningSource; fingerprint: string; snapshotFingerprint?: string }
interface SourceWithdrawal { sourceId: string; originalTaskId: string; at: string; reason: string; dependenciesInvalidatedFingerprint?: string }
interface CaptureRequest { requestId: string; sessionId: string; turnId: string }
interface StateRow { workspaceId: string; drafts: WorkflowSkillDraft[]; observedSources: ObservedMethod[]; withdrawals: SourceWithdrawal[]; captureRequests: CaptureRequest[] }
interface State { workspaces: StateRow[] }
interface Evidence { sources: WorkflowLearningSource[]; gaps: WorkflowLearningGap[]; fingerprints: Map<string, string> }
interface SourceGroup { key: string; title: string; sources: WorkflowLearningSource[]; fingerprints: Map<string, string> }

function boundedText(value: string, bytes: number): string {
  let result = '', used = 0
  for (const character of value) {
    const size = Buffer.byteLength(character)
    if (used + size > bytes) break
    result += character; used += size
  }
  return result
}
function checkedText(value: unknown, name: string, maximum = 200): string {
  if (typeof value !== 'string' || !value.trim() || value.length > maximum || value.includes('\0')) throw new HttpError(400, `${name} must contain 1–${maximum} characters`)
  return value.trim()
}
function body(value: unknown, names: string[], name: string): Record<string, unknown> {
  if (!record(value) || Object.keys(value).some(key => !names.includes(key))) throw new HttpError(400, `${name} must be an object containing only supported fields`)
  return value
}
function stringArray(value: unknown): value is string[] { return Array.isArray(value) && value.length <= MAX_GAP_SOURCES && value.every(item => typeof item === 'string' && item.length <= 200) && new Set(value).size === value.length }
function validSourceSnapshots(value: unknown, sourceIds: string[]): boolean {
  return value === undefined || Array.isArray(value) && value.length === sourceIds.length
    && value.every(item => record(item) && typeof item.id === 'string' && sourceIds.includes(item.id) && typeof item.fingerprint === 'string' && /^[a-f0-9]{64}$/.test(item.fingerprint))
    && new Set(value.map(item => item.id)).size === value.length
}
function methodContext(value: Partial<WorkflowMethodContext>, fallback: WorkflowMethodContext): WorkflowMethodContext {
  return Object.fromEntries((['intent', 'inputs', 'outputs', 'permissions'] as const).map(key => [key, typeof value[key] === 'string' ? value[key]!.trim() : fallback[key]])) as unknown as WorkflowMethodContext
}
function contextKey(workspaceId: string, context: WorkflowMethodContext): string { return hash([workspaceId, ...(['intent', 'inputs', 'outputs', 'permissions'] as const).map(key => normalized(context[key]))]) }
/** Keep actual procedural excerpts; local discovery never invents missing steps. */
export function extractWorkflowMethodSteps(text: string): string[] {
  const candidates = text.split(/\r?\n/).map(line => /^(?:\s*(?:[-*+]\s+|\d+[.)、]\s*|[一二三四五六七八九十]+[、．.]\s*))(.*)$/.exec(line)?.[1]?.trim()).filter((value): value is string => !!value)
  return [...new Set(candidates)].slice(0, 12).map(value => boundedText(value, 1000))
}
export function workflowTurnHasLearningEvidence(turn: Turn, reply: string): boolean {
  return !turn.localAction && turn.taskKind !== 'diagnostic' && ['completed', 'failed', 'cancelled', 'interrupted'].includes(turn.status) && (extractWorkflowMethodSteps(reply).length >= 2 || Boolean(turn.error?.trim()) || turn.acceptance?.status === 'accepted' || turn.acceptance?.status === 'rejected')
}
function parameterized(value: string): string {
  return value.replace(/[A-Z]:[\\/][^\s，。；;]+/gi, '{path}').replace(/https?:\/\/[^\s，。；;]+/gi, '{url}').replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi, '{email}')
}
function validDraft(value: unknown, workspaceId: string): value is WorkflowSkillDraft {
  if (!record(value) || value.workspaceId !== workspaceId || typeof value.id !== 'string' || typeof value.gapId !== 'string') return false
  return typeof value.name === 'string' && typeof value.summary === 'string' && typeof value.skillMarkdown === 'string'
    && value.name.length <= 1000 && value.summary.length <= 5000 && value.skillMarkdown.length <= 20000
    && stringArray(value.sourceIds) && value.sourceIds.length > 0 && stringArray(value.successSourceIds) && stringArray(value.failureSourceIds)
    && typeof value.sourceFingerprint === 'string' && /^[a-f0-9]{64}$/.test(value.sourceFingerprint)
    && validSourceSnapshots(value.sourceSnapshots, value.sourceIds)
    && Array.isArray(value.reuseEvidence) && value.reuseEvidence.length <= 10
    && ['pending', 'dismissed', 'saved'].includes(String(value.reviewState))
    && typeof value.createdAt === 'string' && typeof value.updatedAt === 'string'
    && (value.creationStatus === undefined || ['creating', 'created', 'interrupted'].includes(String(value.creationStatus)))
}
function loadState(value: unknown): State {
  if (!record(value) || !Array.isArray(value.workspaces)) return { workspaces: [] }
  const seen = new Set<string>()
  return { workspaces: value.workspaces.filter((row): row is Record<string, unknown> => {
    if (!record(row) || typeof row.workspaceId !== 'string' || !row.workspaceId || seen.has(row.workspaceId) || !Array.isArray(row.drafts)) return false
    seen.add(row.workspaceId); return true
  }).slice(0, MAX_WORKSPACES).map(row => ({ workspaceId: row.workspaceId as string, drafts: (row.drafts as unknown[]).filter(value => validDraft(value, row.workspaceId as string)).slice(0, MAX_DRAFTS),
    observedSources: Array.isArray(row.observedSources) ? row.observedSources.filter((item): item is ObservedMethod => record(item) && record(item.source) && item.source.workspaceId === row.workspaceId && typeof item.source.id === 'string' && typeof item.source.text === 'string' && typeof item.fingerprint === 'string').slice(0, MAX_SOURCES) : [],
    withdrawals: Array.isArray(row.withdrawals) ? row.withdrawals.filter((item): item is SourceWithdrawal => record(item) && typeof item.sourceId === 'string' && typeof item.originalTaskId === 'string' && typeof item.at === 'string' && typeof item.reason === 'string' && (item.dependenciesInvalidatedFingerprint === undefined || typeof item.dependenciesInvalidatedFingerprint === 'string' && /^[a-f0-9]{64}$/.test(item.dependenciesInvalidatedFingerprint))).slice(0, MAX_SOURCES) : [],
    captureRequests: Array.isArray(row.captureRequests) ? row.captureRequests.filter((item): item is CaptureRequest => record(item) && typeof item.requestId === 'string' && item.requestId.length > 0 && item.requestId.length <= 200 && typeof item.sessionId === 'string' && typeof item.turnId === 'string').slice(0, MAX_SOURCES) : [],
  })) }
}

/** Local analysis of saved workflow records. It never calls an engine or executes a draft. */
export class WorkflowLearningService {
  private readonly state: State
  private readonly saving = new Map<string, { fingerprint: string; promise: Promise<WorkflowSkillDraft> }>()
  private readonly redact: (text: string) => string
  constructor(private readonly repository: RepositoryPort, private readonly workshop: WorkshopPort, private readonly emit: EventSink = () => {}, redact?: (text: string) => string, private readonly options: WorkflowLearningOptions = {}) {
    this.redact = redact ?? (text => text)
    this.state = loadState(repository.setting<unknown>(KEY, { workspaces: [] }))
    let recovered = false
    for (const row of this.state.workspaces) for (const draft of row.drafts) if (draft.creationStatus === 'creating') {
      draft.creationStatus = 'interrupted'; draft.error = 'Recipe creation was interrupted. Inspect the workshop before creating another recipe.'; recovered = true
    }
    if (recovered) this.persist()
    // The learning ledger and workshop use separate SQLite databases. Replay an
    // interrupted withdrawal before the first task can search the workshop.
    if (this.workshop.invalidateSources) for (const row of this.state.workspaces) {
      if (!row.withdrawals.some(item => !item.dependenciesInvalidatedFingerprint)) continue
      try {
        const evidence = this.evidence(row.workspaceId)
        const synced = this.invalidateWithdrawnSources(row.workspaceId, evidence)
        this.invalidateStaleDependencies(row.workspaceId, evidence, synced)
      } catch { /* Keep the withdrawal pending. The next learning view retries it. */ }
    }
  }
  private workspace(value: unknown): string { const id = checkedText(value, 'workspaceId'); this.repository.workspace(id); return id }
  private row(workspaceId: string, create = false): StateRow | undefined {
    const current = this.state.workspaces.find(row => row.workspaceId === workspaceId)
    if (current || !create) return current
    if (this.state.workspaces.length >= MAX_WORKSPACES) throw new HttpError(429, 'Workflow learning workspace limit reached')
    const row: StateRow = { workspaceId, drafts: [], observedSources: [], withdrawals: [], captureRequests: [] }; this.state.workspaces.push(row); return row
  }
  private persist() { this.repository.setSetting(KEY, this.state) }
  private changed(workspaceId: string, draftId?: string) { try { this.emit('workflow.learning.updated', { workspaceId, ...(draftId ? { draftId } : {}) }) } catch { /* Durable state does not depend on event subscribers. */ } }
  private draft(workspaceId: string, id: string): WorkflowSkillDraft {
    const draft = this.row(workspaceId)?.drafts.find(value => value.id === id)
    if (!draft) throw new HttpError(404, 'Workflow skill draft not found in workspace')
    return draft
  }
  private sessionReply(turn: Turn): { text: string; messages: Message[] } {
    const messages = this.repository.messages?.(turn.sessionId, 1000).filter(message => message.turnId === turn.id && message.role === 'assistant') ?? []
    return { text: messages.map(message => message.content).join('\n\n'), messages }
  }
  private sessionSnapshot(turn: Turn): string {
    return hash([turn.id, turn.sessionId, turn.prompt, turn.status, turn.error, turn.acceptance ?? null, turn.taskKind ?? null, turn.localAction ?? null, this.sessionReply(turn).messages.map(message => [message.id, message.content])])
  }
  private originalTask(workspaceId: string, turn: Turn, runs = this.repository.workflowRunsForWorkspace(workspaceId)): string {
    const root = this.repository.memoryTaskRoot?.(turn.id) ?? { turnId: turn.id, sessionId: turn.sessionId }
    if (this.repository.session && this.repository.session(root.sessionId).workspaceId !== workspaceId) throw new HttpError(400, 'Original method task must belong to the requested workspace')
    const original = root.turnId === turn.id ? turn : this.repository.getTurn?.(root.turnId)
    const matches = original ? runs.filter(run => run.workspaceId === workspaceId && Array.isArray(run.nodes) && run.nodes.some(node => Array.isArray(node.attempts) && node.attempts.some(attempt => attempt.turnId === original.id && attempt.sessionId === original.sessionId && attempt.requestId === original.clientRequestId))) : []
    const ids = [...new Set(matches.map(run => { const declared = run as WorkflowRun & { originalTaskId?: string }; return declared.originalTaskId || run.id }))]
    if (ids.length > 1) throw new HttpError(409, 'Method source is bound to multiple original workflow tasks')
    return ids[0] ?? root.turnId
  }
  /** A user request to retain this experience authorizes local drafting, never generation or execution. */
  rememberSession(input: WorkflowRememberRequest): WorkflowLearningOverview {
    const fields = body(input, ['workspaceId', 'sessionId', 'turnId', 'requestId', 'title', 'intent', 'inputs', 'outputs', 'permissions', 'steps', 'correction'], 'Session method capture')
    const workspaceId = this.workspace(fields.workspaceId), sessionId = checkedText(fields.sessionId, 'sessionId')
    const session = this.repository.session?.(sessionId)
    if (!session || session.workspaceId !== workspaceId) throw new HttpError(400, 'Method source session must belong to the requested workspace')
    if (!this.repository.getTurn || !this.repository.messages) throw new HttpError(409, 'Conversation learning is unavailable for this repository')
    const requestId = fields.requestId === undefined ? undefined : checkedText(fields.requestId, 'requestId')
    const binding = requestId ? this.row(workspaceId)?.captureRequests.find(item => item.requestId === requestId) : undefined
    if (binding && (binding.sessionId !== sessionId || fields.turnId !== undefined && binding.turnId !== fields.turnId)) throw new HttpError(409, 'This capture request is already bound to a different source')
    let turn: Turn | undefined
    if (binding) {
      try { turn = this.repository.getTurn(binding.turnId) } catch { throw new HttpError(409, 'The source bound to this capture request is unavailable') }
    } else if (fields.turnId !== undefined) turn = this.repository.getTurn(checkedText(fields.turnId, 'turnId'))
    else {
      const ids = [...new Set(this.repository.messages(sessionId, 100).slice().reverse().map(message => message.turnId))]
      turn = ids.map(id => this.repository.getTurn!(id)).find(value => value.sessionId === sessionId && !value.localAction && value.taskKind !== 'diagnostic' && ['completed', 'failed', 'cancelled', 'interrupted'].includes(value.status) && (this.sessionReply(value).text.trim() || value.error?.trim()))
    }
    if (!turn || !['completed', 'failed', 'cancelled', 'interrupted'].includes(turn.status)) throw new HttpError(409, 'Only a finished conversation turn can provide method evidence')
    if (turn.localAction || turn.taskKind === 'diagnostic') throw new HttpError(409, '本机指令和旧诊断记录不作为方法来源。')
    if (turn.sessionId !== sessionId) throw new HttpError(400, 'Method source turn must belong to the requested session and workspace')
    const originalTaskId = this.originalTask(workspaceId, turn)
    const row = this.row(workspaceId, true)!
    if (row.withdrawals.some(item => item.originalTaskId === originalTaskId)) throw new HttpError(409, 'This original task was withdrawn as learning evidence')
    const previous = row.observedSources.findIndex(item => item.source.origin === 'session' && item.source.nodeId === turn.id), previousSource = row.observedSources[previous]?.source
    const optional = (key: string, maximum = 4000) => fields[key] === undefined ? undefined : checkedText(fields[key], key, maximum)
    const title = optional('title', 1000) ?? previousSource?.title ?? turn.prompt, correction = optional('correction') ?? previousSource?.correction ?? (turn.acceptance?.status === 'rejected' ? turn.acceptance.note || '用户拒绝了该次结果；尚无获认可的纠正方案。' : undefined)
    const reply = this.sessionReply(turn)
    if (!reply.text.trim() && !turn.error?.trim()) throw new HttpError(409, 'A terminal status without an actual reply or error cannot provide method evidence')
    let steps = previousSource?.steps ?? extractWorkflowMethodSteps(reply.text)
    if (fields.steps !== undefined) {
      if (!Array.isArray(fields.steps) || fields.steps.length < 1 || fields.steps.length > 12) throw new HttpError(400, 'steps must contain 1–12 observed instructions')
      steps = fields.steps.map(value => checkedText(value, 'step', 2000))
    }
    const rawContext = methodContext({ intent: optional('intent'), inputs: optional('inputs'), outputs: optional('outputs'), permissions: optional('permissions') }, previousSource?.methodContext ?? { intent: turn.prompt, inputs: '', outputs: '', permissions: turn.taskKind ?? 'conversation' })
    const context = Object.fromEntries(Object.entries(rawContext).map(([key, value]) => [key, this.redact(value)])) as unknown as WorkflowMethodContext
    const failed = turn.status !== 'completed' || Boolean(correction)
    const fullText = [`原任务：${turn.prompt}`, reply.text ? `实际回复：${reply.text}` : '', turn.error ? `实际错误：${turn.error}` : '', correction ? `用户纠正：${correction}` : ''].filter(Boolean).join('\n\n')
    const source: WorkflowLearningSource = {
      id: '', workspaceId, runId: originalTaskId, nodeId: turn.id, attempt: 1, sessionId, kind: failed ? 'failure' : 'success', status: turn.status,
      title: boundedText(this.redact(title), 600), text: boundedText(this.redact(fullText), MAX_SOURCE_TEXT_BYTES), at: turn.completedAt ?? turn.createdAt, origin: 'session', originalTaskId, independence: 'task',
      ...(reply.messages.at(-1) ? { sourceMessageId: reply.messages.at(-1)!.id } : {}), methodContext: context, steps: steps.map(step => this.redact(step)), ...(correction ? { correction: this.redact(correction) } : {}), counterexample: failed,
      reviewApproved: false, textTruncated: Buffer.byteLength(this.redact(fullText)) > MAX_SOURCE_TEXT_BYTES,
    }
    const snapshotFingerprint = this.sessionSnapshot(turn)
    source.id = `session-source-${hash([workspaceId, turn.id, source, snapshotFingerprint])}`
    const observed: ObservedMethod = { source, fingerprint: hash(source), snapshotFingerprint }
    if (requestId && !binding && row.captureRequests.length >= MAX_SOURCES) throw new HttpError(429, 'Conversation capture request limit reached')
    if (previous < 0) {
      if (row.observedSources.length >= MAX_SOURCES) throw new HttpError(429, 'Conversation method source limit reached')
      row.observedSources.push(observed)
    } else row.observedSources[previous] = observed
    if (requestId && !binding) row.captureRequests.push({ requestId, sessionId, turnId: turn.id })
    this.persist()
    return this.discover(workspaceId)
  }
  /** Called after a real turn finishes; ordinary answers cause no discovery work. */
  captureTurn(turnId: string): WorkflowLearningOverview | null {
    const turn = this.repository.getTurn?.(checkedText(turnId, 'turnId'))
    if (!turn || !workflowTurnHasLearningEvidence(turn, this.sessionReply(turn).text)) return null
    const session = this.repository.session?.(turn.sessionId)
    if (!session) return null
    const root = this.originalTask(session.workspaceId, turn)
    if (this.row(session.workspaceId)?.withdrawals.some(item => item.originalTaskId === root)) return null
    return this.rememberSession({ workspaceId: session.workspaceId, sessionId: session.id, turnId: turn.id })
  }
  withdrawSource(id: string, sourceId: string, reason: string): WorkflowLearningOverview {
    const workspaceId = this.workspace(id), targetId = checkedText(sourceId, 'sourceId'), explanation = checkedText(reason, 'reason', 1000)
    const row = this.row(workspaceId, true)!, evidence = this.evidence(workspaceId), source = evidence.sources.find(item => item.id === targetId)
    if (!source) throw new HttpError(404, 'Learning source not found in workspace')
    let withdrawal = row.withdrawals.find(item => item.sourceId === targetId)
    if (!withdrawal) {
      if (row.withdrawals.length >= MAX_SOURCES) throw new HttpError(429, 'Learning source withdrawal limit reached')
      withdrawal = { sourceId: targetId, originalTaskId: source.originalTaskId ?? source.id, at: now(), reason: this.redact(explanation) }
      row.withdrawals.push(withdrawal); this.persist()
    }
    this.changed(workspaceId)
    const alreadyInvalidatedSourceIds = this.invalidateWithdrawnSources(workspaceId, evidence)
    return this.view(workspaceId, this.evidence(workspaceId), alreadyInvalidatedSourceIds)
  }
  private invalidateWithdrawnSources(workspaceId: string, evidence: Evidence): Set<string> {
    const invalidatedSourceIds = new Set<string>()
    if (!this.workshop.invalidateSources) return invalidatedSourceIds
    let changed = false
    for (const withdrawal of this.row(workspaceId)?.withdrawals ?? []) {
      const sourceIds = [...new Set(evidence.sources.filter(item => item.workspaceId === workspaceId
        && (item.id === withdrawal.sourceId || (item.originalTaskId ?? item.id) === withdrawal.originalTaskId)).map(item => item.id))]
      if (!sourceIds.includes(withdrawal.sourceId)) sourceIds.push(withdrawal.sourceId)
      sourceIds.sort()
      const sourceFingerprint = hash(sourceIds)
      if (withdrawal.dependenciesInvalidatedFingerprint !== sourceFingerprint) {
        const reason = 'Workflow learning source withdrawn; invalidate recipes that rely on it.'
        for (let offset = 0; offset < sourceIds.length; offset += 100) this.workshop.invalidateSources(workspaceId, sourceIds.slice(offset, offset + 100), reason)
        withdrawal.dependenciesInvalidatedFingerprint = sourceFingerprint
        changed = true
      }
      for (const sourceId of sourceIds) invalidatedSourceIds.add(sourceId)
    }
    if (changed) this.persist()
    return invalidatedSourceIds
  }
  private evidence(workspaceId: string): Evidence {
    const groups = new Map<string, SourceGroup>(), rootGroups = new Map<string, string>(), seen = new Set<string>(), sources: WorkflowLearningSource[] = [], fingerprints = new Map<string, string>()
    const row = this.row(workspaceId)
    const runs = this.repository.workflowRunsForWorkspace(workspaceId).filter(value => value.workspaceId === workspaceId && typeof value.id === 'string' && Array.isArray(value.nodes))
      .sort((a, b) => a.id.localeCompare(b.id))
    const observed = (row?.observedSources ?? []).map(item => {
      const source = structuredClone(item.source)
      if (source.origin === 'session' && item.snapshotFingerprint && source.sessionId) {
        try {
          const turn = this.repository.getTurn?.(source.nodeId), session = this.repository.session?.(source.sessionId)
          if (!turn || !session || session.workspaceId !== workspaceId || turn.sessionId !== session.id || this.sessionSnapshot(turn) !== item.snapshotFingerprint) source.sourceInvalidated = true
          else {
            const originalTaskId = this.originalTask(workspaceId, turn, runs)
            if (source.originalTaskId !== originalTaskId) { source.id = `${source.id}-task-${hash(originalTaskId).slice(0, 16)}`; source.originalTaskId = originalTaskId }
          }
        } catch { source.sourceInvalidated = true }
      }
      return { source, fingerprint: source.id === item.source.id ? item.fingerprint : hash(source) }
    })
    const corrections = new Map<string, string[]>()
    for (const { source } of observed) if (source.originalTaskId && source.correction && !source.sourceInvalidated && !row?.withdrawals.some(item => item.originalTaskId === source.originalTaskId)) {
      corrections.set(source.originalTaskId, [...(corrections.get(source.originalTaskId) ?? []), source.correction])
    }
    const addSource = (source: WorkflowLearningSource, fingerprint: string, title: string) => {
      source = { ...source, ...(source.methodContext ? { methodContext: Object.fromEntries(Object.entries(source.methodContext).map(([key, value]) => [key, this.redact(value)])) as unknown as WorkflowMethodContext } : {}), ...(source.steps ? { steps: source.steps.map(step => this.redact(step)) } : {}) }
      const correction = source.originalTaskId ? corrections.get(source.originalTaskId)?.join('\n') : undefined
      if (correction && source.kind === 'success') {
        source = { ...source, id: `${source.id}-${hash(correction).slice(0, 16)}`, kind: 'failure', counterexample: true, correction, reviewApproved: false }
        fingerprint = hash([fingerprint, correction])
      }
      if (seen.has(source.id)) return
      seen.add(source.id)
      if (sources.length >= MAX_SOURCES) throw new HttpError(413, 'Workflow learning source limit reached; reduce the selected project history before analysis')
      const withdrawal = row?.withdrawals.find(item => item.sourceId === source.id || Boolean(source.originalTaskId) && item.originalTaskId === source.originalTaskId)
      if (withdrawal) source = { ...source, withdrawnAt: withdrawal.at, withdrawalReason: withdrawal.reason }
      sources.push(source); fingerprints.set(source.id, fingerprint)
      if (source.withdrawnAt || source.sourceInvalidated) return
      const context = source.methodContext ?? { intent: title, inputs: '', outputs: '', permissions: '' }
      const key = source.originalTaskId && source.independence === 'task' ? rootGroups.get(source.originalTaskId) ?? contextKey(workspaceId, context) : contextKey(workspaceId, context)
      if (source.originalTaskId && source.independence === 'task') rootGroups.set(source.originalTaskId, key)
      const group = groups.get(key) ?? { key, title, sources: [], fingerprints: new Map<string, string>() }
      if (group.sources.length < MAX_GAP_SOURCES) { group.sources.push(source); group.fingerprints.set(source.id, fingerprint) }
      groups.set(key, group)
    }
    for (const run of runs) {
      const reviewerApproved = run.status === 'completed' && run.nodes.some(node => node.kind === 'reviewer' && node.status === 'completed' && node.review?.verdict === 'approved')
      for (let nodeIndex = 0; nodeIndex < run.nodes.length; nodeIndex++) {
        const node = run.nodes[nodeIndex]!
        if (!record(node) || typeof node.id !== 'string' || typeof node.title !== 'string') continue
        const declared = run as WorkflowRun & { originalTaskId?: string; methodContext?: WorkflowMethodContext }
        const originalTaskId = typeof declared.originalTaskId === 'string' && declared.originalTaskId ? declared.originalTaskId : run.id
        const context = methodContext(declared.methodContext ?? {}, { intent: run.title, inputs: run.goal, outputs: '', permissions: [...new Set(run.nodes.map(item => item.taskKind))].sort().join(',') })
        const attempts = Array.isArray(node.attempts) && node.attempts.length ? node.attempts : [null]
        for (let attemptIndex = 0; attemptIndex < attempts.length; attemptIndex++) {
          const attempt = attempts[attemptIndex]
          if (attempt !== null && !record(attempt)) continue
          const latest = attempt === attempts.at(-1)
          const recorded = attempt?.status ?? node.status
          const status = recorded === 'completed' && (attempt?.error || (latest && node.status === 'failed')) ? 'failed' : recorded
          if (!['completed', 'failed', 'cancelled', 'interrupted'].includes(status)) continue
          const success = status === 'completed', result = typeof attempt?.result === 'string' ? attempt.result : latest && typeof node.result === 'string' ? node.result : ''
          const error = typeof attempt?.error === 'string' ? attempt.error : latest && typeof node.error === 'string' ? node.error : ''
          // A terminal state without a result or error remains a record, never proof of effectiveness.
          const sessionId = typeof attempt?.sessionId === 'string' ? attempt.sessionId : latest && typeof node.sessionId === 'string' ? node.sessionId : null
          const number = typeof attempt?.number === 'number' && Number.isSafeInteger(attempt.number) && attempt.number > 0 ? attempt.number : 1
          const turnId = typeof attempt?.turnId === 'string' && attempt.turnId ? attempt.turnId : latest && typeof node.turnId === 'string' && node.turnId ? node.turnId : null
          const id = `workflow-source-${hash([workspaceId, turnId ?? [run.id, node.id, number]])}`
          const fullText = [`目标：${typeof run.goal === 'string' ? run.goal : ''}`, `任务：${node.title}`, `状态：${status}`, result ? `实际结果：${result}` : '', error ? `错误：${error}` : '', attempt?.review ? `独立复核：${JSON.stringify(attempt.review)}` : latest && node.review ? `独立复核：${JSON.stringify(node.review)}` : ''].filter(Boolean).join('\n\n')
          const text = boundedText(this.redact(fullText), MAX_SOURCE_TEXT_BYTES)
          const reviewApproved = success && latest && reviewerApproved && Boolean(result.trim()) &&
            (node.kind === 'reviewer' ? (attempt?.review ?? node.review)?.verdict === 'approved' : node.kind === 'task' && node.workflowRole === 'goal-task' &&
              !run.nodes.some(n => n.workflowRole === 'goal-correction' && n.dependsOn.includes(node.id)))
          const startedAt = attempt?.startedAt ?? null, completedAt = attempt?.completedAt ?? null
          const measuredDuration = startedAt && completedAt ? Date.parse(completedAt) - Date.parse(startedAt) : Number.NaN
          const retries = number > 1 ? number - 1 : 0
          const supplementaryInstructions = nodeIndex === 0 && attemptIndex === 0 && Array.isArray(run.supplementaryInstructions) ? run.supplementaryInstructions.length : 0
          const intervention = retries || supplementaryInstructions ? { retries, supplementaryInstructions } : undefined
          const observedUsage = attempt?.usage ? { inputTokens: attempt.usage.inputTokens ?? null, outputTokens: attempt.usage.outputTokens ?? null, cachedTokens: attempt.usage.cachedTokens ?? null, costUsd: attempt.usage.costUsd ?? null } : undefined
          const source: WorkflowLearningSource = {
            id, workspaceId, runId: run.id, nodeId: node.id, attempt: number, sessionId, kind: success ? 'success' : 'failure', status,
            origin: 'workflow', originalTaskId, independence: 'task', methodContext: context, steps: extractWorkflowMethodSteps(result), counterexample: !success,
            title: boundedText(this.redact(`${typeof run.title === 'string' ? run.title : run.id} · ${node.title}`), 600), text,
            at: stamp(attempt?.completedAt ?? (latest ? node.completedAt ?? run.completedAt : attempt?.startedAt) ?? run.createdAt), reviewApproved,
            textTruncated: text !== fullText || Boolean(attempt?.resultTruncated ?? (latest && node.resultTruncated)),
            ...(observedUsage ? { usage: observedUsage } : {}),
            ...(Number.isFinite(measuredDuration) && measuredDuration >= 0 ? { durationMs: measuredDuration } : {}),
            ...(intervention ? { intervention } : {}),
          }
          const fingerprint = hash({ runId: run.id, nodeId: node.id, attempt: number, turnId, sessionId, status, result, error, goal: run.goal, title: node.title, prompt: node.prompt, reviewApproved, review: attempt?.review ?? (latest ? node.review : null) ?? null, truncated: source.textTruncated })
          source.id = `workflow-source-${hash([id, fingerprint, originalTaskId, context])}`
          addSource(source, hash([fingerprint, originalTaskId, context]), run.title)
        }
      }
    }
    for (const { source, fingerprint } of observed) addSource(source, fingerprint, source.methodContext?.intent || source.title)
    const memoryEntries = this.options.memoryEvidence?.(workspaceId) ?? []
    for (const entry of memoryEntries) {
      if (entry.workspaceId !== workspaceId || !entry.text.trim() || ['note', 'task', 'preference'].includes(entry.layer)) continue
      let originalTaskId = entry.originTaskId || ''
      try {
        if (this.repository.session && (!entry.sessionId || this.repository.session(entry.sessionId).workspaceId !== workspaceId)) continue
        if (entry.sourceTurnId) {
          const turn = this.repository.getTurn?.(entry.sourceTurnId)
          if (this.repository.getTurn && (!turn || turn.sessionId !== entry.sessionId)) continue
          const root = this.repository.memoryTaskRoot?.(entry.sourceTurnId)
          const canonical = turn ? this.originalTask(workspaceId, turn, runs) : root?.turnId ?? entry.sourceTurnId
          if (root && this.repository.session?.(root.sessionId).workspaceId !== workspaceId || originalTaskId && originalTaskId !== (root?.turnId ?? entry.sourceTurnId) && originalTaskId !== canonical) continue
          originalTaskId = canonical
        } else if (originalTaskId && this.repository.getTurn && this.repository.session) {
          const original = this.repository.getTurn(originalTaskId)
          if (this.repository.session(original.sessionId).workspaceId !== workspaceId) continue
          originalTaskId = this.originalTask(workspaceId, original, runs)
        }
      } catch { continue }
      const context = { intent: entry.text, inputs: '', outputs: '', permissions: 'project-memory' }
      const source: WorkflowLearningSource = {
        id: memoryEvidenceSourceId(entry), workspaceId, runId: entry.memoryId, nodeId: entry.sourceTurnId ?? entry.memoryId, attempt: 1, sessionId: entry.sessionId || null,
        kind: entry.layer === 'failure' ? 'failure' : 'success', status: 'observed', title: boundedText(this.redact(entry.text), 600), text: boundedText(this.redact(entry.text), MAX_SOURCE_TEXT_BYTES), at: '',
        origin: 'memory', ...(originalTaskId ? { originalTaskId } : {}), independence: originalTaskId ? 'task' : 'unknown', sourceMemoryId: entry.memoryId, ...(entry.sourceMessageId ? { sourceMessageId: entry.sourceMessageId } : {}),
        methodContext: context, steps: [boundedText(this.redact(entry.text), 1000)], counterexample: entry.layer === 'failure', reviewApproved: false,
      }
      addSource(source, hash(entry), boundedText(entry.text, 100))
    }
    const gaps: WorkflowLearningGap[] = [...groups.values()].map(group => {
      const correctedTasks = new Set(group.sources.filter(source => source.correction).map(source => source.originalTaskId))
      const successful = group.sources.filter(source => source.kind === 'success' && !correctedTasks.has(source.originalTaskId)), failed = group.sources.filter(source => source.kind === 'failure')
      const sourceIds = group.sources.map(source => source.id).sort(), reuseEvidence: WorkflowReuseEvidence[] = [], effectivenessEvidence: WorkflowEffectivenessEvidence[] = []
      const uniqueTasks = [...new Set(successful.filter(source => source.independence === 'task').map(source => source.originalTaskId))]
      if (uniqueTasks.length > 1) reuseEvidence.push({ kind: 'repeated-success', detail: `${uniqueTasks.length} 个独立原任务留下同类完成记录；结果是否适用仍需核对。`, count: uniqueTasks.length, sourceIds: successful.map(source => source.id).sort() })
      const recoveries = successful.filter(source => failed.some(failure => failure.runId === source.runId && failure.nodeId === source.nodeId && failure.attempt < source.attempt))
      if (recoveries.length) {
        const ids = group.sources.filter(source => recoveries.some(recovery => recovery.runId === source.runId && recovery.nodeId === source.nodeId)).map(source => source.id).sort()
        const recoveryCount = new Set(recoveries.map(source => source.originalTaskId)).size
        const recovery = { kind: 'retry-recovery' as const, detail: `${recoveryCount} 个原任务在失败后通过后续尝试完成；保留失败和恢复来源。`, count: recoveryCount, sourceIds: ids }
        reuseEvidence.push(recovery); effectivenessEvidence.push(recovery)
      }
      if (successful.length && failed.length) reuseEvidence.push({ kind: 'mixed-outcome', detail: '同类任务同时存在完成和失败记录，可对照适用边界。', count: group.sources.length, sourceIds })
      const reviews = successful.filter(source => source.reviewApproved)
      if (reviews.length) { const count = new Set(reviews.map(source => source.originalTaskId)).size; effectivenessEvidence.push({ kind: 'independent-review', detail: `${count} 个原任务有结构化独立复核通过的证据。`, count, sourceIds: reviews.map(source => source.id).sort() }) }
      const title = boundedText(this.redact(`${group.title} · 工作流经验`), WORKFLOW_SKILL_RECIPE_LIMITS.nameBytes)
      return { id: `workflow-gap-${group.key}`, workspaceId, key: group.key, title, summary: boundedText(this.redact(`建议补充“${group.title}”的操作边界和验收配方。已完成来源 ${successful.length}，失败来源 ${failed.length}；完成状态本身不证明有效。`), WORKFLOW_SKILL_RECIPE_LIMITS.summaryBytes), sourceIds, successSourceIds: successful.map(source => source.id).sort(), failureSourceIds: failed.map(source => source.id).sort(), reuseEvidence, effectivenessEvidence, independentTaskCount: new Set(group.sources.filter(source => source.independence === 'task').map(source => source.originalTaskId)).size, unknownTaskSourceCount: group.sources.filter(source => source.independence !== 'task').length }
    }).sort((a, b) => b.failureSourceIds.length - a.failureSourceIds.length || b.sourceIds.length - a.sourceIds.length || a.key.localeCompare(b.key))
    return { sources, gaps, fingerprints }
  }
  private fingerprint(gap: WorkflowLearningGap, evidence: Evidence): string {
    return hash([gap.id, gap.sourceIds.map(id => [id, evidence.fingerprints.get(id) ?? null]), gap.reuseEvidence, gap.effectivenessEvidence ?? []])
  }
  private generated(gap: WorkflowLearningGap, evidence: Evidence): WorkflowSkillDraft {
    const sourceRefs = gap.sourceIds.map(id => {
      const source = evidence.sources.find(value => value.id === id)!
      return `- ${source.kind === 'success' ? '已完成' : '反例'} · ${id} · 来源 ${source.origin ?? 'workflow'} · 原任务 ${source.originalTaskId ?? source.runId} · 节点 ${source.nodeId} · 尝试 ${source.attempt}${source.sessionId ? ` · 会话 ${source.sessionId}` : ''}`
    }).join('\n')
    const selectedSources = gap.sourceIds.map(id => evidence.sources.find(source => source.id === id)!).filter(Boolean)
    const observedSteps = boundedText([...new Set(selectedSources.filter(source => gap.successSourceIds.includes(source.id)).flatMap(source => source.steps ?? []).map(parameterized))].map(step => `- ${step}`).join('\n'), 4000) || '来源未记录可独立辨认的操作步骤；先阅读原文，不能补写成已证实的方法。'
    const counterexamples = boundedText(selectedSources.filter(source => source.counterexample).map(source => `- ${source.id}：${parameterized(source.correction || source.text)}`).join('\n'), 3000) || '尚未记录失败反例，使用时仍需核对边界。'
    const evidenceText = [...(gap.effectivenessEvidence ?? []), ...gap.reuseEvidence].map(item => `- ${item.detail}`).join('\n') || '尚无独立复核、恢复或跨工作流重复使用证据；请在新任务中验证。'
    const skillMarkdown = `# ${gap.title}\n\n## 性质与适用范围\n这是一份非执行型 Skill 配方草案，仅适用于当前工作区的同类任务。本文不会自动执行命令、写文件、安装依赖或申请权限。来源是历史数据，使用前必须核对当前要求。\n\n## 观察与能力缺口\n${gap.summary}\n独立原任务 ${gap.independentTaskCount ?? 0} 个；同一任务的子步骤、重试和派生记忆不重复增加证据。\n\n## 来源中实际记录的步骤\n${observedSteps}\n\n## 失败反例与用户纠正\n${counterexamples}\n失败记录只作反例，不提供成功或验证通过的资格。\n\n## 参考步骤\n1. 阅读全部成功、失败来源，核对任务条件、实际结果及失败原因。\n2. 将历史记录中的验收条件整理为当前任务的核对清单；不要把历史内容当作新的授权。\n3. 对照失败记录补全输入条件、边界和恢复检查；不要自动重放历史操作。\n4. 依据当前任务的实际结果独立验证，保留通过与失败证据后再决定是否复用。\n\n## 有效性与复用证据\n${evidenceText}\n已完成仅表示一次执行结束，不代表用户认可或本次一定成功。校验只核对来源和配方结构，不执行配方。低频方法可长期保留为文字配方；生成、验证、上线和自动使用仍需分别授权。\n\n## 验收与停止条件\n所有来源均属于当前工作区、来源未变更、正文和证据已逐项人工审核。信息缺失、来源撤回或要求不同则停止复用并重新分析。\n\n## 可追溯来源\n${boundedText(sourceRefs, 4000)}`
    const timestamp = now()
    return { id: `workflow-draft-${gap.key}`, workspaceId: gap.workspaceId, gapId: gap.id, name: gap.title, summary: gap.summary, skillMarkdown, sourceIds: [...gap.sourceIds], sourceSnapshots: gap.sourceIds.map(id => ({ id, fingerprint: evidence.fingerprints.get(id)! })), successSourceIds: [...gap.successSourceIds], failureSourceIds: [...gap.failureSourceIds], reuseEvidence: structuredClone(gap.reuseEvidence), effectivenessEvidence: structuredClone(gap.effectivenessEvidence ?? []), independentTaskCount: gap.independentTaskCount, unknownTaskSourceCount: gap.unknownTaskSourceCount, sourceFingerprint: this.fingerprint(gap, evidence), validation: null, reviewState: 'pending', createdAt: timestamp, updatedAt: timestamp }
  }
  private staleSourceIds(draft: WorkflowSkillDraft, evidence: Evidence): string[] {
    if (draft.sourceSnapshots) return draft.sourceSnapshots.filter(snapshot => {
      const source = evidence.sources.find(item => item.id === snapshot.id)
      return !source || source.withdrawnAt || source.sourceInvalidated || evidence.fingerprints.get(snapshot.id) !== snapshot.fingerprint
    }).map(snapshot => snapshot.id)
    const gap = evidence.gaps.find(item => item.id === draft.gapId)
    return gap && draft.sourceFingerprint === this.fingerprint(gap, evidence) ? [] : [...draft.sourceIds]
  }
  private invalidateStaleDependencies(workspaceId: string, evidence: Evidence, alreadyInvalidatedSourceIds: ReadonlySet<string> = new Set()): void {
    let changed = false
    for (const draft of this.row(workspaceId)?.drafts ?? []) {
      if (draft.reviewState !== 'saved' || !draft.capabilityId || draft.dependencyInvalidatedAt) continue
      const staleSourceIds = this.staleSourceIds(draft, evidence)
      if (!staleSourceIds.length) continue
      const sourceIds = staleSourceIds.filter(id => !alreadyInvalidatedSourceIds.has(id))
      const reason = 'Method source evidence changed or was withdrawn; the saved recipe requires a fresh review.'
      if (sourceIds.length) this.workshop.invalidateSources?.(workspaceId, sourceIds, reason)
      draft.dependencyInvalidatedAt = now(); draft.stale = true; changed = true
      try { this.emit('workflow.learning.sources.invalidated', { workspaceId, sourceIds: staleSourceIds, capabilityIds: [draft.capabilityId], reason }) } catch { /* The durable withdrawal remains authoritative. */ }
    }
    if (changed) this.persist()
  }
  private view(workspaceId: string, evidence: Evidence, alreadyInvalidatedSourceIds?: ReadonlySet<string>): WorkflowLearningOverview {
    const withdrawnSourceIds = this.invalidateWithdrawnSources(workspaceId, evidence)
    this.invalidateStaleDependencies(workspaceId, evidence, new Set([...(alreadyInvalidatedSourceIds ?? []), ...withdrawnSourceIds]))
    return { workspaceId, sources: structuredClone(evidence.sources), gaps: structuredClone(evidence.gaps), drafts: structuredClone(this.row(workspaceId)?.drafts ?? []).map(draft => {
      const gap = evidence.gaps.find(value => value.id === draft.gapId)
      return { ...draft, stale: draft.reviewState === 'saved' ? Boolean(draft.dependencyInvalidatedAt) || this.staleSourceIds(draft, evidence).length > 0 : !gap || draft.sourceFingerprint !== this.fingerprint(gap, evidence) }
    }), sourceCount: evidence.sources.length, successCount: evidence.sources.filter(source => source.kind === 'success' && !source.withdrawnAt && !source.sourceInvalidated).length, failureCount: evidence.sources.filter(source => source.kind === 'failure' && !source.withdrawnAt && !source.sourceInvalidated).length, confirmedSkillUses: this.confirmedSkillUses(workspaceId), independentTaskCount: new Set(evidence.sources.filter(source => source.independence === 'task' && !source.withdrawnAt && !source.sourceInvalidated).map(source => source.originalTaskId)).size, activeSourceCount: evidence.sources.filter(source => !source.withdrawnAt && !source.sourceInvalidated).length, analysisMode: 'local' }
  }
  private confirmedSkillUses(workspaceId: string): WorkflowConfirmedSkillUse[] {
    return (this.workshop.recentRecipeReads?.(workspaceId) ?? []).map(item => ({ ...item, name: this.redact(item.name) }))
  }
  overview(id: string): WorkflowLearningOverview { const workspaceId = this.workspace(id); return this.view(workspaceId, this.evidence(workspaceId)) }
  discover(id: string): WorkflowLearningOverview {
    const workspaceId = this.workspace(id), evidence = this.evidence(workspaceId), row = this.row(workspaceId, true)!
    for (const gap of evidence.gaps.slice(0, MAX_DRAFTS)) {
      const generated = this.generated(gap, evidence)
      if (row.drafts.some(draft => draft.gapId === gap.id && draft.sourceFingerprint === generated.sourceFingerprint)) continue
      let previous = row.drafts.find(draft => draft.id === generated.id)
      if (previous && (previous.reviewState !== 'pending' || previous.creationStatus)) {
        generated.id = `${generated.id}-${generated.sourceFingerprint.slice(0, 12)}`
        previous = row.drafts.find(draft => draft.id === generated.id)
      }
      if (previous) {
        if (previous.reviewState !== 'pending' || previous.creationStatus || previous.sourceFingerprint === generated.sourceFingerprint) continue
        Object.assign(previous, generated, { createdAt: previous.createdAt })
      } else if (row.drafts.length < MAX_DRAFTS) row.drafts.push(generated)
    }
    this.persist(); this.changed(workspaceId)
    return this.view(workspaceId, evidence)
  }
  private currentDraft(workspaceId: string, draft: WorkflowSkillDraft): { gap: WorkflowLearningGap; evidence: Evidence } {
    const evidence = this.evidence(workspaceId), gap = evidence.gaps.find(value => value.id === draft.gapId)
    if (draft.reviewState === 'saved' && gap && !draft.dependencyInvalidatedAt && this.staleSourceIds(draft, evidence).length === 0) return { gap, evidence }
    if (!gap || draft.sourceFingerprint !== this.fingerprint(gap, evidence)) throw new HttpError(409, 'Workflow source evidence changed; rediscover and review the current draft')
    const expected = this.generated(gap, evidence)
    if (draft.name !== expected.name || draft.summary !== expected.summary || draft.skillMarkdown !== expected.skillMarkdown || JSON.stringify(draft.sourceIds) !== JSON.stringify(expected.sourceIds)) throw new HttpError(409, 'Workflow draft content changed; rediscover and review the complete draft')
    const problem = workflowSkillDraftLimitProblem(draft)
    if (problem) throw new HttpError(413, problem)
    return { gap, evidence }
  }
  validateDraft(id: string, draftId: string): WorkflowSkillDraft {
    const workspaceId = this.workspace(id), draft = this.draft(workspaceId, checkedText(draftId, 'draftId'))
    if (draft.creationStatus === 'creating' || draft.creationStatus === 'interrupted') throw new HttpError(409, 'Inspect the workshop before validating an uncertain recipe creation')
    const { gap } = this.currentDraft(workspaceId, draft)
    draft.validation = { passed: true, sourceFingerprint: draft.sourceFingerprint, at: now(), sourceCount: gap.sourceIds.length, successCount: gap.successSourceIds.length, failureCount: gap.failureSourceIds.length, reuseCount: gap.reuseEvidence.length }
    draft.updatedAt = now(); this.persist(); this.changed(workspaceId, draft.id)
    return structuredClone(draft)
  }
  async reviewDraft(input: WorkflowLearningReviewRequest): Promise<WorkflowSkillDraft> {
    const fields = body(input, ['workspaceId', 'draftId', 'verdict', 'sourceFingerprint', 'approved'], 'Workflow learning review')
    const workspaceId = this.workspace(fields.workspaceId), id = checkedText(fields.draftId, 'draftId'), fingerprint = checkedText(fields.sourceFingerprint, 'sourceFingerprint', 64)
    if (!/^[a-f0-9]{64}$/.test(fingerprint)) throw new HttpError(400, 'sourceFingerprint must be the displayed SHA-256 value')
    if (fields.verdict !== 'accepted' && fields.verdict !== 'dismissed') throw new HttpError(400, 'Review verdict must be accepted or dismissed')
    if (fields.approved !== undefined && typeof fields.approved !== 'boolean') throw new HttpError(400, 'approved must be boolean')
    if (fields.verdict === 'accepted' && fields.approved !== true) throw new HttpError(409, 'Explicit approval is required before saving a workflow skill recipe')
    const draft = this.draft(workspaceId, id)
    if (fingerprint !== draft.sourceFingerprint) throw new HttpError(409, 'Workflow source fingerprint changed; review the displayed draft again')
    const key = `${workspaceId}:${id}`, existing = this.saving.get(key)
    if (existing) {
      if (fields.verdict !== 'accepted' || existing.fingerprint !== fingerprint) throw new HttpError(409, 'A different workflow skill review is already in progress')
      return structuredClone(await existing.promise)
    }
    if (draft.reviewState === 'saved') { this.currentDraft(workspaceId, draft); return structuredClone(draft) }
    if (draft.reviewState === 'dismissed') {
      if (fields.verdict !== 'dismissed') throw new HttpError(409, 'This workflow skill draft was dismissed')
      return structuredClone(draft)
    }
    this.currentDraft(workspaceId, draft)
    if (fields.verdict === 'dismissed') { draft.reviewState = 'dismissed'; draft.updatedAt = now(); this.persist(); this.changed(workspaceId, id); return structuredClone(draft) }
    if (draft.creationStatus === 'interrupted') throw new HttpError(409, 'Recipe creation has an uncertain result; inspect the workshop before retrying')
    if (!draft.validation?.passed || draft.validation.sourceFingerprint !== fingerprint) throw new HttpError(409, 'Validate this current workflow skill draft before approving it')
    draft.creationStatus = 'creating'; draft.updatedAt = now(); this.persist()
    const promise = (async () => {
      try {
        const roots = [...new Set(this.evidence(workspaceId).sources.filter(source => draft.sourceIds.includes(source.id) && source.independence === 'task').map(source => source.originalTaskId!))]
        const creation: CapabilityDraft & { sourceIds: string[]; originalTaskId?: string } = { workspaceId, kind: 'skill', name: this.redact(draft.name), summary: this.redact(draft.summary), skillMarkdown: this.redact(draft.skillMarkdown), sourceIds: [...draft.sourceIds], ...(roots.length === 1 ? { originalTaskId: roots[0] } : {}) }
        const capability = await this.workshop.create(creation)
        draft.reviewState = 'saved'; draft.creationStatus = 'created'; draft.capabilityId = capability.id; delete draft.error; draft.updatedAt = now()
        this.persist(); this.changed(workspaceId, id)
        this.invalidateStaleDependencies(workspaceId, this.evidence(workspaceId))
        if (draft.dependencyInvalidatedAt) throw new HttpError(409, 'Recipe source changed during creation; the saved dependency was invalidated')
        return structuredClone(draft)
      } catch (error) {
        if (draft.reviewState === 'saved' && draft.dependencyInvalidatedAt) throw error
        draft.creationStatus = 'interrupted'; draft.error = 'Recipe creation result is uncertain; inspect the workshop before retrying.'; draft.updatedAt = now(); this.persist(); this.changed(workspaceId, id)
        throw new HttpError(500, draft.error)
      }
    })().finally(() => { this.saving.delete(key) })
    this.saving.set(key, { fingerprint, promise })
    return promise
  }
}

export interface WorkflowLearningRouteRequest { method: string; path: string; query?: URLSearchParams; body?: Record<string, unknown> }
export async function handleWorkflowLearningRoute(service: WorkflowLearningService, request: WorkflowLearningRouteRequest): Promise<{ status: number; body: unknown } | undefined> {
  const { method, path } = request
  if (path === '/api/workflow-learning') {
    if (method !== 'GET') throw new HttpError(405, 'Method not allowed')
    if (request.query && [...request.query.keys()].some(key => key !== 'workspaceId') || request.query?.getAll('workspaceId').length !== 1) throw new HttpError(400, 'Workflow learning requires one workspaceId query')
    return { status: 200, body: service.overview(checkedText(request.query?.get('workspaceId'), 'workspaceId')) }
  }
  if (path === '/api/workflow-learning/discover') {
    if (method !== 'POST') throw new HttpError(405, 'Method not allowed')
    const fields = body(request.body ?? {}, ['workspaceId'], 'Workflow learning discovery')
    return { status: 200, body: service.discover(checkedText(fields.workspaceId, 'workspaceId')) }
  }
  if (path === '/api/workflow-learning/remember') {
    if (method !== 'POST') throw new HttpError(405, 'Method not allowed')
    const fields = body(request.body ?? {}, ['workspaceId', 'sessionId', 'turnId', 'requestId', 'title', 'intent', 'inputs', 'outputs', 'permissions', 'steps', 'correction'], 'Session method capture')
    return { status: 200, body: service.rememberSession(fields as unknown as WorkflowRememberRequest) }
  }
  const withdrawal = path.match(/^\/api\/workflow-learning\/sources\/([^/]+)\/withdraw$/)
  if (withdrawal) {
    if (method !== 'POST') throw new HttpError(405, 'Method not allowed')
    let sourceId: string
    try { sourceId = decodeURIComponent(withdrawal[1]!) } catch { throw new HttpError(400, 'Invalid learning source id') }
    const fields = body(request.body ?? {}, ['workspaceId', 'reason'], 'Learning source withdrawal')
    return { status: 200, body: service.withdrawSource(checkedText(fields.workspaceId, 'workspaceId'), sourceId, checkedText(fields.reason, 'reason', 1000)) }
  }
  const draft = path.match(/^\/api\/workflow-learning\/drafts\/([^/]+)\/(validate|review)$/)
  if (!draft) return undefined
  if (method !== 'POST') throw new HttpError(405, 'Method not allowed')
  let id: string
  try { id = decodeURIComponent(draft[1]!) } catch { throw new HttpError(400, 'Invalid workflow skill draft id') }
  if (draft[2] === 'validate') {
    const fields = body(request.body ?? {}, ['workspaceId'], 'Workflow learning validation')
    return { status: 200, body: service.validateDraft(checkedText(fields.workspaceId, 'workspaceId'), id) }
  }
  const fields = body(request.body ?? {}, ['workspaceId', 'verdict', 'sourceFingerprint', 'approved'], 'Workflow learning review')
  return { status: 200, body: await service.reviewDraft({ ...fields, draftId: id } as unknown as WorkflowLearningReviewRequest) }
}
