import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Repository } from '../src/server/repository.js'

test('persistent queue deduplicates requests and claims FIFO without overlapping a session', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-queue-'))
  const db = new Repository(join(dir, 'state.sqlite'))
  try {
    const w = db.createWorkspace('Temporary', dir, false)
    const a = db.createSession(w.id, 'A', 'local')
    const b = db.createSession(w.id, 'B', 'local')
    const first = db.enqueue(a.id, 'one', 'local', 'request-1')
    assert.equal(db.enqueue(a.id, 'one', 'local', 'request-1').id, first.id)
    assert.throws(() => db.enqueue(a.id, 'changed', 'local', 'request-1'), /different/i)
    const second = db.enqueue(a.id, 'two', 'local', 'request-2')
    const other = db.enqueue(b.id, 'other', 'local', 'request-3')
    assert.equal(db.claimNext()?.id, first.id)
    assert.equal(db.claimNext()?.id, other.id)
    assert.equal(db.claimNext(), null)
    db.finish(first.id, 'completed', 'actual result')
    assert.equal(db.claimNext()?.id, second.id)
    assert.equal(db.detail(a.id).messages.filter(m => m.role === 'user').length, 2)
  } finally { db.close(); await rm(dir, { recursive: true, force: true }) }
})

test('restart interrupts active work and blocks followups until an explicit retry runs first', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-recovery-'))
  const filename = join(dir, 'state.sqlite')
  let db = new Repository(filename)
  try {
    const w = db.createWorkspace('Temporary', dir, false)
    const s = db.createSession(w.id, 'Recovery', 'local')
    const first = db.enqueue(s.id, 'before restart', 'local', 'before')
    const follow = db.enqueue(s.id, 'followup', 'local', 'after')
    db.claimNext()
    db.close()
    db = new Repository(filename)
    assert.equal(db.getTurn(first.id).status, 'interrupted')
    assert.equal(db.claimNext(), null)
    const retry = db.retry(first.id, 'explicit-retry')
    assert.equal(db.retry(first.id, 'explicit-retry').id, retry.id)
    assert.equal(db.claimNext()?.id, retry.id)
    db.finish(retry.id, 'completed', 'retried')
    assert.equal(db.claimNext()?.id, follow.id)
    assert.equal(db.getTurn(first.id).usage.costUsd, null)
  } finally { db.close(); await rm(dir, { recursive: true, force: true }) }
})

test('queued cancellation persists and session queue limits prevent unbounded requests', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-limit-'))
  const db = new Repository(join(dir, 'state.sqlite'))
  try {
    const w = db.createWorkspace('Temporary', dir, false)
    const s = db.createSession(w.id, 'Limits', 'local')
    const turn = db.enqueue(s.id, 'cancel this', 'local', 'cancel')
    assert.equal(db.cancel(turn.id).status, 'cancelled')
    assert.equal(db.claimNext(), null)
    for (let i = 0; i < 50; i++) db.enqueue(s.id, String(i), 'local', `limit-${i}`)
    assert.throws(() => db.enqueue(s.id, 'overflow', 'local', 'overflow'), /queue.*limit/i)
  } finally { db.close(); await rm(dir, { recursive: true, force: true }) }
})

test('retrying an older failure does not unblock a different interrupted turn', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-retry-'))
  const db = new Repository(join(dir, 'state.sqlite'))
  try {
    const w = db.createWorkspace('Temporary', dir, false), s = db.createSession(w.id, 'Blocked', 'local')
    const failed = db.enqueue(s.id, 'old failure', 'local', 'old')
    db.claimNext(); db.finish(failed.id, 'failed', '', undefined, 'failed')
    const interrupted = db.enqueue(s.id, 'interrupted operation', 'local', 'interrupted')
    db.claimNext(); db.enqueue(s.id, 'followup', 'local', 'follow')
    db.interruptRunning('restart')
    db.retry(failed.id, 'old-retry')
    assert.equal(db.claimNext(), null)
    const retried = db.retry(interrupted.id, 'interrupted-retry')
    assert.equal(db.claimNext()?.id, retried.id, 'the interrupted operation must be retried before older retry or queued followups')
  } finally { db.close(); await rm(dir, { recursive: true, force: true }) }
})

test('retry request identities cannot reuse original submissions or reorder ordinary queued turns', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-retry-id-'))
  const db = new Repository(join(dir, 'state.sqlite'))
  try {
    const w = db.createWorkspace('Temporary', dir, false), s = db.createSession(w.id, 'Retry identity', 'local')
    const first = db.enqueue(s.id, 'work', 'local', 'original')
    db.claimNext(); db.interruptRunning('restart')
    const followup = db.enqueue(s.id, 'followup', 'local', 'followup')
    assert.throws(() => db.retry(first.id, 'original'), /different/i)
    assert.equal(db.claimNext(), null)
    const retry = db.retry(first.id, 'retry-one')
    assert.equal(db.claimNext()?.id, retry.id)
    db.finish(retry.id, 'failed', '', undefined, 'failure')
    db.retry(retry.id, 'retry-two')
    assert.equal(db.claimNext()?.id, followup.id)
    assert.throws(() => db.enqueue(s.id, 'work', 'local', 'original', 20), /different/i)
  } finally { db.close(); await rm(dir, { recursive: true, force: true }) }
})

test('default session titles auto-derive from the first prompt and sessionStates track active or failed turns', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-session-meta-'))
  const db = new Repository(join(dir, 'state.sqlite'))
  try {
    const w = db.createWorkspace('Initial', dir, false)
    assert.equal(db.updateWorkspace(w.id, { name: 'Renamed' }).name, 'Renamed')
    const s1 = db.createSession(w.id, '新对话', 'local')
    const s2 = db.createSession(w.id, 'Custom Title', 'local')
    const t1 = db.enqueue(s1.id, '# 检查 src/ui/App.vue 布局与响应速度', 'local', 'req-auto-1')
    assert.equal(db.session(s1.id).title, '检查 src/ui/App.vue 布局与响应速度')
    assert.equal(db.sessionStates()[s1.id], 'queued')
    db.claimNext()
    assert.equal(db.sessionStates()[s1.id], 'running')
    db.finish(t1.id, 'failed', '', undefined, 'boom')
    assert.equal(db.sessionStates()[s1.id], 'attention')
    const t1b = db.enqueue(s1.id, '第二次重试', 'local', 'req-auto-2')
    db.claimNext()
    db.finish(t1b.id, 'completed', 'ok')
    assert.equal(db.sessionStates()[s1.id], undefined)
    db.enqueue(s2.id, 'keep custom title', 'local', 'req-custom-1')
    assert.equal(db.session(s2.id).title, 'Custom Title')
  } finally { db.close(); await rm(dir, { recursive: true, force: true }) }
})

test('analysis collaboration options are normalized, deduplicated and retained by explicit retries', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-collaboration-options-'))
  const db = new Repository(join(dir, 'state.sqlite'))
  try {
    const w = db.createWorkspace('Temporary', dir, false), s = db.createSession(w.id, 'Analysis', 'openai')
    const plain = db.enqueue(s.id, 'one analysis', 'openai', 'plain', 30, undefined, 'analysis')
    assert.equal(db.enqueue(s.id, 'one analysis', 'openai', 'plain', 30, undefined, 'analysis', false).id, plain.id)
    const turn = db.enqueue(s.id, 'collaborate', 'openai', 'collaboration', 30, undefined, 'analysis', true)
    assert.equal(turn.collaboration, true)
    assert.equal(db.enqueue(s.id, 'collaborate', 'openai', 'collaboration', 30, undefined, 'analysis', true).id, turn.id)
    assert.throws(() => db.enqueue(s.id, 'collaborate', 'openai', 'collaboration', 30, undefined, 'analysis', false), /different/i)
    assert.throws(() => db.enqueue(s.id, 'invalid', 'openai', 'bad-kind', 30, undefined, 'conversation', true), /analysis/i)
    assert.throws(() => db.enqueue(s.id, 'invalid', 'openai', 'bad-type', 30, undefined, 'analysis', 'true' as any), /boolean/i)
    db.cancel(turn.id)
    const retry = db.retry(turn.id, 'retry')
    assert.equal(retry.collaboration, true)
    assert.equal(retry.taskKind, 'analysis')
    assert.equal(db.collaboration(turn.id).phase, 'cancelled')
    assert.equal(db.collaboration(retry.id).phase, 'planning')
    assert.deepEqual(db.collaboration(retry.id).stages, [])
    assert.throws(() => db.collaboration(plain.id), /not found/i)
  } finally { db.close(); await rm(dir, { recursive: true, force: true }) }
})

test('restart interrupts a waiting collaboration and unfinished stages while preserving evidence and blocking its session', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-collaboration-restart-')), filename = join(dir, 'state.sqlite')
  let db = new Repository(filename)
  try {
    const w = db.createWorkspace('Temporary', dir, false), s = db.createSession(w.id, 'Review', 'openai')
    const turn = db.enqueue(s.id, 'Review', 'openai', 'parent', 30, undefined, 'analysis', true)
    const followup = db.enqueue(s.id, 'Later', 'openai', 'followup')
    db.claimNext()
    const plan = db.claimCollaborationStage(turn.id)!
    db.finishCollaborationStage(turn.id, plan.id, 'completed', '{"tasks":[{"title":"Review","prompt":"inspect"}]}')
    assert.equal(db.getTurn(turn.id).status, 'running')
    assert.equal(db.collaboration(turn.id).phase, 'waiting')
    assert.equal(db.claimNext(), null)
    db.close(); db = new Repository(filename)
    assert.equal(db.getTurn(turn.id).status, 'interrupted')
    const detail = db.collaboration(turn.id)
    assert.equal(detail.phase, 'interrupted')
    assert.deepEqual(detail.stages.map(stage => stage.status), ['completed', 'interrupted'])
    assert.match(detail.stages[0].result, /tasks/)
    assert.equal(db.claimNext(), null)
    const retry = db.retry(turn.id, 'retry')
    assert.equal(retry.collaboration, true)
    assert.equal(db.claimNext()?.id, retry.id)
    db.cancel(retry.id)
    assert.equal(db.claimNext()?.id, followup.id)
  } finally { db.close(); await rm(dir, { recursive: true, force: true }) }
})

test('cancelled roots reject stale planner completion and never create successor stages', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-collaboration-stale-')), db = new Repository(join(dir, 'state.sqlite'))
  try {
    const w = db.createWorkspace('Temporary', dir, false), s = db.createSession(w.id, 'Review', 'openai')
    const turn = db.enqueue(s.id, 'Review', 'openai', 'parent', 30, undefined, 'analysis', true)
    db.claimNext(); const stage = db.claimCollaborationStage(turn.id)!
    db.cancel(turn.id)
    db.finishCollaborationStage(turn.id, stage.id, 'completed', '{"tasks":[{"title":"Late","prompt":"late"}]}')
    assert.equal(db.collaboration(turn.id).phase, 'cancelled')
    assert.deepEqual(db.collaboration(turn.id).stages.map(item => [item.kind, item.status, item.result]), [['plan', 'cancelled', '']])
    assert.equal(db.claimCollaborationStage(turn.id), null)
  } finally { db.close(); await rm(dir, { recursive: true, force: true }) }
})

test('cancelled callbacks settle observed usage once without publishing late output or spawning stages', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-collaboration-usage-drain-')), db = new Repository(join(dir, 'state.sqlite'))
  try {
    const w = db.createWorkspace('Temporary', dir, false), s = db.createSession(w.id, 'Review', 'openai')
    const turn = db.enqueue(s.id, 'Review', 'openai', 'parent', 30, undefined, 'analysis', true)
    db.claimNext(); const stage = db.claimCollaborationStage(turn.id)!
    db.cancel(turn.id)
    const observed = { inputTokens: 7, outputTokens: 3, cachedTokens: 1, costUsd: null }
    db.finishCollaborationStage(turn.id, stage.id, 'completed', '{"tasks":[{"title":"Late","prompt":"late"}]}', observed)
    db.finishCollaborationStage(turn.id, stage.id, 'completed', 'duplicate', { inputTokens: 99, outputTokens: 99, cachedTokens: 99, costUsd: 99 })
    assert.deepEqual(db.getTurn(turn.id).usage, observed)
    assert.deepEqual(db.collaboration(turn.id).stages.map(item => [item.kind, item.status, item.result, item.usage]), [['plan', 'cancelled', '', observed]])
    assert.equal(db.usageSummary(w.id, s.id, turn.id).turn?.turns, 1)
    assert.equal(db.detail(s.id).messages.filter(message => message.role === 'assistant').length, 0)
  } finally { db.close(); await rm(dir, { recursive: true, force: true }) }
})

test('claiming the next stage marks in-flight usage unknown rather than reporting only previous known calls', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-collaboration-inflight-')), db = new Repository(join(dir, 'state.sqlite'))
  try {
    const w = db.createWorkspace('Temporary', dir, false), s = db.createSession(w.id, 'Review', 'openai')
    const turn = db.enqueue(s.id, 'Review', 'openai', 'parent', 30, undefined, 'analysis', true)
    db.claimNext(); const plan = db.claimCollaborationStage(turn.id)!
    db.finishCollaborationStage(turn.id, plan.id, 'completed', '{"tasks":[{"title":"Review","prompt":"inspect"}]}', { inputTokens: 7, outputTokens: 3, cachedTokens: 1, costUsd: 0 })
    assert.equal(db.getTurn(turn.id).usage.inputTokens, 7)
    db.claimCollaborationStage(turn.id)
    assert.deepEqual(db.getTurn(turn.id).usage, { inputTokens: null, outputTokens: null, cachedTokens: null, costUsd: null })
  } finally { db.close(); await rm(dir, { recursive: true, force: true }) }
})

test('a callback arriving after the deadline preserves observed usage but cannot publish output or successors', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-collaboration-deadline-settlement-')), db = new Repository(join(dir, 'state.sqlite'))
  try {
    const w = db.createWorkspace('Temporary', dir, false), s = db.createSession(w.id, 'Review', 'openai')
    const turn = db.enqueue(s.id, 'Review', 'openai', 'parent', 0.02, undefined, 'analysis', true)
    db.claimNext(); const stage = db.claimCollaborationStage(turn.id)!
    await new Promise(resolve => setTimeout(resolve, 30))
    const observed = { inputTokens: 7, outputTokens: 3, cachedTokens: 1, costUsd: null }
    db.finishCollaborationStage(turn.id, stage.id, 'completed', '{"tasks":[{"title":"Late","prompt":"late"}]}', observed)
    assert.equal(db.getTurn(turn.id).status, 'failed')
    assert.deepEqual(db.getTurn(turn.id).usage, observed)
    assert.equal(db.collaboration(turn.id).stages.length, 1)
    assert.equal(db.collaboration(turn.id).stages[0].result, '')
  } finally { db.close(); await rm(dir, { recursive: true, force: true }) }
})

test('strict planner admits fenced zero-child JSON and rejects byte, field and child-size violations', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-collaboration-plan-boundaries-')), db = new Repository(join(dir, 'state.sqlite'))
  try {
    const w = db.createWorkspace('Temporary', dir, false)
    const outputs = ['```json\n{"tasks":[]}\n```', JSON.stringify({ tasks: [{ title: 'x'.repeat(101), prompt: 'x' }] }), JSON.stringify({ tasks: [{ title: 'x', prompt: 'x'.repeat(8001) }] }), JSON.stringify({ tasks: [{ title: 'x', prompt: '中'.repeat(6000) }] })]
    for (const [index, output] of outputs.entries()) {
      const s = db.createSession(w.id, String(index), 'openai'), turn = db.enqueue(s.id, 'Review', 'openai', `parent-${index}`, 30, undefined, 'analysis', true)
      db.claimNext(); const stage = db.claimCollaborationStage(turn.id)!
      db.finishCollaborationStage(turn.id, stage.id, 'completed', output)
      assert.deepEqual(db.collaboration(turn.id).stages.map(item => item.kind), index === 0 ? ['plan', 'synthesis'] : ['plan'])
      assert.equal(db.getTurn(turn.id).status, index === 0 ? 'running' : 'failed')
      if (index === 0) db.cancel(turn.id)
    }
  } finally { db.close(); await rm(dir, { recursive: true, force: true }) }
})
