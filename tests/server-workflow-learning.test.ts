import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Repository } from '../src/server/repository.js'
import { WorkflowLearningService, handleWorkflowLearningRoute } from '../src/server/workflow-learning.js'
import type { WorkflowRun } from '../src/shared/workflows.js'

const at = '2026-12-14T00:00:00.000Z'
const node = (id: string, status: 'completed' | 'failed', attemptStatus: 'completed' | 'failed', result: string, error: string | null = null) => ({
  id, kind: 'task' as const, title: '检查发布流程', prompt: '核对发布前检查和失败恢复', dependsOn: [] as string[], taskKind: 'analysis' as const,
  status, attempts: [{ number: 1, requestId: `${id}-request`, sessionId: `${id}-session`, turnId: `${id}-turn`, engineId: 'fixture', status: attemptStatus, startedAt: at, completedAt: at, error, result }],
  sessionId: `${id}-session`, turnId: `${id}-turn`, result, error, completedAt: at,
})
const run = (id: string, workspaceId: string, status: WorkflowRun['status'], item: ReturnType<typeof node>, templateId = 'template'): WorkflowRun => ({
  id, workspaceId, templateId, templateName: '测试工作流', title: '发布检查', goal: '验证发布前检查是否可复用', engineId: 'fixture', status, nodes: [{ ...item, attempts: item.attempts.map(attempt => ({ ...attempt, sessionId: `${id}:${attempt.sessionId}`, turnId: `${id}:${attempt.turnId}` })) }],
  createdAt: at, startedAt: at, completedAt: at, error: null, schemaVersion: 1,
})

test('invalid planner output and a request for revision cannot inherit approval from a later attempt', async t => {
  const dir = await mkdtemp(join(tmpdir(),'omnis-learn-repair-'))
  const db = new Repository(join(dir,'state.sqlite'))
  t.after(() => { db.close(); return rm(dir,{recursive:true,force:true}) })
  const w = db.createWorkspace('case',dir,false)
  const value = run('review',w.id,'completed',node('review','completed','completed','corrected'))
  const review = value.nodes[0]!
  review.kind = 'reviewer'
  review.review = {verdict:'approved', summary:'ok', findings:[], round:1}
  const final = review.attempts[0]!
  final.review = review.review
  final.number = 2
  review.attempts.unshift({...final, number:1, turnId:'revise',review:{verdict:'revise',summary:'incomplete',findings:[{nodeId:'a',instruction:'check again'}],round:0}})
  const plan = node('plan','failed','completed','malformed')
  plan.error = 'Invalid plan'
  value.nodes.push({...plan,kind:'planner'})
  db.setSetting('workflows.runs.v1',[value])
  const result = new WorkflowLearningService(db,{create:async()=>{throw Error('unexpected')}}).overview(w.id)
  assert.equal(result.sources.filter(s=>s.reviewApproved).length,1)
  assert.equal(result.sources.find(s=>s.nodeId==='plan')!.kind,'failure')
  const task = node('task','completed','completed','new evidence')
  db.setSetting('workflows.runs.v1',[{...value,nodes:[{...task,attempts:[
    {number:1,status:'interrupted',turnId:null,error:'queue interrupted'},
    {...task.attempts[0],number:2},
  ]}]}])
  const evidence = new WorkflowLearningService(db,{create:async()=>{throw Error('unexpected')}}).overview(w.id)
  assert.equal(evidence.sources.length,2)
  const first = evidence.sources.find(s=>s.attempt===1)!
  assert.equal(first.sessionId,null)
  assert.doesNotMatch(first.text,/new evidence/)
})

test('workflow learning discovers workspace-scoped deduplicated success and failure evidence', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-workflow-learning-'))
  const db = new Repository(join(dir, 'state.sqlite'))
  const created: unknown[] = []
  const workshop = { create: async (draft: unknown) => { created.push(draft); return { id: 'capability-1' } } }
  const service = new WorkflowLearningService(db, workshop)
  t.after(() => { db.close(); return rm(dir, { recursive: true, force: true }) })
  const workspace = db.createWorkspace('one', dir, false)
  const other = db.createWorkspace('two', join(dir, 'two'), false)
  db.setSetting('workflows.runs.v1', [
    run('success', workspace.id, 'completed', node('check', 'completed', 'completed', '发布检查通过')),
    run('failure', workspace.id, 'failed', node('check', 'failed', 'failed', '', '缺少回滚验证'), 'other-template'),
    run('other', other.id, 'completed', node('check', 'completed', 'completed', '不应泄露')),
  ])

  const overview = service.discover(workspace.id)
  assert.equal(overview.workspaceId, workspace.id)
  assert.equal(overview.gaps.length, 1)
  const gap = overview.gaps[0]!
  assert.equal(new Set(gap.sourceIds).size, gap.sourceIds.length)
  assert.equal(gap.successSourceIds.length, 1)
  assert.equal(gap.failureSourceIds.length, 1)
  assert.ok(gap.reuseEvidence.length >= 1)
  assert.equal(overview.drafts.length, 1)
  assert.match(overview.drafts[0]!.skillMarkdown, /非执行|不要执行/)
  assert.doesNotMatch(overview.drafts[0]!.skillMarkdown, /function\s+run|child_process|shell/i)
  assert.ok(overview.drafts[0]!.sourceFingerprint)
  assert.equal(overview.drafts[0]!.sourceIds.some(id => id.includes('other')), false)

  const isolated = service.discover(other.id)
  assert.equal(isolated.gaps.length, 1)
  assert.equal(isolated.drafts[0]!.sourceIds.some(id => id.includes('success')), false)
})

test('workflow learning validates a current draft and requires explicit review before saving', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-workflow-learning-review-'))
  const db = new Repository(join(dir, 'state.sqlite'))
  const created: any[] = []
  const service = new WorkflowLearningService(db, { create: async (draft: any) => { created.push(draft); return { id: 'capability-review' } } })
  t.after(() => { db.close(); return rm(dir, { recursive: true, force: true }) })
  const workspace = db.createWorkspace('one', dir, false)
  db.setSetting('workflows.runs.v1', [run('success', workspace.id, 'completed', node('check', 'completed', 'completed', '通过'))])
  const draft = service.discover(workspace.id).drafts[0]!
  const validated = service.validateDraft(workspace.id, draft.id)
  assert.equal(validated.validation?.passed, true)
  await assert.rejects(() => service.reviewDraft({ workspaceId: workspace.id, draftId: draft.id, verdict: 'accepted', sourceFingerprint: draft.sourceFingerprint }), /explicit approval/i)
  const saved = await service.reviewDraft({ workspaceId: workspace.id, draftId: draft.id, verdict: 'accepted', approved: true, sourceFingerprint: validated.sourceFingerprint })
  assert.equal(saved.reviewState, 'saved')
  assert.equal(saved.capabilityId, 'capability-review')
  assert.equal(created.length, 1)
  assert.equal(created[0].kind, 'skill')
  assert.equal(created[0].source, undefined)
  assert.deepEqual(created[0].traceIds, undefined)
  const repeated = await service.reviewDraft({ workspaceId: workspace.id, draftId: draft.id, verdict: 'accepted', approved: true, sourceFingerprint: validated.sourceFingerprint })
  assert.equal(repeated.capabilityId, 'capability-review')
  assert.equal(created.length, 1)

  const route = await handleWorkflowLearningRoute(service, { method: 'GET', path: '/api/workflow-learning', query: new URLSearchParams({ workspaceId: workspace.id }) })
  assert.equal(route?.status, 200)
  assert.equal((route?.body as any).drafts[0].reviewState, 'saved')
})

test('workflow learning rejects a stale source fingerprint and cross-workspace draft access', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-workflow-learning-stale-'))
  const db = new Repository(join(dir, 'state.sqlite'))
  const service = new WorkflowLearningService(db, { create: async () => ({ id: 'never-used' }) })
  t.after(() => { db.close(); return rm(dir, { recursive: true, force: true }) })
  const one = db.createWorkspace('one', dir, false), two = db.createWorkspace('two', join(dir, 'two'), false)
  db.setSetting('workflows.runs.v1', [run('success', one.id, 'completed', node('check', 'completed', 'completed', '通过'))])
  const draft = service.discover(one.id).drafts[0]!
  db.setSetting('workflows.runs.v1', [run('success', one.id, 'completed', node('check', 'completed', 'completed', '已改变'))])
  await assert.rejects(() => service.reviewDraft({ workspaceId: one.id, draftId: draft.id, verdict: 'accepted', approved: true, sourceFingerprint: draft.sourceFingerprint }), /source|evidence|changed/i)
  assert.throws(() => service.validateDraft(two.id, draft.id), /workspace|not found|different/i)
})
