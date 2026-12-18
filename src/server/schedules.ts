import { createHash, randomUUID } from 'node:crypto'
import { SCHEDULE_HISTORY_LIMIT } from '../shared/schedules.js'
import type { Schedule, ScheduleRun, ScheduleAttempt, ScheduleCalendar, ScheduleDependency, ScheduleEvent } from '../shared/schedules.js'
import type { Turn } from '../shared/types.js'
import { calendarPartsAt, nextCalendarOccurrence } from '../shared/schedule-calendar.js'
import type { EngineAdapter } from './engines.js'
import type { Repository } from './repository.js'
import { HttpError } from './errors.js'
import { assertEngineTask } from './engine-policy.js'

const KEY = 'schedules.v1'
const TICK_MS = 500
const OFFLINE_REASON = '主机在计划时间离线；已跳过，不会自动补跑，可单独补一次。'
const LEGACY_REASON = '旧本地诊断计划已停用，历史保留。请另建普通提醒或核对费用后创建模型计划。'
const CONSENT_REASON = '计划缺少当前内容的模型费用授权，已暂停。请核对目标、任务、资料和执行频率后重新确认费用。'
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
function executionScope(item: Partial<Schedule>): string {
  return JSON.stringify([item.taskKind, item.sessionId, item.engineId, item.prompt, item.startAt, item.mode, item.intervalMinutes ?? null, item.maxRuns, item.calendar ?? null, item.timeZone ?? 'UTC', item.dependencies ?? [], item.modelPolicy ?? 'follow-engine', item.materialPolicy ?? 'snapshot', item.delivery ?? 'answer'])
}
function scopeFingerprint(item: Schedule): string { return createHash('sha256').update(executionScope(item)).digest('hex') }
function reviewToken(item: Schedule): string { return createHash('sha256').update(JSON.stringify([item.id, scopeFingerprint(item), item.costAcknowledged === true, item.pauseRevision ?? 0])).digest('hex') }
function text(value: unknown, name: string, maximum: number, empty = false): string {
  if (typeof value !== 'string' || (!empty && !value.trim()) || value.length > maximum || value.includes(String.fromCharCode(0))) throw new HttpError(400, name + '格式无效')
  return value.trim()
}
function date(value: unknown, name: string): string {
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) throw new HttpError(400, name + ' 必须是 ISO UTC 时间')
  return value
}
function integer(value: unknown, name: string, min: number, max: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) throw new HttpError(400, name + ' 必须是 ' + min + '–' + max + ' 的整数')
  return value
}
function zone(value: unknown): string {
  const candidate = text(value, '时区', 100)
  try { new Intl.DateTimeFormat('en', { timeZone: candidate }).format() } catch { throw new HttpError(400, '时区无效，请使用地区时区名称') }
  return candidate
}

export interface ScheduleOptions {
  onEvent?(event: ScheduleEvent): void
  /** Return a visible reason when a pinned capability or its authorization is no longer valid. */
  validateDependencies?(schedule: Schedule): string | null
}

export class Schedules {
  private timer: ReturnType<typeof setInterval> | undefined
  private closed = false
  private tickBusy = false
  constructor(private db: Repository, private engines: Map<string, EngineAdapter>, private notify: () => void, private options: ScheduleOptions = {}) {}

  private persisted(): Schedule[] {
    const value = this.db.setting<unknown>(KEY, [])
    if (!Array.isArray(value)) throw new HttpError(500, '已保存的定时任务数据无法读取')
    let changed = false
    for (const item of value as Schedule[]) {
      if (item.taskKind === 'diagnostic' && (item.enabled || item.pausedReason !== LEGACY_REASON)) {
        item.enabled = false; item.pausedReason = LEGACY_REASON; item.updatedAt = new Date().toISOString(); changed = true
      } else if (item.taskKind === 'analysis' && item.costAcknowledged !== true && (item.enabled || item.pausedReason !== CONSENT_REASON)) {
        item.enabled = false; item.pausedReason = CONSENT_REASON; item.updatedAt = new Date().toISOString(); changed = true
      }
    }
    if (changed) this.save(value as Schedule[])
    return value as Schedule[]
  }
  private history(item: Schedule): ScheduleRun[] {
    return structuredClone((Array.isArray(item.history) ? item.history : item.lastRun ? [item.lastRun] : []).slice(-SCHEDULE_HISTORY_LIMIT))
  }
  private record(item: Schedule, runs: ScheduleRun[]) {
    const existing = this.history(item), known = new Set(existing.map(run => run.scheduledFor))
    item.history = [...existing, ...runs.filter(run => !known.has(run.scheduledFor))].slice(-SCHEDULE_HISTORY_LIMIT)
    item.lastRun = item.history.at(-1) ?? null
  }
  private save(values: Schedule[]) { this.db.setSetting(KEY, values) }
  private event(type: ScheduleEvent['type'], item: Schedule, scheduledFor: string, message: string, makeUp = false) {
    try { this.options.onEvent?.({ type, payload: { scheduleId: item.id, occurrenceId: this.occurrenceId(item, scheduledFor) + (makeUp ? ':make-up' : ''), title: item.title, message, sessionId: item.sessionId, scheduledFor }, ...(item.sessionId ? { sessionId: item.sessionId } : {}) }) }
    catch { /* Event consumers cannot replay or roll back persisted occurrences. */ }
  }
  private occurrenceId(item: Schedule, scheduledFor: string) { return 'schedule:' + item.id + ':' + scheduledFor }
  private reviewed(item: Schedule): Schedule { return structuredClone({ ...item, history: this.history(item), reviewToken: reviewToken(item) }) }
  list(): Schedule[] {
    const all = this.persisted(); let changed = false
    for (const item of all) if (this.updateAttempts(item)) { item.updatedAt = new Date().toISOString(); changed = true }
    if (changed) this.save(all)
    return all.sort((a, b) => (a.nextRunAt ?? '').localeCompare(b.nextRunAt ?? '') || a.createdAt.localeCompare(b.createdAt)).map(item => this.reviewed(item))
  }
  start(): void {
    if (this.closed || this.timer) return
    this.skipOfflineBacklog(Date.now())
    this.timer = setInterval(() => { void this.runDue() }, TICK_MS); this.timer.unref?.()
    void this.runDue()
  }
  close(): void { this.closed = true; if (this.timer) clearInterval(this.timer); this.timer = undefined }

  private fields(input: Record<string, unknown>, previous?: Schedule) {
    const allowed = new Set(['title', 'sessionId', 'engineId', 'taskKind', 'prompt', 'startAt', 'mode', 'intervalMinutes', 'maxRuns', 'enabled', 'calendar', 'timeZone', 'dependencies', 'costAcknowledged', 'modelPolicy', 'materialPolicy', 'clientRequestId', 'delivery'])
    if (Object.keys(input).some(key => !allowed.has(key))) throw new HttpError(400, '任务包含不支持的字段')
    const get = (key: keyof Schedule, fallback: unknown): unknown => input[key] !== undefined ? input[key] : previous && previous[key] !== undefined ? previous[key] : fallback
    const taskKind = get('taskKind', 'reminder')
    if (taskKind !== 'reminder' && taskKind !== 'analysis' && !(previous?.taskKind === 'diagnostic' && taskKind === 'diagnostic')) throw new HttpError(400, '只支持普通提醒与只读模型分析；本地诊断已停用')
    const sessionId = text(get('sessionId', ''), '目标对话', 100, taskKind === 'reminder' || taskKind === 'diagnostic')
    const engineId = taskKind === 'reminder' ? '' : text(get('engineId', ''), '固定引擎', 100, taskKind === 'diagnostic')
    const startAt = date(get('startAt', ''), 'startAt')
    const mode = get('mode', 'once')
    if (mode !== 'once' && mode !== 'repeat') throw new HttpError(400, '执行方式必须是 once 或 repeat')
    const rawCalendar = get('calendar', null)
    let calendar: ScheduleCalendar | null = null
    if (rawCalendar !== null) {
      if (!object(rawCalendar) || (rawCalendar.frequency !== 'daily' && rawCalendar.frequency !== 'weekly') || typeof rawCalendar.localTime !== 'string' || !/^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/.test(rawCalendar.localTime)) throw new HttpError(400, '日历重复时间无效')
      calendar = { frequency: rawCalendar.frequency, timeZone: zone(rawCalendar.timeZone), localTime: rawCalendar.localTime, ...(rawCalendar.frequency === 'weekly' ? { weekday: integer(rawCalendar.weekday, '星期', 0, 6) } : {}) }
      if (mode !== 'repeat') throw new HttpError(400, '日历重复仅用于重复计划')
      const local = calendarPartsAt(new Date(startAt), calendar.timeZone)
      const clock = String(local.hour).padStart(2, '0') + ':' + String(local.minute).padStart(2, '0')
      if (clock !== calendar.localTime || calendar.frequency === 'weekly' && local.weekday !== calendar.weekday) throw new HttpError(400, '首次时间与日历重复的当地钟点或星期不一致')
    }
    const timeZone = calendar?.timeZone ?? zone(get('timeZone', 'UTC'))
    const intervalMinutes = mode === 'repeat' && !calendar ? integer(get('intervalMinutes', 60), 'intervalMinutes', 1, 525600) : null
    const rawMax = get('maxRuns', mode === 'once' ? 1 : null)
    const maxRuns = rawMax === null && mode === 'repeat' ? null : integer(rawMax, 'maxRuns', 1, 100)
    if (mode === 'once' && maxRuns !== 1) throw new HttpError(400, '单次任务的 maxRuns 必须为 1')
    const rawDependencies = get('dependencies', [])
    if (!Array.isArray(rawDependencies) || rawDependencies.length > 50) throw new HttpError(400, '依赖列表无效')
    const dependencies: ScheduleDependency[] = rawDependencies.map(dependency => {
      if (!object(dependency) || (dependency.kind !== 'asset' && dependency.kind !== 'capability')) throw new HttpError(400, '计划依赖类型无效')
      return { kind: dependency.kind, id: text(dependency.id, '依赖编号', 200), version: text(dependency.version, '依赖版本', 200) }
    })
    const costAcknowledged = get('costAcknowledged', false)
    if (typeof costAcknowledged !== 'boolean') throw new HttpError(400, '费用确认必须是布尔值')
    const modelPolicy = get('modelPolicy', 'follow-engine')
    if (modelPolicy !== 'follow-engine') throw new HttpError(400, '当前仅支持明确跟随固定引擎的模型配置')
    if (get('materialPolicy', 'snapshot') !== 'snapshot') throw new HttpError(400, '当前只支持已保存的资料快照')
    const delivery = get('delivery', 'answer')
    if (delivery !== 'answer' && delivery !== 'document') throw new HttpError(400, '交付位置无效')
    if (input.enabled !== undefined && typeof input.enabled !== 'boolean') throw new HttpError(400, 'enabled 必须是布尔值')
    const clientRequestId = input.clientRequestId === undefined ? previous?.clientRequestId : text(input.clientRequestId, '请求编号', 200)
    const resetTime = !previous || input.startAt !== undefined || input.calendar !== undefined || input.mode !== undefined || input.intervalMinutes !== undefined
    const fields = { title: text(get('title', ''), '任务名称', 120), sessionId, engineId, taskKind, prompt: text(get('prompt', ''), '任务内容', 16000), startAt, mode, intervalMinutes, maxRuns, calendar, timeZone, dependencies, costAcknowledged, modelPolicy, materialPolicy: 'snapshot' as const, delivery, ...(clientRequestId ? { clientRequestId } : {}), nextRunAt: resetTime ? startAt : previous.nextRunAt } as const
    if (previous && taskKind === 'analysis' && input.costAcknowledged !== true && executionScope(fields) !== executionScope(previous)) return { ...fields, costAcknowledged: false }
    return fields
  }
  private dependencyIssue(item: Schedule, singleUseCostAcknowledged = false): string | null {
    if (item.taskKind === 'diagnostic') return LEGACY_REASON
    if (item.taskKind === 'reminder') return null
    try {
      const session = this.db.session(item.sessionId)
      if (session.archived) return '目标对话已归档，计划已暂停。请恢复对话后核对并重新启用。'
      this.db.workspace(session.workspaceId)
      const engine = this.engines.get(item.engineId)
      if (!engine?.descriptor.ready) return '固定引擎不存在或当前不可用，计划已暂停；请恢复连接后重新启用。不会自动切换引擎。'
      assertEngineTask(engine.descriptor, 'analysis')
      if (item.costAcknowledged !== true && !singleUseCostAcknowledged) return CONSENT_REASON
      for (const dependency of item.dependencies ?? []) {
        if (dependency.kind === 'asset') {
          const asset = this.db.getAsset(dependency.id)
          if (asset.workspaceId !== session.workspaceId || asset.status !== 'available' || String(asset.version ?? asset.createdAt) !== dependency.version) return '获准资料已变化、撤回或移入回收站。计划已暂停，请核对资料版本后重新启用。'
        } else if (!this.options.validateDependencies) return '无法核实固定能力版本及授权，计划已暂停。请检查依赖后重新启用。'
      }
      return this.options.validateDependencies?.(item) ?? null
    } catch (error) { return '计划依赖不可用，已暂停。' + (error instanceof Error ? error.message.slice(0, 300) : '请核对目标对话、资料和引擎。') }
  }
  private validateExecution(item: Schedule, singleUseCostAcknowledged = false): void { const issue = this.dependencyIssue(item, singleUseCostAcknowledged); if (issue) throw new HttpError(422, issue) }
  create(body: Record<string, unknown>): Schedule {
    if (!object(body)) throw new HttpError(400, '任务内容必须是对象')
    const fields = this.fields(body), now = new Date().toISOString()
    const { nextRunAt: _nextRunAt, ...request } = fields
    const fingerprint = createHash('sha256').update(JSON.stringify({ ...request, enabled: body.enabled === true })).digest('hex')
    const all = this.persisted(), existing = fields.clientRequestId ? all.find(item => item.clientRequestId === fields.clientRequestId) : undefined
    if (existing) {
      if (existing.requestFingerprint !== fingerprint) throw new HttpError(409, '重复请求编号对应了不同的计划内容')
      return this.reviewed(existing)
    }
    const item: Schedule = { ...fields, id: randomUUID(), enabled: body.enabled === true, runCount: 0, createdAt: now, updatedAt: now, lastRun: null, history: [], pausedReason: null, requestFingerprint: fingerprint }
    if (item.enabled) this.validateExecution(item)
    else if (item.taskKind === 'analysis' && item.costAcknowledged !== true) item.pausedReason = CONSENT_REASON
    all.push(item); this.save(all)
    this.event('schedule.updated', item, item.startAt, item.enabled ? '计划已启用' : '计划已保存为暂停状态')
    return this.reviewed(item)
  }
  update(id: string, body: Record<string, unknown>): Schedule {
    if (!object(body) || !Object.keys(body).length) throw new HttpError(400, '必须提供要更新的内容')
    const all = this.persisted(), index = all.findIndex(item => item.id === id)
    if (index < 0) throw new HttpError(404, '定时任务不存在')
    const previous = all[index]!, fields = this.fields(body, previous)
    if (previous.taskKind === 'diagnostic' && (body.enabled === true || fields.taskKind !== 'diagnostic')) throw new HttpError(422, LEGACY_REASON)
    const enabled = body.enabled === undefined ? previous.enabled : body.enabled === true
    const item: Schedule = { ...previous, ...fields, enabled: enabled && (fields.maxRuns === null || previous.runCount < fields.maxRuns), history: this.history(previous), updatedAt: new Date().toISOString(), pauseRevision: (previous.pauseRevision ?? 0) + (body.enabled === false ? 1 : 0) }
    if (item.enabled) { this.validateExecution(item); item.pausedReason = null }
    all[index] = item; this.save(all)
    if (enabled && !previous.enabled) this.skipOfflineBacklog(Date.now())
    const saved = this.persisted().find(value => value.id === id)!
    this.event('schedule.updated', saved, saved.nextRunAt ?? saved.startAt, saved.enabled ? '计划已启用' : '计划已暂停；已经提交的工作仍需在对话中单独取消。')
    return this.reviewed(saved)
  }
  remove(id: string): void {
    const all = this.persisted(), item = all.find(value => value.id === id)
    if (!item) throw new HttpError(404, '定时任务不存在')
    this.save(all.filter(value => value.id !== id)); this.event('schedule.updated', item, item.nextRunAt ?? item.startAt, '计划已移除；已经提交的工作仍需在对话中单独取消。')
  }
  private next(item: Schedule, at: string): string | null {
    if (item.mode === 'once') return null
    if (item.calendar) return nextCalendarOccurrence(item.calendar, at)
    return new Date(Date.parse(at) + item.intervalMinutes! * 60000).toISOString()
  }
  private remaining(item: Schedule): number { return item.maxRuns === null ? Infinity : Math.max(0, item.maxRuns - item.runCount) }
  private advance(item: Schedule, count: number, last: string, next: string | null, now: number) {
    item.runCount += count; item.consumedThrough = last; item.nextRunAt = this.remaining(item) > 0 ? next : null
    if (!item.nextRunAt) item.enabled = false
    item.updatedAt = new Date(now).toISOString()
  }
  private skipMissed(item: Schedule, now: number) {
    if (!item.nextRunAt) return
    const runs: ScheduleRun[] = [], remaining = this.remaining(item), attemptedAt = new Date(now).toISOString()
    let at: string | null = item.nextRunAt, count = 0, last = at
    if (item.mode === 'repeat' && !item.calendar) {
      const interval = item.intervalMinutes! * 60000
      count = Math.min(remaining, Math.floor((now - Date.parse(at)) / interval) + 1)
      if (count <= 0) return
      for (let index = Math.max(0, count - SCHEDULE_HISTORY_LIMIT); index < count; index++) {
        const scheduledFor = new Date(Date.parse(at) + index * interval).toISOString()
        runs.push({ scheduledFor, occurrenceId: this.occurrenceId(item, scheduledFor), attemptedAt, turnId: null, status: 'skipped', error: OFFLINE_REASON })
      }
      last = new Date(Date.parse(at) + (count - 1) * interval).toISOString(); at = new Date(Date.parse(at) + count * interval).toISOString()
    } else {
      while (at && Date.parse(at) <= now && count < remaining) {
        runs.push({ scheduledFor: at, occurrenceId: this.occurrenceId(item, at), attemptedAt, turnId: null, status: 'skipped', error: OFFLINE_REASON })
        if (runs.length > SCHEDULE_HISTORY_LIMIT) runs.shift()
        last = at; at = this.next(item, at); count++
      }
    }
    if (count) { this.record(item, runs); this.advance(item, count, last, at, now) }
  }
  private skipOfflineBacklog(now: number) {
    const all = this.persisted(), missed: { item: Schedule; at: string }[] = []
    for (const item of all) if (item.enabled && item.nextRunAt && Date.parse(item.nextRunAt) <= now) { const at = item.nextRunAt; this.skipMissed(item, now); missed.push({ item, at }) }
    if (missed.length) { this.save(all); for (const { item, at } of missed) this.event('schedule.issue', item, at, OFFLINE_REASON) }
  }
  private attempt(item: Schedule, scheduledFor: string, now: number, makeUp = false, singleUseCostAcknowledged = false): { run: ScheduleAttempt; issue?: string; queued?: boolean } {
    const attemptedAt = new Date(now).toISOString()
    const authorization = { scopeFingerprint: scopeFingerprint(item), pauseRevision: item.pauseRevision ?? 0, ...(makeUp ? { reviewToken: reviewToken(item), singleUseCostAcknowledged } : {}) }
    if (item.taskKind === 'reminder') return { run: { attemptedAt, turnId: null, status: 'completed', error: null, result: item.prompt } }
    const issue = this.dependencyIssue(item, makeUp && singleUseCostAcknowledged)
    if (issue) { item.enabled = false; item.pausedReason = issue; return { run: { attemptedAt, turnId: null, status: 'skipped', error: issue }, issue } }
    try {
      const requestId = this.occurrenceId(item, scheduledFor) + (makeUp ? ':make-up' : '')
      const turns = this.db.detail(item.sessionId).turns, existing = turns.find(turn => turn.clientRequestId === requestId)
      if (existing) return { run: { attemptedAt, turnId: existing.id, status: existing.status, error: existing.error, authorization }, queued: existing.status === 'queued' }
      if (turns.some(turn => turn.status === 'queued' || turn.status === 'running')) return { run: { attemptedAt, turnId: null, status: 'skipped', error: '目标对话仍有排队或运行中的任务；本次已跳过，可完成后单独补一次。' } }
      const turn = this.db.enqueue(item.sessionId, item.prompt, item.engineId, requestId, 600, undefined, 'analysis', false, undefined, undefined, false, undefined, undefined, undefined, item.delivery ?? 'answer', undefined, { id: item.id, dependencies: item.dependencies ?? [] })
      return { run: { attemptedAt, turnId: turn.id, status: turn.status, error: turn.error, authorization }, queued: turn.status === 'queued' }
    } catch (error) { return { run: { attemptedAt, turnId: null, status: 'failed', error: error instanceof Error ? error.message.slice(0, 400) : '任务提交失败。' } } }
  }
  private updateAttempts(item: Schedule): boolean {
    let changed = false
    const history = this.history(item)
    for (const occurrence of history) for (const run of [occurrence, occurrence.makeUp]) {
      if (!run?.turnId || !['queued', 'running'].includes(run.status)) continue
      try { const turn = this.db.getTurn(run.turnId); if (turn.status !== run.status || turn.error !== run.error) { run.status = turn.status; run.error = turn.error; changed = true } }
      catch { run.status = 'interrupted'; run.error = '原任务已不可用，未自动重试。请核对结果。'; changed = true }
    }
    if (changed) { item.history = history; item.lastRun = history.at(-1) ?? null }
    return changed
  }
  /** Recheck a persisted occurrence immediately before its queued turn executes. */
  authorizeTurn(turn: Turn): Schedule {
    const binding = turn.schedule
    if (!binding || typeof binding.id !== 'string' || !Array.isArray(binding.dependencies)) throw new HttpError(422, '任务缺少可核实的计划授权。')
    const item = this.persisted().find(plan => plan.id === binding.id)
    if (!item) throw new HttpError(422, '原计划不存在或已移除，任务不会继续执行。')
    let recorded: ScheduleAttempt | undefined, expectedRequestId = ''
    for (const occurrence of this.history(item)) {
      if (occurrence.turnId === turn.id) { recorded = occurrence; expectedRequestId = this.occurrenceId(item, occurrence.scheduledFor); break }
      if (occurrence.makeUp?.turnId === turn.id) { recorded = occurrence.makeUp; expectedRequestId = this.occurrenceId(item, occurrence.scheduledFor) + ':make-up'; break }
    }
    if (!recorded || turn.clientRequestId !== expectedRequestId) throw new HttpError(422, '任务与原计划记录不一致，无法核实授权。')
    if (!recorded.authorization || recorded.authorization.scopeFingerprint !== scopeFingerprint(item)) throw new HttpError(422, '计划执行范围已变化或旧授权无法核实，请重新核对计划。')
    if (recorded.authorization.pauseRevision !== (item.pauseRevision ?? 0)) throw new HttpError(422, '计划已被手动暂停，原排队任务的授权已撤回。')
    if (item.taskKind !== 'analysis' || turn.taskKind !== 'analysis' || turn.sessionId !== item.sessionId || turn.engineId !== item.engineId || turn.prompt !== item.prompt || (turn.delivery ?? 'answer') !== (item.delivery ?? 'answer') || turn.collaboration || turn.nestedAnalysis || turn.autoDelegate || JSON.stringify(binding.dependencies) !== JSON.stringify(item.dependencies ?? [])) throw new HttpError(422, '任务内容、目标、引擎或固定依赖超出计划授权范围。')
    const singleUseCostAcknowledged = expectedRequestId.endsWith(':make-up') && recorded.authorization.singleUseCostAcknowledged === true && recorded.authorization.reviewToken === reviewToken(item)
    this.validateExecution(item, singleUseCostAcknowledged)
    return structuredClone(item)
  }
  /** Deterministic clock entry point also used by the daemon timer. Never calls an engine. */
  async runDue(now = Date.now()): Promise<void> {
    if (this.closed || this.tickBusy) return
    this.tickBusy = true
    try {
      const all = this.persisted()
      for (const item of all) {
        if (this.updateAttempts(item)) { item.updatedAt = new Date(now).toISOString(); this.save(all) }
        if (!item.enabled || !item.nextRunAt || Date.parse(item.nextRunAt) > now) continue
        const at = item.nextRunAt
        try {
          if (this.remaining(item) <= 0) { item.enabled = false; item.nextRunAt = null; this.save(all); continue }
          if (item.consumedThrough && at <= item.consumedThrough) { item.nextRunAt = this.next(item, item.consumedThrough); this.save(all); continue }
          if (Date.parse(at) < now - TICK_MS * 2) { this.skipMissed(item, now); this.save(all); this.event('schedule.issue', item, at, OFFLINE_REASON); continue }
          const result = this.attempt(item, at, now)
          this.record(item, [{ ...result.run, scheduledFor: at, occurrenceId: this.occurrenceId(item, at) }])
          this.advance(item, 1, at, this.next(item, at), now); this.save(all)
          if (result.queued) this.notify()
          if (item.taskKind === 'reminder') this.event('schedule.reminder', item, at, item.prompt)
          else if (result.issue || result.run.error) this.event('schedule.issue', item, at, result.issue ?? result.run.error!)
          else this.event('schedule.updated', item, at, '计划工作已提交到目标对话')
        } catch (error) {
          item.enabled = false; item.pausedReason = error instanceof Error ? error.message.slice(0, 400) : '计划处理失败，请检查计划。'
          item.updatedAt = new Date(now).toISOString(); this.save(all); this.event('schedule.issue', item, at, item.pausedReason)
        }
      }
    } finally { this.tickBusy = false }
  }
  /** Make up one retained terminal occurrence, without changing its calendar or recurrence count. */
  async makeUp(id: string, body: Record<string, unknown>): Promise<Schedule> {
    if (!object(body) || Object.keys(body).some(key => !['scheduledFor', 'reviewToken', 'costAcknowledged'].includes(key))) throw new HttpError(400, '补跑需要原计划时间与核对凭据')
    if (body.costAcknowledged !== undefined && typeof body.costAcknowledged !== 'boolean') throw new HttpError(400, '费用确认必须是布尔值')
    const scheduledFor = date(body.scheduledFor, 'scheduledFor')
    const all = this.persisted(), item = all.find(value => value.id === id)
    if (!item) throw new HttpError(404, '定时任务不存在')
    if (this.updateAttempts(item)) { item.updatedAt = new Date().toISOString(); this.save(all) }
    const history = this.history(item), occurrence = history.find(run => run.scheduledFor === scheduledFor)
    if (!occurrence || !['skipped', 'failed', 'cancelled', 'interrupted'].includes(occurrence.status)) throw new HttpError(409, '只能对已跳过、失败、已取消或已中断的历史计划单独重跑')
    if (occurrence.makeUp) return this.reviewed(item)
    if (typeof body.reviewToken !== 'string' || body.reviewToken !== reviewToken(item)) throw new HttpError(409, '计划范围或授权已变化，请刷新后重新核对目标、内容、依赖和费用。')
    if (item.taskKind === 'analysis' && body.costAcknowledged !== true) throw new HttpError(422, '请单独确认本次执行可能产生的模型费用。')
    const singleUseCostAcknowledged = item.taskKind === 'analysis' && body.costAcknowledged === true
    this.validateExecution(item, singleUseCostAcknowledged)
    const result = this.attempt(item, scheduledFor, Date.now(), true, singleUseCostAcknowledged)
    if (result.run.status === 'skipped') throw new HttpError(409, result.run.error ?? '当前无法补跑，请处理后重试。')
    occurrence.makeUp = result.run; item.history = history; item.lastRun = history.at(-1) ?? null; item.updatedAt = new Date().toISOString()
    this.save(all)
    if (result.queued) this.notify()
    if (item.taskKind === 'reminder') this.event('schedule.reminder', item, scheduledFor, item.prompt, true)
    else if (result.run.error) this.event('schedule.issue', item, scheduledFor, result.run.error, true)
    else this.event('schedule.updated', item, scheduledFor, '单次补跑已提交到目标对话', true)
    return this.reviewed(item)
  }
}
