import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { EvolutionService } from '../src/server/evolution/service.js'
import { unknownUsage } from '../src/server/errors.js'
import type { ForgeRequest, ForgeResult, ExecutionTrace } from '../src/shared/evolution.js'
import type { Turn, Workspace, Session } from '../src/shared/types.js'

const recipe = { name: 'Double recipe', summary: 'A reusable double recipe', skillMarkdown: '# Double\nReturn n times two.' }
const solid = { ...recipe, source: 'function run(input) { return input.n * 2 }', inputSchema: { type: 'object' as const, properties: { n: { type: 'number' as const } }, required: ['n'] } }
async function fixture(generate?: (request: ForgeRequest) => Promise<ForgeResult>) {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-toolsmith-')); let idle = false
  const workspace: Workspace = { id: 'w', name: 'temporary', path: dir, isGit: false, createdAt: new Date().toISOString() }
  const session: Session = { id: 's', workspaceId: 'w', title: 'source', engineId: 'codex', archived: false, createdAt: workspace.createdAt, updatedAt: workspace.createdAt }
  const turns = new Map<string, Turn>()
  const options = { dataDir: dir, workspaceExists: (id: string) => id === 'w', resolveTurn: (id: string) => ({ turn: turns.get(id)!, workspace, session }), isIdle: () => idle, generate, redact: (text: string) => text.replaceAll('SECRET', '[redacted]') }
  let service = await EvolutionService.open(options)
  const traces: ExecutionTrace[] = []
  for (let i = 1; i <= 3; i++) {
    const at = new Date().toISOString(); const turn: Turn = { id: randomUUID(), sessionId: 's', prompt: 'Double SECRET', engineId: 'codex', status: 'completed', createdAt: at, startedAt: at, completedAt: at, error: null, usage: { inputTokens: 800, outputTokens: null, cachedTokens: null, costUsd: null }, clientRequestId: randomUUID() }; turns.set(turn.id, turn)
    service.startTrace(turn, 'w', 'A'); service.finishTrace(turn)
    traces.push(service.feedbackTrace(turn.id, { verdict: 'accepted', family: 'double', sample: { input: { n: i }, expected: i * 2 } }))
  }
  return { dir, turns, traces, idle: (value: boolean) => { idle = value }, get service() { return service }, restart: async () => { await service.close(); service = await EvolutionService.open(options) }, close: async () => { try { await service.close() } finally { await rm(dir, { recursive: true, force: true }) } } }
}
const turnOfLoop = () => new Promise<void>(resolve => setImmediate(resolve))

test('manual generation is idle-only, quota counts attempts across restart and does not fabricate usage', async () => {
  const f = await fixture(async () => ({ document: recipe, usage: unknownUsage() }))
  try {
    const body = { workspaceId: 'w', kind: 'skill' as const, traceIds: f.traces.map(trace => trace.id) }
    const first = f.service.createJob(body)
    await f.service.tick(); assert.equal(f.service.overview('w').jobs.find(job => job.id === first.id)?.status, 'queued')
    f.idle(true); await f.service.tick()
    assert.equal(f.service.overview('w').jobs.find(job => job.id === first.id)?.status, 'completed')
    assert.equal(f.service.overview('w').jobs[0].usage.costUsd, null)
    const second = f.service.createJob(body); await f.service.tick(); assert.equal(f.service.overview('w').jobs.find(job => job.id === second.id)?.status, 'completed')
    await f.restart()
    const third = f.service.createJob(body); await f.service.tick()
    assert.equal(f.service.overview('w').jobs.find(job => job.id === third.id)?.status, 'queued')
  } finally { await f.close() }
})

test('preemption aborts the generator synchronously and interrupted work is not silently retried', async () => {
  let signal: AbortSignal | undefined
  const f = await fixture(request => { signal = request.signal; return new Promise((_, reject) => request.signal.addEventListener('abort', () => reject(new Error('SECRET aborted')), { once: true })) })
  try {
    f.idle(true); const job = f.service.createJob({ workspaceId: 'w', kind: 'skill', traceIds: [f.traces[0].id] })
    const running = f.service.tick(); await turnOfLoop(); assert.ok(signal)
    f.idle(false); f.service.preempt(); assert.equal(signal!.aborted, true)
    await running
    assert.equal(f.service.overview('w').jobs.find(item => item.id === job.id)?.status, 'interrupted')
    assert.equal(JSON.stringify(f.service.overview('w')).includes('SECRET'), false)
    await f.restart(); f.idle(true); await f.service.tick()
    assert.equal(f.service.overview('w').jobs.find(item => item.id === job.id)?.status, 'interrupted')
  } finally { await f.close() }
})

test('cancel, shutdown and unavailable generation produce actionable persisted terminal states', async () => {
  const f = await fixture()
  try {
    const first = f.service.createJob({ workspaceId: 'w', kind: 'skill', traceIds: [f.traces[0].id] })
    assert.equal((await f.service.cancelJob(first.id)).status, 'cancelled')
    const retry = f.service.retryJob(first.id); assert.equal(retry.status, 'queued')
    f.idle(true); await f.service.tick()
    const failed = f.service.overview('w').jobs[0]
    assert.equal(failed.status, 'failed'); assert.match(failed.error!, /unavailable|configure/i)
  } finally { await f.close() }
  const hanging = await fixture(request => new Promise((_, reject) => request.signal.addEventListener('abort', () => reject(new Error('Stopped after shutdown')), { once: true })))
  try {
    hanging.idle(true); const job = hanging.service.createJob({ workspaceId: 'w', kind: 'skill', traceIds: [hanging.traces[0].id] })
    const running = hanging.service.tick(); await turnOfLoop(); await hanging.restart(); await running
    assert.equal(hanging.service.overview('w').jobs.find(item => item.id === job.id)?.status, 'interrupted')
  } finally { await hanging.close() }
})

test('generated assertions and arbitrary filenames cannot become trusted validation evidence', async () => {
  const f = await fixture(async () => ({ document: { ...recipe, tests: [{ input: 1, expected: 2 }], filename: '../../bad' } as any, usage: unknownUsage() }))
  try {
    f.idle(true); f.service.createJob({ workspaceId: 'w', kind: 'skill', traceIds: f.traces.map(trace => trace.id) }); await f.service.tick()
    assert.equal(f.service.overview('w').jobs[0].status, 'failed')
    assert.match(f.service.overview('w').jobs[0].error!, /unknown field/i)
    assert.equal(f.service.overview('w').capabilities.length, 0)
  } finally { await f.close() }
})

test('automatic discovery is opt-in and only promotes solid output with three independent accepted historical cases', async () => {
  const f = await fixture(async request => ({ document: request.kind === 'skill' ? recipe : solid, usage: unknownUsage() }))
  try {
    f.idle(true); await f.service.tick(); assert.equal(f.service.overview('w').jobs.length, 0)
    f.service.updateSettings({ autoForge: true, autoPromote: true })
    await f.service.tick(); await f.service.tick()
    const overview = f.service.overview('w'), tool = overview.capabilities.find(c => c.kind === 'tool')
    assert.equal(tool?.status, 'active'); assert.equal(tool?.validation?.historicalSamples, 3)
    assert.equal(new Set(tool?.tests.map(sample => sample.traceId)).size, 3)
    assert.equal(tool?.tests.some(sample => sample.provenance !== 'trace'), false)
    await f.service.tick(); assert.equal(f.service.overview('w').jobs.length, 2)
  } finally { await f.close() }
})

test('generated recipe stays out of model search and reading until reviewed by exact version and hash', async () => {
  const f = await fixture(async () => ({ document: recipe, usage: unknownUsage() }))
  try {
    f.idle(true); f.service.updateSettings({ autoForge: true }); await f.service.tick()
    const saved = f.service.overview('w').capabilities[0]
    assert.equal(saved.status, 'draft')
    assert.equal(f.service.search('w', 'Double').length, 0)
    await assert.rejects(f.service.call('capabilities_read', { id: saved.id }, { workspaceId:'w', turnId:null, engineId:'manual', model:'none' }))
    await assert.rejects(f.service.reviewRecipe(saved.id, { version: saved.version, hash: 'incorrect' }))
    await f.service.reviewRecipe(saved.id, { version: saved.version, hash: saved.hash })
    assert.equal(f.service.search('w', 'Double')[0].id, saved.id)
    await f.service.archive(saved.id)
    f.service.feedbackTrace(f.traces[0].id, { verdict: 'corrected' })
    await f.service.restore(saved.id)
    assert.equal(f.service.search('w', 'Double').length, 0, 'restoring an archive cannot revive withdrawn recipe evidence')
    await assert.rejects(f.service.reviewRecipe(saved.id, { version: saved.version, hash: saved.hash }))
  } finally { await f.close() }
})

test('a rebuilt candidate retains the old user benchmarks, version and correction context', async () => {
  let request: ForgeRequest | undefined
  const f = await fixture(async next => { request = next; return {document:solid, usage:unknownUsage()} })
  try {
    const parent = await f.service.create({...recipe, kind:'skill', workspaceId:'w'})
    const old = await f.service.create({...solid, kind:'tool', workspaceId:'w', parentId:parent.id, tests:[{name:'zero',input:{n:0},expected:0}]})
    await f.service.melt(old.id, 'new evidence')
    f.service.feedbackTrace(f.traces[0].id, {verdict:'corrected'})
    const job = f.service.rebuild(old.id, {traceIds:f.traces.map(trace => trace.id)})
    f.idle(true); await f.service.tick()
    const completed = f.service.overview('w').jobs.find(value => value.id === job.id)!
    assert.equal(completed.status, 'completed'); assert.equal(request?.baseline?.hash, old.hash)
    assert.equal(request?.traces[0].feedback, 'corrected')
    const rebuilt = f.service.get(completed.capabilityId!)
    assert.equal(rebuilt.replacesId, old.id); assert.equal(rebuilt.status, 'draft')
    assert.ok(rebuilt.tests.some(test => test.name === 'zero' && test.expected === 0))
    assert.equal(rebuilt.validation?.historicalSamples, 2)
  } finally { await f.close() }
})

test('multiple copies of one trusted input do not qualify a generated tool for automatic promotion', async () => {
  const f = await fixture(async request => ({ document: request.kind === 'skill' ? recipe : solid, usage: unknownUsage() }))
  try {
    for (const trace of f.traces) f.service.feedbackTrace(trace.id, { verdict: 'accepted', sample: { input:{ n: 2 }, expected:4 } })
    f.idle(true); f.service.updateSettings({ autoForge: true, autoPromote: true }); await f.service.tick(); await f.service.tick()
    assert.equal(f.service.overview('w').capabilities.find(c => c.kind === 'tool')?.status, 'draft')
  } finally { await f.close() }
})

test('automatic generation keeps a validated solid draft while auto promotion is off', async () => {
  const f = await fixture(async request => ({ document: request.kind === 'skill' ? recipe : solid, usage: unknownUsage() }))
  try {
    f.idle(true); f.service.updateSettings({ autoForge: true })
    await f.service.tick(); await f.service.tick()
    const tool = f.service.overview('w').capabilities.find(c => c.kind === 'tool')
    assert.equal(tool?.status, 'draft'); assert.equal(tool?.validation?.passed, true)
  } finally { await f.close() }
})

test('failed automatic evidence does not create an endless retry loop', async () => {
  const f = await fixture(async () => { throw new Error('SECRET provider failure') })
  try {
    f.idle(true); f.service.updateSettings({ autoForge: true })
    await f.service.tick(); await f.service.tick(); await f.service.tick()
    assert.equal(f.service.overview('w').jobs.length, 1)
    assert.equal(f.service.overview('w').jobs[0].status, 'failed')
    assert.equal(f.service.overview('w').jobs[0].error, '[toolsmith:generate] [redacted] provider failure')
  } finally { await f.close() }
})

test('foreground preemption stops generated validation without cancelling an unrelated manual invocation', async () => {
  const f = await fixture(async () => ({ document: { ...solid, source: 'function run(input) { while (true) {} }' }, usage: unknownUsage() }))
  try {
    const parent = await f.service.create({ ...recipe, workspaceId: 'w', kind: 'skill' })
    const manual = await f.service.create({ ...solid, source: 'function run(input) { if(input.n === 9) for(let i=0;i<1000000;i++) {} return input.n*2 }', workspaceId: 'w', kind: 'tool', tests: [{ name: 'two', input: { n: 2 }, expected: 4 }] })
    await f.service.validate(manual.id); await f.service.promote(manual.id)
    f.idle(true); const job = f.service.createJob({ workspaceId: 'w', kind: 'tool', parentId: parent.id, traceIds: f.traces.map(trace => trace.id) })
    const running = f.service.tick()
    for (let i = 0; i < 30 && f.service.overview('w').capabilities.length < 3; i++) await turnOfLoop()
    assert.equal(f.service.overview('w').capabilities.length, 3)
    const invocation = f.service.invoke(manual.id, { n: 9 }, 'foreground', { workspaceId: 'w', turnId: null, engineId: 'manual', model: 'none' })
    await turnOfLoop(); f.idle(false); f.service.preempt()
    const receipt = await invocation; await running
    assert.equal(receipt.status, 'completed'); assert.equal(receipt.output, 18)
    assert.equal(f.service.overview('w').jobs.find(item => item.id === job.id)?.status, 'interrupted')
  } finally { await f.close() }
})

test('the 120 second deadline includes generated validation after generation returns', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const f = await fixture(async () => ({ document: solid, usage: unknownUsage() }))
  try {
    const parent = await f.service.create({ ...recipe, workspaceId: 'w', kind: 'skill' })
    f.idle(true); const job = f.service.createJob({ workspaceId: 'w', kind: 'tool', parentId: parent.id, traceIds: f.traces.map(trace => trace.id) })
    const running = f.service.tick()
    for (let i = 0; i < 30 && f.service.overview('w').capabilities.length < 2; i++) await turnOfLoop()
    assert.equal(f.service.overview('w').capabilities.length, 2)
    t.mock.timers.tick(120001)
    await running
    const result = f.service.overview('w').jobs.find(item => item.id === job.id)!
    assert.equal(result.status, 'failed'); assert.match(result.error!, /deadline|120 second/i)
    assert.equal(f.service.overview('w').capabilities.find(c => c.kind === 'tool')?.status, 'draft')
  } finally { await f.close() }
})

test('cancel retains generator ownership through asynchronous cleanup and close drains it', async () => {
  let active = 0, peak = 0
  const releases: (() => void)[] = []
  const f = await fixture(request => {
    active++; peak = Math.max(peak, active)
    return new Promise((_, reject) => request.signal.addEventListener('abort', () => { releases.push(() => { active--; reject(new Error('Cleanup completed')) }) }, { once: true }))
  })
  try {
    f.idle(true); const first = f.service.createJob({ workspaceId: 'w', kind: 'skill', traceIds: [f.traces[0].id] })
    const running = f.service.tick(); await turnOfLoop(); assert.equal(active, 1)
    await f.service.cancelJob(first.id); await running
    const second = f.service.createJob({ workspaceId: 'w', kind: 'skill', traceIds: [f.traces[0].id] })
    const next = f.service.tick(); await turnOfLoop()
    assert.equal(f.service.overview('w').jobs.find(job => job.id === second.id)?.status, 'queued')
    await next
    assert.equal(peak, 1)
    let closed = false
    const closing = f.service.close().then(() => { closed = true })
    await turnOfLoop(); assert.equal(closed, false, 'shutdown must wait for signal-honoring cleanup')
    releases.splice(0).forEach(release => release()); await closing
    assert.equal(active, 0)
  } finally { const closing = f.close(); releases.splice(0).forEach(release => release()); await closing }
})

test('uncooperative generator keeps its slot and bounded close reports cleanup timeout without late publication', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let release: ((value: ForgeResult) => void) | undefined, calls = 0
  const f = await fixture(() => { calls++; return new Promise(resolve => { release = resolve }) })
  try {
    f.idle(true); const first = f.service.createJob({ workspaceId: 'w', kind: 'skill', traceIds: [f.traces[0].id] })
    const running = f.service.tick(); await turnOfLoop(); await f.service.cancelJob(first.id); await running
    const second = f.service.createJob({ workspaceId: 'w', kind: 'skill', traceIds: [f.traces[0].id] }); const next = f.service.tick(); await turnOfLoop()
    assert.equal(calls, 1); assert.equal(f.service.overview('w').jobs.find(job => job.id === second.id)?.status, 'queued')
    await next
    const closing = f.service.close(), rejected = assert.rejects(closing, /cleanup.*5 second|5 second.*cleanup/i)
    await turnOfLoop(); t.mock.timers.tick(5001); await rejected
    release!({ document: recipe, usage: unknownUsage() }); await turnOfLoop()
    await assert.rejects(f.service.create({ ...recipe, workspaceId: 'w', kind: 'skill' }), /shutting down/i)
  } finally { release?.({ document: recipe, usage: unknownUsage() }); await f.close().catch(error => { assert.match(String(error), /cleanup/i) }) }
})

test('full automatic discovery queue still consumes an already queued job', async () => {
  const f = await fixture(async () => ({ document: recipe, usage: unknownUsage() }))
  try {
    const queued = Array.from({ length: 100 }, () => f.service.createJob({ workspaceId: 'w', kind: 'skill', traceIds: [f.traces[0].id] }))
    f.service.updateSettings({ autoForge: true }); f.idle(true)
    await f.service.tick()
    assert.equal(f.service.overview('w').jobs.find(job => job.id === queued[0].id)?.status, 'completed')
    assert.equal(f.service.overview('w').jobs.filter(job => job.status === 'queued').length, 99)
  } finally { await f.close() }
})

test('discovery finds an older eligible recipe and existing child beyond the overview bound', async () => {
  const f = await fixture(async () => ({ document: recipe, usage: unknownUsage() }))
  try {
    const parent = await f.service.create({ ...recipe, workspaceId: 'w', kind: 'skill', family: 'double' })
    await f.service.create({ ...solid, workspaceId: 'w', kind: 'tool', family: 'double', parentId: parent.id })
    for (let i = 0; i < 100; i++) await f.service.create({ ...solid, name: `Draft ${i}`, workspaceId: 'w', kind: 'tool' })
    assert.equal(f.service.overview('w').capabilities.some(c => c.id === parent.id), false)
    f.service.updateSettings({ autoForge: true }); f.idle(true); await f.service.tick()
    assert.equal(f.service.overview('w').jobs.length, 0, 'existing family and child must suppress duplicate discovery')
    assert.equal(f.service.catalog('w').some(c => c.id === parent.id), true)
  } finally { await f.close() }
})

test('history discovery advances by family across restarts without starving a quieter family', async () => {
  const f = await fixture(async () => ({ document: recipe, usage: unknownUsage() }))
  try {
    const source = [...f.turns.values()][0]
    for (let i = 0; i < 40; i++) {
      const turn = { ...source, id: randomUUID() }; f.turns.set(turn.id, turn)
      f.service.startTrace(turn, 'w', 'A'); f.service.finishTrace(turn)
      f.service.feedbackTrace(turn.id, { verdict: 'accepted', family: 'a-' + String(i).padStart(2, '0') })
    }
    f.service.updateSettings({ autoForge: true }); f.idle(true); await f.service.tick()
    assert.equal(f.service.overview('w').jobs.length, 0, 'one idle pass has a bounded family budget')
    await f.restart(); await f.service.tick()
    assert.equal(f.service.overview('w').jobs[0]?.status, 'completed')
    assert.deepEqual(new Set(f.service.overview('w').jobs[0].traceIds), new Set(f.traces.map(t => t.id)))
  } finally { await f.close() }
})

test('withdrawn feedback prevents queued automatic work from sending old evidence to the generator', async () => {
  let calls = 0
  const f = await fixture(async () => { calls++; return { document: recipe, usage: unknownUsage() } })
  try {
    f.service.updateSettings({ autoForge: true })
    ;(f.service as any).discover()
    assert.equal(f.service.overview('w').jobs[0]?.status, 'queued')
    f.service.feedbackTrace(f.traces[0].id, { verdict: 'unrated' })
    f.idle(true); await f.service.tick()
    assert.equal(calls, 0)
    assert.equal(f.service.overview('w').jobs[0]?.status, 'cancelled')
  } finally { await f.close() }
})

test('disabling autoForge cancels persisted undispatched automatic jobs and preserves manual requests', async () => {
  const f = await fixture(async request => ({ document: request.kind === 'skill' ? recipe : solid, usage: unknownUsage() }))
  try {
    f.service.updateSettings({ autoForge: true, maxJobsPerDay: 1 }); f.idle(true)
    await f.service.tick(); await f.service.tick()
    const automatic = f.service.overview('w').jobs.find(job => job.status === 'queued')!
    assert.ok(automatic)
    f.idle(false); const manual = f.service.createJob({ workspaceId: 'w', kind: 'skill', traceIds: [f.traces[0].id] }); await f.restart()
    f.service.updateSettings({ autoForge: false, maxJobsPerDay: 3 })
    assert.equal(f.service.overview('w').jobs.find(job => job.id === automatic.id)?.status, 'cancelled')
    assert.match(f.service.overview('w').jobs.find(job => job.id === automatic.id)?.error ?? '', /automatic.*disabled/i)
    assert.equal(f.service.overview('w').jobs.find(job => job.id === manual.id)?.status, 'queued')
    f.idle(true); await f.service.tick()
    assert.equal(f.service.overview('w').jobs.find(job => job.id === manual.id)?.status, 'completed')
    f.service.retryJob(automatic.id); f.service.updateSettings({ autoForge: false }); await f.service.tick()
    assert.equal(f.service.overview('w').jobs.find(job => job.id === automatic.id)?.status, 'completed', 'explicit retry is now a manual request')
  } finally { await f.close() }
})

test('restart with disabled settings never dispatches an automatic job left queued before cancellation persisted', async () => {
  const f = await fixture(async () => ({ document: recipe, usage: unknownUsage() }))
  try {
    f.service.updateSettings({ autoForge: true, maxJobsPerDay: 1 }); f.idle(true); await f.service.tick(); await f.service.tick()
    const automatic = f.service.overview('w').jobs.find(job => job.status === 'queued')!
    f.idle(false); const manual = f.service.createJob({ workspaceId: 'w', kind: 'skill', traceIds: [f.traces[0].id] })
    const db = new DatabaseSync(join(f.dir, 'evolution.sqlite'))
    try { db.prepare("UPDATE settings SET value=json_set(value,'$.autoForge',json('false'),'$.maxJobsPerDay',3) WHERE key='evolution'").run() } finally { db.close() }
    await f.restart(); f.idle(true); await f.service.tick()
    assert.equal(f.service.overview('w').jobs.find(job => job.id === automatic.id)?.status, 'queued')
    assert.equal(f.service.overview('w').jobs.find(job => job.id === manual.id)?.status, 'completed')
  } finally { await f.close() }
})
