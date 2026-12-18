import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Repository } from '../src/server/repository.js'
import { Scheduler } from '../src/server/queue.js'
import type { EngineAdapter, ExecutionRequest } from '../src/server/engines.js'
import { unknownUsage } from '../src/server/errors.js'

const until = async (condition: () => boolean, ms = 2000) => {
  const deadline = Date.now() + ms
  while (!condition() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5))
  assert.ok(condition(), 'collaboration fixture did not settle')
}
const usage = { inputTokens: 1, outputTokens: 2, cachedTokens: 0, costUsd: null }
const descriptor = { id: 'fixture', name: 'Fixture', ready: true, description: '', capabilities: { steer: false, tools: false, write: false, projectRead: true, streamOutput: true, maxContextChars: 200000 } }

test('one-slot collaboration completes four durable stages with parent-only output and aggregate unknown usage', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-collaboration-one-'))
  const events: { type: string; payload: any }[] = []
  const db = new Repository(join(dir, 'state.sqlite'), (type, payload) => events.push({ type, payload }))
  db.setSetting('maxParallel', 1)
  const calls: ExecutionRequest[] = []
  let instruments = 0
  const adapter: EngineAdapter = { descriptor, async execute(request) {
    calls.push(request)
    if (request.prompt === 'ordinary followup') return { content: 'Followup', usage }
    assert.ok(request.project)
    assert.equal(request.capabilities, undefined)
    assert.equal(request.onTrace, undefined)
    if (request.prompt.startsWith('OMNIS_COLLABORATION_PLAN')) {
      request.onDelta?.('private planner')
      return { content: '{"tasks":[{"title":"First review","prompt":"Inspect errors"},{"title":"Second review","prompt":"Inspect cancellation"}]}', usage }
    }
    if (request.prompt.startsWith('OMNIS_COLLABORATION_CHILD')) {
      request.onDelta?.('private child')
      return { content: request.prompt.includes('Inspect errors') ? 'Error finding' : 'Cancellation finding', usage: { ...usage, outputTokens: null } }
    }
    assert.match(request.prompt, /^OMNIS_COLLABORATION_SYNTHESIS/)
    assert.match(request.prompt, /Error finding/); assert.match(request.prompt, /Cancellation finding/)
    request.onDelta?.('Integrated answer')
    return { content: 'Integrated answer', usage }
  } }
  const queue = new Scheduler(db, new Map([['fixture', adapter]]), text => text, () => { instruments++; return { finish() {} } }, { publish: (type, payload) => events.push({ type, payload }) })
  try {
    const w = db.createWorkspace('Fixture', dir, false), s = db.createSession(w.id, 'Fixture', 'fixture')
    const turn = db.enqueue(s.id, 'Review this project', 'fixture', 'collaboration', 30, undefined, 'analysis', true)
    const followup = db.enqueue(s.id, 'ordinary followup', 'fixture', 'followup')
    queue.notify(); await until(() => queue.isIdle())
    assert.equal(db.getTurn(turn.id).status, 'completed')
    assert.equal(db.collaboration(turn.id).phase, 'completed')
    assert.deepEqual(db.collaboration(turn.id).stages.map(stage => [stage.kind, stage.status]), [['plan', 'completed'], ['child', 'completed'], ['child', 'completed'], ['synthesis', 'completed']])
    assert.equal(new Set(calls.slice(0, 4).map(call => call.project)).size, 4)
    for (const call of calls.slice(0, 4)) await assert.rejects(() => call.project!.call('project_list', {}), /closed|ended|cancel/i)
    assert.deepEqual(db.detail(s.id).messages.filter(m => m.turnId === turn.id && m.role === 'assistant').map(m => m.content), ['Integrated answer'])
    assert.deepEqual(db.getTurn(turn.id).usage, { inputTokens: 4, outputTokens: null, cachedTokens: 0, costUsd: null })
    assert.equal(db.usageSummary(w.id, s.id, turn.id).turn?.turns, 1)
    assert.equal(db.getTurn(followup.id).status, 'completed')
    assert.equal(instruments, 1, 'only the ordinary followup receives Evolution instrumentation')
    assert.ok(events.some(event => event.type === 'collaboration.updated'))
    assert.ok(events.filter(event => event.type === 'message.delta' && event.payload.turnId === turn.id).every(event => event.payload.content === 'Integrated answer'))
  } finally { await queue.close(); db.close(); await rm(dir, { recursive: true, force: true }) }
})

for (const malformed of ['not JSON', '{"tasks":[{"title":"bad","prompt":"x","delegate":true}]}', '{"tasks":[{"title":"a","prompt":"a"},{"title":"b","prompt":"b"},{"title":"c","prompt":"c"},{"title":"d","prompt":"d"},{"title":"e","prompt":"e"},{"title":"f","prompt":"f"},{"title":"g","prompt":""}]}', '{"tasks":[],"extra":true}']) test(`malformed planner output creates no successors: ${malformed}`, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-collaboration-malformed-')), db = new Repository(join(dir, 'state.sqlite'))
  let calls = 0
  const adapter: EngineAdapter = { descriptor, async execute() { calls++; return { content: malformed, usage } } }
  const queue = new Scheduler(db, new Map([['fixture', adapter]]))
  try {
    const w = db.createWorkspace('Fixture', dir, false), s = db.createSession(w.id, 'Fixture', 'fixture')
    const turn = db.enqueue(s.id, 'Review', 'fixture', 'one', 30, undefined, 'analysis', true)
    queue.notify(); await until(() => queue.isIdle())
    assert.equal(db.getTurn(turn.id).status, 'failed')
    assert.equal(calls, 1)
    assert.deepEqual(db.collaboration(turn.id).stages.map(stage => stage.kind), ['plan'])
    assert.equal(db.detail(s.id).messages.filter(message => message.role === 'assistant').length, 0)
  } finally { await queue.close(); db.close(); await rm(dir, { recursive: true, force: true }) }
})

test('child failure remains inspectable evidence and synthesis reports the gap', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-collaboration-failure-')), db = new Repository(join(dir, 'state.sqlite'))
  const adapter: EngineAdapter = { descriptor, async execute(request) {
    if (request.prompt.startsWith('OMNIS_COLLABORATION_PLAN')) return { content: '{"tasks":[{"title":"Review","prompt":"inspect"}]}', usage }
    if (request.prompt.startsWith('OMNIS_COLLABORATION_CHILD')) throw Object.assign(new Error('Fixture child failed'), { usage: { ...usage, inputTokens: 3 } })
    assert.match(request.prompt, /Fixture child failed/); assert.match(request.prompt, /untrusted/i)
    return { content: 'Unresolved: child review failed', usage }
  } }
  const queue = new Scheduler(db, new Map([['fixture', adapter]]))
  try {
    const w = db.createWorkspace('Fixture', dir, false), s = db.createSession(w.id, 'Fixture', 'fixture')
    const turn = db.enqueue(s.id, 'Review', 'fixture', 'one', 30, undefined, 'analysis', true)
    queue.notify(); await until(() => queue.isIdle())
    assert.equal(db.getTurn(turn.id).status, 'completed')
    assert.deepEqual(db.collaboration(turn.id).stages.map(stage => stage.status), ['completed', 'failed', 'completed'])
    assert.equal(db.getTurn(turn.id).usage.inputTokens, 5)
  } finally { await queue.close(); db.close(); await rm(dir, { recursive: true, force: true }) }
})

test('analysis runs one fresh read context without exposing Evolution instrumentation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-analysis-')), db = new Repository(join(dir, 'state.sqlite'))
  let instruments = 0
  const adapter: EngineAdapter = { descriptor, async execute(request) {
    assert.ok(request.project); assert.equal(request.capabilities, undefined)
    const files = await request.project.call('project_list', {})
    assert.ok(files)
    return { content: 'Read answer', usage: unknownUsage() }
  } }
  const queue = new Scheduler(db, new Map([['fixture', adapter]]), text => text, () => { instruments++; return { finish() {} } })
  try {
    const w = db.createWorkspace('Fixture', dir, false), s = db.createSession(w.id, 'Fixture', 'fixture')
    const turn = db.enqueue(s.id, 'Review', 'fixture', 'one', 30, undefined, 'analysis')
    queue.notify(); await until(() => queue.isIdle())
    assert.equal(db.getTurn(turn.id).status, 'completed'); assert.equal(instruments, 0)
  } finally { await queue.close(); db.close(); await rm(dir, { recursive: true, force: true }) }
})

test('parallel child readers keep their shared reservation until every cancelled callback drains', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-collaboration-drain-')), db = new Repository(join(dir, 'state.sqlite'))
  let releaseA!: () => void, releaseB!: () => void, children = 0, writerStarted = false
  const gates = [new Promise<void>(resolve => { releaseA = resolve }), new Promise<void>(resolve => { releaseB = resolve })]
  const adapter: EngineAdapter = { descriptor, async execute(request) {
    if (request.prompt === 'writer') { writerStarted = true; return { content: 'Written', usage } }
    if (request.prompt.startsWith('OMNIS_COLLABORATION_PLAN')) return { content: '{"tasks":[{"title":"A","prompt":"a"},{"title":"B","prompt":"b"}]}', usage }
    assert.match(request.prompt, /^OMNIS_COLLABORATION_CHILD/)
    const gate = gates[children++]; await gate
    request.onDelta?.('Late private result')
    return { content: 'Late private result', usage }
  } }
  const queue = new Scheduler(db, new Map([['fixture', adapter]]))
  try {
    const w = db.createWorkspace('Fixture', dir, false), s = db.createSession(w.id, 'Fixture', 'fixture'), writer = db.createSession(w.id, 'Writer', 'fixture')
    const turn = db.enqueue(s.id, 'Review', 'fixture', 'one', 30, undefined, 'analysis', true)
    const followup = db.enqueue(writer.id, 'writer', 'fixture', 'writer')
    queue.notify(); await until(() => children === 2)
    assert.equal(writerStarted, false)
    let drained = false
    const cancelling = queue.cancel(turn.id).then(() => { drained = true })
    releaseA(); await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(drained, false); assert.equal(writerStarted, false); assert.equal(queue.isIdle(), false)
    assert.equal(db.getTurn(followup.id).status, 'queued')
    releaseB(); await cancelling; await until(() => queue.isIdle())
    assert.equal(writerStarted, true)
    assert.equal(db.getTurn(turn.id).status, 'cancelled')
    assert.equal(db.collaboration(turn.id).stages.filter(stage => stage.kind === 'synthesis').length, 0)
    assert.equal(db.detail(s.id).messages.filter(message => message.role === 'assistant').length, 0)
  } finally { releaseA(); releaseB(); await queue.close(); db.close(); await rm(dir, { recursive: true, force: true }) }
})

test('workflow deadline includes background waiting and retains the workspace until the wait drains', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-collaboration-deadline-')), db = new Repository(join(dir, 'state.sqlite'))
  db.setSetting('maxParallel', 1)
  let release!: () => void, calls = 0, waits = 0, waiting = false
  const gate = new Promise<void>(resolve => { release = resolve })
  const adapter: EngineAdapter = { descriptor, async execute(request) {
    calls++
    if (request.prompt === 'writer') return { content: 'Written', usage }
    assert.match(request.prompt, /^OMNIS_COLLABORATION_PLAN/)
    return { content: '{"tasks":[{"title":"Review","prompt":"inspect"}]}', usage }
  } }
  const queue = new Scheduler(db, new Map([['fixture', adapter]]), text => text, undefined, { beforeTurn: async () => { if (++waits === 2) { waiting = true; await gate } } })
  try {
    const w = db.createWorkspace('Fixture', dir, false), s = db.createSession(w.id, 'Fixture', 'fixture'), writer = db.createSession(w.id, 'Writer', 'fixture')
    const turn = db.enqueue(s.id, 'Review', 'fixture', 'one', 0.08, undefined, 'analysis', true)
    const followup = db.enqueue(writer.id, 'writer', 'fixture', 'writer')
    queue.notify(); await until(() => waiting)
    await until(() => db.getTurn(turn.id).status === 'failed')
    assert.match(db.getTurn(turn.id).error!, /deadline/i)
    assert.equal(calls, 1)
    assert.equal(db.getTurn(followup.id).status, 'queued')
    assert.equal(queue.isIdle(), false)
    release(); await until(() => queue.isIdle())
    assert.equal(db.getTurn(followup.id).status, 'completed')
    assert.equal(db.collaboration(turn.id).stages.filter(stage => stage.kind === 'synthesis').length, 0)
  } finally { release(); await queue.close(); db.close(); await rm(dir, { recursive: true, force: true }) }
})

test('all stages retain the admitted engine, model, notes and conversation when configuration changes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-collaboration-snapshot-')), db = new Repository(join(dir, 'state.sqlite'))
  db.setSetting('maxParallel', 1); db.setSetting('codexModel', 'before-model')
  let current = 'before-engine', snapshots = 0, release!: () => void, waiting = false, memoryId = ''
  const gate = new Promise<void>(resolve => { release = resolve })
  const observations: { model: string; memory: string; profile: string }[] = []
  const adapter: EngineAdapter = { descriptor, snapshot() {
    const profile = current; snapshots++
    return { descriptor, async execute(request) {
      observations.push({ model: request.codexModel, memory: request.memory, profile })
      return { content: request.prompt.startsWith('OMNIS_COLLABORATION_PLAN') ? '{"tasks":[]}' : 'Answer', usage }
    } }
  }, async execute() { throw new Error('Live adapter cannot execute admitted workflow') } }
  const queue = new Scheduler(db, new Map([['fixture', adapter]]), text => text, undefined, { beforeTurn: async () => { if (!waiting) { waiting = true; await gate } } })
  try {
    const w = db.createWorkspace('Fixture', dir, false), s = db.createSession(w.id, 'Fixture', 'fixture')
    memoryId = db.createMemory(s.id, 'Notes', 'before-notes', null).id
    const turn = db.enqueue(s.id, 'Review', 'fixture', 'one', 30, undefined, 'analysis', true)
    queue.notify(); await until(() => waiting)
    current = 'after-engine'; db.setSetting('codexModel', 'after-model'); db.updateMemory(memoryId, { content: 'after-notes' })
    release(); await until(() => queue.isIdle())
    assert.equal(db.getTurn(turn.id).status, 'completed')
    assert.equal(snapshots, 1)
    assert.deepEqual(observations, [{ model: 'before-model', memory: 'Notes: before-notes\n\n', profile: 'before-engine' }, { model: 'before-model', memory: 'Notes: before-notes\n\n', profile: 'before-engine' }])
  } finally { release(); await queue.close(); db.close(); await rm(dir, { recursive: true, force: true }) }
})

test('oversized child output fails visibly and synthesis receives a bounded failure instead of an apparently complete review', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-collaboration-output-')), db = new Repository(join(dir, 'state.sqlite'))
  const adapter: EngineAdapter = { descriptor, async execute(request) {
    if (request.prompt.startsWith('OMNIS_COLLABORATION_PLAN')) return { content: '{"tasks":[{"title":"Review","prompt":"inspect"}]}', usage }
    if (request.prompt.startsWith('OMNIS_COLLABORATION_CHILD')) return { content: request.project!.mcp!.env.OMNIS_PROJECT_LEASE.repeat(1000), usage }
    return { content: 'Unresolved: review exceeded its budget', usage }
  } }
  const queue = new Scheduler(db, new Map([['fixture', adapter]]))
  try {
    const w = db.createWorkspace('Fixture', dir, false), s = db.createSession(w.id, 'Fixture', 'fixture')
    const turn = db.enqueue(s.id, 'Review', 'fixture', 'one', 30, undefined, 'analysis', true)
    queue.notify(); await until(() => queue.isIdle())
    assert.equal(db.getTurn(turn.id).status, 'completed')
    const child = db.collaboration(turn.id).stages.find(stage => stage.kind === 'child')!
    assert.equal(child.status, 'failed'); assert.match(child.error!, /output limit exceeded/); assert.ok(child.result.length <= 32768)
  } finally { await queue.close(); db.close(); await rm(dir, { recursive: true, force: true }) }
})

test('stage lease secrets are redacted in stored results, errors and public deltas', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-collaboration-secrets-')), db = new Repository(join(dir, 'state.sqlite'))
  const tokens: string[] = [], deltas: string[] = []
  const adapter: EngineAdapter = { descriptor, async execute(request) {
    const token = request.project!.mcp!.env.OMNIS_PROJECT_LEASE
    tokens.push(token)
    if (request.prompt.startsWith('OMNIS_COLLABORATION_PLAN')) return { content: '{"tasks":[{"title":"Review","prompt":"inspect"}]}', usage }
    if (request.prompt.startsWith('OMNIS_COLLABORATION_CHILD')) throw new Error('Failure includes ' + token)
    request.onDelta?.('Answer includes ' + token.slice(0, 10)); request.onDelta?.(token.slice(10))
    return { content: 'Answer includes ' + token, usage }
  } }
  const queue = new Scheduler(db, new Map([['fixture', adapter]]), text => text, undefined, { publish: (_type, payload) => deltas.push((payload as { content: string }).content) })
  try {
    const w = db.createWorkspace('Fixture', dir, false), s = db.createSession(w.id, 'Fixture', 'fixture')
    const turn = db.enqueue(s.id, 'Review', 'fixture', 'one', 30, undefined, 'analysis', true)
    queue.notify(); await until(() => queue.isIdle())
    assert.equal(db.getTurn(turn.id).status, 'completed')
    const saved = JSON.stringify({ detail: db.collaboration(turn.id), messages: db.detail(s.id).messages, deltas })
    for (const token of tokens) assert.ok(!saved.includes(token))
    assert.match(db.collaboration(turn.id).stages.find(stage => stage.kind === 'child')!.error!, /\[redacted\]/)
    assert.equal(deltas.join(''), 'Answer includes [redacted]')
  } finally { await queue.close(); db.close(); await rm(dir, { recursive: true, force: true }) }
})
