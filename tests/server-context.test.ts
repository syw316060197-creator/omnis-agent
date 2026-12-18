import test from 'node:test'
import assert from 'node:assert/strict'
import type { Message } from '../src/shared/types.js'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ContextBudgetError, planContext } from '../src/server/context.js'
import { Repository } from '../src/server/repository.js'
import { Scheduler } from '../src/server/queue.js'
import type { EngineAdapter, ExecutionRequest } from '../src/server/engines.js'
import { unknownUsage } from '../src/server/errors.js'
import { EvolutionService } from '../src/server/evolution/service.js'
import { CapabilityLeases, instrumentEvolution } from '../src/server/evolution-integration.js'

const message = (turnId: string, role: Message['role'], content: string): Message => ({ id: `${turnId}-${role}`, sessionId: 'session', turnId, role, content, createdAt: new Date().toISOString() })

test('context planning keeps the current request, old instructions and a recent window within the token budget', () => {
  const history = [
    message('old', 'user', 'The release must preserve the audit trail and never repeat a write operation.'),
    message('old-answer', 'assistant', 'Acknowledged; I will preserve the audit trail.'),
    ...Array.from({ length: 12 }, (_, index) => message(`turn-${index}`, index % 2 ? 'assistant' : 'user', `older detail ${index} `.repeat(30))),
  ]
  const plan = planContext({ history, prompt: 'Continue the requested review.', memory: 'Workspace note', profile: { contextTokens: 1024, reserveOutputTokens: 128 } })
  assert.match(plan.handoff + plan.context.map(item => item.content).join('\n'), /never repeat a write operation/)
  assert.equal(plan.prompt, 'Continue the requested review.')
  assert.ok(plan.context.at(-1)?.content.includes('older detail 11'))
  assert.match(plan.handoff, /extractive handoff/i)
  assert.match(plan.handoff, /older detail/)
  assert.ok(plan.inputTokens + plan.reserveOutputTokens <= 1024)
})

test('context planning carries the latest failed request into the handoff', () => {
  const plan = planContext({
    history: [message('failed', 'user', 'Please retry the export after the provider timed out.')],
    prompt: 'Continue from the previous failure.',
    memory: '',
    latestFailedRequest: 'Please retry the export after the provider timed out.',
    profile: { contextTokens: 256, reserveOutputTokens: 32 },
  })
  assert.match(plan.handoff, /LATEST FAILED REQUEST/)
  assert.match(plan.handoff, /provider timed out/)
})

test('context planning reports a sanitized diagnostic when the request cannot fit', () => {
  assert.throws(() => planContext({ history: [], prompt: 'x'.repeat(2000), memory: '', profile: { contextTokens: 64, reserveOutputTokens: 16 } }), (error: unknown) => {
    assert.ok(error instanceof ContextBudgetError)
    assert.match(error.message, /context budget/i)
    assert.ok(!error.message.includes('x'.repeat(200)))
    return true
  })
})

test('scheduler reads beyond the UI history window, carries failed work on continue and preserves stored history', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'omnis-context-'))
  const repository = new Repository(join(directory, 'state.sqlite'))
  let captured: ExecutionRequest | undefined
  const engine: EngineAdapter = { contextTokens: 2048, descriptor: { id: 'openai', name: 'fixture', description: '', ready: true, capabilities: { steer: false, tools: false, write: false } }, async execute(request) { captured = request; return { content: 'Reviewed', usage: unknownUsage() } } }
  const scheduler = new Scheduler(repository, new Map([['openai', engine]]))
  try {
    const workspace = repository.createWorkspace('Temporary fixture', directory, false), session = repository.createSession(workspace.id, 'Fixture', 'openai')
    for (let index = 0; index < 120; index++) {
      const prompt = index === 0 ? 'Always keep the original safety decision: never repeat any write operation.' : `history detail ${index} `.repeat(20)
      const turn = repository.enqueue(session.id, prompt, 'openai', `request-${index}`)
      repository.claimNext(); repository.finish(turn.id, 'completed', `answer ${index} `.repeat(10))
    }
    const failed = repository.enqueue(session.id, 'Finish the audit export from the existing checkpoint.', 'openai', 'failed-request')
    repository.claimNext(); repository.finish(failed.id, 'failed', '', unknownUsage(), 'HTTP 503 fixture')
    const before = [...repository.exportMessages(session.id)]
    const current = repository.enqueue(session.id, 'Continue.', 'openai', 'continue-request')
    scheduler.notify()
    for (let index = 0; index < 200 && !scheduler.isIdle(); index++) await new Promise(resolve => setTimeout(resolve, 5))
    assert.equal(repository.getTurn(current.id).status, 'completed')
    assert.ok(captured)
    assert.match(captured.handoff ?? '', /never repeat any write operation/)
    assert.match(captured.handoff ?? '', /Finish the audit export from the existing checkpoint/)
    assert.ok(captured.maxOutputTokens! > 0)
    assert.deepEqual([...repository.exportMessages(session.id)].slice(0, before.length), before)
  } finally { await scheduler.close(); repository.close(); await rm(directory, { recursive: true, force: true }) }
})

test('ordinary Codex conversation has no coding or workshop permissions', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'omnis-codex-chat-'))
  const repository = new Repository(join(directory, 'state.sqlite'))
  let captured: ExecutionRequest | undefined
  const engine: EngineAdapter = { descriptor: { id: 'codex', name: 'fixture', description: '', ready: true, capabilities: { steer: false, tools: true, write: true, nativeChat: true, nativeSession: true } }, async execute(request) { captured = request; return { content: 'Draft', usage: unknownUsage(), nativeSessionId: '0199a213-81c0-7800-8aa1-bbab2a035a54' } } }
  const scheduler = new Scheduler(repository, new Map([['codex', engine]]))
  try {
    const workspace = repository.createWorkspace('Temporary fixture', directory, false)
    const session = repository.createSession(workspace.id, 'Writing', 'codex')
    const turn = repository.enqueue(session.id, 'Write a summary', 'codex', 'conversation-1', 60, undefined, 'conversation')
    scheduler.notify()
    for (let i = 0; i < 200 && !scheduler.isIdle(); i++) await new Promise(resolve => setTimeout(resolve, 5))
    assert.equal(repository.getTurn(turn.id).status, 'completed')
    assert.equal(captured?.readOnly, true)
    assert.equal(captured?.managedMcp, undefined)
    assert.equal(captured?.capabilities, undefined)
  } finally { await scheduler.close(); repository.close(); await rm(directory, { recursive: true, force: true }) }
})

test('a follow-up queued before the earlier reply still receives that completed exchange', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'omnis-queued-context-'))
  const repository = new Repository(join(directory, 'state.sqlite'))
  let captured: ExecutionRequest | undefined
  const engine: EngineAdapter = { contextTokens: 4096, descriptor: { id: 'openai', name: 'fixture', description: '', ready: true, capabilities: { steer: false, tools: false, write: false } }, async execute(request) { captured = request; return { content: 'Follow-up answer', usage: unknownUsage() } } }
  const scheduler = new Scheduler(repository, new Map([['openai', engine]]))
  try {
    const workspace = repository.createWorkspace('Temporary fixture', directory, false), session = repository.createSession(workspace.id, 'Fixture', 'openai')
    const first = repository.enqueue(session.id, 'Earlier request', 'openai', 'earlier')
    repository.claimNext()
    const followup = repository.enqueue(session.id, 'Follow-up request', 'openai', 'followup')
    repository.finish(first.id, 'completed', 'The earlier completed answer contains the checkpoint.')
    scheduler.notify()
    for (let index = 0; index < 200 && !scheduler.isIdle(); index++) await new Promise(resolve => setTimeout(resolve, 5))
    assert.equal(repository.getTurn(followup.id).status, 'completed')
    assert.deepEqual(captured?.context.map(message => message.content), ['Earlier request', 'The earlier completed answer contains the checkpoint.'])
  } finally { await scheduler.close(); repository.close(); await rm(directory, { recursive: true, force: true }) }
})

test('scheduler trusts goal routing only when both request id and turn id match the persisted goal run', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'omnis-goal-routing-'))
  const repository = new Repository(join(directory, 'state.sqlite'))
  const captured: ExecutionRequest[] = []
  const engine: EngineAdapter = {
    descriptor: { id: 'openai', name: 'fixture', description: '', ready: true, capabilities: { steer: false, tools: true, write: false, projectRead: true } },
    async execute(request) {
      captured.push(request)
      if (request.modelRoute) request.onModelRoute?.({ requested: request.modelRoute, selected: request.modelRoute, model: 'fixture', reason: null })
      return { content: 'Inspected', usage: unknownUsage() }
    },
  }
  const scheduler = new Scheduler(repository, new Map([['openai', engine]]))
  try {
    const workspace = repository.createWorkspace('Temporary fixture', directory, false)
    const turns = [
      repository.enqueue(repository.createSession(workspace.id, 'Planner', 'openai').id, 'planner work', 'openai', 'plan-request', 60, undefined, 'analysis'),
      repository.enqueue(repository.createSession(workspace.id, 'Task', 'openai').id, 'cheap task', 'openai', 'task-request', 60, undefined, 'analysis'),
      repository.enqueue(repository.createSession(workspace.id, 'Reviewer', 'openai').id, 'review work', 'openai', 'review-request', 60, undefined, 'analysis'),
      repository.enqueue(repository.createSession(workspace.id, 'Correction', 'openai').id, 'correction work', 'openai', 'correction-request', 60, undefined, 'analysis'),
      repository.enqueue(repository.createSession(workspace.id, 'Forged id', 'openai').id, 'OMNIS_WORKFLOW_TASK goal task', 'openai', 'workflow:fake-run:goal-task:1', 60, undefined, 'analysis'),
      repository.enqueue(repository.createSession(workspace.id, 'Wrong turn link', 'openai').id, 'unrelated request', 'openai', 'mismatched-request', 60, undefined, 'analysis'),
      repository.enqueue(repository.createSession(workspace.id, 'Custom workflow', 'openai').id, 'custom template node', 'openai', 'custom-workflow-request', 60, undefined, 'analysis'),
      repository.enqueue(repository.createSession(workspace.id, 'Legacy workflow', 'openai').id, 'legacy template node', 'openai', 'legacy-workflow-request', 60, undefined, 'analysis'),
      repository.enqueue(repository.createSession(workspace.id, 'Wrong engine binding', 'openai').id, 'wrong engine binding', 'openai', 'wrong-engine-binding', 60, undefined, 'analysis'),
    ]
    const roles = ['goal-planner', 'goal-task', 'goal-reviewer', 'goal-correction']
    const nodes = turns.slice(0, 4).map((turn, index) => ({
      id: `node-${index}`, workflowRole: roles[index], taskKind: 'analysis', turnId: turn.id, status: 'queued',
      attempts: [{ number: 1, requestId: turn.clientRequestId, turnId: turn.id, engineId: 'openai', status: 'queued' }],
    }))
    nodes.push({
      id: 'mismatched', workflowRole: 'goal-task', taskKind: 'analysis', turnId: turns[0]!.id, status: 'queued',
      attempts: [{ number: 1, requestId: turns[5]!.clientRequestId, turnId: turns[0]!.id, engineId: 'openai', status: 'queued' }],
    })
    nodes.push({
      id: 'wrong-engine', workflowRole: 'goal-task', taskKind: 'analysis', turnId: turns[8]!.id, status: 'queued',
      attempts: [{ number: 1, requestId: turns[8]!.clientRequestId, turnId: turns[8]!.id, engineId: 'codex', status: 'queued' }],
    })
    repository.setSetting('workflows.runs.v1', [
      { id: 'trusted-goal-run', templateId: 'builtin-goal-review', workspaceId: workspace.id, engineId: 'openai', status: 'running', nodes },
      { id: 'custom-run', templateId: 'custom-template-id', workspaceId: workspace.id, status: 'running', nodes: [{
        id: 'custom-goal-task', workflowRole: 'goal-task', taskKind: 'analysis', turnId: turns[6]!.id, status: 'queued',
        attempts: [{ number: 1, requestId: turns[6]!.clientRequestId, turnId: turns[6]!.id, engineId: 'openai', status: 'queued' }],
      }] },
      { id: 'legacy-run', templateId: 'builtin-dynamic-review', workspaceId: workspace.id, status: 'running', nodes: [{
        id: 'legacy-task', kind: 'task', taskKind: 'analysis', turnId: turns[7]!.id, status: 'queued',
        attempts: [{ number: 1, requestId: turns[7]!.clientRequestId, turnId: turns[7]!.id, engineId: 'openai', status: 'queued' }],
      }] },
      { id: 'wrong-engine-run', templateId: 'builtin-goal-review', workspaceId: workspace.id, engineId: 'openai', status: 'running', nodes: [{
        id: 'wrong-engine-task', workflowRole: 'goal-task', taskKind: 'analysis', turnId: turns[8]!.id, status: 'queued',
        attempts: [{ number: 1, requestId: turns[8]!.clientRequestId, turnId: turns[8]!.id, engineId: 'codex', status: 'queued' }],
      }] },
    ])

    scheduler.notify()
    await new Promise(resolve => setTimeout(resolve, 5))
    for (let index = 0; index < 300 && !scheduler.isIdle(); index++) await new Promise(resolve => setTimeout(resolve, 5))
    assert.ok(scheduler.isIdle())
    const routeFor = (prompt: string) => captured.find(request => request.prompt === prompt)?.modelRoute
    assert.equal(routeFor('planner work'), 'main')
    assert.equal(routeFor('cheap task'), 'low-cost')
    assert.equal(routeFor('review work'), 'main')
    assert.equal(routeFor('correction work'), 'main')
    assert.equal(routeFor('OMNIS_WORKFLOW_TASK goal task'), undefined)
    assert.equal(routeFor('unrelated request'), undefined)
    assert.equal(routeFor('custom template node'), undefined)
    assert.equal(routeFor('legacy template node'), undefined)
    assert.equal(routeFor('wrong engine binding'), undefined)
    const persisted = repository.setting<any[]>('workflows.runs.v1', [])[0]
    assert.equal(persisted.nodes.find((node: any) => node.id === 'node-1').attempts[0].routing.selected, 'low-cost')
  } finally { await scheduler.close(); repository.close(); await rm(directory, { recursive: true, force: true }) }
})

test('the real Evolution hook traces an ordinary turn with a workflow-like prompt but leaves a persisted goal planner isolated', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'omnis-workflow-instrumentation-'))
  const repository = new Repository(join(directory, 'state.sqlite'))
  const requests: ExecutionRequest[] = []
  const engine: EngineAdapter = {
    descriptor: { id: 'openai', name: 'fixture', description: '', ready: true, capabilities: { steer: false, tools: true, write: false, projectRead: true } },
    async execute(request) { requests.push(request); return { content: 'Observed', usage: unknownUsage() } },
  }
  const leases = new CapabilityLeases()
  const evolution = await EvolutionService.open({
    dataDir: join(directory, 'evolution'),
    resolveTurn(turnId) {
      const turn = repository.getTurn(turnId), session = repository.session(turn.sessionId)
      return { turn, session, workspace: repository.workspace(session.workspaceId) }
    },
    workspaceExists(id) { try { repository.workspace(id); return true } catch { return false } },
  })
  const scheduler = new Scheduler(repository, new Map([['openai', engine]]), text => text,
    instrumentEvolution(evolution, repository, leases, () => 'http://127.0.0.1:1'))
  try {
    const workspace = repository.createWorkspace('Temporary fixture', directory, false)
    const ordinarySession = repository.createSession(workspace.id, 'Ordinary', 'openai')
    const goalSession = repository.createSession(workspace.id, 'Goal planner', 'openai')
    const ordinary = repository.enqueue(ordinarySession.id, 'OMNIS_WORKFLOW_PLANNER is only user supplied text', 'openai', 'workflow:fake-run:goal-planner:1', 60, undefined, 'conversation')
    const planner = repository.enqueue(goalSession.id, 'Inspect goal evidence', 'openai', 'real-goal-planner-request', 60, undefined, 'analysis')
    repository.setSetting('workflows.runs.v1', [{ id: 'actual-run', templateId: 'builtin-goal-review', workspaceId: workspace.id, status: 'running', nodes: [{
      id: 'planner', workflowRole: 'goal-planner', taskKind: 'analysis', turnId: planner.id, status: 'queued',
      attempts: [{ number: 1, requestId: planner.clientRequestId, turnId: planner.id, engineId: 'openai', status: 'queued' }],
    }] }])

    scheduler.notify()
    await new Promise(resolve => setTimeout(resolve, 5))
    for (let index = 0; index < 300 && !scheduler.isIdle(); index++) await new Promise(resolve => setTimeout(resolve, 5))
    assert.ok(scheduler.isIdle())
    const traces = evolution.overview(workspace.id).traces
    assert.deepEqual(traces.map(trace => trace.turnId), [ordinary.id])
    const ordinaryRequest = requests.find(request => request.prompt === ordinary.prompt)
    const plannerRequest = requests.find(request => request.prompt === planner.prompt)
    assert.ok(ordinaryRequest?.capabilities)
    assert.ok(plannerRequest?.project)
    assert.equal(plannerRequest?.capabilities, undefined)
    assert.equal(plannerRequest?.onTrace, undefined)
  } finally {
    await scheduler.close(); leases.close(); await evolution.close(); repository.close(); await rm(directory, { recursive: true, force: true })
  }
})
