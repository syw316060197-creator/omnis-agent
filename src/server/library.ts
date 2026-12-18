import { DatabaseSync } from 'node:sqlite'
import { reviewedDelivery } from '../shared/goal-desk.js'
import type { WorkflowRun } from '../shared/workflows.js'
import { randomUUID } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { Attachment } from '../shared/attachments.js'
import type {
  CreateLibraryItemRequest,
  ImportLibraryFileRequest,
  LibraryItemDetail,
  LibraryItemKind,
  LibraryItemStatus,
  LibraryItemSummary,
  LibraryItemVersion,
  LibraryListResult,
  LibraryReference,
  LibrarySource,
  UpdateLibraryItemRequest,
} from '../shared/library.js'
import { DOCUMENT_REFERENCE_MAX_BYTES } from './documents.js'
import { HttpError, requiredString } from './errors.js'
import { decodeOfficeDocument, parseAttachments } from './attachments.js'

export const LIBRARY_TEXT_MAX_BYTES = 512 * 1024
export const LIBRARY_LIST_MAX = 100
export const LIBRARY_VERSION_PAGE_MAX = 100

export interface LibraryDownload { filename: string; mimeType: string; data: Buffer }
export type LibraryRouteResult =
  | { body: unknown; status?: number }
  | { file: LibraryDownload; status?: number }
export interface LibraryRouteRequest {
  method: string
  path: string
  query?: URLSearchParams
  body?: unknown
}

type Row = Record<string, any>

function objectRecord(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new HttpError(400, `${label} must be an object`)
  return value as Record<string, unknown>
}

function exactFields(record: Record<string, unknown>, fields: string[], label: string) {
  if (Object.keys(record).some(key => !fields.includes(key))) throw new HttpError(400, `Invalid ${label} fields`)
}

function identifier(value: unknown, label: string): string {
  const id = requiredString(value, label, 200)
  if (/[\x00-\x1f\x7f/\\]/.test(id)) throw new HttpError(400, `Invalid ${label}`)
  return id
}

function decodedId(value: string): string {
  try { return identifier(decodeURIComponent(value), 'library item identifier') }
  catch (error) { if (error instanceof URIError) throw new HttpError(400, 'Invalid library item identifier encoding'); throw error }
}

function text(value: unknown, label: string, maxBytes: number, allowEmpty = false): string {
  if (typeof value !== 'string' || (!allowEmpty && !value.trim())) throw new HttpError(400, `${label} must be non-empty text`)
  if (value.includes('\0') || Buffer.from(value, 'utf8').toString('utf8') !== value) throw new HttpError(415, `${label} must be valid UTF-8 text`)
  if (!allowEmpty && !value.trim()) throw new HttpError(400, `${label} must be non-empty text`)
  if (Buffer.byteLength(value, 'utf8') > maxBytes) throw new HttpError(413, `${label} exceeds the ${maxBytes / 1024} KiB limit`)
  return value
}

function titleOf(value: unknown): string {
  const title = requiredString(value, 'title', 200)
  if (/[\x00-\x1f\x7f]/.test(title)) throw new HttpError(400, 'Title contains control characters')
  return title
}

function categoryOf(value: unknown): string | null {
  if (value === undefined || value === null) return null
  if (typeof value !== 'string' || value.length > 100 || /[\x00-\x1f\x7f]/.test(value)) throw new HttpError(400, 'category must contain at most 100 characters')
  return value.trim() || null
}

function tagsOf(value: unknown): string[] {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > 30) throw new HttpError(400, 'tags must contain at most 30 labels')
  const result: string[] = [], seen = new Set<string>()
  for (const raw of value) {
    const tag = requiredString(raw, 'tag', 64)
    if (/[\x00-\x1f\x7f]/.test(tag)) throw new HttpError(400, 'tag contains control characters')
    const key = tag.toLocaleLowerCase('en-US')
    if (!seen.has(key)) { seen.add(key); result.push(tag) }
  }
  return result
}

function sourceOf(value: unknown, kind: 'note' | 'result'): LibrarySource {
  const defaultKind = kind === 'note' ? 'manual' : 'result'
  if (value === undefined) return { kind: defaultKind }
  const source = objectRecord(value, 'source')
  exactFields(source, ['kind', 'label', 'sessionId', 'messageId'], 'source')
  const sourceKind = source.kind ?? defaultKind
  if (sourceKind !== 'manual' && sourceKind !== 'result') throw new HttpError(400, 'source.kind must be manual or result')
  const result: LibrarySource = { kind: sourceKind }
  if (source.label !== undefined) result.label = requiredString(source.label, 'source label', 200)
  if (source.sessionId !== undefined) result.sessionId = identifier(source.sessionId, 'source sessionId')
  if (source.messageId !== undefined) result.messageId = identifier(source.messageId, 'source messageId')
  return result
}

function mimeForTextFile(filename: string): string {
  const extension = filename.split('.').at(-1)?.toLowerCase()
  if (extension === 'md' || extension === 'markdown') return 'text/markdown; charset=utf-8'
  if (extension === 'csv') return 'text/csv; charset=utf-8'
  if (extension === 'xml') return 'application/xml; charset=utf-8'
  if (extension === 'json') return 'application/json; charset=utf-8'
  return 'text/plain; charset=utf-8'
}

function titleFromFilename(filename: string): string {
  const title = filename.replace(/\.[^.]+$/, '').trim()
  return title || filename
}

function safeDownloadName(value: string): string {
  const clean = value.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/g, '').trim().slice(0, 160)
  return clean || 'library-item'
}

function decodeAttachment(value: unknown): { filename: string; mimeType: string; bytes: Buffer; contentText: string | null } {
  const record = objectRecord(value, 'attachment')
  if (record.kind === 'document') {
    exactFields(record, ['kind', 'name', 'mimeType', 'data'], 'attachment')
    const filename = requiredString(record.name, 'attachment filename', 200)
    const mimeType = requiredString(record.mimeType, 'attachment MIME type', 200)
    if (typeof record.data !== 'string') throw new HttpError(400, `${filename} must contain valid base64 file data`)
    const extracted = decodeOfficeDocument(filename, mimeType, record.data).content
    const headerEnd = extracted.indexOf('\n')
    return {
      filename,
      mimeType,
      bytes: Buffer.from(record.data, 'base64'),
      contentText: headerEnd >= 0 ? extracted.slice(headerEnd + 1) : extracted,
    }
  }
  const attachment = record as unknown as Attachment
  const parsed = parseAttachments('Library import', [attachment])
  if (attachment.kind === 'image') {
    const image = parsed.images[0]
    if (!image) throw new HttpError(400, 'Image attachment could not be validated')
    return { filename: image.name, mimeType: image.mimeType, bytes: Buffer.from(image.data, 'base64'), contentText: null }
  }
  const filename = requiredString((attachment as any).name, 'attachment filename', 200)
  const content = text((attachment as any).content, 'attachment content', 64 * 1024, true)
  return { filename, mimeType: mimeForTextFile(filename), bytes: Buffer.from(content, 'utf8'), contentText: content }
}

function rowDetail(row: Row): LibraryItemDetail {
  const source = JSON.parse(String(row.source_json)) as LibrarySource
  const detail: LibraryItemDetail = {
    id: String(row.id), kind: row.kind as LibraryItemKind, title: String(row.title),
    category: row.category === null ? null : String(row.category), tags: JSON.parse(String(row.tags_json)) as string[],
    status: row.status as LibraryItemStatus, version: Number(row.version), source,
    sizeBytes: Number(row.size_bytes), contentText: row.content_text === null ? null : String(row.content_text),
    createdAt: String(row.created_at), updatedAt: String(row.updated_at),
  }
  if (row.mime_type !== null) detail.mimeType = String(row.mime_type)
  if (row.filename !== null) detail.filename = String(row.filename)
  return detail
}

function rowVersion(row: Row): LibraryItemVersion {
  return {
    itemId: String(row.item_id), version: Number(row.version), title: String(row.title),
    category: row.category === null ? null : String(row.category), tags: JSON.parse(String(row.tags_json)) as string[],
    source: JSON.parse(String(row.source_json)) as LibrarySource,
    contentText: row.content_text === null ? null : String(row.content_text), createdAt: String(row.created_at),
  }
}

function escapeLike(value: string) { return value.replace(/[\\%_]/g, character => `\\${character}`) }

function queryValue(query: URLSearchParams | undefined, key: string): string | undefined {
  const values = query?.getAll(key) ?? []
  if (values.length > 1) throw new HttpError(400, `Repeated ${key} is not allowed`)
  return values[0]
}

function queryInteger(value: string | undefined, fallback: number, label: string, maximum: number): number {
  if (value === undefined) return fallback
  if (!/^\d+$/.test(value)) throw new HttpError(400, `${label} must be an integer from 0 to ${maximum}`)
  const parsed = Number(value)
  if (!Number.isSafeInteger(parsed) || parsed < 0 || parsed > maximum) throw new HttpError(400, `${label} must be an integer from 0 to ${maximum}`)
  return parsed
}

/** Personal knowledge and files live in a dedicated SQLite database in the app data directory. */
export class PersonalLibrary {
  private readonly db: DatabaseSync
  private closed = false

  constructor(dataDir: string) {
    const root = resolve(dataDir)
    mkdirSync(root, { recursive: true, mode: 0o700 })
    this.db = new DatabaseSync(join(root, 'library.sqlite'))
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS library_items(
        id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK(kind IN ('note','result','file')),
        title TEXT NOT NULL, category TEXT, tags_json TEXT NOT NULL,
        status TEXT NOT NULL CHECK(status IN ('available','trashed')), version INTEGER NOT NULL,
        source_json TEXT NOT NULL, filename TEXT, mime_type TEXT, content_text TEXT,
        size_bytes INTEGER NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS library_items_updated ON library_items(updated_at DESC,id DESC);
      CREATE INDEX IF NOT EXISTS library_items_status_category ON library_items(status,category,updated_at DESC,id DESC);
      CREATE TABLE IF NOT EXISTS library_versions(
        item_id TEXT NOT NULL REFERENCES library_items(id) ON DELETE CASCADE,
        version INTEGER NOT NULL, title TEXT NOT NULL, category TEXT, tags_json TEXT NOT NULL,
        source_json TEXT NOT NULL, content_text TEXT, created_at TEXT NOT NULL,
        PRIMARY KEY(item_id,version)
      );
      CREATE INDEX IF NOT EXISTS library_versions_item ON library_versions(item_id,version DESC);
      CREATE TABLE IF NOT EXISTS goal_archives(
        run_id TEXT PRIMARY KEY, item_id TEXT NOT NULL UNIQUE REFERENCES library_items(id)
      );
      CREATE TABLE IF NOT EXISTS library_blobs(
        item_id TEXT PRIMARY KEY REFERENCES library_items(id) ON DELETE CASCADE,
        data BLOB NOT NULL
      );`)
  }

  close() {
    if (!this.closed) { this.db.close(); this.closed = true }
  }

  private ensureOpen() { if (this.closed) throw new HttpError(503, 'Personal library is closed') }

  private transaction<T>(work: () => T): T {
    this.ensureOpen()
    this.db.exec('BEGIN IMMEDIATE')
    try { const result = work(); this.db.exec('COMMIT'); return result }
    catch (error) { this.db.exec('ROLLBACK'); throw error }
  }

  private row(id: string): Row {
    this.ensureOpen()
    const row = this.db.prepare('SELECT * FROM library_items WHERE id=?').get(id) as Row | undefined
    if (!row) throw new HttpError(404, 'Library item not found')
    return row
  }

  get(id: string): LibraryItemDetail { return rowDetail(this.row(identifier(id, 'library item identifier'))) }

  list(options: { query?: string; category?: string; tag?: string; status?: LibraryItemStatus | 'all'; limit?: number; offset?: number } = {}): LibraryListResult {
    this.ensureOpen()
    const limit = options.limit ?? 50, offset = options.offset ?? 0
    if (!Number.isInteger(limit) || limit < 1 || limit > LIBRARY_LIST_MAX) throw new HttpError(400, `limit must be from 1 to ${LIBRARY_LIST_MAX}`)
    if (!Number.isInteger(offset) || offset < 0 || offset > 10_000) throw new HttpError(400, 'offset must be from 0 to 10000')
    const conditions: string[] = [], values: string[] = []
    if (options.status !== 'all') { conditions.push('status=?'); values.push(options.status ?? 'available') }
    if (options.category) { conditions.push('lower(category)=lower(?)'); values.push(options.category) }
    if (options.tag) { conditions.push('EXISTS(SELECT 1 FROM json_each(library_items.tags_json) WHERE lower(value)=lower(?))'); values.push(options.tag) }
    if (options.query) {
      const pattern = `%${escapeLike(options.query)}%`
      conditions.push(`(lower(title) LIKE lower(?) ESCAPE '\\'
        OR lower(content_text) LIKE lower(?) ESCAPE '\\'
        OR lower(category) LIKE lower(?) ESCAPE '\\'
        OR EXISTS(SELECT 1 FROM json_each(library_items.tags_json) WHERE lower(value) LIKE lower(?) ESCAPE '\\'))`)
      values.push(pattern, pattern, pattern, pattern)
    }
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
    const rows = this.db.prepare(`SELECT id,kind,title,category,tags_json,status,version,source_json,filename,mime_type,
        substr(content_text,1,240) AS excerpt, content_text IS NOT NULL AS has_content, size_bytes,created_at,updated_at
      FROM library_items ${where} ORDER BY updated_at DESC,id DESC LIMIT ? OFFSET ?`).all(...values, limit + 1, offset) as Row[]
    const hasMore = rows.length > limit
    const items = rows.slice(0, limit).map((row): LibraryItemSummary => ({
      id: String(row.id), kind: row.kind as LibraryItemKind, title: String(row.title),
      category: row.category === null ? null : String(row.category), tags: JSON.parse(String(row.tags_json)) as string[],
      status: row.status as LibraryItemStatus, version: Number(row.version), source: JSON.parse(String(row.source_json)) as LibrarySource,
      sizeBytes: Number(row.size_bytes), ...(row.mime_type === null ? {} : { mimeType: String(row.mime_type) }),
      ...(row.filename === null ? {} : { filename: String(row.filename) }),
      excerpt: row.has_content ? String(row.excerpt ?? '') : null, createdAt: String(row.created_at), updatedAt: String(row.updated_at),
    }))
    return { items, limit, offset, hasMore }
  }

  versions(id: string, limit = 50): LibraryItemVersion[] {
    this.row(id)
    if (!Number.isInteger(limit) || limit < 1 || limit > LIBRARY_VERSION_PAGE_MAX) throw new HttpError(400, `version limit must be from 1 to ${LIBRARY_VERSION_PAGE_MAX}`)
    return (this.db.prepare('SELECT * FROM library_versions WHERE item_id=? ORDER BY version DESC LIMIT ?').all(id, limit) as Row[]).map(rowVersion)
  }

  create(input: CreateLibraryItemRequest): LibraryItemDetail {
    return this.createText(input)
  }

  archiveGoal(run: WorkflowRun): LibraryItemDetail {
    const delivery = reviewedDelivery(run)
    if (!delivery) throw new HttpError(409, 'A completed, approved goal is required')
    const saved = this.db.prepare('SELECT item_id FROM goal_archives WHERE run_id=?').get(run.id)
    if (saved) {
      const existing = this.get(String(saved.item_id))
      if (existing.status === 'trashed') throw new HttpError(409, 'Goal result is in trash. 请从资料库回收站恢复原件。')
      return existing
    }
    const content = [delivery.documentText, '---', delivery.technicalRecord].join('\n\n')
    return this.createText({kind:'result', title:run.title.replace(/[\x00-\x1f\x7f]/g,' '), category:'目标成果', tags:['已复核'],
      content, source:{kind:'result', label:'工作流 ' + run.id, sessionId:delivery.sessionId}},run.id)
  }

  private createText(input: CreateLibraryItemRequest, runId?: string): LibraryItemDetail {
    const kind = input.kind
    if (kind !== 'note' && kind !== 'result') throw new HttpError(400, 'kind must be note or result')
    const title = titleOf(input.title), contentText = text(input.content, 'content', LIBRARY_TEXT_MAX_BYTES)
    const category = categoryOf(input.category), tags = tagsOf(input.tags), source = sourceOf(input.source, kind)
    const id = randomUUID(), createdAt = new Date().toISOString(), sizeBytes = Buffer.byteLength(contentText, 'utf8')
    this.transaction(() => {
      this.db.prepare(`INSERT INTO library_items(id,kind,title,category,tags_json,status,version,source_json,filename,mime_type,content_text,size_bytes,created_at,updated_at)
        VALUES(?,?,?, ?,?,'available',1,?,NULL,NULL,?,?,?,?)`).run(id, kind, title, category, JSON.stringify(tags), JSON.stringify(source), contentText, sizeBytes, createdAt, createdAt)
      this.db.prepare(`INSERT INTO library_versions(item_id,version,title,category,tags_json,source_json,content_text,created_at)
        VALUES(?,1,?,?,?,?,?,?)`).run(id, title, category, JSON.stringify(tags), JSON.stringify(source), contentText, createdAt)
      if (runId) this.db.prepare('INSERT INTO goal_archives(run_id,item_id) VALUES(?,?)').run(runId,id)
    })
    return this.get(id)
  }

  importFile(input: ImportLibraryFileRequest): LibraryItemDetail {
    const decoded = decodeAttachment(input.attachment)
    const title = titleOf(input.title ?? titleFromFilename(decoded.filename)), category = categoryOf(input.category), tags = tagsOf(input.tags)
    const id = randomUUID(), createdAt = new Date().toISOString()
    const source: LibrarySource = { kind: 'file', filename: decoded.filename, mimeType: decoded.mimeType }
    const sizeBytes = decoded.bytes.byteLength
    this.transaction(() => {
      this.db.prepare(`INSERT INTO library_items(id,kind,title,category,tags_json,status,version,source_json,filename,mime_type,content_text,size_bytes,created_at,updated_at)
        VALUES(?,'file',?,?,?,'available',1,?,?,?,?,?,?,?)`).run(id, title, category, JSON.stringify(tags), JSON.stringify(source), decoded.filename, decoded.mimeType, decoded.contentText, sizeBytes, createdAt, createdAt)
      this.db.prepare('INSERT INTO library_blobs(item_id,data) VALUES(?,?)').run(id, decoded.bytes)
      this.db.prepare(`INSERT INTO library_versions(item_id,version,title,category,tags_json,source_json,content_text,created_at)
        VALUES(?,1,?,?,?,?,?,?)`).run(id, title, category, JSON.stringify(tags), JSON.stringify(source), decoded.contentText, createdAt)
    })
    return this.get(id)
  }

  update(id: string, input: UpdateLibraryItemRequest): LibraryItemDetail {
    const current = this.row(id)
    if (current.status !== 'available') throw new HttpError(410, 'Restore this library item before editing it')
    if (!Number.isInteger(input.baseVersion) || input.baseVersion < 1) throw new HttpError(400, 'baseVersion must be a positive integer')
    if (Number(current.version) !== input.baseVersion) throw new HttpError(409, `Library item version conflict; latest version is ${current.version}`)
    if (current.kind === 'file' && 'content' in (input as any)) throw new HttpError(400, 'Imported file content is read-only; edit its title, category or tags')
    const title = input.title === undefined ? String(current.title) : titleOf(input.title)
    const contentText = current.content_text === null ? null : input.content === undefined ? String(current.content_text) : text(input.content, 'content', LIBRARY_TEXT_MAX_BYTES)
    const category = input.category === undefined ? current.category as string | null : categoryOf(input.category)
    const tags = input.tags === undefined ? JSON.parse(String(current.tags_json)) as string[] : tagsOf(input.tags)
    const version = Number(current.version) + 1, updatedAt = new Date().toISOString()
    this.transaction(() => {
      const changed = this.db.prepare(`UPDATE library_items SET title=?,category=?,tags_json=?,content_text=?,version=?,updated_at=?
        WHERE id=? AND version=? AND status='available'`).run(title, category, JSON.stringify(tags), contentText, version, updatedAt, id, input.baseVersion)
      if (Number(changed.changes) !== 1) throw new HttpError(409, 'Library item changed during save; reload before editing')
      this.db.prepare(`INSERT INTO library_versions(item_id,version,title,category,tags_json,source_json,content_text,created_at)
        VALUES(?,?,?,?,?,?,?,?)`).run(id, version, title, category, JSON.stringify(tags), String(current.source_json), contentText, updatedAt)
    })
    return this.get(id)
  }

  setStatus(id: string, status: LibraryItemStatus): LibraryItemDetail {
    const current = this.row(id)
    if (current.status !== status) this.db.prepare('UPDATE library_items SET status=?,updated_at=? WHERE id=?').run(status, new Date().toISOString(), id)
    return this.get(id)
  }

  download(id: string): LibraryDownload {
    const row = this.row(id)
    if (row.status !== 'available') throw new HttpError(410, 'Library item is in trash; restore it before downloading')
    if (row.kind === 'file') {
      const blob = this.db.prepare('SELECT data FROM library_blobs WHERE item_id=?').get(id) as Row | undefined
      if (!blob?.data) throw new HttpError(500, 'Original library file is missing from SQLite')
      return { filename: String(row.filename), mimeType: String(row.mime_type), data: Buffer.from(blob.data as Uint8Array) }
    }
    const extension = row.kind === 'note' ? '.md' : '.txt'
    const mimeType = row.kind === 'note' ? 'text/markdown; charset=utf-8' : 'text/plain; charset=utf-8'
    return { filename: `${safeDownloadName(String(row.title))}${extension}`, mimeType, data: Buffer.from(String(row.content_text), 'utf8') }
  }

  reference(id: string): LibraryReference {
    const row = this.row(id)
    if (row.status !== 'available') throw new HttpError(410, 'Restore this library item before referencing it')
    if (row.content_text === null) throw new HttpError(415, 'Images do not contain reference text')
    const content = String(row.content_text)
    if (Buffer.byteLength(content, 'utf8') > DOCUMENT_REFERENCE_MAX_BYTES) throw new HttpError(413, 'Library reference exceeds the 64 KiB limit')
    return { name: String(row.title), content }
  }
}

function parseListQuery(query?: URLSearchParams) {
  const rawStatus = queryValue(query, 'status')
  if (rawStatus !== undefined && rawStatus !== 'available' && rawStatus !== 'trashed' && rawStatus !== 'all') throw new HttpError(400, 'status must be available, trashed or all')
  const rawQuery = queryValue(query, 'q'), rawCategory = queryValue(query, 'category'), rawTag = queryValue(query, 'tag')
  const search = rawQuery === undefined ? undefined : requiredString(rawQuery, 'q', 256)
  const category = rawCategory === undefined ? undefined : requiredString(rawCategory, 'category', 100)
  const tag = rawTag === undefined ? undefined : requiredString(rawTag, 'tag', 64)
  const limit = queryInteger(queryValue(query, 'limit'), 50, 'limit', LIBRARY_LIST_MAX)
  if (limit < 1) throw new HttpError(400, `limit must be from 1 to ${LIBRARY_LIST_MAX}`)
  const offset = queryInteger(queryValue(query, 'offset'), 0, 'offset', 10_000)
  return { query: search, category, tag, status: rawStatus as LibraryItemStatus | 'all' | undefined, limit, offset }
}

function baseVersionOf(input: Record<string, unknown>): number {
  const value = input.baseVersion
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) throw new HttpError(400, 'baseVersion must be a positive version number')
  return value
}

/** Mounted after authentication. Every cross-project reference requires an explicit GET. */
export async function handleLibraryRoute(library: PersonalLibrary, { method, path, query, body }: LibraryRouteRequest): Promise<LibraryRouteResult | null> {
  if (path === '/api/library' && method === 'GET') return { body: library.list(parseListQuery(query)) }
  if (path === '/api/library/items' && method === 'POST') {
    const input = objectRecord(body, 'library item')
    exactFields(input, ['kind', 'title', 'content', 'category', 'tags', 'source'], 'library item')
    if (input.kind !== 'note' && input.kind !== 'result') throw new HttpError(400, 'kind must be note or result')
    return { body: library.create(input as unknown as CreateLibraryItemRequest), status: 201 }
  }
  if (path === '/api/library/imports' && method === 'POST') {
    const input = objectRecord(body, 'library import')
    exactFields(input, ['attachment', 'title', 'category', 'tags'], 'library import')
    return { body: library.importFile(input as unknown as ImportLibraryFileRequest), status: 201 }
  }

  const itemMatch = /^\/api\/library\/items\/([^/]+)(?:\/(versions|trash|restore|download|reference))?$/.exec(path)
  if (!itemMatch) return null
  const id = decodedId(itemMatch[1]!)
  const action = itemMatch[2]
  if (method === 'GET' && !action) return { body: library.get(id) }
  if (method === 'GET' && action === 'versions') {
    const limit = queryInteger(queryValue(query, 'limit'), 50, 'limit', LIBRARY_VERSION_PAGE_MAX)
    if (limit < 1) throw new HttpError(400, `limit must be from 1 to ${LIBRARY_VERSION_PAGE_MAX}`)
    return { body: library.versions(id, limit) }
  }
  if (method === 'GET' && action === 'download') return { file: library.download(id) }
  if (method === 'GET' && action === 'reference') return { body: library.reference(id) }
  if (method === 'POST' && (action === 'trash' || action === 'restore')) {
    if (body && Object.keys(objectRecord(body, 'request body')).length) throw new HttpError(400, 'This action does not accept request fields')
    return { body: library.setStatus(id, action === 'trash' ? 'trashed' : 'available') }
  }
  if (method === 'PUT' && !action) {
    const input = objectRecord(body, 'library item update')
    exactFields(input, ['baseVersion', 'title', 'content', 'category', 'tags'], 'library item update')
    const baseVersion = baseVersionOf(input)
    if (Object.keys(input).every(key => key === 'baseVersion')) throw new HttpError(400, 'Provide a field to update')
    return { body: library.update(id, { ...input, baseVersion } as unknown as UpdateLibraryItemRequest) }
  }
  if (action) throw new HttpError(405, 'Method not allowed for this library action')
  return null
}
