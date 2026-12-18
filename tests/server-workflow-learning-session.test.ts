import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Repository } from '../src/server/repository.js'
import { WorkflowLearningService, handleWorkflowLearningRoute } from '../src/server/workflow-learning.js'
import { WorkflowService } from '../src/server/workflows.js'
import { EvolutionService } from '../src/server/evolution/service.js'
import { MemoryKnowledge } from '../src/server/memory-knowledge.js'
import { memoryEvidenceSourceId } from '../src/server/memory-source-id.js'
import type { EngineAdapter } from '../src/server/engines.js'
import type { WorkflowRun } from '../src/shared/workflows.js'
import type { TaskKind, Turn } from '../src/shared/types.js'

const at = '2026-12-17T00:00:00.000Z'
async function fixture(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'omnis-method-learning-'))
  const db = new Repository(join(directory, 'state.sqlite'))
  t.after(() => { db.close(); return rm(directory, { recursive: true, force: true }) })
  const workspace = db.createWorkspace('learning', directory, false)
  const session = db.createSession(workspace.id, 'weekly report', 'local')
  return { db, workspace, session }
}
function finish(db: Repository, sessionId: string, requestId: string, content: string, failure?: string, taskKind?: TaskKind, localAction?: Turn['localAction']) {
  const turn = db.enqueue(sessionId, '按工单编号去重后统计本周记录', 'local', requestId, undefined, undefined, taskKind, false, undefined, undefined, false, undefined, undefined, undefined, undefined, localAction)
  assert.equal(db.claimNext()?.id, turn.id)
  return db.finish(turn.id, failure ? 'failed' : 'completed', content, undefined, failure ?? null)
}
function workflow(workspaceId: string, id: string, root: string): WorkflowRun & { originalTaskId: string } {
  return {
    id, originalTaskId: root, workspaceId, templateId: 'weekly', templateName: 'weekly', title: '统计本周工单', goal: '按工单编号去重后统计本周记录', engineId: 'local', status: 'completed',
    nodes: ['read', 'count'].map(nodeId => ({ id: nodeId, kind: 'task', title: '统计本周工单', prompt: '先按工单编号去重再按状态计数', taskKind: 'analysis', dependsOn: [], status: 'completed',
      attempts: [{ number: 1, requestId: `${id}-${nodeId}`, sessionId: `${id}-session`, turnId: `${id}-${nodeId}-turn`, engineId: 'local', status: 'completed', startedAt: at, completedAt: at, error: null, result: '工单编号去重后共有3条记录' }],
      sessionId: `${id}-session`, turnId: `${id}-${nodeId}-turn`, result: '工单编号去重后共有3条记录', error: null, completedAt: at })),
    createdAt: at, startedAt: at, completedAt: at, error: null, schemaVersion: 1,
  }
}

test('remembering one finished conversation creates a local recipe candidate and preserves actual source on restart', async t => {
  const { db, workspace, session } = await fixture(t)
  const turn = finish(db, session.id, 'remember-one', '1. 按工单编号去重。\n2. 按状态分别计数。\n3. 与原始记录总数核对。')
  const workshop = { create: async () => { throw new Error('discovery must not create or generate a tool') } }
  const service = new WorkflowLearningService(db, workshop)
  const response = await handleWorkflowLearningRoute(service, { method: 'POST', path: '/api/workflow-learning/remember', body: { workspaceId: workspace.id, sessionId: session.id } })
  assert.equal(response?.status, 200)
  const result = service.overview(workspace.id)
  assert.equal(result.drafts.length, 1)
  assert.equal(result.sources[0]?.origin, 'session')
  assert.equal(result.sources[0]?.originalTaskId, turn.id)
  assert.equal(result.drafts[0]?.independentTaskCount, 1)
  assert.equal(result.sources[0]?.reviewApproved, false)
  assert.match(result.drafts[0]!.skillMarkdown, /按工单编号去重/)
  assert.equal(service.rememberSession({ workspaceId: workspace.id, sessionId: session.id, turnId: turn.id }).sourceCount, 1)
  assert.equal(new WorkflowLearningService(db, workshop).overview(workspace.id).drafts.length, 1)
})

test('parallel steps and repeated workflow attempts count one original task and same task sources merge', async t => {
  const { db, workspace, session } = await fixture(t)
  const turn = finish(db, session.id, 'same-root', '1. 按工单编号去重。\n2. 统计状态。')
  db.saveWorkflowRun(workflow(workspace.id, 'first-run', turn.id))
  db.saveWorkflowRun(workflow(workspace.id, 'recovered-run', turn.id))
  const service = new WorkflowLearningService(db, { create: async () => ({ id: 'unused' }) })
  service.rememberSession({ workspaceId: workspace.id, sessionId: session.id, turnId: turn.id })
  let overview = service.discover(workspace.id)
  assert.equal(overview.gaps.length, 1)
  assert.equal(overview.drafts.length, 1)
  assert.equal(overview.gaps[0]?.independentTaskCount, 1)
  assert.equal(overview.gaps[0]?.reuseEvidence.some(item => item.kind === 'repeated-success'), false)
  db.saveWorkflowRun(workflow(workspace.id, 'second-task', 'independent-task-2'))
  overview = service.discover(workspace.id)
  assert.equal(overview.gaps[0]?.independentTaskCount, 2)
  assert.equal(overview.gaps[0]?.reuseEvidence.find(item => item.kind === 'repeated-success')?.count, 2)
})

test('corrections remain counterexamples and cannot manufacture independently verified success', async t => {
  const { db, workspace, session } = await fixture(t)
  const turn = finish(db, session.id, 'bad-method', '直接按记录条数统计，得到5条。')
  const service = new WorkflowLearningService(db, { create: async () => ({ id: 'unused' }) })
  const result = service.rememberSession({ workspaceId: workspace.id, sessionId: session.id, turnId: turn.id, correction: '同一工单可能重复出现，先按工单编号去重，正确结果为3条。' })
  assert.equal(result.sources[0]?.kind, 'failure')
  assert.equal(result.sources[0]?.counterexample, true)
  assert.equal(result.sources[0]?.reviewApproved, false)
  assert.equal(result.drafts[0]?.successSourceIds.length, 0)
  assert.equal(result.drafts[0]?.effectivenessEvidence?.length, 0)
  assert.match(result.drafts[0]!.skillMarkdown, /正确结果为3条/)
  assert.match(result.drafts[0]!.skillMarkdown, /反例/)
  service.captureTurn(turn.id)
  assert.equal(service.rememberSession({ workspaceId: workspace.id, sessionId: session.id, turnId: turn.id }).sources[0]?.kind, 'failure', 'a repeated capture must preserve the user correction')
})

test('memory representations of the same task merge with the conversation and retain all observed facts', async t => {
  const { db, workspace, session } = await fixture(t)
  const turn = finish(db, session.id, 'memory-source', '1. 按工单编号去重。\n2. 按状态计数。')
  const memories = [
    { workspaceId: workspace.id, sessionId: session.id, memoryId: 'memory-1', sourceMessageId: 'message-1', originTaskId: turn.id, sourceTurnId: turn.id, layer: 'decision', text: '按工单编号去重后统计本周记录。' },
    { workspaceId: workspace.id, sessionId: session.id, memoryId: 'memory-1', sourceMessageId: 'message-1', originTaskId: turn.id, sourceTurnId: turn.id, layer: 'decision', text: '缺少编号时必须停止合并并保留原始记录。' },
  ]
  const service = new WorkflowLearningService(db, { create: async () => ({ id: 'unused' }) }, undefined, undefined, { memoryEvidence: () => memories })
  const result = service.rememberSession({ workspaceId: workspace.id, sessionId: session.id, turnId: turn.id })
  assert.equal(result.sources.length, 3)
  assert.equal(result.drafts.length, 1)
  assert.equal(result.gaps[0]?.independentTaskCount, 1)
  assert.equal(result.gaps[0]?.reuseEvidence.some(item => item.kind === 'repeated-success'), false)
  assert.match(result.drafts[0]!.skillMarkdown, /缺少编号时必须停止合并/)
})

test('unlinked memories in a single conversation are not evidence of the same original task', async t => {
  const { db, workspace, session } = await fixture(t)
  const memories = ['周报先核对项目进度', '发布前检查服务配置'].map((text, i) => ({
    workspaceId: workspace.id, sessionId: session.id, memoryId: 'manual-' + i, sourceMessageId: null, layer: 'decision', text,
  }))
  const invalidated: string[] = []
  const service = new WorkflowLearningService(db, { create: async () => ({ id: 'unused' }), invalidateSources: (_id, ids) => invalidated.push(...ids) }, undefined, undefined, { memoryEvidence: () => memories })
  const firstId = memoryEvidenceSourceId(memories[0]!), otherId = memoryEvidenceSourceId(memories[1]!)
  const result = service.withdrawSource(workspace.id, firstId, '不再复用周报做法')
  assert.deepEqual(invalidated, [firstId])
  assert.equal(result.sources.find(source => source.id === otherId)?.withdrawnAt, undefined)
  assert.equal(result.independentTaskCount, 0)
  assert.equal(result.activeSourceCount, 1)
})

test('same titles with different input definitions do not merge into one interchangeable method', async t => {
  const { db, workspace } = await fixture(t)
  const one = workflow(workspace.id, 'unique-count', 'task-unique')
  const two = workflow(workspace.id, 'row-count', 'task-row')
  two.goal = '直接统计记录行数，包括重复工单'
  db.saveWorkflowRun(one); db.saveWorkflowRun(two)
  const result = new WorkflowLearningService(db, { create: async () => ({ id: 'unused' }) }).discover(workspace.id)
  assert.equal(result.gaps.length, 2)
  assert.deepEqual(result.gaps.map(item => item.independentTaskCount), [1, 1])
})

test('new valid task evidence can create a fresh candidate after a saved recipe source is withdrawn', async t => {
  const { db, workspace, session } = await fixture(t)
  const first = finish(db, session.id, 'old-source', '1. 按工单编号去重。\n2. 按状态计数。')
  const service = new WorkflowLearningService(db, { create: async () => ({ id: 'old-recipe' }), invalidateSources: () => ({ invalidatedIds: ['old-recipe'] }) })
  const result = service.rememberSession({ workspaceId: workspace.id, sessionId: session.id, turnId: first.id })
  const validated = service.validateDraft(workspace.id, result.drafts[0]!.id)
  await service.reviewDraft({ workspaceId: workspace.id, draftId: validated.id, verdict: 'accepted', approved: true, sourceFingerprint: validated.sourceFingerprint })
  service.withdrawSource(workspace.id, result.sources[0]!.id, '不再允许使用第一次任务')
  const second = finish(db, session.id, 'new-source', '1. 按工单编号去重。\n2. 按状态计数。\n3. 核对重复项。')
  const next = service.rememberSession({ workspaceId: workspace.id, sessionId: session.id, turnId: second.id })
  const candidate = next.drafts.find(item => item.reviewState === 'pending')
  assert.ok(candidate)
  assert.notEqual(candidate.id, validated.id)
  assert.equal(candidate.sourceIds.length, 1)
  assert.equal(next.drafts.find(item => item.id === validated.id)?.stale, true)
})

test('withdrawing a source invalidates saved dependencies and prevents re-extraction after restart', async t => {
  const { db, workspace, session } = await fixture(t)
  const turn = finish(db, session.id, 'withdraw', '1. 按工单编号去重。\n2. 统计状态。')
  const invalidated: unknown[] = []
  const workshop = { create: async () => ({ id: 'saved-recipe' }), invalidateSources: (workspaceId: string, sourceIds: string[], reason: string) => { invalidated.push({ workspaceId, sourceIds, reason }) } }
  const service = new WorkflowLearningService(db, workshop)
  const result = service.rememberSession({ workspaceId: workspace.id, sessionId: session.id, turnId: turn.id })
  const draft = service.validateDraft(workspace.id, result.drafts[0]!.id)
  await service.reviewDraft({ workspaceId: workspace.id, draftId: draft.id, verdict: 'accepted', approved: true, sourceFingerprint: draft.sourceFingerprint })
  const sourceId = result.sources[0]!.id
  const response = await handleWorkflowLearningRoute(service, { method: 'POST', path: `/api/workflow-learning/sources/${sourceId}/withdraw`, body: { workspaceId: workspace.id, reason: '用户撤回该次会话作为方法来源的授权' } })
  assert.equal(response?.status, 200)
  assert.equal(service.overview(workspace.id).drafts[0]?.stale, true)
  assert.ok(service.overview(workspace.id).sources[0]?.withdrawnAt)
  assert.equal(invalidated.length, 1)
  const reopened = new WorkflowLearningService(db, workshop)
  assert.throws(() => reopened.rememberSession({ workspaceId: workspace.id, sessionId: session.id, turnId: turn.id }), /withdrawn|撤回/i)
  assert.equal(reopened.discover(workspace.id).gaps.length, 0)
})

test('passive observation ignores a normal answer but retains explicit steps and genuine failures without model work', async t => {
  const { db, workspace, session } = await fixture(t)
  const service = new WorkflowLearningService(db, { create: async () => { throw new Error('unexpected generation') } })
  const ordinary = finish(db, session.id, 'ordinary', '你好，很高兴见到你。')
  assert.equal(service.captureTurn(ordinary.id), null)
  const structured = finish(db, session.id, 'structured', '1. 按工单编号去重。\n2. 按状态计数。')
  assert.equal(service.captureTurn(structured.id)?.drafts.length, 1)
  const failed = finish(db, session.id, 'failed', '', 'CSV缺少工单编号列，不能安全去重')
  const result = service.captureTurn(failed.id)!
  assert.equal(result.sources.find(item => item.originalTaskId === failed.id)?.counterexample, true)
})

test('remember endpoint rejects unrelated, unfinished and forged approval sources', async t => {
  const { db, workspace, session } = await fixture(t)
  const other = db.createWorkspace('other', join(tmpdir(), 'other'), false)
  const turn = db.enqueue(session.id, '等待执行', 'local', 'queued-source')
  const service = new WorkflowLearningService(db, { create: async () => ({ id: 'unused' }) })
  assert.throws(() => service.rememberSession({ workspaceId: workspace.id, sessionId: session.id, turnId: turn.id }), /finished|terminal|结束/i)
  assert.throws(() => service.rememberSession({ workspaceId: other.id, sessionId: session.id, turnId: turn.id }), /workspace|工作区/i)
  await assert.rejects(() => handleWorkflowLearningRoute(service, { method: 'POST', path: '/api/workflow-learning/remember', body: { workspaceId: workspace.id, sessionId: session.id, turnId: turn.id, reviewApproved: true } }), /supported fields/i)
})

test('remembering the preceding reply skips completed local commands and diagnostic turns', async t => {
  const { db, workspace, session } = await fixture(t)
  const actual = finish(db, session.id, 'actual-method', '1. 按工单编号去重。\n2. 按状态计数。')
  finish(db, session.id, 'memory-feedback', '已保存记忆。', undefined, 'conversation', 'memory')
  finish(db, session.id, 'method-feedback', '已记录这次做法。', undefined, 'conversation', 'method')
  finish(db, session.id, 'engine-diagnostic', '1. 引擎版本已检测。\n2. CLI 路径可用。', undefined, 'diagnostic')
  const service = new WorkflowLearningService(db, { create: async () => ({ id: 'unused' }) })
  const result = service.rememberSession({ workspaceId: workspace.id, sessionId: session.id })
  assert.deepEqual(result.sources.map(source => source.nodeId), [actual.id])
})

test('automatic capture ignores local command feedback and diagnostic errors', async t => {
  const { db, workspace, session } = await fixture(t)
  const service = new WorkflowLearningService(db, { create: async () => ({ id: 'unused' }) })
  const command = finish(db, session.id, 'local-failure', '', 'No previous method was available', 'conversation', 'method')
  const diagnostic = finish(db, session.id, 'diagnostic-failure', '', 'CLI was not installed', 'diagnostic')
  assert.equal(service.captureTurn(command.id), null)
  assert.equal(service.captureTurn(diagnostic.id), null)
  assert.equal(service.overview(workspace.id).sourceCount, 0)
  assert.throws(() => service.rememberSession({ workspaceId: workspace.id, sessionId: session.id }), error => error instanceof Error && 'status' in error && error.status === 409)
})

test('a retried remember command remains bound to its original source across restart', async t => {
  const { db, workspace, session } = await fixture(t)
  const first = finish(db, session.id, 'first-experience', '1. 按工单编号去重。\n2. 按状态计数。')
  const workshop = { create: async () => ({ id: 'unused' }) }
  const service = new WorkflowLearningService(db, workshop)
  service.rememberSession({ workspaceId: workspace.id, sessionId: session.id, requestId: 'remember-command' })
  const second = finish(db, session.id, 'later-experience', '1. 先验证编号列。\n2. 再计算独立工单总数。')
  const reopened = new WorkflowLearningService(db, workshop)
  const repeated = reopened.rememberSession({ workspaceId: workspace.id, sessionId: session.id, requestId: 'remember-command' })
  assert.deepEqual(repeated.sources.map(source => source.nodeId), [first.id])
  assert.throws(() => reopened.rememberSession({ workspaceId: workspace.id, sessionId: session.id, turnId: second.id, requestId: 'remember-command' }), /request|source|bound/i)
  assert.equal(reopened.rememberSession({ workspaceId: workspace.id, sessionId: session.id, requestId: 'new-command' }).sourceCount, 2)
})

test('adding independent evidence preserves the saved recipe and its still valid source IDs', async t => {
  const { db, workspace, session } = await fixture(t)
  const invalidated: string[][] = []
  const service = new WorkflowLearningService(db, { create: async () => ({ id: 'saved-method' }), invalidateSources: (_workspaceId, sourceIds) => invalidated.push(sourceIds) })
  finish(db, session.id, 'first-valid-task', '1. 按工单编号去重。\n2. 按状态计数。')
  const result = service.rememberSession({ workspaceId: workspace.id, sessionId: session.id })
  const draft = service.validateDraft(workspace.id, result.drafts[0]!.id)
  await service.reviewDraft({ workspaceId: workspace.id, draftId: draft.id, verdict: 'accepted', sourceFingerprint: draft.sourceFingerprint, approved: true })
  finish(db, session.id, 'independent-valid-task', '1. 按工单编号去重。\n2. 按状态计数。')
  const next = service.rememberSession({ workspaceId: workspace.id, sessionId: session.id })
  assert.equal(next.drafts.find(item => item.id === draft.id)?.stale, false)
  assert.deepEqual(invalidated, [])
  assert.equal((await service.reviewDraft({ workspaceId: workspace.id, draftId: draft.id, verdict: 'accepted', sourceFingerprint: draft.sourceFingerprint, approved: true })).capabilityId, 'saved-method')
  assert.equal(next.drafts.find(item => item.reviewState === 'pending')?.independentTaskCount, 2)
})

test('a correction versions the source and removes every representation of that task from success instructions', async t => {
  const { db, workspace, session } = await fixture(t)
  const turn = finish(db, session.id, 'corrected-task', '1. 重复行直接计入总数。\n2. 输出5条。')
  const value = workflow(workspace.id, 'same-corrected-task', turn.id)
  for (const node of value.nodes) {
    node.result = '1. 重复行直接计入总数。\n2. 输出5条。'
    node.attempts[0]!.result = node.result
  }
  db.saveWorkflowRun(value)
  const invalidated: string[][] = []
  const service = new WorkflowLearningService(db, { create: async () => ({ id: 'saved-wrong-method' }), invalidateSources: (_workspaceId, sourceIds) => invalidated.push(sourceIds) })
  const first = service.rememberSession({ workspaceId: workspace.id, sessionId: session.id, turnId: turn.id })
  const draft = service.validateDraft(workspace.id, first.drafts[0]!.id)
  await service.reviewDraft({ workspaceId: workspace.id, draftId: draft.id, verdict: 'accepted', sourceFingerprint: draft.sourceFingerprint, approved: true })
  const oldSourceId = first.sources.find(source => source.origin === 'session')!.id
  const next = service.rememberSession({ workspaceId: workspace.id, sessionId: session.id, turnId: turn.id, correction: '必须按工单编号去重，正确结果为3条。' })
  const correctedSource = next.sources.find(source => source.origin === 'session')!
  assert.notEqual(correctedSource.id, oldSourceId)
  assert.equal(next.gaps[0]?.successSourceIds.length, 0)
  const candidate = next.drafts.find(item => item.reviewState === 'pending')!
  assert.doesNotMatch(candidate.skillMarkdown, /- 重复行直接计入总数/)
  assert.match(candidate.skillMarkdown, /正确结果为3条/)
  assert.ok(invalidated.flat().includes(oldSourceId))
  assert.equal(invalidated.flat().includes(correctedSource.id), false)
})

test('workspace labels cannot disguise memory evidence from an unrelated source session', async t => {
  const { db, workspace } = await fixture(t)
  const other = db.createWorkspace('other', join(tmpdir(), 'other-project'), false)
  const unrelated = db.createSession(other.id, 'private task', 'local')
  const turn = finish(db, unrelated.id, 'foreign-task', '1. 外部项目机密步骤。\n2. 外部项目数据。')
  const service = new WorkflowLearningService(db, { create: async () => ({ id: 'unused' }) }, undefined, undefined, { memoryEvidence: () => [{ workspaceId: workspace.id, sessionId: unrelated.id, memoryId: 'foreign-memory', sourceMessageId: null, sourceTurnId: turn.id, originTaskId: turn.id, layer: 'decision', text: '外部项目机密步骤。' }] })
  const result = service.discover(workspace.id)
  assert.equal(result.sourceCount, 0)
  assert.equal(result.drafts.length, 0)
})

test('session, workflow and memory method metadata is redacted before it is persisted or exposed', async t => {
  const { db, workspace, session } = await fixture(t)
  const turn = finish(db, session.id, 'private-metadata', '1. 检查输入。\n2. 输出结果。')
  const secret = 'learning-private-marker'
  const run = { ...workflow(workspace.id, 'private-workflow-metadata', turn.id), title: secret, goal: secret }
  for (const node of run.nodes) { node.result = `1. ${secret}\n2. 输出结果。`; node.attempts[0]!.result = node.result }
  db.saveWorkflowRun(run)
  const service = new WorkflowLearningService(db, { create: async () => ({ id: 'unused' }) }, undefined, value => value.replaceAll(secret, '[redacted]'), { memoryEvidence: () => [{ workspaceId: workspace.id, sessionId: session.id, memoryId: 'private-memory', sourceMessageId: null, sourceTurnId: turn.id, originTaskId: turn.id, layer: 'decision', text: secret }] })
  const result = service.rememberSession({ workspaceId: workspace.id, sessionId: session.id, turnId: turn.id, title: secret, intent: secret, inputs: secret, outputs: secret, permissions: secret })
  assert.doesNotMatch(JSON.stringify(result), /learning-private-marker/)
  assert.doesNotMatch(JSON.stringify(db.setting('workflowLearning.v1', null)), /learning-private-marker/)
  assert.equal(result.sources[0]?.methodContext?.inputs, '[redacted]')
})

test('actual workflow child turns and their memory facts remain one original task when automatically captured', async t => {
  const { db, workspace } = await fixture(t)
  const engine: EngineAdapter = { descriptor: { id: 'fixture', name: 'Fixture', ready: true, description: '', capabilities: { steer: false, tools: false, write: false, projectRead: true, streamOutput: false } }, async execute() { throw new Error('this test must not execute an engine') } }
  const workflows = new WorkflowService(db, { notify() {}, async cancel(id) { return db.cancel(id) } }, new Map([['fixture', engine]]), undefined, { pollIntervalMs: 60_000 })
  try {
    workflows.start()
    const run = workflows.createRun({ workspaceId: workspace.id, engineId: 'fixture', title: '统计工单', goal: '按编号去重并复核统计', template: { name: '两个同源步骤', description: '', nodes: ['deduplicate', 'count'].map(id => ({ id, kind: 'task', title: id, prompt: '按编号去重并复核统计', taskKind: 'analysis', dependsOn: [] })) } })
    workflows.tick()
    const childTurns: Turn[] = []
    const memories: { workspaceId: string; sessionId: string; memoryId: string; sourceMessageId: string | null; sourceTurnId: string; originTaskId: string; layer: string; text: string }[] = []
    const learning = new WorkflowLearningService(db, { create: async () => { throw new Error('discovery must not create a recipe') } }, undefined, undefined, { memoryEvidence: () => memories })
    for (const node of workflows.getRun(run.id).nodes) {
      const turn = db.claimNext()!
      assert.equal(turn.id, node.turnId)
      const finished = db.finish(turn.id, 'completed', '1. 按编号去重。\n2. 与原始记录交叉核对。')
      childTurns.push(finished)
      memories.push({ workspaceId: workspace.id, sessionId: finished.sessionId, memoryId: `memory-${node.id}`, sourceMessageId: null, sourceTurnId: finished.id, originTaskId: finished.id, layer: 'decision', text: '按编号去重并复核统计。' })
      learning.captureTurn(finished.id)
    }
    workflows.tick()
    assert.equal(workflows.getRun(run.id).status, 'completed')
    const result = learning.discover(workspace.id)
    assert.equal(result.independentTaskCount, 1)
    assert.equal(result.gaps.length, 1)
    assert.ok(result.sources.some(source => source.origin === 'session'))
    assert.ok(result.sources.some(source => source.origin === 'memory'))
    assert.deepEqual([...new Set(result.sources.map(source => source.originalTaskId))], [run.id])
    assert.equal(result.gaps[0]?.reuseEvidence.some(item => item.kind === 'repeated-success'), false)
    learning.withdrawSource(workspace.id, result.sources.find(source => source.origin === 'session')!.id, '撤回整个原任务作为学习证据')
    const reopened = new WorkflowLearningService(db, { create: async () => ({ id: 'unused' }) }, undefined, undefined, { memoryEvidence: () => memories })
    assert.equal(reopened.overview(workspace.id).activeSourceCount, 0)
    for (const turn of childTurns) assert.equal(reopened.captureTurn(turn.id), null)
  } finally {
    await workflows.close()
  }
})

test('withdrawing a pending memory source invalidates memory recipes and same-task recipes only', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'omnis-learning-cross-entry-withdrawal-'))
  const db = new Repository(join(directory, 'state.sqlite'))
  const workspace = db.createWorkspace('learning', directory, false)
  const foreignWorkspace = db.createWorkspace('foreign', join(directory, 'foreign'), false)
  const sessionA = db.createSession(workspace.id, 'workflow child A', 'local')
  const sessionB = db.createSession(workspace.id, 'workflow child B', 'local')
  const unrelatedSession = db.createSession(workspace.id, 'unrelated task', 'local')
  const turnA = finish(db, sessionA.id, 'shared-child-a', '1. Read the ledger.\n2. Deduplicate ticket identifiers.')
  const turnB = finish(db, sessionB.id, 'shared-child-b', '1. Read the ledger.\n2. Deduplicate ticket identifiers.')
  const unrelatedTurn = finish(db, unrelatedSession.id, 'unrelated-child', '1. Read the ledger.\n2. Deduplicate ticket identifiers.')
  let workshop = await EvolutionService.open({
    dataDir: join(directory, 'workshop'),
    workspaceExists: id => db.workspaces().some(item => item.id === id),
    resolveTurn: id => { const turn = db.getTurn(id), session = db.session(turn.sessionId); return { turn, session, workspace: db.workspace(session.workspaceId) } },
  })
  t.after(async () => { await workshop.close(); db.close(); await rm(directory, { recursive: true, force: true }) })

  const run = workflow(workspace.id, 'shared-workflow-run', 'shared-original-task')
  for (const [index, turn] of [turnA, turnB].entries()) {
    const node = run.nodes[index]!, attempt = node.attempts[0]!
    Object.assign(node, { sessionId: turn.sessionId, turnId: turn.id })
    Object.assign(attempt, { sessionId: turn.sessionId, turnId: turn.id, requestId: turn.clientRequestId })
  }
  db.saveWorkflowRun(run)

  const knowledge = new MemoryKnowledge({ repository: db, createRecipe: draft => workshop.create(draft) })
  const memoryText = 'Use idempotent writes for local project documents.'
  const memoryA = db.createMemory(sessionA.id, 'Shared ledger rule A', memoryText, db.messages(sessionA.id).find(message => message.turnId === turnA.id && message.role === 'user')!.id)
  const memoryB = db.createMemory(sessionB.id, 'Shared ledger rule B', memoryText, db.messages(sessionB.id).find(message => message.turnId === turnB.id && message.role === 'user')!.id)
  for (const memory of [memoryA, memoryB]) knowledge.curate(memory.id, { workspaceId: workspace.id, layer: 'decision' })
  const candidate = knowledge.discover(workspace.id).candidates.find(item => item.reviewState === 'pending')!
  const savedMemoryRecipe = await knowledge.review(candidate.id, { workspaceId: workspace.id, verdict: 'accepted', approved: true, sourceFingerprint: candidate.sourceFingerprint! })
  const memoryRecipeId = savedMemoryRecipe.capabilityId!

  const learning = new WorkflowLearningService(db, workshop, undefined, undefined, { memoryEvidence: id => knowledge.evidence(id) })
  learning.rememberSession({ workspaceId: workspace.id, sessionId: sessionA.id, turnId: turnA.id })
  learning.rememberSession({ workspaceId: workspace.id, sessionId: sessionB.id, turnId: turnB.id })
  learning.rememberSession({ workspaceId: workspace.id, sessionId: unrelatedSession.id, turnId: unrelatedTurn.id })
  const pending = learning.discover(workspace.id)
  const target = pending.sources.find(source => source.origin === 'memory' && source.sourceMemoryId === memoryA.id)!
  const sameTaskSession = pending.sources.find(source => source.origin === 'session' && source.nodeId === turnA.id)!
  const sameTaskOtherSession = pending.sources.find(source => source.origin === 'session' && source.nodeId === turnB.id)!
  const unrelatedSource = pending.sources.find(source => source.origin === 'session' && source.nodeId === unrelatedTurn.id)!
  assert.equal(target.originalTaskId, 'shared-original-task', 'the memory route evidence must resolve to the same canonical workflow task')
  assert.equal(sameTaskSession.originalTaskId, target.originalTaskId)
  assert.equal(sameTaskOtherSession.originalTaskId, target.originalTaskId)
  assert.ok(pending.drafts.some(draft => draft.reviewState === 'pending'))

  const sameTaskRecipe = await workshop.create({ workspaceId: workspace.id, kind: 'skill', name: 'Same task session recipe', summary: '', skillMarkdown: '# Same task session recipe', sourceIds: [sameTaskSession.id] })
  const otherMemorySourceId = workshop.get(memoryRecipeId).sourceIds!.find(id => id !== target.id)!
  const sameTaskOtherMemoryRecipe = await workshop.create({ workspaceId: workspace.id, kind: 'skill', name: 'Same task other memory recipe', summary: '', skillMarkdown: '# Same task other memory recipe', sourceIds: [otherMemorySourceId] })
  const sameTaskOtherSessionRecipe = await workshop.create({ workspaceId: workspace.id, kind: 'skill', name: 'Same task other session recipe', summary: '', skillMarkdown: '# Same task other session recipe', sourceIds: [sameTaskOtherSession.id] })
  const unrelatedRecipe = await workshop.create({ workspaceId: workspace.id, kind: 'skill', name: 'Unrelated task recipe', summary: '', skillMarkdown: '# Unrelated task recipe', sourceIds: [unrelatedSource.id] })
  const foreignRecipe = await workshop.create({ workspaceId: foreignWorkspace.id, kind: 'skill', name: 'Foreign workspace recipe', summary: '', skillMarkdown: '# Foreign workspace recipe', sourceIds: [target.id] })

  const response = await handleWorkflowLearningRoute(learning, {
    method: 'POST', path: '/api/workflow-learning/sources/' + encodeURIComponent(target.id) + '/withdraw',
    body: { workspaceId: workspace.id, reason: 'Withdraw this original workflow task as learning evidence' },
  })
  assert.equal(response?.status, 200)
  assert.equal(workshop.get(memoryRecipeId).status, 'melted', 'the saved recipe from the memory knowledge entry must be invalidated')
  assert.equal(workshop.search(workspace.id, 'idempotent').some(item => item.id === memoryRecipeId), false)
  assert.equal(workshop.get(sameTaskRecipe.id).status, 'melted', 'other source representations of the same original task must be invalidated')
  assert.equal(workshop.get(sameTaskOtherMemoryRecipe.id).status, 'melted', 'every memory source from the same task must be invalidated')
  assert.equal(workshop.get(sameTaskOtherSessionRecipe.id).status, 'melted', 'every session source from the same task must be invalidated')
  assert.equal(workshop.get(unrelatedRecipe.id).status, 'active', 'a different task in the same workspace must remain active')
  assert.equal(workshop.get(foreignRecipe.id).status, 'active', 'a different workspace must remain untouched')
})

test('a failed source invalidation retries after restart and becomes idempotent', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'omnis-learning-withdrawal-retry-'))
  const db = new Repository(join(directory, 'state.sqlite'))
  const workspace = db.createWorkspace('learning', directory, false)
  const session = db.createSession(workspace.id, 'withdrawal retry', 'local')
  const turn = finish(db, session.id, 'withdrawal-retry-source', '1. Read the ledger.\n2. Deduplicate ticket identifiers.')
  const options = {
    dataDir: join(directory, 'workshop'), workspaceExists: (id: string) => id === workspace.id,
    resolveTurn: (id: string) => { const resolved = db.getTurn(id), sourceSession = db.session(resolved.sessionId); return { turn: resolved, session: sourceSession, workspace } },
  }
  let workshop = await EvolutionService.open(options)
  t.after(async () => { await workshop.close(); db.close(); await rm(directory, { recursive: true, force: true }) })
  const entry = { workspaceId: workspace.id, sessionId: session.id, memoryId: 'retry-memory', sourceMessageId: null, sourceTurnId: turn.id, originTaskId: turn.id, layer: 'decision', text: 'Use idempotent writes for local project documents.' }
  const sourceId = memoryEvidenceSourceId(entry)
  const recipe = await workshop.create({ workspaceId: workspace.id, kind: 'skill', name: 'Retry recipe', summary: '', skillMarkdown: '# Retry recipe', sourceIds: [sourceId] })
  let failNext = true
  const invalidationCalls: { workspaceId: string; sourceIds: string[]; reason: string }[] = []
  const port = {
    create: async () => ({ id: 'unused' }),
    invalidateSources: (workspaceId: string, sourceIds: string[], reason: string) => {
      invalidationCalls.push({ workspaceId, sourceIds, reason })
      if (failNext) { failNext = false; throw new Error('temporary workshop invalidation failure') }
      return workshop.invalidateSources(workspaceId, sourceIds, reason)
    },
  }
  const memories = [entry]
  const memoryEvidence = () => memories
  const learning = new WorkflowLearningService(db, port, undefined, undefined, { memoryEvidence })
  const source = learning.discover(workspace.id).sources.find(item => item.id === sourceId)!
  const withdraw = (reason: string) => handleWorkflowLearningRoute(learning, {
    method: 'POST', path: '/api/workflow-learning/sources/' + encodeURIComponent(source.id) + '/withdraw', body: { workspaceId: workspace.id, reason },
  })

  const withdrawalReason = `First withdrawal reason ${'x'.repeat(800)}`
  await assert.rejects(withdraw(withdrawalReason), /temporary workshop invalidation failure/)
  const persisted = db.setting<{ workspaces: { workspaceId: string; withdrawals: { sourceId: string; originalTaskId: string; reason: string; dependenciesInvalidatedFingerprint?: string }[] }[] }>('workflowLearning.v1', { workspaces: [] })
  const failedWithdrawal = persisted.workspaces.find(item => item.workspaceId === workspace.id)?.withdrawals[0]
  assert.equal(persisted.workspaces.find(item => item.workspaceId === workspace.id)?.withdrawals.length, 1)
  assert.equal(failedWithdrawal?.reason, withdrawalReason, "the user's explanation must remain durable")
  assert.equal(failedWithdrawal?.dependenciesInvalidatedFingerprint, undefined, 'a failed cross-database write must stay pending')
  assert.ok(invalidationCalls[0]!.reason.length < 500, 'the workshop invalidation reason must stay within its input limit')
  assert.notEqual(invalidationCalls[0]!.reason, withdrawalReason, 'the workshop receives a fixed bounded invalidation reason')
  assert.equal(workshop.get(recipe.id).status, 'active', 'a failed invalidation must remain retryable')

  await workshop.close()
  workshop = await EvolutionService.open(options)
  const reopened = new WorkflowLearningService(db, port, undefined, undefined, { memoryEvidence })
  assert.equal(workshop.get(recipe.id).status, 'melted', 'restarting must compensate a pending invalidation before the workshop can be used')
  reopened.overview(workspace.id)
  assert.equal(invalidationCalls.length, 2)
  assert.deepEqual(invalidationCalls[1], invalidationCalls[0])
  const completed = db.setting<typeof persisted>('workflowLearning.v1', { workspaces: [] })
  assert.match(completed.workspaces.find(item => item.workspaceId === workspace.id)?.withdrawals[0]?.dependenciesInvalidatedFingerprint ?? '', /^[a-f0-9]{64}$/)

  const retry = await handleWorkflowLearningRoute(reopened, {
    method: 'POST', path: '/api/workflow-learning/sources/' + encodeURIComponent(source.id) + '/withdraw',
    body: { workspaceId: workspace.id, reason: 'A later retry reason must not replace the durable withdrawal' },
  })
  assert.equal(retry?.status, 200)
  assert.equal(workshop.get(recipe.id).status, 'melted')
  assert.equal(invalidationCalls.length, 2, 'a completed route retry must not repeat invalidation')

  await handleWorkflowLearningRoute(reopened, {
    method: 'POST', path: '/api/workflow-learning/sources/' + encodeURIComponent(source.id) + '/withdraw',
    body: { workspaceId: workspace.id, reason: 'Repeated withdrawal' },
  })
  assert.equal(invalidationCalls.length, 2, 'a completed source invalidation should not be repeated')

  const laterEntry = { ...entry, memoryId: 'retry-memory-later', text: 'The same original task recorded a later memory fact.' }
  memories.push(laterEntry)
  await handleWorkflowLearningRoute(reopened, {
    method: 'POST', path: '/api/workflow-learning/sources/' + encodeURIComponent(source.id) + '/withdraw',
    body: { workspaceId: workspace.id, reason: 'Sync new evidence from the already withdrawn task' },
  })
  assert.equal(invalidationCalls.length, 3, 'new source IDs from the same withdrawn task must be synchronized')
  assert.ok(invalidationCalls[2]!.sourceIds.includes(memoryEvidenceSourceId(laterEntry)))
  await handleWorkflowLearningRoute(reopened, {
    method: 'POST', path: '/api/workflow-learning/sources/' + encodeURIComponent(source.id) + '/withdraw',
    body: { workspaceId: workspace.id, reason: 'Repeated after synchronization' },
  })
  assert.equal(invalidationCalls.length, 3, 'the same synchronized source set remains idempotent')
  const afterRetry = db.setting<typeof persisted>('workflowLearning.v1', { workspaces: [] })
  assert.equal(afterRetry.workspaces.find(item => item.workspaceId === workspace.id)?.withdrawals.length, 1)
})

test('memory fact versions share the workshop source identity and withdrawal survives real workshop restart', async t => {
  const directory = await mkdtemp(join(tmpdir(), 'omnis-method-workshop-source-'))
  const db = new Repository(join(directory, 'state.sqlite'))
  const workspace = db.createWorkspace('memory recipe', directory, false)
  const session = db.createSession(workspace.id, 'method', 'local')
  const turn = finish(db, session.id, 'memory-identity', '1. Read the ledger.\n2. Deduplicate ticket identifiers.')
  const options = { dataDir: join(directory, 'workshop'), workspaceExists: (id: string) => id === workspace.id, resolveTurn: (id: string) => ({ turn: db.getTurn(id), session: db.session(db.getTurn(id).sessionId), workspace }) }
  let workshop = await EvolutionService.open(options)
  t.after(async () => { await workshop.close(); db.close(); await rm(directory, { recursive: true, force: true }) })
  const entry = { workspaceId: workspace.id, sessionId: session.id, memoryId: 'memory-one', sourceMessageId: null, sourceTurnId: turn.id, originTaskId: turn.id, sourceRevisionId: 'revision-one', layer: 'decision', text: 'Use idempotent writes for local project documents.' }
  const port = { create: (draft: Parameters<EvolutionService['create']>[0]) => workshop.create(draft), overview: (id: string) => workshop.overview(id), invalidateSources: (id: string, sourceIds: string[], reason: string) => workshop.invalidateSources(id, sourceIds, reason) }
  const learning = new WorkflowLearningService(db, port, undefined, undefined, { memoryEvidence: () => [entry] })
  const result = learning.discover(workspace.id)
  assert.equal(result.sources[0]?.id, memoryEvidenceSourceId(entry))
  const draft = learning.validateDraft(workspace.id, result.drafts[0]!.id)
  const saved = await learning.reviewDraft({ workspaceId: workspace.id, draftId: draft.id, verdict: 'accepted', sourceFingerprint: draft.sourceFingerprint, approved: true })
  const capability = workshop.get(saved.capabilityId!)
  assert.deepEqual(capability.sourceIds, [memoryEvidenceSourceId(entry)])
  assert.equal(workshop.search(workspace.id, 'idempotent').some(item => item.id === capability.id), true)
  learning.withdrawSource(workspace.id, result.sources[0]!.id, 'This fact was withdrawn')
  assert.equal(workshop.get(capability.id).status, 'melted')
  assert.equal(workshop.search(workspace.id, 'idempotent').some(item => item.id === capability.id), false, 'withdrawn sources must not be recommended again')
  await workshop.close()
  workshop = await EvolutionService.open(options)
  assert.equal(workshop.get(capability.id).status, 'melted')
  assert.equal(workshop.search(workspace.id, 'idempotent').some(item => item.id === capability.id), false, 'withdrawn sources must not be recommended again')
  await assert.rejects(workshop.create({ workspaceId: workspace.id, kind: 'skill', name: 'Reused withdrawn fact', summary: '', skillMarkdown: '# Reused withdrawn fact', sourceIds: [memoryEvidenceSourceId(entry)] }), /withdrawn|source/i)
})
