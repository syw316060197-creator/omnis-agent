import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test from 'node:test'
import { nextTick, ref } from 'vue'
import type { Engine } from '../src/shared/types.ts'
import type { WorkflowRun, WorkflowTemplate } from '../src/shared/workflows.ts'
import { reviewedDelivery } from '../src/shared/goal-desk.ts'
import { taskOverviewRows } from '../src/ui/taskOverview.ts'
import { button, find, labeled, mountComponent, text, until } from './ui-platform-renderer.ts'

const engine: Engine = { id: 'openai', name: 'Research model', ready: true, description: '', capabilities: { steer: false, tools: true, write: false, projectRead: true } }
const other: Engine = { ...engine, id: 'other', name: 'Review model' }
const template: WorkflowTemplate = { id: 'builtin-goal-review', name: 'Goal review', description: 'Independent review', builtin: true, createdAt: '', updatedAt: '', nodes: [
  { id: 'plan', kind: 'planner', title: 'Plan', prompt: 'Plan', dependsOn: [], taskKind: 'analysis', workflowRole: 'goal-planner' },
  { id: 'review', kind: 'reviewer', title: 'Review', prompt: 'Review', dependsOn: ['plan'], taskKind: 'analysis', workflowRole: 'goal-reviewer' },
] }
const ordinary: WorkflowTemplate = { ...template, id: 'builtin-analysis-review', name: 'Independent review' }
function completedRun(): WorkflowRun {
  const review = { verdict: 'approved', summary: 'The sources support this conclusion.', findings: [], round: 1, deliverable: { title: 'Decision brief', body: '# Decision brief\n\nChoose option A, subject to the stated limits.' } } as const
  const attempt = { number: 1, requestId: 'request', sessionId: 'evidence-session', turnId: 'turn', engineId: 'openai', status: 'completed' as const, startedAt: '2026-12-14T00:00:00Z', completedAt: '2026-12-14T00:00:01Z', error: null, result: 'Technical observation', usage: { inputTokens: 20, outputTokens: 10, costUsd: .01 } }
  return { id: 'run', workspaceId: 'w', templateId: template.id, templateName: template.name, title: 'Compare options', goal: 'Compare the supplied options', engineId: 'openai', status: 'completed', nodes: [
    { id: 'task', kind: 'task', title: 'Inspect sources', prompt: 'Inspect', taskKind: 'analysis', dependsOn: [], workflowRole: 'goal-task', status: 'completed', attempts: [attempt], sessionId: attempt.sessionId, turnId: attempt.turnId, result: 'Technical observation', error: null, completedAt: attempt.completedAt },
    { ...template.nodes[1]!, status: 'completed', attempts: [{ ...attempt, requestId: 'review-request', sessionId: 'review-session', turnId: 'review-turn', result: 'Raw reviewer JSON', review }], sessionId: 'review-session', turnId: 'review-turn', result: 'Raw reviewer JSON', error: null, completedAt: attempt.completedAt, review },
  ], createdAt: '2026-12-14T00:00:00Z', startedAt: '2026-12-14T00:00:00Z', completedAt: '2026-12-14T00:00:02Z', error: null, schemaVersion: 1 } as WorkflowRun
}
const intent = () => ({ mode: 'smart', target: 'workflow', goal: 'Compare the supplied options', sources: [{ name: 'brief.md', content: 'Option A is documented here.' }], scope: { workspaceId: 'w', sessionId: 'origin', taskKind: 'analysis', engineId: 'openai' }, budget: { maxAttempts: 6, maxTokens: 6000 }, delivery: 'document' })
const goalField = (root: Parameters<typeof find>[0]) => find(root, item => item.tag === 'textarea' && String(item.props.placeholder).includes('描述希望'))!
const routes = (runs: WorkflowRun[] = []) => (path: string, init?: RequestInit) => path === '/workflow-templates' ? { templates: [ordinary, template] } : path === '/workflows' && init?.method === 'POST' ? completedRun() : { workflows: runs, nextCursor: null }

test('task overview puts goal interruptions before session follow-up and keeps each item actionable', () => {
  const rows = taskOverviewRows([
    { session: { id: 'session-1', workspaceId: 'w', title: 'Queued analysis', engineId: 'openai', archived: false, createdAt: '', updatedAt: '2026-12-14T00:00:00Z' }, state: 'queued' },
  ], [
    { id: 'run-paused', workspaceId: 'w', title: 'Paused goal', stamp: 'p', status: 'paused', pauseReason: 'plan' },
    { id: 'run-complete', workspaceId: 'w', title: 'Finished goal', stamp: 'c', status: 'completed' },
  ], new Map([['w', 'Research workspace']]))
  assert.deepEqual(rows, [
    { kind: 'goal', id: 'run-paused', title: 'Paused goal', detail: 'Research workspace · 待确认', targetId: 'run-paused', urgency: 0 },
    { kind: 'session', id: 'session-1', title: 'Queued analysis', detail: 'Research workspace · 排队中', targetId: 'session-1', urgency: 1 },
    { kind: 'goal', id: 'run-complete', title: 'Finished goal', detail: 'Research workspace · 已完成', targetId: 'run-complete', urgency: 3 },
  ])
})

test('task overview keeps its modal height stable across tabs and retains empty-state links', async () => {
  const source = await readFile('src/ui/components/TaskCenter.vue', 'utf8')
  assert.ok(source.includes('.task-center { height: min(760px, calc(100dvh - 48px))'))
  assert.doesNotMatch(source, /class="task-overview-actions"/)
  assert.match(source, /class="task-overview-empty-actions"/)
  assert.ok(source.includes('查看工作流') && source.includes('管理定时任务'))
  assert.equal(source.includes('.task-center.task-center-overview { height: auto; }'), false)
})

test('workflow task cards prefill goal, materials and quota without granting execution consent', async t => {
  const draft = ref(intent())
  const { root, calls } = await mountComponent(t, 'src/ui/components/WorkflowsPanel.vue', () => ({ workspaceId: 'w', engines: [engine], online: true, intentDraft: draft.value }), routes())
  await until(() => text(root).includes('Independent review'))
  assert.equal(goalField(root).value, 'Compare the supplied options')
  assert.equal(Number(labeled(root, '最大尝试次数').value), 6)
  assert.match(text(root), /brief\.md/)
  assert.equal(button(root, '创建并排队').props.disabled, true)
  labeled(root, '确认授权目标执行').props['onUpdate:modelValue'](true)
  await nextTick()
  button(root, '创建并排队').props.onClick()
  await until(() => calls.some(call => call.method === 'POST' && call.path === '/workflows'))
  const body = calls.find(call => call.method === 'POST' && call.path === '/workflows')!.body
  assert.equal(body.goal, 'Compare the supplied options')
  assert.deepEqual(body.sources, [{ name: 'brief.md', content: 'Option A is documented here.' }])
  assert.equal(body.policy.maxAttempts, 6)
  assert.equal(body.policy.maxTokens, 6000)
})

test('a changed material snapshot revokes consent and a draft from another workspace cannot replace the current goal', async t => {
  const draft = ref(intent())
  const { root } = await mountComponent(t, 'src/ui/components/WorkflowsPanel.vue', () => ({ workspaceId: 'w', engines: [engine], online: true, intentDraft: draft.value }), routes())
  await until(() => goalField(root)?.value === 'Compare the supplied options')
  labeled(root, '确认授权目标执行').props['onUpdate:modelValue'](true)
  draft.value = { ...intent(), sources: [{ name: 'brief.md', content: 'Changed evidence.' }] }
  await nextTick()
  assert.equal(button(root, '创建并排队').props.disabled, true)
  draft.value = { ...intent(), goal: 'Other workspace goal', scope: { ...intent().scope, workspaceId: 'other' } }
  await nextTick()
  assert.equal(goalField(root).value, 'Compare the supplied options')
  assert.match(text(root), /工作区/)
})

test('role engines and professional profiles are submitted with explicit adaptive planning opt-ins', async t => {
  const { root, calls } = await mountComponent(t, 'src/ui/components/WorkflowsPanel.vue', () => ({ workspaceId: 'w', engines: [engine, other], online: true, intentDraft: intent() }), routes())
  await until(() => goalField(root)?.value === 'Compare the supplied options')
  labeled(root, '规划引擎').props['onUpdate:modelValue']('other')
  labeled(root, '执行专业角色').props['onUpdate:modelValue']('researcher')
  labeled(root, '允许证据驱动重规划').props['onUpdate:modelValue'](true)
  labeled(root, '允许复核后提前完成').props['onUpdate:modelValue'](true)
  labeled(root, '确认授权目标执行').props['onUpdate:modelValue'](true)
  await nextTick()
  button(root, '创建并排队').props.onClick()
  await until(() => calls.some(call => call.method === 'POST' && call.path === '/workflows'))
  const body = calls.find(call => call.method === 'POST' && call.path === '/workflows')!.body
  assert.equal(body.roleEngines.planner.engineId, 'other')
  assert.equal(body.roleEngines.task.profileId, 'researcher')
  assert.equal(body.policy.adaptiveReplanning, true)
  assert.equal(body.policy.earlyFinish, true)
})

test('history loads a cursor page once, deduplicates rows and retains the selected record through refresh', async t => {
  const first = { ...completedRun(), id: 'first', title: 'First record' }, older = { ...completedRun(), id: 'older', title: 'Older record' }
  const { root, calls } = await mountComponent(t, 'src/ui/components/WorkflowsPanel.vue', () => ({ workspaceId: 'w', engines: [engine], online: true }), path => {
    if (path === '/workflow-templates') return { templates: [ordinary, template] }
    if (path.includes('cursor=')) return { workflows: [first, older], nextCursor: null }
    return { workflows: [first], nextCursor: 'page 2/opaque' }
  })
  await until(() => text(root).includes('First record'))
  button(root, '加载更多记录').props.onClick()
  await until(() => text(root).includes('Older record'))
  assert.equal(calls.filter(call => call.path.includes('cursor=page%202%2Fopaque')).length, 1)
  const oldRow = find(root, item => item.tag === 'button' && item.props.class?.includes('wf-run-row') && text(item).includes('Older record'))!
  oldRow.props.onClick()
  await nextTick()
  button(root, '刷新').props.onClick()
  await until(() => calls.filter(call => call.path.startsWith('/workflows?') && !call.path.includes('cursor=')).length === 2)
  await nextTick()
  assert.ok(find(root, item => item.props['data-workflow-id'] === 'older'))
  assert.equal(find(root, item => item.tag === 'nav' && item.props['aria-label'] === '工作流记录')!.children.filter(item => item.tag === 'button' && text(item).includes('First record')).length, 1)
})

test('actual budget warnings expose near-limit attempts and missing metering without estimating usage', async t => {
  const run = { ...completedRun(), status: 'paused', pauseReason: 'attempts', policy: { maxAttempts: 2, maxTokens: 100 } } as WorkflowRun
  run.nodes[1]!.attempts[0]!.usage = undefined
  const { root } = await mountComponent(t, 'src/ui/components/WorkflowsPanel.vue', () => ({ workspaceId: 'w', engines: [engine], online: true }), routes([run]))
  await until(() => text(root).includes('Compare options'))
  assert.match(text(labeled(root, '预算提醒')), /2\/2[\s\S]*用量/)
  assert.match(text(root), /至少 20/)
})

test('workflow token budget warnings include output tokens when measuring the ceiling', async t => {
  const run = { ...completedRun(), status: 'paused', policy: { maxAttempts: 20, maxTokens: 1000 } } as WorkflowRun
  run.nodes[0]!.attempts[0]!.usage = { inputTokens: 600, outputTokens: 300, cachedTokens: 0, costUsd: 0 }
  run.nodes[1]!.attempts[0]!.usage = { inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0 }
  const { root } = await mountComponent(t, 'src/ui/components/WorkflowsPanel.vue', () => ({ workspaceId: 'w', engines: [engine], online: true }), routes([run]))
  await until(() => text(root).includes('Compare options'))
  const warning = find(root, item => item.props['aria-label'] === '预算提醒')
  assert.match(warning ? text(warning) : text(root), /Token接近已报告上限/)
})

test('workflow token budget warnings report incomplete metering when output usage is unknown', async t => {
  const run = { ...completedRun(), status: 'paused', policy: { maxAttempts: 20, maxTokens: 1000 } } as WorkflowRun
  run.nodes[0]!.attempts[0]!.usage = { inputTokens: 600, outputTokens: null, cachedTokens: null, costUsd: null }
  run.nodes[1]!.attempts[0]!.usage = { inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0 }
  const { root } = await mountComponent(t, 'src/ui/components/WorkflowsPanel.vue', () => ({ workspaceId: 'w', engines: [engine], online: true }), routes([run]))
  await until(() => text(root).includes('Compare options'))
  const alert = find(root, item => item.props['aria-label'] === '预算提醒')
  const warning = alert ? text(alert) : text(root)
  assert.match(warning, /Token计量不完整/)
  assert.doesNotMatch(warning, /Token接近已报告上限/)
})

test('role cap resume sends only changed caps and null removes a selected ceiling', async t => {
  const paused = { ...completedRun(), status: 'paused', pauseReason: 'role-attempts', policy: { maxAttempts: 4, roleMaxAttempts: { planner: 2, task: 1 } } } as WorkflowRun
  const { root, calls } = await mountComponent(t, 'src/ui/components/WorkflowsPanel.vue', () => ({ workspaceId: 'w', engines: [engine], online: true }), (path, init) => {
    if (path === '/workflow-templates') return { templates: [ordinary, template] }
    if (path.endsWith('/resume') && init?.method === 'POST') return { ...paused, status: 'running' }
    return { workflows: [paused], nextCursor: null }
  })
  await until(() => text(root).includes('Compare options'))
  assert.match(text(root), /单个角色尝试上限触发暂停/)
  labeled(root, '恢复规划角色上限').props['onUpdate:modelValue']('')
  labeled(root, '恢复执行角色上限').props['onUpdate:modelValue']('3')
  labeled(root, '恢复复核角色上限').props['onUpdate:modelValue']('1')
  await nextTick()
  button(root, '恢复并附补充要求').props.onClick()
  await until(() => calls.some(call => call.path.endsWith('/resume') && call.method === 'POST'))
  assert.deepEqual(calls.find(call => call.path.endsWith('/resume') && call.method === 'POST')!.body.policy, { maxAttempts: 4, roleMaxAttempts: { planner: null, task: 3, reviewer: 1 } })
})

test('reviewed delivery exposes a formal report separately from the technical replay record', () => {
  const delivery = reviewedDelivery(completedRun()) as any
  assert.equal(delivery.documentText, '# Decision brief\n\nChoose option A, subject to the stated limits.')
  assert.match(delivery.technicalRecord, /evidence-session[\s\S]*Technical observation[\s\S]*Raw reviewer JSON/)
  assert.doesNotMatch(delivery.documentText, /Raw reviewer JSON|工作流编号/)
  assert.match(delivery.text, /执行记录[\s\S]*Technical observation/, 'historical archives retain their full record content')
  assert.equal(delivery.evidence[0].sessionId, 'evidence-session')
})

test('approved reports open as document or isolated coding drafts and replay saved attempt evidence', async t => {
  const handoffs: any[] = [], opened: string[] = []
  const { root } = await mountComponent(t, 'src/ui/components/GoalDelivery.vue', () => ({ run: completedRun(), online: true, onHandoff: (value: unknown) => handoffs.push(value), onOpenSession: (value: string) => opened.push(value) }))
  button(root, '送到文稿编辑与导出').props.onClick()
  assert.equal(button(root, '另开隔离编程草稿').props.disabled, true)
  labeled(root, '确认转换为隔离编程草稿').props['onUpdate:modelValue'](true)
  await nextTick()
  button(root, '另开隔离编程草稿').props.onClick()
  button(root, '打开证据会话').props.onClick()
  assert.deepEqual(handoffs.map(value => value.target), ['document', 'coding'])
  assert.equal(handoffs[0].draft.sources[0].content, '# Decision brief\n\nChoose option A, subject to the stated limits.')
  assert.deepEqual(handoffs[0].draft.document, { title: 'Decision brief', content: '# Decision brief\n\nChoose option A, subject to the stated limits.' })
  assert.equal(handoffs[1].draft.scope.taskKind, 'coding')
  assert.equal(handoffs[1].draft.scope.workspaceId, 'w')
  assert.deepEqual(opened, ['evidence-session'])
  assert.match(text(labeled(root, '经复核成果')), /Choose option A/)
  assert.match(text(labeled(root, '技术执行记录')), /Raw reviewer JSON/)
})

test('approved early finish still exposes delivery and the reason an unstarted check was skipped', async t => {
  const run = completedRun()
  run.nodes.push({ id: 'unstarted', kind: 'task', title: 'Second check', prompt: 'Check', taskKind: 'analysis', dependsOn: [], workflowRole: 'goal-task', status: 'skipped', attempts: [], sessionId: null, turnId: null, result: '', error: 'The independent reviewer approved early completion before this check started.', completedAt: run.completedAt } as any)
  const { root } = await mountComponent(t, 'src/ui/components/GoalDelivery.vue', () => ({ run, online: true, onHandoff: () => {}, onOpenSession: () => {} }))
  assert.match(text(root), /独立复核通过/)
  assert.ok(button(root, '归档成果与记录'))
  assert.match(text(root), /Second check · 未执行[\s\S]*approved early completion/)
})
