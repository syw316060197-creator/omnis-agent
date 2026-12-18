import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Repository } from '../src/server/repository.js'
import { Scheduler } from '../src/server/queue.js'
import type { EngineAdapter, ExecutionRequest } from '../src/server/engines.js'
import { handleWorkflowRoute, WorkflowService } from '../src/server/workflows.js'
import type { WorkflowRun } from '../src/shared/workflows.js'

const until = async (condition: () => boolean, ms = 4000) => {
  const deadline = Date.now() + ms
  while (!condition() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5))
  assert.ok(condition(), 'goal review fixture did not settle')
}

const usage = { inputTokens: 11, outputTokens: 7, cachedTokens: 2, costUsd: 0.0042 }
const descriptor = { id: 'fixture', name: 'Fixture', ready: true, description: '', capabilities: { steer: false, tools: false, write: false, projectRead: true, streamOutput: false, maxContextChars: 200000 } }

async function workspaceHarness(t: test.TestContext, engine: EngineAdapter, pollIntervalMs = 10) {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-goal-review-'))
  const db = new Repository(join(dir, 'state.sqlite'))
  const engines = new Map([[engine.descriptor.id, engine]])
  const queue = new Scheduler(db, engines)
  const workflows = new WorkflowService(db, queue, engines, undefined, { pollIntervalMs })
  const workspace = db.createWorkspace('Goal review fixture', dir, false)
  t.after(async () => { await workflows.close(); await queue.close(); db.close(); await rm(dir, { recursive: true, force: true }) })
  return { dir, db, engines, queue, workflows, workspace }
}

test('built-in goal review strictly parses independent verdicts and permits at most two correction rounds', async t => {
  const calls: ExecutionRequest[] = []
  let reviews = 0
  const engine: EngineAdapter = { descriptor, async execute(request) {
    calls.push(request)
    if (request.prompt.startsWith('OMNIS_WORKFLOW_PLANNER')) return { content: JSON.stringify({ tasks: [{ id: 'inspect', title: 'Inspect evidence', prompt: 'Inspect the project evidence.' }] }), usage }
    if (request.prompt.startsWith('OMNIS_WORKFLOW_REVIEWER')) {
      reviews++
      if (reviews <= 2) return { content: JSON.stringify({
        verdict: 'revise', summary: `Review ${reviews} found a gap`, findings: [{ nodeId: 'inspect', instruction: `Recheck the missing evidence for round ${reviews}.`, evidence: `Observed gap ${reviews}` }],
      }), usage }
      return { content: JSON.stringify({ verdict: 'approved', summary: 'The evidence now supports the conclusion.', findings: [] }), usage }
    }
    if (request.prompt.startsWith('OMNIS_WORKFLOW_CORRECTION')) return { content: `Correction ${calls.filter(value => value.prompt.startsWith('OMNIS_WORKFLOW_CORRECTION')).length}`, usage }
    return { content: 'Observed project evidence.', usage }
  } }
  const { workflows, workspace, queue } = await workspaceHarness(t, engine)
  workflows.start()
  const template = workflows.getTemplate('builtin-goal-review')
  assert.equal(template.builtin, true)
  assert.ok(template.nodes.some(node => node.workflowRole === 'goal-planner'))
  assert.ok(template.nodes.some(node => node.workflowRole === 'goal-reviewer'))
  const run = workflows.createRun({ workspaceId: workspace.id, templateId: template.id, title: 'Check project goal', goal: 'Determine whether the documented behavior is supported.', engineId: 'fixture' })
  queue.notify()

  await until(() => workflows.getRun(run.id).status === 'completed')
  const completed = workflows.getRun(run.id)
  const reviewer = completed.nodes.find(node => node.workflowRole === 'goal-reviewer')!
  assert.equal(completed.revisionRounds, 2)
  assert.equal(reviewer.review?.verdict, 'approved')
  assert.equal(reviewer.attempts.length, 3)
  assert.equal(reviewer.attempts[0]?.review?.verdict, 'revise')
  assert.equal(reviewer.attempts[2]?.review?.round, 2)
  assert.equal(completed.nodes.filter(node => node.workflowRole === 'goal-correction').length, 2)
  assert.equal(calls.filter(call => call.prompt.startsWith('OMNIS_WORKFLOW_REVIEWER')).length, 3)
  assert.equal(calls.filter(call => call.prompt.startsWith('OMNIS_WORKFLOW_CORRECTION')).length, 2)
  assert.ok(completed.nodes.flatMap(node => node.attempts).every(attempt => attempt.usage?.inputTokens === 11), 'every child attempt exposes its settled usage')
  assert.ok(completed.nodes.flatMap(node => node.attempts).every(attempt => attempt.usage?.costUsd === 0.0042), 'known costs remain attached to the evidence')
})

test('invalid structured goal review fails closed without dispatching a correction', async t => {
  let correctionCalls = 0, reviewOutput = 'Looks good to me.'
  const engine: EngineAdapter = { descriptor, async execute(request) {
    if (request.prompt.startsWith('OMNIS_WORKFLOW_PLANNER')) return { content: JSON.stringify({ tasks: [{ id: 'inspect', title: 'Inspect', prompt: 'Inspect.' }] }), usage }
    if (request.prompt.startsWith('OMNIS_WORKFLOW_REVIEWER')) return { content: reviewOutput, usage }
    if (request.prompt.startsWith('OMNIS_WORKFLOW_CORRECTION')) correctionCalls++
    return { content: 'Observed evidence.', usage }
  } }
  const { workflows, workspace, queue } = await workspaceHarness(t, engine)
  workflows.start()
  const run = workflows.createRun({ workspaceId: workspace.id, templateId: 'builtin-goal-review', title: 'Invalid review', goal: 'Check evidence.', engineId: 'fixture' })
  queue.notify()
  await until(() => workflows.getRun(run.id).status === 'failed')

  const failed = workflows.getRun(run.id)
  const reviewer = failed.nodes.find(node => node.workflowRole === 'goal-reviewer')!
  assert.equal(reviewer.status, 'failed')
  assert.match(reviewer.error ?? '', /review|structured|json/i)
  assert.equal(correctionCalls, 0)
  assert.equal(failed.revisionRounds, 0)

  reviewOutput = JSON.stringify({ verdict: 'revise', summary: 'Request an unauthorized target.', findings: [{ nodeId: 'review', instruction: 'Rewrite the reviewer result.' }] })
  const badTarget = workflows.createRun({ workspaceId: workspace.id, templateId: 'builtin-goal-review', title: 'Reject invalid review target', goal: 'Check the target boundary.', engineId: 'fixture' })
  await until(() => workflows.getRun(badTarget.id).status === 'failed')
  const badTargetReviewer = workflows.getRun(badTarget.id).nodes.find(node => node.workflowRole === 'goal-reviewer')!
  assert.match(badTargetReviewer.error ?? '', /eligible goal task/i)
  assert.equal(correctionCalls, 0)
})

test('a third rejected review fails closed after exactly two correction rounds', async t => {
  let reviews = 0, corrections = 0
  const engine: EngineAdapter = { descriptor, async execute(request) {
    if (request.prompt.startsWith('OMNIS_WORKFLOW_PLANNER')) return { content: JSON.stringify({ tasks: [{ id: 'inspect', title: 'Inspect', prompt: 'Inspect.' }] }), usage }
    if (request.prompt.startsWith('OMNIS_WORKFLOW_REVIEWER')) {
      reviews++
      return { content: JSON.stringify({ verdict: 'revise', summary: `Evidence still incomplete (${reviews}).`, findings: [{ nodeId: 'inspect', instruction: `Correct remaining evidence gap ${reviews}.` }] }), usage }
    }
    if (request.prompt.startsWith('OMNIS_WORKFLOW_CORRECTION')) corrections++
    return { content: 'Observed evidence.', usage }
  } }
  const { workflows, workspace, queue } = await workspaceHarness(t, engine)
  workflows.start()
  const run = workflows.createRun({ workspaceId: workspace.id, templateId: 'builtin-goal-review', title: 'Bound correction rounds', goal: 'Verify the requested evidence.', engineId: 'fixture' })
  queue.notify()
  await until(() => workflows.getRun(run.id).status === 'failed')

  const failed = workflows.getRun(run.id)
  const reviewer = failed.nodes.find(node => node.workflowRole === 'goal-reviewer')!
  assert.equal(failed.revisionRounds, 2)
  assert.equal(failed.nodes.filter(node => node.workflowRole === 'goal-correction').length, 2)
  assert.equal(reviews, 3)
  assert.equal(corrections, 2)
  assert.equal(reviewer.status, 'failed')
  assert.match(reviewer.error ?? '', /2-round limit/i)
  assert.equal(reviewer.attempts[2]?.review?.round, 2)
})

test('a paused workflow stays paused over restart, preserves completed nodes, and resumes with added instructions', async t => {
  let secondCalls = 0
  const prompts: string[] = []
  const engine: EngineAdapter = { descriptor, async execute(request) {
    prompts.push(request.prompt)
    if (request.prompt.includes('"id":"second"')) {
      secondCalls++
      if (secondCalls === 1) {
        await new Promise<void>(resolve => request.signal.addEventListener('abort', () => resolve(), { once: true }))
        return { content: 'Interrupted second checkpoint', usage }
      }
      return { content: 'Second checkpoint complete', usage }
    }
    if (request.prompt.includes('"id":"first"')) return { content: 'First checkpoint complete', usage }
    return { content: 'Unexpected node', usage }
  } }
  const { dir, db, engines, workflows, workspace, queue } = await workspaceHarness(t, engine)
  workflows.start()
  const run = workflows.createRun({ workspaceId: workspace.id, template: {
    name: 'Two sequential checks', description: '', nodes: [
      { id: 'first', kind: 'task', title: 'First checkpoint', prompt: 'Check first.', dependsOn: [], taskKind: 'analysis' },
      { id: 'second', kind: 'task', title: 'Second checkpoint', prompt: 'Check second.', dependsOn: ['first'], taskKind: 'analysis' },
    ],
  }, title: 'Pause and resume', goal: 'Check both checkpoints.', engineId: 'fixture' })
  queue.notify()
  await until(() => secondCalls === 1).catch(() => { throw new Error(JSON.stringify({ secondCalls, run: workflows.getRun(run.id) })) })
  const pausedResponse = await handleWorkflowRoute(workflows, { method: 'POST', path: `/api/workflows/${run.id}/pause`, body: { instructions: 'Use concise evidence and quote paths.' } }) as { status: number; body: WorkflowRun }
  assert.equal(pausedResponse.status, 200)
  assert.equal(pausedResponse.body.status, 'paused')
  assert.equal(pausedResponse.body.supplementaryInstructions?.[0]?.source, 'pause')

  await workflows.close()
  await queue.close()
  const recoveredQueue = new Scheduler(db, engines)
  const recovered = new WorkflowService(db, recoveredQueue, engines, undefined, { pollIntervalMs: 10 })
  recovered.start()
  await new Promise(resolve => setTimeout(resolve, 40))
  let recoveredRun = recovered.getRun(run.id)
  assert.equal(recoveredRun.status, 'paused')
  assert.equal(recoveredRun.nodes.find(node => node.id === 'first')?.status, 'completed')
  assert.notEqual(recoveredRun.nodes.find(node => node.id === 'second')?.status, 'completed')
  assert.equal(secondCalls, 1, 'restart does not replay a node while the workflow is paused')

  const resumedResponse = await handleWorkflowRoute(recovered, { method: 'POST', path: `/api/workflows/${run.id}/resume`, body: { instructions: 'Include only directly observed details.' } }) as { status: number; body: WorkflowRun }
  assert.equal(resumedResponse.status, 200)
  assert.equal(resumedResponse.body.status, 'running')
  await until(() => recovered.getRun(run.id).status === 'completed')
  recoveredRun = recovered.getRun(run.id)
  assert.equal(recoveredRun.nodes.find(node => node.id === 'first')?.attempts.length, 1)
  assert.equal(recoveredRun.nodes.find(node => node.id === 'second')?.attempts.length, 2)
  assert.deepEqual(recoveredRun.supplementaryInstructions?.map(value => value.source), ['pause', 'resume'])
  assert.match(prompts.at(-1) ?? '', /directly observed details/i)
  assert.match(prompts.at(-1) ?? '', /concise evidence/i)
  await recovered.close()
  await recoveredQueue.close()
})

test('cancelling a paused workflow is terminal and preserves completed evidence', async t => {
  let secondStarted = false
  const engine: EngineAdapter = { descriptor, async execute(request) {
    if (request.prompt.includes('"id":"second"')) {
      secondStarted = true
      await new Promise<void>(resolve => request.signal.addEventListener('abort', () => resolve(), { once: true }))
      return { content: 'Cancelled work', usage }
    }
    if (request.prompt.includes('"id":"first"')) return { content: 'Saved checkpoint', usage }
    return { content: 'Unexpected node', usage }
  } }
  const { workflows, workspace, queue } = await workspaceHarness(t, engine)
  workflows.start()
  const run = workflows.createRun({ workspaceId: workspace.id, template: {
    name: 'Two checks', description: '', nodes: [
      { id: 'first', kind: 'task', title: 'First', prompt: 'First.', dependsOn: [], taskKind: 'analysis' },
      { id: 'second', kind: 'task', title: 'Second', prompt: 'Second.', dependsOn: ['first'], taskKind: 'analysis' },
    ],
  }, title: 'Cancel paused', goal: 'Check cancellation.', engineId: 'fixture' })
  queue.notify()
  await until(() => secondStarted).catch(() => { throw new Error(JSON.stringify({ secondStarted, run: workflows.getRun(run.id) })) })
  await workflows.pause(run.id)
  const cancelled = await workflows.cancel(run.id)
  assert.equal(cancelled.status, 'cancelled')
  assert.equal(cancelled.nodes.find(node => node.id === 'first')?.status, 'completed')
  assert.equal(cancelled.nodes.some(node => node.status === 'running' || node.status === 'queued'), false)
  await assert.rejects(() => workflows.resume(run.id), /paused/i)
})

