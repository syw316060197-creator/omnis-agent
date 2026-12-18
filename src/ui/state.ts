import type { Session, TaskKind, Attachment, TurnStatus, Usage, CompletionCriteria } from '../shared/types'
import type { CollaborationOptions } from '../shared/collaboration'

export type ChildEngineId = 'codex' | 'openai'
export interface AttachmentManifestItem { kind: 'text' | 'document' | 'image'; name: string; assetId?: string; assetVersion?: string | number; mimeType?: string; byteLength: number; sha256: string }
export interface PendingSubmission extends CollaborationOptions { delivery?: 'answer' | 'document'; prompt: string; engineId: string; taskKind?: TaskKind; collaboration?: boolean; childEngineId?: ChildEngineId; childModel?: string; nestedAnalysis?: boolean; completionCriteria?: CompletionCriteria; attachments?: Attachment[]; attachmentManifest?: AttachmentManifestItem[]; attachmentsRequired?: boolean; clientRequestId: string }
interface StorageLike { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void }
const storageKey = 'omnis.pending.v1'

export function restoreCriteria(value: unknown): CompletionCriteria | undefined {
  if (!value || typeof value !== 'object') return
  const { text, requiredFiles } = value as Partial<CompletionCriteria>
  if (typeof text !== 'string' || text.length > 4000 || !Array.isArray(requiredFiles) || requiredFiles.length > 20) return
  if (!requiredFiles.every(path => typeof path === 'string' && path.length > 0 && path.length <= 512)) return
  return { text, requiredFiles: [...requiredFiles] }
}

export function restoreAttachments(value: unknown): Attachment[] | undefined {
  if (!Array.isArray(value) || value.length > 4) return undefined
  for (const file of value) {
    if (typeof file?.name !== 'string') return undefined
    if (file.kind === 'document' || file.kind === 'image') {
      if (typeof file.data !== 'string' || typeof file.mimeType !== 'string') return undefined
    } else if ((file.kind !== undefined && file.kind !== 'text') || typeof file.content !== 'string') return undefined
  }
  return value.map(file => ({ ...file }))
}

const sha256Constants = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])
function sha256(input: Uint8Array): string {
  const bitLength = input.length * 8
  const paddedLength = Math.ceil((input.length + 9) / 64) * 64
  const padded = new Uint8Array(paddedLength)
  padded.set(input); padded[input.length] = 0x80
  const view = new DataView(padded.buffer)
  view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x100000000), false)
  view.setUint32(paddedLength - 4, bitLength >>> 0, false)
  const state = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19])
  const words = new Uint32Array(64)
  const rotate = (value: number, amount: number) => (value >>> amount) | (value << (32 - amount))
  for (let offset = 0; offset < paddedLength; offset += 64) {
    for (let index = 0; index < 16; index++) words[index] = view.getUint32(offset + index * 4, false)
    for (let index = 16; index < 64; index++) {
      const a = words[index - 15]!, b = words[index - 2]!
      const small0 = rotate(a, 7) ^ rotate(a, 18) ^ (a >>> 3)
      const small1 = rotate(b, 17) ^ rotate(b, 19) ^ (b >>> 10)
      words[index] = (words[index - 16]! + small0 + words[index - 7]! + small1) >>> 0
    }
    let [a, b, c, d, e, f, g, h] = state
    for (let index = 0; index < 64; index++) {
      const large1 = rotate(e!, 6) ^ rotate(e!, 11) ^ rotate(e!, 25)
      const choose = (e! & f!) ^ (~e! & g!)
      const temp1 = (h! + large1 + choose + sha256Constants[index]! + words[index]!) >>> 0
      const large0 = rotate(a!, 2) ^ rotate(a!, 13) ^ rotate(a!, 22)
      const majority = (a! & b!) ^ (a! & c!) ^ (b! & c!)
      const temp2 = (large0 + majority) >>> 0
      h = g; g = f; f = e; e = (d! + temp1) >>> 0; d = c; c = b; b = a; a = (temp1 + temp2) >>> 0
    }
    state[0] = (state[0]! + a!) >>> 0; state[1] = (state[1]! + b!) >>> 0
    state[2] = (state[2]! + c!) >>> 0; state[3] = (state[3]! + d!) >>> 0
    state[4] = (state[4]! + e!) >>> 0; state[5] = (state[5]! + f!) >>> 0
    state[6] = (state[6]! + g!) >>> 0; state[7] = (state[7]! + h!) >>> 0
  }
  return Array.from(state, value => value.toString(16).padStart(8, '0')).join('')
}

export function createAttachmentManifest(attachments: Attachment[]): AttachmentManifestItem[] {
  const encoder = new TextEncoder()
  return attachments.map(item => {
    const kind = item.kind ?? 'text'
    const mimeType = 'mimeType' in item ? item.mimeType : undefined
    // Hash a normalized representation in memory, then keep only the digest in sessionStorage.
    const body = 'content' in item ? item.content : item.data.replace(/\s/g, '')
    const fingerprint = encoder.encode(body)
    const byteLength = 'content' in item ? fingerprint.byteLength : Math.max(0, Math.floor(body.length * 3 / 4) - (body.endsWith('==') ? 2 : body.endsWith('=') ? 1 : 0))
    const version = 'content' in item && item.assetId && item.assetVersion !== undefined ? { assetId: item.assetId, assetVersion: item.assetVersion } : {}
    return { kind, name: item.name, ...version, ...(mimeType ? { mimeType } : {}), byteLength, sha256: sha256(fingerprint) }
  })
}

export function restoreAttachmentManifest(value: unknown): AttachmentManifestItem[] | undefined {
  if (!Array.isArray(value) || value.length > 4) return undefined
  const result: AttachmentManifestItem[] = []
  for (const item of value) {
    if (!item || typeof item !== 'object' || !['text', 'document', 'image'].includes(item.kind) || typeof item.name !== 'string' || !item.name || !Number.isSafeInteger(item.byteLength) || item.byteLength < 0 || typeof item.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(item.sha256)) return undefined
    if (item.kind !== 'text' && typeof item.mimeType !== 'string') return undefined
    const bound = 'assetId' in item || 'assetVersion' in item
    if (bound && (item.kind !== 'text' || typeof item.assetId !== 'string' || !item.assetId || item.assetId.length > 128 || !(typeof item.assetVersion === 'string' && item.assetVersion && item.assetVersion.length <= 64 || Number.isSafeInteger(item.assetVersion) && item.assetVersion > 0))) return undefined
    result.push({ kind: item.kind, name: item.name, ...(bound ? { assetId: item.assetId, assetVersion: item.assetVersion } : {}), ...(typeof item.mimeType === 'string' ? { mimeType: item.mimeType } : {}), byteLength: item.byteLength, sha256: item.sha256 })
  }
  return result
}

export function sameAttachmentManifest(left: AttachmentManifestItem[], right: AttachmentManifestItem[]): boolean {
  return left.length === right.length && left.every((item, index) => {
    const other = right[index]
    return !!other && item.kind === other.kind && item.name === other.name && item.assetId === other.assetId && item.assetVersion === other.assetVersion && item.mimeType === other.mimeType && item.byteLength === other.byteLength && item.sha256 === other.sha256
  })
}

/** A local file may supply the lost bytes, but cannot replace the original version. */
export function recoverAttachments(expected: AttachmentManifestItem[], selected: Attachment[]): Attachment[] | undefined {
  const files = selected.map((file, index) => {
    const ref = expected[index]
    if (!('content' in file) || file.assetId !== undefined || file.assetVersion !== undefined || !ref?.assetId) return { ...file }
    return { ...file, assetId: ref.assetId, assetVersion: ref.assetVersion }
  })
  return expected.length && sameAttachmentManifest(expected, createAttachmentManifest(files)) ? files : undefined
}

export function requestId(): string {
  if (globalThis.crypto.randomUUID) return globalThis.crypto.randomUUID()
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16))
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const hex = Array.from(bytes, value => value.toString(16).padStart(2, '0')).join('')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`
}

/** A network failure is not a receipt: keep identity until the server confirms it. */
export class SubmissionLedger {
  private records = new Map<string, PendingSubmission>()
  constructor(private storage?: StorageLike, private createId = requestId) {
    let sanitizeLegacyAttachments = false
    try {
      const data: unknown = JSON.parse(storage?.getItem(storageKey) ?? '[]')
      if (Array.isArray(data)) for (const item of data) {
        if (!Array.isArray(item) || typeof item[0] !== 'string') continue
        const value = item[1] as Partial<PendingSubmission> | null
        if (value && typeof value.prompt === 'string' && typeof value.engineId === 'string' && typeof value.clientRequestId === 'string') {
          const taskKind = ['conversation', 'coding', 'diagnostic', 'analysis'].includes(value.taskKind ?? '') ? value.taskKind : undefined
          const rawAttachments = value.attachments
          const legacyAttachments = restoreAttachments(rawAttachments)
          let attachmentManifest = restoreAttachmentManifest(value.attachmentManifest)
          if (!attachmentManifest?.length && legacyAttachments?.length) attachmentManifest = createAttachmentManifest(legacyAttachments)
          const attachmentsRequired = value.attachmentsRequired === true || !!attachmentManifest?.length || (Array.isArray(rawAttachments) && rawAttachments.length > 0)
          if (Array.isArray(rawAttachments) && rawAttachments.length > 0) sanitizeLegacyAttachments = true
          const childEngineId = value.childEngineId === 'codex' || value.childEngineId === 'openai' ? value.childEngineId : undefined
          const delegationEngines = Array.isArray(value.delegationEngines) && value.delegationEngines.every(id => ['codex', 'claude', 'gemini', 'deepseek', 'openai'].includes(id)) ? [...value.delegationEngines] : undefined
          const completionCriteria = restoreCriteria(value.completionCriteria)
          this.records.set(item[0], { ...(value.delivery === 'answer' || value.delivery === 'document' ? { delivery: value.delivery } : {}), prompt: value.prompt, engineId: value.engineId, clientRequestId: value.clientRequestId, ...(taskKind ? { taskKind } : {}), ...(completionCriteria ? { completionCriteria } : {}), ...(typeof value.collaboration === 'boolean' ? { collaboration: value.collaboration } : {}), ...(typeof value.autoDelegate === 'boolean' ? { autoDelegate: value.autoDelegate } : {}), ...(delegationEngines ? { delegationEngines } : {}), ...(Number.isInteger(value.maxTasks) && value.maxTasks! >= 0 && value.maxTasks! <= 256 ? { maxTasks: value.maxTasks } : {}), ...(childEngineId ? { childEngineId } : {}), ...(typeof value.childModel === 'string' ? { childModel: value.childModel } : {}), ...(typeof value.nestedAnalysis === 'boolean' ? { nestedAnalysis: value.nestedAnalysis } : {}), ...(attachmentManifest?.length ? { attachmentManifest } : {}), ...(attachmentsRequired ? { attachmentsRequired: true } : {}) })
        }
      }
    } catch { /* Private browser storage can be unavailable; in-memory identity still works. */ }
    if (sanitizeLegacyAttachments) this.persist()
  }
  pending(key: string): PendingSubmission | null { return this.records.get(key) ?? null }
  begin(key: string, payload: Omit<PendingSubmission, 'clientRequestId'>): PendingSubmission {
    const existing = this.pending(key)
    const { attachments, attachmentManifest, attachmentsRequired: required, ...identity } = payload
    const payloadAttachments = attachments?.length ? attachments.map(file => ({ ...file })) : undefined
    const requestedManifest = payloadAttachments ? createAttachmentManifest(payloadAttachments) : restoreAttachmentManifest(attachmentManifest) ?? []
    const attachmentsRequired = required === true || requestedManifest.length > 0
    if (existing) {
      const existingManifest = existing.attachmentManifest ?? createAttachmentManifest(existing.attachments ?? [])
      const existingRequiresAttachments = existing.attachmentsRequired === true || existingManifest.length > 0
      if (existing.delivery !== payload.delivery || existing.prompt !== payload.prompt || existing.engineId !== payload.engineId || existing.taskKind !== payload.taskKind || JSON.stringify(existing.completionCriteria ?? null) !== JSON.stringify(payload.completionCriteria ?? null) || !!existing.collaboration !== !!payload.collaboration || !!existing.autoDelegate !== !!payload.autoDelegate || JSON.stringify(existing.delegationEngines) !== JSON.stringify(payload.delegationEngines) || existing.maxTasks !== payload.maxTasks || existing.childEngineId !== payload.childEngineId || existing.childModel !== payload.childModel || !!existing.nestedAnalysis !== !!payload.nestedAnalysis || existingRequiresAttachments !== attachmentsRequired || !sameAttachmentManifest(existingManifest, requestedManifest)) throw new Error('上一条提交结果尚未确认，请先重试确认。')
      if (!existing.attachments?.length && payloadAttachments?.length) existing.attachments = payloadAttachments
      return existing
    }
    const record: PendingSubmission = { ...identity, ...(identity.completionCriteria ? { completionCriteria: { text: identity.completionCriteria.text, requiredFiles: [...identity.completionCriteria.requiredFiles] } } : {}), ...(identity.delegationEngines ? { delegationEngines: [...identity.delegationEngines] } : {}), ...(payloadAttachments ? { attachments: payloadAttachments } : {}), ...(requestedManifest.length ? { attachmentManifest: requestedManifest } : {}), ...(attachmentsRequired ? { attachmentsRequired: true } : {}), clientRequestId: this.createId() }
    this.records.set(key, record)
    this.persist()
    return record
  }
  provideAttachments(key: string, attachments: Attachment[]): boolean {
    const existing = this.records.get(key)
    if (!existing) return false
    const expected = existing.attachmentManifest ?? createAttachmentManifest(existing.attachments ?? [])
    const restored = existing.attachmentsRequired && recoverAttachments(expected, attachments)
    if (!restored) return false
    existing.attachments = restored
    return true
  }
  settle(key: string, clientRequestId = this.records.get(key)?.clientRequestId): void {
    // A previous response may arrive after reconciliation and a newer submission at this key.
    if (!clientRequestId || this.records.get(key)?.clientRequestId !== clientRequestId) return
    this.records.delete(key); this.persist()
  }
  reconcile(key: string, receipts: { clientRequestId: string }[]): boolean {
    const pending = this.pending(key)
    if (!pending || !receipts.some(row => row.clientRequestId === pending.clientRequestId)) return false
    this.settle(key, pending.clientRequestId)
    return true
  }
  private persist(): void {
    try {
      const records = [...this.records].map(([key, value]) => {
        const { attachments, attachmentManifest: previousManifest, attachmentsRequired: previousRequirement, ...safe } = value
        const attachmentManifest = previousManifest?.length ? previousManifest : attachments?.length ? createAttachmentManifest(attachments) : []
        const attachmentsRequired = previousRequirement === true || attachmentManifest.length > 0 || !!attachments?.length
        return [key, { ...safe, ...(attachmentManifest.length ? { attachmentManifest } : {}), ...(attachmentsRequired ? { attachmentsRequired: true } : {}) }]
      })
      this.storage?.setItem(storageKey, JSON.stringify(records))
    } catch { /* Keep the live receipt. */ }
  }
}

/** Coalesce bursts while never losing an event that arrived during a request. */
export function createRefreshQueue(operation: () => Promise<void>): () => Promise<void> {
  let running: Promise<void> | undefined
  let requested = false
  return () => {
    requested = true
    if (!running) running = (async () => {
      do { requested = false; await operation() } while (requested)
    })().finally(() => { running = undefined })
    return running
  }
}

export function summarizeUsage(usages: Usage[]): Usage {
  const sum = (key: keyof Usage) => usages.length && usages.every(row => row[key] !== null) ? usages.reduce((total, row) => total + row[key]!, 0) : null
  return { inputTokens: sum('inputTokens'), outputTokens: sum('outputTokens'), cachedTokens: sum('cachedTokens'), costUsd: sum('costUsd') }
}
export function visibleSessions(sessions: Session[], workspaceId: string | null, archived: boolean, query: string): Session[] {
  const term = query.trim().toLocaleLowerCase()
  return sessions.filter(session => (!workspaceId || session.workspaceId === workspaceId) && session.archived === archived && session.title.toLocaleLowerCase().includes(term))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
}
export function safeWebUrl(value: string): string | null {
  try { const url = new URL(value); return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.href : null } catch { return null }
}
export type MarkdownBlock =
  | { kind: 'paragraph' | 'quote'; text: string }
  | { kind: 'heading'; text: string; level?: number }
  | { kind: 'list'; text: string; ordered?: boolean; marker?: string; depth?: number }
  | { kind: 'code'; text: string; language?: string }
  | { kind: 'rule'; text: string }
  | { kind: 'table'; text: string; headers: string[]; rows: string[][] }

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  return trimmed.split('|').map(cell => cell.trim())
}
function isTableSeparator(line: string): boolean {
  const trimmed = line.trim()
  return trimmed.includes('|') && /^\|?(?:\s*:?-{3,}:?\s*\|)+\s*:?-{3,}:?\s*\|?$/.test(trimmed)
}

export function parseMarkdown(source: string): MarkdownBlock[] {
  const lines = source.replace(/\r\n?/g, '\n').split('\n')
  const blocks: MarkdownBlock[] = []
  const blockStarter = /^\s*(?:```|#{1,6}\s|>|[-*+] |\d+\. |(?:---|\*\*\*|___)\s*$)/
  for (let index = 0; index < lines.length;) {
    const line = lines[index]!
    if (!line.trim()) { index++; continue }
    const fence = line.match(/^\s*```([^\s`]*)\s*$/)
    if (fence) {
      const code: string[] = []; index++
      while (index < lines.length && !/^\s*```\s*$/.test(lines[index]!)) code.push(lines[index++]!)
      index++
      blocks.push({ kind: 'code', language: fence[1] ?? '', text: code.join('\n') }); continue
    }
    if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
      blocks.push({ kind: 'rule', text: '' }); index++; continue
    }
    const heading = line.match(/^(#{1,6})\s+(.+)$/)
    if (heading) { blocks.push({ kind: 'heading', level: heading[1]!.length, text: heading[2]! }); index++; continue }
    if (line.includes('|') && index + 1 < lines.length && isTableSeparator(lines[index + 1]!)) {
      const headers = splitTableRow(line)
      const rows: string[][] = []
      index += 2
      while (index < lines.length && lines[index]!.trim() && lines[index]!.includes('|')) {
        rows.push(splitTableRow(lines[index]!))
        index++
      }
      blocks.push({ kind: 'table', text: '', headers, rows }); continue
    }
    if (/^\s*>\s?/.test(line)) {
      const quote: string[] = []
      while (index < lines.length && /^\s*>\s?/.test(lines[index]!)) quote.push(lines[index++]!.replace(/^\s*>\s?/, ''))
      blocks.push({ kind: 'quote', text: quote.join('\n') }); continue
    }
    const listMatch = line.match(/^(\s*)(?:([-*+])|(\d+\.))\s+(.+)$/)
    if (listMatch) {
      const depth = Math.min(3, Math.floor((listMatch[1]?.length ?? 0) / 2))
      const ordered = Boolean(listMatch[3])
      blocks.push({ kind: 'list', text: listMatch[4]!, ordered, marker: ordered ? listMatch[3]! : '•', depth }); index++; continue
    }
    const paragraph = [line]; index++
    while (index < lines.length && lines[index]!.trim() && !blockStarter.test(lines[index]!) && !(lines[index]!.includes('|') && index + 1 < lines.length && isTableSeparator(lines[index + 1]!))) {
      paragraph.push(lines[index++]!)
    }
    blocks.push({ kind: 'paragraph', text: paragraph.join('\n') })
  }
  return blocks
}
export type InlineToken = { kind: 'text' | 'code' | 'strong' | 'italic' | 'strike' | 'link'; text: string; href?: string }
export function inlineTokens(text: string): InlineToken[] {
  const tokens: InlineToken[] = []
  const pattern = /(`[^`\n]+`|\*\*[^*\n]+\*\*|~~[^~\n]+~~|\*[^*\n]+\*|\[[^\]\n]+\]\([^\s)]+\))/g
  let cursor = 0
  for (const match of text.matchAll(pattern)) {
    const start = match.index!
    if (start > cursor) tokens.push({ kind: 'text', text: text.slice(cursor, start) })
    const raw = match[0]
    if (raw.startsWith('`')) tokens.push({ kind: 'code', text: raw.slice(1, -1) })
    else if (raw.startsWith('**')) tokens.push({ kind: 'strong', text: raw.slice(2, -2) })
    else if (raw.startsWith('~~')) tokens.push({ kind: 'strike', text: raw.slice(2, -2) })
    else if (raw.startsWith('*')) tokens.push({ kind: 'italic', text: raw.slice(1, -1) })
    else {
      const link = raw.match(/^\[([^\]]+)\]\((.+)\)$/)!
      const href = safeWebUrl(link[2]!)
      tokens.push(href ? { kind: 'link', text: link[1]!, href } : { kind: 'text', text: raw })
    }
    cursor = start + raw.length
  }
  if (cursor < text.length) tokens.push({ kind: 'text', text: text.slice(cursor) })
  return tokens
}
export interface DiffFileSection { path: string; added: number; removed: number; lines: { kind: 'meta' | 'hunk' | 'add' | 'del' | 'context'; text: string }[] }
function gitDiffHeaderPath(line: string): string {
  const token = /^diff --git (?:"(?:[^"\\]|\\.)*"|a\/.*?) ("(?:[^"\\]|\\.)*"|b\/.*)$/.exec(line)?.[1]
  if (!token) return line.slice('diff --git '.length)
  let path = token
  if (token.startsWith('"')) {
    const escapes: Record<string, string> = { a: '\u0007', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v', '"': '"', '\\': '\\' }
    path = token.slice(1, -1).replace(/(?:\\[0-3][0-7]{2})+|\\([abfnrtv"\\])/g, (escaped, simple: string | undefined) => {
      if (simple) return escapes[simple]!
      // Git quotes UTF-8 bytes as octal escapes; decode each consecutive byte run together.
      const bytes = Uint8Array.from([...escaped.matchAll(/\\([0-3][0-7]{2})/g)], part => parseInt(part[1]!, 8))
      return new TextDecoder().decode(bytes)
    })
  }
  return path.replace(/^b\//, '')
}
export function parseGitDiff(raw: string): DiffFileSection[] {
  if (!raw.trim()) return []
  const sections: DiffFileSection[] = []
  let current: DiffFileSection | null = null
  let inHunk = false
  for (const line of raw.split('\n')) {
    if (line.startsWith('diff --git ')) {
      inHunk = false
      current = { path: gitDiffHeaderPath(line), added: 0, removed: 0, lines: [{ kind: 'meta', text: line }] }
      sections.push(current)
      continue
    }
    if (!current) {
      current = { path: '工作区变更', added: 0, removed: 0, lines: [] }
      sections.push(current)
    }
    if (line.startsWith('@@')) { inHunk = true; current.lines.push({ kind: 'hunk', text: line }) }
    else if (!inHunk && (line.startsWith('+++') || line.startsWith('---') || line.startsWith('index ') || line.startsWith('new file') || line.startsWith('deleted file'))) current.lines.push({ kind: 'meta', text: line })
    else if (line.startsWith('+')) { current.added++; current.lines.push({ kind: 'add', text: line }) }
    else if (line.startsWith('-')) { current.removed++; current.lines.push({ kind: 'del', text: line }) }
    else current.lines.push({ kind: 'context', text: line })
  }
  return sections
}
export const statusLabels: Record<TurnStatus, string> = { queued: '等待执行', running: '执行中', completed: '已完成', failed: '失败', cancelled: '已取消', interrupted: '已中断' }
export function taskActivity(turns: { status: TurnStatus }[], connection: 'connecting' | 'online' | 'reconnecting' | 'offline'): { kind: 'running' | 'queued' | 'unconfirmed'; text: string } {
  if (connection !== 'online') return { kind: 'unconfirmed', text: '上次同步时有未完成任务；连接中断，当前执行状态无法确认。' }
  return turns.some(turn => turn.status === 'running')
    ? { kind: 'running', text: '任务正在 Windows 主机执行，结果会自动更新。' }
    : { kind: 'queued', text: '任务已进入队列，等待主机执行。' }
}
export function formatBytes(value: number): string { return value < 1024 ? `${value} B` : value < 1024 * 1024 ? `${(value / 1024).toFixed(1)} KB` : `${(value / (1024 * 1024)).toFixed(1)} MB` }
export function formatTime(value: string): string { return new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit' }).format(new Date(value)) }
export function formatDate(value: string): string { return new Intl.DateTimeFormat('zh-CN', { month: 'numeric', day: 'numeric' }).format(new Date(value)) }
export function formatCost(value: number | null): string { return value === null ? '未知' : `$${value.toFixed(4)}` }
