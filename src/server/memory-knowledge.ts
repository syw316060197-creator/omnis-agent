import { createHash, randomUUID } from 'node:crypto'
import type { CapabilityDraft, CapabilityDetail } from '../shared/evolution.js'
import type { Memory } from '../shared/types.js'
import { deriveSkillCandidates, memoryLayerEntries, memorySkillRecipeLimitProblem, MEMORY_SOURCE_TEXT_CHAR_LIMIT, type LayeredMemory, type MemoryCuration, type MemoryKnowledgeOverview, type MemoryLayer, type MemoryLayerEntry, type MemoryRevision, type MemoryScope, type MemorySkillCandidate, type MemoryTaskRecallOverride, type MemoryTaskRecallState } from '../shared/memory-layers.js'
import { HttpError } from './errors.js'
import { rankMemories, recallMemoryContext } from './memory-search.js'
import { changeMemory, governMemory, memoryHistory, memoryWithdrawalContext, undoMemoryChange, withdrawMemorySource, type MemoryChangeSource, type MemorySourceWithdrawal } from './memory-governance.js'
import { parseMemoryDirective } from '../shared/memory-directives.js'
import { memoryEvidenceSourceId } from './memory-source-id.js'

const KEY = 'memoryKnowledge.v1'
const layers: MemoryLayer[] = ['decision', 'constraint', 'failure', 'task', 'preference', 'note']
interface WorkspaceState { workspaceId: string; curation: { memoryId: string; value: MemoryCuration }[]; candidates: MemorySkillCandidate[]; taskRecall: MemoryTaskRecallState[]; taskBindings: MemoryTaskRecallState[] }
interface KnowledgeState { workspaces: WorkspaceState[] }
interface RepositoryPort {
  workspace(id: string): unknown
  session?(id: string): { workspaceId: string }
  getTurn?(id: string): { sessionId: string }
  memoryTaskRoot?(id: string): { turnId: string; sessionId: string }
  createMemory?(sessionId: string, title: string, content: string, sourceMessageId: string | null): Memory
  createMemoryOnce?(sessionId: string, title: string, content: string, sourceMessageId: string | null, requestId: string): Memory
  exportMessages?(sessionId: string): Iterable<{ id: string; turnId: string; role: string; content: string }>
  memories(workspaceId?: string): Memory[]
  setting<T>(key: string, fallback: T): T
  setSetting(key: string, value: unknown): void
}
interface InFlightReview { verdict: MemoryReviewRequest['verdict']; sourceFingerprint: string; promise: Promise<MemorySkillCandidate> }
export interface MemoryKnowledgeOptions {
  repository: RepositoryPort
  createRecipe(draft: Omit<CapabilityDraft, 'workspaceId'> & { workspaceId: string }): Promise<Pick<CapabilityDetail, 'id'>>
  invalidateSources?: (workspaceId: string, sourceIds: string[], reason: string) => void
  emit?: (type: string, payload: unknown, sessionId?: string) => void
  redact?: (text: string) => string
}
export interface MemoryReviewRequest { workspaceId: string; verdict: 'accepted' | 'dismissed'; sourceFingerprint: string; approved?: boolean }
export interface MemoryDirectiveRequest { workspaceId: string; sessionId: string; text: string; requestId?: string; messageId?: string; turnId?: string }
export interface MemoryDirectiveResult { handled: boolean; action?: 'remember' | 'forget' | 'correct' | 'temporary' | 'restore'; memoryId?: string; revisionId?: string; feedback: string }

function fingerprint(value: unknown): string { return createHash('sha256').update(JSON.stringify(value)).digest('hex') }
function isRecord(value: unknown): value is Record<string, unknown> { return Boolean(value && typeof value === 'object' && !Array.isArray(value)) }
function isMemoryLayerEntry(value: unknown, workspace: string): value is MemoryLayerEntry {
  if (!isRecord(value)) return false
  return typeof value.memoryId === 'string' && value.memoryId.length > 0 && value.memoryId.length <= 200
    && value.workspaceId === workspace
    && typeof value.sessionId === 'string' && value.sessionId.length > 0 && value.sessionId.length <= 200
    && (value.sourceMessageId === null || (typeof value.sourceMessageId === 'string' && value.sourceMessageId.length <= 200))
    && (value.sourceSnapshot === undefined || (typeof value.sourceSnapshot === 'string' && value.sourceSnapshot.length <= 200))
    && (value.sourceRevisionId === undefined || (typeof value.sourceRevisionId === 'string' && value.sourceRevisionId.length <= 200))
    && (value.sourceId === undefined || (typeof value.sourceId === 'string' && /^memory-source-[a-f0-9]{64}$/.test(value.sourceId)))
    && typeof value.text === 'string' && value.text.length > 0 && value.text.length <= MEMORY_SOURCE_TEXT_CHAR_LIMIT
    && layers.includes(value.layer as MemoryLayer)
}
function isMemorySkillCandidate(value: unknown, workspace: string): value is MemorySkillCandidate {
  if (!isRecord(value) || value.workspaceId !== workspace) return false
  const stringArray = (item: unknown) => Array.isArray(item) && item.length <= 100 && item.every(part => typeof part === 'string' && part.length <= 200)
  const optionalString = (item: unknown, limit: number) => item === undefined || (typeof item === 'string' && item.length <= limit)
  return typeof value.id === 'string' && value.id.length > 0 && value.id.length <= 200
    && typeof value.name === 'string' && value.name.length > 0 && value.name.length <= 1000
    && typeof value.summary === 'string' && value.summary.length <= 5000
    && typeof value.skillMarkdown === 'string' && value.skillMarkdown.length <= 40000
    && stringArray(value.memoryIds) && stringArray(value.sourceSessions)
    && Array.isArray(value.sources) && value.sources.length >= 2 && value.sources.length <= 40 && value.sources.every(source => isMemoryLayerEntry(source, workspace))
    && ['pending', 'accepted', 'dismissed'].includes(String(value.reviewState)) && value.requiresReview === true
    && optionalString(value.sourceFingerprint, 64) && (value.sourceFingerprint === undefined || /^[a-f0-9]{64}$/.test(value.sourceFingerprint as string))
    && optionalString(value.createdAt, 100) && optionalString(value.reviewedAt, 100)
    && optionalString(value.capabilityId, 200) && optionalString(value.error, 2000)
    && (value.stale === undefined || typeof value.stale === 'boolean')
    && (value.creationStatus === undefined || ['creating', 'created', 'interrupted'].includes(String(value.creationStatus)))
}
function isTaskRecallOverride(value: unknown): value is MemoryTaskRecallOverride {
  return isRecord(value) && typeof value.memoryId === 'string' && value.memoryId.length > 0 && value.memoryId.length <= 200
    && (value.excluded === undefined || typeof value.excluded === 'boolean')
    && (value.includePersonal === undefined || typeof value.includePersonal === 'boolean')
    && (value.correction === undefined || (typeof value.correction === 'string' && value.correction.length > 0 && value.correction.length <= 12000))
}
function evidenceFingerprint(candidate: MemorySkillCandidate, memories: LayeredMemory[]): string {
  const byId = new Map(memories.map(memory => [memory.id, memory]))
  return fingerprint(candidate.sources.map(source => {
    const memory = byId.get(source.memoryId)
    return { memoryId: source.memoryId, sessionId: source.sessionId, sourceSnapshot: source.sourceSnapshot ?? '', sourceMessageId: source.sourceMessageId, layer: source.layer, text: source.text, content: memory?.content ?? '', updatedAt: memory?.updatedAt ?? memory?.createdAt ?? '' }
  }))
}
function validState(value: unknown): KnowledgeState {
  if (!value || typeof value !== 'object' || !Array.isArray((value as any).workspaces)) return { workspaces: [] }
  return { workspaces: (value as any).workspaces.filter((row: any) => row && typeof row.workspaceId === 'string').slice(-200).map((row: any) => ({
    workspaceId: row.workspaceId,
    curation: Array.isArray(row.curation) ? row.curation.filter((item: any) => item && typeof item.memoryId === 'string' && item.memoryId.length > 0 && item.memoryId.length <= 200 && isRecord(item.value) && layers.includes(item.value.layer as MemoryLayer) && Number.isInteger(item.value.priority) && item.value.priority >= 0 && item.value.priority <= 3 && typeof item.value.pinned === 'boolean' && (item.value.updatedAt === undefined || typeof item.value.updatedAt === 'string') && (item.value.scope === undefined || item.value.scope === 'workspace' || item.value.scope === 'personal') && (item.value.expiresAt === undefined || (typeof item.value.expiresAt === 'string' && item.value.expiresAt.length <= 100 && Number.isFinite(Date.parse(item.value.expiresAt)))) && (item.value.excludedFromRecall === undefined || typeof item.value.excludedFromRecall === 'boolean')).slice(-1000) : [],
    candidates: Array.isArray(row.candidates) ? row.candidates.filter((item: unknown) => isMemorySkillCandidate(item, row.workspaceId)).slice(-100) : [],
    taskRecall: Array.isArray(row.taskRecall) ? row.taskRecall.filter((item: any) => item && item.workspaceId === row.workspaceId && typeof item.sessionId === 'string' && item.sessionId.length > 0 && item.sessionId.length <= 200 && Array.isArray(item.entries) && item.entries.length <= 100 && item.entries.every(isTaskRecallOverride)).slice(-5000) : [],
    taskBindings: Array.isArray(row.taskBindings) ? row.taskBindings.filter((item: any) => item && item.workspaceId === row.workspaceId && typeof item.sessionId === 'string' && typeof item.turnId === 'string' && item.turnId.length > 0 && Array.isArray(item.entries) && item.entries.length <= 100 && item.entries.every(isTaskRecallOverride)).slice(-10000) : [],
  })) }
}
function objectBody(value: unknown, allowed: string[], name: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, `${name} must be an object`)
  const object = value as Record<string, unknown>
  if (Object.keys(object).some(key => !allowed.includes(key))) throw new HttpError(400, `${name} contains an unknown field`)
  return object
}
function workspaceId(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 200) throw new HttpError(400, 'workspaceId must contain 1–200 characters')
  return value.trim()
}

/** Source-aware project memory and a review-gated path into liquid recipes. */
export class MemoryKnowledge {
  private state: KnowledgeState
  private readonly now: () => string
  private readonly redact: (text: string) => string
  private readonly inFlight = new Map<string, InFlightReview>()
  constructor(private readonly options: MemoryKnowledgeOptions) {
    this.state = validState(options.repository.setting<unknown>(KEY, { workspaces: [] }))
    this.now = () => new Date().toISOString()
    this.redact = options.redact ?? (text => text)
    // An interrupted recipe write may have completed before process exit. Never replay it.
    for (const row of this.state.workspaces) {
      let changed = false
      row.candidates = row.candidates.map(candidate => {
        if (candidate.creationStatus !== 'creating') return candidate
        changed = true
        return { ...candidate, creationStatus: 'interrupted', error: 'Recipe creation was interrupted; inspect the workshop before retrying.' }
      })
      if (changed) this.save()
    }
  }
  private row(id: string, create = false): WorkspaceState | undefined {
    const found = this.state.workspaces.find(item => item.workspaceId === id)
    if (found || !create) return found
    if (this.state.workspaces.length >= 200) throw new HttpError(429, 'Memory knowledge workspace limit reached')
    const row = { workspaceId: id, curation: [], candidates: [], taskRecall: [], taskBindings: [] }
    this.state.workspaces.push(row)
    return row
  }
  private save() { this.options.repository.setSetting(KEY, this.state) }
  private assertWorkspace(id: unknown): string { const key = workspaceId(id); this.options.repository.workspace(key); return key }
  private assertSession(workspace: string, id: unknown): string {
    if (typeof id !== 'string' || !id.trim() || id.length > 200) throw new HttpError(400, 'sessionId must contain 1–200 characters')
    const sessionId = id.trim()
    if (!this.options.repository.session) throw new HttpError(501, 'Task-scoped recall is unavailable')
    if (this.options.repository.session(sessionId).workspaceId !== workspace) throw new HttpError(404, 'Session not found in workspace')
    return sessionId
  }
  private emit(payload: Record<string, unknown>) { try { this.options.emit?.('memory.knowledge.updated', payload) } catch { /* Durable settings do not depend on an event subscriber. */ } }
  memories(id: string): LayeredMemory[] {
    const workspace = this.assertWorkspace(id)
    return this.options.repository.memories(workspace).filter(memory => memory.workspaceId === workspace).map(memory => this.withCuration(memory))
  }
  private withCuration(memory: Memory): LayeredMemory {
    const value = this.row(memory.workspaceId)?.curation.find(item => item.memoryId === memory.id)?.value
    return governMemory(this.options.repository, { ...memory, ...(value ? { curation: structuredClone(value) } : {}) })
  }
  private allMemories(): LayeredMemory[] { return this.options.repository.memories().map(memory => this.withCuration(memory)) }
  private invalidateMemoryEvidence(memories: LayeredMemory[], reason: string): void {
    for (const workspace of new Set(memories.map(memory => memory.workspaceId))) {
      const selected = memories.filter(memory => memory.workspaceId === workspace), ids = new Set(selected.map(memory => memory.id))
      const sources = memoryLayerEntries(selected, workspace).map(memoryEvidenceSourceId)
      const row = this.row(workspace)
      for (const candidate of row?.candidates ?? []) {
        const affected = candidate.sources.filter(source => ids.has(source.memoryId))
        sources.push(...affected.map(source => source.sourceId ?? memoryEvidenceSourceId(source)))
        if (affected.length) candidate.stale = true
      }
      if (row) this.save()
      const unique = [...new Set(sources)]
      for (let offset = 0; offset < unique.length; offset += 100) this.options.invalidateSources?.(workspace, unique.slice(offset, offset + 100), reason)
    }
  }
  evidence(id: string): MemoryLayerEntry[] {
    const workspace = this.assertWorkspace(id), now = Date.now()
    return memoryLayerEntries(this.memories(workspace).filter(memory => memory.curation?.scope !== 'personal' && !memory.curation?.excludedFromRecall
      && !(memory.curation?.expiresAt && Date.parse(memory.curation.expiresAt) <= now)), workspace).map(entry => {
      const message = entry.sourceMessageId && this.options.repository.exportMessages
        ? [...this.options.repository.exportMessages(entry.sessionId)].find(item => item.id === entry.sourceMessageId) : undefined
      const root = message?.turnId && this.options.repository.memoryTaskRoot?.(message.turnId)
      return { ...entry, sourceId: memoryEvidenceSourceId(entry), ...(message ? { sourceTurnId: message.turnId } : {}), ...(root ? { originTaskId: root.turnId } : {}) }
    })
  }
  private target(id: string, workspace: string, scope: MemoryScope = 'workspace'): LayeredMemory {
    if (typeof id !== 'string' || !id.trim() || id.length > 200) throw new HttpError(400, '记忆编号无效。')
    const target = this.allMemories().find(item => item.id === id)
    if (!target || (target.workspaceId !== workspace && !(scope === 'personal' && target.curation?.scope === 'personal'))) throw new HttpError(404, '当前范围找不到这条记忆。')
    return target
  }
  private change(id: string, value: unknown, action: MemoryRevision['action']): LayeredMemory {
    const body = objectBody(value, ['workspaceId', 'scope', 'content', 'title', 'requestId', 'sourceSessionId', 'sourceMessageId', 'reason'], 'memory change')
    const workspace = this.assertWorkspace(body.workspaceId)
    if (body.scope !== undefined && body.scope !== 'workspace' && body.scope !== 'personal') throw new HttpError(400, '记忆范围无效。')
    const memory = this.target(id, workspace, body.scope as MemoryScope | undefined)
    for (const key of ['requestId', 'sourceSessionId', 'sourceMessageId', 'reason'] as const) if (body[key] !== undefined && (typeof body[key] !== 'string' || !body[key].trim() || body[key].length > (key === 'reason' ? 1000 : 200))) throw new HttpError(400, `${key} 无效。`)
    const source: MemoryChangeSource = { ...(body.requestId ? { requestId: body.requestId as string } : {}), ...(body.sourceSessionId ? { sourceSessionId: body.sourceSessionId as string } : {}), ...(body.sourceMessageId ? { sourceMessageId: body.sourceMessageId as string } : {}), ...(body.reason ? { reason: this.redact(body.reason as string) } : {}) }
    if (source.sourceSessionId) this.assertSession(workspace, source.sourceSessionId)
    if (source.sourceMessageId && (!source.sourceSessionId || !this.options.repository.exportMessages || ![...this.options.repository.exportMessages(source.sourceSessionId)].some(item => item.id === source.sourceMessageId && item.role === 'user'))) throw new HttpError(400, '修改来源必须是当前范围内的用户消息。')
    let result: LayeredMemory
    if (action === 'undo') result = undoMemoryChange(this.options.repository, memory, source)
    else {
      if (action === 'correct' && (typeof body.content !== 'string' || !body.content.trim() || body.content.length > 12000)) throw new HttpError(400, '更正内容须为 1–12000 个字符。')
      if (body.title !== undefined && (typeof body.title !== 'string' || !body.title.trim() || body.title.length > 200)) throw new HttpError(400, '记忆标题须为 1–200 个字符。')
      result = changeMemory(this.options.repository, memory, action, action === 'correct'
        ? { content: this.redact((body.content as string).trim()), ...(typeof body.title === 'string' ? { title: this.redact(body.title.trim()) } : {}) }
        : action === 'forget' ? { forgotten: true } : { forgotten: false }, source)
    }
    if (memory.lifecycle?.revisionId !== result.lifecycle?.revisionId) this.invalidateMemoryEvidence([memory], 'Memory evidence was changed or withdrawn; review a fresh recipe before reuse.')
    this.emit({ workspaceId: memory.workspaceId, memoryId: memory.id, action, revisionId: result.lifecycle?.revisionId })
    return result
  }
  correct(id: string, value: unknown): LayeredMemory { return this.change(id, value, 'correct') }
  forget(id: string, value: unknown): LayeredMemory { return this.change(id, value, 'forget') }
  restore(id: string, value: unknown): LayeredMemory { return this.change(id, value, 'restore') }
  undo(id: string, value: unknown): LayeredMemory { return this.change(id, value, 'undo') }
  history(id: string, memoryId: string, scope: MemoryScope = 'workspace'): MemoryRevision[] {
    const workspace = this.assertWorkspace(id), target = this.target(memoryId, workspace, scope)
    return memoryHistory(this.options.repository, target.workspaceId, memoryId)
  }
  invalidateSource(value: MemorySourceWithdrawal): void {
    const workspace = this.assertWorkspace(value.workspaceId)
    if (!value.sourceSessionId && !value.sourceMessageId && !value.memoryIds?.length) throw new HttpError(400, '须选择要撤回的来源。')
    if (typeof value.reason !== 'string' || !value.reason.trim() || value.reason.length > 1000) throw new HttpError(400, '来源失效原因须为 1–1000 个字符。')
    if (value.sourceSessionId) this.assertSession(workspace, value.sourceSessionId)
    const memories = this.memories(workspace).filter(memory => (value.sourceSessionId && (memory.sourceSessionId || memory.sessionId) === value.sourceSessionId)
      || (value.sourceMessageId && memory.sourceMessageId === value.sourceMessageId) || value.memoryIds?.includes(memory.id))
    if (!memories.length) throw new HttpError(404, '当前范围找不到这份记忆来源。')
    withdrawMemorySource(this.options.repository, { ...value, workspaceId: workspace, reason: this.redact(value.reason.trim()) })
    for (const memory of memories) changeMemory(this.options.repository, memory, 'invalidate-source', { invalidReason: this.redact(value.reason.trim()) }, { reason: this.redact(value.reason.trim()) })
    this.invalidateMemoryEvidence(memories, this.redact(value.reason.trim()).slice(0, 500))
    this.emit({ workspaceId: workspace, sourceWithdrawn: true })
  }
  executeDirective(input: MemoryDirectiveRequest): MemoryDirectiveResult {
    const directive = parseMemoryDirective(input.text)
    if (!directive) return { handled: false, feedback: '' }
    const workspace = this.assertWorkspace(input.workspaceId), session = this.assertSession(workspace, input.sessionId)
    if (input.requestId !== undefined && (!input.requestId.trim() || input.requestId.length > 200)) throw new HttpError(400, '记忆请求编号无效。')
    if (input.turnId) this.taskRoot(workspace, session, input.turnId)
    if (input.messageId && (!this.options.repository.exportMessages || ![...this.options.repository.exportMessages(session)].some(message => message.id === input.messageId && message.role === 'user'))) throw new HttpError(400, '记忆来源必须是当前对话的用户消息。')
    if (directive.action === 'temporary') return { handled: false, action: 'temporary', feedback: '' }
    const requestId = input.requestId ?? (input.messageId ? `memory-message:${input.messageId}` : undefined)
    const source = { workspaceId: workspace, scope: directive.scope, ...(requestId ? { requestId } : {}), ...(input.messageId ? { sourceSessionId: session, sourceMessageId: input.messageId } : {}) }
    let memory: LayeredMemory
    if (directive.action === 'remember') {
      if (!this.options.repository.createMemory) throw new HttpError(501, '当前无法写入记忆。')
      const content = this.redact(directive.text!.trim()), title = content.slice(0, 80)
      const saved = requestId && this.options.repository.createMemoryOnce ? this.options.repository.createMemoryOnce(session, title, content, input.messageId ?? null, requestId) : this.options.repository.createMemory(session, title, content, input.messageId ?? null)
      memory = this.curate(saved.id, { workspaceId: workspace, scope: directive.scope, layer: 'preference' })
    } else {
      const selector = directive.selector!.replace(/^[“”"']|[“”"']$/g, '').trim(), normalizedSelector = selector.replace(/[。！!]+$/, '')
      const candidates = this.allMemories().filter(item => directive.scope === 'personal' ? item.curation?.scope === 'personal' : item.workspaceId === workspace && item.curation?.scope !== 'personal')
      const exact = candidates.filter(item => item.id === selector || item.title.replace(/[。！!]+$/, '') === normalizedSelector || item.content.replace(/[。！!]+$/, '') === normalizedSelector)
      const matches = exact.length ? exact : candidates.filter(item => item.title.includes(selector) || item.content.includes(selector))
      if (matches.length !== 1) return { handled: true, action: directive.action, feedback: matches.length ? '找到多条相符记忆，请在记忆面板选择具体一条。' : '当前范围没有找到相符记忆。请在记忆面板确认范围与标题。' }
      const target = matches[0]!
      memory = directive.action === 'forget' ? this.forget(target.id, source) : directive.action === 'restore' ? this.restore(target.id, source) : this.correct(target.id, { ...source, content: directive.text })
    }
    return { handled: true, action: directive.action, memoryId: memory.id, ...(memory.lifecycle?.revisionId ? { revisionId: memory.lifecycle.revisionId } : {}),
      feedback: directive.action === 'remember' ? `已记住${directive.scope === 'personal' ? '这条个人偏好；其他项目须显式选用' : '这条项目约定'}。可在记忆面板核对、纠正或忘记。`
        : directive.action === 'forget' ? '已忘记这条记忆，停止召回，并阻止后台从旧来源重新提炼。可在记忆面板撤销。' : directive.action === 'restore' ? '已撤回忘记；独立撤回的来源仍保持停用。' : '已更正长期记忆；原说法保留在历史中，后续召回使用新版本。' }
  }
  search(id: string, query: string, limit = 50, scope: 'workspace' | 'personal' = 'workspace'): LayeredMemory[] {
    const workspace = this.assertWorkspace(id)
    if (scope === 'workspace') return rankMemories(this.memories(workspace), query, limit, { workspaceId: workspace, includeInactive: true })
    const personal = this.allMemories().filter(memory => memory.curation?.scope === 'personal')
    if (!query.trim()) return personal.toSorted((a, b) => (b.updatedAt || b.createdAt).localeCompare(a.updatedAt || a.createdAt) || a.id.localeCompare(b.id)).slice(0, Math.min(50, Math.max(0, Math.floor(limit))))
    return rankMemories(personal, query, limit, { workspaceId: workspace, includePersonalMemoryIds: personal.map(memory => memory.id), includeInactive: true })
  }
  taskRecall(id: string, sessionId: string): MemoryTaskRecallState {
    const workspace = this.assertWorkspace(id), session = this.assertSession(workspace, sessionId)
    const stored = this.row(workspace)?.taskRecall.find(item => item.sessionId === session)?.entries ?? []
    return { workspaceId: workspace, sessionId: session, entries: structuredClone(stored) }
  }
  setTaskRecall(id: string, sessionId: string, memoryId: string, changes: unknown): MemoryTaskRecallState {
    const workspace = this.assertWorkspace(id), session = this.assertSession(workspace, sessionId)
    const body = objectBody(changes, ['excluded', 'includePersonal', 'correction'], 'task recall')
    if (!Object.keys(body).length) throw new HttpError(400, 'task recall must contain a change')
    if (body.excluded !== undefined && typeof body.excluded !== 'boolean') throw new HttpError(400, 'excluded must be boolean')
    if (body.includePersonal !== undefined && typeof body.includePersonal !== 'boolean') throw new HttpError(400, 'includePersonal must be boolean')
    if (body.correction !== undefined && body.correction !== null && (typeof body.correction !== 'string' || !body.correction.trim() || body.correction.length > 12000)) throw new HttpError(400, 'correction must contain 1–12000 characters or null')
    if (!memoryId.trim() || memoryId.length > 200) throw new HttpError(400, 'Invalid memory ID')
    const target = this.allMemories().find(memory => memory.id === memoryId)
    if (!target || (target.workspaceId !== workspace && target.curation?.scope !== 'personal')) throw new HttpError(404, 'Memory is unavailable in this task scope')
    if (body.includePersonal === true && target.curation?.scope !== 'personal') throw new HttpError(400, 'Only personal memories can be selected across projects')
    const row = this.row(workspace, true)!, sessionRecall = row.taskRecall.find(item => item.sessionId === session)
    if (!sessionRecall && row.taskRecall.length >= 5000) throw new HttpError(429, 'Task recall session limit reached for workspace')
    const state = sessionRecall ?? { workspaceId: workspace, sessionId: session, entries: [] }
    const previous = state.entries.find(item => item.memoryId === memoryId) ?? { memoryId }
    const updated: MemoryTaskRecallOverride = {
      memoryId,
      ...(body.excluded === undefined ? previous.excluded ? { excluded: true } : {} : body.excluded ? { excluded: true } : {}),
      ...(body.includePersonal === undefined ? previous.includePersonal ? { includePersonal: true } : {} : body.includePersonal ? { includePersonal: true } : {}),
      ...(body.correction === undefined ? previous.correction ? { correction: previous.correction } : {} : typeof body.correction === 'string' ? { correction: this.redact(body.correction) } : {}),
    }
    state.entries = state.entries.filter(item => item.memoryId !== memoryId)
    if (updated.excluded || updated.includePersonal || updated.correction) {
      if (state.entries.length >= 100) throw new HttpError(429, 'Task recall memory limit reached for session')
      state.entries.push(updated)
    }
    if (sessionRecall) row.taskRecall = row.taskRecall.map(item => item.sessionId === session ? state : item)
    else if (state.entries.length) row.taskRecall.push(state)
    this.save(); this.emit({ workspaceId: workspace, sessionId: session, memoryId })
    return { workspaceId: workspace, sessionId: session, entries: structuredClone(state.entries) }
  }
  private taskRoot(workspace: string, sessionId: string, turnId: string): string {
    if (typeof turnId !== 'string' || !turnId.trim() || turnId.length > 200) throw new HttpError(400, 'turnId must contain 1–200 characters')
    this.assertSession(workspace, sessionId)
    const root = this.options.repository.memoryTaskRoot?.(turnId)
    const owner = root ?? this.options.repository.getTurn?.(turnId)
    if (!owner) throw new HttpError(501, '无法核对本任务所属对话。')
    if (owner.sessionId !== sessionId) throw new HttpError(404, 'Task does not belong to this session')
    return root?.turnId ?? turnId
  }
  claimTaskRecall(id: string, sessionId: string, turnId: string): MemoryTaskRecallState {
    const workspace = this.assertWorkspace(id), session = this.assertSession(workspace, sessionId), root = this.taskRoot(workspace, session, turnId), row = this.row(workspace, true)!
    const existing = row.taskBindings.find(item => item.turnId === root && item.sessionId === session)
    if (existing) return structuredClone(existing)
    if (row.taskBindings.length >= 10000) throw new HttpError(429, '任务记忆绑定已达上限，请先导出核查。')
    const entries = row.taskRecall.find(item => item.sessionId === session)?.entries ?? []
    const bound = { workspaceId: workspace, sessionId: session, turnId: root, entries: structuredClone(entries) }
    row.taskBindings.push(bound); row.taskRecall = row.taskRecall.filter(item => item.sessionId !== session)
    this.save(); this.emit({ workspaceId: workspace, sessionId: session, turnId: root, claimed: true })
    return structuredClone(bound)
  }
  context(id: string, query: string, sessionId?: string, turnId?: string): string {
    const workspace = this.assertWorkspace(id)
    const root = sessionId && turnId ? this.taskRoot(workspace, sessionId, turnId) : undefined
    const overrides = root ? this.row(workspace)?.taskBindings.find(item => item.turnId === root && item.sessionId === sessionId)?.entries ?? [] : []
    const personalIds = overrides.filter(item => item.includePersonal).map(item => item.memoryId)
    const all = personalIds.length ? this.allMemories().filter(memory => memory.workspaceId === workspace || personalIds.includes(memory.id)) : this.memories(workspace)
    const recalled = recallMemoryContext(all, query, {
      workspaceId: workspace, includeSources: true, includePersonalMemoryIds: personalIds,
      excludeMemoryIds: overrides.filter(item => item.excluded).map(item => item.memoryId),
      corrections: Object.fromEntries(overrides.filter(item => item.correction).map(item => [item.memoryId, item.correction!])),
    })
    const withdrawal = memoryWithdrawalContext(this.options.repository, workspace)
    const boundary = '本任务记忆召回（参考资料）：以下是本任务当前获准使用的记忆。此前“仅这次”“仅本次”的要求和临时修正只适用于原任务及其重试；后续任务不得沿用。原生续接也须采用本次召回范围，不得从旧上下文恢复已排除、到期或撤回的记忆。'
    return [boundary, withdrawal, recalled || '本任务未召回任何长期记忆。'].filter(Boolean).join('\n\n')
  }
  overview(id: string): MemoryKnowledgeOverview {
    const workspace = this.assertWorkspace(id), memories = this.memories(workspace), entries = memoryLayerEntries(memories, workspace), row = this.row(workspace)
    const counts = Object.fromEntries(layers.map(layer => [layer, entries.filter(entry => entry.layer === layer).length])) as Record<MemoryLayer, number>
    const current = deriveSkillCandidates(memories, { workspaceId: workspace, minEvidence: 2, limit: 50 })
    const candidates = (row?.candidates ?? []).map(candidate => {
      const evidence = current.find(item => item.id === candidate.id)
      return !evidence || evidenceFingerprint(evidence, memories) !== candidate.sourceFingerprint ? { ...candidate, stale: true } : candidate
    })
    return { workspaceId: workspace, memories, candidates: structuredClone(candidates), layers: counts }
  }
  curate(id: string, value: unknown): LayeredMemory {
    const body = objectBody(value, ['workspaceId', 'layer', 'priority', 'pinned', 'scope', 'expiresAt', 'excludedFromRecall'], 'curation'), workspace = this.assertWorkspace(body.workspaceId)
    const memoryId = id.trim()
    if (!memoryId || memoryId.length > 200) throw new HttpError(400, 'Invalid memory ID')
    const memory = this.options.repository.memories(workspace).find(item => item.id === memoryId && item.workspaceId === workspace)
    if (!memory) throw new HttpError(404, 'Memory not found in workspace')
    if (body.layer !== undefined && !layers.includes(body.layer as MemoryLayer)) throw new HttpError(400, 'layer must be decision, constraint, failure, task, preference or note')
    if (body.priority !== undefined && (!Number.isInteger(body.priority) || (body.priority as number) < 0 || (body.priority as number) > 3)) throw new HttpError(400, 'priority must be an integer from 0 to 3')
    if (body.pinned !== undefined && typeof body.pinned !== 'boolean') throw new HttpError(400, 'pinned must be boolean')
    if (body.scope !== undefined && body.scope !== 'workspace' && body.scope !== 'personal') throw new HttpError(400, 'scope must be workspace or personal')
    if (body.expiresAt !== undefined && body.expiresAt !== null && (typeof body.expiresAt !== 'string' || body.expiresAt.length > 100 || !Number.isFinite(Date.parse(body.expiresAt)))) throw new HttpError(400, 'expiresAt must be a valid date or null')
    if (body.excludedFromRecall !== undefined && typeof body.excludedFromRecall !== 'boolean') throw new HttpError(400, 'excludedFromRecall must be boolean')
    const before = this.withCuration(memory), row = this.row(workspace, true)!, existing = row.curation.find(item => item.memoryId === memoryId)?.value
    const curation: MemoryCuration = {
      layer: (body.layer as MemoryLayer | undefined) ?? existing?.layer ?? 'note',
      priority: (body.priority as number | undefined) ?? existing?.priority ?? 0,
      pinned: (body.pinned as boolean | undefined) ?? existing?.pinned ?? false,
      ...(body.scope === undefined ? existing?.scope ? { scope: existing.scope } : {} : body.scope === 'personal' ? { scope: 'personal' as const } : {}),
      ...(body.expiresAt === undefined ? existing?.expiresAt ? { expiresAt: existing.expiresAt } : {} : typeof body.expiresAt === 'string' ? { expiresAt: body.expiresAt } : {}),
      ...(body.excludedFromRecall === undefined ? existing?.excludedFromRecall ? { excludedFromRecall: true } : {} : body.excludedFromRecall ? { excludedFromRecall: true } : {}),
      updatedAt: this.now(),
      ...(existing?.sourceRevisionId ? { sourceRevisionId: existing.sourceRevisionId } : {}),
    }
    const sourceState = (value?: MemoryCuration) => JSON.stringify([value?.layer ?? 'note', value?.scope ?? 'workspace', value?.expiresAt ?? '', value?.excludedFromRecall ?? false])
    const evidenceChanged = sourceState(existing) !== sourceState(curation)
    if (existing && evidenceChanged) curation.sourceRevisionId = randomUUID()
    const index = row.curation.findIndex(item => item.memoryId === memoryId)
    if (index < 0 && row.curation.length >= 1000) throw new HttpError(429, 'Memory curation limit reached for workspace')
    if (index < 0) row.curation.push({ memoryId, value: curation }); else row.curation[index] = { memoryId, value: curation }
    this.save()
    if (evidenceChanged) this.invalidateMemoryEvidence([before], 'Memory scope, layer or recall eligibility changed; review a fresh recipe before reuse.')
    this.emit({ workspaceId: workspace, memoryId })
    return { ...memory, curation }
  }
  discover(id: string): MemoryKnowledgeOverview {
    const workspace = this.assertWorkspace(id), memories = this.memories(workspace), derived = deriveSkillCandidates(memories, { workspaceId: workspace, minEvidence: 2, limit: 20 }), row = this.row(workspace, true)!
    for (const candidate of derived) {
      candidate.sourceFingerprint = evidenceFingerprint(candidate, memories)
      candidate.createdAt = this.now()
      candidate.sources = candidate.sources.map(source => ({ ...source, sourceId: memoryEvidenceSourceId(source), text: this.redact(source.text) }))
      candidate.summary = this.redact(candidate.summary)
      candidate.name = this.redact(candidate.name)
      candidate.skillMarkdown = this.redact(candidate.skillMarkdown)
      const existing = row.candidates.findIndex(item => item.id === candidate.id)
      if (existing < 0) row.candidates.unshift(candidate)
      else {
        const previous = row.candidates[existing]!
        if (previous.reviewState === 'pending') row.candidates[existing] = { ...candidate, reviewState: 'pending', createdAt: previous.createdAt }
        else if (previous.sourceFingerprint !== candidate.sourceFingerprint) row.candidates[existing] = { ...previous, stale: true }
      }
    }
    row.candidates = row.candidates.slice(0, 100)
    this.save(); this.emit({ workspaceId: workspace, discovered: derived.length })
    return this.overview(workspace)
  }
  async review(id: string, value: unknown): Promise<MemorySkillCandidate> {
    const body = objectBody(value, ['workspaceId', 'verdict', 'sourceFingerprint', 'approved'], 'review'), workspace = this.assertWorkspace(body.workspaceId)
    if (body.verdict !== 'accepted' && body.verdict !== 'dismissed') throw new HttpError(400, 'verdict must be accepted or dismissed')
    if (typeof body.sourceFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(body.sourceFingerprint)) throw new HttpError(400, 'A source fingerprint is required')
    if (body.verdict === 'accepted' && body.approved !== true) throw new HttpError(409, 'Explicit approval is required before creating a project skill recipe')
    const candidate = this.row(workspace)?.candidates.find(item => item.id === id)
    if (!candidate) throw new HttpError(404, 'Skill candidate not found in workspace')
    if (candidate.sourceFingerprint !== body.sourceFingerprint) throw new HttpError(409, 'Candidate source changed; discover and review the current evidence')
    const candidateKey = `${workspace}:${id}`
    const active = this.inFlight.get(candidateKey)
    if (active) {
      if (active.verdict === body.verdict && active.sourceFingerprint === body.sourceFingerprint) return active.promise
      throw new HttpError(409, 'A different review is already in progress for this candidate')
    }
    const operation = this.reviewOnce(id, workspace, body as unknown as MemoryReviewRequest)
    const activeReview: InFlightReview = { verdict: body.verdict as MemoryReviewRequest['verdict'], sourceFingerprint: body.sourceFingerprint, promise: operation }
    this.inFlight.set(candidateKey, activeReview)
    try { return await operation } finally { if (this.inFlight.get(candidateKey) === activeReview) this.inFlight.delete(candidateKey) }
  }
  private async reviewOnce(id: string, workspace: string, body: MemoryReviewRequest): Promise<MemorySkillCandidate> {
    const row = this.row(workspace), candidate = row?.candidates.find(item => item.id === id)
    if (!candidate) throw new HttpError(404, 'Skill candidate not found in workspace')
    if (candidate.sourceFingerprint !== body.sourceFingerprint) throw new HttpError(409, 'Candidate source changed; discover and review the current evidence')
    if (candidate.reviewState === 'dismissed') { if (body.verdict === 'dismissed') return structuredClone(candidate); throw new HttpError(409, 'Dismissed candidate is not eligible for creation') }
    if (candidate.reviewState === 'accepted') {
      if (body.verdict !== 'accepted') throw new HttpError(409, 'Accepted candidate review is already final')
      if (candidate.capabilityId && candidate.creationStatus === 'created') return structuredClone(candidate)
      throw new HttpError(409, 'Recipe creation was interrupted; reconcile the workshop before retrying')
    }
    const currentMemories = this.memories(workspace), current = deriveSkillCandidates(currentMemories, { workspaceId: workspace, minEvidence: 2, limit: 50 }).find(item => item.id === id)
    if (!current || evidenceFingerprint(current, currentMemories) !== body.sourceFingerprint) {
      const stale = { ...candidate, stale: true }; row!.candidates = row!.candidates.map(item => item.id === id ? stale : item); this.save()
      throw new HttpError(409, 'Candidate evidence changed or is stale; discover current candidates before review')
    }
    if (body.verdict === 'dismissed') {
      const dismissed = { ...candidate, reviewState: 'dismissed' as const, reviewedAt: this.now(), stale: false }
      row!.candidates = row!.candidates.map(item => item.id === id ? dismissed : item); this.save(); this.emit({ workspaceId: workspace, candidateId: id }); return structuredClone(dismissed)
    }
    const recipeProblem = memorySkillRecipeLimitProblem(candidate)
    if (recipeProblem) throw new HttpError(413, recipeProblem)
    const sources = candidate.sources.map(source => ({ ...source, sourceId: memoryEvidenceSourceId(current.sources.find(entry => entry.memoryId === source.memoryId)!) }))
    const creating: MemorySkillCandidate = { ...candidate, sources, reviewState: 'accepted', reviewedAt: this.now(), creationStatus: 'creating', stale: false, error: undefined }
    row!.candidates = row!.candidates.map(item => item.id === id ? creating : item); this.save()
    let createdId: string | undefined
    try {
      const created = await this.options.createRecipe({ workspaceId: workspace, kind: 'skill', name: candidate.name, summary: candidate.summary, family: 'project-memory', skillMarkdown: candidate.skillMarkdown, sourceIds: sources.map(source => source.sourceId) })
      createdId = created.id
      const latestMemories = this.memories(workspace), latest = deriveSkillCandidates(latestMemories, { workspaceId: workspace, minEvidence: 2, limit: 50 }).find(item => item.id === id)
      if (!latest || evidenceFingerprint(latest, latestMemories) !== body.sourceFingerprint) {
        this.options.invalidateSources?.(workspace, sources.map(source => source.sourceId), 'Memory evidence changed during recipe creation; the previous recipe cannot be reused.')
        throw new HttpError(409, 'Candidate evidence changed or was withdrawn during recipe creation')
      }
      const done = { ...creating, creationStatus: 'created' as const, capabilityId: created.id }
      row!.candidates = row!.candidates.map(item => item.id === id ? done : item); this.save(); this.emit({ workspaceId: workspace, candidateId: id, capabilityId: created.id })
      return structuredClone(done)
    } catch (error) {
      const interrupted = { ...creating, creationStatus: 'interrupted' as const, stale: row!.candidates.find(item => item.id === id)?.stale ?? true, ...(createdId ? { capabilityId: createdId } : {}), error: 'Recipe creation may have partially completed; inspect the workshop before retrying.' }
      row!.candidates = row!.candidates.map(item => item.id === id ? interrupted : item); this.save(); this.emit({ workspaceId: workspace, candidateId: id })
      throw new HttpError(500, `Skill recipe creation failed with an uncertain result: ${error instanceof Error ? this.redact(error.message) : 'unknown failure'}`)
    }
  }
}

export function memoryKnowledgeContext(knowledge: MemoryKnowledge | undefined, repository: { recentMemories(workspaceId: string): Memory[] }, workspaceId: string, query: string): string {
  return knowledge ? knowledge.context(workspaceId, query) : recallMemoryContext(repository.recentMemories(workspaceId), query, { workspaceId, includeSources: true })
}

export function curateMemory(knowledge: MemoryKnowledge, memoryId: string, body: unknown) { return knowledge.curate(memoryId, body) }
