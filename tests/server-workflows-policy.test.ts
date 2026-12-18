import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Repository } from '../src/server/repository.js'
import { Scheduler } from '../src/server/queue.js'
import type { EngineAdapter } from '../src/server/engines.js'
import { handleWorkflowRoute, WorkflowService } from '../src/server/workflows.js'

const usage = { inputTokens: 1, outputTokens: 1, cachedTokens: 0, costUsd: 0.01 }
const descriptor = (id: string) => ({ id, name: id, ready: true, description: '', capabilities: { steer: false, tools: false, write: false, projectRead: true, streamOutput: false, maxContextChars: 200000 } })
const localDescriptor = { id: 'local', name: 'Local', ready: true, description: '', capabilities: { steer: false, tools: true, write: false, fileWrite: false, shellExec: false, projectRead: false, streamOutput: false, toolCalling: false, maxContextChars: 200000 } }
const until = async (condition: () => boolean, ms = 4000) => {
  const deadline = Date.now() + ms
  while (!condition() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5))
  assert.ok(condition(), 'workflow fixture did not settle')
}

async function harness(t: test.TestContext, engines: Map<string, EngineAdapter>) {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-workflow-policy-'))
  const db = new Repository(join(dir, 'state.sqlite'))
  const queue = new Scheduler(db, engines)
  const workflows = new WorkflowService(db, queue, engines, undefined, { pollIntervalMs: 5 })
  const workspace = db.createWorkspace('Policy fixture', dir, false)
  t.after(async () => { await workflows.close(); await queue.close(); db.close(); await rm(dir, { recursive: true, force: true }) })
  return { dir, db, engines, workflows, queue, workspace }
}

test('policy workflow executes serially, carries guidance, and uses an explicit reviewer engine', async t => {
  const calls: { engine: string; prompt: string }[] = []
  const main: EngineAdapter = { descriptor: descriptor('main'), async execute(request) {
    calls.push({ engine: 'main', prompt: request.prompt })
    if (request.prompt.startsWith('OMNIS_WORKFLOW_PLANNER')) return { content: '{"tasks":[{"id":"inspect","title":"Inspect","prompt":"Inspect evidence"}]}', usage }
    return { content: 'Evidence', usage }
  } }
  const reviewer: EngineAdapter = { descriptor: descriptor('reviewer'), async execute(request) {
    calls.push({ engine: 'reviewer', prompt: request.prompt })
    return { content: '{"verdict":"approved","summary":"Approved","findings":[]}', usage }
  } }
  const engines = new Map([['main', main], ['reviewer', reviewer]])
  const { workflows, queue, workspace } = await harness(t, engines)
  workflows.start()
  const run = workflows.createRun({ workspaceId: workspace.id, templateId: 'builtin-goal-review', title: 'Policy', goal: 'Inspect', engineId: 'main', policy: { maxAttempts: 8, reviewerEngineId: 'reviewer', guidance: 'Cite the exact observed evidence.' } })
  queue.notify()
  await until(() => workflows.getRun(run.id).status === 'completed')
  const completed = workflows.getRun(run.id)
  const reviewerNode = completed.nodes.find(node => node.workflowRole === 'goal-reviewer')!
  assert.equal(reviewerNode.attempts[0]?.engineId, 'reviewer')
  assert.ok(calls.every(call => call.prompt.includes('Cite the exact observed evidence.')))
  assert.deepEqual(calls.map(call => call.engine), ['main', 'main', 'reviewer'])
})

test('attempt budget pauses before dispatch and resume replaces only the quota fields', async t => {
  const calls: string[] = []
  const engine: EngineAdapter = { descriptor: descriptor('fixture'), async execute(request) {
    calls.push(request.prompt)
    if (request.prompt.startsWith('OMNIS_WORKFLOW_PLANNER')) return { content: '{"tasks":[{"id":"inspect","title":"Inspect","prompt":"Inspect evidence"}]}', usage }
    if (request.prompt.startsWith('OMNIS_WORKFLOW_REVIEWER')) return { content: '{"verdict":"approved","summary":"Approved","findings":[]}', usage }
    return { content: 'Evidence', usage }
  } }
  const engines = new Map([['fixture', engine]])
  const { workflows, queue, workspace } = await harness(t, engines)
  workflows.start()
  const run = workflows.createRun({ workspaceId: workspace.id, templateId: 'builtin-goal-review', title: 'Budget', goal: 'Inspect', engineId: 'fixture', policy: { maxAttempts: 1, maxTokens: 100, guidance: 'Keep evidence concise.' } })
  queue.notify()
  await until(() => workflows.getRun(run.id).status === 'paused')
  let paused = workflows.getRun(run.id)
  assert.equal(paused.pauseReason, 'attempts')
  assert.equal(calls.length, 1)
  const resumed = await handleWorkflowRoute(workflows, { method: 'POST', path: `/api/workflows/${run.id}/resume`, body: { policy: { maxAttempts: 4 } } }) as { status: number; body: typeof paused }
  assert.equal(resumed.status, 200)
  assert.equal(resumed.body.policy?.maxAttempts, 4)
  assert.equal(resumed.body.policy?.maxTokens, undefined)
  await until(() => workflows.getRun(run.id).status === 'completed')
  paused = workflows.getRun(run.id)
  assert.equal(paused.policy?.guidance, 'Keep evidence concise.')
})

test('repairPlan makes one distinct repair call and preserves malformed planner evidence', async t => {
  let plannerCalls = 0
  const prompts: string[] = []
  const engine: EngineAdapter = { descriptor: descriptor('fixture'), async execute(request) {
    prompts.push(request.prompt)
    if (request.prompt.startsWith('OMNIS_WORKFLOW_PLANNER') || request.prompt.startsWith('OMNIS_WORKFLOW_PLAN_REPAIR')) {
      plannerCalls++
      return { content: plannerCalls === 1 ? 'not a plan' : '{"tasks":[{"id":"inspect","title":"Inspect","prompt":"Inspect evidence"}]}', usage }
    }
    if (request.prompt.startsWith('OMNIS_WORKFLOW_REVIEWER')) return { content: '{"verdict":"approved","summary":"Approved","findings":[]}', usage }
    return { content: 'Evidence', usage }
  } }
  const engines = new Map([['fixture', engine]])
  const { workflows, queue, workspace } = await harness(t, engines)
  workflows.start()
  const run = workflows.createRun({ workspaceId: workspace.id, templateId: 'builtin-goal-review', title: 'Repair', goal: 'Inspect', engineId: 'fixture', policy: { maxAttempts: 8, repairPlan: true } })
  queue.notify()
  await until(() => workflows.getRun(run.id).status === 'completed')
  const completed = workflows.getRun(run.id)
  const planner = completed.nodes.find(node => node.workflowRole === 'goal-planner')!
  assert.equal(planner.attempts.length, 2)
  assert.equal(planner.attempts[0]?.result, 'not a plan')
  assert.ok(prompts.some(prompt => prompt.startsWith('OMNIS_WORKFLOW_PLAN_REPAIR')))
})

test('a malformed structure repair is attempted once and then fails with both planner attempts retained', async t => {
  let plannerCalls = 0
  const prompts: string[] = []
  const engine: EngineAdapter = { descriptor: descriptor('fixture'), async execute(request) {
    prompts.push(request.prompt)
    if (request.prompt.startsWith('OMNIS_WORKFLOW_PLANNER') || request.prompt.startsWith('OMNIS_WORKFLOW_PLAN_REPAIR')) {
      plannerCalls++
      return { content: plannerCalls < 3 ? `malformed plan ${plannerCalls}` : '{"tasks":[{"id":"inspect","title":"Inspect","prompt":"Inspect"}]}', usage }
    }
    if (request.prompt.startsWith('OMNIS_WORKFLOW_REVIEWER')) return { content: '{"verdict":"approved","summary":"Approved","findings":[]}', usage }
    return { content: 'Unexpected', usage }
  } }
  const { workflows, workspace } = await harness(t, new Map([['fixture', engine]]))
  workflows.start()
  const run = workflows.createRun({ workspaceId: workspace.id, templateId: 'builtin-goal-review', title: 'One repair', goal: 'Inspect', engineId: 'fixture', policy: { maxAttempts: 8, repairPlan: true } })
  await until(() => workflows.getRun(run.id).status === 'failed')
  const failed = workflows.getRun(run.id)
  const planner = failed.nodes.find(node => node.workflowRole === 'goal-planner')!
  assert.equal(plannerCalls, 2)
  assert.deepEqual(planner.attempts.map(attempt => attempt.result), ['malformed plan 1', 'malformed plan 2'])
  assert.match(planner.attempts[0]?.error ?? '', /planner|json|plan/i)
  assert.equal(planner.status, 'failed')
  workflows.retry(run.id)
  await until(() => workflows.getRun(run.id).status === 'completed')
  assert.equal(plannerCalls, 3)
  assert.deepEqual(prompts.filter(prompt => prompt.startsWith('OMNIS_WORKFLOW_PLANNER') || prompt.startsWith('OMNIS_WORKFLOW_PLAN_REPAIR')).map(prompt => prompt.split('\n', 1)[0]), ['OMNIS_WORKFLOW_PLANNER', 'OMNIS_WORKFLOW_PLAN_REPAIR', 'OMNIS_WORKFLOW_PLANNER'])
})

test('diagnostic planned nodes run only with explicit authorization', async t => {
  let diagnosticCalls = 0
  const main: EngineAdapter = { descriptor: descriptor('main'), async execute(request) {
    if (request.prompt.startsWith('OMNIS_WORKFLOW_PLANNER')) return { content: '{"tasks":[{"id":"diag","title":"Diagnose","prompt":"Collect local facts","taskKind":"diagnostic"}]}', usage }
    if (request.prompt.startsWith('OMNIS_WORKFLOW_REVIEWER')) return { content: '{"verdict":"approved","summary":"Approved","findings":[]}', usage }
    return { content: 'Unexpected', usage }
  } }
  const local: EngineAdapter = { descriptor: localDescriptor, async execute() { diagnosticCalls++; return { content: 'Local facts', usage } } }
  const engines = new Map([['main', main], ['local', local]])
  const { workflows, queue, workspace } = await harness(t, engines)
  workflows.start()
  const run = workflows.createRun({ workspaceId: workspace.id, templateId: 'builtin-goal-review', title: 'Diagnostic', goal: 'Inspect', engineId: 'main', policy: { maxAttempts: 8, allowDiagnostics: true } })
  queue.notify()
  await until(() => workflows.getRun(run.id).status === 'completed')
  const diagnostic = workflows.getRun(run.id).nodes.find(node => node.id === 'diag')!
  assert.equal(diagnostic.taskKind, 'diagnostic')
  assert.equal(diagnostic.attempts[0]?.engineId, 'local')
  assert.equal(diagnosticCalls, 1)
})

test('planner cannot dispatch a diagnostic node without explicit policy authorization', async t => {
  let diagnosticCalls = 0
  const main: EngineAdapter = { descriptor: descriptor('main'), async execute(request) {
    if (request.prompt.startsWith('OMNIS_WORKFLOW_PLANNER')) return { content: '{"tasks":[{"id":"diag","title":"Diagnose","prompt":"Collect local facts","taskKind":"diagnostic"}]}', usage }
    return { content: 'Unexpected', usage }
  } }
  const local: EngineAdapter = { descriptor: localDescriptor, async execute() { diagnosticCalls++; return { content: 'Local facts', usage } } }
  const { workflows, workspace } = await harness(t, new Map([['main', main], ['local', local]]))
  workflows.start()
  const run = workflows.createRun({ workspaceId: workspace.id, templateId: 'builtin-goal-review', title: 'Unauthorized diagnostic', goal: 'Inspect', engineId: 'main', policy: { maxAttempts: 4 } })
  await until(() => workflows.getRun(run.id).status === 'failed')
  assert.equal(workflows.getRun(run.id).nodes.find(node => node.workflowRole === 'goal-planner')?.status, 'failed')
  assert.equal(diagnosticCalls, 0)
})

test('local diagnostics count as zero tokens and cost under policy thresholds', async t => {
  let modelCalls = 0
  const main: EngineAdapter = { descriptor: descriptor('main'), async execute(request) {
    modelCalls++
    if (request.prompt.startsWith('OMNIS_WORKFLOW_PLANNER')) return { content: '{"tasks":[{"id":"diag","title":"Diagnose","prompt":"Collect local facts","taskKind":"diagnostic"}]}', usage }
    if (request.prompt.startsWith('OMNIS_WORKFLOW_REVIEWER')) return { content: '{"verdict":"approved","summary":"Approved","findings":[]}', usage }
    return { content: 'Evidence', usage }
  } }
  const local: EngineAdapter = { descriptor: localDescriptor, async execute() { return { content: 'Local facts', usage: { inputTokens: null, outputTokens: null, cachedTokens: null, costUsd: null } } } }
  const { workflows, workspace } = await harness(t, new Map([['main', main], ['local', local]]))
  workflows.start()
  const run = workflows.createRun({ workspaceId: workspace.id, templateId: 'builtin-goal-review', title: 'Local accounting', goal: 'Inspect', engineId: 'main', policy: { maxAttempts: 4, maxTokens: 10, maxCostUsd: 0.1, allowDiagnostics: true } })
  await until(() => workflows.getRun(run.id).status === 'completed')
  const diagnostic = workflows.getRun(run.id).nodes.find(node => node.id === 'diag')!
  assert.deepEqual(diagnostic.attempts[0]?.usage, { inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0 })
})

test('policy workflow admits only one independent task before its settled usage is known', async t => {
  let release!: () => void
  let firstStarted = false
  const engine: EngineAdapter = { descriptor: descriptor('fixture'), async execute(request) {
    if (request.prompt.startsWith('OMNIS_WORKFLOW_PLANNER')) return { content: '{"tasks":[{"id":"first","title":"First","prompt":"Inspect first"},{"id":"second","title":"Second","prompt":"Inspect second"}]}', usage }
    if (request.prompt.startsWith('OMNIS_WORKFLOW_TASK') && request.prompt.includes('"id":"first"')) {
      firstStarted = true
      await new Promise<void>(resolve => { release = resolve })
    }
    if (request.prompt.startsWith('OMNIS_WORKFLOW_REVIEWER')) return { content: '{"verdict":"approved","summary":"Approved","findings":[]}', usage }
    return { content: 'Evidence', usage }
  } }
  const { workflows, workspace } = await harness(t, new Map([['fixture', engine]]))
  workflows.start()
  const run = workflows.createRun({ workspaceId: workspace.id, templateId: 'builtin-goal-review', title: 'Serial', goal: 'Inspect', engineId: 'fixture', policy: { maxAttempts: 8, maxTokens: 20 } })
  await until(() => firstStarted)
  workflows.tick()
  const running = workflows.getRun(run.id)
  assert.equal(running.nodes.find(node => node.id === 'first')?.attempts.length, 1)
  assert.equal(running.nodes.find(node => node.id === 'second')?.attempts.length, 0)
  release()
  await until(() => workflows.getRun(run.id).status === 'completed')
})

test('explicit plan approval survives restart and does not bypass the attempt budget', async t => {
  let calls = 0
  const engine: EngineAdapter = { descriptor: descriptor('fixture'), async execute(request) {
    calls++
    if (request.prompt.startsWith('OMNIS_WORKFLOW_PLANNER')) return { content: '{"tasks":[{"id":"inspect","title":"Inspect","prompt":"Inspect"}]}', usage }
    if (request.prompt.startsWith('OMNIS_WORKFLOW_REVIEWER')) return { content: '{"verdict":"approved","summary":"Approved","findings":[]}', usage }
    return { content: 'Evidence', usage }
  } }
  const { workflows, queue, db, engines, workspace } = await harness(t, new Map([['fixture', engine]]))
  workflows.start()
  const run = workflows.createRun({ workspaceId: workspace.id, templateId: 'builtin-goal-review', title: 'Approval', goal: 'Inspect', engineId: 'fixture', policy: { maxAttempts: 1, pauseAfterPlan: true } })
  await until(() => workflows.getRun(run.id).status === 'paused')
  assert.equal(workflows.getRun(run.id).pauseReason, 'plan')
  assert.equal(calls, 1)
  await workflows.close()
  const restarted = new WorkflowService(db, queue, engines, undefined, { pollIntervalMs: 5 })
  try {
    restarted.start()
    assert.equal(restarted.getRun(run.id).pauseReason, 'plan')
    const budgetPause = await restarted.resume(run.id)
    assert.equal(budgetPause.status, 'paused')
    assert.equal(budgetPause.planApproved, true)
    assert.equal(budgetPause.pauseReason, 'attempts')
    assert.equal(calls, 1)
    await restarted.resume(run.id, undefined, { maxAttempts: 3 })
    await until(() => restarted.getRun(run.id).status === 'completed')
    assert.equal(calls, 3)
  } finally { await restarted.close() }
})

test('token and cost limits pause at the next dispatch after settled usage reaches their threshold', async t => {
  const engine: EngineAdapter = { descriptor: descriptor('fixture'), async execute(request) {
    if (request.prompt.startsWith('OMNIS_WORKFLOW_PLANNER')) return { content: '{"tasks":[{"id":"inspect","title":"Inspect","prompt":"Inspect"}]}', usage }
    return { content: 'Evidence', usage }
  } }
  const { workflows, workspace } = await harness(t, new Map([['fixture', engine]]))
  workflows.start()
  for (const [policy, reason] of [[{ maxAttempts: 8, maxTokens: 2 }, 'tokens'], [{ maxAttempts: 8, maxCostUsd: 0.01 }, 'cost']] as const) {
    const run = workflows.createRun({ workspaceId: workspace.id, templateId: 'builtin-goal-review', title: 'Threshold', goal: 'Inspect', engineId: 'fixture', policy })
    await until(() => workflows.getRun(run.id).status === 'paused')
    assert.equal(workflows.getRun(run.id).pauseReason, reason)
    assert.equal(workflows.getRun(run.id).nodes.flatMap(node => node.attempts).length, 1)
    const resumed = await workflows.resume(run.id, 'Please continue.')
    assert.equal(resumed.status, 'paused')
    assert.equal(resumed.pauseReason, reason)
  }
})

test('unknown usage requires an explicit quota replacement before additional work', async t => {
  let calls = 0
  const engine: EngineAdapter = { descriptor: descriptor('fixture'), async execute(request) {
    calls++
    const unpriced = { ...usage, costUsd: null }
    if (request.prompt.startsWith('OMNIS_WORKFLOW_PLANNER')) return { content: '{"tasks":[{"id":"inspect","title":"Inspect","prompt":"Inspect"}]}', usage: unpriced }
    if (request.prompt.startsWith('OMNIS_WORKFLOW_REVIEWER')) return { content: '{"verdict":"approved","summary":"Approved","findings":[]}', usage: unpriced }
    return { content: 'Evidence', usage: unpriced }
  } }
  const { workflows, workspace } = await harness(t, new Map([['fixture', engine]]))
  workflows.start()
  const run = workflows.createRun({ workspaceId: workspace.id, templateId: 'builtin-goal-review', title: 'Unknown', goal: 'Inspect', engineId: 'fixture', policy: { maxAttempts: 8, maxCostUsd: 1 } })
  await until(() => workflows.getRun(run.id).status === 'paused')
  assert.equal(workflows.getRun(run.id).pauseReason, 'unknown-usage')
  assert.equal((await workflows.resume(run.id)).status, 'paused')
  assert.equal(calls, 1)
  await workflows.resume(run.id, undefined, { maxAttempts: 8 })
  await until(() => workflows.getRun(run.id).status === 'completed')
  assert.equal(calls, 3)
})

test('global attempts include failed calls and explicit retries cannot exceed authorization', async t => {
  let calls = 0, failures = 0
  const engine: EngineAdapter = { descriptor: descriptor('fixture'), async execute(request) {
    calls++
    if (request.prompt.startsWith('OMNIS_WORKFLOW_PLANNER')) return { content: '{"tasks":[{"id":"inspect","title":"Inspect","prompt":"Inspect"}]}', usage }
    if (request.prompt.startsWith('OMNIS_WORKFLOW_TASK') && failures++ === 0) throw new Error('Observed execution failure')
    if (request.prompt.startsWith('OMNIS_WORKFLOW_REVIEWER')) return { content: '{"verdict":"approved","summary":"Approved","findings":[]}', usage }
    return { content: 'Evidence after explicit retry', usage }
  } }
  const { workflows, workspace } = await harness(t, new Map([['fixture', engine]]))
  workflows.start()
  const run = workflows.createRun({ workspaceId: workspace.id, templateId: 'builtin-goal-review', title: 'Retries', goal: 'Inspect', engineId: 'fixture', policy: { maxAttempts: 2 } })
  await until(() => workflows.getRun(run.id).status === 'failed')
  const retried = workflows.retry(run.id)
  assert.equal(retried.status, 'paused')
  assert.equal(retried.pauseReason, 'attempts')
  assert.equal((await workflows.resume(run.id)).status, 'paused')
  assert.equal(calls, 2)
  await workflows.resume(run.id, undefined, { maxAttempts: 4 })
  await until(() => workflows.getRun(run.id).status === 'completed')
  assert.equal(calls, 4)
  assert.equal(workflows.getRun(run.id).nodes.find(node => node.id === 'inspect')?.attempts.length, 2)
})

test('a policy allows more than five explicit retries of a node within the run hard limit', async t => {
  let calls = 0, inspections = 0
  const engine: EngineAdapter = { descriptor: descriptor('fixture'), async execute(request) {
    calls++
    if (request.prompt.startsWith('OMNIS_WORKFLOW_PLANNER')) return { content: '{"tasks":[{"id":"inspect","title":"Inspect","prompt":"Inspect"}]}', usage }
    if (request.prompt.startsWith('OMNIS_WORKFLOW_TASK') && ++inspections <= 5) throw new Error('Temporary inspection failure')
    if (request.prompt.startsWith('OMNIS_WORKFLOW_REVIEWER')) return { content: '{"verdict":"approved","summary":"Approved","findings":[]}', usage }
    return { content: 'Evidence', usage }
  } }
  const { workflows, workspace } = await harness(t, new Map([['fixture', engine]]))
  workflows.start()
  const run = workflows.createRun({ workspaceId: workspace.id, templateId: 'builtin-goal-review', title: 'Authorized retries', goal: 'Inspect', engineId: 'fixture', policy: { maxAttempts: 8 } })
  for (let i = 0; i < 5; i++) {
    await until(() => workflows.getRun(run.id).status === 'failed')
    workflows.retry(run.id)
  }
  await until(() => workflows.getRun(run.id).status === 'completed')
  assert.equal(calls, 8)
})

test('policy bounds and resume authorization shape are validated at the HTTP boundary', async t => {
  const engine: EngineAdapter = { descriptor: descriptor('fixture'), async execute() { return { content: 'Unexpected', usage } } }
  const { workflows, workspace } = await harness(t, new Map([['fixture', engine]]))
  const base = { workspaceId: workspace.id, templateId: 'builtin-goal-review', title: 'Validate', goal: 'Inspect', engineId: 'fixture' }
  for (const policy of [
    { maxAttempts: 0 }, { maxAttempts: 41 }, { maxAttempts: 1, maxTokens: 0 }, { maxAttempts: 1, maxTokens: 10_000_001 },
    { maxAttempts: 1, maxCostUsd: 0 }, { maxAttempts: 1, maxCostUsd: 10_000.01 }, { maxAttempts: 1, allowDiagnostics: 'yes' },
    { maxAttempts: 1, guidance: 'x'.repeat(2001) }, { maxAttempts: 3, roleMaxAttempts: { planner: 0 } },
    { maxAttempts: 3, roleMaxAttempts: { task: 4 } }, { maxAttempts: 3, roleMaxAttempts: { unknown: 1 } },
    { maxAttempts: 3, allowVerifiedTools: true }, { maxAttempts: 3, allowedCapabilityIds: ['file.read'] },
  ]) assert.throws(() => workflows.createRun({ ...base, policy } as never), /policy|maxAttempts|maxTokens|maxCostUsd|allowDiagnostics|guidance|roleMaxAttempts|Verified tools|allowedCapabilityIds/i)
  const legacy = workflows.createRun(base)
  workflows.pause(legacy.id)
  await assert.rejects(() => handleWorkflowRoute(workflows, { method: 'POST', path: `/api/workflows/${legacy.id}/resume`, body: { policy: { maxAttempts: 2 } } }), /legacy workflow/i)
  const run = workflows.createRun({ ...base, policy: { maxAttempts: 3 } })
  workflows.pause(run.id)
  await assert.rejects(() => handleWorkflowRoute(workflows, { method: 'POST', path: `/api/workflows/${run.id}/resume`, body: { policy: { maxAttempts: 3, reviewerEngineId: 'other' } } }), /only contain|maxAttempts/i)
  await assert.rejects(() => handleWorkflowRoute(workflows, { method: 'POST', path: `/api/workflows/${run.id}/resume`, body: { policy: { maxAttempts: 3.5 } } }), /integer/i)

  const roleRun = workflows.createRun({ ...base, policy: { maxAttempts: 5, roleMaxAttempts: { planner: 1, task: 2, reviewer: 3 } } })
  workflows.pause(roleRun.id)
  await assert.rejects(() => handleWorkflowRoute(workflows, { method: 'POST', path: `/api/workflows/${roleRun.id}/resume`, body: { policy: { maxAttempts: 5, roleMaxAttempts: { task: 0 } } } }), /integer/i)
  const roleResume = await handleWorkflowRoute(workflows, { method: 'POST', path: `/api/workflows/${roleRun.id}/resume`, body: { policy: { maxAttempts: 5, roleMaxAttempts: { task: 4 } } } }) as { status: number; body: { policy?: { roleMaxAttempts?: Record<string, number> } } }
  assert.equal(roleResume.status, 200)
  assert.deepEqual(roleResume.body.policy?.roleMaxAttempts, { planner: 1, task: 4, reviewer: 3 })
  workflows.pause(roleRun.id)
  const roleCapRemoved = await handleWorkflowRoute(workflows, { method: 'POST', path: `/api/workflows/${roleRun.id}/resume`, body: { policy: { maxAttempts: 5, roleMaxAttempts: { task: null } } } }) as { status: number; body: { policy?: { roleMaxAttempts?: Record<string, number> } } }
  assert.equal(roleCapRemoved.status, 200)
  assert.deepEqual(roleCapRemoved.body.policy?.roleMaxAttempts, { planner: 1, reviewer: 3 })

  const reducedRun = workflows.createRun({ ...base, policy: { maxAttempts: 10, roleMaxAttempts: { planner: 8, task: 2, reviewer: 9 } } })
  workflows.pause(reducedRun.id)
  await assert.rejects(() => handleWorkflowRoute(workflows, { method: 'POST', path: `/api/workflows/${reducedRun.id}/resume`, body: { policy: { maxAttempts: 3, roleMaxAttempts: { task: 2 } } } }), /roleMaxAttempts\.(planner|reviewer).*maxAttempts/i)
  const unchangedRun = workflows.getRun(reducedRun.id)
  assert.equal(unchangedRun.status, 'paused')
  assert.deepEqual(unchangedRun.policy?.roleMaxAttempts, { planner: 8, task: 2, reviewer: 9 }, 'a rejected quota merge must leave the saved caps unchanged')
  assert.equal(unchangedRun.policy?.maxAttempts, 10)
})
