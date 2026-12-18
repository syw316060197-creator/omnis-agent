import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { compileScript, compileTemplate, parse } from '@vue/compiler-sfc'
import ts from 'typescript'
import { createRenderer, nextTick } from 'vue'
import type { Bootstrap } from '../src/shared/types.ts'
import type { Schedule } from '../src/shared/schedules.ts'
import type { TaskIntentDraft } from '../src/shared/task-intent.ts'
import { ApiError } from '../src/ui/api.ts'

type Node = { tag: string; text: string; props: Record<string, any>; children: Node[]; parent: Node | null; [key: string]: any }
const node = (tag: string, text = ''): Node => ({ tag, tagName: tag.toUpperCase(), text, props: {}, children: [], parent: null, style: {}, get options() { return this.children.filter((item: Node) => item.tag === 'option') }, getRootNode() { return { activeElement: null } }, addEventListener() {}, removeEventListener() {}, setAttribute() {}, removeAttribute() {}, focus() {} })
const renderer = createRenderer<Node, Node>({
  createElement: tag => node(tag), createText: text => node('#text', text), createComment: text => node('#comment', text),
  setText: (target, text) => { target.text = text }, setElementText: (target, text) => { target.text = text; target.children = [] },
  patchProp: (target, key, _previous, value) => { target.props[key] = value; if (key === 'value') { target.value = value; target._value = value } }, parentNode: target => target.parent, nextSibling: target => target.parent?.children[target.parent.children.indexOf(target) + 1] ?? null,
  insert(target, parent, anchor) { if (target.parent) target.parent.children.splice(target.parent.children.indexOf(target), 1); const index = anchor ? parent.children.indexOf(anchor) : -1; parent.children.splice(index < 0 ? parent.children.length : index, 0, target); target.parent = parent },
  remove(target) { if (target.parent) target.parent.children.splice(target.parent.children.indexOf(target), 1); target.parent = null },
})
const all = (root: Node): Node[] => [root, ...root.children.flatMap(all)]
const text = (root: Node): string => (root.tag === '#comment' ? '' : root.text) + root.children.map(text).join('')
const find = (root: Node, predicate: (item: Node) => boolean) => all(root).find(predicate)
const until = async (condition: () => boolean) => { for (let i = 0; i < 100 && !condition(); i++) await new Promise<void>(resolve => setImmediate(resolve)); assert.ok(condition(), 'rendered schedule panel did not settle') }
class FakeDocument { activeElement: unknown = null }
class FakeShadowRoot { activeElement: unknown = null }

async function panel(t: TestContext, routes: (path: string, init?: RequestInit) => unknown, online = true, onOpenSession: (sessionId: string) => void = () => {}, intentDraft?: TaskIntentDraft, extra: Record<string, unknown> = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'omnis-schedules-panel-'))
  t.after(() => rm(directory, { force: true, recursive: true }))
  const filename = fileURLToPath(new URL('../src/ui/components/SchedulesPanel.vue', import.meta.url))
  const source = await readFile(filename, 'utf8'), { descriptor } = parse(source, { filename })
  const script = compileScript(descriptor, { id: filename })
  const template = compileTemplate({ source: descriptor.template!.content, filename, id: filename, compilerOptions: { bindingMetadata: script.bindings } })
  assert.deepEqual(template.errors, [])
  const componentSource = script.content.replace('export default ', 'const __component = ') + '\n' + template.code + '\n__component.render = render; export default __component'
  const sourceFile = ts.createSourceFile('panel.ts', componentSource, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS)
  const transformed = ts.transform(sourceFile, [context => root => ts.visitNode(root, function visit(item): ts.VisitResult<ts.Node> {
    if (ts.isImportDeclaration(item) && ts.isStringLiteral(item.moduleSpecifier)) {
      if (item.importClause?.isTypeOnly) return undefined
      const specifier = item.moduleSpecifier.text, path = specifier.startsWith('.') ? pathToFileURL(resolve(dirname(filename), specifier + (extname(specifier) ? '' : '.ts'))).href : import.meta.resolve(specifier)
      return ts.factory.updateImportDeclaration(item, item.modifiers, item.importClause, ts.factory.createStringLiteral(path), item.attributes)
    }
    return ts.visitEachChild(item, visit, context)
  }) as ts.SourceFile])
  const emitted = ts.transpileModule(ts.createPrinter().printFile(transformed.transformed[0]!), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText
  transformed.dispose()
  const component = join(directory, 'panel.mjs'); await writeFile(component, emitted)
  let loaded = false
  t.mock.method(globalThis, 'fetch', async (path: string, init?: RequestInit) => { const value = await routes(path, init); if (path === '/api/schedules' && (init?.method ?? 'GET') === 'GET') loaded = true; return Response.json(value) })
  for (const [key, value] of Object.entries({ Document: FakeDocument, ShadowRoot: FakeShadowRoot, document: new FakeDocument() })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
    t.after(() => previous ? Object.defineProperty(globalThis, key, previous) : Reflect.deleteProperty(globalThis, key))
  }
  const value = await import(pathToFileURL(component).href + '?t=' + Math.random())
  const root = node('root'), app = renderer.createApp(value.default, { data, online, currentSessionId: 's', currentWorkspaceId: 'w', onOpenSession, intentDraft, draftRevision: intentDraft ? 1 : 0, ...extra })
  app.mount(root); t.after(() => app.unmount())
  if (online) await until(() => loaded)
  await new Promise<void>(resolve => setImmediate(resolve))
  await nextTick()
  return { root, app }
}
const data: Bootstrap = {
  workspaces: [{ id: 'w', name: '工作区', path: '/workspace', isGit: false, createdAt: '' }],
  sessions: [{ id: 's', workspaceId: 'w', title: '检查会话', engineId: 'local', archived: false, createdAt: '', updatedAt: '' }],
  engines: [
    { id: 'local', name: '本地诊断', ready: true, description: '', capabilities: { steer: false, tools: true, write: false, fileWrite: false, shellExec: false, projectRead: false } },
    { id: 'openai', name: '已选模型', ready: true, description: '', capabilities: { steer: false, tools: true, write: false, fileWrite: false, shellExec: false, projectRead: true } },
  ],
  settings: { dataDir: '', maxParallel: 1, autoArchiveDays: 0, openaiBaseUrl: '', openaiModel: '', apiKeyConfigured: false, codexModel: '', host: '', port: 1 },
  stats: { queued: 0, running: 0, completed: 0, assetBytes: 0 },
}
const schedule: Schedule = {
  id: 'schedule-1', title: '每日诊断', sessionId: 's', engineId: 'local', taskKind: 'diagnostic', prompt: '检查项目状态',
  enabled: true, startAt: '2026-12-12T00:00:00.000Z', mode: 'repeat', intervalMinutes: 1440, maxRuns: 5,
  runCount: 1, nextRunAt: '2026-12-13T00:00:00.000Z', createdAt: '2026-12-11T00:00:00.000Z',
  updatedAt: '2026-12-12T00:00:00.000Z', lastRun: { scheduledFor: '2026-12-12T00:00:00.000Z', attemptedAt: '2026-12-12T00:00:01.000Z', turnId: 'turn-1', status: 'completed', error: null },
  history: [{ scheduledFor: '2026-12-12T00:00:00.000Z', attemptedAt: '2026-12-12T00:00:01.000Z', turnId: 'turn-1', status: 'completed', error: null }],
}

test('schedule panel makes opt-in task details and observed run status visible', async t => {
  const { root } = await panel(t, () => [schedule])
  assert.match(text(root), /刷新状态/)
  assert.match(text(root), /可能产生费用/)
  assert.match(text(root), /每日诊断/)
  assert.match(text(root), /已完成/)
  assert.match(text(root), /1 \/ 5 次/)
  assert.match(text(root), /不会补跑/)
  assert.match(text(root), /运行历史/)
  assert.match(text(root), /turn-1/)
})

test('schedule panel opens the target session from its result history', async t => {
  let opened = ''
  const { root } = await panel(t, () => [schedule], true, sessionId => { opened = sessionId })
  find(root, item => item.tag === 'button' && text(item).includes('打开对话'))!.props.onClick()
  assert.equal(opened, 's')
})

test('schedule panel disables changes and refresh while the host is offline', async t => {
  const { root, app } = await panel(t, () => [schedule])
  app._instance!.props.online = false
  await nextTick()
  assert.match(text(root), /主机离线/)
  const card = find(root, item => item.tag === 'article' && text(item).includes('每日诊断'))!
  assert.equal(find(card, item => item.tag === 'button' && text(item).includes('暂停'))!.props.disabled, true)
  assert.equal(find(card, item => item.tag === 'button' && text(item).includes('移除'))!.props.disabled, true)
  assert.equal(find(root, item => item.tag === 'button' && text(item).includes('刷新状态'))!.props.disabled, true)
  assert.equal(find(root, item => item.tag === 'button' && text(item) === '新建')!.props.disabled, true)
})

test('schedule panel posts a reminder without an engine, then pauses and removes only on confirmation', async t => {
  const calls: { path: string; method: string; body: any }[] = []
  const second = { ...schedule, id: 'schedule-2', title: '新检查' }
  const { root } = await panel(t, (path, init) => {
    const method = init?.method ?? 'GET', body = init?.body ? JSON.parse(String(init.body)) : undefined
    calls.push({ path, method, body })
    if (path === '/api/schedules' && method === 'GET') return [schedule]
    if (path === '/api/schedules' && method === 'POST') return { ...second, ...body, id: 'schedule-2', enabled: true, runCount: 0, nextRunAt: body.startAt }
    if (path === '/api/schedules/schedule-2' && method === 'PATCH') return { ...second, enabled: body.enabled }
    return { ok: true }
  })
  find(root, item => item.tag === 'button' && text(item) === '新建')!.props.onClick()
  await nextTick()
  const field = (placeholder: string) => find(root, item => item.tag === 'input' && item.props.placeholder === placeholder)
  field('例如：每周整理项目风险')!.props['onUpdate:modelValue']('新检查')
  find(root, item => item.tag === 'textarea' && item.props.placeholder?.startsWith('写明要检查'))!.props['onUpdate:modelValue']('扫描待处理问题')
  await nextTick()
  find(root, item => item.tag === 'form')!.props.onSubmit({ preventDefault() {} })
  await nextTick()
  assert.equal(calls.some(call => call.method === 'POST'), false)
  find(root, item => item.tag === 'button' && text(item).includes('确认并启用'))!.props.onClick()
  await until(() => calls.some(call => call.method === 'POST'))
  await until(() => !text(root).includes('保存中…'))
  await nextTick()
  const posted = calls.find(call => call.method === 'POST')!
  assert.equal(posted.body.engineId, '')
  assert.equal(posted.body.taskKind, 'reminder')
  assert.equal(posted.body.mode, 'once')
  assert.equal(posted.body.enabled, true)
  assert.equal(posted.body.sessionId, 's')
  assert.equal(posted.body.title, '新检查')
  assert.equal(posted.body.prompt, '扫描待处理问题')
  assert.match(text(root), /新检查/)

  const card = find(root, item => item.tag === 'article' && text(item).includes('新检查'))!
  find(card, item => item.tag === 'button' && text(item).includes('暂停'))!.props.onClick()
  await until(() => calls.filter(call => call.method === 'PATCH').length === 1)
  await until(() => !!find(root, item => item.tag === 'button' && text(item) === '移除' && !item.props.disabled))
  assert.equal(calls.at(-1)!.body.enabled, false)
  await nextTick()
  const updatedCard = find(root, item => item.tag === 'article' && text(item).includes('新检查'))!
  find(updatedCard, item => item.tag === 'button' && text(item).includes('移除'))!.props.onClick()
  await nextTick()
  assert.match(text(root), /确定移除/)
  find(find(root, item => item.tag === 'article' && text(item).includes('新检查'))!, item => item.tag === 'button' && text(item) === '确定移除')!.props.onClick()
  await until(() => calls.some(call => call.method === 'DELETE'))
  assert.equal(calls.at(-1)!.path, '/api/schedules/schedule-2')
})

test('natural-language schedule stays a review draft until the user confirms it', async t => {
  const calls: { path: string; method: string; body: any }[] = []
  const { root } = await panel(t, (path, init) => {
    const method = init?.method ?? 'GET', body = init?.body ? JSON.parse(String(init.body)) : undefined
    calls.push({ path, method, body })
    if (path === '/api/schedules' && method === 'GET') return []
    if (path === '/api/schedules' && method === 'POST') return { ...schedule, ...body, id: 'schedule-nl', enabled: true, runCount: 0, nextRunAt: body.startAt }
    return { ok: true }
  })
  find(root, item => item.tag === 'button' && text(item) === '新建')!.props.onClick()
  await nextTick()
  const request = find(root, item => item.tag === 'textarea' && item.props.placeholder?.includes('每周一上午九点'))!
  request.props['onUpdate:modelValue']('每周一上午九点检查待处理工作流')
  await nextTick()
  find(root, item => item.tag === 'button' && text(item).includes('预览'))!.props.onClick()
  await nextTick()
  assert.equal(calls.some(call => call.method === 'POST'), false)
  assert.match(text(root), /计划预览/)
  assert.match(text(root), /下次执行/)
  assert.match(text(root), /时区/)
  assert.match(text(root), /UTC/)
  assert.match(text(root), /日历|每周/)
  assert.match(text(root), /直到暂停/)
  assert.match(text(root), /检查待处理工作流/)
  find(root, item => item.tag === 'textarea' && item.props.placeholder?.startsWith('写明要检查'))!.props['onUpdate:modelValue']('检查已修改的待处理工作流')
  await nextTick()
  assert.equal(calls.some(call => call.method === 'POST'), false)
  assert.equal(find(root, item => item.tag === 'button' && text(item).includes('确认并启用'))?.props.disabled, undefined)
  find(root, item => item.tag === 'button' && text(item).includes('预览')).props.onClick()
  await nextTick()
  find(root, item => item.tag === 'input' && item.props['aria-label'] === '确认模型费用')?.props['onUpdate:modelValue'](true)
  await nextTick()
  find(root, item => item.tag === 'button' && text(item).includes('确认并启用'))!.props.onClick()
  await until(() => calls.some(call => call.method === 'POST'))
  assert.equal(calls.find(call => call.method === 'POST')!.body.enabled, true)
  assert.equal(calls.find(call => call.method === 'POST')!.body.mode, 'repeat')
  assert.equal(calls.find(call => call.method === 'POST')!.body.calendar.frequency, 'weekly')
  assert.equal(calls.find(call => call.method === 'POST')!.body.maxRuns, null)
  assert.equal(calls.find(call => call.method === 'POST')!.body.prompt, '检查已修改的待处理工作流')
})

test('new schedules follow the current conversation instead of the first global session', async t => {
  const current = { ...data.sessions[0]!, id: 'current', title: '当前对话' }
  const { root } = await panel(t, () => [], true, () => {}, undefined, { data: { ...data, sessions: [data.sessions[0], current] }, currentSessionId: 'current' })
  find(root, item => item.tag === 'button' && text(item) === '新建')!.props.onClick()
  await nextTick()
  const target = find(root, item => item.tag === 'select' && item.props['aria-label'] === '目标对话')!
  assert.equal(target.options[target.selectedIndex]?.props.value, 'current')
  assert.equal(find(root, item => item.tag === 'option' && item.props.value === 'diagnostic'), undefined)
})

test('a reminder needs no model or conversation and preserves its visible draft across context changes', async t => {
  const calls: any[] = []
  const { root, app } = await panel(t, (_path, init) => { if (init?.method === 'POST') calls.push(JSON.parse(String(init.body))); return init?.method === 'POST' ? { ...schedule, ...calls.at(-1), id: 'reminder-only' } : [] }, true, () => {}, undefined, { data: { ...data, sessions: [], engines: [] }, currentSessionId: null })
  const create = find(root, item => item.tag === 'button' && text(item) === '新建')!
  assert.equal(Boolean(create.props.disabled), false)
  create.props.onClick(); await nextTick()
  const content = find(root, item => item.tag === 'textarea' && item.props.placeholder?.startsWith('写明要检查'))!
  content.props['onUpdate:modelValue']('喝水提醒保留')
  app._instance!.props.currentSessionId = 'another-project-session'
  await nextTick()
  assert.equal(content.value, '喝水提醒保留')
  assert.match(text(root), /草稿/)
  find(root, item => item.tag === 'button' && text(item).includes('预览'))!.props.onClick(); await nextTick()
  find(root, item => item.tag === 'button' && text(item).includes('确认并启用'))!.props.onClick()
  await until(() => calls.length === 1)
  assert.equal(calls[0].taskKind, 'reminder')
  assert.equal(calls[0].sessionId, '')
  assert.equal(calls[0].engineId, '')
})

test('a reminder opens on the review with one enable action and invalidates that review on edit', async t => {
  const posts: unknown[] = []
  const draft: TaskIntentDraft = { mode: 'smart', target: 'schedule', goal: '每天早上九点提醒我喝水', sources: [], scope: { workspaceId: 'w', sessionId: 's', taskKind: 'conversation', engineId: 'openai' }, budget: {}, delivery: 'schedule' }
  const { root } = await panel(t, (_, init) => { if (init?.method === 'POST') posts.push(init.body); return [] }, true, () => {}, draft)
  const editor = () => find(root, item => item.tag === 'details' && text(item).includes('修改计划'))
  const review = () => find(root, item => item.props['aria-label'] === '计划预览')
  assert.ok(editor())
  assert.ok(!editor()!.props.open)
  assert.ok(review() && text(review()!).includes('提醒我喝水'))
  assert.equal(find(root, item => item.tag === 'button' && text(item) === '预览计划'), undefined)
  assert.equal(find(root, item => item.tag === 'button' && text(item) === '新建'), undefined)
  const content = find(root, item => item.tag === 'textarea' && item.props.placeholder?.startsWith('写明要检查'))!
  content.props['onUpdate:modelValue']('提醒我休息'); await nextTick()
  assert.equal(review(), undefined)
  assert.ok(find(root, item => item.tag === 'details' && item.props.open))
  find(root, item => item.tag === 'button' && text(item) === '预览计划')!.props.onClick(); await nextTick()
  assert.match(text(review()!), /提醒我休息/)
  assert.doesNotMatch(text(review()!), /提醒我喝水/)
  assert.equal(posts.length, 0)
})

test('a model draft with no target can create a conversation in place or return to its text', async t => {
  let created = '', returned = 0
  const { root } = await panel(t, () => [], true, () => {}, { mode: 'smart', target: 'schedule', goal: '每天九点分析项目风险', sources: [], scope: { workspaceId: 'w', sessionId: null, taskKind: 'analysis', engineId: 'openai' }, budget: {}, delivery: 'schedule' }, { data: { ...data, sessions: [] }, currentSessionId: null, onCreateSession: (workspaceId: string) => { created = workspaceId }, onReturnToComposer: () => { returned++ } })
  find(root, item => item.tag === 'button' && text(item) === '在当前项目新建对话')!.props.onClick()
  find(root, item => item.tag === 'button' && text(item) === '回到原文')!.props.onClick()
  assert.equal(created, 'w')
  assert.equal(returned, 1)
})

test('schedule handoff preserves selected text materials in its unsaved review draft', async t => {
  let posts = 0
  const draft: TaskIntentDraft = {
    mode: 'smart', target: 'schedule', goal: '每天 09:00 检查资料中的项目风险',
    sources: [{ name: 'fixture-notes.txt', content: 'Fixture migration has one unresolved risk.' }],
    scope: { workspaceId: 'w', sessionId: 's', taskKind: 'analysis', engineId: 'openai' },
    budget: {}, delivery: 'schedule',
  }
  const { root } = await panel(t, (_path, init) => { if (init?.method === 'POST') posts++; return [] }, true, () => {}, draft)
  assert.equal(posts, 0)
  assert.match(text(root), /计划预览/)
  assert.match(text(root), /fixture-notes\.txt/)
  assert.match(text(root), /unresolved risk/)
})

test('a writing plan requires material and model authorization and enables once with document delivery', async t => {
  const posts: any[] = []
  const draft: TaskIntentDraft = { mode: 'smart', target: 'schedule', goal: '每周五下午五点写周报', sources: [{ name: '本周记录.txt', content: 'Completed fixture work.' }], scope: { workspaceId: 'w', sessionId: 's', taskKind: 'analysis', engineId: 'openai' }, budget: {}, delivery: 'schedule' }
  const { root } = await panel(t, (_path, init) => {
    if (init?.method !== 'POST') return []
    const body = JSON.parse(String(init.body)); posts.push(body)
    return { ...schedule, ...body, id: 'weekly-document' }
  }, true, () => {}, draft)
  const confirm = () => find(root, item => item.tag === 'button' && text(item).includes('确认并启用'))!
  confirm().props.onClick(); await nextTick()
  assert.equal(posts.length, 0)
  assert.match(text(root), /确认.*费用/)
  find(root, item => item.tag === 'input' && item.props['aria-label'] === '确认模型费用')!.props['onUpdate:modelValue'](true)
  confirm().props.onClick(); await nextTick()
  assert.equal(posts.length, 0)
  assert.match(text(root), /确认所选资料/)
  find(root, item => item.tag === 'input' && item.props['aria-label'] === '确认资料授权')!.props['onUpdate:modelValue'](true)
  confirm().props.onClick(); confirm().props.onClick()
  await until(() => posts.length === 1)
  assert.equal(posts[0].delivery, 'document')
  assert.equal(posts[0].calendar.weekday, 5)
  assert.equal(posts[0].costAcknowledged, true)
  assert.equal(posts[0].materialPolicy, 'snapshot')
  assert.match(posts[0].prompt, /本周记录\.txt[\s\S]*Completed fixture work/)
  assert.equal(typeof posts[0].clientRequestId, 'string')
})

test('one missed occurrence can be made up only after confirmation and remains visibly missed', async t => {
  const missed = { scheduledFor: '2026-12-12T00:00:00.000Z', attemptedAt: '', turnId: null, status: 'skipped' as const, error: '主机离线，已跳过。' }
  const item: Schedule = { ...schedule, taskKind: 'reminder', title: '错过的提醒', engineId: '', lastRun: missed, history: [missed], reviewToken: 'reviewed-reminder' }
  const calls: any[] = []
  const { root } = await panel(t, (_path, init) => {
    if (init?.method !== 'POST') return [item]
    calls.push({ path: _path, body: JSON.parse(String(init.body)) })
    return { ...item, history: [{ ...missed, makeUp: { attemptedAt: '', turnId: null, status: 'completed', error: null, result: '补跑提醒正文' } }] }
  })
  find(root, node => node.tag === 'button' && text(node) === '单独补一次')!.props.onClick(); await nextTick()
  assert.equal(calls.length, 0)
  const confirm = find(root, node => node.tag === 'button' && text(node) === '确认补一次')!
  confirm.props.onClick(); confirm.props.onClick()
  await until(() => calls.length === 1)
  await until(() => text(root).includes('补跑提醒正文'))
  assert.equal(calls[0].path, '/api/schedules/schedule-1/make-up')
  assert.deepEqual(calls[0].body, { scheduledFor: missed.scheduledFor, reviewToken: 'reviewed-reminder' })
  assert.match(text(root), /已跳过/)
  assert.equal(find(root, node => node.tag === 'button' && text(node) === '单独补一次'), undefined)
})

test('failed cancelled and interrupted runs offer a separate retry while keeping each original receipt', async t => {
  const statuses = ['failed', 'cancelled', 'interrupted'] as const
  const labels = { failed: '失败', cancelled: '已取消', interrupted: '已中断' }
  const items = statuses.map((status, index) => {
    const original = { scheduledFor: `2026-12-1${index + 1}T00:00:00.000Z`, attemptedAt: '', turnId: `original-${status}`, status, error: `Original ${status} receipt` }
    return { ...schedule, id: `retry-${status}`, title: `Recover ${status}`, taskKind: 'analysis' as const, engineId: 'openai', costAcknowledged: true, reviewToken: 'reviewed-' + status, enabled: false, history: [original], lastRun: original }
  })
  const calls: any[] = []
  const { root } = await panel(t, (path, init) => {
    if (init?.method !== 'POST') return items
    const index = statuses.findIndex(status => path.includes('retry-' + status))
    calls.push({ path, body: JSON.parse(String(init.body)), status: statuses[index] })
    const item = items[index]!
    const original = item.history[0]!
    return { ...item, history: [{ ...original, makeUp: { attemptedAt: '', turnId: `retry-turn-${statuses[index]}`, status: 'queued', error: null } }] }
  })
  for (const status of statuses) {
    const card = find(root, item => item.tag === 'article' && text(item).includes(`Recover ${status}`))!
    assert.match(text(card), new RegExp(labels[status]))
    assert.ok(text(card).includes('Original ' + status + ' receipt'))
    find(card, item => item.tag === 'button' && text(item) === '重新执行一次')!.props.onClick()
    await nextTick()
    assert.match(text(card), /保留原记录/)
    assert.match(text(card), /工作区.*检查会话/)
    assert.match(text(card), /检查项目状态/)
    assert.match(text(card), /已选模型/)
    assert.match(text(card), /可能产生模型费用/)
    const confirm = find(card, item => item.tag === 'button' && text(item) === '确认重新执行')!
    assert.equal(confirm.props.disabled, true)
    confirm.props.onClick(); await nextTick()
    assert.equal(calls.length, statuses.indexOf(status))
    find(card, item => item.tag === 'input' && item.props['aria-label'] === '确认本次模型费用')!.props['onUpdate:modelValue'](true)
    await nextTick()
    find(card, item => item.tag === 'button' && text(item) === '确认重新执行')!.props.onClick()
    await until(() => calls.some(call => call.status === status))
    await until(() => text(card).includes('单次补跑'))
  }
  assert.deepEqual(calls.map(call => call.body.scheduledFor), items.map(item => item.history[0]!.scheduledFor))
  assert.deepEqual(calls.map(call => call.status), [...statuses])
  assert.deepEqual(calls.map(call => call.body.reviewToken), statuses.map(status => 'reviewed-' + status))
  assert.ok(calls.every(call => call.body.costAcknowledged === true))
  for (const status of statuses) assert.ok(text(root).includes('Original ' + status + ' receipt'))
})

test('a make-up review keeps its displayed task and scope token when the plan refreshes in the background', async t => {
  const original = { scheduledFor: '2026-12-12T00:00:00.000Z', attemptedAt: '', turnId: 'original-turn', status: 'failed' as const, error: 'Original failed receipt' }
  let item: Schedule = { ...schedule, title: '写周报', taskKind: 'analysis', engineId: 'openai', prompt: 'Summarize the approved fixed report source.', costAcknowledged: true, reviewToken: 'old-scope', history: [original], lastRun: original, dependencies: [{ kind: 'asset', id: 'report-source', version: '3' }], delivery: 'document' }
  const posts: any[] = []
  let reads = 0
  const { root } = await panel(t, (_path, init) => {
    if (init?.method !== 'POST') { reads++; return [item] }
    posts.push(JSON.parse(String(init.body)))
    throw new ApiError('计划范围或授权已变化，请刷新后重新核对目标、内容、依赖和费用。', 409)
  })
  find(root, el => el.tag === 'button' && text(el) === '重新执行一次')!.props.onClick(); await nextTick()
  const review = () => find(root, el => el.props['aria-label'] === '单次执行核对')!
  assert.match(text(review()), /Summarize the approved fixed report source/)
  assert.match(text(review()), /report-source @ 3/)
  assert.match(text(review()), /文稿与成果/)
  item = { ...item, prompt: 'A different operation', reviewToken: 'new-scope' }
  const beforeRefresh = reads
  find(root, el => el.tag === 'button' && text(el) === '刷新状态')!.props.onClick()
  await until(() => reads === beforeRefresh + 1); await nextTick()
  assert.match(text(review()), /Summarize the approved fixed report source/)
  assert.doesNotMatch(text(review()), /A different operation/)
  find(root, el => el.tag === 'input' && el.props['aria-label'] === '确认本次模型费用')!.props['onUpdate:modelValue'](true)
  await nextTick()
  find(root, el => el.tag === 'button' && text(el) === '确认重新执行')!.props.onClick()
  await until(() => posts.length === 1)
  assert.deepEqual(posts[0], { scheduledFor: original.scheduledFor, reviewToken: 'old-scope', costAcknowledged: true })
  await until(() => text(root).includes('计划范围或授权已变化'))
  assert.equal(find(root, el => el.props['aria-label'] === '单次执行核对'), undefined)
  const retry = find(root, el => el.tag === 'button' && text(el) === '重新执行一次')!
  retry.props.onClick(); await nextTick()
  assert.match(text(review()), /A different operation/)
  assert.doesNotMatch(text(review()), /Summarize the approved fixed report source/)
})

test('retrying an uncertain schedule enablement keeps the reviewed request identity', async t => {
  const posts: any[] = []
  const { root } = await panel(t, (_path, init) => {
    if (init?.method !== 'POST') return []
    const body = JSON.parse(String(init.body)); posts.push(body)
    if (posts.length === 1) throw new Error('Fixture connection lost after sending')
    return { ...schedule, ...body, id: 'retried-plan' }
  })
  find(root, item => item.tag === 'button' && text(item) === '新建')!.props.onClick(); await nextTick()
  find(root, item => item.tag === 'textarea' && item.props.placeholder?.startsWith('写明要检查'))!.props['onUpdate:modelValue']('幂等提醒')
  find(root, item => item.tag === 'button' && text(item) === '预览计划')!.props.onClick(); await nextTick()
  find(root, item => item.tag === 'button' && text(item) === '确认并启用')!.props.onClick()
  await until(() => text(root).includes('Fixture connection lost'))
  await nextTick()
  find(root, item => item.tag === 'button' && text(item) === '确认并启用')!.props.onClick()
  await until(() => posts.length === 2)
  assert.deepEqual(posts[1], posts[0])
})

test('an old model plan shows its saved scope and requires renewed consent before enabling', async t => {
  const item: Schedule = { ...schedule, title: '旧模型计划', taskKind: 'analysis', engineId: 'openai', enabled: false, costAcknowledged: undefined, prompt: '只读检查这个项目', pausedReason: '计划缺少模型费用授权' }
  const patches: any[] = []
  const { root } = await panel(t, (_path, init) => {
    if (init?.method !== 'PATCH') return [item]
    const body = JSON.parse(String(init.body)); patches.push(body)
    return { ...item, ...body }
  })
  find(root, element => element.tag === 'button' && text(element) === '启用')!.props.onClick()
  await nextTick()
  assert.equal(patches.length, 0)
  assert.match(text(root), /只读检查这个项目/)
  assert.match(text(root), /检查会话/)
  assert.match(text(root), /已选模型/)
  const confirm = () => find(root, element => element.tag === 'button' && text(element) === '确认费用并启用')!
  confirm().props.onClick(); await nextTick()
  assert.equal(patches.length, 0)
  find(root, element => element.tag === 'input' && element.props['aria-label'] === '重新确认模型费用')!.props['onUpdate:modelValue'](true)
  confirm().props.onClick(); confirm().props.onClick()
  await until(() => patches.length === 1)
  assert.deepEqual(patches[0], { enabled: true, costAcknowledged: true })
})

test('a model plan pins selected asset versions and only explicitly selected current validated tools', async t => {
  const posts: any[] = []
  const tool = { id: 'verified-tool', name: 'Verified fixture tool', version: 4, kind: 'tool', status: 'active', runtime: 'quickjs', stale: false, hash: 'fixture-hash', validation: { passed: true, hash: 'fixture-hash' } }
  const draft: TaskIntentDraft = { mode: 'smart', target: 'schedule', goal: '每天九点分析项目资料', sources: [{ name: 'approved.txt', content: 'Reviewed fixture input.', assetId: 'asset-approved', assetVersion: 3 }], scope: { workspaceId: 'w', sessionId: 's', taskKind: 'analysis', engineId: 'openai' }, budget: {}, delivery: 'schedule' }
  const { root } = await panel(t, (path, init) => {
    if (path.startsWith('/api/evolution')) return { capabilities: [tool, { ...tool, id: 'native-tool', name: 'Native tool must stay hidden', runtime: 'uv-python' }, { ...tool, id: 'stale-tool', name: 'Stale tool must stay hidden', stale: true }, { ...tool, id: 'changed-tool', name: 'Unverified revision must stay hidden', hash: 'changed-hash' }] }
    if (init?.method !== 'POST') return []
    const body = JSON.parse(String(init.body)); posts.push(body)
    return { ...schedule, ...body, id: 'pinned-plan' }
  }, true, () => {}, draft)
  await until(() => text(root).includes('Verified fixture tool'))
  assert.doesNotMatch(text(root), /Native tool must stay hidden|Stale tool must stay hidden|Unverified revision must stay hidden/)
  const checkbox = find(root, item => item.tag === 'input' && item.props['aria-label'] === '授权工具 Verified fixture tool 版本 4')!
  checkbox.props.onChange({ target: { checked: true } })
  await nextTick()
  find(root, item => item.tag === 'button' && text(item) === '预览计划')!.props.onClick(); await nextTick()
  assert.match(text(find(root, item => item.props['aria-label'] === '计划预览')!), /Verified fixture tool.*v4/)
  find(root, item => item.tag === 'input' && item.props['aria-label'] === '确认模型费用')!.props['onUpdate:modelValue'](true)
  find(root, item => item.tag === 'input' && item.props['aria-label'] === '确认资料授权')!.props['onUpdate:modelValue'](true)
  find(root, item => item.tag === 'button' && text(item) === '确认并启用')!.props.onClick()
  await until(() => posts.length === 1)
  assert.deepEqual(posts[0].dependencies, [{ kind: 'asset', id: 'asset-approved', version: '3' }, { kind: 'capability', id: 'verified-tool', version: '4' }])
  assert.match(posts[0].prompt, /Reviewed fixture input/)
})
