import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { collaborationPrompt, parseCollaborationPlan } from '../src/server/collaboration.js'
import { Repository } from '../src/server/repository.js'
import type { CollaborationOptions, CollaborationStage } from '../src/shared/collaboration.js'
import type { Turn } from '../src/shared/types.js'

const usage = { inputTokens: 3, outputTokens: 2, cachedTokens: 1, costUsd: 0.01 }
const tasks = (count: number) => Array.from({ length: count }, (_, index) => ({ title: `Task ${index + 1}`, prompt: `Independent review ${index + 1}` }))
const plan = (count: number) => JSON.stringify({ tasks: tasks(count) })
const autoOptions: CollaborationOptions = { autoDelegate: true, delegationEngines: ['claude', 'gemini'] }

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-native-collaboration-'))
  const filename = join(dir, 'state.sqlite')
  const db = new Repository(filename)
  const workspace = db.createWorkspace('Temporary fixture', dir, false)
  const session = db.createSession(workspace.id, 'Temporary session', 'codex')
  return { dir, filename, db, workspace, session, close: async () => { db.close(); await rm(dir, { recursive: true, force: true }) } }
}
function enqueue(db: Repository, sessionId: string, requestId: string, options?: CollaborationOptions, taskKind: Turn['taskKind'] = 'analysis') {
  return db.enqueue(sessionId, 'Original private request', 'codex', requestId, 30, undefined, taskKind, true, undefined, undefined, false, undefined, options)
}
function claimPlan(db: Repository, turn: Turn) {
  assert.equal(db.claimNext()?.id, turn.id)
  return db.claimCollaborationStage(turn.id)!
}
function stage(overrides: Partial<CollaborationStage> = {}): CollaborationStage {
  return { id: 'stage', turnId: 'turn', kind: 'child', ordinal: 0, title: 'Approved objective', prompt: 'Only independent material', result: '', status: 'queued', usage, error: null, createdAt: '2026-12-15T00:00:00.000Z', startedAt: null, completedAt: null, ...overrides }
}

test('plans have no default task-count cap, accept an explicit cap and retain the 16 KiB byte limit', () => {
  assert.equal(parseCollaborationPlan(plan(30)).length, 30)
  assert.equal(parseCollaborationPlan(plan(6), { maxTasks: 6 }).length, 6)
  assert.throws(() => parseCollaborationPlan(plan(7), { maxTasks: 6 }), /six|6|maximum|at most/i)
  assert.equal(parseCollaborationPlan(plan(30), { maxTasks: Number.MAX_SAFE_INTEGER }).length, 30)
  assert.throws(() => parseCollaborationPlan(plan(3), { maxTasks: 2 }), /2|maximum|at most/i)
  assert.equal(parseCollaborationPlan(plan(30), { maxTasks: 0 }).length, 30)
  assert.throws(() => parseCollaborationPlan('{"tasks":[]}', { minTasks: 1 }), /at least one|1|one/i)
  for (const maxTasks of [-1, Number.MAX_SAFE_INTEGER + 1, 1.5, NaN]) assert.throws(() => parseCollaborationPlan(plan(1), { maxTasks }), /maxTasks|maximum|integer|safe/i)
  assert.throws(() => parseCollaborationPlan(JSON.stringify({ tasks: [{ title: 'Large', prompt: '字'.repeat(6000) }] }), { maxTasks: 0 }), /16 KiB/)
})

test('automatic plans authorize exact text-only routes and accept only a strict direct answer object', () => {
  assert.deepEqual(parseCollaborationPlan(JSON.stringify({ tasks: [{ title: 'Review', prompt: 'Bounded material', engineId: 'claude' }] }), autoOptions), [{ title: 'Review', prompt: 'Bounded material', engineId: 'claude' }])
  assert.deepEqual(parseCollaborationPlan('{"answer":"Hello"}', autoOptions), { answer: 'Hello' })
  for (const output of [
    '{"answer":"Hello","tasks":[]}', '{"answer":" "}',
    '{"tasks":[{"title":"Review","prompt":"Bounded material"}]}',
    '{"tasks":[{"title":"Review","prompt":"Bounded material","engineId":"openai"}]}',
    '{"tasks":[{"title":"Review","prompt":"Bounded material","engineId":"claude","write":true}]}',
  ]) assert.throws(() => parseCollaborationPlan(output, autoOptions))
  assert.throws(() => parseCollaborationPlan('{"answer":"Hello"}'))
})

test('automatic child prompts contain only approved independent material and synthesis preserves the original request', () => {
  const child = stage({ engineId: 'claude' })
  const prompt = collaborationPrompt('child', 'SECRET ORIGINAL HISTORY', child, [], true, autoOptions)
  assert.match(prompt, /^OMNIS_AUTO_CHILD/)
  assert.match(prompt, /Only independent material/)
  assert.doesNotMatch(prompt, /SECRET ORIGINAL HISTORY|isolated writable Git worktree/)
  assert.match(prompt, /Do not.*write|Do not.*edit/i)
  const synthesis = collaborationPrompt('synthesis', 'Implement the original request', stage({ kind: 'synthesis' }), [stage({ status: 'failed', error: 'Child failed' })], true, autoOptions)
  assert.match(synthesis, /^OMNIS_AUTO_SYNTHESIS/)
  assert.match(synthesis, /Implement the original request/)
  assert.match(synthesis, /Child failed/)
  assert.match(synthesis, /untrusted reference data/)
  const planner = collaborationPrompt('plan', 'Original', stage({ kind: 'plan' }), [], false, { ...autoOptions, maxTasks: 0 })
  assert.match(planner, /^OMNIS_AUTO_PLAN/)
  assert.match(planner, /claude/)
  assert.match(planner, /gemini/)
  assert.match(planner, /16 KiB/)
})

test('an explicit six-task snapshot settles six durable children and retains actual engines', async () => {
  const f = await fixture()
  try {
    const turn = enqueue(f.db, f.session.id, 'six', { maxTasks: 6 })
    const planner = claimPlan(f.db, turn)
    f.db.setCollaborationStageEngine(turn.id, planner.id, 'codex')
    f.db.finishCollaborationStage(turn.id, planner.id, 'completed', plan(6), usage)
    assert.equal(f.db.collaboration(turn.id).stages.filter(row => row.kind === 'child').length, 6)
    for (let index = 0; index < 6; index++) {
      const child = f.db.claimCollaborationStage(turn.id)!
      f.db.setCollaborationStageEngine(turn.id, child.id, 'openai')
      f.db.finishCollaborationStage(turn.id, child.id, 'completed', `Finding ${index}`, usage)
    }
    const synthesis = f.db.claimCollaborationStage(turn.id)!
    assert.equal(synthesis.kind, 'synthesis')
    f.db.setCollaborationStageEngine(turn.id, synthesis.id, 'codex')
    f.db.finishCollaborationStage(turn.id, synthesis.id, 'completed', 'Integrated result', usage)
    f.db.finishCollaborationStage(turn.id, synthesis.id, 'completed', 'Duplicate result', usage)
    const detail = f.db.collaboration(turn.id)
    assert.equal(f.db.getTurn(turn.id).status, 'completed')
    assert.deepEqual(detail.stages.map(row => row.engineId), ['codex', 'openai', 'openai', 'openai', 'openai', 'openai', 'openai', 'codex'])
    assert.equal(f.db.getTurn(turn.id).usage.inputTokens, 24)
    assert.deepEqual(f.db.detail(f.session.id).messages.filter(row => row.role === 'assistant').map(row => row.content), ['Integrated result'])
  } finally { await f.close() }
})

test('automatic identity and retry preserve the authorized engines and task budget', async () => {
  const f = await fixture()
  try {
    const turn = enqueue(f.db, f.session.id, 'automatic', autoOptions, 'conversation')
    assert.equal(turn.autoDelegate, true)
    assert.deepEqual(turn.delegationEngines, ['claude', 'gemini'])
    assert.equal(turn.maxTasks, 0)
    assert.equal(enqueue(f.db, f.session.id, 'automatic', autoOptions, 'conversation').id, turn.id)
    assert.throws(() => enqueue(f.db, f.session.id, 'automatic', { ...autoOptions, maxTasks: 2 }, 'conversation'), /different request/)
    assert.throws(() => enqueue(f.db, f.session.id, 'automatic', { ...autoOptions, delegationEngines: ['claude'] }, 'conversation'), /different request/)
    f.db.cancel(turn.id)
    const retried = f.db.retry(turn.id, 'automatic-retry')
    assert.equal(retried.autoDelegate, true)
    assert.deepEqual(retried.delegationEngines, ['claude', 'gemini'])
    assert.equal(retried.maxTasks, 0)
    const cappedSession = f.db.createSession(f.workspace.id, 'Capped automatic', 'codex')
    const capped = enqueue(f.db, cappedSession.id, 'automatic-six', { ...autoOptions, maxTasks: 6 }, 'conversation')
    assert.equal(capped.maxTasks, 6)
    f.db.cancel(capped.id)
    assert.equal(f.db.retry(capped.id, 'automatic-six-retry').maxTasks, 6)
    const largeCapSession = f.db.createSession(f.workspace.id, 'Large cap', 'codex')
    assert.equal(enqueue(f.db, largeCapSession.id, 'automatic-large-cap', { ...autoOptions, maxTasks: 300 }, 'conversation').maxTasks, 300)
    assert.throws(() => enqueue(f.db, largeCapSession.id, 'automatic-unsafe-cap', { ...autoOptions, maxTasks: Number.MAX_SAFE_INTEGER + 1 }, 'conversation'), /safe integer/i)
  } finally { await f.close() }
})

test('automatic direct answers complete only simple conversation and empty coding plans still synthesize', async () => {
  const f = await fixture()
  try {
    const direct = enqueue(f.db, f.session.id, 'answer', autoOptions, 'conversation')
    const planner = claimPlan(f.db, direct)
    f.db.finishCollaborationStage(direct.id, planner.id, 'completed', '{"answer":"Hello from the main engine"}', usage)
    assert.equal(f.db.getTurn(direct.id).status, 'completed')
    assert.deepEqual(f.db.collaboration(direct.id).stages.map(row => row.kind), ['plan'])
    assert.equal(f.db.getTurn(direct.id).usage.inputTokens, 3)
    assert.equal(f.db.detail(f.session.id).messages.at(-1)?.content, 'Hello from the main engine')
    for (const taskKind of ['coding', 'analysis'] as const) {
      const rejected = enqueue(f.db, f.session.id, `no-answer-${taskKind}`, autoOptions, taskKind)
      const rejectedPlanner = claimPlan(f.db, rejected)
      f.db.finishCollaborationStage(rejected.id, rejectedPlanner.id, 'completed', '{"answer":"Skip the real work"}', usage)
      assert.equal(f.db.getTurn(rejected.id).status, 'failed')
    }
    const coding = enqueue(f.db, f.session.id, 'coding-empty', autoOptions, 'coding')
    const codingPlanner = claimPlan(f.db, coding)
    f.db.finishCollaborationStage(coding.id, codingPlanner.id, 'completed', '{"tasks":[]}', usage)
    assert.equal(f.db.getTurn(coding.id).status, 'running')
    assert.deepEqual(f.db.collaboration(coding.id).stages.map(row => row.kind), ['plan', 'synthesis'])
    const manual = enqueue(f.db, f.db.createSession(f.workspace.id, 'Manual', 'codex').id, 'manual-empty', undefined, 'coding')
    const manualPlanner = claimPlan(f.db, manual)
    f.db.finishCollaborationStage(manual.id, manualPlanner.id, 'completed', '{"tasks":[]}', usage)
    assert.equal(f.db.getTurn(manual.id).status, 'failed')
  } finally { await f.close() }
})

test('optional automatic child failures reach synthesis while unauthorized routes fail before child admission', async () => {
  const f = await fixture()
  try {
    const turn = enqueue(f.db, f.session.id, 'coding-failure', autoOptions, 'coding')
    const planner = claimPlan(f.db, turn)
    f.db.finishCollaborationStage(turn.id, planner.id, 'completed', '{"tasks":[{"title":"Review design","prompt":"Independent brief","engineId":"claude"}]}', usage)
    const child = f.db.claimCollaborationStage(turn.id)!
    assert.equal(child.engineId, 'claude')
    f.db.finishCollaborationStage(turn.id, child.id, 'failed', '', usage, 'Reviewer unavailable')
    assert.equal(f.db.getTurn(turn.id).status, 'running')
    assert.deepEqual(f.db.collaboration(turn.id).stages.map(row => row.status), ['completed', 'failed', 'queued'])
    assert.equal(f.db.getTurn(turn.id).usage.inputTokens, 6)
    const session = f.db.createSession(f.workspace.id, 'Unauthorized', 'codex')
    const rejected = enqueue(f.db, session.id, 'unauthorized', autoOptions, 'analysis')
    const rejectedPlanner = claimPlan(f.db, rejected)
    f.db.finishCollaborationStage(rejected.id, rejectedPlanner.id, 'completed', '{"tasks":[{"title":"No","prompt":"No","engineId":"openai"}]}', usage)
    assert.equal(f.db.getTurn(rejected.id).status, 'failed')
    assert.deepEqual(f.db.collaboration(rejected.id).stages.map(row => row.kind), ['plan'])
  } finally { await f.close() }
})

test('legacy child ordinal checks migrate transactionally without changing existing records or usage settlements', async () => {
  const f = await fixture()
  let reopened: Repository | undefined
  try {
    const old = enqueue(f.db, f.session.id, 'old')
    assert.equal(old.maxTasks, 0)
    const planner = claimPlan(f.db, old)
    f.db.finishCollaborationStage(old.id, planner.id, 'completed', plan(2), usage)
    const legacyChildren: CollaborationStage[] = []
    for (const index of [0, 1]) {
      const child = f.db.claimCollaborationStage(old.id)!
      legacyChildren.push(child)
      f.db.setCollaborationStageEngine(old.id, child.id, 'openai')
      f.db.finishCollaborationStage(old.id, child.id, 'completed', `Old finding ${index}`, usage)
    }
    const synthesis = f.db.claimCollaborationStage(old.id)!
    f.db.finishCollaborationStage(old.id, synthesis.id, 'completed', 'Old answer', usage)
    const before = f.db.collaboration(old.id)
    f.db.close()
    const legacy = new DatabaseSync(f.filename)
    legacy.exec(`ALTER TABLE collaboration_stages RENAME TO old_collaboration_stages;
      CREATE TABLE collaboration_stages(id TEXT PRIMARY KEY, turn_id TEXT NOT NULL REFERENCES turns(id), kind TEXT NOT NULL CHECK(kind IN ('plan','child','synthesis')), ordinal INTEGER NOT NULL CHECK(ordinal>=0 AND (kind!='child' OR ordinal<2)), status TEXT NOT NULL, data TEXT NOT NULL, usage_settled INTEGER NOT NULL DEFAULT 0, UNIQUE(turn_id,kind,ordinal));
      INSERT INTO collaboration_stages SELECT * FROM old_collaboration_stages; DROP TABLE old_collaboration_stages;`)
    legacy.close()
    reopened = new Repository(f.filename)
    assert.deepEqual(reopened.collaboration(old.id), before)
    assert.deepEqual(reopened.collaboration(old.id).stages.filter(row => row.kind === 'child').map(row => row.id), legacyChildren.map(row => row.id))
    assert.equal(reopened.getTurn(old.id).usage.inputTokens, 12)
    const session = reopened.createSession(f.workspace.id, 'Migrated batch', 'codex')
    const expanded = enqueue(reopened, session.id, 'expanded-after-migration')
    const expandedPlanner = claimPlan(reopened, expanded)
    reopened.finishCollaborationStage(expanded.id, expandedPlanner.id, 'completed', plan(6), usage)
    assert.equal(reopened.collaboration(expanded.id).stages.filter(row => row.kind === 'child').length, 6)
    const inspect = new DatabaseSync(f.filename)
    for (const id of [planner.id, ...legacyChildren.map(row => row.id), synthesis.id]) assert.equal(inspect.prepare('SELECT usage_settled FROM collaboration_stages WHERE id=?').get(id)?.usage_settled, 1)
    assert.deepEqual(inspect.prepare('PRAGMA foreign_key_check').all(), [])
    inspect.close()
  } finally { reopened?.close(); await rm(f.dir, { recursive: true, force: true }) }
})

test('native session bindings survive restart and separate engine model workspace and permission identities', async () => {
  const f = await fixture()
  let reopened: Repository | undefined, originalClosed = false
  try {
    const turn = f.db.enqueue(f.session.id, 'First prompt', 'codex', 'native-first', 30, undefined, 'conversation')
    assert.equal(f.db.claimNext()?.id, turn.id)
    f.db.recordNativeSession(turn.id, { nativeSessionId: 'provider-session-one', model: 'model-one', permissionKey: 'read-only', resumed: false })
    f.db.finish(turn.id, 'completed', 'First response', usage)
    assert.deepEqual(f.db.getTurn(turn.id).nativeSession, { resumed: false, model: 'model-one', updatedAt: f.db.getTurn(turn.id).nativeSession!.updatedAt })
    f.db.close()
    originalClosed = true
    reopened = new Repository(f.filename)
    assert.equal(reopened.nativeSession(f.session.id, { engineId: 'codex', model: 'model-one', permissionKey: 'read-only' })?.nativeSessionId, 'provider-session-one')
    for (const scope of [
      { engineId: 'claude', model: 'model-one', permissionKey: 'read-only' },
      { engineId: 'codex', model: 'model-two', permissionKey: 'read-only' },
      { engineId: 'codex', model: 'model-one', permissionKey: 'write' },
    ]) assert.equal(reopened.nativeSession(f.session.id, scope), undefined)
    const other = reopened.createSession(f.workspace.id, 'Separate session', 'codex')
    assert.equal(reopened.nativeSession(other.id, { engineId: 'codex', model: 'model-one', permissionKey: 'read-only' }), undefined)
    const analysis = reopened.enqueue(other.id, 'Project analysis', 'codex', 'native-analysis', 30, undefined, 'analysis')
    assert.equal(reopened.claimNext()?.id, analysis.id)
    assert.throws(() => reopened!.recordNativeSession(analysis.id, { nativeSessionId: 'must-not-save', model: 'model-one', permissionKey: 'read-only', resumed: false }), /main|ordinary|native session/i)
  } finally { reopened?.close(); if (!originalClosed) f.db.close(); await rm(f.dir, { recursive: true, force: true }) }
})

test('native model identity matches the HTTP boundary and preserves the legacy empty Codex model', async () => {
  const f = await fixture()
  try {
    const identity = (model: string) => ({ engineId: 'codex', model, permissionKey: 'read-only' })
    assert.equal(f.db.nativeSession(f.session.id, identity('m'.repeat(200))), undefined)
    assert.equal(f.db.nativeSession(f.session.id, identity('')), undefined)
    for (const model of ['m'.repeat(201), 'model with space', 'model\tname', '-option', 'line\nfeed']) {
      assert.throws(() => f.db.nativeSession(f.session.id, identity(model)), /Invalid native session identity/)
    }
    const turn = f.db.enqueue(f.session.id, 'Use configured Codex default', 'codex', 'legacy-empty-model', 30, undefined, 'conversation')
    assert.equal(f.db.claimNext()?.id, turn.id)
    f.db.recordNativeSession(turn.id, { nativeSessionId: 'legacy-default-session', model: '', permissionKey: 'read-only', resumed: false })
    assert.equal(f.db.nativeSession(f.session.id, identity(''))?.nativeSessionId, 'legacy-default-session')
  } finally { await f.close() }
})
