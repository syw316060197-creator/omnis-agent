import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Repository } from '../src/server/repository.ts'
import { Schedules } from '../src/server/schedules.ts'
import type { EngineAdapter } from '../src/server/engines.ts'
import type { Schedule } from '../src/shared/schedules.ts'

const makeUpBody = (plan: Schedule, scheduledFor = plan.startAt) => ({ scheduledFor, reviewToken: plan.reviewToken, ...(plan.taskKind === 'analysis' ? { costAcknowledged: true } : {}) })

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'omnis-schedule-platform-'))
  const db = new Repository(join(directory, 'state.sqlite'))
  const workspace = db.createWorkspace('Schedule platform fixture', directory, false)
  const session = db.createSession(workspace.id, 'Current conversation', 'openai')
  const events: any[] = []
  let queueNotifications = 0
  const adapter: EngineAdapter = { descriptor: { id: 'openai', name: 'Fixture model', ready: true, description: '', capabilities: { steer: false, tools: false, write: false, projectRead: true } }, async execute() { throw new Error('Tests must never execute a model') } }
  const engines = new Map([['openai', adapter]])
  const schedules = new Schedules(db, engines, () => { queueNotifications++ }, { onEvent: event => events.push(event) })
  const body = (overrides: Record<string, unknown> = {}) => ({ title: 'Drink water', sessionId: session.id, engineId: '', taskKind: 'reminder', prompt: '喝水', startAt: '2027-01-01T01:00:00.000Z', mode: 'once', maxRuns: 1, enabled: true, ...overrides })
  return { db, workspace, session, schedules, events, adapter, body, get queueNotifications() { return queueNotifications }, async close() { schedules.close(); db.close(); await rm(directory, { recursive: true, force: true }) } }
}

test('a local reminder persists its visible result and emits once without a turn or engine', async () => {
  const f = await fixture()
  try {
    const plan = f.schedules.create(f.body({ sessionId: '' }))
    await f.schedules.runDue(Date.parse(plan.startAt))
    await f.schedules.runDue(Date.parse(plan.startAt) + 500)
    const result = f.schedules.list()[0]!
    assert.equal(result.lastRun?.status, 'completed')
    assert.equal(result.lastRun?.result, '喝水')
    assert.equal(result.lastRun?.turnId, null)
    assert.equal(result.runCount, 1)
    assert.equal(f.db.detail(f.session.id).turns.length, 0)
    assert.equal(f.queueNotifications, 0)
    assert.equal(f.events.filter(event => event.type === 'schedule.reminder').length, 1)
  } finally { await f.close() }
})

test('calendar repeats stay at local clock time across DST and continue until paused', async () => {
  const f = await fixture()
  try {
    const plan = f.schedules.create(f.body({ mode: 'repeat', maxRuns: null, startAt: '2027-03-12T22:00:00.000Z', calendar: { frequency: 'weekly', timeZone: 'America/New_York', localTime: '17:00', weekday: 5 } }))
    await f.schedules.runDue(Date.parse(plan.startAt))
    const result = f.schedules.list()[0]!
    assert.equal(result.nextRunAt, '2027-03-19T21:00:00.000Z')
    assert.equal(result.enabled, true)
    assert.equal(result.maxRuns, null)
    f.schedules.update(plan.id, { enabled: false })
    await f.schedules.runDue(Date.parse(result.nextRunAt!))
    assert.equal(f.schedules.list()[0]!.runCount, 1)
  } finally { await f.close() }
})

test('missed occurrences remain skipped and one explicit make-up survives retry and restart', async () => {
  const f = await fixture()
  try {
    const plan = f.schedules.create(f.body({ mode: 'repeat', maxRuns: null, intervalMinutes: 60 }))
    await f.schedules.runDue(Date.parse(plan.startAt) + 2 * 60 * 60000 + 2000)
    let result = f.schedules.list()[0]!
    assert.equal(result.runCount, 3)
    assert.equal(result.history.length, 3)
    assert.ok(result.history.every(run => run.status === 'skipped'))
    assert.equal(f.events.filter(event => event.type === 'schedule.reminder').length, 0)
    await f.schedules.makeUp(plan.id, makeUpBody(plan))
    const reopened = new Schedules(f.db, new Map(), () => { throw new Error('A reminder cannot enqueue') }, { onEvent: event => f.events.push(event) })
    await reopened.makeUp(plan.id, makeUpBody(plan))
    reopened.close()
    result = f.schedules.list()[0]!
    assert.equal(result.runCount, 3)
    assert.equal(result.history[0]!.status, 'skipped')
    assert.equal(result.history[0]!.makeUp?.status, 'completed')
    assert.equal(result.history[0]!.makeUp?.result, '喝水')
    assert.equal(f.events.filter(event => event.type === 'schedule.reminder').length, 1)
  } finally { await f.close() }
})

test('legacy diagnostics are disabled without altering their occurrence history or promoting them to a model', async () => {
  const f = await fixture()
  try {
    const prior = { scheduledFor: '2026-12-01T00:00:00.000Z', attemptedAt: '2026-12-01T00:00:01.000Z', turnId: 'historic-turn', status: 'completed', error: null }
    f.db.setSetting('schedules.v1', [{ ...f.body(), id: 'legacy-diagnostic', taskKind: 'diagnostic', engineId: 'local', enabled: true, runCount: 1, nextRunAt: '2027-01-01T01:00:00.000Z', createdAt: '', updatedAt: '', history: [prior], lastRun: prior }])
    const migrated = f.schedules.list()[0]!
    assert.equal(migrated.enabled, false)
    assert.equal(migrated.engineId, 'local')
    assert.equal(migrated.taskKind, 'diagnostic')
    assert.deepEqual(migrated.history, [prior])
    assert.match(migrated.pausedReason!, /诊断.*停用|停用.*诊断/)
    assert.throws(() => f.schedules.update(migrated.id, { enabled: true }), /诊断|迁移/)
    assert.throws(() => f.schedules.create(f.body({ taskKind: 'diagnostic', engineId: 'local' })), /诊断|提醒/)
    assert.equal(f.db.detail(f.session.id).turns.length, 0)
  } finally { await f.close() }
})

test('an archived or missing target pauses only its model plan and emits one actionable issue', async () => {
  const f = await fixture()
  try {
    const analysis = f.schedules.create(f.body({ title: 'Model work', taskKind: 'analysis', engineId: 'openai', costAcknowledged: true }))
    const reminder = f.schedules.create(f.body({ title: 'Independent reminder', sessionId: '' }))
    f.db.updateSession(f.session.id, { archived: true })
    await f.schedules.runDue(Date.parse(analysis.startAt))
    await f.schedules.runDue(Date.parse(analysis.startAt) + 500)
    const plans = f.schedules.list()
    assert.match(plans.find(plan => plan.id === analysis.id)!.pausedReason!, /归档/)
    assert.equal(plans.find(plan => plan.id === reminder.id)!.lastRun?.status, 'completed')
    assert.equal(f.events.filter(event => event.type === 'schedule.issue').length, 1)
    assert.equal(f.db.detail(f.session.id).turns.length, 0)
  } finally { await f.close() }
})

test('creating the same reviewed draft twice returns one plan and rejects changed payload reuse', async () => {
  const f = await fixture()
  try {
    const first = f.schedules.create(f.body({ clientRequestId: 'same-reviewed-draft' }))
    const repeated = f.schedules.create(f.body({ clientRequestId: 'same-reviewed-draft' }))
    assert.equal(first.id, repeated.id)
    assert.equal(f.schedules.list().length, 1)
    assert.throws(() => f.schedules.create(f.body({ clientRequestId: 'same-reviewed-draft', prompt: 'Changed content' })), /重复|不同|请求/)
  } finally { await f.close() }
})

test('a pinned material becoming unavailable pauses a plan before it can enqueue', async () => {
  const f = await fixture()
  try {
    f.db.saveAsset({ id: 'schedule-material', workspaceId: f.workspace.id, sessionId: f.session.id, name: 'input.txt', path: 'input.txt', kind: 'artifact', status: 'available', sizeBytes: 10, createdAt: '', version: 1 })
    const plan = f.schedules.create(f.body({ taskKind: 'analysis', engineId: 'openai', costAcknowledged: true, dependencies: [{ kind: 'asset', id: 'schedule-material', version: '1' }] }))
    f.db.saveAsset({ ...f.db.getAsset('schedule-material'), status: 'trashed' })
    await f.schedules.runDue(Date.parse(plan.startAt))
    assert.match(f.schedules.list()[0]!.pausedReason!, /资料|材料/)
    assert.equal(f.db.detail(f.session.id).turns.length, 0)
    assert.equal(f.queueNotifications, 0)
  } finally { await f.close() }
})

test('startup records an offline issue once and a second start does not announce it again', async () => {
  const f = await fixture()
  try {
    const plan = f.schedules.create(f.body({ startAt: '2026-01-01T00:00:00.000Z' }))
    f.schedules.start()
    assert.equal(f.schedules.list()[0]!.lastRun?.status, 'skipped')
    assert.equal(f.events.filter(event => event.type === 'schedule.issue').length, 1)
    f.schedules.start()
    assert.equal(f.events.filter(event => event.type === 'schedule.issue').length, 1)
    assert.equal(f.schedules.list()[0]!.id, plan.id)
  } finally { await f.close() }
})

test('a busy make-up request does not consume its one execution allowance', async () => {
  const f = await fixture()
  try {
    const plan = f.schedules.create(f.body({ taskKind: 'analysis', engineId: 'openai', costAcknowledged: true }))
    await f.schedules.runDue(Date.parse(plan.startAt) + 2000)
    const existing = f.db.enqueue(f.session.id, 'Existing work', 'openai', 'busy-make-up', 600, undefined, 'analysis')
    await assert.rejects(f.schedules.makeUp(plan.id, makeUpBody(plan)), /忙|运行|排队/)
    assert.equal(f.schedules.list()[0]!.history[0]!.makeUp, undefined)
    assert.equal(f.db.claimNext()?.id, existing.id)
    f.db.finish(existing.id, 'completed', 'Existing work completed')
    await f.schedules.makeUp(plan.id, makeUpBody(plan))
    assert.equal(f.schedules.list()[0]!.history[0]!.makeUp?.status, 'queued')
  } finally { await f.close() }
})

test('failed cancelled and interrupted historical runs can be made up while retaining their original receipts', async () => {
  const f = await fixture()
  try {
    for (const [index, status] of (['failed', 'cancelled', 'interrupted'] as const).entries()) {
      const startAt = new Date(Date.parse('2027-02-01T01:00:00.000Z') + index * 60000).toISOString()
      const plan = f.schedules.create(f.body({ title: `Recover ${status}`, taskKind: 'analysis', engineId: 'openai', costAcknowledged: true, startAt }))
      await f.schedules.runDue(Date.parse(startAt))
      const originalTurn = f.db.detail(f.session.id).turns.find(turn => turn.clientRequestId === `schedule:${plan.id}:${startAt}`)!
      if (status === 'cancelled') f.db.cancel(originalTurn.id)
      else {
        assert.equal(f.db.claimNext()?.id, originalTurn.id)
        if (status === 'failed') f.db.finish(originalTurn.id, status, `Original ${status} receipt`, undefined, `Original ${status} receipt`)
        else f.db.interruptRunning('Fixture daemon restart')
      }
      await f.schedules.runDue(Date.parse(startAt) + 1000)
      const recorded = f.schedules.list().find(item => item.id === plan.id)!.history[0]!
      assert.equal(recorded.status, status)
      assert.equal(recorded.turnId, originalTurn.id)
      const updated = await f.schedules.makeUp(plan.id, makeUpBody(plan, startAt))
      assert.equal(updated.history[0]!.status, status)
      assert.equal(updated.history[0]!.turnId, originalTurn.id)
      assert.equal(updated.history[0]!.makeUp?.status, 'queued')
      assert.notEqual(updated.history[0]!.makeUp?.turnId, originalTurn.id)
      const makeupTurn = f.db.detail(f.session.id).turns.find(turn => turn.clientRequestId === `schedule:${plan.id}:${startAt}:make-up`)!
      assert.equal(f.db.claimNext()?.id, makeupTurn.id)
      f.db.finish(makeupTurn.id, 'completed', `Recovered after ${status}`)
    }
  } finally { await f.close() }
})

test('reading history refreshes a terminal turn without waiting for the schedule timer', async () => {
  const f = await fixture()
  try {
    const plan = f.schedules.create(f.body({ taskKind: 'analysis', engineId: 'openai', costAcknowledged: true }))
    await f.schedules.runDue(Date.parse(plan.startAt))
    const original = f.db.claimNext()!
    f.db.finish(original.id, 'failed', 'Original failed receipt', undefined, 'Original failure')
    const refreshed = f.schedules.list()[0]!
    assert.equal(refreshed.history[0]!.status, 'failed')
    assert.equal(refreshed.lastRun?.error, 'Original failure')
    assert.equal(refreshed.lastRun?.turnId, original.id)
  } finally { await f.close() }
})

test('a just-failed run can be retried before the timer and duplicate confirmation refreshes one retained attempt', async () => {
  const f = await fixture()
  try {
    const plan = f.schedules.create(f.body({ taskKind: 'analysis', engineId: 'openai', costAcknowledged: true }))
    await f.schedules.runDue(Date.parse(plan.startAt))
    const original = f.db.claimNext()!
    f.db.finish(original.id, 'failed', 'Original failed receipt', undefined, 'Original failure')
    const request = makeUpBody(plan)
    const retried = await f.schedules.makeUp(plan.id, request)
    assert.equal(retried.history[0]!.status, 'failed')
    assert.equal(retried.history[0]!.error, 'Original failure')
    const retry = f.db.claimNext()!
    assert.notEqual(retry.id, original.id)
    assert.equal(f.schedules.authorizeTurn(retry).id, plan.id)
    f.db.finish(retry.id, 'completed', 'Recovered result')
    const duplicate = await f.schedules.makeUp(plan.id, request)
    assert.equal(duplicate.history[0]!.makeUp?.status, 'completed')
    assert.equal(duplicate.history[0]!.makeUp?.turnId, retry.id)
    assert.equal(duplicate.history[0]!.turnId, original.id)
    assert.equal(duplicate.runCount, 1)
    assert.equal(duplicate.nextRunAt, null)
    assert.equal(f.db.detail(f.session.id).turns.length, 2)
    assert.equal(f.queueNotifications, 2)
  } finally { await f.close() }
})

test('make-up requires a reviewed current scope and separate model fee consent before enqueueing', async () => {
  const f = await fixture()
  try {
    const plan = f.schedules.create(f.body({ taskKind: 'analysis', engineId: 'openai', costAcknowledged: true }))
    await f.schedules.runDue(Date.parse(plan.startAt) + 2000)
    const current = f.schedules.list()[0]!
    assert.equal(typeof current.reviewToken, 'string')
    await assert.rejects(f.schedules.makeUp(plan.id, { scheduledFor: plan.startAt }), /核对|确认/)
    await assert.rejects(f.schedules.makeUp(plan.id, { scheduledFor: plan.startAt, reviewToken: current.reviewToken }), /费用|确认/)
    const renamed = f.schedules.update(plan.id, { title: 'Clearer label' })
    assert.equal(renamed.reviewToken, current.reviewToken)
    const changed = f.schedules.update(plan.id, { prompt: 'A new reviewed operation', costAcknowledged: true })
    await assert.rejects(f.schedules.makeUp(plan.id, makeUpBody(current)), /范围|变化|核对/)
    assert.equal(f.db.detail(f.session.id).turns.length, 0)
    const retried = await f.schedules.makeUp(plan.id, makeUpBody(changed))
    const turn = f.db.getTurn(retried.history[0]!.makeUp!.turnId!)
    assert.equal(turn.prompt, 'A new reviewed operation')
    assert.equal(f.schedules.authorizeTurn(turn).id, plan.id)
  } finally { await f.close() }
})

test('an explicit single-run fee check authorizes one retry of a legacy plan without authorizing its old turn', async () => {
  const f = await fixture()
  try {
    const plan = f.schedules.create(f.body({ taskKind: 'analysis', engineId: 'openai', costAcknowledged: true }))
    await f.schedules.runDue(Date.parse(plan.startAt))
    const original = f.db.claimNext()!
    f.db.finish(original.id, 'failed', 'Original failed receipt', undefined, 'Original failure')
    const legacy = f.schedules.update(plan.id, { enabled: false, costAcknowledged: false })
    await assert.rejects(f.schedules.makeUp(plan.id, { scheduledFor: plan.startAt, reviewToken: legacy.reviewToken }), /费用|确认/)
    const retried = await f.schedules.makeUp(plan.id, makeUpBody(legacy))
    const turn = f.db.getTurn(retried.history[0]!.makeUp!.turnId!)
    assert.equal(f.schedules.authorizeTurn(turn).id, plan.id)
    assert.throws(() => f.schedules.authorizeTurn(original), /费用|授权/)
  } finally { await f.close() }
})

test('queued running and completed original occurrences cannot start a separate make-up', async () => {
  const f = await fixture()
  try {
    const plan = f.schedules.create(f.body({ taskKind: 'analysis', engineId: 'openai', costAcknowledged: true }))
    await f.schedules.runDue(Date.parse(plan.startAt))
    await assert.rejects(f.schedules.makeUp(plan.id, makeUpBody(plan)), /历史|排队|执行/)
    const turn = f.db.claimNext()!
    await assert.rejects(f.schedules.makeUp(plan.id, makeUpBody(plan)), /历史|排队|执行/)
    f.db.finish(turn.id, 'completed', 'Already delivered')
    await assert.rejects(f.schedules.makeUp(plan.id, makeUpBody(plan)), /历史|完成/)
    assert.equal(f.db.detail(f.session.id).turns.length, 1)
    assert.equal(f.schedules.list()[0]!.history[0]!.makeUp, undefined)
  } finally { await f.close() }
})

test('revoked pinned materials and model consent block make-up without consuming its allowance', async () => {
  const f = await fixture()
  try {
    f.db.saveAsset({ id: 'retry-material', workspaceId: f.workspace.id, sessionId: f.session.id, name: 'source.txt', path: 'source.txt', kind: 'artifact', status: 'available', sizeBytes: 1, createdAt: '', version: 1 })
    const plan = f.schedules.create(f.body({ taskKind: 'analysis', engineId: 'openai', costAcknowledged: true, dependencies: [{ kind: 'asset', id: 'retry-material', version: '1' }] }))
    await f.schedules.runDue(Date.parse(plan.startAt) + 2000)
    f.db.saveAsset({ ...f.db.getAsset('retry-material'), status: 'trashed' })
    await assert.rejects(f.schedules.makeUp(plan.id, makeUpBody(plan)), /资料|材料/)
    assert.equal(f.schedules.list()[0]!.history[0]!.makeUp, undefined)
    f.db.saveAsset({ ...f.db.getAsset('retry-material'), status: 'available' })
    const retried = await f.schedules.makeUp(plan.id, makeUpBody(plan))
    const turn = f.db.getTurn(retried.history[0]!.makeUp!.turnId!)
    f.db.saveAsset({ ...f.db.getAsset('retry-material'), status: 'trashed' })
    assert.throws(() => f.schedules.authorizeTurn(turn), /资料|材料/)
    f.db.saveAsset({ ...f.db.getAsset('retry-material'), status: 'available' })
    f.schedules.update(plan.id, { costAcknowledged: false })
    assert.throws(() => f.schedules.authorizeTurn(turn), /费用|授权/)
  } finally { await f.close() }
})

test('a legacy model plan without recorded cost consent stays paused until it is explicitly reviewed', async () => {
  const f = await fixture()
  try {
    const plan = f.schedules.create(f.body({ taskKind: 'analysis', engineId: 'openai', costAcknowledged: true }))
    const prior = { scheduledFor: '2026-12-01T00:00:00.000Z', attemptedAt: '2026-12-01T00:00:01.000Z', turnId: null, status: 'skipped' as const, error: 'Historic missed occurrence' }
    f.db.setSetting('schedules.v1', [{ ...plan, costAcknowledged: undefined, history: [prior], lastRun: prior }])
    const migrated = f.schedules.list()[0]!
    assert.equal(migrated.enabled, false)
    assert.match(migrated.pausedReason!, /费用|授权/)
    assert.deepEqual(migrated.history, [prior])
    await f.schedules.runDue(Date.parse(plan.startAt))
    assert.equal(f.db.detail(f.session.id).turns.length, 0)
    assert.throws(() => f.schedules.update(plan.id, { enabled: true }), /费用|授权/)
    f.schedules.update(plan.id, { enabled: true, costAcknowledged: true })
    await f.schedules.runDue(Date.parse(plan.startAt))
    assert.equal(f.db.detail(f.session.id).turns.length, 1)
  } finally { await f.close() }
})

test('saving a model draft paused without consent is allowed, while enabling it still requires consent', async () => {
  const f = await fixture()
  try {
    const plan = f.schedules.create(f.body({ taskKind: 'analysis', engineId: 'openai', enabled: false }))
    assert.equal(plan.enabled, false)
    assert.match(plan.pausedReason!, /费用|授权/)
    assert.throws(() => f.schedules.update(plan.id, { enabled: true }), /费用|授权/)
    const enabled = f.schedules.update(plan.id, { enabled: true, costAcknowledged: true })
    assert.equal(enabled.enabled, true)
  } finally { await f.close() }
})

test('an enabled model plan cannot inherit consent for a different target, operation, material, or cadence', async () => {
  const f = await fixture()
  try {
    const other = f.db.createSession(f.workspace.id, 'Other target', 'openai')
    f.db.saveAsset({ id: 'new-material', workspaceId: f.workspace.id, sessionId: f.session.id, name: 'new.txt', path: 'new.txt', kind: 'artifact', status: 'available', sizeBytes: 1, createdAt: '', version: 1 })
    const plan = f.schedules.create(f.body({ taskKind: 'analysis', engineId: 'openai', costAcknowledged: true }))
    const changes = [
      { sessionId: other.id },
      { prompt: 'Read a different source and prepare another report' },
      { startAt: '2027-01-01T02:00:00.000Z' },
      { mode: 'repeat', intervalMinutes: 1, maxRuns: null },
      { dependencies: [{ kind: 'asset', id: 'new-material', version: '1' }] },
      { delivery: 'document' },
    ]
    for (const change of changes) {
      assert.throws(() => f.schedules.update(plan.id, change), /费用|授权|确认/)
      assert.equal(f.schedules.list()[0]!.prompt, plan.prompt)
      assert.equal(f.schedules.list()[0]!.sessionId, plan.sessionId)
    }
    assert.equal(f.schedules.update(plan.id, { title: 'A clearer display title' }).costAcknowledged, true)
    assert.equal(f.schedules.update(plan.id, { prompt: 'A reviewed new task', costAcknowledged: true }).prompt, 'A reviewed new task')
  } finally { await f.close() }
})

test('editing a paused model plan revokes its prior consent and a later enable cannot restore it implicitly', async () => {
  const f = await fixture()
  try {
    const plan = f.schedules.create(f.body({ taskKind: 'analysis', engineId: 'openai', costAcknowledged: true }))
    f.schedules.update(plan.id, { enabled: false })
    const changed = f.schedules.update(plan.id, { prompt: 'A different recurring task' })
    assert.equal(changed.costAcknowledged, false)
    assert.equal(f.schedules.update(plan.id, { title: 'Renamed task' }).costAcknowledged, false)
    assert.throws(() => f.schedules.update(plan.id, { enabled: true }), /费用|授权/)
    f.schedules.update(plan.id, { enabled: true, costAcknowledged: true })
    await f.schedules.runDue(Date.parse(plan.startAt))
    assert.equal(f.db.detail(f.session.id).turns[0]!.prompt, 'A different recurring task')
    assert.equal(f.queueNotifications, 1)
  } finally { await f.close() }
})

test('a naturally finished plan authorizes only its recorded turn and exact pinned execution scope', async () => {
  const f = await fixture()
  try {
    const plan = f.schedules.create(f.body({ taskKind: 'analysis', engineId: 'openai', costAcknowledged: true }))
    await f.schedules.runDue(Date.parse(plan.startAt))
    const turn = f.db.detail(f.session.id).turns[0]!
    assert.deepEqual(turn.schedule, { id: plan.id, dependencies: [] })
    assert.equal(f.schedules.list()[0]!.enabled, false)
    assert.equal(f.schedules.authorizeTurn(turn).id, plan.id)
    assert.throws(() => f.schedules.authorizeTurn({ ...turn, id: 'unrecorded-turn' }), /记录|授权|计划/)
    assert.throws(() => f.schedules.authorizeTurn({ ...turn, prompt: 'Unreviewed request' }), /范围|内容|授权/)
    assert.throws(() => f.schedules.authorizeTurn({ ...turn, schedule: { id: plan.id, dependencies: [{ kind: 'capability', id: 'extra-tool', version: '1' }] } }), /依赖|范围|授权/)
    f.schedules.remove(plan.id)
    assert.throws(() => f.schedules.authorizeTurn(turn), /删除|不存在|移除/)
  } finally { await f.close() }
})

test('manual pause invalidates queued work while a later explicit make-up gets its own authorization', async () => {
  const f = await fixture()
  try {
    const plan = f.schedules.create(f.body({ taskKind: 'analysis', engineId: 'openai', costAcknowledged: true }))
    await f.schedules.runDue(Date.parse(plan.startAt) + 2000)
    const paused = f.schedules.update(plan.id, { enabled: false })
    await f.schedules.makeUp(plan.id, makeUpBody(paused))
    const turn = f.db.detail(f.session.id).turns[0]!
    assert.equal(f.schedules.authorizeTurn(turn).id, plan.id)
    f.schedules.update(plan.id, { enabled: false })
    assert.throws(() => f.schedules.authorizeTurn(turn), /暂停|授权/)
    f.schedules.update(plan.id, { enabled: true })
    assert.throws(() => f.schedules.authorizeTurn(turn), /暂停|授权/)
  } finally { await f.close() }
})

test('a queued plan rechecks material access and rejects a newly reviewed scope for an old turn', async () => {
  const f = await fixture()
  try {
    f.db.saveAsset({ id: 'queued-material', workspaceId: f.workspace.id, sessionId: f.session.id, name: 'source.txt', path: 'source.txt', kind: 'artifact', status: 'available', sizeBytes: 1, createdAt: '', version: 1 })
    const plan = f.schedules.create(f.body({ taskKind: 'analysis', engineId: 'openai', costAcknowledged: true, dependencies: [{ kind: 'asset', id: 'queued-material', version: '1' }] }))
    await f.schedules.runDue(Date.parse(plan.startAt))
    const turn = f.db.detail(f.session.id).turns[0]!
    assert.equal(f.schedules.authorizeTurn(turn).id, plan.id)
    f.db.saveAsset({ ...f.db.getAsset('queued-material'), status: 'trashed' })
    assert.throws(() => f.schedules.authorizeTurn(turn), /资料|材料/)
    f.db.saveAsset({ ...f.db.getAsset('queued-material'), status: 'available' })
    f.schedules.update(plan.id, { prompt: 'Another reviewed operation', costAcknowledged: true })
    assert.throws(() => f.schedules.authorizeTurn(turn), /范围|内容|授权/)
  } finally { await f.close() }
})
