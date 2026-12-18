import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { EvolutionService } from '../src/server/evolution/service.js'
import { handleEvolutionRoute } from '../src/server/evolution/routes.js'
import type { CapabilityDraft } from '../src/shared/evolution.js'
import type { Turn } from '../src/shared/types.js'

const draft = (): CapabilityDraft => ({ workspaceId: 'w', name: 'Double', summary: 'Double a number', kind: 'tool', skillMarkdown: '# Double', source: 'function run(input) { return input.n * 2 }', inputSchema: { type: 'object', properties: { n: { type: 'number' } }, required: ['n'] }, tests: [{ name: 'Two', input: { n: 2 }, expected: 4 }] })
async function fixture(direct = false, resolvesEvidence = false) {
  const directory = await mkdtemp(join(tmpdir(), 'omnis-governance-')), turns = new Map<string, Turn>()
  const at = new Date().toISOString(), workspace = { id: 'w', name: 'W', path: directory, isGit: false, createdAt: at }, session = { id: 's', workspaceId: 'w', title: 'S', engineId: 'codex', archived: false, createdAt: at, updatedAt: at }
  const service = await EvolutionService.open({ dataDir: directory, workspaceExists: id => id === 'w', resolveTurn: id => { const turn = turns.get(id); if (!turn) throw Error('missing turn'); return { turn, workspace, session } },
    ...(direct ? { compareDirect: async (input: any) => ({ output: input.n * 2, engineId: 'codex', model: 'verified-A', modelProvenance: 'observed', durationMs: 20, usage: { inputTokens: 10, outputTokens: 2, cachedTokens: null, costUsd: null } }) } : {}),
    ...(resolvesEvidence ? { resolveUsageEvidence: (evidence: any) => evidence.id === 'real-step' } : {}),
  } as any)
  const start = (model = 'verified-A', extra: Record<string, unknown> = {}) => {
    const id = randomUUID(), time = new Date().toISOString(), turn: Turn = { id, sessionId: 's', prompt: 'double', engineId: 'codex', status: 'running', createdAt: time, startedAt: time, completedAt: null, error: null, usage: { inputTokens: null, outputTokens: null, cachedTokens: null, costUsd: null }, clientRequestId: id }
    turns.set(id, turn); service.startTrace(turn, 'w', model, [], { modelProvenance: 'observed', ...extra })
    return { turn, context: { workspaceId: 'w', turnId: id, engineId: 'codex', model, modelProvenance: 'observed', ...extra } as any }
  }
  const finish = (turn: Turn) => { turns.set(turn.id, { ...turn, status: 'completed', completedAt: new Date().toISOString() }); service.finishTrace(turn) }
  return { service, start, finish, async close() { await service.close(); await rm(directory, { recursive: true, force: true }) } }
}

test('a verified model bypass policy pauses only that model and exact version', async () => {
  const f = await fixture()
  try {
    const c = await f.service.create(draft()); await f.service.validate(c.id); await f.service.promote(c.id)
    for (let i = 0; i < 5; i++) { const t = f.start('verified-B'); await f.service.call('capabilities_read', { id: c.id }, t.context); await f.service.call('capabilities_bypass', { id: c.id, reason: 'input unsuitable' }, t.context); f.finish(t.turn) }
    const result = f.service.get(c.id) as any
    assert.equal(result.status, 'active', 'one model must not retire every model')
    assert.equal(result.modelPolicies.find((p: any) => p.model === 'verified-B')?.state, 'paused')
    const a = f.start(), b = f.start('verified-B')
    assert.equal((await f.service.invoke(c.id, { n: 3 }, 'A-works', a.context)).output, 6)
    await assert.rejects(f.service.invoke(c.id, { n: 3 }, 'B-paused', b.context), /model.*paused|paused.*model/i)
    await f.service.revise(c.id, { summary: 'fresh version' }); await f.service.validate(c.id); await f.service.promote(c.id)
    assert.equal((await f.service.invoke(c.id, { n: 3 }, 'B-new-version', b.context)).output, 6)
  } finally { await f.close() }
})

test('configured model labels never authorize an automatic model veto', async () => {
  const f = await fixture()
  try {
    const c = await f.service.create(draft()); await f.service.validate(c.id); await f.service.promote(c.id)
    for (let i = 0; i < 5; i++) { const t = f.start('configured-B', { modelProvenance: 'configured' }); await f.service.call('capabilities_read', { id: c.id }, t.context); await f.service.call('capabilities_bypass', { id: c.id, reason: 'unsuitable' }, t.context); f.finish(t.turn) }
    assert.deepEqual((f.service.get(c.id) as any).modelPolicies, [])
  } finally { await f.close() }
})

test('model observation is persisted by the trusted execution hook and caller labels cannot forge provenance', async () => {
  const f = await fixture()
  try {
    const c = await f.service.create(draft()); await f.service.validate(c.id); await f.service.promote(c.id)
    const t = f.start('requested-model', { modelProvenance: 'configured' })
    const unverified = await f.service.invoke(c.id, { n: 2 }, 'unverified-request', { ...t.context, modelProvenance: 'observed' })
    assert.equal(unverified.modelProvenance, 'configured')
    ;(f.service as any).observeModel(t.turn.id, 'actual-model')
    const observed = await f.service.invoke(c.id, { n: 2 }, 'observed-request', { ...t.context, model: 'forged-model', modelProvenance: 'observed' })
    assert.equal(observed.model, 'actual-model'); assert.equal(observed.modelProvenance, 'observed'); assert.equal(f.service.trace(t.turn.id).model, 'actual-model')
  } finally { await f.close() }
})

test('reading is separate from adoption and retries share one independent task with latest specific feedback', async () => {
  const f = await fixture()
  try {
    const c = await f.service.create(draft()); await f.service.validate(c.id); await f.service.promote(c.id)
    const t = f.start('verified-A', { rootTaskId: 'root-task' })
    await f.service.call('capabilities_list', {}, t.context); await f.service.call('capabilities_read', { id: c.id }, t.context)
    assert.equal(f.service.get(c.id).lastUsedAt, null)
    let stats = (f.service.get(c.id) as any).reuse
    assert.equal(stats.recommendedTasks, 1); assert.equal(stats.readTasks, 1); assert.equal(stats.independentTasks, 0)
    await f.service.call('capabilities_bypass', { id: c.id, reason: 'initial choice' }, t.context)
    const first = await f.service.invoke(c.id, { n: 2 }, 'attempt-one', t.context)
    const retry = await f.service.invoke(c.id, { n: 3 }, 'attempt-two', { ...t.context, retryOf: first.id })
    await f.service.invoke(c.id, { n: 3 }, 'attempt-two', { ...t.context, retryOf: first.id })
    f.finish(t.turn); f.service.feedbackTrace(t.turn.id, { verdict: 'corrected' })
    assert.equal((f.service.get(c.id) as any).reuse.corrections.total, 0, 'whole-task edits cannot diagnose this tool')
    f.service.feedbackInvocation(first.id, 'corrected'); f.service.feedbackInvocation(retry.id, 'accepted'); f.service.feedbackInvocation(retry.id, 'accepted')
    stats = (f.service.get(c.id) as any).reuse
    assert.equal(stats.adoptedTasks, 1); assert.equal(stats.independentTasks, 1); assert.equal(stats.skippedTasks, 0); assert.equal(stats.retryAttempts, 1)
    assert.deepEqual(stats.corrections, { count: 0, total: 1, rate: 0 }); assert.equal(stats.noFeedbackTasks, 0)
    const readOnly = await f.service.create({ workspaceId: 'w', kind: 'skill', name: 'Read only', summary: '', skillMarkdown: '# Reference' })
    await f.service.call('capabilities_read', { id: readOnly.id }, f.start().context)
    assert.equal(f.service.get(readOnly.id).lastUsedAt, null)
  } finally { await f.close() }
})

test('disabled tools can rebuild once per evidence snapshot and corrected evidence enables a new candidate', async () => {
  const f = await fixture()
  try {
    const t = f.start(); f.finish(t.turn); f.service.feedbackTrace(t.turn.id, { verdict: 'accepted', sample: { input: { n: 2 }, expected: 4 } })
    const recipe = await f.service.create({ workspaceId: 'w', kind: 'skill', name: 'Recipe', summary: '', skillMarkdown: '# Recipe' })
    const c = await f.service.create({ ...draft(), parentId: recipe.id, traceIds: [t.turn.id] }); await f.service.melt(c.id, 'old method unsuitable')
    const first = (f.service as any).rebuild(c.id, { traceIds: [t.turn.id] })
    const duplicate = (f.service as any).rebuild(c.id, { traceIds: [t.turn.id] })
    assert.equal(first.id, duplicate.id); await f.service.cancelJob(first.id)
    assert.equal((f.service as any).rebuild(c.id, { traceIds: [t.turn.id] }).id, first.id, 'same evidence cannot loop after cancellation')
    f.service.feedbackTrace(t.turn.id, { verdict: 'corrected', sample: { input: { n: 3 }, expected: 6 } })
    const changed = (f.service as any).rebuild(c.id, { traceIds: [t.turn.id] })
    assert.notEqual(changed.id, first.id); assert.equal(changed.replacesId, c.id)
  } finally { await f.close() }
})

test('replacement comparison preserves old method and enables scoped activation and verified rollback', async () => {
  const f = await fixture(true)
  try {
    const c = await f.service.create(draft()); await f.service.validate(c.id); await f.service.promote(c.id)
    const candidate = await (f.service as any).createReplacement(c.id, { source: 'function run(input) { return input.n + input.n }' })
    assert.equal(f.service.get(c.id).status, 'active'); assert.equal(candidate.status, 'draft')
    const comparison = await (f.service as any).compare(candidate.id, { authorizationId: 'explicit-test-authorization' })
    assert.equal(comparison.verdict, 'equivalent'); assert.equal(comparison.samples[0].candidate.passed, true); assert.equal(comparison.samples[0].direct.passed, true)
    await (f.service as any).activateReplacement(candidate.id, { comparisonId: comparison.id, engineId: 'codex', model: 'verified-A' })
    const t = f.start()
    await assert.rejects(f.service.invoke(c.id, { n: 2 }, 'old-replaced', t.context), /replaced|replacement/i)
    assert.equal((await f.service.invoke(candidate.id, { n: 2 }, 'candidate-used', t.context)).output, 4)
    const otherModel = f.start('verified-B')
    assert.equal((await f.service.invoke(c.id, { n: 2 }, 'other-model-old', otherModel.context)).output, 4)
    await assert.rejects(f.service.invoke(candidate.id, { n: 2 }, 'other-model-candidate', otherModel.context), /scope|model|not.*activ/i)
    await (f.service as any).rollback(candidate.id, { reason: 'new critical issue', comparisonId: comparison.id })
    assert.equal((await f.service.invoke(c.id, { n: 2 }, 'old-restored', t.context)).output, 4)
    await assert.rejects(f.service.invoke(candidate.id, { n: 2 }, 'new-paused', t.context), /paused/i)
  } finally { await f.close() }
})

test('removing a fourth critical example cannot produce an equivalent replacement', async () => {
  const f = await fixture(true)
  try {
    const tests = [1, 2, 3, 4].map(n => ({ name: String(n), input: { n }, expected: n * 2 }))
    const old = await f.service.create({ ...draft(), tests }); await f.service.validate(old.id); await f.service.promote(old.id)
    const candidate = await f.service.createReplacement(old.id, { source: 'function run(input) { return input.n === 4 ? 0 : 2 * input.n }' })
    await f.service.revise(candidate.id, { tests: tests.slice(0, 3) })
    const report = await f.service.compare(candidate.id, { authorizationId: 'approved' })
    assert.equal(report.verdict, 'insufficient')
    assert.ok(report.samples.length <= 3)
    await assert.rejects(f.service.activateReplacement(candidate.id, { comparisonId: report.id, engineId: 'codex', model: 'verified-A' }), /evidence|comparison/i)
    assert.equal((await f.service.invoke(old.id, { n: 4 }, 'keep-original', f.start().context)).output, 8)
  } finally { await f.close() }
})

for (const oldUnavailable of [false, true]) test('health regression affects just the failing task kind with ' + (oldUnavailable ? 'revoked' : 'valid') + ' baseline', async () => {
  const f = await fixture(true)
  try {
    const old = await f.service.create(draft()); await f.service.validate(old.id); await f.service.promote(old.id)
    const candidate = await f.service.createReplacement(old.id, {})
    const report = await f.service.compare(candidate.id, { authorizationId: 'approved' })
    const scope = { comparisonId: report.id, engineId: 'codex', model: 'verified-A' }
    await f.service.activateReplacement(candidate.id, scope)
    const coding = () => f.start(scope.model, { taskKind: 'coding' })
    const unverified = f.start(scope.model, { taskKind: 'coding', modelProvenance: 'configured' })
    await assert.rejects(f.service.invoke(candidate.id, { n: 1 }, 'configured-only', unverified.context), /model|scope/i)
    if (oldUnavailable) await f.service.melt(old.id, 'withdrawn')
    for (let i = 0; i < 5; i++) {
      const t = coding(), run = await f.service.invoke(candidate.id, { n: i }, 'run-' + i, t.context)
      f.finish(t.turn); f.service.feedbackInvocation(run.id, 'corrected')
    }
    const t = coding(), writing = f.start(scope.model, { taskKind: 'writing' })
    await assert.rejects(f.service.invoke(candidate.id, { n: 3 }, 'retired', t.context), /paused/i)
    assert.equal((await f.service.invoke(candidate.id, { n: 3 }, 'unaffected', writing.context)).output, 6)
    const switches = f.service.get(candidate.id).switches!.filter(item => item.kind === 'rollback')
    if (oldUnavailable) {
      assert.deepEqual(switches, [])
      await assert.rejects(f.service.invoke(old.id, { n: 3 }, 'disabled', t.context), /active/i)
    } else {
      assert.equal(switches.length, 1); assert.equal(switches[0].taskKind, 'coding')
      assert.equal((await f.service.invoke(old.id, { n: 3 }, 'restored', t.context)).output, 6)
      await assert.rejects(f.service.invoke(old.id, { n: 3 }, 'still-replaced', writing.context), /replaced/i)
    }
    await assert.rejects(f.service.activateReplacement(candidate.id, scope), /comparison|scope/i)
  } finally { await f.close() }
})

test('a version paused before replacement cannot regain authorization from a rollback', async () => {
  const f = await fixture(true)
  try {
    const old = await f.service.create(draft()); await f.service.validate(old.id); await f.service.promote(old.id)
    for (let i = 0; i < 5; i++) {
      const t = f.start(); await f.service.call('capabilities_read', { id: old.id }, t.context)
      await f.service.call('capabilities_bypass', { id: old.id, reason: 'not applicable' }, t.context); f.finish(t.turn)
    }
    const candidate = await f.service.createReplacement(old.id, {})
    const report = await f.service.compare(candidate.id, { authorizationId: 'approved' })
    await f.service.activateReplacement(candidate.id, { comparisonId: report.id, engineId:'codex', model:'verified-A' })
    await assert.rejects(f.service.rollback(candidate.id, {comparisonId:report.id, reason:'regressed'}), /permission|权限/)
    await assert.rejects(f.service.invoke(old.id, { n:2 }, 'no-revival', f.start().context), /replaced|paused/)
  } finally { await f.close() }
})

test('missing direct comparison stays unknown and cannot authorize replacement', async () => {
  const f = await fixture()
  try {
    const c = await f.service.create(draft()); await f.service.validate(c.id); await f.service.promote(c.id)
    const candidate = await (f.service as any).createReplacement(c.id, {})
    const comparison = await (f.service as any).compare(candidate.id)
    assert.equal(comparison.verdict, 'insufficient'); assert.match(comparison.reason, /direct|直接/i)
    assert.equal(comparison.samples.length, 1); assert.equal(comparison.samples[0].candidate.passed, true); assert.equal(comparison.samples[0].baseline.passed, true); assert.equal(comparison.samples[0].direct.source, 'unavailable')
    await assert.rejects((f.service as any).activateReplacement(candidate.id, { comparisonId: comparison.id, engineId: 'codex', model: 'verified-A' }), /comparison|evidence|insufficient/i)
    assert.equal(f.service.get(c.id).status, 'active')
  } finally { await f.close() }
})

test('rollback requires an explicit task scope when the same comparison has multiple activations', async () => {
  const f = await fixture(true)
  try {
    const c = await f.service.create(draft()); await f.service.validate(c.id); await f.service.promote(c.id)
    const candidate = await f.service.createReplacement(c.id, {})
    const comparison = await f.service.compare(candidate.id, { authorizationId: 'explicit-test-authorization' })
    for (const taskKind of ['coding', 'writing']) await f.service.activateReplacement(candidate.id, { comparisonId: comparison.id, engineId: 'codex', model: 'verified-A', taskKind })
    await assert.rejects(f.service.rollback(candidate.id, { comparisonId: comparison.id, reason: 'Regressed' }), /taskKind|scope/i)
    await f.service.rollback(candidate.id, { comparisonId: comparison.id, reason: 'Coding regressed', taskKind: 'coding' })
    const coding = f.start('verified-A', { taskKind: 'coding' }), writing = f.start('verified-A', { taskKind: 'writing' })
    assert.equal((await f.service.invoke(c.id, { n: 2 }, 'coding-restored', coding.context)).output, 4)
    await assert.rejects(f.service.invoke(candidate.id, { n: 2 }, 'coding-paused', coding.context), /paused/i)
    assert.equal((await f.service.invoke(candidate.id, { n: 2 }, 'writing-retained', writing.context)).output, 4)
    await assert.rejects(f.service.invoke(c.id, { n: 2 }, 'writing-replaced', writing.context), /replaced/i)
  } finally { await f.close() }
})

test('recipe adoption needs a real linked step and does not count its source task as independent reuse', async () => {
  const f = await fixture(false, true)
  try {
    const c = await f.service.create({ workspaceId: 'w', kind: 'skill', name: 'Recipe', summary: '', skillMarkdown: '# Recipe', originalTaskId: 'source-root' })
    const t = f.start('verified-A', { rootTaskId: 'source-root' })
    await f.service.call('capabilities_read', { id: c.id }, t.context)
    await assert.rejects((f.service as any).adopt(c.id, { version: c.version, evidence: { kind: 'step', id: 'invented' } }, t.context), /evidence|step|artifact/i)
    await (f.service as any).adopt(c.id, { version: c.version, evidence: { kind: 'step', id: 'real-step' } }, t.context)
    await (f.service as any).adopt(c.id, { version: c.version, evidence: { kind: 'step', id: 'real-step' } }, t.context)
    assert.equal(f.service.get(c.id).reuse!.adoptedTasks, 1); assert.equal(f.service.get(c.id).reuse!.independentTasks, 0); assert.ok(f.service.get(c.id).lastUsedAt)
    const independent = f.start(); await f.service.call('capabilities_read', { id: c.id }, independent.context)
    await f.service.call('capability_invoke', { operation: 'adopt', id: c.id, version: c.version, evidence: { kind: 'step', id: 'real-step' } }, independent.context)
    assert.equal(f.service.get(c.id).reuse!.independentTasks, 1)
  } finally { await f.close() }
})

test('adoption feedback is capability-specific, persists, and is exposed through the public route', async () => {
  const f = await fixture(false, true)
  try {
    const c = await f.service.create({ workspaceId: 'w', kind: 'skill', name: 'Recipe', summary: '', skillMarkdown: '# Recipe' })
    const t = f.start(); await f.service.call('capabilities_read', { id: c.id }, t.context)
    await f.service.adopt(c.id, { version: c.version, evidence: { kind: 'step', id: 'real-step' } }, t.context)
    f.finish(t.turn); f.service.feedbackTrace(t.turn.id, { verdict: 'corrected' })
    const detail = f.service.get(c.id), adoption = detail.usage!.find(item => item.kind === 'adopted')!, read = detail.usage!.find(item => item.kind === 'read')!
    assert.ok(adoption.id); assert.equal(detail.reuse!.corrections.total, 0)
    const route = (id: string, verdict: string) => handleEvolutionRoute(f.service, { method: 'POST', path: `/api/evolution/usage/${id}/feedback`, query: new URLSearchParams(), body: { verdict } })
    const accepted = await route(adoption.id, 'accepted')
    assert.equal(accepted?.status, 200); assert.equal((accepted?.body as any).reuse.corrections.total, 1)
    assert.equal((accepted?.body as any).usage.find((item: any) => item.id === adoption.id).feedback, 'accepted')
    assert.equal(f.service.trace(t.turn.id).feedback, 'corrected')
    await route(adoption.id, 'corrected'); assert.deepEqual(f.service.get(c.id).reuse!.corrections, { count: 1, total: 1, rate: 1 })
    await route(adoption.id, 'unrated'); assert.equal(f.service.get(c.id).reuse!.corrections.total, 0)
    await assert.rejects(route(read.id, 'accepted'), /adopt|采用/i)
    await assert.rejects(route(adoption.id, 'invalid'), /verdict/i)
    await assert.rejects(route('missing', 'accepted'), /not found/i)
  } finally { await f.close() }
})

test('source withdrawal invalidates its recipe and child tool but preserves unrelated independent replacements', async () => {
  const f = await fixture()
  try {
    const recipe = await f.service.create({ workspaceId: 'w', kind: 'skill', name: 'Recipe', summary: '', skillMarkdown: '# Recipe', sourceIds: ['session-source-one'] })
    const c = await f.service.create({ ...draft(), parentId: recipe.id }); await f.service.validate(c.id); await f.service.promote(c.id)
    f.service.invalidateSources('w', ['session-source-one'], 'source corrected')
    assert.equal(f.service.get(recipe.id).status, 'melted'); assert.equal(f.service.get(c.id).status, 'draft')
    await assert.rejects(f.service.validate(c.id), /source|withdraw/i)
    await assert.rejects(f.service.create({ workspaceId: 'w', kind: 'skill', name: 'Reuse withdrawn', summary: '', skillMarkdown: '# R', sourceIds: ['session-source-one'] }), /source|withdraw/i)
  } finally { await f.close() }
})

test('comparison cannot bless changed answers or promote a candidate outside a matching comparison scope', async () => {
  const f = await fixture(true)
  try {
    const c = await f.service.create(draft()); await f.service.validate(c.id); await f.service.promote(c.id)
    const candidate = await f.service.createReplacement(c.id, { source: 'function run(input) { return 99 }', tests: [{ name: 'changed answer', input: { n: 2 }, expected: 99 }] })
    const comparison = await f.service.compare(candidate.id, { authorizationId: 'explicit-test-authorization' })
    assert.equal(comparison.verdict, 'regressed'); assert.equal(comparison.samples[0].candidate.passed, false)
    await assert.rejects(f.service.promote(candidate.id), /comparison|replacement/i)
    assert.equal(f.service.get(candidate.id).status, 'draft'); assert.equal(f.service.get(c.id).status, 'active')
  } finally { await f.close() }
})
