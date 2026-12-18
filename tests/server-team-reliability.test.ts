import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Repository } from '../src/server/repository.js'
import { Scheduler } from '../src/server/queue.js'
import { collaborationPrompt, parseCollaborationPlan } from '../src/server/collaboration.js'
import type { EngineAdapter, ExecutionRequest, ExecutionResult } from '../src/server/engines.js'
import type { CollaborationStage } from '../src/shared/collaboration.js'

const usage = { inputTokens: 3, outputTokens: 2, cachedTokens: 1, costUsd: 0.01 }
const options = { autoDelegate: true as const, delegationEngines: ['claude' as const] }
const task = (id: string, overrides: Record<string, unknown> = {}) => ({ id, title: id, prompt: `Authorized material for ${id}`, engineId: 'claude', ...overrides })
const until = async (condition: () => boolean) => {
  const deadline = Date.now() + 3000
  while (!condition() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5))
  assert.ok(condition(), 'team reliability fixture did not settle')
}
async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-team-reliability-')), filename = join(dir, 'state.sqlite')
  const db = new Repository(filename), workspace = db.createWorkspace('Fixture', dir, false), session = db.createSession(workspace.id, 'Fixture', 'codex')
  return { dir, filename, db, workspace, session, close: async () => { db.close(); await rm(dir, { force: true, recursive: true }) } }
}
function enqueue(f: Awaited<ReturnType<typeof fixture>>) {
  return f.db.enqueue(f.session.id, 'Produce one checked answer', 'codex', crypto.randomUUID(), 30, undefined, 'analysis', true, undefined, undefined, false, undefined, options)
}
function planned(f: Awaited<ReturnType<typeof fixture>>, tasks: unknown[]) {
  const turn = enqueue(f); assert.equal(f.db.claimNext()?.id, turn.id)
  const stage = f.db.claimCollaborationStage(turn.id)!
  f.db.finishCollaborationStage(turn.id, stage.id, 'completed', JSON.stringify({ tasks }), usage)
  return turn
}
function adapter(id: string, execute: (request: ExecutionRequest) => Promise<ExecutionResult>): EngineAdapter {
  return { descriptor: { id, name: id, description: 'Offline fixture', ready: true, capabilities: { steer: false, tools: true, write: true, fileWrite: true, shellExec: true, projectRead: true, nativeSession: true, nativeChat: true, textDelegation: true, maxContextChars: 400000 } }, execute }
}

test('consultation plans validate bounded dependencies and reject cycles before admitting work', () => {
  const tasks = [task('source', { required: true, materialScope: 'approved extract only', deliverable: 'number with citation' }), task('review', { dependsOn: ['source'] })]
  assert.deepEqual(parseCollaborationPlan(JSON.stringify({ tasks }), options), tasks)
  for (const invalid of [
    [task('same'), task('same')],
    [task('a', { dependsOn: ['missing'] })],
    [task('a', { dependsOn: ['a'] })],
    [task('a', { dependsOn: ['b'] }), task('b', { dependsOn: ['a'] })],
    [task('a', { required: 'yes' })],
  ]) assert.throws(() => parseCollaborationPlan(JSON.stringify({ tasks: invalid }), options), /depend|cycle|duplicate|required/i)
})

test('optional failure preserves independent work, blocks dependents and reaches one synthesis', async () => {
  const f = await fixture()
  try {
    const turn = planned(f, [task('source'), task('dependent', { dependsOn: ['source'] }), task('independent')])
    assert.equal(f.db.getTurn(turn.id).status, 'running')
    const source = f.db.claimCollaborationStage(turn.id)!, independent = f.db.claimCollaborationStage(turn.id)!
    assert.equal(source.title, 'source'); assert.equal(independent.title, 'independent')
    f.db.finishCollaborationStage(turn.id, source.id, 'failed', '', usage, 'Optional source unavailable')
    assert.equal(f.db.getTurn(turn.id).status, 'running')
    const blocked = f.db.collaboration(turn.id).stages.find(stage => stage.title === 'dependent')!
    assert.equal(blocked.status, 'failed'); assert.equal(blocked.startedAt, null)
    assert.deepEqual(blocked.blockedBy, ['source'])
    f.db.finishCollaborationStage(turn.id, independent.id, 'completed', 'Checked independent finding', usage)
    const synthesis = f.db.claimCollaborationStage(turn.id)!
    assert.equal(synthesis.kind, 'synthesis')
    f.db.finishCollaborationStage(turn.id, synthesis.id, 'completed', 'Answer with the optional gap disclosed', usage)
    assert.equal(f.db.getTurn(turn.id).status, 'completed')
    assert.equal(f.db.getTurn(turn.id).collaborationOutcome, undefined)
    assert.equal(f.db.getTurn(turn.id).usage.inputTokens, 12)
    assert.equal(f.db.collaboration(turn.id).stages.filter(stage => stage.kind === 'synthesis').length, 1)
  } finally { await f.close() }
})

test('required missing evidence cannot become an apparently complete final answer', async () => {
  const f = await fixture()
  try {
    const turn = planned(f, [task('critical source', { id: 'source', required: true })])
    const child = f.db.claimCollaborationStage(turn.id)!
    f.db.finishCollaborationStage(turn.id, child.id, 'failed', '', usage, 'Original data missing')
    const synthesis = f.db.claimCollaborationStage(turn.id)!
    assert.equal(synthesis.kind, 'synthesis')
    f.db.finishCollaborationStage(turn.id, synthesis.id, 'completed', 'Available independent observations', usage)
    assert.equal(f.db.getTurn(turn.id).collaborationOutcome, 'partial')
    assert.equal(f.db.collaboration(turn.id).outcome, 'partial')
    assert.match(f.db.detail(f.session.id).messages.at(-1)!.content, /部分结果.*critical source.*Original data missing/s)
  } finally { await f.close() }
})

test('dependency results are sent only to declared consumers and conflicting claims require original sources', () => {
  const base = { id: 'child', turnId: 'turn', kind: 'child', ordinal: 0, title: 'Consumer', prompt: 'Bounded consumer objective', result: '', status: 'queued', usage, error: null, createdAt: '', startedAt: null, completedAt: null } as CollaborationStage
  const sources: CollaborationStage[] = [{ ...base, id: 'a', taskId: 'source', result: 'Approved dependency receipt', status: 'completed' }, { ...base, id: 'b', taskId: 'private', result: 'Unrelated private result', status: 'completed' }]
  const prompt = collaborationPrompt('child', 'PRIVATE ORIGINAL REQUEST', { ...base, dependsOn: ['source'] }, sources, false, options)
  assert.match(prompt, /Approved dependency receipt/); assert.doesNotMatch(prompt, /Unrelated private result|PRIVATE ORIGINAL REQUEST/)
  assert.match(collaborationPrompt('synthesis', 'Check contradictory totals', base, sources, false, options), /original source|original material/i)
})

test('restart retry retains completed consultations without rerunning the planner or charging reuse twice', async () => {
  const f = await fixture(); let reopened: Repository | undefined, closed = false
  try {
    const turn = planned(f, [task('done'), task('pending')])
    const done = f.db.claimCollaborationStage(turn.id)!
    f.db.finishCollaborationStage(turn.id, done.id, 'completed', 'Verified durable receipt', usage)
    const interrupted = f.db.claimCollaborationStage(turn.id)!
    f.db.interruptRunning('Daemon restarted')
    f.db.close(); closed = true; reopened = new Repository(f.filename)
    const retry = reopened.retry(turn.id, 'retry-after-restart')
    assert.equal(reopened.retry(turn.id, 'retry-after-restart').id, retry.id)
    assert.equal(reopened.claimNext()?.id, retry.id)
    const retained = reopened.collaboration(retry.id).stages.find(stage => stage.title === 'done')!
    assert.equal(retained.result, 'Verified durable receipt'); assert.equal(retained.status, 'completed')
    assert.deepEqual(retained.reusedFrom, { turnId: turn.id, stageId: done.id })
    const next = reopened.claimCollaborationStage(retry.id)!
    assert.equal(next.title, 'pending'); assert.equal(next.kind, 'child')
    reopened.finishCollaborationStage(turn.id, interrupted.id, 'completed', 'Stale result', usage)
    assert.equal(reopened.collaboration(retry.id).stages.find(stage => stage.title === 'pending')!.result, '')
    reopened.finishCollaborationStage(retry.id, next.id, 'completed', 'Fresh receipt', usage)
    const synthesis = reopened.claimCollaborationStage(retry.id)!
    reopened.finishCollaborationStage(retry.id, synthesis.id, 'completed', 'Single answer', usage)
    assert.equal(reopened.getTurn(retry.id).usage.inputTokens, 6)
    assert.equal(reopened.collaboration(retry.id).totalUsage!.inputTokens, 15)
  } finally { reopened?.close(); if (!closed) f.db.close(); await rm(f.dir, { force: true, recursive: true }) }
})

test('completion hook runs once for a finished root and hook failure preserves the answer', async () => {
  const f = await fixture(), completed: string[] = []
  const codex = adapter('codex', async request => ({ content: request.prompt.startsWith('OMNIS_AUTO_PLAN') ? JSON.stringify({ tasks: [task('review')] }) : 'Final checked answer', usage }))
  const claude = adapter('claude', async () => ({ content: 'Bounded finding', usage }))
  const queue = new Scheduler(f.db, new Map([['codex', codex], ['claude', claude]]), undefined, undefined, { afterComplete: async turn => { completed.push(turn.id); throw new Error('Output storage unavailable') } })
  try {
    f.db.setSetting('delegationEngines', ['claude'])
    const turn = enqueue(f); queue.notify(); await until(() => queue.isIdle())
    queue.notify(); await until(() => queue.isIdle())
    assert.deepEqual(completed, [turn.id]); assert.equal(f.db.getTurn(turn.id).status, 'completed')
    assert.equal(f.db.detail(f.session.id).messages.at(-1)!.content, 'Final checked answer')
  } finally { await queue.close(); await f.close() }
})

test('task recall is bound once and refreshed notes reach the resumed native session', async () => {
  const f = await fixture(), requests: ExecutionRequest[] = [], claims: string[] = []
  const codex = adapter('codex', async request => { requests.push(request); return { content: 'Answer', usage, nativeSessionId: 'native-session' } })
  const queue = new Scheduler(f.db, new Map([['codex', codex]]), undefined, undefined, {
    taskRecall: (_workspace, _session, turnId) => { claims.push(turnId) },
    memoryContext: (_workspace, _query, _session, turnId) => `Current task ${turnId}; withdrawn old preference must no longer apply`,
  })
  try {
    const first = f.db.enqueue(f.session.id, 'First request', 'codex', 'recall-first', 30, undefined, 'conversation')
    queue.notify(); await until(() => queue.isIdle())
    const second = f.db.enqueue(f.session.id, 'Next request', 'codex', 'recall-next', 30, undefined, 'conversation')
    queue.notify(); await until(() => queue.isIdle())
    assert.deepEqual(claims, [first.id, second.id])
    assert.equal(requests[1]!.nativeSessionId, 'native-session')
    assert.match(requests[1]!.nativePrompt!, new RegExp(second.id)); assert.match(requests[1]!.nativePrompt!, /withdrawn old preference/)
    assert.doesNotMatch(requests[1]!.nativePrompt!, new RegExp(first.id))
  } finally { await queue.close(); await f.close() }
})

test('local actions finish before model capture and cannot fall back to a provider', async () => {
  for (const mode of ['reply', 'unavailable', 'error'] as const) {
    const f = await fixture(), effects: string[] = []
    const codex = adapter('codex', async () => { effects.push('provider'); throw new Error('Unexpected provider call') })
    const queue = new Scheduler(f.db, new Map([['codex', codex]]), undefined, () => { effects.push('instrument'); return { finish() {} } }, {
      localReply: () => { effects.push('local'); if (mode === 'error') throw new Error('Local storage unavailable'); return mode === 'reply' ? '已按本次要求保留。' : undefined },
      taskRecall: () => { effects.push('recall') }, beforeTurn: async () => { effects.push('background') }, afterComplete: async () => { effects.push('collection') },
    })
    try {
      const turn = f.db.enqueue(f.session.id, '这次记住这个要求', 'codex', 'local-' + mode, 30, undefined, 'conversation', false, undefined, undefined, false, undefined, undefined, undefined, undefined, 'memory')
      queue.notify(); await until(() => queue.isIdle())
      const done = f.db.getTurn(turn.id)
      assert.equal(done.status, mode === 'reply' ? 'completed' : 'failed')
      assert.deepEqual(done.usage, { inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0 })
      assert.deepEqual(effects, ['local'])
      if (mode === 'reply') assert.equal(f.db.detail(f.session.id).messages.at(-1)!.content, '已按本次要求保留。')
    } finally { await queue.close(); await f.close() }
  }
})

test('main provider file receipts are attached only while the matching task is running', async () => {
  const f = await fixture(); let late: ((path: string) => void) | undefined
  const codex = adapter('codex', async request => { late = request.onOutputFile; late?.('reports/weekly.md'); return { content: 'Saved weekly report', usage } })
  const queue = new Scheduler(f.db, new Map([['codex', codex]]))
  try {
    const turn = f.db.enqueue(f.session.id, 'Write the report file', 'codex', 'files', 30, undefined, 'coding')
    queue.notify(); await until(() => queue.isIdle())
    assert.deepEqual(f.db.getTurn(turn.id).outputFiles, ['reports/weekly.md'])
    late?.('reports/stale.md')
    assert.deepEqual(f.db.getTurn(turn.id).outputFiles, ['reports/weekly.md'])
  } finally { await queue.close(); await f.close() }
})

test('finite delegation budgets settle each stage before fanout and cap the next output', async () => {
  const f = await fixture(), children: ExecutionRequest[] = [], completed: string[] = []
  const codex = adapter('codex', async request => ({ content: request.prompt.startsWith('OMNIS_AUTO_PLAN') ? JSON.stringify({ tasks: [task('one'), task('two')] }) : 'Unexpected synthesis', usage }))
  const claude = adapter('claude', async request => { children.push(request); await new Promise(resolve => setTimeout(resolve, 5)); return { content: 'Finding', usage } })
  const queue = new Scheduler(f.db, new Map([['codex', codex], ['claude', claude]]), undefined, undefined, { afterComplete: async turn => { completed.push(turn.id) } })
  try {
    f.db.setSetting('delegationEngines', ['claude']); f.db.setSetting('delegationTokenBudget', 8)
    const turn = enqueue(f); queue.notify(); await until(() => queue.isIdle())
    assert.equal(f.db.getTurn(turn.id).status, 'failed'); assert.match(f.db.getTurn(turn.id).error!, /budget exhausted/i)
    assert.equal(children.length, 1); assert.equal(children[0]!.maxOutputTokens, 3)
    assert.equal(f.db.collaboration(turn.id).totalUsage!.inputTokens, 6); assert.deepEqual(completed, [])
  } finally { await queue.close(); await f.close() }
})

test('a retry cannot reset the settled budget or dispatch retained consultation work', async () => {
  const f = await fixture(), calls: string[] = []
  const codex = adapter('codex', async () => { calls.push('main'); return { content: 'Unexpected request', usage } })
  const claude = adapter('claude', async () => { calls.push('child'); return { content: 'Unexpected request', usage } })
  const queue = new Scheduler(f.db, new Map([['codex', codex], ['claude', claude]]))
  try {
    f.db.setSetting('delegationEngines', ['claude']); f.db.setSetting('delegationTokenBudget', 8)
    const first = planned(f, [task('pending')]), pending = f.db.claimCollaborationStage(first.id)!
    f.db.cancel(first.id)
    f.db.finishCollaborationStage(first.id, pending.id, 'failed', '', usage, 'Cancelled after actual generation')
    const retry = f.db.retry(first.id, 'budget-retry')
    queue.notify(); await until(() => queue.isIdle())
    assert.equal(f.db.getTurn(retry.id).status, 'failed'); assert.match(f.db.getTurn(retry.id).error!, /budget exhausted/i)
    assert.deepEqual(calls, []); assert.equal(f.db.collaboration(retry.id).totalUsage!.inputTokens, 6)
  } finally { await queue.close(); await f.close() }
})
