import type { Asset } from '../shared/types'
import type { DocumentSnapshot, DocumentVersion } from '../shared/documents'
import { api } from './api'

export interface PendingDocumentRequest { method: 'POST' | 'PUT'; path: string; body: Record<string, unknown> }
export interface EditableDocumentDraft {
  title: string
  content: string
  baselineTitle: string
  baselineContent: string
  snapshot: DocumentSnapshot | null
  versions: DocumentVersion[]
  baseVersion: number
  conflict: boolean
  pending: PendingDocumentRequest | null
  selectedVersionId?: string | null
  sourceOriginal?: { title: string; content: string }
}
const values = new Map<string, EditableDocumentDraft>()
const aliases = new Map<string, string>()
const resolveKey = (key: string): string => aliases.get(key) ?? key
const copy = (value: EditableDocumentDraft): EditableDocumentDraft => JSON.parse(JSON.stringify(value)) as EditableDocumentDraft
const changed = (draft: EditableDocumentDraft) => draft.pending !== null || draft.title !== draft.baselineTitle || draft.content !== draft.baselineContent
export function documentDrafts() {
  const key = (workspaceId: string, sessionId: string | null, identity: string) => `${workspaceId}:${sessionId ?? ''}:${identity}`
  return {
    key,
    get: (identity: string) => { const value = values.get(resolveKey(identity)); return value ? copy(value) : undefined },
    set: (identity: string, value: EditableDocumentDraft) => { values.set(resolveKey(identity), copy(value)) },
    move: (from: string, to: string) => { const value = values.get(from); if (value) { values.set(to, copy(value)); values.delete(from) } },
    link: (from: string, to: string) => { const target = resolveKey(to); if (from !== target) { values.delete(from); aliases.set(from, target) } },
    dirty: (workspaceId: string, sessionId: string) => [...values.entries()].some(([identity, draft]) => identity.startsWith(`${workspaceId}:${sessionId}:`) && changed(draft)),
    clear: (identity: string) => { const target = resolveKey(identity); values.delete(target); for (const [alias, value] of aliases) if (alias === identity || value === target) aliases.delete(alias) },
  }
}

export function savedDocumentDraft(snapshot: DocumentSnapshot): EditableDocumentDraft {
  return { title: snapshot.document.title, content: snapshot.content, baselineTitle: snapshot.document.title, baselineContent: snapshot.content, snapshot, versions: [snapshot.asset], baseVersion: snapshot.asset.version, conflict: false, pending: null }
}

/** Adopt a confirmed save while leaving real local edits and uncertain saves intact. */
export function rememberSavedDocument(snapshot: DocumentSnapshot, editorSessionId = snapshot.asset.sessionId) {
  const store = documentDrafts(), { asset, document } = snapshot
  const documentKey = store.key(document.workspaceId, editorSessionId, `doc:${document.id}`)
  const sourceKey = asset.sourceMessageId ? store.key(document.workspaceId, editorSessionId, `source:${asset.sourceMessageId}`) : null
  const current = store.get(documentKey), source = sourceKey ? store.get(sourceKey) : undefined
  const untouchedSource = source?.sourceOriginal && !source.pending && source.content === source.sourceOriginal.content && source.title === source.sourceOriginal.title
  if (current && changed(current)) return
  if (source && changed(source) && !untouchedSource) return
  store.set(documentKey, savedDocumentDraft(snapshot))
  if (sourceKey) store.link(sourceKey, documentKey)
}

/** Persist before opening the editor; the server deduplicates automatic and manual saves. */
export async function saveReplyAsDocument(messageId: string): Promise<DocumentSnapshot> {
  const snapshot = await api<DocumentSnapshot>('/documents/from-message', { method: 'POST', body: { messageId } })
  rememberSavedDocument(snapshot)
  return snapshot
}

/** Convert a fetched asset to the exact text that may be attached to a prompt. */
export function assetReference(asset: Pick<Asset, 'id' | 'workspaceId' | 'name' | 'version' | 'createdAt'>, content: string): { assetId: string; assetVersion: number | string; workspaceId: string; name: string; content: string } {
  if (new TextEncoder().encode(content).length > 64 * 1024) throw new Error('引用内容超过 64 KiB 限制。')
  return { assetId: asset.id, assetVersion: asset.version ?? asset.createdAt, workspaceId: asset.workspaceId, name: asset.name, content }
}

export function officeExportTitle(title: string): string { return title.replace(/\.(?:md|markdown|docx|xlsx|pptx)$/i, '').replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, '_').trim().slice(0, 140) || 'document' }
export function officeExportName(title: string, format: 'docx' | 'xlsx' | 'pptx'): string { return `${officeExportTitle(title)}.${format}` }

