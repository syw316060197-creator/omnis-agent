import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Repository } from '../src/server/repository.js'
import { Scheduler } from '../src/server/queue.js'
import type { EngineAdapter, ExecutionRequest } from '../src/server/engines.js'
import { handleWorkflowRoute, WorkflowService, parseWorkflowPlan, validateWorkflowTemplate } from '../src/server/workflows.js'
import { parseAdaptiveWorkflowPlan, plannerBudgetGuidance, workflowTaskAllowance } from '../src/server/workflow-planning.js'
import type { WorkflowTemplateInput } from '../src/shared/workflows.js'

const until = async (condition: () => boolean, ms = 4000) => {
  const deadline = Date.now() + ms
  while (!condition() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5))
  assert.ok(condition(), 'workflow fixture did not settle')
}
const usage = { inputTokens: 1, outputTokens: 2, cachedTokens: 0, costUsd: null }
const descriptor = { id: 'fixture', name: 'Fixture', ready: true, description: '', capabilities: { steer: false, tools: false, write: false, projectRead: true, streamOutput: false, maxContextChars: 200000 } }
const template: WorkflowTemplateInput = {
  name: 'Split and independently review', description: 'Read-only split with a reviewer after all split tasks.', nodes: [
    { id: 'plan', kind: 'planner', title: 'Split the investigation', prompt: 'Split the goal into two independent bounded project analyses.', dependsOn: [], taskKind: 'analysis' },
    { id: 'review', kind: 'reviewer', title: 'Independent review', prompt: 'Check the predecessor evidence against the goal and identify gaps.', dependsOn: ['plan'], taskKind: 'analysis' },
  ],
}

test('workflow defers new nodes while the shared queue is full and admits each exactly once after drain', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-workflows-capacity-'))
  const db = new Repository(join(dir, 'state.sqlite'))
  const engine: EngineAdapter = { descriptor, async execute() { throw new Error('no model calls expected') } }
  const service = new WorkflowService(db, { notify() {}, async cancel(id) { return db.cancel(id) } }, new Map([['fixture', engine]]))
  t.after(async () => { await service.close(); db.close(); await rm(dir, { recursive: true, force: true }) })
  const workspace = db.createWorkspace('Fixture', dir, false)
  const pending: string[] = []
  for (let group = 0; group < 10; group++) {
    const session = db.createSession(workspace.id, 'Other ' + group, 'fixture')
    for (let n = 0; n < (group === 9 ? 49 : 50); n++) pending.push(db.enqueue(session.id, 'waiting', 'fixture', crypto.randomUUID()).id)
  }
  service.start()
  const saved = service.createTemplate({ ...template, nodes: ['one', 'two'].map(id => ({
    id, kind: 'task', title: id, prompt: 'Inspect', dependsOn: [], taskKind: 'analysis',
  })) })
  const run = service.createRun({ workspaceId: workspace.id, templateId: saved.id, title: 'Waiting', goal: 'Inspect', engineId: 'fixture' })
  service.tick()
  service.tick()
  const waiting = service.getRun(run.id)
  assert.equal(db.stats().queued, 500)
  assert.equal(waiting.nodes[1]!.status, 'queued')
  assert.equal(waiting.nodes[1]!.attempts.length, 0)
  assert.equal(db.sessions().length, 11)
  db.cancel(pending[0]!)
  service.tick()
  service.tick()
  assert.equal(db.stats().queued, 500)
  assert.deepEqual(service.getRun(run.id).nodes.map(node => node.attempts.length), [1, 1])
  assert.equal(db.sessions().length, 12)
})

test('workflow DAG expands from model planning and retries only the failed checkpoint', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-workflows-'))
  const events: { type: string; payload: unknown }[] = []
  const db = new Repository(join(dir, 'state.sqlite'), (type, payload) => events.push({ type, payload }))
  const calls: ExecutionRequest[] = []
  let failFirst = true
  const engine: EngineAdapter = { descriptor, async execute(request) {
    calls.push(request)
    if (request.prompt.startsWith('OMNIS_WORKFLOW_PLANNER')) return { content: JSON.stringify({ tasks: [
      { id: 'inspect-a', title: 'Inspect A', prompt: 'inspect first branch' },
      { id: 'inspect-b', title: 'Inspect B', prompt: 'inspect second branch' },
    ] }), usage }
    if (request.prompt.includes('"id":"inspect-a"') && failFirst) { failFirst = false; throw new Error('A temporary inspection failure') }
    if (request.prompt.startsWith('OMNIS_WORKFLOW_REVIEWER')) {
      assert.match(request.prompt, /Evidence from predecessor nodes/)
      assert.match(request.prompt, /Result B/)
      assert.match(request.prompt, /Result A after retry/)
      return { content: 'Independent review complete', usage }
    }
    return { content: request.prompt.includes('"id":"inspect-a"') ? 'Result A after retry' : 'Result B', usage }
  } }
  const engines = new Map([['fixture', engine]])
  const queue = new Scheduler(db, engines)
  const workflows = new WorkflowService(db, queue, engines, (type, payload) => events.push({ type, payload }), { pollIntervalMs: 10 })
  t.after(async () => { await workflows.close(); await queue.close(); db.close(); await rm(dir, { recursive: true, force: true }) })
  workflows.start()
  const workspace = db.createWorkspace('Fixture', dir, false)
  const savedTemplate = workflows.createTemplate(template)
  const run = workflows.createRun({ workspaceId: workspace.id, templateId: savedTemplate.id, title: 'Review this project', goal: 'Assess the current design', engineId: 'fixture' })
  queue.notify()

  await until(() => workflows.getRun(run.id).status === 'failed')
  let failed = workflows.getRun(run.id)
  assert.equal(failed.nodes.find(node => node.id === 'inspect-b')?.status, 'completed')
  assert.equal(failed.nodes.find(node => node.id === 'inspect-a')?.status, 'failed')
  assert.equal(failed.nodes.find(node => node.id === 'review')?.status, 'blocked')
  assert.equal(calls.filter(call => call.prompt.includes('"id":"inspect-b"')).length, 1)
  assert.equal(calls.filter(call => call.prompt.startsWith('OMNIS_WORKFLOW_REVIEWER')).length, 0)

  workflows.retry(run.id)
  await until(() => workflows.getRun(run.id).status === 'completed')
  const completed = workflows.getRun(run.id)
  assert.equal(completed.nodes.find(node => node.id === 'inspect-a')?.attempts.length, 2)
  assert.equal(completed.nodes.find(node => node.id === 'inspect-b')?.attempts.length, 1)
  assert.equal(new Set(completed.nodes.flatMap(node => node.attempts.map(attempt => attempt.sessionId))).size, 5, 'every attempt runs in a fresh isolated session')
  assert.equal(calls.filter(call => call.prompt.startsWith('OMNIS_WORKFLOW_TASK') && call.prompt.includes('"id":"inspect-b"')).length, 1, 'a successful checkpoint is preserved')
  assert.equal(calls.filter(call => call.prompt.startsWith('OMNIS_WORKFLOW_TASK') && call.prompt.includes('"id":"inspect-a"')).length, 2)
  assert.equal(calls.filter(call => call.prompt.startsWith('OMNIS_WORKFLOW_REVIEWER')).length, 1)
  assert.ok(events.some(event => event.type === 'workflow.updated'))
  const reopened = new WorkflowService(db, queue, engines)
  assert.deepEqual(reopened.getRun(run.id), completed, 'workflow evidence survives service reconstruction')
  assert.deepEqual(reopened.getTemplate(savedTemplate.id), savedTemplate, 'user templates persist in SQLite')
  await reopened.close()
})

test('workflow cancellation aborts queued and active child turns and retains completed evidence', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-workflows-cancel-'))
  const db = new Repository(join(dir, 'state.sqlite'))
  let started = false
  const engine: EngineAdapter = { descriptor, async execute(request) {
    if (request.prompt.startsWith('OMNIS_WORKFLOW_PLANNER')) return { content: JSON.stringify({ tasks: [
      { id: 'one', title: 'One', prompt: 'one' }, { id: 'two', title: 'Two', prompt: 'two' },
    ] }), usage }
    started = true
    await new Promise<void>((resolve, reject) => request.signal.addEventListener('abort', () => reject(request.signal.reason), { once: true }))
    return { content: 'late result', usage }
  } }
  const engines = new Map([['fixture', engine]])
  const queue = new Scheduler(db, engines)
  const workflows = new WorkflowService(db, queue, engines, undefined, { pollIntervalMs: 10 })
  t.after(async () => { await workflows.close(); await queue.close(); db.close(); await rm(dir, { recursive: true, force: true }) })
  workflows.start()
  const workspace = db.createWorkspace('Fixture', dir, false)
  const run = workflows.createRun({ workspaceId: workspace.id, template: { ...template, nodes: [template.nodes[0]!] }, title: 'Cancel', goal: 'Cancel active work', engineId: 'fixture' })
  queue.notify()
  await until(() => started)
  const cancelled = await workflows.cancel(run.id)
  assert.equal(cancelled.status, 'cancelled')
  assert.equal(cancelled.nodes.filter(node => node.kind === 'planner' && node.status === 'completed').length, 1)
  assert.equal(cancelled.nodes.filter(node => node.status === 'running' || node.status === 'queued').length, 0)
})

test('daemon restart marks unfinished workflow checkpoints interrupted without replaying them', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-workflows-restart-'))
  const db = new Repository(join(dir, 'state.sqlite'))
  let executions = 0, entered!: () => void
  const reached = new Promise<void>(resolve => { entered = resolve })
  const engine: EngineAdapter = { descriptor, async execute(request) {
    executions++
    if (request.prompt.startsWith('OMNIS_WORKFLOW_PLANNER')) return { content: JSON.stringify({ tasks: [{ id: 'one', title: 'One', prompt: 'one' }] }), usage }
    entered()
    await new Promise<void>(resolve => request.signal.addEventListener('abort', () => resolve(), { once: true }))
    return { content: 'late', usage }
  } }
  const engines = new Map([['fixture', engine]]), queue = new Scheduler(db, engines)
  const workflows = new WorkflowService(db, queue, engines, undefined, { pollIntervalMs: 10 })
  const workspace = db.createWorkspace('Fixture', dir, false)
  const run = workflows.createRun({ workspaceId: workspace.id, template: { ...template, nodes: [template.nodes[0]!] }, title: 'Restart', goal: 'Test recovery', engineId: 'fixture' })
  workflows.start()
  queue.notify()
  await until(() => executions === 2)
  await workflows.close(); await queue.close()
  const stopped = workflows.getRun(run.id)
  assert.equal(stopped.status, 'interrupted')
  const restartQueue = new Scheduler(db, engines), restarted = new WorkflowService(db, restartQueue, engines, undefined, { pollIntervalMs: 10 })
  restarted.start()
  await new Promise(resolve => setTimeout(resolve, 40))
  assert.equal(restarted.getRun(run.id).status, 'interrupted')
  assert.equal(executions, 2, 'only the planner and the interrupted child ran; restart did not replay the child')
  await restarted.close(); await restartQueue.close(); db.close()
  await rm(dir, { recursive: true, force: true })
})

test('workflow templates and model plans enforce bounded acyclic read-only DAGs', () => {
  assert.throws(() => validateWorkflowTemplate({ ...template, nodes: [
    { ...template.nodes[0]!, dependsOn: ['review'] }, template.nodes[1]!,
  ] }), /cycle/i)
  assert.throws(() => validateWorkflowTemplate({ ...template, nodes: [{ ...template.nodes[0]!, taskKind: 'coding' as never }] }), /analysis|diagnostic|read-only/i)
  assert.deepEqual(parseWorkflowPlan('{"tasks":[{"id":"one","title":"One","prompt":"Read only"}]}', 'plan').map(node => node.id), ['one'])
  for (const output of [
    'not JSON',
    '{"tasks":[{"id":"x","title":"X","prompt":"Inspect","taskKind":"coding"}]}',
    JSON.stringify({ tasks: Array.from({ length: 17 }, (_, i) => ({ id: `task-${i}`, title: `Task ${i}`, prompt: i === 16 ? '' : 'Inspect' })) }),
  ]) assert.throws(() => parseWorkflowPlan(output, 'plan'), /plan|task|field|limit|read.only/i)
})

test('validating a deep template does not depend on the JavaScript call stack', () => {
  const count = 10000
  const nodes = Array.from({ length: count }, (_, i) => ({
    id: 'n' + i, kind: 'task', title: 'Read', prompt: 'Inspect', dependsOn: i + 1 < count ? ['n' + (i + 1)] : [],
  }))
  assert.equal(validateWorkflowTemplate({ name: 'Deep', nodes }).nodes.length, count)
  nodes.at(-1)!.dependsOn.push('n0')
  assert.throws(() => validateWorkflowTemplate({ name: 'Cycle', nodes }), /cycle/i)
})

test('workflow planning accepts more than sixteen tasks while retaining byte and attempt budgets', () => {
  const tasks = Array.from({ length: 64 }, (_, index) => ({ id: 'task-' + index, title: 'Task ' + index, prompt: 'Inspect' }))
  assert.equal(parseWorkflowPlan(JSON.stringify({ tasks }), 'plan').length, 64)
  assert.throws(() => parseWorkflowPlan(JSON.stringify({ tasks: [{ id: 'large', title: 'Large', prompt: 'x'.repeat(16 * 1024) }] }), 'plan'), /16 KiB/i)
  assert.equal(workflowTaskAllowance({ maxAttempts: 8, attemptsUsed: 1, adaptiveReplanning: true }), 4)
  assert.equal(workflowTaskAllowance({ attemptsUsed: 0, adaptiveReplanning: false }), Number.POSITIVE_INFINITY)
  assert.match(plannerBudgetGuidance({ maxAttempts: 8, attemptsUsed: 1, adaptiveReplanning: true }), /total attempt ceiling 8; attempts already used 1/)
})

test('adaptive replanning accepts more than sixteen retained tasks, tasks, and dependencies', () => {
  const tasks = Array.from({ length: 24 }, (_, index) => ({ id: 'new-' + index, title: 'New ' + index, prompt: 'Inspect', dependsOn: index === 23 ? Array.from({ length: 20 }, (_, dependency) => 'new-' + dependency) : [] }))
  const options = { plannerId: 'replan-1', pendingTaskIds: ['pending'], reservedIds: ['replan-1', 'pending'] }
  const parsed = parseAdaptiveWorkflowPlan(JSON.stringify({ keepTaskIds: ['pending'], tasks }), options)
  assert.equal(parsed.tasks.length, 24)
  assert.deepEqual(parsed.tasks.at(-1)?.dependsOn, ['replan-1', ...Array.from({ length: 20 }, (_, dependency) => 'new-' + dependency)])
  const kept = Array.from({ length: 20 }, (_, index) => 'pending-' + index)
  assert.deepEqual(parseAdaptiveWorkflowPlan(JSON.stringify({ keepTaskIds: kept, tasks: [] }), { plannerId: 'replan-1', pendingTaskIds: kept, reservedIds: ['replan-1', ...kept] }).keepTaskIds, kept)
  assert.equal(workflowTaskAllowance({ maxAttempts: 8, attemptsUsed: 1, adaptiveReplanning: true }), 4)
})

test('templates and expanded runs exceed the former node limits while explicit attempt quota still applies', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-workflows-capacity-')), db = new Repository(join(dir, 'state.sqlite'))
  const plannedTasks = Array.from({ length: 24 }, (_, index) => ({ id: 'planned-' + index, title: 'Planned ' + index, prompt: 'Inspect' }))
  const prompts: string[] = []
  const engine: EngineAdapter = { descriptor, async execute(request) {
    prompts.push(request.prompt)
    return { content: request.prompt.startsWith('OMNIS_WORKFLOW_PLANNER') ? JSON.stringify({ tasks: plannedTasks }) : request.prompt.startsWith('OMNIS_WORKFLOW_REVIEWER') ? '{"verdict":"approved","summary":"Approved","findings":[]}' : 'Evidence', usage }
  } }
  const engines = new Map([['fixture', engine]]), queue = new Scheduler(db, engines), workflows = new WorkflowService(db, queue, engines, undefined, { pollIntervalMs: 10 })
  t.after(async () => { await workflows.close(); await queue.close(); db.close(); await rm(dir, { recursive: true, force: true }) })
  workflows.start()
  const workspace = db.createWorkspace('Fixture', dir, false)
  const baseTasks = Array.from({ length: 48 }, (_, index) => ({ id: 'base-' + index, kind: 'task' as const, title: 'Base ' + index, prompt: 'Inspect', dependsOn: ['plan'], taskKind: 'analysis' as const }))
  const nodes = [
    { id: 'plan', kind: 'planner' as const, title: 'Plan', prompt: 'Plan', dependsOn: [], taskKind: 'analysis' as const, workflowRole: 'goal-planner' as const },
    ...baseTasks,
    { id: 'review', kind: 'reviewer' as const, title: 'Review', prompt: 'Review', dependsOn: ['plan', ...baseTasks.map(node => node.id)], taskKind: 'analysis' as const, workflowRole: 'goal-reviewer' as const },
  ]
  const baseTemplate = { name: 'Capacity', description: 'Boundary fixture', nodes }
  assert.equal(validateWorkflowTemplate(baseTemplate).nodes.length, 50)
  assert.equal(validateWorkflowTemplate(baseTemplate).nodes.at(-1)?.dependsOn.length, 49)
  assert.equal(validateWorkflowTemplate({ ...baseTemplate, nodes: [...nodes, { id: 'extra', kind: 'task', title: 'Extra', prompt: 'Inspect', dependsOn: [], taskKind: 'analysis' }] }).nodes.length, 51)
  const capacityRun = workflows.createRun({ workspaceId: workspace.id, template: baseTemplate, title: 'Capacity', goal: 'Inspect', engineId: 'fixture' })
  await until(() => workflows.getRun(capacityRun.id).status === 'completed')
  assert.equal(workflows.getRun(capacityRun.id).nodes.length, 74)
  const run = workflows.createRun({ workspaceId: workspace.id, templateId: 'builtin-goal-review', title: 'Quota', goal: 'Inspect', engineId: 'fixture', policy: { maxAttempts: 2, pauseAfterPlan: true } })
  await until(() => workflows.getRun(run.id).status === 'paused')
  const expanded = workflows.getRun(run.id)
  assert.equal(expanded.nodes.length, 26)
  assert.equal(expanded.nodes.flatMap(node => node.attempts).length, 1, 'expanding the plan consumes the existing single planner attempt')
  assert.equal(expanded.nodes.filter(node => node.generatedBy === 'plan').length, 24)
  assert.equal(expanded.nodes.filter(node => node.generatedBy === 'plan' && node.status === 'queued').length, 1, 'the remaining explicit attempt quota admits only one planned task')
  assert.equal(expanded.policy?.maxAttempts, 2, 'node capacity must not raise the authorized attempt quota')
  assert.doesNotMatch(prompts.find(prompt => prompt.startsWith('OMNIS_WORKFLOW_PLANNER')) ?? '', /1 to 16 tasks|at most 48 total nodes/)
  assert.match(prompts.find(prompt => prompt.startsWith('OMNIS_WORKFLOW_PLANNER')) ?? '', /16 KiB/)
})

test('adaptive replanning grows beyond forty-eight nodes while its round cap stays independent of task count', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-workflows-adaptive-capacity-')), db = new Repository(join(dir, 'state.sqlite'))
  const tasks = (prefix: string, length: number) => Array.from({ length }, (_, index) => ({ id: prefix + '-' + index, title: prefix + ' ' + index, prompt: 'Inspect' }))
  const replanPrompts: string[] = []
  let replans = 0
  const engine: EngineAdapter = { descriptor, async execute(request) {
    if (request.prompt.startsWith('OMNIS_WORKFLOW_PLANNER')) return { content: JSON.stringify({ tasks: tasks('initial', 24) }), usage }
    if (request.prompt.startsWith('OMNIS_WORKFLOW_ADAPTIVE_REPLANNER')) {
      replans++
      replanPrompts.push(request.prompt)
      return { content: JSON.stringify({ keepTaskIds: [], tasks: replans === 1 ? tasks('first', 24) : [] }), usage }
    }
    return { content: request.prompt.startsWith('OMNIS_WORKFLOW_REVIEWER') ? '{"verdict":"approved","summary":"Approved","findings":[]}' : 'Evidence', usage }
  } }
  const engines = new Map([['fixture', engine]]), queue = new Scheduler(db, engines), workflows = new WorkflowService(db, queue, engines, undefined, { pollIntervalMs: 5 })
  t.after(async () => { await workflows.close(); await queue.close(); db.close(); await rm(dir, { recursive: true, force: true }) })
  workflows.start()
  const workspace = db.createWorkspace('Fixture', dir, false)
  const run = workflows.createRun({ workspaceId: workspace.id, templateId: 'builtin-goal-review', title: 'Adaptive capacity', goal: 'Inspect', engineId: 'fixture', policy: { maxAttempts: 40, adaptiveReplanning: true } })

  await until(() => ['completed', 'failed', 'paused'].includes(workflows.getRun(run.id).status))

  const completed = workflows.getRun(run.id)
  assert.ok(completed.nodes.length > 48)
  assert.equal(completed.status, 'completed', completed.error ?? 'the workflow should complete at capacity')
  assert.equal(completed.adaptiveReplans, 2)
  assert.doesNotMatch(replanPrompts[0] ?? '', /at most 16 (?:tasks|existing|total)|48 total nodes/)
  assert.equal(completed.nodes.filter(node => node.generatedBy && node.id.startsWith('first-')).length, 24)
  assert.equal(completed.policy?.maxAttempts, 40)
})

test('automatic replanning retains its independent sixteen-round safety cap', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-workflows-replan-rounds-')), db = new Repository(join(dir, 'state.sqlite'))
  let replans = 0
  const tasks = (prefix: string) => [0, 1].map(index => ({ id: prefix + '-' + index, title: prefix + ' ' + index, prompt: 'Inspect' }))
  const engine: EngineAdapter = { descriptor, async execute(request) {
    if (request.prompt.startsWith('OMNIS_WORKFLOW_PLANNER')) return { content: JSON.stringify({ tasks: tasks('initial') }), usage }
    if (request.prompt.startsWith('OMNIS_WORKFLOW_ADAPTIVE_REPLANNER')) return { content: JSON.stringify({ keepTaskIds: [], tasks: tasks('round-' + (++replans)) }), usage }
    return { content: request.prompt.startsWith('OMNIS_WORKFLOW_REVIEWER') ? '{"verdict":"approved","summary":"Approved","findings":[]}' : 'Evidence', usage }
  } }
  const engines = new Map([['fixture', engine]]), queue = new Scheduler(db, engines), workflows = new WorkflowService(db, queue, engines, undefined, { pollIntervalMs: 5 })
  t.after(async () => { await workflows.close(); await queue.close(); db.close(); await rm(dir, { recursive: true, force: true }) })
  workflows.start()
  const workspace = db.createWorkspace('Fixture', dir, false)
  const run = workflows.createRun({ workspaceId: workspace.id, templateId: 'builtin-goal-review', title: 'Replan cap', goal: 'Inspect', engineId: 'fixture', policy: { maxAttempts: 40, adaptiveReplanning: true } })

  await until(() => ['completed', 'failed', 'paused'].includes(workflows.getRun(run.id).status))

  const completed = workflows.getRun(run.id)
  assert.equal(completed.status, 'completed', completed.error ?? 'the workflow should complete after its replanning ceiling')
  assert.equal(completed.adaptiveReplans, 16)
  assert.equal(replans, 16)
  assert.ok(completed.nodes.length > 48, 'the independent replan-round ceiling must not reinstate a graph-node ceiling')
  assert.equal(completed.policy?.maxAttempts, 40)
})

test('goal review can create more than sixteen correction tasks within its byte and attempt budgets', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-workflows-corrections-')), db = new Repository(join(dir, 'state.sqlite'))
  const targetIds = Array.from({ length: 17 }, (_, index) => 'target-' + index)
  let reviewCalls = 0
  const engine: EngineAdapter = { descriptor, async execute(request) {
    if (request.prompt.startsWith('OMNIS_WORKFLOW_PLANNER')) return { content: JSON.stringify({ tasks: targetIds.map((id, index) => ({ id, title: 'Target ' + index, prompt: 'Inspect' })) }), usage }
    if (!request.prompt.startsWith('OMNIS_WORKFLOW_REVIEWER')) return { content: 'Evidence', usage }
    reviewCalls++
    if (reviewCalls > 1) return { content: '{"verdict":"approved","summary":"Approved","findings":[]}', usage }
    return { content: JSON.stringify({ verdict: 'revise', summary: 'Recheck each target', findings: targetIds.map(nodeId => ({ nodeId, instruction: 'Verify the existing evidence' })) }), usage }
  } }
  const engines = new Map([['fixture', engine]]), queue = new Scheduler(db, engines), workflows = new WorkflowService(db, queue, engines, undefined, { pollIntervalMs: 5 })
  t.after(async () => { await workflows.close(); await queue.close(); db.close(); await rm(dir, { recursive: true, force: true }) })
  workflows.start()
  const workspace = db.createWorkspace('Fixture', dir, false)
  const run = workflows.createRun({ workspaceId: workspace.id, templateId: 'builtin-goal-review', title: 'Correction batch', goal: 'Inspect', engineId: 'fixture', policy: { maxAttempts: 40 } })

  await until(() => ['completed', 'failed', 'paused'].includes(workflows.getRun(run.id).status))

  const completed = workflows.getRun(run.id)
  assert.equal(completed.status, 'completed', completed.error ?? 'the workflow should accept all findings')
  assert.equal(completed.nodes.filter(node => node.workflowRole === 'goal-correction').length, 17)
  assert.equal(completed.nodes.filter(node => node.workflowRole === 'goal-correction' && node.status === 'completed').length, 17)
  assert.equal(reviewCalls, 2, 'one correction round ends with an independent approval review')
  assert.equal(completed.policy?.maxAttempts, 40)
})

test('workflow routes keep workspace scoping and protect built-in templates', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-workflows-routes-')), db = new Repository(join(dir, 'state.sqlite'))
  const queue = new Scheduler(db, new Map([['fixture', { descriptor, async execute() { return { content: '', usage } } }]]))
  const workflows = new WorkflowService(db, queue, new Map([['fixture', { descriptor, async execute() { return { content: '', usage } } }]]))
  try {
    const workspace = db.createWorkspace('Fixture', dir, false)
    const builtins = await handleWorkflowRoute(workflows, { method: 'GET', path: '/api/workflow-templates' }) as { status: number; body: { templates: WorkflowTemplateInput[] } }
    assert.equal(builtins.status, 200)
    assert.ok(builtins.body.templates.some(value => value.name === '独立分析与复核'))
    await assert.rejects(() => handleWorkflowRoute(workflows, { method: 'DELETE', path: '/api/workflow-templates/builtin-analysis-review' }), /built-in/i)
    const created = await handleWorkflowRoute(workflows, { method: 'POST', path: '/api/workflows', body: { workspaceId: workspace.id, templateId: 'builtin-analysis-review', title: 'Check', goal: 'Check this workspace', engineId: 'fixture' } }) as { status: number; body: { id: string } }
    assert.equal(created.status, 202)
    const listed = await handleWorkflowRoute(workflows, { method: 'GET', path: '/api/workflows', query: new URLSearchParams({ workspaceId: workspace.id }) }) as { body: { workflows: { id: string }[] } }
    assert.deepEqual(listed.body.workflows.map(value => value.id), [created.body.id])
    await assert.rejects(() => handleWorkflowRoute(workflows, { method: 'POST', path: `/api/workflows/${created.body.id}/retry`, body: { override: true } }), /body must be empty/i)
  } finally { await workflows.close(); await queue.close(); db.close(); await rm(dir, { recursive: true, force: true }) }
})

test('workflow request identity deduplicates creation and rejects changed intent', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-workflows-identity-')), db = new Repository(join(dir, 'state.sqlite'))
  const adapter: EngineAdapter = { descriptor: structuredClone(descriptor), async execute() { return { content: '', usage } } }
  const engines = new Map([['fixture', adapter]]), queue = new Scheduler(db, engines), workflows = new WorkflowService(db, queue, engines)
  try {
    const workspace = db.createWorkspace('Fixture', dir, false)
    const input = { workspaceId: workspace.id, templateId: 'builtin-analysis-review', title: 'Inspect', goal: 'Check project', engineId: 'fixture', clientRequestId: 'stable-create' }
    const first = workflows.createRun(input)
    adapter.descriptor.ready = false
    assert.equal(workflows.createRun(input).id, first.id, 'an ambiguous creation retry returns the persisted workflow even if engine availability changed')
    assert.throws(() => workflows.createRun({ ...input, goal: 'Different goal' }), /different|request/i)
    assert.equal(workflows.list(workspace.id).length, 1)
  } finally { await workflows.close(); await queue.close(); db.close(); await rm(dir, { recursive: true, force: true }) }
})

test('shutdown drains workflow child turns that are still queued before ordinary queue restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-workflows-stop-')), db = new Repository(join(dir, 'state.sqlite'))
  const adapter: EngineAdapter = { descriptor, async execute() { throw new Error('A queued shutdown child must not execute') } }
  const engines = new Map([['fixture', adapter]])
  const queue = { notify() {}, async cancel(id: string) { return db.cancel(id) } }
  const workflows = new WorkflowService(db, queue, engines, undefined, { pollIntervalMs: 1000 })
  try {
    workflows.start()
    const workspace = db.createWorkspace('Fixture', dir, false)
    const run = workflows.createRun({ workspaceId: workspace.id, templateId: 'builtin-analysis-review', title: 'Shutdown', goal: 'Check queued cancellation', engineId: 'fixture' })
    workflows.tick()
    assert.equal(workflows.getRun(run.id).nodes.filter(node => node.turnId).length, 2)
    await workflows.close()
    assert.equal(workflows.getRun(run.id).status, 'interrupted')
    assert.equal(db.stats().queued, 0, 'no orphan child turns remain in the ordinary queue after workflow shutdown')
  } finally { await workflows.close(); db.close(); await rm(dir, { recursive: true, force: true }) }
})

test('a crash after saving dispatch identity but before enqueue resumes only on explicit retry', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-workflows-staged-')), db = new Repository(join(dir, 'state.sqlite'))
  let calls = 0
  const adapter: EngineAdapter = { descriptor, async execute() { calls++; return { content: 'Recovered result', usage } } }
  const engines = new Map([['fixture', adapter]]), queue = new Scheduler(db, engines), initial = new WorkflowService(db, queue, engines)
  const workspace = db.createWorkspace('Fixture', dir, false)
  const created = initial.createRun({ workspaceId: workspace.id, template: { name: 'One task', description: '', nodes: [{ id: 'one', kind: 'task', title: 'One', prompt: 'Inspect', dependsOn: [], taskKind: 'analysis' }] }, title: 'Staged crash', goal: 'Recover this task', engineId: 'fixture' })
  const child = db.createSession(workspace.id, 'staged', 'fixture')
  const staged = { ...created, status: 'running', startedAt: new Date().toISOString(), nodes: created.nodes.map(node => ({ ...node, sessionId: child.id, attempts: [{ number: 1, requestId: `workflow:${created.id}:one:1`, sessionId: child.id, turnId: null, engineId: 'fixture', status: 'queued', startedAt: null, completedAt: null, error: null, result: '' }] })) }
  db.setSetting('workflows.runs.v1', [staged])
  const recovered = new WorkflowService(db, queue, engines, undefined, { pollIntervalMs: 10 })
  try {
    recovered.start()
    assert.equal(recovered.getRun(created.id).status, 'interrupted')
    assert.equal(calls, 0)
    recovered.retry(created.id)
    await until(() => recovered.getRun(created.id).status === 'completed')
    assert.equal(calls, 1)
    assert.equal(recovered.getRun(created.id).nodes[0]?.attempts.length, 2)
  } finally { await recovered.close(); await initial.close(); await queue.close(); db.close(); await rm(dir, { recursive: true, force: true }) }
})

test('invalid planner output remains a failed checkpoint across shutdown and can be explicitly re-planned', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-workflows-plan-retry-')), db = new Repository(join(dir, 'state.sqlite'))
  let planned = 0
  const adapter: EngineAdapter = { descriptor, async execute(request) {
    if (request.prompt.startsWith('OMNIS_WORKFLOW_PLANNER')) return { content: ++planned === 1 ? 'invalid plan' : '{"tasks":[{"id":"one","title":"One","prompt":"Inspect"}]}', usage }
    return { content: 'Recovered evidence', usage }
  } }
  const engines = new Map([['fixture', adapter]]), queue = new Scheduler(db, engines), first = new WorkflowService(db, queue, engines, undefined, { pollIntervalMs: 10 })
  first.start()
  const workspace = db.createWorkspace('Fixture', dir, false)
  const run = first.createRun({ workspaceId: workspace.id, template: { ...template, nodes: [template.nodes[0]!] }, title: 'Re-plan', goal: 'Inspect', engineId: 'fixture' })
  await until(() => first.getRun(run.id).status === 'failed')
  await first.close()
  const second = new WorkflowService(db, queue, engines, undefined, { pollIntervalMs: 10 })
  try {
    second.start()
    assert.equal(second.getRun(run.id).nodes[0]?.status, 'failed')
    second.retry(run.id)
    await until(() => second.getRun(run.id).status === 'completed')
    assert.equal(planned, 2)
    assert.equal(second.getRun(run.id).nodes[0]?.attempts.length, 2)
  } finally { await second.close(); await queue.close(); db.close(); await rm(dir, { recursive: true, force: true }) }
})
