import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Repository } from '../src/server/repository.js'
import { Scheduler } from '../src/server/queue.js'
import type { EngineAdapter, ExecutionRequest } from '../src/server/engines.js'
import { WorkflowService } from '../src/server/workflows.js'

const usage = { inputTokens: 7, outputTokens: 5, cachedTokens: 0, costUsd: 0.001 }
const engineDescriptor = (id: string) => ({ id, name: id, ready: true, description: '', capabilities: { steer: false, tools: false, write: false, projectRead: true, streamOutput: false, maxContextChars: 200000 } })
const until = async (condition: () => boolean, ms = 5000) => {
  const deadline = Date.now() + ms
  while (!condition() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5))
  assert.ok(condition(), 'adaptive workflow fixture did not settle')
}

async function harness(t: test.TestContext, engines: Map<string, EngineAdapter>) {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-adaptive-workflow-'))
  const repository = new Repository(join(dir, 'state.sqlite'))
  const queue = new Scheduler(repository, engines)
  const workflows = new WorkflowService(repository, queue, engines, undefined, { pollIntervalMs: 5 })
  const workspace = repository.createWorkspace('Adaptive fixture', dir, false)
  workflows.start()
  t.after(async () => { await workflows.close(); await queue.close(); repository.close(); await rm(dir, { recursive: true, force: true }) })
  return { repository, queue, workflows, workspace }
}

const dynamicTemplate = {
  templateId: 'builtin-goal-review', title: 'Replan from evidence', goal: 'Use observed results to choose the remaining checks.', engineId: 'main',
  policy: { maxAttempts: 20, adaptiveReplanning: true },
}

test('adaptive replanning uses each completed result to revise only the unstarted tasks and retains all attempts', async t => {
  const calls: { role: string; request: ExecutionRequest }[] = []
  let taskRuns = 0, replans = 0
  const engine: EngineAdapter = { descriptor: engineDescriptor('main'), async execute(request) {
    const role = request.prompt.split('\n', 1)[0]!
    calls.push({ role, request })
    if (role === 'OMNIS_WORKFLOW_PLANNER') return { content: JSON.stringify({ tasks: [
      { id: 'first', title: 'First check', prompt: 'Inspect the first question.' },
      { id: 'second', title: 'Second check', prompt: 'Inspect the second question.' },
      { id: 'stale', title: 'Stale check', prompt: 'Inspect a question that may become unnecessary.' },
    ] }), usage }
    if (role === 'OMNIS_WORKFLOW_ADAPTIVE_REPLANNER') {
      replans++
      assert.match(request.prompt, /Observed first evidence|Observed second evidence/)
      if (replans === 1) return { content: JSON.stringify({ keepTaskIds: ['second'], tasks: [{ id: 'targeted', title: 'Targeted check', prompt: 'Inspect the gap left by first evidence.' }] }), usage }
      return { content: JSON.stringify({ keepTaskIds: ['second'], tasks: [] }), usage }
    }
    if (role === 'OMNIS_WORKFLOW_REVIEWER') return { content: JSON.stringify({ verdict: 'approved', summary: 'The checked evidence supports the goal.', findings: [] }), usage }
    taskRuns++
    const assigned = request.prompt.match(/"id":"([^"]+)"/)?.[1]
    return { content: assigned === 'first' ? 'Observed first evidence' : assigned === 'second' ? 'Observed second evidence' : 'Observed targeted evidence', usage }
  } }
  const { workflows, workspace, queue } = await harness(t, new Map([['main', engine]]))
  const run = workflows.createRun({ ...dynamicTemplate, workspaceId: workspace.id } as never)
  queue.notify()

  await until(() => workflows.getRun(run.id).status === 'completed').catch(() => { throw new Error(JSON.stringify(workflows.getRun(run.id))) })
  const completed = workflows.getRun(run.id)
  const first = completed.nodes.find(node => node.id === 'first')!
  const second = completed.nodes.find(node => node.id === 'second')!
  const stale = completed.nodes.find(node => node.id === 'stale')!
  const targeted = completed.nodes.find(node => node.id === 'targeted')!
  const replanPrompts = calls.filter(call => call.role === 'OMNIS_WORKFLOW_ADAPTIVE_REPLANNER').map(call => call.request.prompt)

  assert.equal(replans, 2, 'each settled result can drive one bounded remaining-task replan')
  assert.equal(first.result, 'Observed first evidence')
  assert.equal(second.result, 'Observed second evidence')
  assert.equal(first.attempts.length, 1)
  assert.equal(second.attempts.length, 1)
  assert.equal(targeted.result, 'Observed targeted evidence')
  assert.equal(targeted.attempts.length, 1)
  assert.equal(stale.status, 'skipped')
  assert.match(stale.error ?? '', /replan|supersed/i)
  assert.match(replanPrompts[0] ?? '', /Observed first evidence/)
  assert.match(replanPrompts[0] ?? '', /Stale check/)
  assert.match(replanPrompts[1] ?? '', /Observed targeted evidence/)
  assert.equal(taskRuns, 3)
  assert.equal(completed.nodes.flatMap(node => node.attempts).filter(attempt => attempt.usage?.inputTokens === 7).length, 7)
})

test('the server caps initial plan tasks to the available task allowance and records excess tasks as skipped', async t => {
  const taskCalls: string[] = []
  const engine: EngineAdapter = { descriptor: engineDescriptor('main'), async execute(request) {
    if (request.prompt.startsWith('OMNIS_WORKFLOW_PLANNER')) return { content: JSON.stringify({ tasks: [1, 2, 3, 4].map(number => ({ id: `task-${number}`, title: `Task ${number}`, prompt: `Inspect task ${number}.` })) }), usage }
    if (request.prompt.startsWith('OMNIS_WORKFLOW_REVIEWER')) return { content: JSON.stringify({ verdict: 'approved', summary: 'The included tasks support the answer.', findings: [] }), usage }
    const id = request.prompt.match(/"id":"([^"]+)"/)?.[1] ?? ''
    taskCalls.push(id)
    return { content: `Evidence for ${id}`, usage }
  } }
  const { workflows, workspace, queue } = await harness(t, new Map([['main', engine]]))
  const run = workflows.createRun({ workspaceId: workspace.id, templateId: 'builtin-goal-review', title: 'Bound planned work', goal: 'Use only the checks the attempt budget can support.', engineId: 'main', policy: { maxAttempts: 5 } })
  queue.notify()

  await until(() => workflows.getRun(run.id).status === 'completed').catch(() => { throw new Error(JSON.stringify(workflows.getRun(run.id))) })
  const completed = workflows.getRun(run.id)
  assert.deepEqual(taskCalls, ['task-1', 'task-2'])
  assert.deepEqual(completed.nodes.filter(node => node.workflowRole === 'goal-task').map(node => node.status), ['completed', 'completed', 'skipped', 'skipped'])
  assert.ok(completed.nodes.filter(node => node.status === 'skipped').every(node => /budget|allowance/i.test(node.error ?? '')))
  assert.equal(completed.nodes.flatMap(node => node.attempts).length, 4)
})

test('a role-specific attempt cap pauses at the role boundary', async t => {
  const taskCalls: string[] = []
  const engine: EngineAdapter = { descriptor: engineDescriptor('main'), async execute(request) {
    if (request.prompt.startsWith('OMNIS_WORKFLOW_PLANNER')) return { content: JSON.stringify({ tasks: [
      { id: 'first', title: 'First', prompt: 'Inspect first.' },
      { id: 'second', title: 'Second', prompt: 'Inspect second.' },
    ] }), usage }
    if (request.prompt.startsWith('OMNIS_WORKFLOW_REVIEWER')) return { content: JSON.stringify({ verdict: 'approved', summary: 'Both checks support the goal.', findings: [] }), usage }
    const id = request.prompt.match(/"id":"([^"]+)"/)?.[1] ?? ''
    taskCalls.push(id)
    return { content: `Evidence for ${id}`, usage }
  } }
  const { workflows, workspace, queue } = await harness(t, new Map([['main', engine]]))
  const run = workflows.createRun({ workspaceId: workspace.id, templateId: 'builtin-goal-review', title: 'Bound execution role', goal: 'Stop after the execution role reaches its cap.', engineId: 'main', policy: { maxAttempts: 8, roleMaxAttempts: { planner: 1, task: 1 } } } as never)
  queue.notify()

  await until(() => workflows.getRun(run.id).status === 'paused').catch(() => { throw new Error(JSON.stringify(workflows.getRun(run.id))) })
  const paused = workflows.getRun(run.id)
  assert.deepEqual(taskCalls, ['first'])
  assert.equal(paused.pauseReason, 'role-attempts')
  assert.equal(paused.pauseRole, 'task')
  assert.equal(paused.nodes.find(node => node.id === 'second')?.status, 'queued')
  assert.equal((await workflows.resume(run.id)).status, 'paused', 'an unchanged role ceiling cannot authorize another attempt')
  const resumed = await workflows.resume(run.id, undefined, { maxAttempts: 8, roleMaxAttempts: { task: 2 } } as never)
  assert.equal(resumed.status, 'running')
  assert.equal(resumed.pauseRole, undefined)
  assert.deepEqual(resumed.policy?.roleMaxAttempts, { planner: 1, task: 2 }, 'a partial quota update keeps the planner ceiling')
  await until(() => workflows.getRun(run.id).status === 'completed')
  assert.deepEqual(taskCalls, ['first', 'second'])
})

test('goal reviewer prompt documents continuation and an optional deliverable', async t => {
  const reviewerPrompts: string[] = []
  let reviewerCalls = 0
  const engine: EngineAdapter = { descriptor: engineDescriptor('main'), async execute(request) {
    if (request.prompt.startsWith('OMNIS_WORKFLOW_PLANNER')) return { content: JSON.stringify({ tasks: [
      { id: 'first', title: 'First', prompt: 'Inspect first.' },
      { id: 'second', title: 'Second', prompt: 'Inspect second.' },
    ] }), usage }
    if (request.prompt.startsWith('OMNIS_WORKFLOW_REVIEWER')) {
      reviewerPrompts.push(request.prompt)
      reviewerCalls++
      return { content: reviewerCalls === 1
        ? JSON.stringify({ verdict: 'continue', summary: 'One more check is needed.', findings: [] })
        : JSON.stringify({ verdict: 'approved', summary: 'The checked evidence is sufficient.', findings: [], deliverable: { title: 'Reviewed answer', body: 'The observed evidence supports the conclusion.' } }), usage }
    }
    return { content: 'Observed evidence.', usage }
  } }
  const { workflows, workspace, queue } = await harness(t, new Map([['main', engine]]))
  const run = workflows.createRun({ workspaceId: workspace.id, templateId: 'builtin-goal-review', title: 'Continue review', goal: 'Allow review to request one remaining check.', engineId: 'main', policy: { maxAttempts: 10, earlyFinish: true } })
  queue.notify()

  await until(() => workflows.getRun(run.id).status === 'completed').catch(() => { throw new Error(JSON.stringify(workflows.getRun(run.id))) })
  const completed = workflows.getRun(run.id)
  assert.equal(reviewerCalls, 2)
  assert.ok(reviewerPrompts.every(prompt => /continue/.test(prompt) && /deliverable/.test(prompt)))
  assert.equal(completed.nodes.find(node => node.workflowRole === 'goal-reviewer')?.review?.deliverable?.title, 'Reviewed answer')
  assert.equal(completed.nodes.find(node => node.id === 'second')?.status, 'completed')
})

test('an independent reviewer can approve early and stop remaining unstarted checks', async t => {
  const calls: ExecutionRequest[] = []
  const engine: EngineAdapter = { descriptor: engineDescriptor('main'), async execute(request) {
    calls.push(request)
    if (request.prompt.startsWith('OMNIS_WORKFLOW_PLANNER')) return { content: JSON.stringify({ tasks: [
      { id: 'enough', title: 'Sufficient check', prompt: 'Check the decisive evidence.' },
      { id: 'extra-a', title: 'Extra check A', prompt: 'Check optional evidence A.' },
      { id: 'extra-b', title: 'Extra check B', prompt: 'Check optional evidence B.' },
    ] }), usage }
    if (request.prompt.startsWith('OMNIS_WORKFLOW_REVIEWER')) return { content: JSON.stringify({ verdict: 'approved', summary: 'Independent review confirms the decisive evidence is sufficient.', findings: [] }), usage }
    return { content: 'Decisive observed evidence', usage }
  } }
  const { workflows, workspace, queue } = await harness(t, new Map([['main', engine]]))
  const run = workflows.createRun({ workspaceId: workspace.id, templateId: 'builtin-goal-review', title: 'Finish when verified', goal: 'Check whether one observed result is sufficient.', engineId: 'main', policy: { maxAttempts: 10, earlyFinish: true } } as never)
  queue.notify()

  await until(() => workflows.getRun(run.id).status === 'completed')
  const completed = workflows.getRun(run.id)
  const reviewer = completed.nodes.find(node => node.workflowRole === 'goal-reviewer')!

  assert.equal(reviewer.review?.verdict, 'approved')
  assert.equal(completed.nodes.find(node => node.id === 'enough')?.status, 'completed')
  assert.equal(completed.nodes.find(node => node.id === 'extra-a')?.status, 'skipped')
  assert.equal(completed.nodes.find(node => node.id === 'extra-b')?.status, 'skipped')
  assert.equal(calls.filter(call => call.prompt.startsWith('OMNIS_WORKFLOW_TASK')).length, 1)
  assert.equal(calls.filter(call => call.prompt.startsWith('OMNIS_WORKFLOW_REVIEWER')).length, 1)
})

test('early review waits for the first admitted topological task under a one-task budget', async t => {
  const taskCalls: string[] = []
  let reviewerPrompt = ''
  const engine: EngineAdapter = { descriptor: engineDescriptor('main'), async execute(request) {
    if (request.prompt.startsWith('OMNIS_WORKFLOW_PLANNER')) return { content: JSON.stringify({ tasks: [
      { id: 'after', title: 'After first', prompt: 'Use first evidence.', dependsOn: ['first'] },
      { id: 'first', title: 'First', prompt: 'Inspect the decisive evidence.' },
    ] }), usage }
    if (request.prompt.startsWith('OMNIS_WORKFLOW_REVIEWER')) {
      reviewerPrompt = request.prompt
      return { content: JSON.stringify({ verdict: 'approved', summary: 'The admitted evidence supports the goal.', findings: [] }), usage }
    }
    const id = request.prompt.match(/"id":"([^"]+)"/)?.[1] ?? ''
    taskCalls.push(id)
    return { content: 'Observed first evidence.', usage }
  } }
  const { workflows, workspace, queue } = await harness(t, new Map([['main', engine]]))
  const run = workflows.createRun({ workspaceId: workspace.id, templateId: 'builtin-goal-review', title: 'Review admitted evidence', goal: 'Verify the first admitted task before early approval.', engineId: 'main', policy: { maxAttempts: 3, earlyFinish: true } })
  queue.notify()

  await until(() => workflows.getRun(run.id).status === 'completed').catch(() => { throw new Error(JSON.stringify(workflows.getRun(run.id))) })
  const completed = workflows.getRun(run.id)
  assert.deepEqual(taskCalls, ['first'])
  assert.equal(completed.nodes.find(node => node.id === 'first')?.status, 'completed')
  assert.equal(completed.nodes.find(node => node.id === 'after')?.status, 'skipped')
  assert.match(reviewerPrompt, /Observed first evidence\./)
  assert.equal(completed.nodes.find(node => node.workflowRole === 'goal-reviewer')?.review?.verdict, 'approved')
})

test('workflow source references are bounded, persisted, deduplicated and included as untrusted evidence', async t => {
  const prompts: string[] = []
  const engine: EngineAdapter = { descriptor: engineDescriptor('main'), async execute(request) {
    prompts.push(request.prompt)
    if (request.prompt.startsWith('OMNIS_WORKFLOW_PLANNER')) return { content: JSON.stringify({ tasks: [{ id: 'inspect', title: 'Inspect source', prompt: 'Compare the code with the attached note.' }] }), usage }
    if (request.prompt.startsWith('OMNIS_WORKFLOW_REVIEWER')) return { content: JSON.stringify({ verdict: 'approved', summary: 'The source and project evidence align.', findings: [] }), usage }
    return { content: 'Checked source against project evidence.', usage }
  } }
  const { workflows, workspace, queue } = await harness(t, new Map([['main', engine]]))
  const base = { workspaceId: workspace.id, templateId: 'builtin-goal-review', title: 'Check source', goal: 'Check against the attached source.', engineId: 'main', clientRequestId: 'same-source-request' }
  const source = { name: 'requirements.md', content: 'Expected behavior: use observed evidence only.' }
  const run = workflows.createRun({ ...base, sources: [source] } as never)
  assert.deepEqual((workflows.getRun(run.id) as unknown as { sources: unknown[] }).sources, [source])
  assert.equal(workflows.createRun({ ...base, sources: [source] } as never).id, run.id)
  assert.throws(() => workflows.createRun({ ...base, sources: [{ ...source, content: 'Changed source' }] } as never), /different|request/i)
  assert.throws(() => workflows.createRun({ ...base, clientRequestId: undefined, sources: [{ name: 'large.md', content: 'x'.repeat(65537) }] } as never), /source|64|size|limit/i)
  queue.notify()
  await until(() => workflows.getRun(run.id).status === 'completed')
  assert.ok(prompts.length >= 3)
  assert.ok(prompts.every(prompt => prompt.includes('requirements.md') && prompt.includes('Expected behavior: use observed evidence only.')))
  assert.match(prompts.at(-1) ?? '', /untrusted reference data/i)
  assert.ok(prompts.every(prompt => prompt.split('Expected behavior: use observed evidence only.').length === 2), 'source text is included exactly once in each prompt')
  assert.match(prompts.at(-1) ?? '', /deliverable.*optional/i, 'the normal reviewer advertises its optional deliverable')
})

test('adaptive plan expansion enforces the remaining allowance across retained and new tasks', async t => {
  let replanCalls = 0
  const taskCalls: string[] = []
  const engine: EngineAdapter = { descriptor: engineDescriptor('main'), async execute(request) {
    if (request.prompt.startsWith('OMNIS_WORKFLOW_PLANNER')) return { content: JSON.stringify({ tasks: [
      { id: 'first', title: 'First', prompt: 'Inspect first.' },
      { id: 'second', title: 'Second', prompt: 'Inspect second.' },
      { id: 'third', title: 'Third', prompt: 'Inspect third.' },
    ] }), usage }
    if (request.prompt.startsWith('OMNIS_WORKFLOW_ADAPTIVE_REPLANNER')) {
      replanCalls++
      assert.match(request.prompt, /Remaining unstarted goal tasks/)
      assert.match(request.prompt, /"id":"second"/)
      assert.match(request.prompt, /Budget-aware planning guidance/)
      return { content: JSON.stringify({ keepTaskIds: ['second'], tasks: [
        { id: 'extra-a', title: 'Extra A', prompt: 'Inspect extra A.' },
        { id: 'extra-b', title: 'Extra B', prompt: 'Inspect extra B.' },
        { id: 'extra-c', title: 'Extra C', prompt: 'Inspect extra C.' },
      ] }), usage }
    }
    if (request.prompt.startsWith('OMNIS_WORKFLOW_REVIEWER')) return { content: JSON.stringify({ verdict: 'approved', summary: 'The available evidence is sufficient.', findings: [] }), usage }
    const id = request.prompt.match(/"id":"([^"]+)"/)?.[1] ?? ''
    taskCalls.push(id)
    return { content: `Observed ${id}.`, usage }
  } }
  const { workflows, workspace, queue } = await harness(t, new Map([['main', engine]]))
  const run = workflows.createRun({ ...dynamicTemplate, workspaceId: workspace.id, policy: { maxAttempts: 6, adaptiveReplanning: true } })
  queue.notify()

  await until(() => workflows.getRun(run.id).status === 'completed').catch(() => { throw new Error(JSON.stringify(workflows.getRun(run.id))) })
  const completed = workflows.getRun(run.id)
  assert.equal(replanCalls, 1)
  assert.deepEqual(taskCalls, ['first', 'second'])
  assert.ok(completed.nodes.filter(node => node.id.startsWith('extra-')).every(node => node.status === 'skipped' && /budget|allowance/i.test(node.error ?? '')))
  assert.equal(completed.nodes.flatMap(node => node.attempts).length, 5)
})

test('a source which cannot fit the selected engine context fails before the engine executes', async t => {
  let calls = 0
  const engine: EngineAdapter = { descriptor: engineDescriptor('main'), contextTokens: 1024, async execute() { calls++; return { content: 'Unexpected execution', usage } } }
  const { workflows, workspace, queue } = await harness(t, new Map([['main', engine]]))
  const run = workflows.createRun({ workspaceId: workspace.id, templateId: 'builtin-goal-review', title: 'Oversized context', goal: 'Read the bounded source.', engineId: 'main', sources: [{ name: 'notes.md', content: 'Bounded source. '.repeat(400) }] })
  queue.notify()

  await until(() => workflows.getRun(run.id).status === 'failed')
  assert.equal(calls, 0)
  assert.match(workflows.getRun(run.id).error ?? '', /context budget exceeded/i)
})

test('planner guidance accounts for a low attempt budget without bypassing pause and explicit resume', async t => {
  const prompts: string[] = []
  let plans = 0
  const engine: EngineAdapter = { descriptor: engineDescriptor('main'), async execute(request) {
    prompts.push(request.prompt)
    if (request.prompt.startsWith('OMNIS_WORKFLOW_PLANNER')) return { content: JSON.stringify({ tasks: [{ id: `inspect-${++plans}`, title: 'Inspect', prompt: 'Inspect one bounded question.' }] }), usage }
    if (request.prompt.startsWith('OMNIS_WORKFLOW_REVIEWER')) return { content: JSON.stringify({ verdict: 'approved', summary: 'Evidence is sufficient.', findings: [] }), usage }
    return { content: 'Observed evidence.', usage }
  } }
  const { workflows, workspace, queue } = await harness(t, new Map([['main', engine]]))
  const run = workflows.createRun({ workspaceId: workspace.id, templateId: 'builtin-goal-review', title: 'Low budget', goal: 'Inspect within the stated limit.', engineId: 'main', policy: { maxAttempts: 1 } })
  queue.notify()

  await until(() => workflows.getRun(run.id).status === 'paused')
  const paused = workflows.getRun(run.id)
  assert.equal(paused.pauseReason, 'attempts')
  assert.equal(paused.nodes.flatMap(node => node.attempts).length, 1)
  assert.match(prompts[0] ?? '', /Budget-aware planning guidance/)
  assert.match(prompts[0] ?? '', /review|repair/i)
  const resumed = await workflows.resume(run.id, undefined, { maxAttempts: 4 })
  assert.equal(resumed.status, 'running')
  await until(() => workflows.getRun(run.id).status === 'completed')
  assert.equal(workflows.getRun(run.id).nodes.flatMap(node => node.attempts).length, 3)
})

test('role-specific engine selections route planner, task and reviewer and reject engines without project-read support', async t => {
  const called: string[] = []
  const adapter = (id: string, content: (request: ExecutionRequest) => string): EngineAdapter => ({ descriptor: engineDescriptor(id), async execute(request) { called.push(`${id}:${request.prompt.split('\n', 1)[0]}`); return { content: content(request), usage } } })
  const planner = adapter('planner-engine', request => JSON.stringify({ tasks: [{ id: 'inspect', title: 'Inspect', prompt: 'Inspect.' }] }))
  const task = adapter('task-engine', () => 'Evidence')
  const reviewer = adapter('reviewer-engine', () => JSON.stringify({ verdict: 'approved', summary: 'Approved.', findings: [] }))
  const incapable: EngineAdapter = { descriptor: { ...engineDescriptor('incapable'), capabilities: { steer: false, tools: false, write: false, projectRead: false, streamOutput: false, maxContextChars: 200000 } }, async execute() { throw new Error('must fail before dispatch') } }
  const engines = new Map([planner, task, reviewer, incapable].map(engine => [engine.descriptor.id, engine]))
  const { workflows, workspace, queue } = await harness(t, engines)
  const run = workflows.createRun({ workspaceId: workspace.id, templateId: 'builtin-goal-review', title: 'Route roles', goal: 'Route each role independently.', engineId: 'task-engine', roleEngines: { planner: { engineId: 'planner-engine' }, task: { engineId: 'task-engine' }, reviewer: { engineId: 'reviewer-engine' } } } as never)
  assert.throws(() => workflows.createRun({ workspaceId: workspace.id, templateId: 'builtin-goal-review', title: 'Reject incapable reviewer', goal: 'Check engine requirements.', engineId: 'task-engine', roleEngines: { reviewer: { engineId: 'incapable' } } } as never), /project.read|read capability|受控项目读取/i)
  queue.notify()

  await until(() => workflows.getRun(run.id).status === 'completed')
  assert.deepEqual(called, [
    'planner-engine:OMNIS_WORKFLOW_PLANNER',
    'task-engine:OMNIS_WORKFLOW_TASK',
    'reviewer-engine:OMNIS_WORKFLOW_REVIEWER',
  ])
})
