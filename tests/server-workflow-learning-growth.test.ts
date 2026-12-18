import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Repository } from '../src/server/repository.js'
import { EvolutionService } from '../src/server/evolution/service.js'
import { WorkflowLearningService } from '../src/server/workflow-learning.js'
import type { WorkflowRun } from '../src/shared/workflows.js'

const startedAt = '2026-12-14T00:00:00.000Z'
function taskRun(workspaceId: string, measured: boolean): WorkflowRun {
  const attempt = {
    number: measured ? 2 : 1, requestId: 'request-1', sessionId: 'session-1', turnId: 'turn-1', engineId: 'local', status: 'completed' as const,
    startedAt, completedAt: measured ? '2026-12-14T00:00:01.500Z' : null, error: null, result: '发布检查通过',
    ...(measured ? { usage: { inputTokens: 42, outputTokens: 17, cachedTokens: 3, costUsd: null } } : {}),
  }
  return {
    id: measured ? 'measured-run' : 'unknown-run', workspaceId, templateId: 'release', templateName: '发布检查', title: '发布检查', goal: '检查发布流程', engineId: 'local', status: 'completed',
    nodes: [{ id: 'check', kind: 'task', title: '核对发布流程', prompt: '检查发布前置条件', dependsOn: [], taskKind: 'analysis', status: 'completed', attempts: [attempt], sessionId: 'session-1', turnId: 'turn-1', result: '发布检查通过', error: null, completedAt: attempt.completedAt }],
    createdAt: startedAt, startedAt, completedAt: attempt.completedAt, error: null, schemaVersion: 1,
    ...(measured ? { supplementaryInstructions: [{ text: '优先核查回滚步骤', addedAt: '2026-12-14T00:00:00.500Z', source: 'pause' as const }] } : {}),
  }
}

test('growth reports observed usage, duration, interventions and confirmed skill reads only', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-growth-evidence-'))
  const repository = new Repository(join(dir, 'state.sqlite'))
  t.after(async () => { await workshop.close(); repository.close(); await rm(dir, { recursive: true, force: true }) })
  const workspace = repository.createWorkspace('growth', dir, false)
  repository.saveWorkflowRun(taskRun(workspace.id, true))
  const workshop = await EvolutionService.open({ dataDir: dir, workspaceExists: id => id === workspace.id,
    resolveTurn: () => ({ workspace, session, turn }), resolveUsageEvidence: e => e.id === 'step-1' })
  const session = repository.createSession(workspace.id, '检查', 'openai')
  const turn = { ...repository.enqueue(session.id, '检查', 'openai', 'request-growth', 30), status: 'running' as const }
  const context = { workspaceId: workspace.id, turnId: turn.id, engineId: 'openai', model: 'test' }
  const recipe = await workshop.create({ workspaceId: workspace.id, kind: 'skill', name: '发布检查经验', summary: '', skillMarkdown: '# 检查' })
  workshop.startTrace(turn, workspace.id, 'test', [recipe.id])
  const history = () => new WorkflowLearningService(repository, workshop).overview(workspace.id).confirmedSkillUses
  assert.deepEqual(history(), [], 'a recommendation alone is not a read')
  await workshop.call('capabilities_read', { id: recipe.id }, context)
  const readAt = workshop.get(recipe.id).usage!.find(event => event.kind === 'read')!.at
  assert.equal(workshop.get(recipe.id).lastUsedAt, null)
  const overview = new WorkflowLearningService(repository, workshop).overview(workspace.id)
  const source = overview.sources[0]!
  assert.deepEqual(source.usage, { inputTokens: 42, outputTokens: 17, cachedTokens: 3, costUsd: null })
  assert.equal(source.durationMs, 1500)
  assert.deepEqual(source.intervention, { retries: 1, supplementaryInstructions: 1 })
  assert.deepEqual(overview.confirmedSkillUses, [{ capabilityId: recipe.id, name: recipe.name, lastUsedAt: readAt }])
  await workshop.adopt(recipe.id, { version: recipe.version, evidence: { kind: 'step', id: 'step-1' } }, context)
  assert.equal(history()[0]?.lastUsedAt, readAt, 'adoption never replaces the recorded read time')
  await workshop.revise(recipe.id, { skillMarkdown: '# 修订后的检查' })
  assert.deepEqual(history(), [], 'new versions cannot inherit old reads')
})

test('growth leaves missing token, timing and intervention evidence unknown', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-growth-unknown-'))
  const repository = new Repository(join(dir, 'state.sqlite'))
  t.after(() => { repository.close(); return rm(dir, { recursive: true, force: true }) })
  const workspace = repository.createWorkspace('growth', dir, false)
  repository.saveWorkflowRun(taskRun(workspace.id, false))
  const overview = new WorkflowLearningService(repository, { create: async () => ({ id: 'unused' }) }).overview(workspace.id)
  assert.equal(overview.sources[0]?.usage, undefined)
  assert.equal(overview.sources[0]?.durationMs, undefined)
  assert.equal(overview.sources[0]?.intervention, undefined)
  assert.deepEqual(overview.confirmedSkillUses, [])
})
