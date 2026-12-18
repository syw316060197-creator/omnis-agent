import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, extname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { compileScript, compileTemplate, parse } from '@vue/compiler-sfc'
import ts from 'typescript'
import { createRenderer, h, nextTick, ref } from 'vue'
import type { Engine, Memory } from '../src/shared/types.ts'
import type { WorkflowRun, WorkflowTemplate } from '../src/shared/workflows.ts'
import { DEFAULT_GOAL_POLICY, normalizeWorkflowPolicy, policyDraft, readWorkflowPolicy } from '../src/ui/workflowPolicy.ts'

type Element = { tag: string; text: string; props: Record<string, any>; children: Element[]; parent: Element | null; [key: string]: any }
const node = (tag: string, text = ''): Element => ({ tag, tagName: tag.toUpperCase(), text, props: {}, children: [], parent: null, get options() { return this.children.filter((item: Element) => item.tag === 'option') }, getRootNode() { return { activeElement: null } }, addEventListener() {}, removeEventListener() {}, setAttribute() {}, removeAttribute() {}, focus() {} })
const renderer = createRenderer<Element, Element>({
  createElement: tag => node(tag), createText: text => node('#text', text), createComment: text => node('#comment', text),
  setText: (target, text) => { target.text = text }, setElementText: (target, text) => { target.text = text; target.children = [] },
  patchProp: (target, key, _previous, value) => { target.props[key] = value; if (key === 'value') { target.value = value; target._value = value } },
  parentNode: target => target.parent, nextSibling: target => target.parent?.children[target.parent.children.indexOf(target) + 1] ?? null,
  insert(target, parent, anchor) { if (target.parent) target.parent.children.splice(target.parent.children.indexOf(target), 1); const index = anchor ? parent.children.indexOf(anchor) : -1; parent.children.splice(index < 0 ? parent.children.length : index, 0, target); target.parent = parent },
  remove(target) { if (target.parent) target.parent.children.splice(target.parent.children.indexOf(target), 1); target.parent = null },
})
const all = (root: Element): Element[] => [root, ...root.children.flatMap(all)]
const text = (root: Element): string => (root.tag === '#comment' ? '' : root.text) + root.children.map(text).join('')
const find = (root: Element, predicate: (item: Element) => boolean) => all(root).find(predicate)
const until = async (condition: () => boolean) => { for (let i = 0; i < 150 && !condition(); i++) await new Promise<void>(resolve => setImmediate(resolve)); assert.ok(condition(), 'rendered workflows panel did not settle') }
class FakeDocument { activeElement: unknown = null }
class FakeShadowRoot { activeElement: unknown = null }

const engine: Engine = { id: 'openai', name: 'Available model', ready: true, description: '', capabilities: { steer: false, tools: false, write: false, projectRead: true } }
const template: WorkflowTemplate = { id: 'builtin-analysis-review', name: 'Independent review', description: 'Read-only review', builtin: true, createdAt: '', updatedAt: '', nodes: [
  { id: 'analysis', kind: 'task', title: 'Analysis', prompt: 'Inspect', dependsOn: [], taskKind: 'analysis' },
  { id: 'review', kind: 'reviewer', title: 'Review', prompt: 'Review evidence', dependsOn: ['analysis'], taskKind: 'analysis' },
] }
const goalTemplate: WorkflowTemplate = { ...template, id: 'builtin-goal-review', name: '目标执行与复核', description: '先规划，再执行只读任务并独立复核。', nodes: [
  { id: 'plan', kind: 'planner', title: '目标规划', prompt: 'Plan', dependsOn: [], taskKind: 'analysis', workflowRole: 'goal-planner' },
  { id: 'review', kind: 'reviewer', title: '独立复核', prompt: 'Review', dependsOn: ['plan'], taskKind: 'analysis', workflowRole: 'goal-reviewer' },
] }
const run: WorkflowRun = { id: 'run-1', workspaceId: 'w', templateId: template.id, templateName: template.name, title: 'Release review', goal: 'Check release readiness', engineId: 'openai', status: 'running', nodes: [
  { ...template.nodes[0]!, status: 'completed', attempts: [{ number: 1, requestId: 'request', sessionId: 'child-session', turnId: 'turn', engineId: 'openai', status: 'completed', startedAt: '2026-12-12T00:00:00.000Z', completedAt: '2026-12-12T00:00:01.000Z', error: null, result: 'Observed result' }], sessionId: 'child-session', turnId: 'turn', result: 'Observed result', error: null, completedAt: '2026-12-12T00:00:01.000Z' },
  { ...template.nodes[1]!, status: 'queued', attempts: [], sessionId: null, turnId: null, result: '', error: null, completedAt: null },
], createdAt: '2026-12-12T00:00:00.000Z', startedAt: '2026-12-12T00:00:00.000Z', completedAt: null, error: null, schemaVersion: 1 }

type PanelOptions = { initialGoal?: boolean; initialRunId?: string; preferredEngineId?: string; localStorage?: Storage; engines?: Engine[]; delivery?: boolean }
class MemoryStorage implements Storage {
  data = new Map<string, string>()
  get length() { return this.data.size }
  clear() { this.data.clear() }
  getItem(key: string) { return this.data.get(key) ?? null }
  key(index: number) { return [...this.data.keys()][index] ?? null }
  removeItem(key: string) { this.data.delete(key) }
  setItem(key: string, value: string) { this.data.set(key, String(value)) }
}
async function panel(t: TestContext, routes: (path: string, init?: RequestInit) => unknown, initiallyOnline = true, options: PanelOptions = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'omnis-workflows-panel-'))
  t.after(() => rm(directory, { force: true, recursive: true }))
  const filename = resolve('src/ui/components/WorkflowsPanel.vue')
  const source = await readFile(filename, 'utf8'), { descriptor } = parse(source, { filename })
  const script = compileScript(descriptor, { id: filename })
  const templateCode = compileTemplate({ source: descriptor.template!.content, filename, id: filename, compilerOptions: { bindingMetadata: script.bindings } })
  const componentSource = script.content.replace('export default ', 'const __component = ') + '\n' + templateCode.code + '\n__component.render = render; export default __component'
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
  const componentFile = join(directory, 'panel.mjs'); await writeFile(componentFile, emitted)
  const calls: { path: string; method: string; body: any }[] = []
  t.mock.method(globalThis, 'fetch', async (raw: string, init?: RequestInit) => {
    const path = raw.replace(/^\/api/, ''), method = init?.method ?? 'GET', body = init?.body ? JSON.parse(String(init.body)) : undefined
    calls.push({ path, method, body })
    return Response.json(await routes(path, init))
  })
  for (const [key, value] of Object.entries({ Document: FakeDocument, ShadowRoot: FakeShadowRoot, document: new FakeDocument(), localStorage: options.localStorage ?? new MemoryStorage() })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
    t.after(() => previous ? Object.defineProperty(globalThis, key, previous) : Reflect.deleteProperty(globalThis, key))
  }
  const component = await import(pathToFileURL(componentFile).href + '?t=' + Math.random())
  const root = node('root'), opened: string[] = [], workspaceId = ref('w'), online = ref(initiallyOnline)
  const initialGoal = ref(options.initialGoal), initialRunId = ref(options.initialRunId), revision = ref(0)
  const app = renderer.createApp({ setup() { return () => h(component.default, { workspaceId: workspaceId.value, engines: options.engines ?? [engine], revision: revision.value, online: online.value, initialGoal: initialGoal.value, initialRunId: initialRunId.value, preferredEngineId: options.preferredEngineId, onOpenSession: (id: string) => opened.push(id) }, options.delivery ? { delivery: ({ run }: { run: WorkflowRun }) => h('div', { 'data-delivery-run': run.id }, `Delivery: ${run.title}`) } : undefined) } })
  app.mount(root); t.after(() => app.unmount())
  await until(() => initiallyOnline ? calls.length >= 2 && text(root).includes('Independent review') : text(root).includes('主机当前离线'))
  await nextTick()
  return { root, calls, opened, workspaceId, online, initialGoal, initialRunId, revision, unmount: () => app.unmount() }
}

test('workflow panel loads real templates, shows checkpoint results and opens isolated evidence sessions', async t => {
  const { root, opened } = await panel(t, path => path === '/workflow-templates' ? { templates: [template] } : { workflows: [run] })
  assert.match(text(root), /团队工作流/)
  assert.match(text(root), /Independent review/)
  assert.match(text(root), /Observed result/)
  const open = find(root, item => item.tag === 'button' && text(item).includes('打开隔离会话'))!
  open.props.onClick(); await nextTick()
  assert.deepEqual(opened, ['child-session'])
})

test('an ambiguous workflow submission retries the same persisted request and locks its original intent', async t => {
  let attempts = 0
  const { root, calls } = await panel(t, async (path, init) => {
    if (path === '/workflow-templates') return { templates: [template] }
    if (path.startsWith('/workflows?')) return { workflows: [] }
    if (path === '/workflows' && init?.method === 'POST') {
      if (++attempts === 1) throw new Error('Network connection lost')
      return { ...run, status: 'completed' }
    }
    return { ok: true }
  })
  const goal = () => find(root, item => item.tag === 'textarea' && item.props.placeholder === '描述希望团队共同核验的目标和范围')!
  goal().props['onUpdate:modelValue']('Preserve this objective')
  await nextTick()
  find(root, item => item.tag === 'button' && text(item) === '创建并排队')!.props.onClick()
  await until(() => text(root).includes('Network connection lost'))
  assert.equal(goal().props.disabled, true, 'an unconfirmed request cannot silently change its payload')
  find(root, item => item.tag === 'button' && text(item) === '重试提交')!.props.onClick()
  await until(() => calls.filter(call => call.path === '/workflows' && call.method === 'POST').length === 2)
  const bodies = calls.filter(call => call.path === '/workflows' && call.method === 'POST').map(call => call.body)
  assert.ok(bodies[0].clientRequestId)
  assert.deepEqual(bodies[1], bodies[0])
})

test('a late creation receipt cannot populate a different workspace or erase its new goal', async t => {
  let finish!: (value: WorkflowRun) => void
  const receipt = new Promise<WorkflowRun>(resolve => { finish = resolve })
  const { root, calls, workspaceId } = await panel(t, (path, init) => {
    if (path === '/workflow-templates') return { templates: [template] }
    if (path.startsWith('/workflows?')) return { workflows: [] }
    if (path === '/workflows' && init?.method === 'POST') return receipt
    return { ok: true }
  })
  const goal = () => find(root, item => item.tag === 'textarea' && item.props.placeholder === '描述希望团队共同核验的目标和范围')!
  goal().props['onUpdate:modelValue']('Old workspace goal')
  await nextTick()
  find(root, item => item.tag === 'button' && text(item) === '创建并排队')!.props.onClick()
  await until(() => calls.some(call => call.path === '/workflows' && call.method === 'POST'))
  workspaceId.value = 'other'
  await nextTick()
  await until(() => calls.some(call => call.path.includes('workspaceId=other')))
  goal().props['onUpdate:modelValue']('New workspace goal')
  finish({ ...run, title: 'Old workspace result' })
  await new Promise<void>(resolve => setImmediate(resolve)); await nextTick()
  assert.doesNotMatch(text(root), /Old workspace result/)
  assert.equal(goal().props['onUpdate:modelValue'] ? goal().value : '', 'New workspace goal')
})

test('workflow panel posts the selected goal/template and persists a reusable DAG copy', async t => {
  const calls: { path: string; method: string; body: any }[] = []
  const custom: WorkflowTemplate = { ...template, id: 'custom-1', name: 'Custom review', builtin: false, createdAt: 'now', updatedAt: 'now' }
  const created: WorkflowRun = { ...run, id: 'run-2', title: 'Check security', status: 'queued', nodes: run.nodes.map(value => ({ ...value, status: 'queued', attempts: [], sessionId: null, turnId: null, result: '', error: null, completedAt: null })) }
  const { root, calls: observed } = await panel(t, (path, init) => {
    const method = init?.method ?? 'GET', body = init?.body ? JSON.parse(String(init.body)) : undefined
    calls.push({ path, method, body })
    if (path === '/workflow-templates' && method === 'GET') return { templates: [template] }
    if (path.startsWith('/workflows?')) return { workflows: [] }
    if (path === '/workflows' && method === 'POST') return created
    if (path === '/workflow-templates' && method === 'POST') return custom
    return { ok: true }
  })
  const field = (placeholder: string) => find(root, item => item.tag === 'textarea' && item.props.placeholder === placeholder)
  await until(() => !!field('描述希望团队共同核验的目标和范围'))
  field('描述希望团队共同核验的目标和范围')!.props['onUpdate:modelValue']('检查身份权限与依赖风险')
  find(root, item => item.tag === 'input' && item.props.placeholder === '例如：发布前独立审查')!.props['onUpdate:modelValue']('Check security')
  await nextTick()
  find(root, item => item.tag === 'button' && text(item) === '创建并排队')!.props.onClick()
  await until(() => calls.some(call => call.path === '/workflows' && call.method === 'POST'))
  await until(() => !text(root).includes('处理中…'))
  const request = calls.find(call => call.path === '/workflows' && call.method === 'POST')!.body
  assert.equal(typeof request.clientRequestId, 'string')
  assert.deepEqual({ ...request, clientRequestId: undefined }, { workspaceId: 'w', templateId: template.id, title: 'Check security', goal: '检查身份权限与依赖风险', engineId: 'openai', clientRequestId: undefined })
  await nextTick()
  find(root, item => item.tag === 'button' && text(item).includes('复制为自定义模板'))!.props.onClick()
  find(root, item => item.tag === 'input' && item.props.placeholder === '工作流名称')!.props['onUpdate:modelValue']('Custom review')
  await nextTick()
  find(root, item => item.tag === 'button' && text(item) === '保存为新模板')!.props.onClick()
  await until(() => calls.some(call => call.path === '/workflow-templates' && call.method === 'POST'))
  const posted = calls.find(call => call.path === '/workflow-templates' && call.method === 'POST')!.body
  assert.equal(posted.name, 'Custom review')
  assert.deepEqual(posted.nodes.map((value: any) => [value.id, value.dependsOn]), [['analysis', []], ['review', ['analysis']]])
})

test('a late template save receipt does not overwrite newer template edits', async t => {
  let finish!: (value: WorkflowTemplate) => void
  const receipt = new Promise<WorkflowTemplate>(resolve => { finish = resolve })
  const saved: WorkflowTemplate = { ...template, id: 'custom-a', name: 'New custom', builtin: false, createdAt: 'now', updatedAt: 'now' }
  const { root, calls } = await panel(t, (path, init) => {
    if (path === '/workflow-templates' && init?.method === 'POST') return receipt
    if (path === '/workflow-templates') return { templates: [template] }
    return { workflows: [] }
  })
  find(root, item => item.tag === 'button' && text(item).includes('复制为自定义模板'))!.props.onClick()
  find(root, item => item.tag === 'input' && item.props.placeholder === '工作流名称')!.props['onUpdate:modelValue']('New custom')
  await nextTick()
  find(root, item => item.tag === 'button' && text(item) === '保存为新模板')!.props.onClick()
  await until(() => calls.some(call => call.path === '/workflow-templates' && call.method === 'POST'))
  find(root, item => item.tag === 'input' && item.props.placeholder === '工作流名称')!.props['onUpdate:modelValue']('Later template edit')
  await nextTick()
  finish(saved)
  await until(() => !text(root).includes('保存中…'))
  await nextTick()
  assert.equal(find(root, item => item.tag === 'input' && item.props.placeholder === '工作流名称')!.value, 'Later template edit')
})

test('the built-in goal workflow can be selected and submitted while the existing templates remain available', async t => {
  const created = { ...run, id: 'goal-run', templateId: goalTemplate.id, templateName: goalTemplate.name, status: 'queued' } as WorkflowRun
  const { root, calls } = await panel(t, (path, init) => {
    if (path === '/workflow-templates') return { templates: [template, goalTemplate] }
    if (path.startsWith('/workflows?')) return { workflows: [] }
    if (path === '/workflows' && init?.method === 'POST') return created
    return { ok: true }
  })
  assert.match(text(root), /Independent review/)
  assert.match(text(root), /目标执行与复核/)
  const selector = find(root, item => item.tag === 'select' && item.children.some(child => child.props.value === goalTemplate.id))!
  selector.props['onUpdate:modelValue'](goalTemplate.id)
  await nextTick()
  find(root, item => item.tag === 'textarea' && item.props.placeholder === '描述希望团队共同核验的目标和范围')!.props['onUpdate:modelValue']('核验发布目标')
  find(root, item => item.tag === 'input' && item.props['aria-label'] === '确认授权目标执行')!.props['onUpdate:modelValue'](true)
  await nextTick()
  find(root, item => item.tag === 'button' && text(item) === '创建并排队')!.props.onClick()
  await until(() => calls.some(call => call.path === '/workflows' && call.method === 'POST'))
  assert.equal(calls.find(call => call.path === '/workflows' && call.method === 'POST')!.body.templateId, 'builtin-goal-review')
})

test('copying the goal template retains its execution roles in the saved custom template', async t => {
  const custom: WorkflowTemplate = { ...goalTemplate, id: 'custom-goal', name: 'Custom goal', builtin: false, createdAt: 'now', updatedAt: 'now' }
  const calls: { path: string; method: string; body: any }[] = []
  const { root } = await panel(t, (path, init) => {
    const method = init?.method ?? 'GET', body = init?.body ? JSON.parse(String(init.body)) : undefined
    calls.push({ path, method, body })
    if (path === '/workflow-templates' && method === 'GET') return { templates: [template, goalTemplate] }
    if (path === '/workflow-templates' && method === 'POST') return custom
    if (path.startsWith('/workflows?')) return { workflows: [] }
    return { ok: true }
  })
  find(root, item => item.tag === 'select' && item.children.some(child => child.props.value === goalTemplate.id))!.props['onUpdate:modelValue'](goalTemplate.id)
  await nextTick()
  find(root, item => item.tag === 'button' && text(item).includes('复制为自定义模板'))!.props.onClick()
  find(root, item => item.tag === 'input' && item.props.placeholder === '工作流名称')!.props['onUpdate:modelValue']('Custom goal')
  await nextTick()
  find(root, item => item.tag === 'button' && text(item) === '保存为新模板')!.props.onClick()
  await until(() => calls.some(call => call.path === '/workflow-templates' && call.method === 'POST'))
  assert.deepEqual(calls.find(call => call.path === '/workflow-templates' && call.method === 'POST')!.body.nodes.map((item: any) => item.workflowRole), ['goal-planner', 'goal-reviewer'])
})

test('goal execution shows checkpoint progress, accumulated usage, actual routing and every correction review', async t => {
  const definitions = [
    { id: 'plan', kind: 'planner', title: '动态规划', prompt: 'Plan', dependsOn: [], taskKind: 'analysis' },
    { id: 'inspect', kind: 'task', title: '证据核验', prompt: 'Inspect', dependsOn: ['plan'], taskKind: 'analysis' },
    { id: 'review-1', kind: 'reviewer', title: '第 1 轮独立复核', prompt: 'Review', dependsOn: ['inspect'], taskKind: 'analysis' },
    { id: 'correct', kind: 'task', title: '补充缺失证据', prompt: 'Correct', dependsOn: ['review-1'], taskKind: 'analysis', generatedBy: 'review-1' },
    { id: 'review-2', kind: 'reviewer', title: '第 2 轮独立复核', prompt: 'Review again', dependsOn: ['correct'], taskKind: 'analysis' },
  ]
  const attempt = { number: 1, requestId: 'req-1', sessionId: 'review-session', turnId: 'turn-1', engineId: 'openai', status: 'completed', startedAt: '2026-12-14T00:00:00.000Z', completedAt: '2026-12-14T00:00:01.000Z', error: null, result: '复核完成', usage: { inputTokens: 1234, outputTokens: 321, cachedTokens: 100, costUsd: 0.1234 }, routing: { requested: 'low-cost', selected: 'main', model: 'gpt-5.6', reason: '复核节点使用主模型' } }
  const nodes = definitions.map((definition: any) => ({ ...definition, status: 'completed', attempts: definition.id === 'review-2' ? [attempt] : [], sessionId: definition.id === 'review-2' ? 'review-session' : null, turnId: null, result: definition.id === 'review-1' ? '缺少依赖证据' : '已核验', error: null, completedAt: '2026-12-14T00:00:01.000Z' }))
  Object.assign(nodes[2]!, { review: { verdict: 'revise', summary: '缺少依赖证据，补充后重新复核。', findings: [{ nodeId: 'inspect', instruction: '补充依赖来源和版本证据。', evidence: '未找到锁定版本' }], round: 1 } })
  Object.assign(nodes[4]!, { review: { verdict: 'approved', summary: '补充后的证据满足目标。', findings: [], round: 2 } })
  const finished = { ...run, id: 'goal-run', templateId: goalTemplate.id, templateName: goalTemplate.name, status: 'completed', nodes, revisionRounds: 1 } as unknown as WorkflowRun
  const { root } = await panel(t, path => path === '/workflow-templates' ? { templates: [template, goalTemplate] } : { workflows: [finished] })
  assert.match(text(root), /5\/5/)
  assert.match(text(root), /1,234/)
  assert.match(text(root), /\$0\.1234/)
  assert.match(text(root), /低成本.*主模型.*gpt-5\.6/)
  assert.match(text(root), /缺少依赖证据/)
  assert.match(text(root), /补充依赖来源和版本证据/)
  assert.match(text(root), /补充后的证据满足目标/)
})

test('pause and resume send the user’s supplemental instructions to their matching workflow routes', async t => {
  let current: WorkflowRun = run
  const { root, calls } = await panel(t, (path, init) => {
    if (path === '/workflow-templates') return { templates: [template] }
    if (path.startsWith('/workflows?')) return { workflows: [current] }
    if (path === '/workflows/run-1/pause' && init?.method === 'POST') { const body = JSON.parse(String(init.body)); current = { ...current, status: 'paused', supplementaryInstructions: [...(current.supplementaryInstructions ?? []), { text: body.instructions, addedAt: '2026-12-14T00:00:01.000Z', source: 'pause' }] }; return current }
    if (path === '/workflows/run-1/resume' && init?.method === 'POST') { const body = JSON.parse(String(init.body)); current = { ...current, status: 'running', supplementaryInstructions: [...(current.supplementaryInstructions ?? []), { text: body.instructions, addedAt: '2026-12-14T00:00:02.000Z', source: 'resume' }] }; return current }
    return { ok: true }
  })
  const instructions = () => find(root, item => item.tag === 'textarea' && item.props.placeholder === '补充要求（可选）')!
  instructions().props['onUpdate:modelValue']('先核实依赖版本')
  await nextTick()
  find(root, item => item.tag === 'button' && text(item).includes('暂停'))!.props.onClick()
  await until(() => calls.some(call => call.path === '/workflows/run-1/pause'))
  await until(() => !!find(root, item => item.tag === 'button' && text(item).includes('恢复')))
  assert.match(text(root), /先核实依赖版本/)
  instructions().props['onUpdate:modelValue']('恢复时仅复查新增证据')
  await nextTick()
  find(root, item => item.tag === 'button' && text(item).includes('恢复'))!.props.onClick()
  await until(() => calls.some(call => call.path === '/workflows/run-1/resume'))
  await until(() => text(root).includes('恢复时仅复查新增证据'))
  assert.deepEqual(calls.find(call => call.path.endsWith('/pause'))!.body, { instructions: '先核实依赖版本' })
  assert.deepEqual(calls.find(call => call.path.endsWith('/resume'))!.body, { instructions: '恢复时仅复查新增证据' })
})

test('offline mode retains the last workflow and disables actions without polling', async t => {
  const intervals = new Map<number, () => void>()
  let nextInterval = 0
  t.mock.method(globalThis, 'setInterval', ((callback: () => void) => { const id = ++nextInterval; intervals.set(id, callback); return id as any }) as any)
  t.mock.method(globalThis, 'clearInterval', ((id: any) => { intervals.delete(Number(id)) }) as any)
  const { root, calls, online } = await panel(t, path => path === '/workflow-templates' ? { templates: [template] } : { workflows: [run] })
  const workflowReads = () => calls.filter(call => call.path.startsWith('/workflows?')).length
  const readsBeforeDisconnect = workflowReads()
  online.value = false
  await nextTick()
  for (const callback of intervals.values()) callback()
  await nextTick()
  assert.match(text(root), /Observed result/)
  assert.equal(intervals.size, 0)
  assert.equal(workflowReads(), readsBeforeDisconnect)
  assert.equal(find(root, item => item.tag === 'button' && item.props.class?.includes('danger') && text(item) === '取消')!.props.disabled, true)
  assert.equal(find(root, item => item.tag === 'button' && text(item) === '刷新')!.props.disabled, true)
})

test('saving a review recap is explicit, links the reviewer session and refreshes reviewable memory candidates', async t => {
  const attempt = { number: 1, requestId: 'req-2', sessionId: 'review-session', turnId: 'turn-2', engineId: 'openai', status: 'completed', startedAt: '2026-12-14T00:00:00.000Z', completedAt: '2026-12-14T00:00:01.000Z', error: null, result: '复核完成', usage: { inputTokens: 10, outputTokens: 5, cachedTokens: 0, costUsd: 0.01 }, routing: { requested: 'main', selected: 'main', model: 'gpt-5.6', reason: 'review' } }
  const reviewer = { ...run.nodes[1]!, id: 'review-2', kind: 'reviewer', title: '最终复核', status: 'completed', attempts: [attempt], sessionId: 'review-session', result: '目标完成，需保存复盘。', review: { verdict: 'approved', summary: '新补充的证据满足发布目标。', findings: [], round: 2 } }
  const completed = { ...run, id: 'goal-run', status: 'completed', templateId: goalTemplate.id, templateName: goalTemplate.name, nodes: [{ ...run.nodes[0]!, status: 'completed' }, reviewer], revisionRounds: 1 } as unknown as WorkflowRun
  const calls: { path: string; method: string; body: any }[] = []
  const { root } = await panel(t, (path, init) => {
    const method = init?.method ?? 'GET', body = init?.body ? JSON.parse(String(init.body)) : undefined
    calls.push({ path, method, body })
    if (path === '/workflow-templates') return { templates: [template, goalTemplate] }
    if (path.startsWith('/workflows?')) return { workflows: [completed] }
    if (path.startsWith('/memories?')) return []
    if (path === '/memories' && method === 'POST') return { id: 'memory-1', workspaceId: 'w', sessionId: 'review-session', title: body.title, content: body.content, sourceMessageId: null, createdAt: '2026-12-14T00:00:02.000Z' }
    if (path === '/memory-knowledge/discover' && method === 'POST') return { workspaceId: 'w', memories: [], candidates: [], layers: {} }
    return { ok: true }
  })
  await until(() => !!find(root, item => item.tag === 'button' && text(item).includes('保存复盘为项目记忆')))
  const save = find(root, item => item.tag === 'button' && text(item).includes('保存复盘为项目记忆'))!
  assert.equal(save.props.disabled, true, 'the recap must require explicit confirmation before it is saved')
  find(root, item => item.tag === 'input' && item.props.type === 'checkbox')!.props['onUpdate:modelValue'](true)
  await nextTick()
  save.props.onClick()
  await until(() => calls.some(call => call.path === '/memories' && call.method === 'POST'))
  await until(() => text(root).includes('已保存为项目记忆'))
  const memory = calls.find(call => call.path === '/memories' && call.method === 'POST')!
  assert.equal(memory.body.sessionId, 'review-session')
  assert.match(memory.body.content, /新补充的证据满足发布目标/)
  assert.match(memory.body.content, /来源工作流编号：goal-run/)
  assert.ok(calls.some(call => call.path === '/memory-knowledge/discover' && call.body.workspaceId === 'w'))
  assert.equal(calls.some(call => call.path.includes('/candidates/') && call.path.endsWith('/review')), false, 'discovery must leave existing candidate approval to the user')
})

test('an ambiguous recap save reconciles by workflow source before retrying and refreshes candidates', async t => {
  const attempt = { number: 1, requestId: 'req-3', sessionId: 'review-session', turnId: 'turn-3', engineId: 'openai', status: 'completed', startedAt: '2026-12-14T00:00:00.000Z', completedAt: '2026-12-14T00:00:01.000Z', error: null, result: '复核完成', usage: { inputTokens: 10, outputTokens: 5, cachedTokens: 0, costUsd: 0.01 }, routing: null }
  const reviewer = { ...run.nodes[1]!, id: 'review-2', kind: 'reviewer', title: '最终复核', status: 'completed', attempts: [attempt], sessionId: 'review-session', result: '目标完成。', review: { verdict: 'approved', summary: '证据已完整核验。', findings: [], round: 1 } }
  const completed = { ...run, id: 'goal-run', status: 'completed', nodes: [{ ...run.nodes[0]!, status: 'completed' }, reviewer], revisionRounds: 0 } as unknown as WorkflowRun
  const calls: { path: string; method: string; body: any }[] = []
  let persisted: Memory | null = null
  const { root } = await panel(t, (path, init) => {
    const method = init?.method ?? 'GET', body = init?.body ? JSON.parse(String(init.body)) : undefined
    calls.push({ path, method, body })
    if (path === '/workflow-templates') return { templates: [template] }
    if (path.startsWith('/workflows?')) return { workflows: [completed] }
    if (path.startsWith('/memories?')) return persisted ? [persisted] : []
    if (path === '/memories' && method === 'POST') {
      persisted = { id: 'memory-ambiguous', workspaceId: 'w', sessionId: body.sessionId, title: body.title, content: body.content, sourceMessageId: null, createdAt: '2026-12-14T00:00:02.000Z' }
      throw new Error('Network connection lost')
    }
    if (path === '/memory-knowledge/discover') return { workspaceId: 'w', memories: [], candidates: [], layers: {} }
    return { ok: true }
  })
  const save = () => find(root, item => item.tag === 'button' && text(item).includes('保存复盘为项目记忆'))!
  await until(() => !!save())
  find(root, item => item.tag === 'input' && item.props.type === 'checkbox')!.props['onUpdate:modelValue'](true)
  await nextTick()
  save().props.onClick()
  await until(() => text(root).includes('Network connection lost'))
  save().props.onClick()
  await until(() => text(root).includes('已保存为项目记忆'))
  assert.equal(calls.filter(call => call.path === '/memories' && call.method === 'POST').length, 1)
  assert.equal(calls.filter(call => call.path === '/memory-knowledge/discover').length, 1)
})

test('goal workflow exposes authorization and budget, and submits the selected policy', async t => {
  const created = { ...run, id: 'goal-policy-run', templateId: goalTemplate.id, templateName: goalTemplate.name, status: 'queued', policy: { ...DEFAULT_GOAL_POLICY } } as WorkflowRun
  const calls: { path: string; method: string; body: any }[] = []
  const { root } = await panel(t, (path, init) => {
    const method = init?.method ?? 'GET', body = init?.body ? JSON.parse(String(init.body)) : undefined
    calls.push({ path, method, body })
    if (path === '/workflow-templates') return { templates: [template, goalTemplate] }
    if (path.startsWith('/workflows?')) return { workflows: [] }
    if (path === '/workflows' && method === 'POST') return created
    return { ok: true }
  })
  const selector = find(root, item => item.tag === 'select' && item.children.some(child => child.props.value === goalTemplate.id))!
  selector.props['onUpdate:modelValue'](goalTemplate.id)
  await nextTick()
  assert.match(text(root), /执行授权/)
  assert.match(text(root), /最大尝试次数/)
  assert.match(text(root), /单次执行可能超过预算阈值/)
  const maxAttempts = find(root, item => item.tag === 'input' && item.props['aria-label'] === '最大尝试次数')!
  maxAttempts.props['onUpdate:modelValue']('7')
  find(root, item => item.tag === 'textarea' && item.props.placeholder === '描述希望团队共同核验的目标和范围')!.props['onUpdate:modelValue']('核验目标授权')
  await nextTick()
  const submit = find(root, item => item.tag === 'button' && text(item) === '创建并排队')!
  assert.equal(submit.props.disabled, true)
  const consent = find(root, item => item.tag === 'input' && item.props['aria-label'] === '确认授权目标执行')!
  consent.props['onUpdate:modelValue'](true)
  await nextTick()
  assert.equal(submit.props.disabled, false)
  submit.props.onClick()
  await until(() => calls.some(call => call.path === '/workflows' && call.method === 'POST'))
  const posted = calls.find(call => call.path === '/workflows' && call.method === 'POST')!.body
  assert.deepEqual(posted.policy, { maxAttempts: 7, maxTokens: 50000, allowDiagnostics: false, repairPlan: true, pauseAfterPlan: false })
})

test('resuming a policy pause replaces only the three adjustable budget fields', async t => {
  const paused = { ...run, status: 'paused', pauseReason: 'tokens', policy: { maxAttempts: 4, maxTokens: 2000, maxCostUsd: 2, reviewerEngineId: 'reviewer', allowDiagnostics: false, repairPlan: true, pauseAfterPlan: false, guidance: 'keep evidence bounded' } } as unknown as WorkflowRun
  const calls: { path: string; method: string; body: any }[] = []
  const { root } = await panel(t, (path, init) => {
    const method = init?.method ?? 'GET', body = init?.body ? JSON.parse(String(init.body)) : undefined
    calls.push({ path, method, body })
    if (path === '/workflow-templates') return { templates: [template, goalTemplate] }
    if (path.startsWith('/workflows?')) return { workflows: [paused] }
    if (path.endsWith('/resume')) return { ...paused, status: 'running' }
    return { ok: true }
  })
  await until(() => text(root).includes('已暂停'))
  assert.match(text(root), /用量阈值触发暂停/)
  const maxAttempts = find(root, item => item.tag === 'input' && item.props['aria-label'] === '恢复最大尝试次数')!
  maxAttempts.props['onUpdate:modelValue']('9')
  const resume = find(root, item => item.tag === 'button' && text(item).includes('恢复并附补充要求'))!
  resume.props.onClick()
  await until(() => calls.some(call => call.path.endsWith('/resume')))
  assert.deepEqual(calls.find(call => call.path.endsWith('/resume'))!.body, { policy: { maxAttempts: 9, maxTokens: 2000, maxCostUsd: 2 } })
})

test('resuming changes only edited role caps and clears a role cap when blanked', async t => {
  const paused = { ...run, templateId: goalTemplate.id, status: 'paused', pauseReason: 'role-attempts', policy: { maxAttempts: 5, roleMaxAttempts: { planner: 1, task: 2, reviewer: 3 } } } as WorkflowRun
  const calls: { path: string; method: string; body: any }[] = []
  const { root } = await panel(t, (path, init) => {
    const method = init?.method ?? 'GET', body = init?.body ? JSON.parse(String(init.body)) : undefined
    calls.push({ path, method, body })
    if (path === '/workflow-templates') return { templates: [template, goalTemplate] }
    if (path.startsWith('/workflows?')) return { workflows: [paused] }
    if (path.endsWith('/resume')) return { ...paused, status: 'running' }
    return { ok: true }
  })
  await until(() => text(root).includes('已暂停'))
  labeled(root, '恢复规划角色上限').props['onUpdate:modelValue']('4')
  labeled(root, '恢复复核角色上限').props['onUpdate:modelValue']('')
  await nextTick()
  button(root, '恢复并附补充要求').props.onClick()
  await until(() => calls.some(call => call.path.endsWith('/resume')))
  assert.deepEqual(calls.find(call => call.path.endsWith('/resume'))!.body, { policy: { maxAttempts: 5, roleMaxAttempts: { planner: 4, reviewer: null } } })
})

test('initial goal and run select the goal template and delivery slot receives the active run', async t => {
  const goalRun = { ...run, id: 'goal-initial', templateId: goalTemplate.id, templateName: goalTemplate.name, status: 'completed' } as WorkflowRun
  const { root } = await panel(t, path => path === '/workflow-templates' ? { templates: [template, goalTemplate] } : { workflows: [goalRun] }, true, { initialGoal: true, initialRunId: goalRun.id, delivery: true })
  await until(() => text(root).includes('目标执行与复核'))
  assert.match(text(root), /目标执行与复核/)
  assert.equal(find(root, item => item.props['data-workflow-id'] === goalRun.id)?.props['data-workflow-id'], goalRun.id)
  assert.match(text(root), /交付内容/)
  assert.equal(find(root, item => item.props['data-delivery-run'])?.props['data-delivery-run'], goalRun.id)
})

test('workflow editor explains byte, attempt, and independent replanning limits without fixed graph counts', async t => {
  const { root } = await panel(t, path => path === '/workflow-templates' ? { templates: [template, goalTemplate] } : { workflows: [] }, true, { initialGoal: true })
  const rendered = text(root)
  assert.doesNotMatch(rendered, /动态规划每轮最多 16 项|每个运行最多 48 个节点|模板最多 32 个初始节点/)
  assert.match(rendered, /16 KiB/)
  assert.match(rendered, /自动重规划最多 16 轮/)
  assert.match(rendered, /重规划、修复与复核均计入额度/)
  assert.equal(Number(labeled(root, '最大尝试次数').props.max), 40, 'larger graphs must not silently increase the existing attempt cap')
})

test('workflow editor saves templates with more than thirty-two nodes', async t => {
  const { root, calls } = await panel(t, (path, init) => {
    if (path === '/workflow-templates' && init?.method === 'POST') return { ...template, ...JSON.parse(String(init.body)), id: 'custom-oversized', builtin: false }
    return path === '/workflow-templates' ? { templates: [template] } : { workflows: [] }
  })
  find(root, item => item.tag === 'button' && text(item).includes('复制为自定义模板'))!.props.onClick()
  find(root, item => item.tag === 'input' && item.props.placeholder === '工作流名称')!.props['onUpdate:modelValue']('Oversized template')
  const nodes = Array.from({ length: 40 }, (_, index) => ({ id: 'node-' + index, kind: 'task', title: 'Node ' + index, prompt: 'Inspect', dependsOn: [], taskKind: 'analysis' }))
  labeled(root, '工作流节点 DAG JSON').props['onUpdate:modelValue'](JSON.stringify(nodes))
  await nextTick()

  button(root, '保存为新模板').props.onClick()
  await nextTick()

  const saved = calls.find(call => call.path === '/workflow-templates' && call.method === 'POST')
  assert.ok(saved, 'a valid template with more than thirty-two nodes should be submitted')
  assert.equal(saved.body.nodes.length, 40)
})

test('workflow policy normalization clamps invalid persisted values and preserves optional fields', () => {
  assert.deepEqual(normalizeWorkflowPolicy({ maxAttempts: 0, maxTokens: 999999999, maxCostUsd: -1, reviewerEngineId: 'reviewer', guidance: 'x'.repeat(2100) }), { maxAttempts: 1, maxTokens: 10000000, reviewerEngineId: 'reviewer', allowDiagnostics: false, repairPlan: true, pauseAfterPlan: false, guidance: 'x'.repeat(2000) })
})

test('goal tool policy enforces the server limit of eight capability IDs', () => {
  const eight = Array.from({ length: 8 }, (_, index) => `tool-${index}`)
  const allowed = readWorkflowPolicy({ ...policyDraft(), allowVerifiedTools: true, allowedCapabilityIds: eight })
  assert.equal(allowed.error, '')
  assert.equal(allowed.value?.allowedCapabilityIds?.length, 8)
  const nine = readWorkflowPolicy({ ...policyDraft(), allowVerifiedTools: true, allowedCapabilityIds: [...eight, 'tool-8'] })
  assert.equal(nine.value, null)
  assert.match(nine.error, /最多允许 8 个/)
  assert.equal(normalizeWorkflowPolicy({ ...DEFAULT_GOAL_POLICY, allowVerifiedTools: true, allowedCapabilityIds: [...eight, 'tool-8'] }).allowedCapabilityIds?.length, 8)
})

const goalField = (root: Element) => find(root, item => item.tag === 'textarea' && item.props.placeholder === '描述希望团队共同核验的目标和范围')!
const labeled = (root: Element, label: string) => find(root, item => item.props['aria-label'] === label)!
const button = (root: Element, label: string) => find(root, item => item.tag === 'button' && text(item) === label)!

test('goal roles and scoped authorization are editable and are recorded in the run summary', async t => {
  const reviewer = { ...engine, id: 'reviewer', name: 'Independent engine' }
  let created: WorkflowRun | undefined
  const { root, calls } = await panel(t, (path, init) => {
    if (path === '/workflow-templates') return { templates: [template, goalTemplate] }
    if (path.startsWith('/workflows?')) return { workflows: created ? [created] : [] }
    if (path === '/workflows' && init?.method === 'POST') { const body = JSON.parse(String(init.body)); return created = { ...run, ...body, id: 'configured-goal', templateName: goalTemplate.name, status: 'queued' } }
    return { ok: true }
  }, true, { initialGoal: true, engines: [engine, reviewer], preferredEngineId: reviewer.id })
  assert.ok(find(root, item => item.tag === 'select' && item.props['aria-label'] === '执行引擎'))
  assert.ok(labeled(root, '复核引擎'), 'the reviewer engine must be selected independently')
  labeled(root, '复核引擎').props['onUpdate:modelValue'](engine.id)
  assert.equal(!!labeled(root, '允许本机诊断'), false, 'new goals must not offer the retired diagnostic task')
  labeled(root, '允许修复无效规划').props['onUpdate:modelValue'](false)
  labeled(root, '规划后先暂停').props['onUpdate:modelValue'](true)
  labeled(root, '目标执行偏好').props['onUpdate:modelValue']('只核验有来源的证据')
  goalField(root).props['onUpdate:modelValue']('验证执行分工')
  labeled(root, '确认授权目标执行').props['onUpdate:modelValue'](true)
  await nextTick()
  button(root, '创建并排队').props.onClick()
  await until(() => calls.some(call => call.path === '/workflows' && call.method === 'POST'))
  const body = calls.find(call => call.path === '/workflows' && call.method === 'POST')!.body
  assert.equal(body.engineId, 'reviewer')
  assert.deepEqual(body.policy, { maxAttempts: 8, maxTokens: 50000, reviewerEngineId: 'openai', allowDiagnostics: false, repairPlan: false, pauseAfterPlan: true, guidance: '只核验有来源的证据' })
  await until(() => !!labeled(root, '本次目标授权摘要'))
  assert.match(text(labeled(root, '本次目标授权摘要')), /只核验有来源的证据/)
  assert.match(text(labeled(root, '本次目标授权摘要')), /Independent engine/)
})

test('goal creation validates quotas, requires actual authorization and permits omitted optional quotas', async t => {
  const { root, calls } = await panel(t, (path, init) => path === '/workflow-templates' ? { templates: [template, goalTemplate] } : init?.method === 'POST' ? { ...run, status: 'queued' } : { workflows: [] }, true, { initialGoal: true })
  goalField(root).props['onUpdate:modelValue']('不可绕过可见额度')
  await nextTick()
  await button(root, '创建并排队').props.onClick()
  assert.equal(calls.some(call => call.path === '/workflows' && call.method === 'POST'), false)
  labeled(root, '确认授权目标执行').props['onUpdate:modelValue'](true)
  labeled(root, '最大尝试次数').props['onUpdate:modelValue']('40.5')
  await nextTick()
  assert.equal(button(root, '创建并排队').props.disabled, true)
  await button(root, '创建并排队').props.onClick()
  assert.equal(calls.some(call => call.path === '/workflows' && call.method === 'POST'), false)
  labeled(root, '最大尝试次数').props['onUpdate:modelValue']('4')
  labeled(root, '最大 Token').props['onUpdate:modelValue']('')
  labeled(root, '最大费用 USD').props['onUpdate:modelValue']('')
  labeled(root, '确认授权目标执行').props['onUpdate:modelValue'](true)
  await nextTick()
  assert.equal(button(root, '创建并排队').props.disabled, false)
  button(root, '创建并排队').props.onClick()
  await until(() => calls.some(call => call.path === '/workflows' && call.method === 'POST'))
  assert.deepEqual(calls.find(call => call.path === '/workflows' && call.method === 'POST')!.body.policy, { maxAttempts: 4, allowDiagnostics: false, repairPlan: true, pauseAfterPlan: false })
})

test('changing any authorized goal input revokes the previous confirmation', async t => {
  const { root, calls } = await panel(t, (path, init) => path === '/workflow-templates' ? { templates: [template, goalTemplate] } : init?.method === 'POST' ? { ...run, status: 'queued' } : { workflows: [] }, true, { initialGoal: true })
  goalField(root).props['onUpdate:modelValue']('已确认的目标')
  labeled(root, '确认授权目标执行').props['onUpdate:modelValue'](true)
  await nextTick()
  assert.equal(button(root, '创建并排队').props.disabled, false)
  goalField(root).props['onUpdate:modelValue']('修改后的目标')
  await nextTick()
  assert.equal(button(root, '创建并排队').props.disabled, true)
  await button(root, '创建并排队').props.onClick()
  assert.equal(calls.some(call => call.path === '/workflows' && call.method === 'POST'), false)
})

test('saved goal preferences are applied explicitly and draft policies remain isolated by workspace', async t => {
  const storage = new MemoryStorage()
  const { root, calls, workspaceId, revision, online } = await panel(t, path => path === '/workflow-templates' ? { templates: [template, goalTemplate] } : { workflows: [] }, true, { initialGoal: true, localStorage: storage })
  labeled(root, '最大尝试次数').props['onUpdate:modelValue']('6')
  labeled(root, '目标执行偏好').props['onUpdate:modelValue']('工作区 A 偏好')
  await nextTick()
  button(root, '保存为本工作区偏好').props.onClick()
  await nextTick()
  labeled(root, '最大尝试次数').props['onUpdate:modelValue']('9')
  const reads = calls.length
  revision.value++
  await until(() => calls.length > reads)
  await nextTick()
  assert.equal(labeled(root, '最大尝试次数').value, '9', 'polling and refresh must preserve the live draft')
  workspaceId.value = 'other'
  await nextTick()
  await until(() => calls.some(call => call.path.includes('workspaceId=other')))
  assert.equal(Number(labeled(root, '最大尝试次数').value), 8)
  assert.equal(labeled(root, '目标执行偏好').value, '')
  labeled(root, '最大尝试次数').props['onUpdate:modelValue']('12')
  workspaceId.value = 'w'
  await nextTick()
  await until(() => Number(labeled(root, '最大尝试次数').value) === 9)
  button(root, '套用已保存偏好').props.onClick()
  await nextTick()
  assert.equal(Number(labeled(root, '最大尝试次数').value), 6)
  assert.equal(labeled(root, '目标执行偏好').value, '工作区 A 偏好')
  assert.equal(labeled(root, '确认授权目标执行').checked ?? labeled(root, '确认授权目标执行')._modelValue, false, 'loading preferences never grants authorization')
  online.value = false
  await nextTick()
  const beforeSave = calls.length
  button(root, '保存为本工作区偏好').props.onClick()
  await nextTick()
  assert.equal(calls.length, beforeSave, 'a local preference save works offline without contacting the host')
})

test('resuming with blank optional budgets removes them without changing role authorization', async t => {
  const paused = { ...run, templateId: goalTemplate.id, status: 'paused', pauseReason: 'cost', policy: { maxAttempts: 4, maxTokens: 100, maxCostUsd: 1, allowDiagnostics: false, reviewerEngineId: 'openai', repairPlan: false, pauseAfterPlan: true, guidance: 'keep scope' } } as WorkflowRun
  const { root, calls } = await panel(t, (path, init) => path === '/workflow-templates' ? { templates: [template, goalTemplate] } : path.endsWith('/resume') ? { ...paused, status: 'running' } : { workflows: [paused] })
  labeled(root, '恢复最大尝试次数').props['onUpdate:modelValue']('41')
  await nextTick()
  assert.equal(button(root, '恢复并附补充要求').props.disabled, true)
  await button(root, '恢复并附补充要求').props.onClick()
  assert.equal(calls.some(call => call.path.endsWith('/resume')), false)
  labeled(root, '恢复最大尝试次数').props['onUpdate:modelValue']('6')
  labeled(root, '恢复最大 Token').props['onUpdate:modelValue']('')
  labeled(root, '恢复最大费用 USD').props['onUpdate:modelValue']('')
  await nextTick()
  button(root, '恢复并附补充要求').props.onClick()
  await until(() => calls.some(call => call.path.endsWith('/resume')))
  assert.deepEqual(calls.find(call => call.path.endsWith('/resume'))!.body, { policy: { maxAttempts: 6 } })
})

test('initial run selection does not override a later history choice on refresh', async t => {
  const second = { ...run, id: 'second-run', title: 'Second goal', status: 'completed' } as WorkflowRun
  const { root, calls, revision } = await panel(t, path => path === '/workflow-templates' ? { templates: [template] } : { workflows: [run, second] }, true, { initialRunId: second.id })
  assert.ok(find(root, item => item.props['data-workflow-id'] === second.id))
  const firstChoice = find(root, item => item.tag === 'button' && item.props.class?.includes('wf-run-row') && text(item).includes('Release review'))!
  firstChoice.props.onClick()
  await nextTick()
  const count = calls.length
  revision.value++
  await until(() => calls.length > count)
  await nextTick()
  assert.ok(find(root, item => item.props['data-workflow-id'] === run.id))
})

test('an ambiguous authorized goal submission restores and retries the exact policy and idempotency key', async t => {
  const storage = new MemoryStorage()
  const original: { body: any }[] = []
  const first = await panel(t, (path, init) => {
    if (path === '/workflow-templates') return { templates: [template, goalTemplate] }
    if (path.startsWith('/workflows?')) return { workflows: [] }
    if (path === '/workflows' && init?.method === 'POST') { original.push({ body: JSON.parse(String(init.body)) }); throw new Error('Network connection lost') }
    return { ok: true }
  }, true, { initialGoal: true, localStorage: storage })
  goalField(first.root).props['onUpdate:modelValue']('幂等目标')
  labeled(first.root, '最大尝试次数').props['onUpdate:modelValue']('5')
  labeled(first.root, '确认授权目标执行').props['onUpdate:modelValue'](true)
  await nextTick()
  button(first.root, '创建并排队').props.onClick()
  await until(() => text(first.root).includes('Network connection lost'))
  assert.equal(original.length, 1)
  first.unmount()

  const restored = await panel(t, (path, init) => {
    if (path === '/workflow-templates') return { templates: [template, goalTemplate] }
    if (path.startsWith('/workflows?')) return { workflows: [] }
    if (path === '/workflows' && init?.method === 'POST') return { ...run, id: 'restored-goal', status: 'queued' }
    return { ok: true }
  }, true, { localStorage: storage })
  assert.equal(button(restored.root, '重试提交').props.disabled, false)
  button(restored.root, '重试提交').props.onClick()
  await until(() => restored.calls.some(call => call.path === '/workflows' && call.method === 'POST'))
  assert.deepEqual(restored.calls.find(call => call.path === '/workflows' && call.method === 'POST')!.body, original[0]!.body)
})
