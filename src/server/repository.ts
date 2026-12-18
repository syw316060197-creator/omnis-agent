import { DatabaseSync } from 'node:sqlite'
import { createHash, randomUUID } from 'node:crypto'
import type { Asset, CompletionCriteria, DelegationEngineId, Memory, Message, RequiredFileCheck, Session, SessionActivityState, SessionDetail, SessionHistoryPage, TaskKind, Turn, TurnAcceptance, TurnStatus, Usage, UsageBucket, UsageSummary, Workspace } from '../shared/types.js'
import type { ArchivistDocument, ArchivistJob, ArchivistTrigger } from '../shared/archivist.js'
import type { CollaborationDetail, CollaborationOptions, CollaborationStage, CollaborationStageKind } from '../shared/collaboration.js'
import type { DocumentVersion, WorkspaceDocument } from '../shared/documents.js'
import type { WorkflowRun, WorkflowTemplate } from '../shared/workflows.js'
import { HttpError, unknownUsage } from './errors.js'
import { aggregateStageUsage, parseCollaborationPlan, type CollaborationTask } from './collaboration.js'
import { LEGACY_WORKFLOW_RUNS_KEY, LEGACY_WORKFLOW_TEMPLATES_KEY, WorkflowStorage, type WorkflowHistoryQuery } from './workflow-storage.js'

type Row = Record<string, any>
type EventSink = (type: string, payload: unknown, sessionId?: string) => void
const now = () => new Date().toISOString()
const parse = <T>(row: Row | undefined): T | undefined => row ? JSON.parse(row.data) as T : undefined
const delegationEngineIds = new Set<DelegationEngineId>(['codex', 'claude', 'gemini', 'deepseek', 'openai'])
export interface NativeSessionIdentity { engineId: string; model: string; permissionKey: string }
export interface NativeSessionBinding { nativeSessionId: string; lastTurnId: string; updatedAt: string; codexTotals?: Usage }
export interface NativeSessionRecord { nativeSessionId?: string; model: string; permissionKey: string; resumed: boolean; codexTotals?: Usage }

function collaborationOptions(options: CollaborationOptions | undefined, collaboration: boolean, engineId: string): CollaborationOptions {
  if (options !== undefined && (!options || typeof options !== 'object' || Array.isArray(options) || Object.keys(options).some(key => !['autoDelegate', 'delegationEngines', 'maxTasks'].includes(key)))) throw new HttpError(400, 'Invalid collaboration options')
  if (options?.autoDelegate !== undefined && typeof options.autoDelegate !== 'boolean') throw new HttpError(400, 'autoDelegate must be a boolean')
  if (options?.maxTasks !== undefined && (!Number.isSafeInteger(options.maxTasks) || options.maxTasks < 0)) throw new HttpError(400, 'maxTasks must be a non-negative safe integer')
  if (options?.delegationEngines !== undefined && (!Array.isArray(options.delegationEngines) || options.delegationEngines.some(id => !delegationEngineIds.has(id)))) throw new HttpError(400, 'Invalid delegationEngines')
  const engines = [...new Set(options?.delegationEngines ?? [])].sort()
  if (options?.autoDelegate) {
    if (!collaboration) throw new HttpError(400, 'autoDelegate requires a collaboration turn')
    if (!engines.length || engines.includes(engineId as DelegationEngineId)) throw new HttpError(400, 'Automatic collaboration requires authorized engines other than the main engine')
    return { autoDelegate: true, delegationEngines: engines, maxTasks: options.maxTasks ?? 0 }
  }
  if (engines.length) throw new HttpError(400, 'delegationEngines requires autoDelegate')
  if (!collaboration && options?.maxTasks !== undefined) throw new HttpError(400, 'maxTasks requires a collaboration turn')
  return collaboration ? { maxTasks: options?.maxTasks ?? 0 } : {}
}
export function parseCompletionCriteria(value: unknown): CompletionCriteria {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => key !== 'text' && key !== 'requiredFiles')) throw new HttpError(400, 'Invalid completionCriteria')
  const criteria = value as Record<string, unknown>
  if (typeof criteria.text !== 'string' || criteria.text.length > 4000) throw new HttpError(400, 'completionCriteria.text must contain at most 4000 characters')
  if (!Array.isArray(criteria.requiredFiles) || criteria.requiredFiles.length > 20) throw new HttpError(400, 'completionCriteria.requiredFiles must contain at most 20 paths')
  const requiredFiles = criteria.requiredFiles.map((item, index) => {
    if (typeof item !== 'string' || !item.length || item.length > 512 || item.trim() !== item || item.includes('\0') || item.includes(':') || item.includes('\\') || item.startsWith('/') || item.split('/').some(segment => !segment || segment === '.' || segment === '..')) throw new HttpError(400, `completionCriteria.requiredFiles[${index}] must be a safe workspace-relative path`)
    return item
  })
  if (new Set(requiredFiles).size !== requiredFiles.length) throw new HttpError(400, 'completionCriteria.requiredFiles cannot contain duplicate paths')
  if (!criteria.text.trim() && !requiredFiles.length) throw new HttpError(400, 'Provide a completion criterion or a required file')
  return { text: criteria.text, requiredFiles }
}
function emptyAcceptance(criteria?: CompletionCriteria): TurnAcceptance {
  return { status: 'pending', note: null, fileChecks: (criteria?.requiredFiles ?? []).map(path => ({ path, status: 'unchecked' })), updatedAt: null }
}
function withAcceptance(turn: Turn): Turn { return turn.completionCriteria && !turn.acceptance ? { ...turn, acceptance: emptyAcceptance(turn.completionCriteria) } : turn }
function terminalTurn(status: TurnStatus): boolean { return ['completed', 'failed', 'cancelled', 'interrupted'].includes(status) }
export const ARCHIVIST_SOURCE_BYTES = 512 * 1024
export interface ArchivistSource {
  session: Session; workspace: Workspace; messages: Message[]; turnIds: string[]
  artifacts: Pick<Asset, 'id' | 'name' | 'path'>[]
  text: string; sourceBytes: number; sourceSnapshot: string
}

/** Derive a concise session title from the first user prompt when still using a default placeholder. */
export function deriveSessionTitle(prompt: string): string {
  const line = prompt.replace(/\r\n?/g, '\n').split('\n').map(part => part.trim()).find(Boolean) ?? ''
  const cleaned = line.replace(/^[#>*\-\d.\s]+/, '').replace(/\s+/g, ' ').trim() || line.replace(/\s+/g, ' ').trim()
  if (!cleaned) return '新对话'
  const chars = Array.from(cleaned)
  return chars.length > 36 ? `${chars.slice(0, 36).join('')}…` : cleaned
}

/** Each user operation and each queue claim is committed before execution starts. */
export class Repository {
  private db: DatabaseSync
  private workflowStorage: WorkflowStorage
  constructor(filename: string, private event: EventSink = () => {}) {
    this.db = new DatabaseSync(filename)
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS workspaces(id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id), blocked INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS turns(seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, session_id TEXT NOT NULL REFERENCES sessions(id), request_id TEXT UNIQUE NOT NULL, status TEXT NOT NULL, position INTEGER NOT NULL, timeout_seconds INTEGER NOT NULL, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS turns_queue ON turns(status,position,seq);
      CREATE INDEX IF NOT EXISTS turns_session ON turns(session_id,seq);
      CREATE INDEX IF NOT EXISTS turns_session_status ON turns(session_id,status,seq);
      CREATE TABLE IF NOT EXISTS collaboration_workflows(turn_id TEXT PRIMARY KEY REFERENCES turns(id), data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS collaboration_stages(id TEXT PRIMARY KEY, turn_id TEXT NOT NULL REFERENCES turns(id), kind TEXT NOT NULL CHECK(kind IN ('plan','child','synthesis')), ordinal INTEGER NOT NULL CHECK(ordinal>=0), status TEXT NOT NULL, data TEXT NOT NULL, usage_settled INTEGER NOT NULL DEFAULT 0, UNIQUE(turn_id,kind,ordinal));
      CREATE TABLE IF NOT EXISTS native_session_bindings(session_id TEXT NOT NULL REFERENCES sessions(id), workspace_id TEXT NOT NULL REFERENCES workspaces(id), workspace_path TEXT NOT NULL, engine_id TEXT NOT NULL, model TEXT NOT NULL, permission_key TEXT NOT NULL, native_session_id TEXT NOT NULL, last_turn_id TEXT NOT NULL REFERENCES turns(id), updated_at TEXT NOT NULL, codex_totals TEXT, PRIMARY KEY(session_id,workspace_id,workspace_path,engine_id,model,permission_key));
      CREATE TABLE IF NOT EXISTS messages(seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, session_id TEXT NOT NULL REFERENCES sessions(id), data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS messages_session ON messages(session_id,seq);
      CREATE TABLE IF NOT EXISTS memories(id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id), data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS assets(id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id), data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS documents(id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id), data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS document_requests(request_id TEXT PRIMARY KEY, payload_hash TEXT NOT NULL, document_id TEXT NOT NULL REFERENCES documents(id), asset_id TEXT NOT NULL REFERENCES assets(id), document_data TEXT);
      CREATE TABLE IF NOT EXISTS archivist_jobs(id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL REFERENCES workspaces(id), session_id TEXT NOT NULL REFERENCES sessions(id), source_snapshot TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, data TEXT NOT NULL, UNIQUE(session_id,source_snapshot));
      CREATE INDEX IF NOT EXISTS archivist_jobs_queue ON archivist_jobs(status,created_at);
      CREATE INDEX IF NOT EXISTS archivist_jobs_workspace ON archivist_jobs(workspace_id,created_at);
      CREATE TABLE IF NOT EXISTS archivist_attempts(job_id TEXT NOT NULL REFERENCES archivist_jobs(id), attempt INTEGER NOT NULL, trigger TEXT NOT NULL, started_at TEXT NOT NULL, PRIMARY KEY(job_id,attempt));
      CREATE INDEX IF NOT EXISTS archivist_attempts_day ON archivist_attempts(started_at,trigger);
      CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);`)
    if (!this.db.prepare('PRAGMA table_info(sessions)').all().some(row => row.name === 'interrupted_turn')) this.db.exec('ALTER TABLE sessions ADD COLUMN interrupted_turn TEXT')
    if (!this.db.prepare('PRAGMA table_info(turns)').all().some(row => row.name === 'retry_of')) this.db.exec('ALTER TABLE turns ADD COLUMN retry_of TEXT')
    if (!this.db.prepare('PRAGMA table_info(native_session_bindings)').all().some(row => row.name === 'codex_totals')) this.db.exec('ALTER TABLE native_session_bindings ADD COLUMN codex_totals TEXT')
    if (!this.db.prepare('PRAGMA table_info(collaboration_stages)').all().some(row => row.name === 'usage_settled')) this.db.exec('ALTER TABLE collaboration_stages ADD COLUMN usage_settled INTEGER NOT NULL DEFAULT 0')
    this.migrateCollaborationStages()
    if (!this.db.prepare('PRAGMA table_info(document_requests)').all().some(row => row.name === 'document_data')) this.db.exec('ALTER TABLE document_requests ADD COLUMN document_data TEXT')
    // Older jobs retain only their latest attempt. Preserve that observed start;
    // never infer dates or trigger kinds for attempts whose history was lost.
    this.db.exec(`INSERT OR IGNORE INTO archivist_attempts(job_id,attempt,trigger,started_at)
      SELECT id,json_extract(data,'$.attempts'),json_extract(data,'$.trigger'),json_extract(data,'$.startedAt')
      FROM archivist_jobs WHERE json_extract(data,'$.startedAt') IS NOT NULL AND json_extract(data,'$.attempts')>0`)
    try { this.workflowStorage = new WorkflowStorage(this.db) }
    catch (error) { this.db.close(); throw error }
    this.interruptRunning('Execution interrupted by daemon restart; retry explicitly to resume this session.')
  }
  close() { this.db.close() }
  private migrateCollaborationStages() {
    const schema = this.db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='collaboration_stages'").get()
    if (!schema || !/ordinal\s*<\s*2\b/i.test(String(schema.sql))) return
    this.transaction(() => {
      const dependentSql = this.db.prepare("SELECT sql FROM sqlite_master WHERE tbl_name='collaboration_stages' AND type IN ('index','trigger') AND sql IS NOT NULL").all()
      this.db.exec("CREATE TABLE collaboration_stages_expanded(id TEXT PRIMARY KEY, turn_id TEXT NOT NULL REFERENCES turns(id), kind TEXT NOT NULL CHECK(kind IN ('plan','child','synthesis')), ordinal INTEGER NOT NULL CHECK(ordinal>=0), status TEXT NOT NULL, data TEXT NOT NULL, usage_settled INTEGER NOT NULL DEFAULT 0, UNIQUE(turn_id,kind,ordinal))")
      this.db.exec('INSERT INTO collaboration_stages_expanded(id,turn_id,kind,ordinal,status,data,usage_settled) SELECT id,turn_id,kind,ordinal,status,data,usage_settled FROM collaboration_stages')
      this.db.exec('DROP TABLE collaboration_stages; ALTER TABLE collaboration_stages_expanded RENAME TO collaboration_stages')
      for (const row of dependentSql) this.db.exec(String(row.sql))
    })
  }
  private transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try { const result = fn(); this.db.exec('COMMIT'); return result } catch (error) { this.db.exec('ROLLBACK'); throw error }
  }
  private one<T>(table: string, id: string): T {
    const result = parse<T>(this.db.prepare(`SELECT data FROM ${table} WHERE id=?`).get(id))
    if (!result) throw new HttpError(404, `${table.slice(0, -1)} not found`)
    return result
  }
  private all<T>(table: string): T[] { return this.db.prepare(`SELECT data FROM ${table}`).all().map(row => parse<T>(row)!) }
  workspaces() { return this.all<Workspace>('workspaces') }
  sessions() { return this.all<Session>('sessions').sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)) }
  workspace(id: string) { return this.one<Workspace>('workspaces', id) }
  session(id: string) { return this.one<Session>('sessions', id) }
  getTurn(id: string) { return withAcceptance(this.one<Turn>('turns', id)) }
  nativeSession(sessionId: string, identity: NativeSessionIdentity): NativeSessionBinding | undefined {
    const session = this.session(sessionId), workspace = this.workspace(session.workspaceId)
    this.validateNativeIdentity(identity)
    const row = this.db.prepare('SELECT native_session_id,last_turn_id,updated_at,codex_totals FROM native_session_bindings WHERE session_id=? AND workspace_id=? AND workspace_path=? AND engine_id=? AND model=? AND permission_key=?')
      .get(sessionId, workspace.id, workspace.path, identity.engineId, identity.model, identity.permissionKey)
    return row ? { nativeSessionId: String(row.native_session_id), lastTurnId: String(row.last_turn_id), updatedAt: String(row.updated_at),
      ...(typeof row.codex_totals === 'string' ? { codexTotals: JSON.parse(row.codex_totals) as Usage } : {}) } : undefined
  }
  recordNativeSession(turnId: string, record: NativeSessionRecord): Turn {
    return this.transaction(() => {
      const turn = this.getTurn(turnId)
      if (turn.status !== 'running' || (turn.taskKind !== undefined && turn.taskKind !== 'conversation' && turn.taskKind !== 'coding') || (turn.collaboration && !turn.autoDelegate) || turn.nestedAnalysis) throw new HttpError(409, 'Native session is available only for a running main conversation or coding turn')
      const identity = { engineId: turn.engineId, model: record.model, permissionKey: record.permissionKey }
      this.validateNativeIdentity(identity)
      if (typeof record.resumed !== 'boolean' || (record.nativeSessionId !== undefined && (typeof record.nativeSessionId !== 'string' || !record.nativeSessionId.trim() || record.nativeSessionId.length > 1000 || /[\x00-\x1f\x7f]/.test(record.nativeSessionId)))) throw new HttpError(400, 'Invalid native session result')
      const session = this.session(turn.sessionId), workspace = this.workspace(session.workspaceId), updatedAt = now()
      if (record.nativeSessionId) this.db.prepare('INSERT INTO native_session_bindings(session_id,workspace_id,workspace_path,engine_id,model,permission_key,native_session_id,last_turn_id,updated_at,codex_totals) VALUES(?,?,?,?,?,?,?,?,?,?) ON CONFLICT(session_id,workspace_id,workspace_path,engine_id,model,permission_key) DO UPDATE SET native_session_id=excluded.native_session_id,last_turn_id=excluded.last_turn_id,updated_at=excluded.updated_at,codex_totals=excluded.codex_totals')
        .run(turn.sessionId, workspace.id, workspace.path, turn.engineId, record.model, record.permissionKey, record.nativeSessionId, turn.id, updatedAt, record.codexTotals ? JSON.stringify(record.codexTotals) : null)
      turn.nativeSession = { resumed: record.resumed, model: record.model, updatedAt }
      this.saveTurn(turn)
      return turn
    })
  }
  private validateNativeIdentity(identity: NativeSessionIdentity) {
    if (!identity || !['codex', 'claude', 'gemini', 'deepseek'].includes(identity.engineId) || typeof identity.model !== 'string' || identity.model.length > 200 || /[\s\x00-\x1f\x7f-\x9f]/.test(identity.model) || identity.model.startsWith('-') || typeof identity.permissionKey !== 'string' || !identity.permissionKey.trim() || identity.permissionKey.length > 4096) throw new HttpError(400, 'Invalid native session identity')
  }
  getAsset(id: string) { return this.one<Asset>('assets', id) }
  referencedAsset(workspaceId: string, reference: NonNullable<Turn['assetReferences']>[number]): Asset {
    const asset = parse<Asset>(this.db.prepare('SELECT data FROM assets WHERE id=?').get(reference.assetId))
    if (!asset || asset.workspaceId !== workspaceId || asset.status !== 'available' || asset.name !== reference.name || (asset.version ?? asset.createdAt) !== reference.assetVersion) throw new HttpError(409, '引用的成果版本已不可用，请移除后重新选择。')
    return asset
  }
  createWorkspace(name: string, path: string, isGit: boolean): Workspace {
    const existing = this.workspaces().find(w => process.platform === 'win32' ? w.path.toLowerCase() === path.toLowerCase() : w.path === path)
    if (existing) return existing
    const value = { id: randomUUID(), name, path, isGit, createdAt: now() }
    this.db.prepare('INSERT INTO workspaces VALUES(?,?)').run(value.id, JSON.stringify(value))
    this.event('workspace.created', value); return value
  }
  updateWorkspace(id: string, changes: { name: string }): Workspace {
    const value = { ...this.workspace(id), name: changes.name }
    this.db.prepare('UPDATE workspaces SET data=? WHERE id=?').run(JSON.stringify(value), id)
    this.event('workspace.updated', value); return value
  }
  createSession(workspaceId: string, title: string, engineId: string): Session {
    this.workspace(workspaceId)
    const value: Session = { id: randomUUID(), workspaceId, title, engineId, archived: false, createdAt: now(), updatedAt: now() }
    this.db.prepare('INSERT INTO sessions(id,workspace_id,data) VALUES(?,?,?)').run(value.id, workspaceId, JSON.stringify(value))
    this.event('session.updated', value, value.id); return value
  }
  updateSession(id: string, changes: Partial<Pick<Session, 'title' | 'archived' | 'engineId'>>): Session {
    const value = { ...this.session(id), ...changes, updatedAt: now() }
    this.db.prepare('UPDATE sessions SET data=? WHERE id=?').run(JSON.stringify(value), id)
    this.event('session.updated', value, id); return value
  }
  autoArchive(days: number) {
    if (!days) return
    const cutoff = Date.now() - days * 86400000
    for (const s of this.sessions()) {
      if (!s.archived && Date.parse(s.updatedAt) < cutoff && !this.db.prepare("SELECT 1 FROM turns WHERE session_id=? AND status IN ('queued','running')").get(s.id)) this.updateSession(s.id, { archived: true })
    }
  }
  private saveTurn(value: Turn) {
    this.db.prepare('UPDATE turns SET status=?,data=? WHERE id=?').run(value.status, JSON.stringify(value), value.id)
    this.event('turn.updated', value, value.sessionId)
  }
  private addMessage(turn: Turn, role: Message['role'], content: string) {
    const m: Message = { id: randomUUID(), sessionId: turn.sessionId, turnId: turn.id, role, content, createdAt: now() }
    this.db.prepare('INSERT INTO messages(id,session_id,data) VALUES(?,?,?)').run(m.id, m.sessionId, JSON.stringify(m))
    this.event('message.created', m, m.sessionId)
    return m
  }
  enqueue(sessionId: string, prompt: string, engineId: string, requestId: string, timeoutSeconds = 600, position?: number, taskKind?: TaskKind, collaboration = false, childEngineId?: 'codex' | 'openai', childModel?: string, nestedAnalysis = false, images?: Turn['images'], options?: CollaborationOptions, completionCriteria?: CompletionCriteria, delivery?: Turn['delivery'], localAction?: Turn['localAction'], schedule?: Turn['schedule'], assetReferences?: Turn['assetReferences'], presentation?: Pick<Turn, 'userPrompt' | 'textAttachments'>): Turn {
    if (taskKind !== undefined && !['conversation', 'coding', 'diagnostic', 'analysis'].includes(taskKind)) throw new HttpError(400, 'taskKind must be conversation, coding, diagnostic or analysis')
    if (typeof collaboration !== 'boolean') throw new HttpError(400, 'collaboration must be a boolean')
    const normalized = collaborationOptions(options, collaboration, engineId)
    if (normalized.autoDelegate && (taskKind === 'diagnostic' || nestedAnalysis || childEngineId !== undefined || childModel !== undefined || images?.length)) throw new HttpError(400, 'Automatic collaboration supports only conversation, analysis or coding without images or child routing')
    if (collaboration && !normalized.autoDelegate && taskKind !== 'analysis' && taskKind !== 'coding') throw new HttpError(400, 'collaboration is only supported for analysis or coding tasks')
    if (collaboration && !normalized.autoDelegate && taskKind === 'coding' && engineId !== 'codex') throw new HttpError(400, 'coding collaboration requires the Codex engine')
    if (childEngineId !== undefined && childEngineId !== 'codex' && childEngineId !== 'openai') throw new HttpError(400, 'childEngineId must be codex or openai')
    if (childModel !== undefined && (typeof childModel !== 'string' || childModel.length < 1 || childModel.length > 128 || childModel.startsWith('-') || /\s|[\x00-\x1f\x7f-\x9f]/.test(childModel))) throw new HttpError(400, 'Invalid childModel')
    if (typeof nestedAnalysis !== 'boolean') throw new HttpError(400, 'Invalid nestedAnalysis')
    if ((childEngineId !== undefined || childModel !== undefined || nestedAnalysis) && (!collaboration || taskKind !== 'analysis')) throw new HttpError(400, 'child routing is only supported for analysis collaboration')
    const criteria = completionCriteria === undefined ? undefined : parseCompletionCriteria(completionCriteria)
    return this.transaction(() => this.insertTurn(sessionId, prompt, engineId, requestId, timeoutSeconds, position, null, taskKind, collaboration, childEngineId, childModel, nestedAnalysis, images, normalized, criteria, delivery, localAction, schedule, assetReferences, presentation))
  }
  hasQueueCapacity(): boolean {
    const row = this.db.prepare("SELECT count(*) AS n FROM turns WHERE status IN ('queued','running')").get() as Row
    return Number(row.n) < 500
  }
  private insertTurn(sessionId: string, prompt: string, engineId: string, requestId: string, timeoutSeconds: number, position?: number, retryOf: string | null = null, taskKind?: TaskKind, collaboration = false, childEngineId?: 'codex' | 'openai', childModel?: string, nestedAnalysis = false, images?: Turn['images'], options?: CollaborationOptions, completionCriteria?: CompletionCriteria, delivery?: Turn['delivery'], localAction?: Turn['localAction'], schedule?: Turn['schedule'], assetReferences?: Turn['assetReferences'], presentation?: Pick<Turn, 'userPrompt' | 'textAttachments'>): Turn {
    this.session(sessionId)
    const normalized = collaborationOptions(options, collaboration, engineId)
    const existing = this.db.prepare('SELECT data,timeout_seconds,retry_of FROM turns WHERE request_id=?').get(requestId)
    const duplicate = parse<Turn>(existing)
    if (duplicate) {
      const differentPresentation = duplicate.userPrompt !== presentation?.userPrompt ||
        JSON.stringify(duplicate.textAttachments ?? []) !== JSON.stringify(presentation?.textAttachments ?? [])
      if (JSON.stringify(duplicate.assetReferences ?? []) !== JSON.stringify(assetReferences ?? []) || JSON.stringify(duplicate.schedule ?? null) !== JSON.stringify(schedule ?? null) || duplicate.localAction !== localAction || duplicate.delivery !== delivery || JSON.stringify(duplicate.images ?? []) !== JSON.stringify(images ?? []) || differentPresentation || duplicate.sessionId !== sessionId || duplicate.prompt !== prompt || duplicate.engineId !== engineId || duplicate.taskKind !== taskKind || Boolean(duplicate.collaboration) !== collaboration || Boolean(duplicate.autoDelegate) !== Boolean(normalized.autoDelegate) || JSON.stringify([...(duplicate.delegationEngines ?? [])].sort()) !== JSON.stringify(normalized.delegationEngines ?? []) || (duplicate.collaboration ? duplicate.maxTasks ?? 0 : undefined) !== normalized.maxTasks || duplicate.childEngineId !== childEngineId || duplicate.childModel !== childModel || Boolean(duplicate.nestedAnalysis) !== nestedAnalysis || JSON.stringify(duplicate.completionCriteria ?? null) !== JSON.stringify(completionCriteria ?? null) || existing?.timeout_seconds !== timeoutSeconds || existing?.retry_of !== retryOf) throw new HttpError(409, 'clientRequestId already belongs to a different request')
      return duplicate
    }
    // Recheck availability in the transaction after the asynchronous file read.
    if (assetReferences?.length) {
      const workspaceId = this.session(sessionId).workspaceId
      for (const ref of assetReferences) this.referencedAsset(workspaceId, ref)
    }
    const sessionCount = Number((this.db.prepare("SELECT count(*) AS n FROM turns WHERE session_id=? AND status IN ('queued','running')").get(sessionId) as Row).n)
    if (sessionCount >= 50 || !this.hasQueueCapacity()) throw new HttpError(429, 'Queue limit reached; cancel or finish existing turns')
    const blocked = (this.db.prepare('SELECT blocked FROM sessions WHERE id=?').get(sessionId) as Row).blocked
    const turn: Turn = { id: randomUUID(), sessionId, prompt, engineId, ...normalized, ...(presentation ? { userPrompt: presentation.userPrompt, textAttachments: structuredClone(presentation.textAttachments ?? []) } : {}), ...(assetReferences?.length ? { assetReferences: structuredClone(assetReferences) } : {}), ...(schedule ? { schedule: structuredClone(schedule) } : {}), ...(localAction ? { localAction } : {}), ...(delivery ? { delivery } : {}), ...(images?.length ? { images } : {}), ...(taskKind === undefined ? {} : { taskKind }), ...(collaboration ? { collaboration: true } : {}), ...(nestedAnalysis ? { nestedAnalysis: true } : {}), ...(childEngineId ? { childEngineId } : {}), ...(childModel !== undefined ? { childModel } : {}), ...(completionCriteria ? { completionCriteria, acceptance: emptyAcceptance(completionCriteria) } : {}), status: 'queued', createdAt: now(), startedAt: null, completedAt: null, error: blocked ? 'Blocked after interrupted work; explicitly retry the interrupted turn.' : null, usage: unknownUsage(), clientRequestId: requestId }
    const nextPosition = position ?? Number((this.db.prepare('SELECT coalesce(max(seq),0)+1 AS n FROM turns').get() as Row).n)
    this.db.prepare('INSERT INTO turns(id,session_id,request_id,status,position,timeout_seconds,data,retry_of) VALUES(?,?,?,?,?,?,?,?)').run(turn.id, sessionId, requestId, turn.status, nextPosition, timeoutSeconds, JSON.stringify(turn), retryOf)
    if (collaboration) this.db.prepare('INSERT INTO collaboration_workflows VALUES(?,?)').run(turn.id, JSON.stringify({ turnId: turn.id, phase: 'planning', createdAt: turn.createdAt, startedAt: null, deadlineAt: null, schemaVersion: 1 }))
    this.addMessage(turn, 'user', prompt)
    const currentSession = this.session(sessionId)
    const autoTitle = !localAction && (currentSession.title === '新对话' || currentSession.title === 'New session') ? deriveSessionTitle(presentation?.userPrompt ?? prompt) : undefined
    const keepEngine = schedule || localAction || (taskKind === 'coding' && collaboration)
    this.updateSession(sessionId, { archived: false, ...(!keepEngine ? { engineId } : {}), ...(autoTitle ? { title: autoTitle } : {}) })
    this.event('turn.updated', turn, sessionId)
    return turn
  }
  claimNext(occupiedSessions: string[] = [], canClaim: (turn: Turn) => boolean = () => true): Turn | null {
    return this.transaction(() => {
      const rows = this.db.prepare(`SELECT t.data FROM turns t JOIN sessions s ON s.id=t.session_id
        WHERE t.status='queued' AND s.blocked=0 AND NOT EXISTS(SELECT 1 FROM turns a WHERE a.session_id=t.session_id AND a.status='running')
        ${occupiedSessions.length ? `AND t.session_id NOT IN (${occupiedSessions.map(() => '?').join(',')})` : ''}
        ORDER BY t.position,t.seq`).all(...occupiedSessions)
      const turn = rows.map(row => parse<Turn>(row)!).find(canClaim)
      if (!turn) return null
      turn.status = 'running'; turn.startedAt = now(); turn.error = null
      if (turn.collaboration) {
        const detail = this.collaboration(turn.id)
        this.saveCollaboration({ ...detail, startedAt: turn.startedAt, deadlineAt: new Date(Date.parse(turn.startedAt) + this.timeoutSeconds(turn.id) * 1000).toISOString() })
        if (!detail.stages.length) this.insertCollaborationStage(turn.id, 'plan', 0, 'Plan review', turn.prompt.slice(0, 8000), turn.engineId)
      }
      this.saveTurn(turn); return turn
    })
  }
  timeoutSeconds(id: string): number { return Number((this.db.prepare('SELECT timeout_seconds FROM turns WHERE id=?').get(id) as Row).timeout_seconds) }
  memoryTaskRoot(turnId: string): { turnId: string; sessionId: string } {
    const original = this.getTurn(turnId)
    const row = this.db.prepare(`WITH RECURSIVE lineage(id, retry_of) AS (
      SELECT id, retry_of FROM turns WHERE id=? UNION
      SELECT t.id, t.retry_of FROM turns t JOIN lineage l ON t.id=l.retry_of WHERE t.session_id=?
    ) SELECT id FROM lineage WHERE retry_of IS NULL`).get(turnId, original.sessionId)
    if (!row) throw new HttpError(409, '无法核对原任务来源')
    return { turnId: String(row.id), sessionId: original.sessionId }
  }
  submissionCollaboration(requestId: string, sessionId: string): CollaborationOptions | undefined {
    const turn = parse<Turn>(this.db.prepare('SELECT data FROM turns WHERE request_id=? AND session_id=?').get(requestId, sessionId))
    if (!turn?.collaboration) return undefined
    return { maxTasks: turn.maxTasks ?? 0, ...(turn.autoDelegate ? { autoDelegate: true, delegationEngines: turn.delegationEngines } : {}) }
  }
  submissionTimeout(requestId: string): number | undefined {
    const row = this.db.prepare('SELECT timeout_seconds FROM turns WHERE request_id=?').get(requestId)
    return row ? Number(row.timeout_seconds) : undefined
  }
  finish(id: string, status: Extract<TurnStatus, 'completed' | 'failed'>, content: string, usage = unknownUsage() as Usage, error: string | null = null): Turn {
    return this.transaction(() => {
      const turn = this.getTurn(id)
      if (turn.status !== 'running') return turn
      Object.assign(turn, { status, completedAt: now(), usage, error })
      if (content) this.addMessage(turn, 'assistant', content.slice(0, 131072))
      this.saveTurn(turn); this.updateSession(turn.sessionId, {}); return turn
    })
  }
  recordFileChecks(id: string, fileChecks: RequiredFileCheck[]): Turn {
    return this.transaction(() => {
      const turn = this.getTurn(id)
      if (!terminalTurn(turn.status)) throw new HttpError(409, 'Only finished turns can check acceptance files')
      if (!turn.completionCriteria || !Array.isArray(fileChecks) || fileChecks.length !== turn.completionCriteria.requiredFiles.length || fileChecks.some((check, index) => !check || check.path !== turn.completionCriteria!.requiredFiles[index] || !['unchecked', 'present', 'missing', 'not-file', 'unsafe'].includes(check.status))) throw new HttpError(400, 'Invalid server file checks')
      turn.acceptance = { ...(turn.acceptance ?? emptyAcceptance(turn.completionCriteria)), fileChecks: fileChecks.map(check => ({ ...check })) }
      if (turn.acceptance.status === 'accepted' && fileChecks.some(check => check.status !== 'present')) {
        turn.acceptance.status = 'pending'; turn.acceptance.note = null; turn.acceptance.updatedAt = now()
      }
      this.saveTurn(turn)
      return turn
    })
  }
  setAcceptance(id: string, status: 'accepted' | 'rejected', note: string | null, fileChecks: RequiredFileCheck[]): Turn {
    return this.transaction(() => {
      const turn = this.getTurn(id)
      if (!terminalTurn(turn.status)) throw new HttpError(409, 'Only finished turns can be accepted')
      if (!turn.completionCriteria) throw new HttpError(409, 'This turn has no completion criteria to accept')
      if (status !== 'accepted' && status !== 'rejected') throw new HttpError(400, 'status must be accepted or rejected')
      if (!Array.isArray(fileChecks) || fileChecks.length !== turn.completionCriteria.requiredFiles.length || fileChecks.some((check, index) => !check || check.path !== turn.completionCriteria!.requiredFiles[index] || !['present', 'missing', 'not-file', 'unsafe'].includes(check.status))) throw new HttpError(400, 'Invalid server file checks')
      if (status === 'accepted' && fileChecks.some(check => check.status !== 'present')) throw new HttpError(409, 'Required files are missing, unsafe or not regular files')
      const noteValue = note?.trim() || null
      if (turn.acceptance?.status === status && turn.acceptance.note === noteValue && JSON.stringify(turn.acceptance.fileChecks) === JSON.stringify(fileChecks)) return turn
      turn.acceptance = { status, note: noteValue, fileChecks: fileChecks.map(check => ({ ...check })), updatedAt: now() }
      this.saveTurn(turn)
      return turn
    })
  }
  cancel(id: string): Turn {
    return this.transaction(() => {
      const turn = this.getTurn(id)
      if (turn.status !== 'queued' && turn.status !== 'running') return turn
      turn.status = 'cancelled'; turn.completedAt = now(); turn.error = 'Cancelled by user'
      if (turn.collaboration) this.stopCollaboration(turn, 'cancelled', turn.error)
      this.saveTurn(turn); return turn
    })
  }
  interruptRunning(reason: string) {
    this.transaction(() => {
      const active = this.db.prepare("SELECT data FROM turns WHERE status='running'").all().map(row => parse<Turn>(row)!)
      for (const turn of active) {
        turn.status = 'interrupted'; turn.error = reason; turn.completedAt = now()
        if (turn.collaboration) this.stopCollaboration(turn, 'interrupted', reason)
        this.saveTurn(turn)
        if (turn.schedule) continue
        this.db.prepare('UPDATE sessions SET blocked=1,interrupted_turn=? WHERE id=?').run(turn.id, turn.sessionId)
        for (const row of this.db.prepare("SELECT data FROM turns WHERE session_id=? AND status='queued'").all(turn.sessionId)) {
          const queued = parse<Turn>(row)!; queued.error = 'Blocked after interrupted work; explicitly retry the interrupted turn.'; this.saveTurn(queued)
        }
      }
    })
  }
  retry(id: string, requestId: string): Turn {
    return this.transaction(() => {
      const turn = this.getTurn(id)
      if (turn.schedule) throw new HttpError(409, '请在定时任务的运行历史中单独补一次，重新核对本次授权。')
      if (!['failed', 'cancelled', 'interrupted'].includes(turn.status)) throw new HttpError(409, 'Only failed, cancelled or interrupted turns can be retried')
      const row = this.db.prepare('SELECT timeout_seconds FROM turns WHERE id=?').get(id) as Row
      const sessionState = this.db.prepare('SELECT blocked,interrupted_turn FROM sessions WHERE id=?').get(turn.sessionId) as Row
      const unblocks = Boolean(sessionState.blocked && sessionState.interrupted_turn === id)
      const firstPosition = Number((this.db.prepare("SELECT coalesce(min(position),0)-1 AS n FROM turns WHERE session_id=? AND status='queued'").get(turn.sessionId) as Row).n)
      const retried = this.insertTurn(turn.sessionId, turn.prompt, turn.engineId, requestId, row.timeout_seconds, unblocks ? firstPosition : undefined, id, turn.taskKind, Boolean(turn.collaboration), turn.childEngineId, turn.childModel, turn.nestedAnalysis, turn.images, { autoDelegate: turn.autoDelegate, delegationEngines: turn.delegationEngines, maxTasks: turn.maxTasks }, turn.completionCriteria, turn.delivery, turn.localAction, turn.schedule, turn.assetReferences, turn.userPrompt !== undefined ? { userPrompt: turn.userPrompt, textAttachments: turn.textAttachments ?? [] } : undefined)
      if (turn.collaboration && (turn.autoDelegate || turn.taskKind === 'analysis')) this.restoreCollaborationEvidence(turn.id, retried.id)
      if (unblocks) {
        this.db.prepare('UPDATE sessions SET blocked=0,interrupted_turn=NULL WHERE id=?').run(turn.sessionId)
        for (const row of this.db.prepare("SELECT data FROM turns WHERE session_id=? AND status='queued'").all(turn.sessionId)) {
          const queued = parse<Turn>(row)!; queued.error = null; this.saveTurn(queued)
        }
      }
      return this.getTurn(retried.id)
    })
  }
  /** Durable queue order covers public turns and internal stages without charging waiting parents a slot. */
  executionCandidates(occupiedSessions: string[] = []): { turn: Turn; stage?: CollaborationStage }[] {
    const result: { turn: Turn; stage?: CollaborationStage }[] = []
    for (const row of this.db.prepare(`SELECT t.data,s.blocked FROM turns t JOIN sessions s ON s.id=t.session_id
      WHERE t.status IN ('queued','running') ORDER BY t.position,t.seq`).all()) {
      const turn = parse<Turn>(row)!
      if (turn.status === 'queued') {
        if (!row.blocked && !occupiedSessions.includes(turn.sessionId) && !this.db.prepare("SELECT 1 FROM turns WHERE session_id=? AND status='running'").get(turn.sessionId)) result.push({ turn })
      } else if (turn.collaboration) {
        const stages = this.collaboration(turn.id).stages
        for (const stage of stages) if (this.collaborationStageReady(stage, stages)) result.push({ turn, stage })
      }
    }
    return result
  }
  collaboration(turnId: string): CollaborationDetail {
    this.getTurn(turnId)
    const workflow = parse<Omit<CollaborationDetail, 'stages'>>(this.db.prepare('SELECT data FROM collaboration_workflows WHERE turn_id=?').get(turnId))
    if (!workflow) throw new HttpError(404, 'Collaboration not found for this turn')
    const stages = this.db.prepare("SELECT data FROM collaboration_stages WHERE turn_id=? ORDER BY CASE kind WHEN 'plan' THEN 0 WHEN 'child' THEN 1 ELSE 2 END,ordinal").all(turnId).map(row => parse<CollaborationStage>(row)!)
    const attempts = this.turnAttempts(turnId)
    return { ...workflow, rootTurnId: attempts.at(-1)!.id, ...(attempts.length > 1 ? { previousTurnId: attempts[1]!.id } : {}), totalUsage: aggregateStageUsage(attempts), stages }
  }
  private turnAttempts(turnId: string): Turn[] {
    const attempts: Turn[] = [], visited = new Set<string>()
    let id: string | undefined = turnId
    while (id && !visited.has(id)) {
      visited.add(id); attempts.push(this.getTurn(id))
      id = (this.db.prepare('SELECT retry_of FROM turns WHERE id=?').get(id) as Row).retry_of ?? undefined
    }
    return attempts
  }
  rootTaskId(turnId: string): string { return this.turnAttempts(turnId).at(-1)!.id }
  collaborationSettledUsage(turnId: string): Usage {
    return aggregateStageUsage(this.turnAttempts(turnId).flatMap(turn => this.collaboration(turn.id).stages.filter(stage => stage.completedAt !== null)))
  }
  private collaborationStageReady(stage: CollaborationStage, stages: CollaborationStage[]): boolean {
    return stage.status === 'queued' && (stage.dependsOn ?? []).every(id => stages.some(item => item.taskId === id && item.status === 'completed'))
  }
  private restoreCollaborationEvidence(sourceId: string, targetId: string) {
    const target = this.collaboration(targetId)
    if (target.stages.length) return
    const source = this.collaboration(sourceId)
    if (!source.stages.some(stage => stage.kind === 'plan' && stage.status === 'completed')) return
    for (const original of source.stages.filter(stage => stage.kind !== 'synthesis')) {
      const stage = this.insertCollaborationStage(targetId, original.kind, original.ordinal, original.title, original.prompt, original.engineId)
      const retained = original.status === 'completed'
      Object.assign(stage, original, { id: stage.id, turnId: targetId, createdAt: stage.createdAt }, retained
        ? { reusedFrom: original.reusedFrom ?? { turnId: sourceId, stageId: original.id } }
        : { status: 'queued', result: '', error: null, usage: unknownUsage(), startedAt: null, completedAt: null, blockedBy: undefined, reusedFrom: undefined, delegation: undefined })
      this.saveCollaborationStage(stage)
      if (retained) this.db.prepare('UPDATE collaboration_stages SET usage_settled=1 WHERE id=?').run(stage.id)
    }
    const stages = this.collaboration(targetId).stages
    const waiting = stages.some(stage => stage.kind === 'child' && stage.status === 'queued')
    if (!waiting) this.insertCollaborationStage(targetId, 'synthesis', 0, 'Integrated answer', this.getTurn(targetId).prompt.slice(0, 8000), this.getTurn(targetId).engineId)
    this.saveCollaboration({ ...target, phase: waiting ? 'waiting' : 'synthesizing' })
    const turn = this.getTurn(targetId); turn.usage = aggregateStageUsage(this.collaboration(targetId).stages); this.saveTurn(turn)
  }
  private saveCollaboration(detail: CollaborationDetail) {
    const { stages: _, totalUsage: _usage, ...workflow } = detail
    this.db.prepare('UPDATE collaboration_workflows SET data=? WHERE turn_id=?').run(JSON.stringify({ ...workflow, schemaVersion: 1 }), detail.turnId)
    this.event('collaboration.updated', { turnId: detail.turnId }, this.getTurn(detail.turnId).sessionId)
  }
  private saveCollaborationStage(stage: CollaborationStage) {
    this.db.prepare('UPDATE collaboration_stages SET status=?,data=? WHERE id=?').run(stage.status, JSON.stringify(stage), stage.id)
  }
  private insertCollaborationStage(turnId: string, kind: CollaborationStageKind, ordinal: number, title: string, prompt: string, engineId?: string): CollaborationStage {
    const stage: CollaborationStage = { id: randomUUID(), turnId, kind, ...(engineId ? { engineId } : {}), ordinal, title: title.slice(0, 100), prompt: prompt.slice(0, 8000), result: '', status: 'queued', usage: unknownUsage(), error: null, createdAt: now(), startedAt: null, completedAt: null }
    this.db.prepare('INSERT INTO collaboration_stages(id,turn_id,kind,ordinal,status,data) VALUES(?,?,?,?,?,?)').run(stage.id, turnId, kind, ordinal, stage.status, JSON.stringify(stage))
    return stage
  }
  setCollaborationStageEngine(turnId: string, stageId: string, engineId: string): CollaborationStage {
    return this.transaction(() => {
      const turn = this.getTurn(turnId), stage = this.collaboration(turnId).stages.find(item => item.id === stageId)
      if (!stage) throw new HttpError(404, 'Collaboration stage not found')
      if (typeof engineId !== 'string' || !engineId.trim() || engineId.length > 100 || /[\x00-\x1f\x7f]/.test(engineId)) throw new HttpError(400, 'Invalid collaboration stage engine')
      if (turn.status !== 'running' || !['queued', 'running'].includes(stage.status)) throw new HttpError(409, 'Collaboration stage is no longer executable')
      if (turn.autoDelegate && ((stage.kind === 'child' && !turn.delegationEngines?.includes(engineId as DelegationEngineId)) || (stage.kind !== 'child' && engineId !== turn.engineId))) throw new HttpError(403, 'Collaboration stage engine is not authorized')
      stage.engineId = engineId
      this.saveCollaborationStage(stage)
      this.event('collaboration.updated', { turnId }, turn.sessionId)
      return stage
    })
  }
  recordDelegation(turnId: string, stageId: string, delegation: NonNullable<CollaborationStage['delegation']>) {
    const turn = this.getTurn(turnId)
    if (!turn.nestedAnalysis || turn.status !== 'running') return
    const stage = this.collaboration(turnId).stages.find(item => item.id === stageId)
    if (!stage || stage.kind !== 'child' || stage.status !== 'running') return
    this.saveCollaborationStage({ ...stage, delegation })
    this.event('collaboration.updated', { turnId }, turn.sessionId)
  }
  setCodingStageInfo(turnId: string, stageId: string, info: Partial<Pick<CollaborationStage, 'baseCommit' | 'worktree' | 'commit' | 'branch'>>): CollaborationStage {
    return this.transaction(() => {
      const turn = this.getTurn(turnId), stage = this.collaboration(turnId).stages.find(item => item.id === stageId)
      if (turn.taskKind !== 'coding' || !turn.collaboration || !stage) throw new HttpError(409, 'Coding stage is unavailable')
      for (const key of ['baseCommit', 'worktree', 'commit', 'branch'] as const) {
        const value = info[key]
        if (value !== undefined) {
          if (typeof value !== 'string' || !value || value.length > 4096) throw new HttpError(400, `Invalid coding stage ${key}`)
          stage[key] = value
        }
      }
      this.saveCollaborationStage(stage)
      this.event('collaboration.updated', { turnId }, turn.sessionId)
      return stage
    })
  }
  claimCollaborationStage(turnId: string, stageId?: string): CollaborationStage | null {
    return this.transaction(() => {
      const turn = this.getTurn(turnId), detail = this.collaboration(turnId)
      if (turn.status !== 'running' || !['planning', 'waiting', 'synthesizing'].includes(detail.phase)) return null
      if (detail.deadlineAt && Date.parse(detail.deadlineAt) <= Date.now()) { this.failCollaborationInTransaction(turn, 'Collaboration total deadline exceeded'); return null }
      const stage = detail.stages.find(item => this.collaborationStageReady(item, detail.stages) && (!stageId || item.id === stageId))
      if (!stage) return null
      stage.status = 'running'; stage.startedAt = now()
      this.saveCollaborationStage(stage)
      turn.usage = aggregateStageUsage(this.collaboration(turnId).stages); this.saveTurn(turn)
      this.saveCollaboration({ ...detail, phase: stage.kind === 'plan' ? 'planning' : stage.kind === 'synthesis' ? 'synthesizing' : 'waiting' })
      return stage
    })
  }
  /** Completion and successor insertion are atomic and ignored once the parent has terminated. */
  finishCollaborationStage(turnId: string, stageId: string, status: 'completed' | 'failed', result: string, usage = unknownUsage() as Usage, error: string | null = null): Turn {
    return this.transaction(() => {
      const turn = this.getTurn(turnId), detail = this.collaboration(turnId), stage = detail.stages.find(item => item.id === stageId)
      if (!stage) throw new HttpError(404, 'Collaboration stage not found')
      const settlement = this.db.prepare('SELECT usage_settled FROM collaboration_stages WHERE id=?').get(stageId) as Row
      if (turn.status !== 'running') {
        // Output is stale after cancellation/deadline, but an observed attempt's
        // usage still belongs to its parent exactly once while cleanup drains.
        if (stage.startedAt && !settlement.usage_settled && ['cancelled', 'failed', 'interrupted'].includes(stage.status)) {
          stage.usage = usage; this.saveCollaborationStage(stage)
          this.db.prepare('UPDATE collaboration_stages SET usage_settled=1 WHERE id=?').run(stageId)
          turn.usage = aggregateStageUsage(this.collaboration(turnId).stages); this.saveTurn(turn)
          this.saveCollaboration(detail)
        }
        return turn
      }
      if (stage.status !== 'running' || turn.status !== 'running' || !['planning', 'waiting', 'synthesizing'].includes(detail.phase)) return turn
      if (detail.deadlineAt && Date.parse(detail.deadlineAt) <= Date.now()) {
        stage.usage = usage; this.saveCollaborationStage(stage)
        this.db.prepare('UPDATE collaboration_stages SET usage_settled=1 WHERE id=?').run(stageId)
        this.failCollaborationInTransaction(turn, 'Collaboration total deadline exceeded'); return this.getTurn(turnId)
      }
      let tasks: CollaborationTask[] = [], answer: string | undefined
      if (stage.kind === 'plan' && status === 'completed') {
        try {
          const planned = parseCollaborationPlan(result, { autoDelegate: turn.autoDelegate, delegationEngines: turn.delegationEngines, maxTasks: turn.maxTasks, minTasks: turn.taskKind === 'coding' && !turn.autoDelegate ? 1 : 0 })
          if (Array.isArray(planned)) tasks = planned
          else {
            if (turn.taskKind !== undefined && turn.taskKind !== 'conversation') throw new Error('Automatic direct answers are allowed only for simple conversation tasks')
            answer = planned.answer
          }
        } catch (failure) { status = 'failed'; error = failure instanceof Error ? failure.message : 'Invalid collaboration plan' }
      }
      const limit = stage.kind === 'plan' ? 16384 : stage.kind === 'child' ? 32768 : 131072
      if (result.length > limit) { status = 'failed'; error = `Collaboration ${stage.kind} output limit exceeded` }
      Object.assign(stage, { status, result: result.slice(0, limit), usage, error: error?.slice(0, 4000) ?? null, completedAt: now() })
      this.saveCollaborationStage(stage)
      this.db.prepare('UPDATE collaboration_stages SET usage_settled=1 WHERE id=?').run(stageId)
      if (status === 'failed' && (stage.kind !== 'child' || (turn.taskKind === 'coding' && !turn.autoDelegate))) this.failCollaborationInTransaction(turn, stage.error ?? 'Collaboration execution failed')
      else if (stage.kind === 'synthesis' || answer !== undefined) {
        turn.status = 'completed'; turn.completedAt = now(); turn.error = null; turn.usage = aggregateStageUsage(this.collaboration(turnId).stages)
        const missing = this.collaboration(turnId).stages.filter(item => item.kind === 'child' && item.required && item.status !== 'completed')
        if (missing.length) turn.collaborationOutcome = 'partial'
        const content = (missing.length ? `部分结果：必要步骤未完成，以下内容不能视为完整交付。\n${missing.map(item => `- ${item.title}：${item.error ?? '缺少已确认的结果'}`).join('\n')}\n\n` : '') + (answer ?? stage.result)
        if (content) this.addMessage(turn, 'assistant', content)
        this.saveTurn(turn); this.updateSession(turn.sessionId, {})
        this.saveCollaboration({ ...detail, ...(missing.length ? { outcome: 'partial' } : {}), phase: 'completed' })
      } else {
        if (stage.kind === 'plan') for (const [ordinal, task] of tasks.entries()) {
          const child = this.insertCollaborationStage(turnId, 'child', ordinal, task.title, task.prompt, task.engineId ?? turn.childEngineId ?? turn.engineId)
          Object.assign(child, { ...(task.id ? { taskId: task.id } : {}), required: task.required ?? (turn.taskKind === 'coding' && !turn.autoDelegate), ...(task.dependsOn ? { dependsOn: task.dependsOn } : {}), ...(task.materialScope ? { materialScope: task.materialScope } : {}), ...(task.deliverable ? { deliverable: task.deliverable } : {}) })
          this.saveCollaborationStage(child)
        }
        this.blockFailedDependencies(turnId)
        const stages = this.collaboration(turnId).stages
        if (!stages.some(item => item.kind === 'child' && (item.status === 'queued' || item.status === 'running')) && !stages.some(item => item.kind === 'synthesis')) this.insertCollaborationStage(turnId, 'synthesis', 0, 'Integrated answer', turn.prompt.slice(0, 8000), turn.engineId)
        turn.usage = aggregateStageUsage(this.collaboration(turnId).stages); this.saveTurn(turn)
        const partial = stages.some(item => item.kind === 'child' && item.required && item.status === 'failed')
        if (partial) turn.collaborationOutcome = 'partial'
        this.saveTurn(turn)
        this.saveCollaboration({ ...detail, ...(partial ? { outcome: 'partial' } : {}), phase: this.collaboration(turnId).stages.some(item => item.kind === 'synthesis') ? 'synthesizing' : 'waiting' })
      }
      return this.getTurn(turnId)
    })
  }
  private blockFailedDependencies(turnId: string) {
    const stages = this.collaboration(turnId).stages
    let changed = true
    while (changed) {
      changed = false
      for (const stage of stages.filter(item => item.kind === 'child' && item.status === 'queued')) {
        const blockedBy = (stage.dependsOn ?? []).filter(id => stages.some(item => item.taskId === id && terminalTurn(item.status) && item.status !== 'completed'))
        if (!blockedBy.length) continue
        Object.assign(stage, { status: 'failed', blockedBy, completedAt: now(), error: `Dependency failed: ${blockedBy.join(', ')}`, usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0 } })
        this.saveCollaborationStage(stage); this.db.prepare('UPDATE collaboration_stages SET usage_settled=1 WHERE id=?').run(stage.id); changed = true
      }
    }
  }
  private stopCollaboration(turn: Turn, status: 'failed' | 'cancelled' | 'interrupted', reason: string) {
    const detail = this.collaboration(turn.id)
    for (const stage of detail.stages) if (stage.status === 'queued' || stage.status === 'running') {
      if (stage.delegation?.status === 'running') {
        stage.delegation.status = 'failed'
        stage.delegation.error = reason.slice(0, 1000)
      }
      stage.status = status; stage.completedAt = now(); stage.error = reason.slice(0, 4000); this.saveCollaborationStage(stage)
    }
    turn.usage = aggregateStageUsage(this.collaboration(turn.id).stages)
    this.saveCollaboration({ ...detail, phase: status })
  }
  private failCollaborationInTransaction(turn: Turn, reason: string) {
    if (turn.status !== 'running') return
    turn.status = 'failed'; turn.error = reason.slice(0, 4000); turn.completedAt = now()
    this.stopCollaboration(turn, 'failed', turn.error); this.saveTurn(turn); this.updateSession(turn.sessionId, {})
  }
  failCollaboration(turnId: string, reason: string): Turn {
    return this.transaction(() => { const turn = this.getTurn(turnId); this.failCollaborationInTransaction(turn, reason); return this.getTurn(turnId) })
  }
  detail(id: string): SessionDetail {
    const history = this.readSessionHistory(id, { limit: 200 }, true)
    return { session: this.session(id), messages: history.messages, turns: history.turns, history: history.page }
  }
  sessionHistory(id: string, options: { before?: string; after?: string; anchor?: string; limit?: number } = {}): SessionHistoryPage {
    return this.readSessionHistory(id, options)
  }
  private readSessionHistory(id: string, options: { before?: string; after?: string; anchor?: string; limit?: number } = {}, includeRecentTurns = false): SessionHistoryPage {
    this.session(id)
    if (!options || typeof options !== 'object' || Array.isArray(options)) throw new HttpError(400, 'History options must be an object')
    const limit = options.limit === undefined ? 100 : options.limit
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) throw new HttpError(400, 'History limit must be an integer from 1 to 200')
    const cursors = (['before', 'after', 'anchor'] as const).filter(key => options[key] !== undefined)
    if (cursors.length > 1) throw new HttpError(400, 'History accepts at most one before, after or anchor cursor')
    const direction = cursors[0]
    let cursor: Row | undefined
    if (direction) {
      const value = options[direction]
      if (typeof value !== 'string' || !value.trim() || value.length > 200) throw new HttpError(400, 'History cursor must be a message id from this session')
      cursor = this.db.prepare('SELECT seq,data FROM messages WHERE session_id=? AND id=?').get(id, value)
      if (!cursor) throw new HttpError(400, 'History cursor must be a message id from this session')
    }
    let rows: Row[]
    if (direction === 'anchor') {
      const before = (count: number) => this.db.prepare('SELECT seq,data FROM messages WHERE session_id=? AND seq<? ORDER BY seq DESC LIMIT ?').all(id, Number(cursor!.seq), count).reverse()
      let older = before(Math.floor((limit - 1) / 2))
      const newer = this.db.prepare('SELECT seq,data FROM messages WHERE session_id=? AND seq>? ORDER BY seq LIMIT ?').all(id, Number(cursor!.seq), limit - older.length - 1)
      // Near either end, fill the unused context from the available side while
      // keeping the anchor and the entire page bounded by the requested limit.
      if (older.length + newer.length + 1 < limit) older = before(limit - newer.length - 1)
      rows = [...older, cursor!, ...newer]
    } else if (direction === 'after') {
      rows = this.db.prepare('SELECT seq,data FROM messages WHERE session_id=? AND seq>? ORDER BY seq LIMIT ?').all(id, Number(cursor!.seq), limit)
    } else if (direction === 'before') {
      rows = this.db.prepare('SELECT seq,data FROM messages WHERE session_id=? AND seq<? ORDER BY seq DESC LIMIT ?').all(id, Number(cursor!.seq), limit).reverse()
    } else {
      rows = this.db.prepare('SELECT seq,data FROM messages WHERE session_id=? ORDER BY seq DESC LIMIT ?').all(id, limit).reverse()
    }
    const messages = rows.map(row => parse<Message>(row)!)
    const first = rows[0], last = rows.at(-1)
    return {
      messages,
      turns: this.historyTurns(id, messages.map(message => message.turnId), includeRecentTurns),
      page: {
        oldestId: messages[0]?.id ?? null,
        newestId: messages.at(-1)?.id ?? null,
        hasOlder: first ? Boolean(this.db.prepare('SELECT 1 FROM messages WHERE session_id=? AND seq<? LIMIT 1').get(id, Number(first.seq))) : direction === 'after',
        hasNewer: last ? Boolean(this.db.prepare('SELECT 1 FROM messages WHERE session_id=? AND seq>? LIMIT 1').get(id, Number(last.seq))) : direction === 'before',
      },
    }
  }
  private historyTurns(id: string, referencedIds: string[], includeRecent = false): Turn[] {
    // Resolve the bounded reference set by turn id. The session/status index
    // keeps live controls bounded, and only the persisted blocker can release
    // the queue. UNION merges duplicate references and controls by sequence.
    const uniqueReferences = [...new Set(referencedIds)]
    const recentTurns = includeRecent ? 'UNION SELECT seq,data FROM (SELECT seq,data FROM turns WHERE session_id=? ORDER BY seq DESC LIMIT 200)' : ''
    return this.db.prepare(
      'SELECT data FROM (' +
      'SELECT t.seq,t.data FROM json_each(?) AS reference CROSS JOIN turns AS t ON t.id=reference.value WHERE t.session_id=? ' +
      'UNION SELECT seq,data FROM turns WHERE session_id=? AND status IN (\'queued\',\'running\') ' +
      'UNION SELECT t.seq,t.data FROM sessions AS s JOIN turns AS t ON t.id=s.interrupted_turn ' +
        'WHERE s.id=? AND s.blocked=1 AND t.session_id=s.id AND t.status=\'interrupted\' ' +
      recentTurns +
      ') ORDER BY seq'
    ).all(JSON.stringify(uniqueReferences), id, id, id, ...(includeRecent ? [id] : [])).map(row => withAcceptance(parse<Turn>(row)!))
  }
  messages(id: string, limit = 50): Message[] { return this.db.prepare('SELECT data FROM messages WHERE session_id=? ORDER BY seq DESC LIMIT ?').all(id, limit).reverse().map(row => parse<Message>(row)!) }
  messageForTurn(sessionId: string, turnId: string, role: Message['role']): Message | undefined {
    return parse<Message>(this.db.prepare("SELECT data FROM messages WHERE session_id=? AND json_extract(data,'$.turnId')=? AND json_extract(data,'$.role')=? ORDER BY seq DESC LIMIT 1").get(sessionId, turnId, role)) ?? undefined
  }
  getMessage(id: string): Message {
    const message = parse<Message>(this.db.prepare('SELECT data FROM messages WHERE id=?').get(id))
    if (!message) throw new HttpError(404, 'message not found')
    return message
  }
  *exportMessages(id: string): Generator<Message> {
    const last = Number((this.db.prepare('SELECT coalesce(max(seq),0) AS n FROM messages WHERE session_id=?').get(id) as Row).n)
    let cursor = 0
    while (cursor < last) {
      const rows = this.db.prepare('SELECT seq,data FROM messages WHERE session_id=? AND seq>? AND seq<=? ORDER BY seq LIMIT 50').all(id, cursor, last)
      if (!rows.length) break
      for (const row of rows) { cursor = Number(row.seq); yield parse<Message>(row)! }
    }
  }
  /** Completed records are read in sequence without the UI's 200-message window. */
  archivistSource(sessionId: string): ArchivistSource {
    const session = this.session(sessionId), workspace = this.workspace(session.workspaceId)
    if (this.db.prepare("SELECT 1 FROM turns WHERE session_id=? AND status IN ('queued','running') LIMIT 1").get(sessionId)) throw new HttpError(409, 'Session is not eligible while queued or running work exists')
    // An explicitly completed retry resolves its interrupted ancestor, even if
    // several failed retries were needed. Unrelated completed turns do not.
    const interrupted = this.db.prepare(`WITH RECURSIVE retries(root,id,status) AS (
      SELECT id,id,status FROM turns WHERE session_id=? AND status='interrupted' AND json_extract(data,'$.schedule') IS NULL
      UNION ALL SELECT r.root,t.id,t.status FROM turns t JOIN retries r ON t.retry_of=r.id WHERE t.session_id=?
    ) SELECT 1 FROM retries r WHERE r.root=r.id AND NOT EXISTS (
      SELECT 1 FROM retries done WHERE done.root=r.root AND done.status='completed'
    ) LIMIT 1`).get(sessionId, sessionId)
    if (interrupted) throw new HttpError(409, 'Session has unresolved interrupted work; complete an explicit retry before remembering it')
    const messages: Message[] = [], turnIds = new Set<string>(), records: string[] = []
    let sourceBytes = 0
    const append = (value: unknown) => {
      const record = `${JSON.stringify(value)}\n`
      sourceBytes += Buffer.byteLength(record, 'utf8')
      if (sourceBytes > ARCHIVIST_SOURCE_BYTES) throw new HttpError(413, 'Archivist source exceeds the 512 KiB limit; the complete history was not summarized')
      records.push(record)
    }
    append({ type: 'session', id: session.id, title: session.title })
    for (const row of this.db.prepare(`SELECT m.data FROM messages m JOIN turns t ON t.id=json_extract(m.data,'$.turnId')
      WHERE m.session_id=? AND t.session_id=m.session_id AND t.status='completed' AND json_extract(t.data,'$.localAction') IS NULL ORDER BY m.seq`).iterate(sessionId)) {
      const message = parse<Message>(row)!
      append({ type: 'completed-message', ...message })
      messages.push(message); turnIds.add(message.turnId)
    }
    if (!messages.length) throw new HttpError(422, 'Session has no completed messages to remember')
    const artifacts: ArchivistSource['artifacts'] = []
    for (const row of this.db.prepare("SELECT data FROM assets WHERE workspace_id=? AND json_extract(data,'$.sessionId')=? AND json_extract(data,'$.kind')='artifact' AND json_extract(data,'$.status')='available' ORDER BY id").iterate(workspace.id, sessionId)) {
      const asset = parse<Asset>(row)!, artifact = { id: asset.id, name: asset.name, path: asset.path }
      append({ type: 'session-artifact', ...artifact }); artifacts.push(artifact)
    }
    const text = records.join('')
    // Include every message's append-only boundary, so a new failed/cancelled
    // turn also fences a summary which started before that message arrived.
    const boundary = this.db.prepare('SELECT coalesce(max(seq),0) AS last,count(*) AS count FROM messages WHERE session_id=?').get(sessionId)
    const sourceSnapshot = createHash('sha256').update(sessionId).update(JSON.stringify(boundary)).update(text).digest('hex')
    return { session, workspace, messages, turnIds: [...turnIds], artifacts, text, sourceBytes, sourceSnapshot }
  }
  /** Cheap identity for reporting an over-budget source, without loading its suffix. */
  archivistSourceBoundary(sessionId: string): string {
    const session = this.session(sessionId)
    const messages = this.db.prepare('SELECT coalesce(max(seq),0) AS last,count(*) AS count FROM messages WHERE session_id=?').get(sessionId)
    const completed = this.db.prepare("SELECT coalesce(max(seq),0) AS last,count(*) AS count FROM turns WHERE session_id=? AND status='completed'").get(sessionId)
    return createHash('sha256').update(JSON.stringify({ sessionId, title: session.title, messages, completed })).digest('hex')
  }
  archivistCandidates(afterId = '', limit = 25): Session[] {
    return this.db.prepare('SELECT data FROM sessions WHERE id>? ORDER BY id LIMIT ?').all(afterId, Math.min(Math.max(limit, 1), 50)).map(row => parse<Session>(row)!)
  }
  archivistJobs(workspaceId?: string, limit = 100): ArchivistJob[] {
    const bounded = Math.min(Math.max(limit, 1), 500)
    return (workspaceId ? this.db.prepare('SELECT data FROM archivist_jobs WHERE workspace_id=? ORDER BY created_at DESC,rowid DESC LIMIT ?').all(workspaceId, bounded) : this.db.prepare('SELECT data FROM archivist_jobs ORDER BY created_at DESC,rowid DESC LIMIT ?').all(bounded)).map(row => parse<ArchivistJob>(row)!)
  }
  archivistJob(id: string): ArchivistJob { return this.one<ArchivistJob>('archivist_jobs', id) }
  archivistJobForSnapshot(sessionId: string, snapshot: string): ArchivistJob | undefined {
    return parse<ArchivistJob>(this.db.prepare('SELECT data FROM archivist_jobs WHERE session_id=? AND source_snapshot=?').get(sessionId, snapshot))
  }
  /** Claim and charge the execution's UTC day together, independently of enqueue day. */
  claimNextArchivistJob(startedAt: string, maxAutomaticJobs: number): ArchivistJob | undefined {
    return this.transaction(() => {
      const allowAutomatic = this.archivistAutomaticAttemptsOn(startedAt) < maxAutomaticJobs
      const job = parse<ArchivistJob>(this.db.prepare(`SELECT data FROM archivist_jobs WHERE status='queued'
        ${allowAutomatic ? '' : "AND json_extract(data,'$.trigger')='manual'"} ORDER BY created_at,rowid LIMIT 1`).get())
      if (!job) return undefined
      const running = this.saveArchivistJob({ ...job, status: 'running', attempts: job.attempts + 1, calls: 0, usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0 }, startedAt, completedAt: null, error: null })
      this.db.prepare('INSERT INTO archivist_attempts(job_id,attempt,trigger,started_at) VALUES(?,?,?,?)').run(running.id, running.attempts, running.trigger, startedAt)
      return running
    })
  }
  archivistAutomaticAttemptsOn(timestamp: string): number {
    const day = new Date(timestamp); day.setUTCHours(0, 0, 0, 0)
    const nextDay = new Date(day.getTime() + 86400000)
    return Number(this.db.prepare("SELECT count(*) AS n FROM archivist_attempts WHERE started_at>=? AND started_at<? AND trigger!='manual'").get(day.toISOString(), nextDay.toISOString())!.n)
  }
  archivistAutomaticJobsSince(since: string): number {
    return Number(this.db.prepare("SELECT count(*) AS n FROM archivist_jobs WHERE created_at>=? AND json_extract(data,'$.trigger')!='manual'").get(since)!.n)
  }
  createArchivistJob(source: Pick<ArchivistJob, 'workspaceId' | 'sessionId' | 'sourceSnapshot' | 'sourceMessageIds' | 'sourceTurnIds' | 'artifactIds'>, trigger: ArchivistTrigger, createdAt = now(), error: string | null = null): ArchivistJob {
    const existing = this.archivistJobForSnapshot(source.sessionId, source.sourceSnapshot)
    if (existing) return existing
    const session = this.session(source.sessionId)
    if (session.workspaceId !== source.workspaceId) throw new HttpError(400, 'Archivist source must belong to its workspace')
    const job: ArchivistJob = { ...source, id: randomUUID(), trigger, status: error ? 'failed' : 'queued', attempts: 0, calls: 0, createdAt, startedAt: null, completedAt: error ? createdAt : null, error, memoryId: null, usage: unknownUsage() }
    this.db.prepare('INSERT INTO archivist_jobs VALUES(?,?,?,?,?,?,?)').run(job.id, job.workspaceId, job.sessionId, job.sourceSnapshot, job.status, job.createdAt, JSON.stringify(job))
    return job
  }
  saveArchivistJob(job: ArchivistJob): ArchivistJob {
    const existing = this.archivistJob(job.id)
    if (job.sessionId !== existing.sessionId || job.workspaceId !== existing.workspaceId || job.sourceSnapshot !== existing.sourceSnapshot) throw new HttpError(400, 'Archivist job source cannot be changed')
    this.db.prepare('UPDATE archivist_jobs SET status=?,data=? WHERE id=?').run(job.status, JSON.stringify(job), job.id)
    return job
  }
  interruptArchivistJobs(reason: string, completedAt = now(), automaticOnly = false): ArchivistJob[] {
    return this.transaction(() => this.db.prepare(`SELECT data FROM archivist_jobs WHERE status IN ('queued','running')${automaticOnly ? " AND json_extract(data,'$.trigger')!='manual'" : ''}`).all().map(row => {
      const job = parse<ArchivistJob>(row)!
      return this.saveArchivistJob({ ...job, status: 'interrupted', completedAt, error: reason })
    }))
  }
  publishArchivistMemory(jobId: string, structured: ArchivistDocument, content: string, gitDiffSummary: string, completedAt = now()): { job: ArchivistJob; memory: Memory } {
    let published: Memory | undefined
    const result = this.transaction(() => {
      const job = this.archivistJob(jobId)
      if (job.status !== 'running') throw new HttpError(409, 'Archivist job is no longer running')
      const source = this.archivistSource(job.sessionId)
      if (source.sourceSnapshot !== job.sourceSnapshot || JSON.stringify(source.messages.map(message => message.id)) !== JSON.stringify(job.sourceMessageIds) || JSON.stringify(source.turnIds) !== JSON.stringify(job.sourceTurnIds) || JSON.stringify(source.artifacts.map(artifact => artifact.id)) !== JSON.stringify(job.artifactIds)) throw new HttpError(409, 'Archivist source snapshot changed before publication')
      let memory = parse<Memory>(this.db.prepare("SELECT data FROM memories WHERE workspace_id=? AND json_extract(data,'$.sourceSessionId')=? AND json_extract(data,'$.sourceSnapshot')=? AND json_extract(data,'$.autoGenerated')=1 LIMIT 1").get(job.workspaceId, job.sessionId, job.sourceSnapshot))
      if (!memory) {
        memory = { id: randomUUID(), workspaceId: job.workspaceId, sessionId: job.sessionId, sourceSessionId: job.sessionId, sourceMessageId: source.messages.at(-1)!.id, sourceSnapshot: job.sourceSnapshot, autoGenerated: true, title: `会话记忆 · ${source.session.title}`.slice(0, 200), content, structured, artifactsReferenced: job.artifactIds, gitDiffSummary, createdAt: completedAt }
        this.db.prepare('INSERT INTO memories VALUES(?,?,?)').run(memory.id, memory.workspaceId, JSON.stringify(memory))
        published = memory
      }
      return { memory, job: this.saveArchivistJob({ ...job, status: 'completed', memoryId: memory.id, completedAt, error: null }) }
    })
    if (published) this.event('memory.updated', published, published.sessionId)
    return result
  }
  memories(workspaceId?: string): Memory[] { return this.all<Memory>('memories').filter(m => !workspaceId || m.workspaceId === workspaceId) }
  recentMemories(workspaceId: string): Memory[] {
    return this.db.prepare('SELECT data FROM memories WHERE workspace_id=? ORDER BY rowid DESC LIMIT 500').all(workspaceId).map(row => parse<Memory>(row)!)
  }
  memoryContext(workspaceId: string): string {
    let text = ''
    for (const row of this.db.prepare('SELECT data FROM memories WHERE workspace_id=? ORDER BY rowid DESC LIMIT 50').iterate(workspaceId)) {
      const memory = parse<Memory>(row)!
      text += `${memory.title}: ${memory.content}\n\n`
      if (text.length >= 12000) break
    }
    return text.slice(0, 12000)
  }
  getMemory(id: string) { return this.one<Memory>('memories', id) }
  createMemoryOnce(sessionId: string, title: string, content: string, sourceMessageId: string | null, requestId: string): Memory {
    const digest = createHash('sha256').update(JSON.stringify([sessionId, title, content, sourceMessageId])).digest('hex')
    const key = 'memory-request:' + requestId
    return this.transaction(() => {
      const previous = this.setting<{ digest: string; id: string } | null>(key, null)
      if (previous) {
        if (previous.digest !== digest) throw new HttpError(409, '记忆请求与首次提交不一致。')
        return this.getMemory(previous.id)
      }
      const memory = this.createMemory(sessionId, title, content, sourceMessageId)
      this.setSetting(key, { digest, id: memory.id })
      return memory
    })
  }
  recordOutputFile(turnId: string, path: string) {
    const turn = this.getTurn(turnId)
    if (turn.status !== 'running' || !path || path.length > 4096 || turn.outputFiles?.includes(path) || (turn.outputFiles?.length ?? 0) >= 64) return
    turn.outputFiles = [...(turn.outputFiles ?? []), path]
    this.saveTurn(turn)
  }
  createMemory(sessionId: string, title: string, content: string, sourceMessageId: string | null): Memory {
    const session = this.session(sessionId)
    if (sourceMessageId && !this.db.prepare('SELECT 1 FROM messages WHERE id=? AND session_id=?').get(sourceMessageId, sessionId)) throw new HttpError(400, 'Source message must belong to this session')
    const m: Memory = { id: randomUUID(), workspaceId: session.workspaceId, sessionId, title, content, sourceMessageId, createdAt: now() }
    this.db.prepare('INSERT INTO memories VALUES(?,?,?)').run(m.id, m.workspaceId, JSON.stringify(m)); this.event('memory.updated', m, sessionId); return m
  }
  updateMemory(id: string, changes: { title?: string; content?: string }): Memory {
    if (!changes || typeof changes !== 'object' || Array.isArray(changes) || Object.keys(changes).some(key => key !== 'title' && key !== 'content')) throw new HttpError(400, 'Memory update contains unknown fields; only title and content may be edited')
    if (!Object.keys(changes).length) throw new HttpError(400, 'Memory update requires title or content')
    for (const [key, limit] of [['title', 200], ['content', 12000]] as const) {
      if (key in changes && (typeof changes[key] !== 'string' || !changes[key]!.trim() || changes[key]!.length > limit)) throw new HttpError(400, `${key} must contain 1–${limit} characters`)
    }
    const memory: Memory = { ...this.one<Memory>('memories', id), ...changes, updatedAt: now() }
    this.db.prepare('UPDATE memories SET data=? WHERE id=?').run(JSON.stringify(memory), id)
    this.event('memory.updated', memory, memory.sessionId); return memory
  }
  deleteMemory(id: string) {
    const memory = this.one<Memory>('memories', id)
    this.db.prepare('DELETE FROM memories WHERE id=?').run(id); this.event('memory.updated', { id, deleted: true }, memory.sessionId)
  }
  assets(workspaceId?: string): Asset[] { return this.all<Asset>('assets').filter(a => !workspaceId || a.workspaceId === workspaceId) }
  saveAsset(asset: Asset): Asset {
    this.db.prepare('INSERT INTO assets VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data').run(asset.id, asset.workspaceId, JSON.stringify(asset))
    this.event('asset.updated', asset, asset.sessionId); return asset
  }
  document(id: string) { return this.one<WorkspaceDocument>('documents', id) }
  documents(workspaceId?: string): WorkspaceDocument[] { return this.all<WorkspaceDocument>('documents').filter(document => !workspaceId || document.workspaceId === workspaceId).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)) }
  documentVersions(id: string): DocumentVersion[] {
    const document = this.document(id)
    return this.assets(document.workspaceId).filter((asset): asset is DocumentVersion => asset.documentId === id && typeof asset.version === 'number').sort((a, b) => b.version - a.version)
  }
  replayDocumentRequest(requestId: string, payloadHash: string, documentId?: string): { document: WorkspaceDocument; asset: DocumentVersion } | undefined {
    const row = this.db.prepare('SELECT payload_hash,document_id,asset_id,document_data FROM document_requests WHERE request_id=?').get(requestId) as Row | undefined
    if (!row) return undefined
    if (row.payload_hash !== payloadHash || (documentId !== undefined && row.document_id !== documentId)) throw new HttpError(409, 'Document requestId already belongs to a different save')
    const asset = this.getAsset(String(row.asset_id))
    return { document: row.document_data ? JSON.parse(String(row.document_data)) as WorkspaceDocument : this.document(String(row.document_id)), asset: asset as DocumentVersion }
  }
  createDocumentVersion(document: WorkspaceDocument, asset: Asset, requestId: string, payloadHash: string): { document: WorkspaceDocument; asset: DocumentVersion } {
    return this.transaction(() => {
      const replay = this.replayDocumentRequest(requestId, payloadHash)
      if (replay) return replay
      this.workspace(document.workspaceId)
      const session = this.session(asset.sessionId)
      if (document.currentVersion !== 1 || asset.workspaceId !== document.workspaceId || session.workspaceId !== document.workspaceId || !asset.sessionId) throw new HttpError(400, 'Invalid initial document version')
      const versioned: DocumentVersion = { ...asset, documentId: document.id, version: 1 }
      this.db.prepare('INSERT INTO documents VALUES(?,?,?)').run(document.id, document.workspaceId, JSON.stringify(document))
      this.db.prepare('INSERT INTO assets VALUES(?,?,?)').run(versioned.id, versioned.workspaceId, JSON.stringify(versioned))
      this.db.prepare('INSERT INTO document_requests VALUES(?,?,?,?,?)').run(requestId, payloadHash, document.id, versioned.id, JSON.stringify(document))
      this.event('document.updated', document, versioned.sessionId)
      this.event('asset.updated', versioned, versioned.sessionId)
      return { document, asset: versioned }
    })
  }
  saveDocumentVersion(documentId: string, baseVersion: number, asset: Asset, title: string, requestId: string, payloadHash: string): { document: WorkspaceDocument; asset: DocumentVersion } {
    return this.transaction(() => {
      const replay = this.replayDocumentRequest(requestId, payloadHash, documentId)
      if (replay) return replay
      const current = this.document(documentId)
      if (current.currentVersion !== baseVersion) throw new HttpError(409, `Document version conflict; latest version is ${current.currentVersion}`)
      const previous = this.getAsset(current.currentAssetId)
      if (previous.status !== 'available') throw new HttpError(410, 'The current document version is in trash; restore it before editing')
      const session = this.session(asset.sessionId)
      if (asset.workspaceId !== current.workspaceId || session.workspaceId !== current.workspaceId) throw new HttpError(400, 'Document version must belong to its workspace')
      const versioned: DocumentVersion = { ...asset, documentId, version: current.currentVersion + 1, previousVersionId: previous.id }
      const document: WorkspaceDocument = { ...current, title, currentVersion: versioned.version, currentAssetId: versioned.id, updatedAt: new Date().toISOString() }
      this.db.prepare('UPDATE documents SET data=? WHERE id=?').run(JSON.stringify(document), documentId)
      this.db.prepare('INSERT INTO assets VALUES(?,?,?)').run(versioned.id, versioned.workspaceId, JSON.stringify(versioned))
      this.db.prepare('INSERT INTO document_requests VALUES(?,?,?,?,?)').run(requestId, payloadHash, documentId, versioned.id, JSON.stringify(document))
      this.event('document.updated', document, versioned.sessionId)
      this.event('asset.updated', versioned, versioned.sessionId)
      return { document, asset: versioned }
    })
  }
  stats() {
    const counts: Record<string, number> = {}
    for (const row of this.db.prepare('SELECT status,count(*) AS n FROM turns GROUP BY status').all()) counts[String(row.status)] = Number(row.n)
    return { queued: counts.queued || 0, running: counts.running || 0, completed: counts.completed || 0, assetBytes: this.assets().reduce((n, a) => n + a.sizeBytes, 0) }
  }
  usageSummary(workspaceId: string, sessionId?: string, turnId?: string): UsageSummary {
    this.workspace(workspaceId)
    if (turnId && !sessionId) sessionId = this.getTurn(turnId).sessionId
    if (sessionId && this.session(sessionId).workspaceId !== workspaceId) throw new HttpError(400, 'Session must belong to the requested workspace')
    if (turnId && this.getTurn(turnId).sessionId !== sessionId) throw new HttpError(400, 'Turn must belong to the requested session')
    const bucket = (): UsageBucket => ({ inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0, knownInputTokens: 0, knownOutputTokens: 0, unknownTurns: 0, turns: 0 })
    const result: UsageSummary = { workspaceId, sessionId: sessionId ?? null, turnId: turnId ?? null, workspace: bucket(), session: sessionId ? bucket() : null, turn: turnId ? bucket() : null }
    const add = (target: UsageBucket, usage: Usage) => {
      target.turns++
      const known = (value: number | null | undefined): value is number => typeof value === 'number' && Number.isFinite(value) && value >= 0
      for (const key of ['inputTokens', 'outputTokens', 'cachedTokens', 'costUsd'] as const) target[key] = target[key] === null || !known(usage?.[key]) ? null : target[key]! + usage[key]!
      target.knownInputTokens += known(usage?.inputTokens) ? usage.inputTokens : 0
      target.knownOutputTokens += known(usage?.outputTokens) ? usage.outputTokens : 0
      if (!known(usage?.inputTokens) || !known(usage?.outputTokens)) target.unknownTurns++
    }
    for (const row of this.db.prepare('SELECT t.data FROM turns t JOIN sessions s ON s.id=t.session_id WHERE s.workspace_id=?').iterate(workspaceId)) {
      const turn = parse<Turn>(row)!
      add(result.workspace, turn.usage)
      if (result.session && turn.sessionId === sessionId) add(result.session, turn.usage)
      if (result.turn && turn.id === turnId) add(result.turn, turn.usage)
    }
    return result
  }
  sessionStates(): Record<string, SessionActivityState> {
    const states: Record<string, SessionActivityState> = {}
    for (const row of this.db.prepare("SELECT session_id, status FROM turns WHERE status IN ('running', 'queued')").all()) {
      const id = String(row.session_id)
      if (row.status === 'running') states[id] = 'running'
      else if (states[id] !== 'running') states[id] = 'queued'
    }
    for (const row of this.db.prepare('SELECT session_id, status FROM turns WHERE seq IN (SELECT max(seq) FROM turns GROUP BY session_id)').all()) {
      const id = String(row.session_id)
      if (!states[id] && (row.status === 'failed' || row.status === 'interrupted')) states[id] = 'attention'
    }
    return states
  }
  workflowRun(id: string) { return this.workflowStorage.getRun(id) }
  saveWorkflowRun(run: WorkflowRun) { this.workflowStorage.saveRun(run) }
  workflowRunByClientRequestId(id: string) { return this.workflowStorage.byClientRequestId(id) }
  workflowRunsByAttemptRequestId(id: string) { return this.workflowStorage.byAttemptRequestId(id) }
  countOpenWorkflowRuns() { return this.workflowStorage.countOpenRuns() }
  openWorkflowRuns() { return this.workflowStorage.openRuns() }
  workflowRunsForRecovery() { return this.workflowStorage.recoveryRuns() }
  workflowRunsForWorkspace(workspaceId: string) { return this.workflowStorage.workspaceRuns(workspaceId) }
  workflowGoalNoticeRuns() { return this.workflowStorage.goalNotices() }
  workflowHistory(workspaceId: string, query: WorkflowHistoryQuery = {}) { return this.workflowStorage.history(workspaceId, query) }
  workflowTemplates() { return this.workflowStorage.templates() }
  saveWorkflowTemplate(template: WorkflowTemplate) { this.workflowStorage.saveTemplate(template) }
  removeWorkflowTemplate(id: string) { this.workflowStorage.removeTemplate(id) }
  setting<T>(key: string, fallback: T): T {
    if (key === LEGACY_WORKFLOW_RUNS_KEY) return this.workflowStorage.legacyRuns() as T
    if (key === LEGACY_WORKFLOW_TEMPLATES_KEY) return this.workflowStorage.templates() as T
    const row = this.db.prepare('SELECT value FROM settings WHERE key=?').get(key)
    return row ? JSON.parse(String(row.value)) as T : fallback
  }
  setSetting(key: string, value: unknown) {
    if (key === LEGACY_WORKFLOW_RUNS_KEY) { this.workflowStorage.replaceLegacyRuns(value); return }
    if (key === LEGACY_WORKFLOW_TEMPLATES_KEY) { this.workflowStorage.replaceLegacyTemplates(value); return }
    this.db.prepare('INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(key, JSON.stringify(value))
  }
}
