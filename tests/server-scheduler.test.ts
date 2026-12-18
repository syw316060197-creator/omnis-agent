import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Repository } from '../src/server/repository.js'
import { Scheduler } from '../src/server/queue.js'
import { createEngines, type EngineAdapter } from '../src/server/engines.js'
import { runProcess } from '../src/server/process.js'
import { CapabilityLeases, instrumentEvolution } from '../src/server/evolution-integration.js'
import { EvolutionService } from '../src/server/evolution/service.js'
import { unknownUsage } from '../src/server/errors.js'

const until = async (condition: () => boolean) => {
  for (let attempt = 0; attempt < 200 && !condition(); attempt++) await new Promise(resolve => setTimeout(resolve, 5))
  assert.ok(condition(), 'scheduler fixture did not settle')
}

for (const change of ['switch', 'disable'] as const) test(`running API turns retain their admission profile and trace while background cleanup waits (${change})`, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-scheduler-background-snapshot-'))
  const db = new Repository(join(dir, 'state.sqlite'))
  const before = { baseUrl: 'http://127.0.0.1:1/before', apiKey: 'dummy-before-key', model: 'before-model' }
  let current: typeof before | null = before, recorded = '', draining = false, release!: () => void
  const observed: (typeof before)[] = []
  const drain = new Promise<void>(resolve => { release = resolve })
  const descriptor = (ready: boolean) => ({ id: 'openai', name: 'Fixture', description: '', ready, capabilities: { steer: false, tools: false, write: false } })
  const adapter: EngineAdapter = {
    get descriptor() { return descriptor(current !== null) },
    snapshot() {
      const config = current && { ...current }
      return { descriptor: descriptor(config !== null), async execute() { assert.ok(config); observed.push(config); return { content: 'Fixture', usage: unknownUsage() } } }
    },
    async execute() { throw new Error('The live adapter must not execute a running turn') },
  }
  const queue = new Scheduler(db, new Map([['openai', adapter]]), text => text, () => {
    recorded = current?.model ?? 'unknown'
    return { finish() {} }
  }, { beforeTurn: async () => { draining = true; await drain } })
  try {
    const workspace = db.createWorkspace('Fixture', dir, false), session = db.createSession(workspace.id, 'Fixture', 'openai')
    const turn = db.enqueue(session.id, 'Fixture', 'openai', crypto.randomUUID())
    queue.notify(); await until(() => draining)
    assert.equal(db.getTurn(turn.id).status, 'running')
    current = change === 'disable' ? null : { baseUrl: 'http://127.0.0.1:1/after', apiKey: 'dummy-after-key', model: 'after-model' }
    release(); await until(() => queue.isIdle())
    assert.equal(db.getTurn(turn.id).status, 'completed')
    assert.equal(recorded, 'before-model')
    assert.deepEqual(observed, [before])
  } finally { release(); await queue.close(); db.close(); await rm(dir, { recursive: true, force: true }) }
})

test('cancelling during background cleanup never executes the captured adapter and retains the session slot until drain', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-scheduler-background-cancel-'))
  const db = new Repository(join(dir, 'state.sqlite'))
  const workspace = db.createWorkspace('Fixture', dir, false), session = db.createSession(workspace.id, 'Fixture', 'codex')
  const service = await EvolutionService.open({ dataDir: dir, workspaceExists: id => id === workspace.id,
    resolveTurn(id) { const turn = db.getTurn(id); return { turn, session: db.session(turn.sessionId), workspace } }, isIdle: () => false })
  const leases = new CapabilityLeases()
  let draining = false, release!: () => void, cleanupFinished = false
  const drain = new Promise<void>(resolve => { release = resolve })
  const executed: string[] = []
  const adapter: EngineAdapter = { descriptor: { id: 'codex', name: 'Fixture', description: '', ready: true, capabilities: { steer: false, tools: true, write: true, fileWrite: true, shellExec: true } }, async execute(request) {
    assert.equal(cleanupFinished, true); executed.push(request.prompt)
    return { content: 'Fixture', usage: unknownUsage() }
  } }
  const queue = new Scheduler(db, new Map([['codex', adapter]]), text => text, instrumentEvolution(service, db, leases, () => 'http://127.0.0.1:1'), { beforeTurn: async () => { draining = true; await drain; cleanupFinished = true } })
  try {
    const first = db.enqueue(session.id, 'cancelled', 'codex', crypto.randomUUID(), 600, undefined, 'coding')
    queue.notify(); await until(() => draining)
    assert.equal(service.trace(first.id).status, 'running')
    let cancellationSettled = false
    const cancelling = queue.cancel(first.id).then(() => { cancellationSettled = true })
    const followup = db.enqueue(session.id, 'followup', 'codex', crypto.randomUUID(), 600, undefined, 'coding')
    queue.notify(); await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(cancellationSettled, false)
    assert.equal(db.getTurn(followup.id).status, 'queued')
    assert.deepEqual(executed, [])
    release(); await cancelling; await until(() => queue.isIdle())
    assert.equal(db.getTurn(first.id).status, 'cancelled')
    assert.equal(db.getTurn(followup.id).status, 'completed')
    assert.deepEqual(executed, ['followup'])
    assert.equal(service.trace(first.id).status, 'cancelled')
    assert.equal(service.trace(first.id).completedAt, db.getTurn(first.id).completedAt)
    assert.ok(service.trace(first.id).completedAt)
    assert.equal(service.trace(followup.id).status, 'completed')
    assert.ok(service.trace(followup.id).completedAt)
  } finally { release(); await queue.close(); leases.close(); await service.close(); db.close(); await rm(dir, { recursive: true, force: true }) }
})

test('a Codex turn cancelled before capture leaves no open trace and still drains background work before releasing its slot', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-scheduler-before-capture-cancel-'))
  const db = new Repository(join(dir, 'state.sqlite'))
  const workspace = db.createWorkspace('Fixture', dir, false), session = db.createSession(workspace.id, 'Fixture', 'codex')
  const service = await EvolutionService.open({ dataDir: dir, workspaceExists: id => id === workspace.id,
    resolveTurn(id) { const turn = db.getTurn(id); return { turn, session: db.session(turn.sessionId), workspace } }, isIdle: () => false })
  const leases = new CapabilityLeases()
  let draining = false, release!: () => void, cancellationSettled = false, cleanupFinished = false
  const executed: string[] = []
  const drain = new Promise<void>(resolve => { release = resolve })
  const adapter: EngineAdapter = { descriptor: { id: 'codex', name: 'Fixture', description: '', ready: true, capabilities: { steer: false, tools: true, write: true, fileWrite: true, shellExec: true } }, async execute(request) {
    assert.equal(cleanupFinished, true); executed.push(request.prompt)
    return { content: 'Fixture', usage: unknownUsage() }
  } }
  const queue = new Scheduler(db, new Map([['codex', adapter]]), text => text, instrumentEvolution(service, db, leases, () => 'http://127.0.0.1:1'), { beforeTurn: async () => { draining = true; await drain; cleanupFinished = true } })
  let cancelling: Promise<unknown> | undefined, cancelNext = true
  const claimNext = db.claimNext.bind(db)
  t.mock.method(db, 'claimNext', (...args) => {
    const turn = claimNext(...args)
    if (turn && cancelNext) { cancelNext = false; queueMicrotask(() => { cancelling = queue.cancel(turn.id).then(() => { cancellationSettled = true }) }) }
    return turn
  })
  try {
    const turn = db.enqueue(session.id, 'Fixture', 'codex', crypto.randomUUID(), 600, undefined, 'coding')
    queue.notify(); await until(() => draining)
    assert.equal(db.getTurn(turn.id).status, 'cancelled')
    const followup = db.enqueue(session.id, 'followup', 'codex', crypto.randomUUID(), 600, undefined, 'coding')
    queue.notify(); await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(cancellationSettled, false)
    assert.equal(queue.isIdle(), false)
    assert.equal(db.getTurn(followup.id).status, 'queued')
    assert.deepEqual(executed, [])
    release(); await cancelling; await until(() => queue.isIdle())
    assert.equal(cleanupFinished, true)
    assert.equal(cancellationSettled, true)
    assert.deepEqual(executed, ['followup'])
    const trace = service.overview(workspace.id).traces.find(trace => trace.turnId === turn.id)
    assert.ok(!trace || trace.completedAt !== null, 'cancelled-before-capture must leave no trace or a terminal finalized trace')
    if (trace) assert.equal(trace.status, 'cancelled')
    assert.equal(db.getTurn(followup.id).status, 'completed')
    assert.equal(service.trace(followup.id).status, 'completed')
    assert.ok(service.trace(followup.id).completedAt)
  } finally { release(); await queue.close(); leases.close(); await service.close(); db.close(); await rm(dir, { recursive: true, force: true }) }
})

test('foreground Codex execution and capability evidence retain the model captured before workspace preparation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-scheduler-codex-snapshot-'))
  const db = new Repository(join(dir, 'state.sqlite'))
  db.setSetting('codexModel', 'codex-before')
  const workspace = db.createWorkspace('Fixture', dir, false), session = db.createSession(workspace.id, 'Fixture', 'codex')
  const service = await EvolutionService.open({ dataDir: dir, workspaceExists: id => id === workspace.id,
    resolveTurn(id) { const turn = db.getTurn(id); return { turn, session: db.session(turn.sessionId), workspace } }, isIdle: () => false })
  const leases = new CapabilityLeases()
  const capability = await service.create({ workspaceId: workspace.id, kind: 'skill', name: 'Fixture recipe', summary: 'Fixture work', skillMarkdown: '# Recipe' })
  const models: string[] = []
  const adapter: EngineAdapter = { descriptor: { id: 'codex', name: 'Fixture', description: '', ready: true, capabilities: { steer: false, tools: true, write: true, fileWrite: true, shellExec: true } }, async execute(request) {
    models.push(request.codexModel)
    await request.capabilities!.call('capability_invoke', { operation: 'bypass', id: capability.id, version: capability.version, reason: 'fixture decision' }, request.signal)
    return { content: 'Fixture', usage: unknownUsage() }
  } }
  const instrument = instrumentEvolution(service, db, leases, () => 'http://127.0.0.1:1')
  const queue = new Scheduler(db, new Map([['codex', adapter]]), text => text, (...args) => {
    const captured = instrument(...args)
    queueMicrotask(() => db.setSetting('codexModel', 'codex-after'))
    return captured
  })
  try {
    const turn = db.enqueue(session.id, 'Fixture work', 'codex', crypto.randomUUID(), 600, undefined, 'coding')
    queue.notify(); await until(() => queue.isIdle())
    assert.equal(db.getTurn(turn.id).status, 'completed')
    assert.deepEqual(models, ['codex-before'])
    assert.equal(service.trace(turn.id).model, 'codex-before')
    assert.deepEqual(service.get(capability.id).health.map(item => item.model), ['codex-before'])
    const next = db.enqueue(session.id, 'Next fixture work', 'codex', crypto.randomUUID(), 600, undefined, 'coding')
    queue.notify(); await until(() => queue.isIdle())
    assert.equal(db.getTurn(next.id).status, 'completed')
    assert.deepEqual(models, ['codex-before', 'codex-after'])
    assert.equal(service.trace(next.id).model, 'codex-after')
  } finally { await queue.close(); leases.close(); await service.close(); db.close(); await rm(dir, { recursive: true, force: true }) }
})

test('scheduler respects global concurrency and keeps a cancelling session occupied until cleanup finishes', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-scheduler-'))
  const otherRoot = await mkdtemp(join(tmpdir(), 'omnis-scheduler-independent-'))
  const db = new Repository(join(dir, 'state.sqlite'))
  const started: string[] = []
  let active = 0, maximum = 0, finishedCleanup = false, overlap = false
  const adapter: EngineAdapter = {
    descriptor: { id: 'process-test', name: 'Real child process fixture', ready: true, description: 'Only used by this test', capabilities: { steer: false, tools: false, write: false } },
    async execute(request) {
      started.push(request.prompt); active++; maximum = Math.max(active, maximum)
      if (request.prompt === 'followup' && !finishedCleanup) overlap = true
      try {
        await runProcess(process.execPath, ['-e', request.prompt === 'first' ? 'setInterval(()=>{},1000)' : 'setTimeout(()=>{},50)'], { cwd: dir, signal: request.signal, timeoutMs: 10000 })
        return { content: request.prompt, usage: { inputTokens: null, outputTokens: null, cachedTokens: null, costUsd: null } }
      } finally {
        if (request.prompt === 'first') { await new Promise(resolve => setTimeout(resolve, 150)); finishedCleanup = true }
        active--
      }
    }
  }
  const queue = new Scheduler(db, new Map([['process-test', adapter]]))
  const wait = async (condition: () => boolean) => {
    for (let i = 0; i < 200 && !condition(); i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.ok(condition())
  }
  try {
    const w = db.createWorkspace('Fixture', dir, false)
    const s = db.createSession(w.id, 'A', 'process-test')
    const otherWorkspace = db.createWorkspace('Independent', otherRoot, false)
    const other = db.createSession(otherWorkspace.id, 'B', 'process-test')
    // Independent workspace roots may use the second slot.
    const first = db.enqueue(s.id, 'first', 'process-test', 'first')
    db.enqueue(other.id, 'other', 'process-test', 'other')
    queue.notify(); await wait(() => started.length === 2)
    const cancelling = queue.cancel(first.id)
    const followup = db.enqueue(s.id, 'followup', 'process-test', 'followup')
    queue.notify()
    await cancelling
    await wait(() => db.getTurn(followup.id).status === 'completed')
    assert.equal(maximum, 2)
    assert.equal(overlap, false, 'same-session followup must wait for cancelled engine cleanup')
  } finally { await queue.close(); db.close(); await rm(dir, { recursive: true, force: true }); await rm(otherRoot, { recursive: true, force: true }) }
})

test('exclusive overlapping workspaces serialize, skip blocked work and retain ownership through cancellation cleanup', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-workspace-scheduler-'))
  const independent = await mkdtemp(join(tmpdir(), 'omnis-workspace-independent-'))
  const { mkdir } = await import('node:fs/promises'); await mkdir(join(dir, 'nested'))
  const db = new Repository(join(dir, 'state.sqlite'))
  let release!: () => void, firstStarted = false, independentStarted = false, overlapStarted = false
  const gate = new Promise<void>(resolve => { release = resolve })
  const adapter: EngineAdapter = { descriptor: { id: 'fixture', name: 'Fixture', ready: true, description: '', capabilities: { steer: false, tools: false, write: false } }, async execute(request) {
    if (request.prompt === 'first') { firstStarted = true; await gate }
    if (request.prompt === 'overlap') overlapStarted = true
    if (request.prompt === 'independent') independentStarted = true
    return { content: request.prompt, usage: unknownUsage() }
  } }
  const queue = new Scheduler(db, new Map([['fixture', adapter]]))
  try {
    const roots = [dir, join(dir, 'nested'), independent].map((root, i) => db.createWorkspace(String(i), root, false))
    const sessions = roots.map(w => db.createSession(w.id, w.name, 'fixture'))
    const first = db.enqueue(sessions[0].id, 'first', 'fixture', 'first')
    const overlap = db.enqueue(sessions[1].id, 'overlap', 'fixture', 'overlap')
    db.enqueue(sessions[2].id, 'independent', 'fixture', 'independent')
    queue.notify(); await until(() => firstStarted && independentStarted)
    assert.equal(overlapStarted, false)
    const cancelled = queue.cancel(first.id)
    queue.notify(); await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(db.getTurn(overlap.id).status, 'queued')
    assert.equal(overlapStarted, false)
    release(); await cancelled; await until(() => queue.isIdle())
    assert.equal(db.getTurn(overlap.id).status, 'completed')
  } finally { release(); await queue.close(); db.close(); await rm(dir, { recursive: true, force: true }); await rm(independent, { recursive: true, force: true }) }
})

test('ordinary readers share an overlapping root while an exclusive task waits for both readers', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-workspace-readers-'))
  const { mkdir } = await import('node:fs/promises'); await mkdir(join(dir, 'nested'))
  const db = new Repository(join(dir, 'state.sqlite')); db.setSetting('maxParallel', 3)
  let releaseA!: () => void, releaseB!: () => void, readers = 0, writerStarted = false
  const gates = [new Promise<void>(resolve => { releaseA = resolve }), new Promise<void>(resolve => { releaseB = resolve })]
  const adapter: EngineAdapter = { descriptor: { id: 'local', name: 'Reader fixture', ready: true, description: '', capabilities: { steer: false, tools: false, write: false } }, async execute() {
    await gates[readers++]
    return { content: 'Read', usage: unknownUsage() }
  } }
  const writer: EngineAdapter = { descriptor: { ...adapter.descriptor, id: 'writer' }, async execute() { writerStarted = true; return { content: 'Written', usage: unknownUsage() } } }
  const queue = new Scheduler(db, new Map([['local', adapter], ['writer', writer]]))
  try {
    const w = db.createWorkspace('Root', dir, false), nested = db.createWorkspace('Nested', join(dir, 'nested'), false)
    const a = db.createSession(w.id, 'A', 'local'), b = db.createSession(nested.id, 'B', 'local'), c = db.createSession(w.id, 'C', 'writer')
    db.enqueue(a.id, 'reader A', 'local', 'a', 30, undefined, 'diagnostic')
    db.enqueue(b.id, 'reader B', 'local', 'b', 30, undefined, 'diagnostic')
    const exclusive = db.enqueue(c.id, 'writer', 'writer', 'c')
    queue.notify(); await until(() => readers === 2)
    assert.equal(writerStarted, false)
    releaseA(); await new Promise(resolve => setTimeout(resolve, 20))
    assert.equal(writerStarted, false); assert.equal(db.getTurn(exclusive.id).status, 'queued')
    releaseB(); await until(() => queue.isIdle())
    assert.equal(db.getTurn(exclusive.id).status, 'completed')
  } finally { releaseA(); releaseB(); await queue.close(); db.close(); await rm(dir, { recursive: true, force: true }) }
})

test('later readers cannot bypass a queued overlapping writer', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-workspace-writer-fairness-'))
  const db = new Repository(join(dir, 'state.sqlite')); db.setSetting('maxParallel', 3)
  let release!: () => void, firstReaderStarted = false
  const gate = new Promise<void>(resolve => { release = resolve })
  const order: string[] = []
  const reader: EngineAdapter = { descriptor: { id: 'local', name: 'Reader', ready: true, description: '', capabilities: { steer: false, tools: false, write: false } }, async execute(request) {
    if (request.prompt === 'first reader') { firstReaderStarted = true; await gate }
    order.push(request.prompt)
    return { content: request.prompt, usage: unknownUsage() }
  } }
  const writer: EngineAdapter = { descriptor: { id: 'writer', name: 'Writer', ready: true, description: '', capabilities: { steer: false, tools: false, write: true, shellExec: true } }, async execute(request) {
    order.push(request.prompt)
    return { content: request.prompt, usage: unknownUsage() }
  } }
  const queue = new Scheduler(db, new Map([['local', reader], ['writer', writer]]))
  try {
    const workspace = db.createWorkspace('Shared', dir, false)
    const firstSession = db.createSession(workspace.id, 'First reader', 'local')
    const writerSession = db.createSession(workspace.id, 'Writer', 'writer')
    const laterSession = db.createSession(workspace.id, 'Later reader', 'local')
    const first = db.enqueue(firstSession.id, 'first reader', 'local', 'first-reader', 30, undefined, 'diagnostic')
    queue.notify(); await until(() => firstReaderStarted)
    const exclusive = db.enqueue(writerSession.id, 'writer', 'writer', 'writer')
    const later = db.enqueue(laterSession.id, 'later reader', 'local', 'later-reader', 30, undefined, 'diagnostic')
    queue.notify(); await new Promise(resolve => setTimeout(resolve, 30))
    assert.equal(db.getTurn(exclusive.id).status, 'queued')
    assert.equal(db.getTurn(later.id).status, 'queued', 'a later shared reader must not extend the older writer wait')
    release(); await until(() => queue.isIdle())
    assert.deepEqual(order, ['first reader', 'writer', 'later reader'])
    assert.equal(db.getTurn(first.id).status, 'completed')
  } finally { release(); await queue.close(); db.close(); await rm(dir, { recursive: true, force: true }) }
})

test('scheduler pins the API configuration together with instrumentation before asynchronous workspace validation', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-scheduler-model-snapshot-'))
  const db = new Repository(join(dir, 'state.sqlite'))
  const observed: { path: string; model: string; authorization?: string }[] = []
  const server = createServer(async (request, response) => {
    const parts: Buffer[] = []
    for await (const part of request) parts.push(part)
    const body = JSON.parse(Buffer.concat(parts).toString('utf8'))
    observed.push({ path: request.url!, model: body.model, authorization: request.headers.authorization })
    response.setHeader('Content-Type', 'application/json')
    response.end('{"choices":[{"message":{"content":"Pinned fixture"},"finish_reason":"stop"}]}')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  let current = { baseUrl: origin + '/before', model: 'before-model', apiKey: 'dummy-scheduler-before-key' }, recorded = ''
  const engines = await createEngines({ apiConfig: () => current })
  const queue = new Scheduler(db, engines, text => text, () => {
    recorded = current.model
    queueMicrotask(() => { current = { baseUrl: origin + '/after', model: 'after-model', apiKey: 'dummy-scheduler-after-key' } })
    return { finish() {} }
  })
  try {
    const workspace = db.createWorkspace('Fixture', dir, false), session = db.createSession(workspace.id, 'Fixture', 'openai')
    const turn = db.enqueue(session.id, 'Fixture', 'openai', crypto.randomUUID())
    queue.notify()
    for (let i = 0; i < 200 && !['completed', 'failed'].includes(db.getTurn(turn.id).status); i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(db.getTurn(turn.id).status, 'completed')
    assert.equal(recorded, 'before-model')
    assert.deepEqual(observed, [{ path: '/before/chat/completions', model: 'before-model', authorization: 'Bearer dummy-scheduler-before-key' }])
  } finally { await queue.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); db.close(); await rm(dir, { recursive: true, force: true }) }
})
