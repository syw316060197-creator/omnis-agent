import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Engine, TaskKind } from '../src/shared/types.ts'
import { Repository } from '../src/server/repository.ts'
import type { EngineAdapter } from '../src/server/engines.ts'
import { Scheduler } from '../src/server/queue.ts'
import { Schedules } from '../src/server/schedules.ts'
import type { Schedule } from '../src/shared/schedules.ts'
import { unknownUsage } from '../src/server/errors.ts'

const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))
async function until(predicate: () => boolean, message = 'schedule did not settle') {
  for (let i = 0; i < 400 && !predicate(); i++) await wait(5)
  assert.ok(predicate(), message)
}
const engine = (id: string, capabilities: Engine['capabilities']): EngineAdapter => ({
  descriptor: { id, name: id, ready: true, description: '', capabilities },
  async execute(request) { return { content: request.prompt, usage: unknownUsage() } },
})
const local = engine('local', { steer: false, tools: true, write: false, fileWrite: false, shellExec: false, toolCalling: false, projectRead: false })
const analysisEngine = engine('codex', { steer: false, tools: true, write: true, fileWrite: true, shellExec: true, toolCalling: true, projectRead: true })
const adapters = new Map([[local.descriptor.id, local], [analysisEngine.descriptor.id, analysisEngine]])

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'omnis-schedules-'))
  const db = new Repository(join(directory, 'state.sqlite'))
  const workspace = db.createWorkspace('Fixture', directory, false)
  const session = db.createSession(workspace.id, 'Schedule fixture', 'local')
  const notifications: number[] = []
  let schedules!: Schedules
  const queue = new Scheduler(db, adapters, undefined, undefined, { authorizeSchedule: turn => schedules.authorizeTurn(turn) })
  schedules = new Schedules(db, adapters, () => { notifications.push(Date.now()); queue.notify() })
  return { directory, db, session, schedules, queue, notifications }
}
const body = (sessionId: string, overrides: Record<string, unknown> = {}) => ({
  title: '每日检查', sessionId, engineId: 'codex', taskKind: 'analysis' as TaskKind, costAcknowledged: true,
  prompt: '检查当前工作区状态', startAt: new Date(Date.now() + 100).toISOString(), mode: 'once', maxRuns: 1,
  ...overrides,
})

test('a one-shot runs through the persisted queue with its fixed engine and deterministic occurrence identity', async () => {
  const h = await fixture()
  try {
    const created = h.schedules.create(body(h.session.id, { enabled: true }))
    h.schedules.start()
    await until(() => h.db.detail(h.session.id).turns.length === 1)
    const turn = h.db.detail(h.session.id).turns[0]!
    assert.equal(turn.engineId, 'codex')
    assert.equal(turn.taskKind, 'analysis')
    assert.equal(turn.clientRequestId, `schedule:${created.id}:${created.startAt}`)
    assert.equal(h.notifications.length, 1)
    assert.equal(h.schedules.list()[0]!.enabled, false)
    await until(() => h.schedules.list()[0]!.lastRun?.status === 'completed')
    assert.equal(h.schedules.list()[0]!.history.length, 1)
    assert.equal(h.schedules.list()[0]!.history[0]!.status, 'completed')
  } finally { h.schedules.close(); await h.queue.close(); h.db.close(); await rm(h.directory, { recursive: true, force: true }) }
})

test('creating a schedule without explicit enablement leaves it paused', async () => {
  const h = await fixture()
  try {
    const created = h.schedules.create(body(h.session.id))
    assert.equal(created.enabled, false)
    assert.equal(created.runCount, 0)
    assert.equal(created.history.length, 0)
  } finally { h.schedules.close(); await h.queue.close(); h.db.close(); await rm(h.directory, { recursive: true, force: true }) }
})

test('a queued engine failure is reflected in last-run status and error', async () => {
  const h = await fixture()
  const original = analysisEngine.execute
  analysisEngine.execute = async () => { throw new Error('Fixture analysis failed') }
  try {
    h.schedules.create(body(h.session.id, { enabled: true, startAt: new Date(Date.now() + 30).toISOString() }))
    h.schedules.start()
    await until(() => h.schedules.list()[0]!.lastRun?.status === 'failed')
    assert.equal(h.schedules.list()[0]!.lastRun?.error, 'Fixture analysis failed')
    assert.ok(h.schedules.list()[0]!.lastRun?.turnId)
    assert.equal(h.schedules.list()[0]!.history[0]!.status, 'failed')
  } finally { analysisEngine.execute = original; h.schedules.close(); await h.queue.close(); h.db.close(); await rm(h.directory, { recursive: true, force: true }) }
})

test('saved schedules survive a repository reopen with their pinned engine and progress', async () => {
  const h = await fixture()
  let originalClosed = false
  try {
    const schedule = h.schedules.create(body(h.session.id, { enabled: true, startAt: new Date(Date.now() + 60000).toISOString(), mode: 'repeat', intervalMinutes: 10, maxRuns: 4 }))
    h.schedules.close(); await h.queue.close(); h.db.close(); originalClosed = true
    const reopened = new Repository(join(h.directory, 'state.sqlite'))
    try {
      const restored = new Schedules(reopened, adapters, () => {}).list()[0]!
      assert.equal(restored.id, schedule.id)
      assert.equal(restored.engineId, 'codex')
      assert.equal(restored.nextRunAt, schedule.startAt)
      assert.equal(restored.enabled, true)
      new Schedules(reopened, adapters, () => {}).close()
    } finally { reopened.close() }
  } finally {
    if (!originalClosed) { h.schedules.close(); await h.queue.close(); h.db.close() }
    await rm(h.directory, { recursive: true, force: true })
  }
})

test('legacy schedule records expose their previous last run as history and retain it on update', async () => {
  const h = await fixture()
  try {
    const schedule = h.schedules.create(body(h.session.id, { enabled: true, startAt: new Date(Date.now() + 60000).toISOString() }))
    const legacy = { ...schedule } as Omit<Schedule, 'history'> & { history?: Schedule['history'] }
    delete legacy.history
    legacy.lastRun = { scheduledFor: '2026-12-01T00:00:00.000Z', attemptedAt: '2026-12-01T00:00:01.000Z', turnId: null, status: 'skipped', error: 'legacy missed run' }
    h.db.setSetting('schedules.v1', [legacy])

    assert.deepEqual(h.schedules.list()[0]!.history, [legacy.lastRun])
    const updated = h.schedules.update(schedule.id, { enabled: false })
    assert.deepEqual(updated.history, [legacy.lastRun])
  } finally { h.schedules.close(); await h.queue.close(); h.db.close(); await rm(h.directory, { recursive: true, force: true }) }
})

test('one-shot schedules are bounded to one occurrence', async () => {
  const h = await fixture()
  try { assert.throws(() => h.schedules.create(body(h.session.id, { maxRuns: 2 })), /maxRuns/) }
  finally { h.schedules.close(); await h.queue.close(); h.db.close(); await rm(h.directory, { recursive: true, force: true }) }
})

test('analysis can be scheduled only on a ready project-reading engine and coding is rejected', async () => {
  const h = await fixture()
  try {
    assert.throws(() => h.schedules.create(body(h.session.id, { taskKind: 'coding' })), /只支持/)
    assert.throws(() => h.schedules.create(body(h.session.id, { enabled: true, taskKind: 'analysis', engineId: 'local' })), /分析|projectRead/)
    const result = h.schedules.create(body(h.session.id, { enabled: true, taskKind: 'analysis', engineId: 'codex' }))
    assert.equal(result.engineId, 'codex')
    assert.throws(() => h.schedules.create(body(h.session.id, { taskKind: 'conversation', engineId: 'codex' })), /只支持/)
  } finally { h.schedules.close(); await h.queue.close(); h.db.close(); await rm(h.directory, { recursive: true, force: true }) }
})

test('a task can be paused while its fixed engine is unavailable, but cannot resume until it is ready', async () => {
  const h = await fixture()
  try {
    const schedule = h.schedules.create(body(h.session.id, { enabled: true, startAt: new Date(Date.now() + 60000).toISOString() }))
    analysisEngine.descriptor.ready = false
    const paused = h.schedules.update(schedule.id, { enabled: false })
    assert.equal(paused.enabled, false)
    assert.throws(() => h.schedules.update(schedule.id, { enabled: true }), /不可用|not available/)
    assert.equal(h.schedules.list()[0]!.enabled, false)
  } finally { analysisEngine.descriptor.ready = true; h.schedules.close(); await h.queue.close(); h.db.close(); await rm(h.directory, { recursive: true, force: true }) }
})

test('overdue repeating occurrences are recorded once and do not replay on later timer ticks', async () => {
  const h = await fixture()
  try {
    const due = new Date(Date.now() - 125000).toISOString()
    const schedule = h.schedules.create(body(h.session.id, { enabled: true, startAt: new Date(Date.now() + 60000).toISOString(), mode: 'repeat', intervalMinutes: 1, maxRuns: 10 }))
    h.schedules.start()
    const stored = h.db.setting<Schedule[]>('schedules.v1', [])[0]!
    h.db.setSetting('schedules.v1', [{ ...stored, nextRunAt: due }])
    await until(() => h.schedules.list()[0]!.runCount >= 3)
    await wait(550)
    const current = h.schedules.list()[0]!
    assert.equal(h.db.detail(h.session.id).turns.length, 0)
    assert.equal(current.runCount, 3)
    assert.equal(current.nextRunAt, new Date(Date.parse(due) + 180000).toISOString())
    assert.equal(current.lastRun?.status, 'skipped')
    assert.equal(current.enabled, true)
    assert.deepEqual(current.history.map(run => run.scheduledFor), [due, new Date(Date.parse(due) + 60000).toISOString(), new Date(Date.parse(due) + 120000).toISOString()])
    assert.ok(current.history.every(run => run.status === 'skipped'))
  } finally { h.schedules.close(); await h.queue.close(); h.db.close(); await rm(h.directory, { recursive: true, force: true }) }
})

test('startup records bounded missed history and a second restart does not replay it', async () => {
  const h = await fixture()
  let originalClosed = false
  try {
    const schedule = h.schedules.create(body(h.session.id, { enabled: true, startAt: new Date(Date.now() + 60000).toISOString(), mode: 'repeat', intervalMinutes: 1, maxRuns: 30 }))
    const due = new Date(Date.now() - 26 * 60000).toISOString()
    const stored = h.db.setting<Schedule[]>('schedules.v1', [])[0]!
    h.db.setSetting('schedules.v1', [{ ...stored, nextRunAt: due }])
    h.schedules.close(); await h.queue.close(); h.db.close(); originalClosed = true

    const reopened = new Repository(join(h.directory, 'state.sqlite'))
    const firstRestart = new Schedules(reopened, adapters, () => {})
    firstRestart.start()
    const afterFirst = firstRestart.list()[0]!
    assert.equal(afterFirst.id, schedule.id)
    assert.equal(afterFirst.runCount, 27)
    assert.equal(afterFirst.history.length, 20)
    assert.equal(afterFirst.history[0]!.scheduledFor, new Date(Date.parse(due) + 7 * 60000).toISOString())
    assert.equal(afterFirst.history.at(-1)!.scheduledFor, new Date(Date.parse(due) + 26 * 60000).toISOString())
    assert.ok(afterFirst.history.every(run => run.status === 'skipped'))
    assert.equal(reopened.detail(h.session.id).turns.length, 0)
    firstRestart.close(); reopened.close()

    const reopenedAgain = new Repository(join(h.directory, 'state.sqlite'))
    const secondRestart = new Schedules(reopenedAgain, adapters, () => {})
    secondRestart.start()
    await wait(30)
    assert.equal(secondRestart.list()[0]!.runCount, 27)
    assert.equal(secondRestart.list()[0]!.history.length, 20)
    assert.equal(reopenedAgain.detail(h.session.id).turns.length, 0)
    secondRestart.close(); reopenedAgain.close()
  } finally {
    h.schedules.close()
    if (!originalClosed) { await h.queue.close(); h.db.close() }
    await rm(h.directory, { recursive: true, force: true })
  }
})

test('a schedule created before its due time skips the occurrence if the host starts after it', async () => {
  const h = await fixture()
  try {
    h.schedules.create(body(h.session.id, { enabled: true, startAt: new Date(Date.now() + 40).toISOString() }))
    await wait(70)
    h.schedules.start()
    await until(() => h.schedules.list()[0]!.lastRun?.status === 'skipped')
    assert.equal(h.db.detail(h.session.id).turns.length, 0)
    assert.equal(h.schedules.list()[0]!.enabled, false)
  } finally { h.schedules.close(); await h.queue.close(); h.db.close(); await rm(h.directory, { recursive: true, force: true }) }
})

test('repeats advance from their scheduled occurrence, stop at maxRuns, and can be paused and resumed', async () => {
  const h = await fixture()
  try {
    const firstAt = new Date(Date.now() + 50).toISOString()
    const schedule = h.schedules.create(body(h.session.id, { enabled: true, startAt: firstAt, mode: 'repeat', intervalMinutes: 1, maxRuns: 2 }))
    h.schedules.start()
    await until(() => h.db.detail(h.session.id).turns.length === 1)
    let current = h.schedules.list()[0]!
    assert.equal(current.enabled, true)
    assert.equal(current.runCount, 1)
    assert.equal(current.nextRunAt, new Date(Date.parse(firstAt) + 60000).toISOString())
    await until(() => h.schedules.list()[0]!.history[0]?.status === 'completed')
    h.schedules.update(schedule.id, { enabled: false })
    assert.equal(h.schedules.list()[0]!.enabled, false)
    h.schedules.update(schedule.id, { enabled: true })
    current = h.schedules.list()[0]!
    h.schedules.update(schedule.id, { startAt: new Date(Date.now() + 30).toISOString(), costAcknowledged: true })
    await until(() => h.db.detail(h.session.id).turns.length === 2)
    await until(() => h.schedules.list()[0]!.history.length === 2 && h.schedules.list()[0]!.history.every(run => run.status === 'completed'))
    current = h.schedules.list()[0]!
    assert.equal(current.runCount, 2)
    assert.equal(current.enabled, false)
  } finally { h.schedules.close(); await h.queue.close(); h.db.close(); await rm(h.directory, { recursive: true, force: true }) }
})

test('an occurrence skips rather than queues behind existing work and reports the observed turn state', async () => {
  const h = await fixture()
  try {
    h.db.enqueue(h.session.id, 'Existing work', 'local', 'existing-work', 600, undefined, 'diagnostic')
    h.schedules.create(body(h.session.id, { enabled: true, startAt: new Date(Date.now() + 30).toISOString() }))
    h.schedules.start()
    await until(() => h.schedules.list()[0]!.lastRun?.status === 'skipped')
    assert.equal(h.db.detail(h.session.id).turns.length, 1)
    assert.match(h.schedules.list()[0]!.lastRun!.error!, /忙|运行|队列/)
  } finally { h.schedules.close(); await h.queue.close(); h.db.close(); await rm(h.directory, { recursive: true, force: true }) }
})
