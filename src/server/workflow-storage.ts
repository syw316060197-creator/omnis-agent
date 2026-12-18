import type { DatabaseSync, SQLInputValue } from 'node:sqlite'
import type { WorkflowRun, WorkflowTemplate } from '../shared/workflows.js'
import { HttpError } from './errors.js'

export const LEGACY_WORKFLOW_RUNS_KEY = 'workflows.runs.v1'
export const LEGACY_WORKFLOW_TEMPLATES_KEY = 'workflows.templates.v1'
export interface WorkflowHistoryQuery { limit?: number; cursor?: string }
export interface WorkflowHistoryPage { workflows: WorkflowRun[]; nextCursor: string | null }
interface HistoryCursor { v: 1; workspace: string; open: number; at: string; id: string }
type StoredRow = { data: string; is_open: number; created_at: string; id: string }
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
const open = (status: unknown) => status === 'queued' || status === 'running' || status === 'paused'
const parse = <T>(row: unknown): T | undefined => row ? JSON.parse(String((row as Record<string, unknown>).data)) as T : undefined

export function parseWorkflowHistoryQuery(query: URLSearchParams): WorkflowHistoryQuery {
  const rawLimit = query.get('limit')
  if (rawLimit !== null && !/^[1-9]\d*$/.test(rawLimit)) throw new HttpError(400, 'Workflow history limit must be an integer from 1 to 100')
  const limit = rawLimit === null ? undefined : Number(rawLimit)
  if (limit !== undefined && (!Number.isSafeInteger(limit) || limit > 100)) throw new HttpError(400, 'Workflow history limit must be an integer from 1 to 100')
  const cursor = query.get('cursor')
  return { ...(limit === undefined ? {} : { limit }), ...(cursor === null ? {} : { cursor }) }
}

/** Workflow records are independent SQLite rows; indexes never replace the original evidence. */
export class WorkflowStorage {
  constructor(private db: DatabaseSync) {
    this.transaction(() => {
      db.exec(`CREATE TABLE IF NOT EXISTS workflow_storage_meta(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS workflow_runs(
          id TEXT PRIMARY KEY, workspace_id TEXT NOT NULL, client_request_id TEXT, template_id TEXT NOT NULL,
          status TEXT NOT NULL, is_open INTEGER NOT NULL, needs_recovery INTEGER NOT NULL,
          created_at TEXT NOT NULL, data TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS workflow_runs_workspace_history ON workflow_runs(workspace_id,is_open DESC,created_at DESC,id DESC);
        CREATE INDEX IF NOT EXISTS workflow_runs_client_request ON workflow_runs(client_request_id);
        CREATE INDEX IF NOT EXISTS workflow_runs_open ON workflow_runs(is_open,created_at,id);
        CREATE INDEX IF NOT EXISTS workflow_runs_recovery ON workflow_runs(needs_recovery);
        CREATE INDEX IF NOT EXISTS workflow_runs_goal_notices ON workflow_runs(template_id,status,created_at,id);
        CREATE TABLE IF NOT EXISTS workflow_attempt_links(
          workflow_id TEXT NOT NULL REFERENCES workflow_runs(id) ON DELETE CASCADE, node_id TEXT NOT NULL,
          attempt_index INTEGER NOT NULL, request_id TEXT NOT NULL, turn_id TEXT,
          PRIMARY KEY(workflow_id,node_id,attempt_index));
        CREATE INDEX IF NOT EXISTS workflow_attempts_request ON workflow_attempt_links(request_id,turn_id,workflow_id);
        CREATE TABLE IF NOT EXISTS workflow_templates(id TEXT PRIMARY KEY, data TEXT NOT NULL);`)
      if (db.prepare('SELECT 1 FROM workflow_storage_meta WHERE version=2').get()) return
      this.migrate(LEGACY_WORKFLOW_RUNS_KEY, 'workflow_runs', value => this.writeRun(value))
      this.migrate(LEGACY_WORKFLOW_TEMPLATES_KEY, 'workflow_templates', value => this.writeTemplate(value))
      db.prepare('INSERT INTO workflow_storage_meta(version,applied_at) VALUES(2,?)').run(new Date().toISOString())
    })
  }

  private transaction<T>(callback: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try { const value = callback(); this.db.exec('COMMIT'); return value }
    catch (error) { this.db.exec('ROLLBACK'); throw error }
  }

  private migrate(key: string, table: string, write: (value: unknown) => void): void {
    const row = this.db.prepare('SELECT value FROM settings WHERE key=?').get(key)
    if (!row) return
    let values: unknown
    try { values = JSON.parse(String(row.value)) }
    catch { throw new HttpError(500, `Persisted ${table} setting cannot be read; migration was rolled back`) }
    if (!Array.isArray(values)) throw new HttpError(500, `Persisted ${table} setting must be an array; migration was rolled back`)
    const ids = new Set<string>()
    for (const value of values) {
      if (!object(value) || typeof value.id !== 'string' || !value.id || ids.has(value.id)) throw new HttpError(500, `Persisted ${table} contains a missing or duplicate id; migration was rolled back`)
      ids.add(value.id)
      const existing = this.db.prepare(`SELECT data FROM ${table} WHERE id=?`).get(value.id)
      if (existing && String(existing.data) !== JSON.stringify(value)) throw new HttpError(500, `Persisted ${table} conflicts with migrated history; migration was rolled back`)
      write(value)
    }
    // The source is retired only in the same transaction that commits every row and the v2 marker.
    this.db.prepare('DELETE FROM settings WHERE key=?').run(key)
  }

  private writeRun(value: unknown): void {
    if (!object(value) || typeof value.id !== 'string' || !value.id || typeof value.workspaceId !== 'string' || typeof value.status !== 'string') throw new HttpError(500, 'Persisted workflow record cannot be indexed')
    const data = JSON.stringify(value)
    const nodes = Array.isArray(value.nodes) ? value.nodes : []
    const pending = nodes.some(node => object(node) && Array.isArray(node.attempts) && node.attempts.some(attempt => object(attempt) && (attempt.status === 'queued' || attempt.status === 'running')))
    const interruptedWithSettledNodes = value.status === 'interrupted' && nodes.length > 0 && nodes.every(node => object(node) && (node.status === 'completed' || node.status === 'skipped'))
    this.db.prepare(`INSERT INTO workflow_runs(id,workspace_id,client_request_id,template_id,status,is_open,needs_recovery,created_at,data)
      VALUES(?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET workspace_id=excluded.workspace_id,client_request_id=excluded.client_request_id,
      template_id=excluded.template_id,status=excluded.status,is_open=excluded.is_open,needs_recovery=excluded.needs_recovery,
      created_at=excluded.created_at,data=excluded.data`).run(value.id, value.workspaceId,
      typeof value.clientRequestId === 'string' ? value.clientRequestId : null,
      typeof value.templateId === 'string' ? value.templateId : '', value.status, open(value.status) ? 1 : 0,
      pending || interruptedWithSettledNodes ? 1 : 0, typeof value.createdAt === 'string' ? value.createdAt : '', data)
    this.db.prepare('DELETE FROM workflow_attempt_links WHERE workflow_id=?').run(value.id)
    const insert = this.db.prepare('INSERT INTO workflow_attempt_links(workflow_id,node_id,attempt_index,request_id,turn_id) VALUES(?,?,?,?,?)')
    for (let nodeIndex = 0; nodeIndex < nodes.length; nodeIndex++) {
      const node = nodes[nodeIndex]
      if (!object(node) || !Array.isArray(node.attempts)) continue
      for (let attemptIndex = 0; attemptIndex < node.attempts.length; attemptIndex++) {
        const attempt = node.attempts[attemptIndex]
        if (!object(attempt) || typeof attempt.requestId !== 'string') continue
        insert.run(value.id, typeof node.id === 'string' ? node.id : `#${nodeIndex}`, attemptIndex, attempt.requestId, typeof attempt.turnId === 'string' ? attempt.turnId : null)
      }
    }
  }

  saveRun(run: WorkflowRun): void {
    this.transaction(() => {
      const current = this.getRun(run.id)
      if (current && Array.isArray(run.nodes) && Array.isArray(current.nodes)) {
        for (const node of run.nodes) {
          if (!object(node) || typeof node.id !== 'string' || !Array.isArray(node.attempts)) continue
          const previousNode = current.nodes.find(value => object(value) && value.id === node.id)
          if (!object(previousNode) || !Array.isArray(previousNode.attempts)) continue
          for (const attempt of node.attempts) {
            if (!object(attempt) || typeof attempt.requestId !== 'string' || typeof attempt.turnId !== 'string' || typeof attempt.engineId !== 'string') continue
            const previousAttempts = previousNode.attempts.filter((value: unknown) => object(value)
              && value.requestId === attempt.requestId && value.turnId === attempt.turnId && value.engineId === attempt.engineId)
            if (previousAttempts.length !== 1) continue
            const previousAttempt = previousAttempts[0]
            if (object(previousAttempt.routing) && !object(attempt.routing)) attempt.routing = structuredClone(previousAttempt.routing)
            if (!Array.isArray(previousAttempt.toolEvidence)) continue
            const receipts = Array.isArray(attempt.toolEvidence) ? attempt.toolEvidence : []
            const ids = new Set(receipts.filter(object).map(receipt => receipt.id).filter((id): id is string => typeof id === 'string'))
            for (const receipt of previousAttempt.toolEvidence) {
              if (!object(receipt) || typeof receipt.id !== 'string' || ids.has(receipt.id)) continue
              if (receipts.length >= 16) break
              receipts.push(structuredClone(receipt)); ids.add(receipt.id)
            }
            if (receipts.length) attempt.toolEvidence = receipts
          }
        }
      }
      this.writeRun(run)
    })
  }
  getRun(id: string): WorkflowRun | undefined { return parse<WorkflowRun>(this.db.prepare('SELECT data FROM workflow_runs WHERE id=?').get(id)) }
  byClientRequestId(id: string): WorkflowRun | undefined { return parse<WorkflowRun>(this.db.prepare('SELECT data FROM workflow_runs WHERE client_request_id=? ORDER BY rowid LIMIT 1').get(id)) }
  byAttemptRequestId(id: string): WorkflowRun[] {
    return this.db.prepare(`SELECT DISTINCT r.data FROM workflow_attempt_links a JOIN workflow_runs r ON r.id=a.workflow_id WHERE a.request_id=?`).all(id).map(row => parse<WorkflowRun>(row)!)
  }
  countOpenRuns(): number { return Number(this.db.prepare('SELECT count(*) AS n FROM workflow_runs WHERE is_open=1').get()!.n) }
  openRuns(): WorkflowRun[] { return this.db.prepare('SELECT data FROM workflow_runs WHERE is_open=1 ORDER BY created_at,id').all().map(row => parse<WorkflowRun>(row)!) }
  recoveryRuns(): WorkflowRun[] {
    return this.db.prepare('SELECT data FROM workflow_runs WHERE is_open=1 UNION SELECT data FROM workflow_runs WHERE needs_recovery=1').all().map(row => parse<WorkflowRun>(row)!)
  }
  workspaceRuns(workspaceId: string): WorkflowRun[] {
    return this.db.prepare('SELECT data FROM workflow_runs WHERE workspace_id=? ORDER BY is_open DESC,created_at DESC,id DESC').all(workspaceId).map(row => parse<WorkflowRun>(row)!)
  }
  goalNotices(): WorkflowRun[] {
    return this.db.prepare("SELECT data FROM workflow_runs WHERE template_id='builtin-goal-review' AND status IN ('paused','completed','failed','interrupted') ORDER BY created_at,id").all().map(row => parse<WorkflowRun>(row)!)
  }

  history(workspaceId: string, query: WorkflowHistoryQuery = {}): WorkflowHistoryPage {
    const limit = query.limit ?? 50
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new HttpError(400, 'Workflow history limit must be an integer from 1 to 100')
    const cursor = query.cursor === undefined ? undefined : this.cursor(query.cursor, workspaceId)
    const values: SQLInputValue[] = [workspaceId]
    let after = ''
    if (cursor) {
      after = ' AND (is_open,created_at,id)<(?,?,?)'
      values.push(cursor.open, cursor.at, cursor.id)
    }
    values.push(limit + 1)
    const rows = this.db.prepare(`SELECT id,data,is_open,created_at FROM workflow_runs WHERE workspace_id=?${after} ORDER BY is_open DESC,created_at DESC,id DESC LIMIT ?`).all(...values) as unknown as StoredRow[]
    const more = rows.length > limit
    const selected = more ? rows.slice(0, limit) : rows
    const last = selected.at(-1)
    const nextCursor = more && last ? Buffer.from(JSON.stringify({ v: 1, workspace: workspaceId, open: last.is_open, at: last.created_at, id: last.id } satisfies HistoryCursor)).toString('base64url') : null
    return { workflows: selected.map(row => parse<WorkflowRun>(row)!), nextCursor }
  }

  private cursor(value: string, workspace: string): HistoryCursor {
    try {
      if (!value || value.length > 2048 || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error()
      const decoded: unknown = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'))
      if (!object(decoded) || Object.keys(decoded).some(key => !['v', 'workspace', 'open', 'at', 'id'].includes(key)) || decoded.v !== 1 || decoded.workspace !== workspace || (decoded.open !== 0 && decoded.open !== 1) || typeof decoded.at !== 'string' || decoded.at.length > 100 || typeof decoded.id !== 'string' || !decoded.id || decoded.id.length > 200) throw new Error()
      return decoded as unknown as HistoryCursor
    } catch { throw new HttpError(400, 'Invalid workflow history cursor for this workspace') }
  }

  private writeTemplate(value: unknown): void {
    if (!object(value) || typeof value.id !== 'string' || !value.id) throw new HttpError(500, 'Persisted workflow template cannot be indexed')
    this.db.prepare('INSERT INTO workflow_templates(id,data) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data').run(value.id, JSON.stringify(value))
  }
  templates(): WorkflowTemplate[] { return this.db.prepare('SELECT data FROM workflow_templates ORDER BY rowid').all().map(row => parse<WorkflowTemplate>(row)!) }
  saveTemplate(template: WorkflowTemplate): void { this.writeTemplate(template) }
  removeTemplate(id: string): void { this.db.prepare('DELETE FROM workflow_templates WHERE id=?').run(id) }

  /** Compatibility for existing internal consumers and imported test fixtures; runtime controllers use row methods. */
  legacyRuns(): WorkflowRun[] { return this.db.prepare('SELECT data FROM workflow_runs ORDER BY rowid').all().map(row => parse<WorkflowRun>(row)!) }
  replaceLegacyRuns(values: unknown): void {
    if (!Array.isArray(values)) throw new HttpError(500, 'Persisted workflows must be an array')
    this.transaction(() => {
      this.db.exec('DELETE FROM workflow_runs')
      const seen = new Set<string>()
      for (const value of values) {
        if (object(value) && typeof value.id === 'string') {
          if (seen.has(value.id)) throw new HttpError(500, 'Persisted workflows contain a duplicate id')
          seen.add(value.id)
        }
        this.writeRun(value)
      }
    })
  }
  replaceLegacyTemplates(values: unknown): void {
    if (!Array.isArray(values)) throw new HttpError(500, 'Persisted workflow templates must be an array')
    this.transaction(() => { this.db.exec('DELETE FROM workflow_templates'); for (const value of values) this.writeTemplate(value) })
  }
}
