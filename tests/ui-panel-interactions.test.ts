import assert from 'node:assert/strict'
import test from 'node:test'
import { nextTick, ref } from 'vue'
import type { Bootstrap, Engine, Workspace } from '../src/shared/types.ts'
import type { LibraryItemDetail, LibraryItemSummary } from '../src/shared/library.ts'
import { all, button, find, labeled, mountComponent, text, until, type Element } from './ui-panels-renderer.ts'

const workspace: Workspace = { id: 'w', name: '青竹', path: '/project', isGit: false, createdAt: '' }
const engine: Engine = { id: 'openai', name: '对话模型', ready: true, description: '', capabilities: { steer: false, tools: true, write: false, projectRead: true } }
const local: Engine = { ...engine, id: 'local', name: '本机诊断' }
const session = { id: 'current', workspaceId: 'w', title: '当前对话', engineId: 'openai', archived: false, createdAt: '', updatedAt: '' }
const data = { workspaces: [workspace], sessions: [session], settings: { defaultEngineId: 'openai' }, stats: { running: 0, queued: 0, completed: 0, assetBytes: 0 }, engines: [engine, local] } as Bootstrap
const templates = [{ id: 'builtin-analysis-review', name: '分析复核', description: '', builtin: true, nodes: [{ id: 'task', kind: 'task', taskKind: 'analysis', title: '检查', prompt: '检查', dependsOn: [] }] }, { id: 'builtin-goal-review', name: '自主目标', description: '', builtin: true, nodes: [{ id: 'plan', kind: 'planner', taskKind: 'analysis', title: '规划', prompt: '规划', dependsOn: [] }] }, { id: 'builtin-diagnostic', name: '本机诊断', builtin: true, description: '', nodes: [{ id: 'diagnose', kind: 'task', taskKind: 'diagnostic', title: '诊断', prompt: '诊断', dependsOn: [] }] }]
const item = (id: string, title: string, contentText: string): LibraryItemDetail => ({ id, title, contentText, category: null, tags: [], status: 'available', version: 1, source: { kind: 'manual' }, sizeBytes: 20, kind: 'note', createdAt: '2026-12-17T12:00:00Z', updatedAt: '2026-12-17T12:00:00Z' })
const a = item('a', '甲队交接记录', '青竹六号材料'), b = item('b', '乙队验收记录', '玉兰八号材料')
const rows = (items: LibraryItemDetail[]) => ({ items: items.map(({ contentText, ...row }) => ({ ...row, excerpt: contentText })) as LibraryItemSummary[], hasMore: false, offset: 0, limit: 40 })
const row = (root: Element, title: string) => find(root, el => el.tag === 'button' && el.props.class?.includes('library-row') && text(el).includes(title))!
const deferred = <T>() => { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done }); return { promise, resolve } }
const workflowRoutes = (path: string) => path === '/workflow-templates' ? { templates } : path.startsWith('/workflows?') ? { workflows: [] } : path === '/schedules' ? [] : { capabilities: [] }

test('library search removes old actions immediately and references only the selected matching result', async t => {
  const references: any[] = []
  const { root, calls } = await mountComponent(t, 'src/ui/components/LibraryPanel.vue', () => ({ workspace, sessionId: 'current', online: true, canAttach: true, onReference: (value: unknown) => references.push(value) }), path => {
    if (path.startsWith('/library?')) { const q = new URLSearchParams(path.split('?')[1]).get('q'); return rows(q === '青竹' ? [a] : q === '不存在' ? [] : [a, b]) }
    if (path === '/library/items/b') return b
    if (path === '/library/items/a') return a
    if (path === '/library/items/a/reference') return { name: a.title, content: a.contentText }
    throw new Error('Unexpected route ' + path)
  })
  row(root, b.title).props.onClick(); await until(() => !!find(root, el => el.tag === 'h3' && text(el) === b.title))
  labeled(root, '搜索资料').props['onUpdate:modelValue']('青竹'); await nextTick()
  assert.equal(!!find(root, el => el.tag === 'button' && text(el).includes('引用到当前对话')), false, 'the old detail must stop being actionable before debounce completes')
  await new Promise(resolve => setTimeout(resolve, 230)); await until(() => !!row(root, a.title))
  assert.equal(!!row(root, b.title), false)
  row(root, a.title).props.onClick(); await until(() => !!find(root, el => el.tag === 'h3' && text(el) === a.title))
  button(root, '引用到当前对话').props.onClick(); await until(() => references.length === 1)
  assert.deepEqual(references, [{ name: '甲队交接记录.md', content: '青竹六号材料', workspaceId: 'w' }])
  labeled(root, '搜索资料').props['onUpdate:modelValue']('不存在'); await nextTick()
  await new Promise(resolve => setTimeout(resolve, 230)); await until(() => text(root).includes('没有匹配的资料'))
  assert.equal(!!find(root, el => el.tag === 'button' && text(el).includes('编辑资料')), false)
  assert.equal(calls.some(call => call.path === '/library/items/b/reference'), false)
})

test('library ignores a detail response from a selection invalidated by a newer search', async t => {
  const pending = deferred<LibraryItemDetail>()
  const { root } = await mountComponent(t, 'src/ui/components/LibraryPanel.vue', () => ({ workspace, sessionId: 'current', online: true, canAttach: true }), path => path.startsWith('/library?') ? rows(path.includes('q=') ? [a] : [a, b]) : pending.promise)
  row(root, b.title).props.onClick()
  labeled(root, '搜索资料').props['onUpdate:modelValue']('青竹'); await nextTick()
  pending.resolve(b); await nextTick(); await new Promise(resolve => setImmediate(resolve)); await nextTick()
  assert.equal(!!find(root, el => el.tag === 'h3' && text(el) === b.title), false)
})

test('library cannot revive old history or attach a pending reference after its selection changes', async t => {
  const history = deferred<unknown[]>(), reference = deferred<{ name: string; content: string }>(), references: unknown[] = []
  const versioned = { ...b, version: 2 }
  const { root, calls } = await mountComponent(t, 'src/ui/components/LibraryPanel.vue', () => ({ workspace, sessionId: 'current', online: true, canAttach: true, onReference: (value: unknown) => references.push(value) }), path => {
    if (path.startsWith('/library?')) return rows(path.includes('q=') ? [a] : [a, versioned])
    if (path === '/library/items/b') return versioned
    if (path === '/library/items/b/versions') return history.promise
    if (path === '/library/items/a') return a
    if (path === '/library/items/a/reference') return reference.promise
    throw new Error('Unexpected route ' + path)
  })
  row(root, b.title).props.onClick(); await until(() => !!find(root, el => el.tag === 'h3' && text(el) === b.title))
  button(root, '查看历史版本').props.onClick(); await until(() => calls.some(call => call.path.endsWith('/versions')))
  labeled(root, '搜索资料').props['onUpdate:modelValue']('青竹'); await nextTick()
  history.resolve([{ ...b, version: 1, title: '不可复活的旧历史' }]); await new Promise(resolve => setImmediate(resolve)); await nextTick()
  assert.doesNotMatch(text(root), /不可复活的旧历史/)
  await new Promise(resolve => setTimeout(resolve, 230)); await until(() => !!row(root, a.title))
  row(root, a.title).props.onClick(); await until(() => !!find(root, el => el.tag === 'h3' && text(el) === a.title))
  button(root, '引用到当前对话').props.onClick(); await until(() => calls.some(call => call.path.endsWith('/reference')))
  labeled(root, '搜索资料').props['onUpdate:modelValue']('其他资料'); await nextTick()
  reference.resolve({ name: a.title, content: a.contentText! }); await new Promise(resolve => setImmediate(resolve)); await nextTick()
  assert.deepEqual(references, [])
})

test('reference picker clears filtered and pending previews before another reference can be added', async t => {
  const pending = deferred<{ content: string; truncated: boolean }>(), references: any[] = []
  const files = [{ name: '甲.md', path: 'a.md', type: 'file', sizeBytes: 3 }, { name: '乙.md', path: 'b.md', type: 'file', sizeBytes: 3 }]
  const { root } = await mountComponent(t, 'src/ui/components/ReferencePicker.vue', () => ({ workspace, selectedNames: [], onReference: (value: unknown) => references.push(value) }), path => path.includes('/files?') ? { entries: files } : path.includes('path=a.md') ? { content: '甲正文', truncated: false } : pending.promise)
  const file = (title: string) => find(root, el => el.tag === 'button' && el.props.class === 'reference-item' && text(el).includes(title))!
  file('甲.md').props.onClick(); await until(() => text(root).includes('甲正文'))
  file('乙.md').props.onClick(); await nextTick()
  assert.equal(button(root, '添加到本轮').props.disabled, true, 'old file may not be added while replacement preview loads')
  pending.resolve({ content: '乙正文', truncated: false }); await until(() => text(root).includes('乙正文'))
  labeled(root, '筛选可引用资料').props['onUpdate:modelValue']('甲'); await nextTick()
  assert.equal(button(root, '添加到本轮').props.disabled, true, 'filtering a preview out of the list revokes its add action')
  assert.deepEqual(references, [])
})

test('reference picker invalidates a pending file preview when opening a directory', async t => {
  const pending = deferred<{ content: string; truncated: boolean }>()
  const { root } = await mountComponent(t, 'src/ui/components/ReferencePicker.vue', () => ({ workspace, selectedNames: [] }), path => path.includes('/files?') ? { entries: path.endsWith('path=') ? [{ name: '旧.md', path: 'old.md', type: 'file', sizeBytes: 2 }, { name: '新目录', path: 'new', type: 'directory', sizeBytes: 0 }] : [] } : pending.promise)
  find(root, el => el.tag === 'button' && el.props.class === 'reference-item' && text(el).includes('旧.md'))!.props.onClick()
  find(root, el => el.tag === 'button' && el.props.class === 'reference-item' && text(el).includes('新目录'))!.props.onClick(); await nextTick()
  pending.resolve({ content: '旧文件内容', truncated: false }); await new Promise(resolve => setImmediate(resolve)); await nextTick()
  assert.equal(button(root, '添加到本轮').props.disabled, true)
  assert.doesNotMatch(text(root), /旧文件内容/)
})

test('task center keeps workflow and schedule drafts across tabs', async t => {
  const { root } = await mountComponent(t, 'src/ui/components/TaskCenter.vue', () => ({ data, sessions: data.sessions, workspaces: [workspace], workspaceId: 'w', currentWorkspaceId: 'w', currentSessionId: 'current', engines: [engine], states: {}, running: 0, queued: 0, revision: 0, online: true, performAction: async () => {} }), workflowRoutes)
  button(root, '工作流').props.onClick(); await until(() => !!find(root, el => el.tag === 'textarea' && String(el.props.placeholder).includes('描述希望')))
  const goal = find(root, el => el.tag === 'textarea' && String(el.props.placeholder).includes('描述希望'))!
  goal.props['onUpdate:modelValue']('跨标签保留目标 Z423'); await nextTick()
  button(root, '工作概览').props.onClick(); await nextTick()
  button(root, '工作流').props.onClick(); await nextTick()
  const restored = find(root, el => el.tag === 'textarea' && String(el.props.placeholder).includes('描述希望'))!
  assert.equal(restored.value, '跨标签保留目标 Z423')
  assert.equal(restored, goal, 'the editor must stay mounted')
  button(root, '定时任务').props.onClick(); await until(() => !!find(root, el => el.tag === 'button' && text(el).includes('新建')))
  find(root, el => el.tag === 'button' && text(el).includes('新建'))!.props.onClick(); await nextTick()
  const name = find(root, el => el.tag === 'input' && (el.props['aria-label'] === '计划名称' || el.props.maxlength === '120'))!
  assert.ok(name, 'schedule name field')
  name.props['onUpdate:modelValue']('不要丢弃定时名称'); await nextTick()
  button(root, '工作概览').props.onClick(); await nextTick(); button(root, '定时任务').props.onClick(); await nextTick()
  assert.equal(find(root, el => el === name)?.value, '不要丢弃定时名称')
})

test('task center searches sessions by title or workspace and filters state without losing the active task', async t => {
  const secondWorkspace = { ...workspace, id: 'w-2', name: '玉兰项目', path: '/project-2' }
  const sessions = [
    { ...session, id: 'running-session', title: '确认发布说明' },
    { ...session, id: 'queued-session', workspaceId: secondWorkspace.id, title: '整理会议纪要' },
    { ...session, id: 'attention-session', title: '复核上线清单' },
  ]
  const states = { 'running-session': 'running', 'queued-session': 'queued', 'attention-session': 'attention' } as const
  const { root, calls } = await mountComponent(t, 'src/ui/components/TaskCenter.vue', () => ({ data: { ...data, workspaces: [workspace, secondWorkspace], sessions }, sessions, workspaces: [workspace, secondWorkspace], workspaceId: workspace.id, currentWorkspaceId: workspace.id, currentSessionId: null, engines: [engine], states, running: 1, queued: 1, revision: 0, online: true, performAction: async () => {} }), path => {
    if (path.startsWith('/sessions/')) { const selectedSession = sessions.find(item => path === `/sessions/${item.id}`); return { session: selectedSession, turns: [], paging: { nextCursor: null } } }
    return workflowRoutes(path)
  })
  const sessionRow = (id: string) => find(root, el => el.tag === 'button' && el.props.class?.includes('task-center-session-item') && el.props['data-session-id'] === id)
  button(root, '会话任务').props.onClick(); await nextTick()
  assert.equal(all(root).filter(el => el.tag === 'button' && el.props.class?.includes('task-center-session-item')).length, 3)
  assert.ok(find(root, el => el.props.class === 'task-center-detail'), 'the selected session should have a detail pane')

  const search = labeled(root, '搜索会话任务')
  search.props['onUpdate:modelValue']('发布说明'); await nextTick()
  assert.ok(sessionRow('running-session'), 'title search should retain the matching session')
  assert.equal(sessionRow('queued-session'), undefined)
  assert.equal(sessionRow('running-session')?.props['aria-pressed'], true, 'the selected session should remain visibly and accessibly marked')

  search.props['onUpdate:modelValue']('玉兰项目'); await nextTick()
  assert.ok(sessionRow('queued-session'), 'workspace search should match the session workspace name')
  assert.equal(sessionRow('running-session'), undefined)
  assert.equal(sessionRow('queued-session')?.props['aria-pressed'], true, 'selection should move to the visible result')

  search.props['onUpdate:modelValue'](''); await nextTick()
  button(root, '需处理').props.onClick(); await nextTick()
  assert.ok(sessionRow('attention-session'), 'the status control should show sessions in its existing state')
  assert.equal(sessionRow('running-session'), undefined)
  assert.equal(sessionRow('attention-session')?.props['aria-pressed'], true)

  search.props['onUpdate:modelValue']('不存在的项目'); await nextTick()
  assert.match(text(root), /没有匹配的会话/)
  button(root, '清除筛选').props.onClick(); await nextTick()
  assert.equal(all(root).filter(el => el.tag === 'button' && el.props.class?.includes('task-center-session-item')).length, 3, 'clearing filters should restore the full list')

  button(root, '工作概览').props.onClick(); await nextTick()
  const overviewRow = find(root, el => el.tag === 'button' && el.props.class?.includes('task-overview-item') && text(el).includes('复核上线清单'))!
  overviewRow.props.onClick(); await nextTick()
  await until(() => calls.some(call => call.path === '/sessions/attention-session'))
  await new Promise(resolve => setTimeout(resolve, 0)); await nextTick()
  assert.ok(find(root, el => el.tag === 'h3' && text(el) === '复核上线清单'), 'overview navigation should load the target session heading')
  assert.equal(sessionRow('attention-session')?.props['aria-pressed'], true, 'overview navigation should open its matching session task')
})

test('task center can open directly on schedules for a scheduled turn handoff', async t => {
  const { root, calls } = await mountComponent(t, 'src/ui/components/TaskCenter.vue', () => ({ data, sessions: data.sessions, workspaces: [workspace], workspaceId: 'w', currentWorkspaceId: 'w', currentSessionId: 'current', engines: [engine], states: {}, running: 0, queued: 0, revision: 0, online: true, initialSchedules: true, performAction: async () => {} }), workflowRoutes)
  await until(() => !!find(root, el => el.tag === 'button' && text(el).includes('新建')))
  assert.equal(button(root, '定时任务').props['aria-pressed'], true)
  assert.ok(calls.some(call => call.path === '/schedules'))
})

test('a failed scheduled turn opens its schedule for review instead of directly retrying it', async t => {
  let actions = 0
  const turn = { id: 'scheduled-failure', sessionId: 'current', prompt: '检查计划中的固定资料', engineId: 'openai', taskKind: 'analysis', status: 'failed', error: 'Original failure', createdAt: '2026-12-17T12:00:00.000Z', schedule: { id: 'plan-1', dependencies: [] } }
  const { root, calls } = await mountComponent(t, 'src/ui/components/TaskCenter.vue', () => ({ data, sessions: data.sessions, workspaces: [workspace], workspaceId: 'w', currentWorkspaceId: 'w', currentSessionId: 'current', engines: [engine], states: { current: 'attention' }, running: 0, queued: 0, revision: 0, online: true, performAction: async () => { actions++ } }), path => path === '/sessions/current' ? { session, turns: [turn], paging: { nextCursor: null } } : workflowRoutes(path))
  button(root, '会话任务').props.onClick()
  await until(() => !!find(root, el => el.tag === 'button' && text(el).includes('在定时任务中核对')))
  button(root, '在定时任务中核对').props.onClick(); await nextTick()
  await until(() => !!find(root, el => el.tag === 'button' && text(el).includes('新建')))
  assert.equal(button(root, '定时任务').props['aria-pressed'], true)
  assert.equal(actions, 0)
  assert.ok(calls.some(call => call.path === '/schedules'))
})

test('new workflows offer conversation models and analysis templates while keeping goal budget and consent accessible', async t => {
  const { root } = await mountComponent(t, 'src/ui/components/WorkflowsPanel.vue', () => ({ workspaceId: 'w', engines: [local, engine], online: true, initialGoal: true }), workflowRoutes)
  const options = all(root).filter(el => el.tag === 'option')
  assert.equal(options.some(el => el.props.value === 'local' || el.props.value === 'builtin-diagnostic'), false)
  assert.ok(labeled(root, '确认授权目标执行'))
  const role = labeled(root, '规划引擎')
  let advanced = role.parent
  while (advanced && advanced.tag !== 'details') advanced = advanced.parent
  assert.ok(advanced, 'role settings should be expandable')
  assert.equal(!!advanced.props.open, false)
  assert.equal(labeled(root, '确认授权目标执行').parent?.tag, 'label')
})

test('workbench search clears a stale loading state after leaving the current workspace', async t => {
  const pending = deferred<any[]>(), scope = ref<string | null>('w')
  const { root } = await mountComponent(t, 'src/ui/components/WorkbenchSearch.vue', () => ({ workspaces: [workspace], sessions: [], workspaceId: scope.value, revision: 0 }), () => pending.promise)
  scope.value = null; await nextTick()
  assert.doesNotMatch(text(root), /正在读取当前工作区成果/)
  pending.resolve([{ id: 'old', workspaceId: 'w', name: '旧成果.md', kind: 'artifact', status: 'available', sessionId: 'current', path: '', sizeBytes: 3, createdAt: '' }]); await new Promise(resolve => setImmediate(resolve)); await nextTick()
  assert.doesNotMatch(text(root), /旧成果.md/)
})

test('task center forwards the current conversation and in-place schedule draft actions', async t => {
  const empty = ref(false), requested: string[] = [], returned: boolean[] = []
  const stale = { ...session, id: 'stale', title: '第一个历史对话' }
  const intentDraft = { mode: 'smart', target: 'schedule', goal: '每天九点分析资料', sources: [], scope: { workspaceId: 'w', sessionId: null, taskKind: 'analysis', engineId: 'openai' }, budget: {}, delivery: 'schedule' }
  const { root } = await mountComponent(t, 'src/ui/components/TaskCenter.vue', () => ({ data: { ...data, sessions: empty.value ? [] : [stale, session] }, sessions: empty.value ? [] : [stale, session], workspaces: [workspace], workspaceId: 'w', currentWorkspaceId: 'w', currentSessionId: empty.value ? null : 'current', engines: [engine], states: {}, running: 0, queued: 0, revision: 0, online: true, performAction: async () => {}, intentDraft: empty.value ? intentDraft : null, onCreateSession: (id: string) => requested.push(id), onReturnToComposer: () => returned.push(true) }), workflowRoutes)
  button(root, '定时任务').props.onClick(); await until(() => !!find(root, el => el.tag === 'button' && text(el) === '新建'))
  button(root, '新建').props.onClick(); await nextTick()
  const target = labeled(root, '目标对话')
  assert.equal(target.options[target.selectedIndex]?.props.value, 'current')
  empty.value = true; await nextTick()
  button(root, '在当前项目新建对话').props.onClick()
  button(root, '回到原文').props.onClick()
  assert.deepEqual(requested, ['w'])
  assert.deepEqual(returned, [true])
})

test('hidden workflow tabs stop polling and refresh on return without discarding the goal draft', async t => {
  const intervals = new Set<unknown>(), revision = ref(0)
  t.mock.method(globalThis, 'setInterval', (_callback: unknown, milliseconds: number) => { const handle = { milliseconds }; intervals.add(handle); return handle as any })
  t.mock.method(globalThis, 'clearInterval', (handle: unknown) => { intervals.delete(handle) })
  const running = { id: 'running', workspaceId: 'w', title: '正在核对', goal: '核对资料', status: 'running', engineId: 'openai', templateId: 'builtin-goal-review', templateName: '自主目标', nodes: [], schemaVersion: 1 }
  const { root, calls } = await mountComponent(t, 'src/ui/components/TaskCenter.vue', () => ({ data, sessions: [session], workspaces: [workspace], workspaceId: 'w', currentSessionId: 'current', engines: [engine], states: {}, running: 0, queued: 0, revision: revision.value, online: true, goalEntry: true, performAction: async () => {} }), path => path.startsWith('/workflows?') ? { workflows: [running] } : workflowRoutes(path))
  assert.ok(intervals.size > 0)
  const goal = find(root, el => el.tag === 'textarea' && String(el.props.placeholder).includes('描述希望'))!
  goal.props['onUpdate:modelValue']('暂时保留的工作流目标'); await nextTick()
  button(root, '工作概览').props.onClick(); await nextTick()
  assert.equal(intervals.size, 0, 'a preserved hidden tab must release its polling interval')
  const before = calls.filter(call => call.path.startsWith('/workflows?')).length
  revision.value++; await nextTick(); await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls.filter(call => call.path.startsWith('/workflows?')).length, before)
  button(root, '工作流').props.onClick(); await nextTick()
  await until(() => calls.filter(call => call.path.startsWith('/workflows?')).length > before)
  assert.equal(goal.value, '暂时保留的工作流目标')
})

test('a previous workflow history page cannot reappear after leaving and returning to its workspace', async t => {
  const pending = deferred<unknown>(), scope = ref('w')
  const record = (id: string) => ({ id, workspaceId: scope.value, title: id, goal: id, status: 'completed', engineId: 'openai', templateId: 'builtin-analysis-review', templateName: '分析复核', nodes: [], schemaVersion: 1 })
  const { root, calls } = await mountComponent(t, 'src/ui/components/WorkflowsPanel.vue', () => ({ workspaceId: scope.value, engines: [engine], online: true }), path => path === '/workflow-templates' ? { templates } : path.includes('cursor=') ? pending.promise : { workflows: [record('当前记录')], nextCursor: 'old-cursor' })
  button(root, '加载更多记录').props.onClick(); await until(() => calls.some(call => call.path.includes('cursor=')))
  scope.value = 'other'; await nextTick(); await new Promise(resolve => setImmediate(resolve))
  scope.value = 'w'; await nextTick(); await new Promise(resolve => setImmediate(resolve))
  pending.resolve({ workflows: [record('旧页面不应复活')], nextCursor: null }); await new Promise(resolve => setImmediate(resolve)); await nextTick()
  assert.doesNotMatch(text(root), /旧页面不应复活/)
  assert.equal(button(root, '加载更多记录').props.disabled, false, 'returning to a workspace must release the abandoned history loader')
})

test('hidden learning panels defer background reads until they become visible', async t => {
  const active = ref(false), revision = ref(0)
  const { calls } = await mountComponent(t, 'src/ui/components/WorkflowLearning.vue', () => ({ workspaceId: 'w', online: true, revision: revision.value, active: active.value }), () => ({ workspaceId: 'w', sources: [], drafts: [], gaps: [], sourceCount: 0, successCount: 0, failureCount: 0, confirmedSkillUses: [] }))
  assert.equal(calls.length, 0)
  active.value = true; await nextTick(); await until(() => calls.length === 1)
  active.value = false; revision.value++; await nextTick(); await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls.length, 1)
  active.value = true; await nextTick(); await until(() => calls.length === 2)
})
