import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile, rename, mkdir, symlink, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { EvolutionService } from '../src/server/evolution/service.js'
import { handleEvolutionRoute } from '../src/server/evolution/routes.js'
import { unknownUsage } from '../src/server/errors.js'
import type { CapabilityDraft } from '../src/shared/evolution.js'
import type { Turn, Session, Workspace } from '../src/shared/types.js'

const schema = { type: 'object', properties: { n: { type: 'number' } }, required: ['n'], additionalProperties: false } as const
const draft = (): CapabilityDraft => ({ workspaceId: 'w', name: 'Double', summary: 'Double a number', kind: 'tool', skillMarkdown: '# Double', source: 'function run(input) { return input.n * 2 }', inputSchema: schema as any, tests: [{ name: 'Two', input: { n: 2 }, expected: 4 }] })
const context = { workspaceId: 'w', turnId: null, engineId: 'manual', model: 'none' }
async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-evolution-'))
  const turns = new Map<string, Turn>()
  const workspace: Workspace = { id: 'w', name: 'test', path: dir, isGit: false, createdAt: new Date().toISOString() }
  const session: Session = { id: 's', workspaceId: 'w', title: 'test', engineId: 'codex', archived: false, createdAt: workspace.createdAt, updatedAt: workspace.createdAt }
  const options = { dataDir: dir, workspaceExists: (id: string) => id === 'w' || id === 'other', resolveTurn: (id: string) => { const turn = turns.get(id); if (!turn) throw new Error('missing turn'); return { turn, session, workspace } }, redact: (text: string) => text.replaceAll('SECRET', '[redacted]') }
  let service = await EvolutionService.open(options)
  function turn(status: Turn['status'] = 'completed') { const at = new Date().toISOString(); const result: Turn = { id: randomUUID(), sessionId: 's', prompt: 'inspect SECRET', engineId: 'codex', status, createdAt: at, startedAt: at, completedAt: status === 'running' ? null : at, error: null, usage: unknownUsage(), clientRequestId: randomUUID() }; turns.set(result.id, result); return result }
  return { dir, turns, turn, get service() { return service }, restart: async () => { await service.close(); service = await EvolutionService.open(options) }, close: async () => { await service.close(); await rm(dir, { recursive: true, force: true }) } }
}

test('solid lifecycle persists immutable versions, trusted validation and real idempotent receipts', async () => {
  const f = await setup()
  try {
    const created = await f.service.create(draft())
    assert.equal(created.status, 'draft')
    await assert.rejects(f.service.promote(created.id), /validat|trusted/i)
    const validated = await f.service.validate(created.id)
    assert.equal(validated.validation?.passed, true)
    assert.equal(validated.validation?.historicalSamples, 0)
    await f.service.promote(created.id)
    const [first, duplicate] = await Promise.all([f.service.invoke(created.id, { n: 5 }, 'request', context), f.service.invoke(created.id, { n: 5 }, 'request', context)])
    assert.equal(first.output, 10); assert.equal(first.id, duplicate.id)
    await assert.rejects(f.service.invoke(created.id, { n: 6 }, 'request', context), /different|bound/i)
    await assert.rejects(f.service.invoke(created.id, { n: 5 }, 'other', { ...context, workspaceId: 'other' }), /workspace/i)
    const oldSource = await readFile(created.sourcePath, 'utf8')
    const revised = await f.service.revise(created.id, { source: 'function run(input) { return input.n * 3 }' })
    assert.equal(revised.version, 2); assert.equal(revised.validation, null); assert.equal(revised.status, 'draft')
    assert.notEqual(revised.hash, validated.hash); assert.equal(await readFile(created.sourcePath, 'utf8'), oldSource)
    await assert.rejects(f.service.invoke(created.id, { n: 5 }, 'fresh', context), /active|validat/i)
    await f.restart()
    assert.equal(f.service.get(created.id).history.length, 2)
    assert.equal(f.service.get(created.id).invocations[0].version, 1)
    const db = new DatabaseSync(join(f.dir, 'evolution.sqlite'))
    try { assert.equal(db.prepare('PRAGMA journal_mode').get()?.journal_mode, 'wal') } finally { db.close() }
  } finally { await f.close() }
})

test('artifact edits cannot execute or promote a formerly validated source', async () => {
  const f = await setup()
  try {
    const c = await f.service.create(draft()); await f.service.validate(c.id); await f.service.promote(c.id)
    await writeFile(c.sourcePath, 'function run(input) { return 999 }')
    await assert.rejects(f.service.invoke(c.id, { n: 1 }, 'tampered', context), /integrity|artifact|hash/i)
    assert.equal(f.service.get(c.id).invocations.length, 0)
  } finally { await f.close() }
})

test('trace feedback checks persisted completion, bounds observed output and redacts samples', async () => {
  const f = await setup()
  try {
    const t = f.turn('running'); f.service.startTrace(t, 'w', 'model')
    assert.throws(() => f.service.feedbackTrace(t.id, { verdict: 'accepted' }), /complet/i)
    for (let i = 0; i < 70; i++) f.service.appendStep(t.id, { kind: 'command', label: 'SECRET', output: 'SECRET' + 'x'.repeat(2000), at: t.createdAt })
    f.turns.set(t.id, { ...t, status: 'cancelled', completedAt: new Date().toISOString() })
    f.service.finishTrace({ ...t, status: 'completed' })
    assert.equal(f.service.trace(t.id).status, 'cancelled')
    assert.equal(f.service.trace(t.id).capture, 'partial')
    assert.ok(f.service.trace(t.id).steps.length <= 64)
    assert.ok(Buffer.byteLength(f.service.trace(t.id).steps.map(step => step.output ?? '').join('')) <= 65536)
    assert.equal(JSON.stringify(f.service.trace(t.id)).includes('SECRET'), false)
    const done = f.turn(); f.service.startTrace(done, 'w', 'model'); f.service.finishTrace(done)
    const feedback = f.service.feedbackTrace(done.id, { verdict: 'accepted', family: 'double', sample: { input: 'SECRET', expected: 'SECRET' } })
    assert.deepEqual(feedback.sample, { input: '[redacted]', expected: '[redacted]' })
    assert.equal(feedback.capture, 'unavailable'); assert.equal(feedback.usage.costUsd, null)
  } finally { await f.close() }
})

test('successful trace steps expose task-bound adoption evidence', async () => {
  const f = await setup()
  try {
    const t = f.turn('running'); f.service.startTrace(t, 'w', 'model')
    f.service.appendStep(t.id, { kind: 'command', label: 'real check', exitCode: 0, at: t.createdAt })
    const step = f.service.trace(t.id).steps[0]
    assert.ok(step.id)
    assert.equal(f.service.hasSuccessfulStep(t.id, step.id), true)
    assert.equal(f.service.hasSuccessfulStep('other-turn', step.id), false)
    f.service.appendStep(t.id, { kind: 'tool', label: 'failed', output: JSON.stringify({ status: 'failed' }), at: t.createdAt })
    const failed = f.service.trace(t.id).steps[1]
    assert.equal(f.service.hasSuccessfulStep(t.id, failed.id!), false)
    const ctx = { ...context, turnId: t.id, engineId: 'codex', model: 'model' }
    const scratch = await f.service.call('capability_invoke', { operation: 'scratch', source: 'function run() { return 42 }', input: {} }, ctx) as any
    assert.ok(scratch.evidence?.id); assert.equal(f.service.hasSuccessfulStep(t.id, scratch.evidence.id), true)
    const before = f.service.trace(t.id).steps.length
    f.service.appendStep(t.id, { kind: 'tool', label: 'capability_invoke', output: JSON.stringify({ arguments: { operation: 'scratch' }, result: scratch }), at: t.createdAt })
    assert.equal(f.service.trace(t.id).steps.length, before, 'the engine callback preserves the generated step instead of duplicating it')
    assert.equal(f.service.hasSuccessfulStep(t.id, scratch.evidence.id), true)
    const c = await f.service.create(draft()); await f.service.validate(c.id); await f.service.promote(c.id)
    const receipt = await f.service.invoke(c.id, { n: 2 }, 'step-evidence', ctx)
    assert.ok(receipt.evidence); assert.equal(f.service.hasSuccessfulStep(t.id, receipt.evidence.id), true)
    assert.deepEqual(await f.service.invoke(c.id, { n: 2 }, 'step-evidence', ctx), receipt)
    await assert.rejects(f.service.call('capability_invoke', { operation: 'scratch', source: 'function run() { throw Error("failed") }', input: {} }, ctx), /failed/i)
    const unproven = { kind: 'tool' as const, label: 'unproven', output: JSON.stringify({ status: 'completed', evidence: { kind: 'step', id: 'invented' } }), at: t.createdAt }
    f.service.appendStep(t.id, unproven)
    assert.equal(f.service.hasSuccessfulStep(t.id, 'invented'), false)
  } finally { await f.close() }
})

test('verified health cohorts have honest denominators and exact model policies survive archive and restore', async () => {
  const f = await setup()
  try {
    const c = await f.service.create(draft()); await f.service.validate(c.id); await f.service.promote(c.id)
    for (let i = 0; i < 5; i++) {
      const t = f.turn('running'); f.service.startTrace(t, 'w', 'A', [], { modelProvenance: 'observed' })
      const receipt = await f.service.invoke(c.id, { n: i }, `feedback-${i}`, { ...context, turnId: t.id, engineId: 'codex', model: 'A' })
      f.service.feedbackInvocation(receipt.id, i < 2 ? 'corrected' : 'accepted')
      f.turns.set(t.id, { ...t, status: 'completed' }); f.service.finishTrace(t)
    }
    const melted = f.service.get(c.id)
    assert.equal(melted.status, 'active'); assert.match(melted.modelPolicies![0].reason, /2 次需要纠正/); assert.equal(melted.modelPolicies![0].model, 'A')
    assert.deepEqual(melted.health[0].corrections, { count: 2, total: 5, rate: 0.4 })
    assert.deepEqual(melted.health[0].failures, { count: 0, total: 5, rate: 0 })
    assert.equal(melted.health[0].bypasses.rate, 0)
    await f.service.archive(c.id); assert.equal(f.service.catalog('w').length, 0)
    assert.equal((await f.service.restore(c.id)).status, 'active')
    await f.service.promote(c.id)
    const newModel = await f.service.invoke(c.id, { n: 1 }, 'model-B', { ...context, model: 'B' })
    f.service.feedbackInvocation(newModel.id, 'accepted')
    const cohorts = f.service.get(c.id).health
    assert.equal(cohorts.find(h => h.model === 'B')?.corrections.total, 1)
  } finally { await f.close() }
})

test('bypass requires actual offer, deduplicates by turn and execution wins', async () => {
  const f = await setup()
  try {
    const c = await f.service.create(draft()); await f.service.validate(c.id); await f.service.promote(c.id)
    const t = f.turn('running'), ctx = { ...context, turnId: t.id, engineId: 'codex', model: 'A' }
    f.service.startTrace(t, 'w', 'A')
    await assert.rejects(f.service.call('capabilities_bypass', { id: c.id, reason: 'wrong shape' }, ctx), /offered|read/i)
    await f.service.call('capabilities_read', { id: c.id }, ctx)
    await f.service.call('capabilities_bypass', { id: c.id, reason: 'wrong shape' }, ctx)
    await f.service.call('capabilities_bypass', { id: c.id, reason: 'again' }, ctx)
    assert.deepEqual(f.service.get(c.id).health[0].bypasses, { count: 1, total: 1, rate: 1 })
    await f.service.invoke(c.id, { n: 1 }, 'used', ctx)
    assert.deepEqual(f.service.get(c.id).health[0].bypasses, { count: 0, total: 1, rate: 0 })
  } finally { await f.close() }
})

test('revocation of accepted historical evidence invalidates promotion', async () => {
  const f = await setup()
  try {
    const t = f.turn(); f.service.startTrace(t, 'w', 'A'); f.service.finishTrace(t)
    f.service.feedbackTrace(t.id, { verdict: 'accepted', sample: { input: { n: 2 }, expected: 4 } })
    const c = await f.service.create({ ...draft(), tests: [], traceIds: [t.id] })
    await f.service.validate(c.id)
    f.service.feedbackTrace(t.id, { verdict: 'corrected' })
    await assert.rejects(f.service.promote(c.id), /trusted|evidence|validat/i)
  } finally { await f.close() }
})

test('invalid public documents and partial settings fail without mutation', async () => {
  const f = await setup()
  try {
    await assert.rejects(f.service.create({ ...draft(), workspaceId: 'absent' }), /workspace/i)
    await assert.rejects(f.service.create({ ...draft(), tests: [{ name: 'fake', input: {}, expected: 0, provenance: 'trace' } as any] }), /unknown|unexpected|provenance/i)
    const before = f.service.settings()
    assert.throws(() => f.service.updateSettings({ autoForge: true, maxJobsPerDay: 0 }), /maxJobsPerDay/i)
    assert.deepEqual(f.service.settings(), before)
    const c = await f.service.create(draft())
    await assert.rejects(f.service.revise(c.id, { workspaceId: 'other' }), /immutable|unknown|allowed/i)
    assert.equal(f.service.get(c.id).version, 1)
    const route = await handleEvolutionRoute(f.service, { method: 'GET', path: '/api/evolution', query: new URLSearchParams('workspaceId=w'), body: {} })
    assert.equal(route?.status, 200)
    assert.equal(await handleEvolutionRoute(f.service, { method: 'GET', path: '/unrelated', query: new URLSearchParams(), body: {} }), null)
  } finally { await f.close() }
})

test('an accepted trace sample change withdraws execution and a new revision imports the replacement', async () => {
  const f = await setup()
  try {
    const t = f.turn(); f.service.startTrace(t, 'w', 'A'); f.service.finishTrace(t)
    f.service.feedbackTrace(t.id, { verdict: 'accepted', sample: { input: { n: 2 }, expected: 4 } })
    const c = await f.service.create({ ...draft(), tests: [], traceIds: [t.id] }); await f.service.validate(c.id); await f.service.promote(c.id)
    f.service.feedbackTrace(t.id, { verdict: 'accepted', sample: { input: { n: 3 }, expected: 6 } })
    assert.equal(f.service.get(c.id).status, 'draft'); assert.equal(f.service.get(c.id).validation, null)
    await assert.rejects(f.service.invoke(c.id, { n: 2 }, 'withdrawn', context), /active/i)
    await assert.rejects(f.service.validate(c.id), /changed|trusted/i)
    await f.service.revise(c.id, { summary: 'Current sample' }); const updated = await f.service.validate(c.id)
    assert.equal(updated.validation?.passed, true); assert.deepEqual(updated.tests[0].input, { n: 3 })
    const skill = await f.service.create({ workspaceId: 'w', name: 'Recipe', summary: '', kind: 'skill', skillMarkdown: '# Steps' })
    assert.equal((await f.service.revise(skill.id, { skillMarkdown: '# Better steps' })).status, 'active')
  } finally { await f.close() }
})

test('invocation feedback stays specific and whole task correction never diagnoses a tool', async () => {
  const f = await setup()
  try {
    const c = await f.service.create(draft()); await f.service.validate(c.id); await f.service.promote(c.id)
    const t = f.turn('running'); f.service.startTrace(t, 'w', 'A')
    const receipt = await f.service.invoke(c.id, { n: 2 }, 'linked', { workspaceId: 'w', turnId: t.id, engineId: 'codex', model: 'A' })
    assert.equal(f.service.get(c.id).health[0].corrections.rate, null)
    f.turns.set(t.id, { ...t, status: 'completed', completedAt: new Date().toISOString() }); f.service.finishTrace(t)
    f.service.feedbackTrace(t.id, { verdict: 'corrected' })
    assert.deepEqual(f.service.get(c.id).health[0].corrections, { count: 0, total: 0, rate: null })
    f.service.feedbackInvocation(receipt.id, 'accepted'); f.service.feedbackInvocation(receipt.id, 'accepted')
    assert.deepEqual(f.service.get(c.id).health[0].corrections, { count: 0, total: 1, rate: 0 })
    f.service.feedbackInvocation(receipt.id, 'unrated')
    assert.deepEqual(f.service.get(c.id).health[0].corrections, { count: 0, total: 0, rate: null })
  } finally { await f.close() }
})

test('validation and revision serialize so an old result never authorizes a new source', async () => {
  const f = await setup()
  try {
    const c = await f.service.create(draft())
    const checking = f.service.validate(c.id)
    const replacing = f.service.revise(c.id, { source: 'function run(input) { return 99 }' })
    assert.equal((await checking).version, 1)
    assert.equal((await replacing).version, 2)
    assert.equal(f.service.get(c.id).validation, null)
    await assert.rejects(f.service.promote(c.id), /validat/i)
  } finally { await f.close() }
})

test('shutdown drains active sandbox execution without recording success', async () => {
  const f = await setup()
  try {
    const c = await f.service.create({ ...draft(), source: 'function run(input) { if (input.n === 9) while(true) {} return input.n * 2 }' })
    await f.service.validate(c.id); await f.service.promote(c.id)
    const executing = f.service.invoke(c.id, { n: 9 }, 'interrupt', context)
    await new Promise(resolve => setTimeout(resolve, 25))
    await f.restart()
    assert.equal((await executing).status, 'failed')
    assert.equal(f.service.get(c.id).invocations[0].status, 'failed')
  } finally { await f.close() }
})

test('malformed optional parent and excessive total sample JSON are rejected before queue mutation', async () => {
  const f = await setup()
  try {
    const t = f.turn(); f.service.startTrace(t, 'w', 'A'); f.service.finishTrace(t)
    assert.throws(() => f.service.createJob({ workspaceId: 'w', kind: 'skill', traceIds: [t.id], parentId: '' }), /parent/i)
    assert.equal(f.service.overview('w').jobs.length, 0)
    await assert.rejects(f.service.create({ ...draft(), tests: [{ name: 'large', input: 'x'.repeat(40000), expected: 'y'.repeat(40000) }] }), /64 KiB/i)
  } finally { await f.close() }
})

test('runtime capacity refusal is not an execution receipt or a health failure and request can be retried', async () => {
  const f = await setup(); const controller = new AbortController(); const scratches: Promise<unknown>[] = []
  try {
    const c = await f.service.create(draft()); await f.service.validate(c.id); await f.service.promote(c.id)
    for (let i = 0; i < 2; i++) scratches.push(f.service.call('capabilities_scratch', { source: 'function run(input) { while (true) {} }', input: {} }, context, controller.signal).catch(() => {}))
    await new Promise<void>(resolve => setImmediate(resolve))
    await assert.rejects(f.service.invoke(c.id, { n: 1 }, 'capacity-retry', context), /capacity/i)
    assert.equal(f.service.get(c.id).invocations.length, 0); assert.equal(f.service.get(c.id).health.length, 0)
    controller.abort(); await Promise.allSettled(scratches)
    assert.equal((await f.service.invoke(c.id, { n: 1 }, 'capacity-retry', context)).output, 2)
  } finally { controller.abort(); await Promise.allSettled(scratches); await f.close() }
})

test('close waits for scratch workers to terminate as well as published invocations', async () => {
  const f = await setup(); let settled = false
  try {
    const running = f.service.call('capabilities_scratch', { source: 'function run(input) { while (true) {} }', input: {} }, context).catch(() => {}).finally(() => { settled = true })
    await new Promise<void>(resolve => setImmediate(resolve)); await f.service.close()
    assert.equal(settled, true)
    await running
  } finally { await f.close() }
})

test('pending bypass cannot pause a model before same-turn use or via another health observation', async () => {
  const f = await setup()
  try {
    const c = await f.service.create(draft()); await f.service.validate(c.id); await f.service.promote(c.id)
    const start = () => { const t = f.turn('running'); f.service.startTrace(t, 'w', 'A', [c.id], { modelProvenance: 'observed' }); return { t, ctx: { workspaceId: 'w', turnId: t.id, engineId: 'codex', model: 'A' } } }
    const finish = (t: Turn) => { f.turns.set(t.id, { ...t, status: 'completed', completedAt: new Date().toISOString() }); f.service.finishTrace(t) }
    for (let i = 0; i < 4; i++) {
      const { t, ctx } = start()
      if (i < 2) await f.service.invoke(c.id, { n: 1 }, `initial-${i}`, ctx)
      else await f.service.call('capabilities_bypass', { id: c.id, reason: 'unsuitable' }, ctx)
      finish(t)
    }
    const { t, ctx } = start()
    await f.service.call('capabilities_bypass', { id: c.id, reason: 'initial assessment' }, ctx)
    assert.equal(f.service.get(c.id).status, 'active')
    await f.service.invoke(c.id, { n: 1 }, 'other-observation', { ...context, engineId: 'codex', model: 'A' })
    assert.equal(f.service.get(c.id).status, 'active', 'a different observation must not settle a pending bypass')
    await f.service.invoke(c.id, { n: 1 }, 'changed-mind', ctx); finish(t)
    assert.deepEqual(f.service.get(c.id).health[0].bypasses, { count: 2, total: 5, rate: 0.4 })
    for (let i = 0; i < 3; i++) { const next = start(); await f.service.call('capabilities_bypass', { id: c.id, reason: 'unsuitable' }, next.ctx); assert.equal(f.service.get(c.id).status, 'active'); finish(next.t) }
    assert.equal(f.service.get(c.id).status, 'active'); assert.match(f.service.get(c.id).modelPolicies![0].reason, /5 次明确跳过/)
  } finally { await f.close() }
})

test('replaced artifact parents cannot redirect reads or writes outside owned data', async () => {
  const f = await setup()
  try {
    const c = await f.service.create(draft()); await f.service.validate(c.id); await f.service.promote(c.id)
    const forged = join(f.dir, 'skills', 'forged'), outside = join(f.dir, 'outside')
    await mkdir(outside); await writeFile(join(outside, 'preserve.txt'), 'owned by someone else')
    await rename(forged, join(f.dir, 'skills', 'original-forged')); await symlink(outside, forged, process.platform === 'win32' ? 'junction' : 'dir')
    await assert.rejects(f.service.invoke(c.id, { n: 2 }, 'escape', context), /integrity/i)
    await assert.rejects(f.service.revise(c.id, { summary: 'must stay contained' }), /owned|link/i)
    assert.deepEqual(await readdir(outside), ['preserve.txt'])
    assert.equal(f.service.get(c.id).version, 1)
  } finally { await f.close() }
})

test('health ignores observations older than thirty days and staleness never deletes artifacts', async () => {
  const f = await setup()
  try {
    const c = await f.service.create(draft()); await f.service.validate(c.id); await f.service.promote(c.id)
    const first = await f.service.invoke(c.id, { n: 2 }, 'old', context); f.service.feedbackInvocation(first.id, 'corrected')
    const old = new Date(Date.now() - 31 * 86400000).toISOString(), db = new DatabaseSync(join(f.dir, 'evolution.sqlite'))
    try {
      db.prepare("UPDATE invocations SET created_at=?,data=json_set(data,'$.createdAt',?) WHERE id=?").run(old, old, first.id)
      db.prepare("UPDATE capabilities SET data=json_set(data,'$.createdAt',?,'$.lastUsedAt',?) WHERE id=?").run(old, old, c.id)
    } finally { db.close() }
    assert.equal(f.service.get(c.id).stale, true); assert.equal(f.service.get(c.id).health.length, 0)
    assert.equal(await readFile(c.sourcePath, 'utf8'), draft().source)
    await f.service.invoke(c.id, { n: 2 }, 'new', context)
    assert.equal(f.service.get(c.id).stale, false); assert.equal(f.service.get(c.id).health[0].failures.total, 1)
  } finally { await f.close() }
})

test('runtime failures are real observations and pause only their verified model at the threshold', async () => {
  const f = await setup()
  try {
    const c = await f.service.create({ ...draft(), source: 'function run(input) { if (input.n === 9) throw new Error("SECRET failure"); return input.n * 2 }' }); await f.service.validate(c.id); await f.service.promote(c.id)
    for (let i = 0; i < 5; i++) {
      const t = f.turn('running'); f.service.startTrace(t, 'w', 'A', [], { modelProvenance: 'observed' })
      const result = await f.service.invoke(c.id, { n: i < 3 ? 9 : 2 }, `health-${i}`, { ...context, turnId: t.id, engineId: 'codex', model: 'A' })
      assert.equal(result.status, i < 3 ? 'failed' : 'completed')
      assert.equal((result.error ?? '').includes('SECRET'), false)
      if (i < 4) assert.equal(f.service.get(c.id).status, 'active')
      f.turns.set(t.id, { ...t, status: 'completed' }); f.service.finishTrace(t)
    }
    const result = f.service.get(c.id)
    assert.equal(result.status, 'active'); assert.equal(result.modelPolicies![0].state, 'paused'); assert.deepEqual(result.health[0].failures, { count: 3, total: 5, rate: 0.6 })
    assert.equal(result.health[0].corrections.rate, null)
  } finally { await f.close() }
})

test('trace and invocation lists stay bounded while SQLite retains their history', async () => {
  const f = await setup()
  try {
    let oldest = ''
    for (let i = 0; i < 105; i++) { const t = f.turn(); if (!i) oldest = t.id; f.service.startTrace(t, 'w', 'A'); f.service.finishTrace(t) }
    assert.equal(f.service.overview('w').traces.length, 100); assert.equal(f.service.trace(oldest).id, oldest)
    const c = await f.service.create(draft())
    const db = new DatabaseSync(join(f.dir, 'evolution.sqlite'))
    try {
      for (let i = 0; i < 105; i++) {
        const id = randomUUID(), at = new Date().toISOString(), receipt = { id, capabilityId: c.id, version: 1, workspaceId: 'w', turnId: null, clientRequestId: id, engineId: 'manual', model: 'none', input: {}, output: null, status: 'completed', error: null, durationMs: 1, createdAt: at, feedback: 'accepted' }
        db.prepare('INSERT INTO invocations VALUES(?,?,?,?,?,?,0,?)').run(id, id, c.id, 1, at, id, JSON.stringify(receipt))
      }
      assert.equal(db.prepare('SELECT count(*) AS n FROM invocations').get()?.n, 105)
    } finally { db.close() }
    assert.equal(f.service.get(c.id).invocations.length, 50); assert.equal(f.service.get(c.id).health[0].failures.total, 100)
  } finally { await f.close() }
})

test('HTTP dispatcher exposes the real manual lifecycle and rejects partial mutation', async () => {
  const f = await setup()
  const route = (path: string, body: Record<string, unknown> = {}, method = 'POST') => handleEvolutionRoute(f.service, { method, path, query: new URLSearchParams(), body })
  try {
    const created = await route('/api/evolution/capabilities', draft() as unknown as Record<string, unknown>), id = (created!.body as any).id
    assert.equal(created?.status, 201)
    await route(`/api/evolution/capabilities/${id}/validate`); await route(`/api/evolution/capabilities/${id}/promote`)
    const result = await route(`/api/evolution/capabilities/${id}/run`, { input: { n: 7 }, clientRequestId: 'http-manual' })
    assert.equal((result!.body as any).output, 14)
    await assert.rejects(route(`/api/evolution/capabilities/${id}/archive`, { source: 'wrong field' }), /unknown/i)
    assert.equal(f.service.get(id).status, 'active')
    await route(`/api/evolution/capabilities/${id}/melt`, { reason: 'manual review' }); await route(`/api/evolution/capabilities/${id}/archive`)
    assert.equal((await route(`/api/evolution/capabilities/${id}/restore`))!.body && f.service.get(id).status, 'melted')
  } finally { await f.close() }
})

test('catalog eligibility precedes the overview bound so old active recipes remain offered', async () => {
  const f = await setup()
  try {
    const active = await f.service.create({ workspaceId: 'w', name: 'Old active recipe', summary: '', kind: 'skill', skillMarkdown: '# Reusable recipe' })
    for (let i = 0; i < 100; i++) await f.service.create({ ...draft(), name: `New draft ${i}` })
    assert.equal(f.service.overview('w').capabilities.length, 100)
    assert.deepEqual(f.service.catalog('w').map(c => c.id), [active.id])
  } finally { await f.close() }
})

test('ambiguous model identities retain telemetry but cannot automatically melt capabilities', async () => {
  const f = await setup()
  try {
    const c = await f.service.create(draft()); await f.service.validate(c.id); await f.service.promote(c.id)
    for (const model of ['', 'cli-default', 'unknown']) {
      for (let i = 0; i < 5; i++) {
        const t = f.turn('running'); f.service.startTrace(t, 'w', model, [c.id])
        await f.service.call('capabilities_bypass', { id: c.id, reason: 'Explicitly unsuitable' }, { workspaceId: 'w', turnId: t.id, engineId: 'codex', model })
        f.turns.set(t.id, { ...t, status: 'completed', completedAt: new Date().toISOString() }); f.service.finishTrace(t)
      }
      const result = f.service.get(c.id)
      assert.equal(result.status, 'active', `unobserved model ${JSON.stringify(model)} cannot authorize automatic retirement`)
      assert.deepEqual(result.health.find(cohort => cohort.model === model)?.bypasses, { count: 5, total: 5, rate: 1 })
    }
    for (let i = 0; i < 5; i++) {
      const receipt = await f.service.invoke(c.id, { n: 1 }, `manual-assessment-${i}`, context)
      f.service.feedbackInvocation(receipt.id, 'corrected')
    }
    assert.equal(f.service.get(c.id).status, 'active', 'manual feedback remains separate telemetry and cannot retire a model')
    assert.deepEqual(f.service.get(c.id).modelPolicies, [])
  } finally { await f.close() }
})
