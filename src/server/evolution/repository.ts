import { DatabaseSync } from 'node:sqlite'
import type { Capability, CapabilityComparison, CapabilitySummary, CapabilitySwitch, CapabilityUsage, ExecutionTrace, ForgeJob, ModelProvenance, ToolInvocation } from '../../shared/evolution.js'
import { HttpError } from '../errors.js'
import { metadataTerms, searchTerms } from './search.js'

export interface TrustedEvidence { testId: string; origin: 'user' | 'trace'; digest: string; traceId?: string }
export interface StoredCapability extends Capability { validationEvidence?: TrustedEvidence[]; archivedStatus?: Capability['status']; recipeEvidence?: string }
export interface Decision { capabilityId: string; version: number; turnId: string; engineId: string; model: string; decision: 'used' | 'bypass'; reason: string | null; at: string; rootTaskId?: string; taskKind?: string; modelProvenance?: ModelProvenance }
export interface RequestRecord { binding: string; receipt: ToolInvocation; pending: boolean }
interface SearchMetadata extends CapabilitySummary { workspaceId: string; createdAt: string }
type Row = Record<string, any>
const decode = <T>(row: Row | undefined): T | undefined => row ? JSON.parse(row.data) as T : undefined
const currentSourcePredicate = `NOT EXISTS (
  WITH RECURSIVE lineage(id,parent_id,source_ids) AS (
    SELECT c.id,json_extract(c.data,'$.parentId'),coalesce(json_extract(c.data,'$.sourceIds'),'[]')
    UNION
    SELECT p.id,json_extract(p.data,'$.parentId'),coalesce(json_extract(p.data,'$.sourceIds'),'[]')
      FROM capabilities p JOIN lineage l ON p.id=l.parent_id WHERE p.workspace_id=c.workspace_id
  )
  SELECT 1 FROM lineage l JOIN json_each(l.source_ids) source JOIN source_withdrawals w
    ON w.workspace_id=c.workspace_id AND w.source_id=source.value
)`

/** This database owns evolution history only; user conversations remain in the main repository. */
export class EvolutionRepository {
  private db: DatabaseSync
  constructor(filename: string) {
    this.db = new DatabaseSync(filename)
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;
      CREATE TABLE IF NOT EXISTS traces(id TEXT PRIMARY KEY,workspace_id TEXT NOT NULL,created_at TEXT NOT NULL,data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS capabilities(id TEXT PRIMARY KEY,workspace_id TEXT NOT NULL,created_at TEXT NOT NULL,data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS capability_search(capability_id TEXT PRIMARY KEY REFERENCES capabilities(id) ON DELETE CASCADE,workspace_id TEXT NOT NULL,name TEXT NOT NULL,summary TEXT NOT NULL,kind TEXT NOT NULL,status TEXT NOT NULL,version INTEGER NOT NULL,created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS capability_search_terms(capability_id TEXT NOT NULL REFERENCES capability_search(capability_id) ON DELETE CASCADE,term TEXT NOT NULL,weight INTEGER NOT NULL,PRIMARY KEY(capability_id,term)) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS versions(capability_id TEXT NOT NULL,version INTEGER NOT NULL,data TEXT NOT NULL,PRIMARY KEY(capability_id,version));
      CREATE TABLE IF NOT EXISTS invocations(id TEXT PRIMARY KEY,request_id TEXT UNIQUE NOT NULL,capability_id TEXT NOT NULL,version INTEGER NOT NULL,created_at TEXT NOT NULL,binding TEXT NOT NULL,pending INTEGER NOT NULL,data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS decisions(capability_id TEXT NOT NULL,version INTEGER NOT NULL,turn_id TEXT NOT NULL,created_at TEXT NOT NULL,data TEXT NOT NULL,PRIMARY KEY(capability_id,version,turn_id));
      CREATE TABLE IF NOT EXISTS offers(capability_id TEXT NOT NULL,version INTEGER NOT NULL,turn_id TEXT NOT NULL,PRIMARY KEY(capability_id,version,turn_id));
      CREATE TABLE IF NOT EXISTS jobs(id TEXT PRIMARY KEY,workspace_id TEXT NOT NULL,created_at TEXT NOT NULL,status TEXT NOT NULL,data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS job_origins(job_id TEXT PRIMARY KEY REFERENCES jobs(id),origin TEXT NOT NULL CHECK(origin IN ('manual','automatic')));
      CREATE TABLE IF NOT EXISTS attempts(seq INTEGER PRIMARY KEY AUTOINCREMENT,job_id TEXT NOT NULL,started_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY,value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS usage_events(id TEXT PRIMARY KEY,capability_id TEXT NOT NULL,version INTEGER NOT NULL,created_at TEXT NOT NULL,data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS usage_events_capability ON usage_events(capability_id,version,created_at);
      CREATE TABLE IF NOT EXISTS comparisons(id TEXT PRIMARY KEY,candidate_id TEXT NOT NULL,created_at TEXT NOT NULL,data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS capability_switches(id TEXT PRIMARY KEY,created_at TEXT NOT NULL,data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS source_withdrawals(workspace_id TEXT NOT NULL,source_id TEXT NOT NULL,reason TEXT NOT NULL,PRIMARY KEY(workspace_id,source_id));
      CREATE TABLE IF NOT EXISTS rebuild_evidence(capability_id TEXT NOT NULL,digest TEXT NOT NULL,job_id TEXT NOT NULL,PRIMARY KEY(capability_id,digest));
      CREATE INDEX IF NOT EXISTS traces_workspace ON traces(workspace_id,created_at);
      CREATE INDEX IF NOT EXISTS trace_discovery ON traces(workspace_id,json_extract(data,'$.family'),created_at DESC)
        WHERE json_extract(data,'$.feedback')='accepted' AND json_extract(data,'$.status')='completed' AND json_extract(data,'$.family')<>'';
      CREATE INDEX IF NOT EXISTS capabilities_workspace ON capabilities(workspace_id,created_at);
      CREATE INDEX IF NOT EXISTS capability_search_workspace ON capability_search(workspace_id,status);
      CREATE INDEX IF NOT EXISTS capability_search_term ON capability_search_terms(term,capability_id);
      CREATE INDEX IF NOT EXISTS invocations_capability ON invocations(capability_id,version,created_at);
      CREATE INDEX IF NOT EXISTS jobs_queue ON jobs(status,created_at);`)
    this.db.exec('BEGIN IMMEDIATE')
    try {
      // Project only searchable metadata when backfilling pre-index databases.
      const missing = this.db.prepare(`SELECT c.id,c.workspace_id AS workspaceId,json_extract(c.data,'$.name') AS name,json_extract(c.data,'$.summary') AS summary,
        json_extract(c.data,'$.kind') AS kind,json_extract(c.data,'$.status') AS status,json_extract(c.data,'$.version') AS version,c.created_at AS createdAt
        FROM capabilities c LEFT JOIN capability_search s ON s.capability_id=c.id WHERE s.capability_id IS NULL`).all()
      for (const row of missing) this.indexCapability(row as unknown as SearchMetadata)
      this.db.exec('COMMIT')
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
    const at = new Date().toISOString()
    for (const job of this.jobs(undefined, 'running', 10000)) this.saveJob({ ...job, status: 'interrupted', completedAt: at, error: 'Toolsmith interrupted by daemon restart; retry explicitly.' })
    for (const row of this.db.prepare('SELECT data FROM invocations WHERE pending=1').all()) {
      const receipt = decode<ToolInvocation>(row)!
      this.finishInvocation({ ...receipt, status: 'failed', error: 'Execution interrupted by daemon restart; this request will not be replayed.' })
    }
  }
  close() { this.db.close() }
  private one<T>(table: 'traces' | 'capabilities' | 'jobs', id: string): T {
    const value = decode<T>(this.db.prepare(`SELECT data FROM ${table} WHERE id=?`).get(id))
    if (!value) throw new HttpError(404, `${table.slice(0, -1)} not found`)
    return value
  }
  private list<T>(table: 'traces' | 'capabilities', workspaceId?: string, limit = 100): T[] {
    return this.db.prepare(`SELECT data FROM ${table} ${workspaceId === undefined ? '' : 'WHERE workspace_id=?'} ORDER BY created_at DESC,rowid DESC LIMIT ?`).all(...(workspaceId === undefined ? [] : [workspaceId]), limit).map(row => decode<T>(row)!)
  }
  trace(id: string) { return this.one<ExecutionTrace>('traces', id) }
  findTrace(id: string) { return decode<ExecutionTrace>(this.db.prepare('SELECT data FROM traces WHERE id=?').get(id)) }
  traces(workspaceId?: string, limit = 100) { return this.list<ExecutionTrace>('traces', workspaceId, limit) }
  *discoveryGroups() {
    const eligible = "json_extract(data,'$.feedback')='accepted' AND json_extract(data,'$.status')='completed' AND json_extract(data,'$.family')<>''"
    const saved = this.db.prepare("SELECT value FROM settings WHERE key='discoveryCursor'").get()
    const [workspace, family] = saved ? JSON.parse(String(saved.value)) as [string, string] : ['', '']
    const families = this.db.prepare(`SELECT DISTINCT workspace_id, json_extract(data,'$.family') AS family FROM traces
      WHERE ${eligible} AND (workspace_id,json_extract(data,'$.family')) > (?,?) ORDER BY workspace_id,family LIMIT 33`).all(workspace, family)
    const traces = this.db.prepare(`SELECT data FROM traces WHERE ${eligible} AND workspace_id=? AND json_extract(data,'$.family')=?
      ORDER BY created_at DESC,rowid DESC`)
    for (const group of families.slice(0, 32)) {
      yield traces.iterate(group.workspace_id, group.family)
      this.db.prepare("INSERT OR REPLACE INTO settings VALUES('discoveryCursor',?)").run(JSON.stringify([group.workspace_id, group.family]))
    }
    if (families.length <= 32) this.db.prepare("DELETE FROM settings WHERE key='discoveryCursor'").run()
  }
  saveTrace(value: ExecutionTrace) { this.db.prepare('INSERT INTO traces VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data').run(value.id, value.workspaceId, value.startedAt, JSON.stringify(value)) }
  capability(id: string) { return this.one<StoredCapability>('capabilities', id) }
  capabilities(workspaceId?: string, limit = 100) { return this.list<StoredCapability>('capabilities', workspaceId, limit) }
  catalog(workspaceId: string) {
    return this.db.prepare(`SELECT c.data FROM capabilities c WHERE c.workspace_id=? AND json_extract(c.data,'$.status') IN ('active','melted') AND ${currentSourcePredicate} ORDER BY c.created_at DESC,c.rowid DESC LIMIT 20`).all(workspaceId).map(row => decode<StoredCapability>(row)!)
  }
  search(workspaceId: string, query: string, limit: number): CapabilitySummary[] {
    const terms = searchTerms(query)
    if (!terms.length) return []
    return this.db.prepare(`SELECT s.capability_id AS id,s.name,s.summary,s.kind,s.status,s.version,json_extract(c.data,'$.runtime') AS runtime
      FROM capability_search s JOIN capabilities c ON c.id=s.capability_id JOIN capability_search_terms t ON t.capability_id=s.capability_id
      WHERE s.workspace_id=? AND s.status IN ('active','melted') AND t.term IN (SELECT value FROM json_each(?)) AND ${currentSourcePredicate}
      GROUP BY s.capability_id ORDER BY sum(t.weight) DESC,s.created_at DESC,s.capability_id ASC LIMIT ?`).all(workspaceId, JSON.stringify(terms), limit).map(row => { if (row.runtime === null) delete row.runtime; return row }) as unknown as CapabilitySummary[]
  }
  private indexCapability(value: SearchMetadata) {
    const previous = this.db.prepare('SELECT name,summary FROM capability_search WHERE capability_id=?').get(value.id)
    this.db.prepare(`INSERT INTO capability_search VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(capability_id) DO UPDATE SET
      workspace_id=excluded.workspace_id,name=excluded.name,summary=excluded.summary,kind=excluded.kind,status=excluded.status,version=excluded.version,created_at=excluded.created_at`).run(value.id, value.workspaceId, value.name, value.summary, value.kind, value.status, value.version, value.createdAt)
    if (previous?.name === value.name && previous.summary === value.summary) return
    this.db.prepare('DELETE FROM capability_search_terms WHERE capability_id=?').run(value.id)
    const insert = this.db.prepare('INSERT INTO capability_search_terms VALUES(?,?,?)')
    for (const [term, weight] of metadataTerms(value.name, value.summary)) insert.run(value.id, term, weight)
  }
  familyRecipe(workspaceId: string, family: string) { return decode<StoredCapability>(this.db.prepare("SELECT data FROM capabilities WHERE workspace_id=? AND json_extract(data,'$.kind')='skill' AND json_extract(data,'$.family')=? AND json_extract(data,'$.status') IN ('active','draft') ORDER BY created_at DESC,rowid DESC LIMIT 1").get(workspaceId, family)) }
  hasParentTool(workspaceId: string, parentId: string) { return Boolean(this.db.prepare("SELECT 1 FROM capabilities WHERE workspace_id=? AND json_extract(data,'$.kind')='tool' AND json_extract(data,'$.parentId')=? AND json_extract(data,'$.status')!='archived' LIMIT 1").get(workspaceId, parentId)) }
  dependentCapabilities(traceId: string) { return this.db.prepare("SELECT c.data FROM capabilities c WHERE EXISTS(SELECT 1 FROM json_each(c.data,'$.validationEvidence') e WHERE json_extract(e.value,'$.traceId')=?) OR (json_extract(c.data,'$.recipeEvidence') IS NOT NULL AND EXISTS(SELECT 1 FROM json_each(c.data,'$.traceIds') ids WHERE ids.value=?))").all(traceId, traceId).map(row => decode<StoredCapability>(row)!) }
  saveCapability(value: StoredCapability) { this.saveCapabilities([value]) }
  saveTransition(from: StoredCapability, to: StoredCapability, event: CapabilitySwitch) {
    this.saveCapabilities([from, to], event)
  }
  private saveCapabilities(values: StoredCapability[], event?: CapabilitySwitch) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      for (const value of values) {
        this.db.prepare('INSERT INTO capabilities VALUES(?,?,?,?) ON CONFLICT(id) DO UPDATE SET data=excluded.data').run(value.id, value.workspaceId, value.createdAt, JSON.stringify(value))
        this.db.prepare('INSERT INTO versions VALUES(?,?,?) ON CONFLICT(capability_id,version) DO UPDATE SET data=excluded.data').run(value.id, value.version, JSON.stringify(value))
        this.indexCapability(value)
      }
      if (event) this.db.prepare('INSERT INTO capability_switches VALUES(?,?,?)').run(event.id, event.at, JSON.stringify(event))
      this.db.exec('COMMIT')
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
  }
  history(id: string) { return this.db.prepare('SELECT data FROM versions WHERE capability_id=? ORDER BY version DESC').all(id).map(row => decode<StoredCapability>(row)!) }
  request(requestId: string): RequestRecord | undefined {
    const row = this.db.prepare('SELECT data,binding,pending FROM invocations WHERE request_id=?').get(requestId)
    return row ? { binding: String(row.binding), receipt: decode<ToolInvocation>(row)!, pending: Boolean(row.pending) } : undefined
  }
  beginInvocation(receipt: ToolInvocation, binding: string) { this.db.prepare('INSERT INTO invocations VALUES(?,?,?,?,?,?,1,?)').run(receipt.id, receipt.clientRequestId, receipt.capabilityId, receipt.version, receipt.createdAt, binding, JSON.stringify(receipt)) }
  finishInvocation(receipt: ToolInvocation) { this.db.prepare('UPDATE invocations SET data=?,pending=0 WHERE id=?').run(JSON.stringify(receipt), receipt.id) }
  discardUnstartedInvocation(id: string) { this.db.prepare('DELETE FROM invocations WHERE id=? AND pending=1').run(id) }
  invocation(id: string) {
    const result = decode<ToolInvocation>(this.db.prepare('SELECT data FROM invocations WHERE id=? AND pending=0').get(id))
    if (!result) throw new HttpError(404, 'Invocation not found or still running')
    return result
  }
  invocations(capabilityId: string, limit = 50, version?: number, since?: string) {
    return this.db.prepare(`SELECT data FROM invocations WHERE capability_id=? AND pending=0 ${version === undefined ? '' : 'AND version=?'} ${since ? 'AND created_at>=?' : ''} ORDER BY created_at DESC,rowid DESC LIMIT ?`).all(capabilityId, ...(version === undefined ? [] : [version]), ...(since ? [since] : []), limit).map(row => decode<ToolInvocation>(row)!)
  }
  linkedInvocations(turnId: string) { return this.db.prepare("SELECT data FROM invocations WHERE pending=0 AND json_extract(data,'$.turnId')=?").all(turnId).map(row => decode<ToolInvocation>(row)!) }
  observations(capabilityId: string, version: number, since: string) { return this.invocations(capabilityId, -1, version, since) }
  offer(capabilityId: string, version: number, turnId: string) { this.db.prepare('INSERT OR IGNORE INTO offers VALUES(?,?,?)').run(capabilityId, version, turnId) }
  offered(capabilityId: string, version: number, turnId: string) { return Boolean(this.db.prepare('SELECT 1 FROM offers WHERE capability_id=? AND version=? AND turn_id=?').get(capabilityId, version, turnId)) }
  decision(value: Decision) {
    const previous = decode<Decision>(this.db.prepare('SELECT data FROM decisions WHERE capability_id=? AND version=? AND turn_id=?').get(value.capabilityId, value.version, value.turnId))
    if (previous?.decision === 'used' || (previous?.decision === 'bypass' && value.decision === 'bypass')) return
    this.db.prepare('INSERT INTO decisions VALUES(?,?,?,?,?) ON CONFLICT(capability_id,version,turn_id) DO UPDATE SET data=excluded.data').run(value.capabilityId, value.version, value.turnId, value.at, JSON.stringify(value))
  }
  decisions(capabilityId: string, version: number, since: string) { return this.db.prepare('SELECT data FROM decisions WHERE capability_id=? AND version=? AND created_at>=? ORDER BY created_at DESC,rowid DESC').all(capabilityId, version, since).map(row => decode<Decision>(row)!) }
  turnDecisions(turnId: string) { return this.db.prepare('SELECT data FROM decisions WHERE turn_id=?').all(turnId).map(row => decode<Decision>(row)!) }
  // Use the current version's read events. Legacy lastUsedAt values can mean either a read or an adoption.
  recentRecipeReads(workspaceId: string) {
    return this.db.prepare(`SELECT s.capability_id AS capabilityId, s.name, MAX(u.created_at) AS lastUsedAt
      FROM capability_search s JOIN usage_events u ON u.capability_id=s.capability_id AND u.version=s.version
      WHERE s.workspace_id=? AND s.kind='skill' AND json_extract(u.data,'$.kind')='read'
      GROUP BY s.capability_id ORDER BY lastUsedAt DESC, s.capability_id LIMIT 100`).all(workspaceId)
      .map(row => ({ capabilityId: String(row.capabilityId), name: String(row.name), lastUsedAt: String(row.lastUsedAt) }))
  }
  saveUsage(value: CapabilityUsage) { this.db.prepare('INSERT OR IGNORE INTO usage_events VALUES(?,?,?,?,?)').run(value.id, value.capabilityId, value.version, value.at, JSON.stringify(value)) }
  usage(capabilityId: string, version: number, since: string) { return this.db.prepare('SELECT data FROM usage_events WHERE capability_id=? AND version=? AND created_at>=? ORDER BY created_at DESC,rowid DESC').all(capabilityId, version, since).map(row => decode<CapabilityUsage>(row)!) }
  usageEvents(capabilityId: string, limit = 100) { return this.db.prepare('SELECT data FROM usage_events WHERE capability_id=? ORDER BY created_at DESC,rowid DESC LIMIT ?').all(capabilityId, limit).map(row => decode<CapabilityUsage>(row)!) }
  usageEvent(id: string) { return decode<CapabilityUsage>(this.db.prepare('SELECT data FROM usage_events WHERE id=?').get(id)) }
  updateUsageEvent(value: CapabilityUsage) { this.db.prepare('UPDATE usage_events SET data=? WHERE id=?').run(JSON.stringify(value), value.id) }
  saveComparison(value: CapabilityComparison) { this.db.prepare('INSERT INTO comparisons VALUES(?,?,?,?)').run(value.id, value.candidateId, value.at, JSON.stringify(value)) }
  comparisons(id: string) { return this.db.prepare("SELECT data FROM comparisons WHERE candidate_id=? OR json_extract(data,'$.baselineId')=? ORDER BY created_at DESC,rowid DESC LIMIT 50").all(id, id).map(row => decode<CapabilityComparison>(row)!) }
  comparison(id: string) { const value = decode<CapabilityComparison>(this.db.prepare('SELECT data FROM comparisons WHERE id=?').get(id)); if (!value) throw new HttpError(404, 'Comparison not found'); return value }
  switches(id: string) { return this.db.prepare("SELECT data FROM capability_switches WHERE json_extract(data,'$.fromId')=? OR json_extract(data,'$.toId')=? ORDER BY created_at DESC,rowid DESC LIMIT 50").all(id, id).map(row => decode<CapabilitySwitch>(row)!) }
  withdrawn(workspaceId: string, sourceId: string) { return Boolean(this.db.prepare('SELECT 1 FROM source_withdrawals WHERE workspace_id=? AND source_id=?').get(workspaceId, sourceId)) }
  withdrawSource(workspaceId: string, sourceId: string, reason: string) { this.db.prepare('INSERT INTO source_withdrawals VALUES(?,?,?) ON CONFLICT(workspace_id,source_id) DO UPDATE SET reason=excluded.reason').run(workspaceId, sourceId, reason) }
  sourceDependents(workspaceId: string, sourceIds: string[]) { return this.db.prepare("SELECT data FROM capabilities WHERE workspace_id=? AND EXISTS(SELECT 1 FROM json_each(capabilities.data,'$.sourceIds') WHERE value IN (SELECT value FROM json_each(?)))").all(workspaceId, JSON.stringify(sourceIds)).map(row => decode<StoredCapability>(row)!) }
  rebuildJob(id: string, fingerprint: string) { const row = this.db.prepare('SELECT job_id FROM rebuild_evidence WHERE capability_id=? AND digest=?').get(id, fingerprint); return row ? this.job(String(row.job_id)) : undefined }
  saveRebuild(id: string, fingerprint: string, jobId: string) { this.db.prepare('INSERT INTO rebuild_evidence VALUES(?,?,?)').run(id, fingerprint, jobId) }
  settings<T>(fallback: T): T { const row = this.db.prepare("SELECT value FROM settings WHERE key='evolution'").get(); return row ? JSON.parse(String(row.value)) : fallback }
  saveSettings(value: unknown) { this.db.prepare("INSERT INTO settings VALUES('evolution',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(value)) }
  job(id: string) { return this.one<ForgeJob>('jobs', id) }
  jobs(workspaceId?: string, status?: ForgeJob['status'], limit = 100) {
    const conditions = [workspaceId === undefined ? '' : 'workspace_id=?', status ? 'status=?' : ''].filter(Boolean)
    return this.db.prepare(`SELECT data FROM jobs ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''} ORDER BY created_at ${status === 'queued' ? 'ASC' : 'DESC'},rowid ${status === 'queued' ? 'ASC' : 'DESC'} LIMIT ?`).all(...(workspaceId === undefined ? [] : [workspaceId]), ...(status ? [status] : []), limit).map(row => decode<ForgeJob>(row)!)
  }
  saveJob(value: ForgeJob) { this.db.prepare('INSERT INTO jobs VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,data=excluded.data').run(value.id, value.workspaceId, value.createdAt, value.status, JSON.stringify(value)) }
  saveOriginJob(value: ForgeJob, origin: 'manual' | 'automatic') {
    this.db.exec('BEGIN IMMEDIATE')
    try { this.saveJob(value); this.db.prepare('INSERT INTO job_origins VALUES(?,?) ON CONFLICT(job_id) DO UPDATE SET origin=excluded.origin').run(value.id, origin); this.db.exec('COMMIT') }
    catch (error) { this.db.exec('ROLLBACK'); throw error }
  }
  queuedCount() { return Number(this.db.prepare("SELECT count(*) AS n FROM jobs WHERE status='queued'").get()?.n ?? 0) }
  queuedAutomatic() { return this.db.prepare("SELECT j.data FROM jobs j JOIN job_origins o ON o.job_id=j.id WHERE j.status='queued' AND o.origin='automatic'").all().map(row => decode<ForgeJob>(row)!) }
  automaticJob(id: string) { return this.db.prepare("SELECT origin FROM job_origins WHERE job_id=?").get(id)?.origin === 'automatic' }
  nextQueued(autoForge: boolean) { return decode<ForgeJob>(this.db.prepare("SELECT j.data FROM jobs j LEFT JOIN job_origins o ON o.job_id=j.id WHERE j.status='queued' AND (?=1 OR coalesce(o.origin,'manual')='manual') ORDER BY j.created_at ASC,j.rowid ASC LIMIT 1").get(autoForge ? 1 : 0)) }
  attempts(day: string) { const nextDay = new Date(Date.parse(`${day}T00:00:00.000Z`) + 86400000).toISOString(); return Number(this.db.prepare('SELECT count(*) AS n FROM attempts WHERE started_at>=? AND started_at<?').get(`${day}T00:00:00.000Z`, nextDay)?.n ?? 0) }
  beginAttempt(value: ForgeJob) {
    this.db.exec('BEGIN IMMEDIATE')
    try { this.saveJob(value); this.db.prepare('INSERT INTO attempts(job_id,started_at) VALUES(?,?)').run(value.id, value.startedAt!); this.db.exec('COMMIT') } catch (error) { this.db.exec('ROLLBACK'); throw error }
  }
  represented(workspaceId: string, kind: string, parentId: string | null, traceIds: string[]) {
    return Boolean(this.db.prepare(`SELECT 1 FROM jobs WHERE workspace_id=? AND json_extract(data,'$.kind')=? AND json_extract(data,'$.parentId') IS ?
      AND json_array_length(data,'$.traceIds')=? AND NOT EXISTS(SELECT 1 FROM json_each(jobs.data,'$.traceIds') WHERE value NOT IN (SELECT value FROM json_each(?))) LIMIT 1`).get(workspaceId, kind, parentId, traceIds.length, JSON.stringify(traceIds)))
  }
}
