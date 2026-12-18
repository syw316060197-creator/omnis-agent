import type { Memory } from './types.js'

export type MemoryLayer = 'decision' | 'constraint' | 'failure' | 'task' | 'preference' | 'note'
export type MemoryScope = 'workspace' | 'personal'
export interface MemoryCuration {
  layer: MemoryLayer; priority: number; pinned: boolean; updatedAt?: string
  scope?: MemoryScope; expiresAt?: string; excludedFromRecall?: boolean; sourceRevisionId?: string
}
export type MemoryDocument = NonNullable<Memory['structured']> & { constraints?: string[]; failures?: string[]; tasks?: string[]; preferences?: string[] }
export interface MemoryLifecycle { status: 'active' | 'forgotten' | 'source-invalid' | 'superseded'; revisionId?: string; reason?: string }
export type LayeredMemory = Memory & { structured?: MemoryDocument; curation?: MemoryCuration; lifecycle?: MemoryLifecycle }
export interface MemoryRevision {
  id: string; memoryId: string; workspaceId: string; action: 'correct' | 'forget' | 'restore' | 'undo' | 'invalidate-source'; createdAt: string
  requestId?: string; sourceSessionId?: string; sourceMessageId?: string; reason?: string; content?: string
}
export interface MemoryLayerEntry {
  layer: MemoryLayer; text: string; memoryId: string; workspaceId: string; sessionId: string
  sourceMessageId: string | null; sourceSnapshot?: string; sourceRevisionId?: string; sourceId?: string; scope?: MemoryScope; expiresAt?: string
  originTaskId?: string; sourceTurnId?: string
}
export interface MemorySkillCandidate {
  id: string; workspaceId: string; name: string; summary: string; skillMarkdown: string
  memoryIds: string[]; sourceSessions: string[]; sources: MemoryLayerEntry[]
  reviewState: 'pending' | 'accepted' | 'dismissed'; requiresReview: true
  sourceFingerprint?: string; createdAt?: string; reviewedAt?: string; capabilityId?: string; stale?: boolean
  creationStatus?: 'creating' | 'created' | 'interrupted'; error?: string
}
export interface MemoryReviewRequest { workspaceId: string; verdict: 'accepted' | 'dismissed'; sourceFingerprint: string; approved?: boolean }
export interface MemoryTaskRecallOverride { memoryId: string; excluded?: boolean; includePersonal?: boolean; correction?: string }
export interface MemoryTaskRecallState { workspaceId: string; sessionId: string; entries: MemoryTaskRecallOverride[]; turnId?: string }
export interface MemoryKnowledgeOverview { workspaceId: string; memories: LayeredMemory[]; candidates: MemorySkillCandidate[]; layers: Record<MemoryLayer, number> }
export const memoryLayerLabels: Record<MemoryLayer, string> = { decision: '决策', constraint: '约束', failure: '失败经验', task: '后续任务', preference: '偏好', note: '笔记' }
export const MEMORY_SKILL_RECIPE_LIMITS = { nameBytes: 100, summaryBytes: 500, markdownBytes: 16_384 } as const
export const MEMORY_SOURCE_TEXT_CHAR_LIMIT = 12_000

export function memoryTextByteLength(value: string): number { return new TextEncoder().encode(value).byteLength }
export function memorySkillRecipeLimitProblem(candidate: Pick<MemorySkillCandidate, 'name' | 'summary' | 'skillMarkdown'>): string | null {
  if (!candidate.name.trim() || memoryTextByteLength(candidate.name) > MEMORY_SKILL_RECIPE_LIMITS.nameBytes) return `Recipe name must be 1–${MEMORY_SKILL_RECIPE_LIMITS.nameBytes} UTF-8 bytes`
  if (memoryTextByteLength(candidate.summary) > MEMORY_SKILL_RECIPE_LIMITS.summaryBytes) return `Recipe summary must be at most ${MEMORY_SKILL_RECIPE_LIMITS.summaryBytes} UTF-8 bytes`
  if (!candidate.skillMarkdown.trim() || memoryTextByteLength(candidate.skillMarkdown) > MEMORY_SKILL_RECIPE_LIMITS.markdownBytes) return `Recipe body must be 1–${MEMORY_SKILL_RECIPE_LIMITS.markdownBytes} UTF-8 bytes`
  return null
}
function sliceUtf8(value: string, maximumBytes: number): string {
  let result = '', used = 0
  for (const character of value) {
    const codePoint = character.codePointAt(0)!
    const bytes = codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4
    if (used + bytes > maximumBytes) break
    result += character; used += bytes
  }
  return result
}

/** Old edited generated notes retain their original JSON for provenance, not as current facts. */
export function memoryLayerEntries(memories: LayeredMemory[], workspaceId: string): MemoryLayerEntry[] {
  const entries: MemoryLayerEntry[] = []
  for (const memory of memories) {
    if (memory.workspaceId !== workspaceId || (memory.lifecycle && memory.lifecycle.status !== 'active')) continue
    const sourceRevisionId = [memory.lifecycle?.revisionId, memory.curation?.sourceRevisionId].filter(Boolean).join(':')
    const source = { memoryId: memory.id, workspaceId, sessionId: memory.sourceSessionId || memory.sessionId, sourceMessageId: memory.sourceMessageId, ...(memory.sourceSnapshot ? { sourceSnapshot: memory.sourceSnapshot } : {}), ...(sourceRevisionId ? { sourceRevisionId } : {}), ...(memory.curation?.scope === 'personal' ? { scope: 'personal' as const } : { scope: 'workspace' as const }), ...(memory.curation?.expiresAt ? { expiresAt: memory.curation.expiresAt } : {}) }
    const document = memory.autoGenerated && memory.updatedAt ? undefined : memory.structured
    const facts: [MemoryLayer, string[]][] = document
      ? [['decision', document.decisions], ['constraint', document.constraints ?? []], ['failure', [...(document.failures ?? []), ...document.pitfalls]], ['task', document.tasks ?? []], ['preference', document.preferences ?? []]]
      : []
    const before = entries.length
    for (const [layer, texts] of facts) for (const text of [...new Set(texts)]) if (text.trim()) entries.push({ ...source, layer, text })
    if (entries.length === before) entries.push({ ...source, layer: memory.curation?.layer ?? 'note', text: memory.content })
  }
  return entries
}

function normalized(value: string): string { return value.normalize('NFKC').toLocaleLowerCase().replace(/[\p{P}\p{Z}\s]+/gu, ' ').trim() }
function stableId(value: string): string { let hash = 2166136261; for (const char of value) hash = Math.imul(hash ^ char.codePointAt(0)!, 16777619); return `memory-skill-${(hash >>> 0).toString(16)}` }

/** Deterministic discovery is local and produces review candidates, never executable tools. */
export function deriveSkillCandidates(memories: LayeredMemory[], options: { workspaceId: string; minEvidence?: number; limit?: number }): MemorySkillCandidate[] {
  const minimum = Math.max(1, Math.min(20, options.minEvidence ?? 2)), limit = Math.max(0, Math.min(50, options.limit ?? 20))
  if (!limit) return []
  const groups = new Map<string, MemoryLayerEntry[]>()
  const now = Date.now()
  for (const entry of memoryLayerEntries(memories, options.workspaceId)) {
    if (entry.scope === 'personal' || memories.find(memory => memory.id === entry.memoryId)?.curation?.excludedFromRecall) continue
    if (entry.expiresAt && Number.isFinite(Date.parse(entry.expiresAt)) && Date.parse(entry.expiresAt) <= now) continue
    if (entry.layer === 'note' || entry.layer === 'task' || entry.text.trim().length < 12 || entry.text.length > MEMORY_SOURCE_TEXT_CHAR_LIMIT) continue
    const key = `${entry.layer}:${normalized(entry.text)}`
    const group = groups.get(key) ?? []
    if (group.length < 20 && !group.some(item => item.memoryId === entry.memoryId || item.sessionId === entry.sessionId)) group.push(entry)
    groups.set(key, group)
  }
  const candidates: MemorySkillCandidate[] = []
  for (const [key, sources] of [...groups.entries()].filter(([, items]) => new Set(items.map(item => item.sessionId)).size >= minimum).sort(([a, left], [b, right]) => right.length - left.length || a.localeCompare(b))) {
    if (candidates.length >= limit) break
    const text = sources[0]!.text, name = sliceUtf8(`${memoryLayerLabels[sources[0]!.layer]} · ${text}`, MEMORY_SKILL_RECIPE_LIMITS.nameBytes)
    const summary = sliceUtf8(text, MEMORY_SKILL_RECIPE_LIMITS.summaryBytes)
    const sourceRefs = sources.map(source => `- ${source.layer} · memory ${source.memoryId} · session ${source.sessionId}${source.sourceSnapshot ? ` · snapshot ${source.sourceSnapshot}` : ''}`).join('\n')
    const skillMarkdown = `# ${name}\n\n## 适用范围\n仅用于当前工作区内与来源经验相符的任务。使用前核对当前要求；这些历史经验可能已过时。\n\n## 已观察的经验\n${text}\n\n## 使用步骤\n1. 阅读关联来源并核对事实与适用边界。\n2. 按经验处理当前任务中的相同条件。\n3. 依据当前任务验证结果；不要把历史记录当作本次成功证据。\n\n## 来源记忆\n${sourceRefs}`
    if (memoryTextByteLength(skillMarkdown) > MEMORY_SKILL_RECIPE_LIMITS.markdownBytes) continue
    candidates.push({
      id: stableId(`${options.workspaceId}:${key}:${JSON.stringify(sources.map(source => [source.memoryId, source.sourceMessageId, source.sourceSnapshot ?? '', source.sourceRevisionId ?? '', source.text]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))))}`), workspaceId: options.workspaceId, name, summary, skillMarkdown,
      memoryIds: sources.map(item => item.memoryId).sort(), sourceSessions: [...new Set(sources.map(item => item.sessionId))].sort(), sources,
      reviewState: 'pending', requiresReview: true,
    })
  }
  return candidates
}
