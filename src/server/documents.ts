import { createHash, randomUUID } from 'node:crypto'
import { lstat, open, stat, unlink } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import type { Asset, Turn } from '../shared/types.js'
import type { DocumentSnapshot, DocumentVersion, WorkspaceDocument } from '../shared/documents.js'
import type { HashedDocumentAsset } from '../shared/collected-files.js'
import { HttpError, requiredString } from './errors.js'
import { containedPath, nonBlockingReadFlags, trustedRoot } from './files.js'
import type { Repository } from './repository.js'
import { collectOutputFiles, isCollectedFile, readManagedAsset } from './collected-files.js'

export const DOCUMENT_MAX_BYTES = 512 * 1024
export const DOCUMENT_REFERENCE_MAX_BYTES = 64 * 1024
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const identifier = (value: unknown, name: string) => {
  const id = requiredString(value, name, 200)
  if (/[\x00-\x1f\x7f/\\]/.test(id)) throw new HttpError(400, `Invalid ${name}`)
  return id
}
const titleOf = (value: unknown) => {
  const title = requiredString(value, 'title', 200)
  if (/[\x00-\x1f\x7f]/.test(title)) throw new HttpError(400, 'Document title contains control characters')
  return title
}
function contentOf(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) throw new HttpError(400, 'Document content must be non-empty Markdown')
  if (Buffer.byteLength(value, 'utf8') > DOCUMENT_MAX_BYTES) throw new HttpError(413, 'Document exceeds the 512 KiB Markdown limit')
  if (value.includes('\0') || Buffer.from(value, 'utf8').toString('utf8') !== value) throw new HttpError(415, 'Document content must be UTF-8 Markdown')
  return value
}
const filenameOf = (title: string) => `${title.replace(/\.md$/i, '').replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 160) || 'document'}.md`
const decodeId = (value: string) => { try { return identifier(decodeURIComponent(value), 'document identifier') } catch (error) { if (error instanceof URIError) throw new HttpError(400, 'Invalid document identifier encoding'); throw error } }

function sourceOf(repository: Repository, sessionId: string, sourceMessageId: string | undefined) {
  const session = repository.session(sessionId)
  if (sourceMessageId !== undefined) {
    let message
    try { message = repository.getMessage(sourceMessageId) } catch (error) { if (error instanceof HttpError && error.status === 404) throw new HttpError(400, 'Source message must belong to this session'); throw error }
    if (message.sessionId !== session.id || message.role !== 'assistant' || repository.getTurn(message.turnId).status !== 'completed') throw new HttpError(400, 'Source must be a completed assistant message from this session')
  }
  return session
}

function preservedSource(repository: Repository, messageId: string) {
  const message = repository.getMessage(messageId)
  const session = sourceOf(repository, message.sessionId, messageId)
  const content = contentOf(message.content)
  // A reply has one collected original. Caller click IDs cannot create another.
  const requestId = `message:${message.id}`
  const payloadHash = hash({ operation: 'collect-message', workspaceId: session.workspaceId, sessionId: session.id, sourceMessageId: message.id, content })
  return { message, session, content, requestId, payloadHash }
}

function deliveredTitle(content: string, prompt: string): string {
  const heading = /^ {0,3}#{1,3}[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/m.exec(content)?.[1]
  const request = prompt.trim().split(/[\r\n，。！？；：,!:?]/, 1)[0].replace(/^(?:请|麻烦)?(?:你)?(?:帮我|给我|为我)?(?:写|生成|起草|整理成|撰写|拟|制作|润色|改写|准备)(?:一份|一篇|一封|一张|个)?/, '').trim()
  const subject = /^.{0,32}?(?:周报|月报|季报|日报|年报|报告|简报|总结|计划书|邮件|通知|方案|演讲稿)/.exec(request)?.[0]
  return (heading ?? subject ?? request.slice(0, 48)).replace(/[\\/:*?"<>|\x00-\x1f\x7f]/g, ' ').trim().slice(0, 200) || '未命名文稿'
}

/** Preserve the exact reply once, independently of later edits to its document. */
async function preserveMessage(repository: Repository, dataDir: string, messageId: string): Promise<DocumentSnapshot> {
  const { message, session, content, requestId, payloadHash } = preservedSource(repository, messageId)
  const replay = repository.replayDocumentRequest(requestId, payloadHash)
  if (replay) return snapshot(repository, dataDir, replay.document, replay.asset)
  return writeVersion(repository, dataDir, { workspaceId: session.workspaceId, sessionId: session.id, sourceMessageId: message.id, title: deliveredTitle(content, repository.getTurn(message.turnId).prompt), content, requestId, payloadHash })
}

/** Local completion hook: collect explicit writing deliveries, never ordinary chat. */
export async function collectCompletedTurn(repository: Repository, dataDir: string, turn: Turn & { delivery?: 'answer' | 'document' }): Promise<DocumentSnapshot | null> {
  if (turn.status !== 'completed' || turn.collaborationOutcome === 'partial') return null
  const completed = repository.getTurn(turn.id)
  if (completed.status !== 'completed' || completed.sessionId !== turn.sessionId || completed.collaborationOutcome === 'partial') return null
  const delivered = repository.messageForTurn(completed.sessionId, completed.id, 'assistant')
  await collectOutputFiles(repository, dataDir, completed, delivered)
  if (turn.delivery !== 'document') return null
  if (!delivered?.content.trim()) return null
  // A missing-material question is not a draft. Retain it in the conversation.
  const text = delivered.content.trim()
  if (text.length < 1200 && !/^ {0,3}#{1,6}\s/m.test(text) && /(?:请(?:先)?(?:提供|补充|上传|告诉|告知)|需要(?:你|您)(?:先)?(?:提供|补充|上传)|please (?:provide|share|upload)|could you (?:provide|share|upload))/i.test(text) && /(?:资料|记录|材料|内容|位置|信息|文件|data|source|details|records|file)/i.test(text)) return null
  return preserveMessage(repository, dataDir, delivered.id)
}

/** Resolve only service-owned Markdown files; an asset path never controls the read target. */
async function ownedPath(dataDir: string, asset: Asset) {
  const root = await trustedRoot(dataDir)
  const folder = await trustedRoot(join(root, asset.status === 'trashed' ? 'trash' : 'vault'))
  const expected = join(folder, `${asset.id}.md`)
  if (resolve(asset.path) !== expected || (await lstat(expected)).isSymbolicLink()) throw new HttpError(403, 'Document is not an owned regular file')
  const filename = await containedPath(folder, `${asset.id}.md`)
  const info = await stat(filename)
  if (!info.isFile()) throw new HttpError(403, 'Document is not a regular file')
  return { filename, info, folder }
}

async function readAssetText(dataDir: string, asset: Asset, limit = DOCUMENT_MAX_BYTES): Promise<string> {
  if (asset.status !== 'available') throw new HttpError(410, 'This version is in trash; restore it before opening or referencing it')
  if (isCollectedFile(asset)) {
    if (!['.md', '.txt', '.csv', '.tsv', '.json'].includes(asset.outputFile.extension)) throw new HttpError(415, 'This file format cannot be used as a text reference')
    if (asset.sizeBytes > limit) throw new HttpError(413, 'This file exceeds the text reference limit')
    const { bytes } = await readManagedAsset(dataDir, asset)
    try { const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes); if (text.includes('\0')) throw new Error(); return text } catch { throw new HttpError(415, 'Asset is not UTF-8 text') }
  }
  const { filename, info, folder } = await ownedPath(dataDir, asset)
  if (info.size > limit) throw new HttpError(413, limit === DOCUMENT_REFERENCE_MAX_BYTES ? 'This asset exceeds the 64 KiB reference limit; select a smaller text file' : 'Document exceeds the 512 KiB Markdown limit')
  const handle = await open(filename, nonBlockingReadFlags)
  try {
    const opened = await handle.stat(), current = await stat(await containedPath(folder, `${asset.id}.md`))
    if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino || current.dev !== info.dev || current.ino !== info.ino) throw new HttpError(403, 'Document was replaced during access')
    const bytes = Buffer.alloc(limit + 1)
    let offset = 0
    while (offset < bytes.length) { const read = await handle.read(bytes, offset, bytes.length - offset, offset); if (!read.bytesRead) break; offset += read.bytesRead }
    if (offset > limit) throw new HttpError(413, 'Document exceeds the allowed text limit')
    const after = await stat(await containedPath(folder, `${asset.id}.md`))
    if (after.dev !== info.dev || after.ino !== info.ino) throw new HttpError(403, 'Document was replaced during access')
    if ('contentSha256' in asset && (offset !== asset.sizeBytes || createHash('sha256').update(bytes.subarray(0, offset)).digest('hex') !== (asset as HashedDocumentAsset).contentSha256)) throw new HttpError(409, 'Document no longer matches its saved version')
    try { const content = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, offset)); if (content.includes('\0')) throw new Error(); return content } catch { throw new HttpError(415, 'Asset is not UTF-8 text') }
  } finally { await handle.close() }
}

export async function verifyAssetSnapshot(repository: Repository, dataDir: string, workspaceId: string, reference: NonNullable<Turn['assetReferences']>[number], content?: string) {
  const asset = repository.referencedAsset(workspaceId, reference)
  const saved = await readAssetText(dataDir, asset, DOCUMENT_REFERENCE_MAX_BYTES)
  if (content !== undefined && saved !== content) throw new HttpError(409, '引用内容与所选版本不符，请重新选择。')
}

async function snapshot(repository: Repository, dataDir: string, document: WorkspaceDocument, asset?: Asset): Promise<DocumentSnapshot> {
  const version = asset ?? repository.getAsset(document.currentAssetId)
  if (version.documentId !== document.id || typeof version.version !== 'number') throw new HttpError(400, 'Asset is not a version of this document')
  return { document, asset: version as DocumentVersion, content: await readAssetText(dataDir, version), provenance: provenance(repository, version) }
}

function provenance(repository: Repository, asset: Asset): NonNullable<DocumentSnapshot['provenance']> {
  const session = repository.session(asset.sessionId), workspace = repository.workspace(asset.workspaceId)
  return { sessionId: session.id, sessionTitle: session.title, sessionArchived: session.archived, workspaceId: workspace.id, workspaceName: workspace.name, ...(asset.sourceMessageId ? { messageId: asset.sourceMessageId } : {}) }
}

async function writeVersion(repository: Repository, dataDir: string, input: { document?: WorkspaceDocument; workspaceId: string; sessionId: string; sourceMessageId?: string; title: string; content: string; requestId: string; payloadHash: string; baseVersion?: number }): Promise<DocumentSnapshot> {
  const root = await trustedRoot(dataDir), folder = await trustedRoot(join(root, 'vault'))
  const id = randomUUID(), filename = join(folder, `${id}.md`)
  const handle = await open(filename, 'wx', 0o600)
  let recorded = false
  try {
    await handle.writeFile(input.content, 'utf8')
    await handle.sync()
    const opened = await handle.stat(), currentFolder = await trustedRoot(join(root, 'vault')), current = await stat(join(currentFolder, `${id}.md`))
    if (current.dev !== opened.dev || current.ino !== opened.ino) throw new HttpError(403, 'Managed document directory was replaced during save')
    const createdAt = new Date().toISOString()
    const asset: HashedDocumentAsset = { id, workspaceId: input.workspaceId, sessionId: input.sessionId, name: filenameOf(input.title), path: filename, kind: 'artifact', sizeBytes: Buffer.byteLength(input.content), status: 'available', createdAt, contentSha256: createHash('sha256').update(input.content).digest('hex'), ...(input.sourceMessageId === undefined ? {} : { sourceMessageId: input.sourceMessageId }) }
    const result = input.document
      ? repository.saveDocumentVersion(input.document.id, input.baseVersion!, asset, input.title, input.requestId, input.payloadHash)
      : repository.createDocumentVersion({ id: randomUUID(), workspaceId: input.workspaceId, title: input.title, currentVersion: 1, currentAssetId: id, createdAt, updatedAt: createdAt }, asset, input.requestId, input.payloadHash)
    recorded = result.asset.id === id
    return recorded ? { ...result, content: input.content, provenance: provenance(repository, result.asset) } : await snapshot(repository, dataDir, result.document, result.asset)
  } finally {
    await handle.close()
    if (!recorded) {
      // Only this request's generated file can be removed after a failed save.
      const currentFolder = await trustedRoot(join(root, 'vault')).catch(() => null)
      if (currentFolder === folder) await unlink(filename).catch(() => {})
    }
  }
}

/** Mounted after authentication, before the generic /api/assets routes. */
export async function handleDocumentRoute(repository: Repository, dataDir: string, { method, path, body }: { method: string; path: string; body?: unknown }): Promise<{ body: unknown; status?: number } | null> {
  const input = body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {}
  // Reserved for the Office conversion route mounted by the attachment module.
  if (path === '/api/documents/export') return null
  if (path === '/api/documents/from-message' && method === 'POST') {
    if (Object.keys(input).some(key => key !== 'messageId' && key !== 'requestId')) throw new HttpError(400, 'Only messageId and requestId may be provided when preserving a reply')
    if (input.requestId !== undefined) identifier(input.requestId, 'requestId')
    return { body: await preserveMessage(repository, dataDir, identifier(input.messageId, 'messageId')), status: 201 }
  }
  const sourceMatch = /^\/api\/documents\/from-message\/([^/]+)$/.exec(path)
  if (sourceMatch && method === 'GET') {
    const { requestId, payloadHash } = preservedSource(repository, decodeId(sourceMatch[1]))
    const saved = repository.replayDocumentRequest(requestId, payloadHash)
    return { body: saved ? await snapshot(repository, dataDir, saved.document, saved.asset) : null }
  }
  if (path === '/api/documents' && method === 'POST') {
    const workspaceId = identifier(input.workspaceId, 'workspaceId'), sessionId = identifier(input.sessionId, 'sessionId'), requestId = identifier(input.requestId, 'requestId')
    const title = titleOf(input.title), content = contentOf(input.content), sourceMessageId = input.sourceMessageId == null ? undefined : identifier(input.sourceMessageId, 'sourceMessageId')
    const session = sourceOf(repository, sessionId, sourceMessageId)
    if (session.workspaceId !== workspaceId) throw new HttpError(400, 'Document session must belong to the requested workspace')
    return { body: await writeVersion(repository, dataDir, { workspaceId, sessionId, sourceMessageId, title, content, requestId, payloadHash: hash({ operation: 'create', workspaceId, sessionId, sourceMessageId, title, content }) }), status: 201 }
  }
  const assetMatch = /^\/api\/assets\/([^/]+)\/(document|reference)$/.exec(path)
  if (assetMatch && method === 'GET') {
    const asset = repository.getAsset(decodeId(assetMatch[1]))
    if (assetMatch[2] === 'reference') return { body: { assetId: asset.id, assetVersion: asset.version ?? asset.createdAt, workspaceId: asset.workspaceId, name: asset.name, content: await readAssetText(dataDir, asset, DOCUMENT_REFERENCE_MAX_BYTES) } }
    if (!asset.documentId) throw new HttpError(400, 'This asset is a conversation export, not an editable document')
    return { body: await snapshot(repository, dataDir, repository.document(asset.documentId), asset) }
  }
  const match = /^\/api\/documents\/([^/]+)(?:\/(versions|restore))?$/.exec(path)
  if (!match) return null
  const document = repository.document(decodeId(match[1]))
  if (method === 'GET' && match[2] === 'versions') return { body: repository.documentVersions(document.id) }
  if (method === 'GET' && !match[2]) return { body: await snapshot(repository, dataDir, document) }
  if ((method === 'PUT' && !match[2]) || (method === 'POST' && match[2] === 'restore')) {
    const current = repository.getAsset(document.currentAssetId)
    const requestedSessionId = input.sessionId === undefined ? current.sessionId : identifier(input.sessionId, 'sessionId')
    const session = repository.session(requestedSessionId)
    if (session.workspaceId !== document.workspaceId) throw new HttpError(400, 'Document session must belong to the requested workspace')
    const requestId = identifier(input.requestId, 'requestId'), baseVersion = input.baseVersion
    if (typeof baseVersion !== 'number' || !Number.isInteger(baseVersion) || baseVersion < 1) throw new HttpError(400, 'baseVersion must be a positive version number')
    let sourceMessageId = current.sourceMessageId, sessionId = current.sessionId, title: string, content: string, payloadHash: string
    if (match[2] === 'restore') {
      const older = repository.getAsset(identifier(input.versionId, 'versionId'))
      if (older.documentId !== document.id) throw new HttpError(400, 'Restored version must belong to this document')
      sourceMessageId = older.sourceMessageId; sessionId = older.sessionId
      title = typeof input.title === 'string' ? titleOf(input.title) : older.name.replace(/\.md$/i, '')
      content = await readAssetText(dataDir, older)
      payloadHash = hash({ operation: 'restore', documentId: document.id, baseVersion, versionId: older.id, title, content })
    } else {
      title = titleOf(input.title); content = contentOf(input.content)
      if (input.sourceMessageId != null) { sourceMessageId = identifier(input.sourceMessageId, 'sourceMessageId'); sessionId = requestedSessionId; sourceOf(repository, sessionId, sourceMessageId) }
      payloadHash = hash({ operation: 'save', documentId: document.id, baseVersion, title, content, sourceMessageId: input.sourceMessageId ?? null, sessionId: input.sessionId ?? null })
    }
    return { body: await writeVersion(repository, dataDir, { document, workspaceId: document.workspaceId, sessionId, sourceMessageId, title, content, requestId, payloadHash, baseVersion }), status: 201 }
  }
  return null
}
