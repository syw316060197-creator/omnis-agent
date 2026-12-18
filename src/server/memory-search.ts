import type { Memory } from '../shared/types.js'
import { memoryLayerEntries, type LayeredMemory } from '../shared/memory-layers.js'

const MAX_INDEXED_MEMORIES = 500
const MAX_FEATURES_PER_MEMORY = 1500
const MAX_QUERY_CHARS = 256
const MAX_RESULTS = 50
const MAX_CONTEXT_CHARS = 12000
const MEMORY_STALE_AFTER_DAYS = 180

type FeatureMap = Map<string, number>
export interface MemoryRecallOptions {
  workspaceId?: string
  includeSources?: boolean
  /** Personal memories are cross-project only when the current task selected their IDs. */
  includePersonalMemoryIds?: string[]
  excludeMemoryIds?: string[]
  /** Request-only replacements; the stored memory and its provenance remain intact. */
  corrections?: Record<string, string>
  /** Injectable clock for deterministic local checks. */
  now?: string
}
export interface MemorySearchOptions extends MemoryRecallOptions {
  /** Management searches include inactive records so users can inspect or restore them. */
  includeInactive?: boolean
}

function scoped(memories: Memory[], options: MemorySearchOptions): LayeredMemory[] {
  const workspaceId = options.workspaceId ?? memories[0]?.workspaceId
  if (!workspaceId || (!options.workspaceId && memories.some(item => item.workspaceId !== workspaceId))) return []
  const personalIds = new Set(options.includePersonalMemoryIds ?? [])
  const excludedIds = new Set(options.excludeMemoryIds ?? [])
  const now = Date.parse(options.now ?? new Date().toISOString())
  return (memories as LayeredMemory[]).filter(item => {
    const currentWorkspace = item.workspaceId === workspaceId && item.curation?.scope !== 'personal'
    const selectedPersonal = item.curation?.scope === 'personal' && personalIds.has(item.id)
    const expiresAt = item.curation?.expiresAt ? Date.parse(item.curation.expiresAt) : Number.NaN
    return (currentWorkspace || selectedPersonal)
      && (options.includeInactive || (!item.lifecycle || item.lifecycle.status === 'active'))
      && (options.includeInactive || !item.curation?.excludedFromRecall)
      && !excludedIds.has(item.id)
      && (options.includeInactive || !(Number.isFinite(expiresAt) && expiresAt <= now))
  }).map(item => {
    const correction = options.corrections?.[item.id]
    return correction === undefined ? item : { ...item, title: correction.slice(0, 80), content: correction, structured: undefined }
  })
}

const conceptGroups: [string, string[]][] = [
  ['memory', ['memory', 'memories', 'long term memory', 'contextual memory', '记忆', '长期记忆', '项目记忆', '记忆库']],
  ['preference', ['preference', 'preferences', 'personal preference', 'personal preferences', 'user preference', '偏好', '个人偏好', '习惯', '风格']],
  ['search', ['search', 'retrieval', 'retrieve', 'recall', 'find', '检索', '搜索', '查找', '回忆', '找回']],
  ['source', ['source', 'provenance', 'citation', 'citations', 'reference', '出处', '来源', '引用', '凭据']],
  ['local', ['local', 'offline', 'on device', 'privacy', '本地', '离线', '本机', '隐私']],
  ['workflow', ['workflow', 'workflows', 'process', '流程', '工作流']],
  ['skill', ['skill', 'skills', 'capability', 'capabilities', '技能', '能力', '配方']],
  ['expiry', ['expiry', 'expires', 'stale', 'outdated', '过期', '过时', '陈旧']],
  ['retry', ['retry', 'recovery', '重试', '恢复']],
  ['document', ['document', 'documents', 'file', 'files', '文档', '文件', '资料']],
]

function containsConceptTerm(corpus: string, term: string): boolean {
  if (/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(term)) return corpus.includes(term)
  const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\s+/g, '\\s+')
  return new RegExp(`(?:^|[^\\p{L}\\p{N}])${escaped}(?:$|[^\\p{L}\\p{N}])`, 'u').test(corpus)
}

function conceptFeatures(value: string): string[] {
  const normalized = value.normalize('NFKC').toLocaleLowerCase()
  return conceptGroups.flatMap(([concept, aliases]) => aliases.some(alias => containsConceptTerm(normalized, alias)) ? [`concept:${concept}`] : [])
}

function priority(memory: LayeredMemory): number { return Number.isInteger(memory.curation?.priority) ? Math.max(0, Math.min(3, memory.curation!.priority)) : 0 }
function pinned(memory: LayeredMemory): boolean { return memory.curation?.pinned === true }
function comparePreferred(a: LayeredMemory, b: LayeredMemory): number { return Number(pinned(b)) - Number(pinned(a)) || priority(b) - priority(a) || compareRecent(a, b) }

function addFeature(features: FeatureMap, feature: string, weight: number) {
  features.set(feature, (features.get(feature) ?? 0) + weight)
}

function latinWords(value: string): string[] {
  const chunks = value.match(/[A-Za-z0-9]+/g) ?? []
  const words: string[] = []
  for (const chunk of chunks) {
    const split = chunk.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z])([A-Z][a-z])/g, '$1 $2')
    const whole = chunk.toLowerCase()
    words.push(whole)
    for (const part of split.split(/\s+/)) {
      const word = part.toLowerCase()
      if (word && word !== whole) words.push(word)
    }
  }
  return words
}

function featureOccurrences(value: string): string[] {
  const normalized = value.normalize('NFKC')
  const output = latinWords(normalized)
  const runs = normalized.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu) ?? []
  for (const run of runs) {
    const chars = Array.from(run)
    output.push(...chars)
    for (let width = 2; width <= 3; width++) {
      for (let start = 0; start + width <= chars.length; start++) output.push(chars.slice(start, start + width).join(''))
    }
  }
  return output
}

function boundedOccurrences(value: string, maxFeatures: number): string[] {
  const occurrences = featureOccurrences(value)
  if (occurrences.length <= maxFeatures) return occurrences
  const sampled: string[] = []
  const step = occurrences.length / maxFeatures
  for (let index = 0; index < maxFeatures; index++) sampled.push(occurrences[Math.floor(index * step)]!)
  return sampled
}

function recentTimestamp(memory: Memory): string {
  return memory.updatedAt || memory.createdAt
}

function compareRecent(a: Memory, b: Memory): number {
  const byDate = recentTimestamp(b).localeCompare(recentTimestamp(a))
  return byDate || a.id.localeCompare(b.id)
}

function indexingCorpus(memories: LayeredMemory[]): LayeredMemory[] {
  if (memories.length <= MAX_INDEXED_MEMORIES) return memories.toSorted(comparePreferred)
  const newest: Memory[] = []
  for (const memory of memories) {
    if (newest.length < MAX_INDEXED_MEMORIES) {
      newest.push(memory)
      let child = newest.length - 1
      while (child > 0) {
        const parent = Math.floor((child - 1) / 2)
        if (comparePreferred(newest[parent]!, newest[child]!) >= 0) break
        ;[newest[parent], newest[child]] = [newest[child]!, newest[parent]!]
        child = parent
      }
      continue
    }
    if (comparePreferred(memory, newest[0]!) >= 0) continue
    newest[0] = memory
    let parent = 0
    while (true) {
      const left = parent * 2 + 1, right = left + 1
      let oldest = parent
      if (left < newest.length && comparePreferred(newest[left]!, newest[oldest]!) > 0) oldest = left
      if (right < newest.length && comparePreferred(newest[right]!, newest[oldest]!) > 0) oldest = right
      if (oldest === parent) break
      ;[newest[parent], newest[oldest]] = [newest[oldest]!, newest[parent]!]
      parent = oldest
    }
  }
  return newest.toSorted(comparePreferred)
}

function memoryFeatures(memory: Memory): FeatureMap {
  const features: FeatureMap = new Map()
  const title = boundedOccurrences(memory.title.slice(0, 200), 300)
  for (const feature of title) addFeature(features, feature, 2)
  for (const feature of conceptFeatures(memory.title.slice(0, 200))) addFeature(features, feature, 2)

  const facts = memoryLayerEntries([memory as LayeredMemory], memory.workspaceId).filter(entry => entry.layer !== 'note').map(entry => entry.text).join('\n').slice(0, 3000)
  const factFeatures = boundedOccurrences(facts, 500)
  for (const feature of conceptFeatures(facts)) addFeature(features, feature, 1.5)
  const content = memory.content.length <= 1600
    ? memory.content
    : `${memory.content.slice(0, 1200)} ${memory.content.slice(-400)}`
  const room = Math.max(1, MAX_FEATURES_PER_MEMORY - Math.min(title.length, 300) - factFeatures.length)
  for (const feature of boundedOccurrences(content, room)) addFeature(features, feature, 1)
  for (const feature of conceptFeatures(content)) addFeature(features, feature, 1)
  for (const feature of factFeatures) addFeature(features, feature, 1.5)
  return features
}

function queryFeatures(query: string): FeatureMap {
  const features: FeatureMap = new Map()
  for (const feature of featureOccurrences(query.slice(0, MAX_QUERY_CHARS))) addFeature(features, feature, 1)
  for (const feature of conceptFeatures(query.slice(0, MAX_QUERY_CHARS))) addFeature(features, feature, 1)
  return features
}

/** Rank one workspace's memories with a bounded, in-process TF-IDF cosine index. */
export function rankMemories(memories: Memory[], query: string, limit: number, options: MemorySearchOptions = {}): LayeredMemory[] {
  const boundedLimit = Number.isFinite(limit) ? Math.min(MAX_RESULTS, Math.max(0, Math.floor(limit))) : 0
  const needle = query.trim().slice(0, MAX_QUERY_CHARS)
  if (!boundedLimit || !needle) return []

  const corpus = indexingCorpus(scoped(memories, options))
  if (!corpus.length) return []

  const queryVector = queryFeatures(needle)
  if (!queryVector.size) return []
  const documentVectors = corpus.map(memoryFeatures)
  const documentFrequency = new Map<string, number>()
  for (const vector of documentVectors) {
    for (const feature of vector.keys()) documentFrequency.set(feature, (documentFrequency.get(feature) ?? 0) + 1)
  }

  const documentCount = corpus.length
  const idf = (feature: string) => Math.log(1 + (documentCount + 1) / (1 + (documentFrequency.get(feature) ?? 0)))
  let querySquaredNorm = 0
  const weightedQuery = new Map<string, number>()
  for (const [feature, count] of queryVector) {
    const weight = (1 + Math.log(count)) * idf(feature)
    weightedQuery.set(feature, weight)
    querySquaredNorm += weight * weight
  }
  if (!querySquaredNorm) return []

  const scored: { memory: Memory; score: number; order: number }[] = []
  for (let order = 0; order < corpus.length; order++) {
    const vector = documentVectors[order]!
    let dot = 0, documentSquaredNorm = 0
    for (const [feature, count] of vector) {
      const weight = (1 + Math.log(count)) * idf(feature)
      documentSquaredNorm += weight * weight
      const queryWeight = weightedQuery.get(feature)
      if (queryWeight !== undefined) dot += weight * queryWeight
    }
    if (dot > 0 && documentSquaredNorm > 0) scored.push({ memory: corpus[order]!, score: dot / Math.sqrt(querySquaredNorm * documentSquaredNorm) * (1 + priority(corpus[order]!) * 0.06) + (pinned(corpus[order]!) ? 0.08 : 0), order })
  }

  scored.sort((a, b) => b.score - a.score || compareRecent(a.memory, b.memory) || a.order - b.order)
  return scored.slice(0, boundedLimit).map(item => item.memory)
}

/** Build bounded memory context with query matches first and recent notes as fallback. */
export function recallMemoryContext(memories: Memory[], query: string, options: MemoryRecallOptions = {}): string {
  const recent = indexingCorpus(scoped(memories, options))
  const relevant = rankMemories(recent, query, MAX_RESULTS, options)
  const selected = [...new Map([...recent.filter(pinned), ...relevant, ...recent].map(memory => [memory.id, memory])).values()]
  let context = ''
  for (const memory of selected) {
    const facts = memoryLayerEntries([memory], memory.workspaceId)
    const content = memory.structured && !(memory.autoGenerated && memory.updatedAt) && facts.some(item => item.layer !== 'note')
      ? `${memory.content}\n${facts.map(item => `[${item.layer}] ${item.text}`).join('\n')}` : memory.content
    const stale = isStale(memory, options.now)
    const source = options.includeSources || memory.structured || memory.curation
      ? `[memory ${memory.id}; scope ${memory.curation?.scope === 'personal' ? 'personal' : 'workspace'}; layers ${[...new Set(facts.map(item => item.layer))].join(',')}; source session ${memory.sourceSessionId || memory.sessionId}${memory.sourceMessageId ? ` message ${memory.sourceMessageId}` : ''}${memory.sourceSnapshot ? ` snapshot ${memory.sourceSnapshot}` : ''}; recorded ${memory.updatedAt || memory.createdAt}${memory.curation?.expiresAt ? `; expires ${memory.curation.expiresAt}` : ''}${memory.curation?.scope === 'personal' && memory.workspaceId !== options.workspaceId ? `; home workspace ${memory.workspaceId}` : ''}${memory.curation?.pinned ? '; pinned' : ''}; priority ${priority(memory)}${stale ? '; stale: verify before use' : ''}${options.corrections?.[memory.id] !== undefined ? '; corrected for this task' : ''}]\n` : ''
    const warning = stale && !source ? '[stale memory: verify before use]\n' : ''
    const entry = `${warning}${source}${memory.title}: ${options.corrections?.[memory.id] !== undefined ? `[task correction] ${content}` : content}\n\n`
    const remaining = MAX_CONTEXT_CHARS - context.length
    if (remaining <= 0) break
    context += entry.length <= remaining ? entry : entry.slice(0, remaining)
    if (entry.length > remaining) break
  }
  return context
}

function isStale(memory: Memory, nowValue?: string): boolean {
  const updated = Date.parse(memory.updatedAt || memory.createdAt), now = Date.parse(nowValue ?? new Date().toISOString())
  return Number.isFinite(updated) && Number.isFinite(now) && now - updated >= MEMORY_STALE_AFTER_DAYS * 86400000
}
