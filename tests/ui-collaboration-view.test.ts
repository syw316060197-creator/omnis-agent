import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { compileScript, compileTemplate, parse } from '@vue/compiler-sfc'
import ts from 'typescript'
import { createRenderer, nextTick } from 'vue'
import type { Bootstrap, Turn } from '../src/shared/types.ts'
import type { CollaborationDetail, CollaborationStage } from '../src/shared/collaboration.ts'

type Node = { tag: string; text: string; props: Record<string, any>; children: Node[]; parent: Node | null; [key: string]: any }
const node = (tag: string, text = ''): Node => ({ tag, tagName: tag.toUpperCase(), text, props: {}, children: [], parent: null, style: {}, get options() { return this.children.filter((item: Node) => item.tag === 'option') }, getRootNode() { return { activeElement: null } }, addEventListener() {}, removeEventListener() {}, setAttribute() {}, removeAttribute() {}, scrollTo() {}, focus() {} })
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
const until = async (condition: () => boolean) => { for (let i = 0; i < 100 && !condition(); i++) await new Promise<void>(resolve => setImmediate(resolve)); assert.ok(condition(), 'rendered UI fixture did not settle') }

async function currentComponent(t: TestContext, name: string, realChildren: string[] = []) {
  const directory = await mkdtemp(join(tmpdir(), 'omnis-collaboration-view-'))
  t.after(() => rm(directory, { force: true, recursive: true }))
  async function compile(filename: string): Promise<string> {
    const target = join(directory, `${filename.replace(/[^a-z0-9]/gi, '_')}.mjs`)
    const { descriptor } = parse(await readFile(filename, 'utf8'), { filename })
    const result = compileScript(descriptor, { id: filename })
    const template = compileTemplate({ source: descriptor.template!.content, filename, id: filename, compilerOptions: { bindingMetadata: result.bindings } })
    const imports = [...result.content.matchAll(/(?:from\s*|import\s*)['"]([^'"]+\.vue)['"]/g)]
    const children = new Map<string, string>()
    for (const match of imports) if (realChildren.some(child => match[1]!.endsWith(child))) children.set(match[1]!, await compile(resolve(dirname(filename), match[1]!)))
    const source = ts.createSourceFile('component.ts', `${result.content.replace('export default ', 'const __component = ')}\n${template.code}\n__component.render = render; export default __component`, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS)
    const transformed = ts.transform(source, [context => root => ts.visitNode(root, function visit(item): ts.VisitResult<ts.Node> {
      if (ts.isImportDeclaration(item) && ts.isStringLiteral(item.moduleSpecifier)) {
        if (item.importClause?.isTypeOnly) return undefined
        const specifier = item.moduleSpecifier.text
        if (specifier.endsWith('.vue') && !children.has(specifier)) {
          const name = item.importClause?.name
          return name ? ts.factory.createVariableStatement(undefined, ts.factory.createVariableDeclarationList([ts.factory.createVariableDeclaration(name, undefined, undefined, ts.factory.createObjectLiteralExpression([ts.factory.createPropertyAssignment('render', ts.factory.createArrowFunction(undefined, undefined, [], undefined, ts.factory.createToken(ts.SyntaxKind.EqualsGreaterThanToken), ts.factory.createNull()))]))], ts.NodeFlags.Const)) : undefined
        }
        const path = children.has(specifier) ? pathToFileURL(children.get(specifier)!).href : specifier.startsWith('.') ? pathToFileURL(resolve(dirname(filename), specifier + (extname(specifier) ? '' : '.ts'))).href : import.meta.resolve(specifier)
        return ts.factory.updateImportDeclaration(item, item.modifiers, item.importClause, ts.factory.createStringLiteral(path), item.attributes)
      }
      return ts.visitEachChild(item, visit, context)
    }) as ts.SourceFile])
    const emitted = ts.transpileModule(ts.createPrinter().printFile(transformed.transformed[0]!), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText
    transformed.dispose(); await writeFile(target, emitted)
    return target
  }
  return (await import(pathToFileURL(await compile(fileURLToPath(new URL(`../src/ui/${name}`, import.meta.url)))).href)).default
}
const usage = { inputTokens: null, outputTokens: 4, cachedTokens: null, costUsd: null }
const parent: Turn = { id: 'parent-root', sessionId: 'session', prompt: 'Review current project', engineId: 'codex', taskKind: 'analysis', collaboration: true, status: 'running', clientRequestId: 'root-request', usage, createdAt: '2026-12-11T00:00:00Z', startedAt: '2026-12-11T00:00:00Z', completedAt: null, error: null }
const stage = (id: string, kind: CollaborationStage['kind'], status: CollaborationStage['status'], overrides: Partial<CollaborationStage> = {}): CollaborationStage => ({ id, turnId: parent.id, kind, ordinal: 0, title: id, prompt: 'Internal task prompt must stay out of display', result: '', status, usage, error: null, createdAt: '2026-12-11T00:00:00Z', startedAt: null, completedAt: null, ...overrides })
const evidence: CollaborationDetail = { turnId: parent.id, phase: 'waiting', createdAt: '', startedAt: null, deadlineAt: null, stages: [stage('planner', 'plan', 'completed', { result: '{"tasks":[{"title":"Safety review"}]}' }), stage('child-ok', 'child', 'completed', { title: 'Safety review', result: '<script>untrusted result</script>' }), stage('child-error', 'child', 'failed', { ordinal: 1, title: 'Read review', error: 'Read fixture failed' }), stage('synthesis', 'synthesis', 'queued')] }

test('analysis collaboration control is opt-in and sends selected analysis behavior from the actual App', async t => {
  const App = await currentComponent(t, 'App.vue', ['CollaborationPanel.vue'])
  const session = { id: 'session', workspaceId: 'workspace', title: 'Session', engineId: 'codex', archived: false, createdAt: '2026-12-11T00:00:00Z', updatedAt: '2026-12-11T00:00:00Z' }
  const bootstrap: Bootstrap = { workspaces: [{ id: 'workspace', name: 'Fixture', path: '/fixture', isGit: true, createdAt: '' }], sessions: [session], engines: [{ id: 'codex', name: 'Codex', ready: true, description: '', capabilities: { steer: false, tools: true, write: true, fileWrite: true, shellExec: true, projectRead: true, textDelegation: true } }, { id: 'claude', name: 'Claude Code', ready: true, description: '', capabilities: { steer: false, tools: true, write: true, fileWrite: true, shellExec: true, projectRead: true, nativeChat: true, textDelegation: true } }, { id: 'openai', name: 'OpenAI', ready: true, description: '', capabilities: { steer: false, tools: true, write: false, projectRead: true, textDelegation: true } }], settings: { dataDir: '/fixture', maxParallel: 1, autoArchiveDays: 7, openaiBaseUrl: '', openaiModel: 'analysis-default', apiKeyConfigured: false, codexModel: '', delegationEngines: ['claude'], maxCollaborationTasks: 0, delegationTokenBudget: 25000, host: '', port: 1 }, stats: { queued: 0, running: 0, completed: 0, assetBytes: 0 } }
  const location = { pathname: '/', search: '' }
  const globals = { window: Object.assign(new EventTarget(), { location, history: { pushState(_state: unknown, _title: string, path: string) { const url = new URL(path, 'http://fixture'); location.pathname = url.pathname; location.search = url.search } }, innerWidth: 390 }), document: { activeElement: null, querySelector: () => null }, Document: class {}, ShadowRoot: class {}, localStorage: { getItem: () => null, setItem() {} }, EventSource: class { static OPEN = 1; readyState = 1; close() {} } }
  const previous = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  const submitted: any[] = []
  const commands: string[] = []
  let visibleTurns: Turn[] = []
  let visibleMessages: { id: string; sessionId: string; turnId: string; role: 'user' | 'assistant'; content: string; createdAt: string }[] = []
  t.mock.method(globalThis, 'fetch', async (path: string, init?: RequestInit) => {
    if (path === '/api/auth') return Response.json({ authenticated: true })
    if (path === '/api/bootstrap') return Response.json(bootstrap)
    if (path.startsWith('/api/evolution?')) return Response.json({ traces: [] })
    if (path === '/api/sessions/session/turns') { submitted.push(JSON.parse(String(init!.body))); return Response.json(parent) }
    if (path === '/api/sessions/session') return Response.json({ session, turns: visibleTurns, messages: visibleMessages })
    if (path === '/api/turns/parent-root/collaboration') return Response.json(evidence)
    if (path === '/api/turns/parent-root/cancel' || path === '/api/turns/parent-root/retry') { commands.push(path); return Response.json(parent) }
    throw new Error(`Unexpected API ${path}`)
  })
  const root = node('root'), app = renderer.createApp(App); app.mount(root)
  t.after(() => { app.unmount(); for (const [key, descriptor] of previous) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key) } })
  const view = app._instance!.setupState as any
  await until(() => view.detail?.session.id === session.id && !view.loadingSession)
  assert.equal(view.workspaceId, session.workspaceId, 'startup restores the latest active session in its workspace')
  const select = find(root, item => item.props['aria-label'] === '任务类型')!
  assert.ok(find(select, item => item.tag === 'option' && item.props.value === 'analysis'), 'analysis must be selectable')
  select.props['onUpdate:modelValue']('coding'); await nextTick()
  assert.equal(view.taskKind, 'coding', 'coding controls appear only after the user chooses coding explicitly')
  const options = find(root, item => item.props['aria-label'] === '任务设置')!
  assert.ok(options, 'composer exposes task settings')
  await options.props.onClick(); await nextTick()
  const automaticCheckbox = find(root, item => item.props.type === 'checkbox' && item.props['aria-label'] === '启用自动协作')!
  assert.ok(automaticCheckbox, 'automatic collaboration must be visible for a supported native main tool')
  assert.equal(automaticCheckbox.props.disabled, false)
  automaticCheckbox.props['onUpdate:modelValue'](true); await nextTick()
  assert.equal(view.autoDelegate, true, 'automatic collaboration is user opt-in')
  const codingCheckbox = find(root, item => item.props.type === 'checkbox' && item.props['aria-label'] === '启用协作编码')
  assert.ok(codingCheckbox, 'Codex coding in a Git workspace must offer collaboration opt-in')
  assert.match(text(root), /干净.{0,12}Git|Git.{0,12}干净/)
  assert.match(text(root), /集成分支/)
  assert.match(text(root), /不会自动(?:检出|切换)/)
  assert.match(text(root), /额外模型调用/)
  codingCheckbox!.props['onUpdate:modelValue'](true); await nextTick()
  assert.equal(view.autoDelegate, false, 'enabling manual coding collaboration clears automatic delegation')
  select.props['onUpdate:modelValue']('analysis'); await nextTick()
  const checkbox = find(root, item => item.props.type === 'checkbox' && item.props['aria-label'] === '启用协作分析')!
  assert.ok(checkbox, 'analysis must offer the collaboration checkbox')
  assert.equal(view.collaboration, false)
  checkbox.props['onUpdate:modelValue'](true)
  await nextTick()
  assert.ok(find(root, item => item.props['aria-label'] === '子分析引擎'), 'analysis must allow an optional child engine')
  assert.ok(find(root, item => item.props['aria-label'] === '子分析模型（可选）'), 'analysis must allow an optional child model override')
  assert.ok(find(root, item => item.props['aria-label'] === '允许子分析继续追问'), 'analysis collaboration must offer opt-in nested delegation')
  assert.equal(view.nestedAnalysis, false)
  find(root, item => item.props['aria-label'] === '允许子分析继续追问')!.props['onUpdate:modelValue'](true)
  await nextTick()
  find(root, item => item.props['aria-label'] === '子分析引擎')!.props['onUpdate:modelValue']('openai')
  find(root, item => item.props['aria-label'] === '子分析模型（可选）')!.props['onUpdate:modelValue']('analysis-v3')
  view.prompt = 'Analyze fixture'
  view.connection = 'offline'
  await view.send(); await nextTick()
  assert.equal(submitted.length, 0, 'keyboard submission must not enqueue offline')
  assert.equal(view.prompt, 'Analyze fixture')
  view.connection = 'online'
  await view.send(); await nextTick()
  assert.equal(submitted[0]?.taskKind, 'analysis'); assert.equal(submitted[0]?.collaboration, true)
  assert.equal(submitted[0]?.childEngineId, 'openai'); assert.equal(submitted[0]?.childModel, 'analysis-v3')
  assert.equal(submitted[0]?.nestedAnalysis, true)
  visibleTurns = [parent]
  visibleMessages = [{ id: 'request-message', sessionId: 'session', turnId: parent.id, role: 'user', content: parent.prompt, createdAt: parent.createdAt }]
  await view.app.refresh(); await nextTick()
  await until(() => text(root).includes('Safety review'))
  assert.equal(all(root).filter(item => item.props['data-turn-id'] === parent.id).length, 1)
  const showAgents = find(root, item => item.props['aria-label'] === '查看子智能体')
  assert.ok(showAgents, 'a collaboration can open its child work beside the conversation')
  showAgents.props.onClick(); await nextTick()
  const side = find(root, item => item.tag === 'aside' && item.props['aria-label'] === '子智能体')!
  assert.ok(side); assert.match(text(side), /Safety review/); assert.match(text(side), /Read review/)
  assert.equal(all(root).filter(item => item.props['data-stage-id'] === 'child-ok').length, 1, 'each stage has one interactive copy')
  find(side, item => item.props['aria-label'] === '关闭子智能体')!.props.onClick(); await nextTick()
  assert.equal(find(root, item => item.tag === 'aside' && item.props['aria-label'] === '子智能体'), undefined)
  assert.ok(find(root, item => item.props['data-stage-id'] === 'child-ok'), 'closing the side panel returns evidence to conversation')
  visibleTurns = [{ ...parent, status: 'completed' }]
  visibleMessages.push({ id: 'answer-message', sessionId: 'session', turnId: parent.id, role: 'assistant', content: 'Integrated final answer', createdAt: parent.createdAt })
  await view.app.refresh(); await nextTick()
  await until(() => all(root).filter(item => item.props['data-turn-id'] === parent.id).length === 1)
  const answer = find(root, item => item.props.id === 'message-answer-message')!
  assert.ok(find(answer, item => item.props['data-turn-id'] === parent.id), 'completed evidence stays under its parent answer')
  visibleTurns = [parent]; await view.app.refresh(); await nextTick()
  await find(root, item => item.tag === 'button' && text(item) === '取消协作')!.props.onClick()
  await until(() => commands.length === 1)
  await until(() => view.turnBusy === null)
  visibleTurns = [{ ...parent, status: 'failed' }]; await view.app.refresh(); await nextTick()
  await find(root, item => item.tag === 'button' && text(item) === '重试协作')!.props.onClick()
  await until(() => commands.length === 2)
  assert.deepEqual(commands, ['/api/turns/parent-root/cancel', '/api/turns/parent-root/retry'])
})

test('collaboration panel shows stage evidence safely, bounds large results, and emits parent-only cancel and retry', async t => {
  const Panel = await currentComponent(t, 'components/CollaborationPanel.vue')
  const actions: string[] = [], root = node('root')
  const app = renderer.createApp(Panel, { turn: { ...parent, childEngineId: 'openai', childModel: 'analysis-v3' }, detail: evidence, onCancel: () => actions.push('cancel-parent'), onRetry: () => actions.push('retry-parent') }); app.mount(root)
  t.after(() => app.unmount())
  assert.match(text(root), /协作分析/); assert.match(text(root), /规划/); assert.match(text(root), /子分析/); assert.match(text(root), /汇总/)
  assert.match(text(root), /子分析：OpenAI · analysis-v3/)
  assert.match(text(root), /Safety review/); assert.match(text(root), /Read fixture failed/)
  assert.equal(find(root, item => item.tag === 'script'), undefined)
  assert.match(text(root), /<script>untrusted result<\/script>/)
  assert.equal(text(root).includes('Internal task prompt must stay out of display'), false)
  const child = find(root, item => item.tag === 'details' && item.props['data-stage-id'] === 'child-ok')!
  assert.ok(child); assert.ok(find(child, item => item.tag === 'summary')); assert.ok(find(child, item => item.tag === 'pre'))
  find(root, item => item.tag === 'button' && text(item) === '取消协作')!.props.onClick()
  assert.deepEqual(actions, ['cancel-parent'])
  app._instance!.props.turn = { ...parent, status: 'failed' }
  app._instance!.props.detail = { ...evidence, stages: [stage('large-child', 'child', 'completed', { result: 'a'.repeat(33000) })] }
  await nextTick()
  assert.ok(text(root).includes('已截断'))
  assert.ok(text(root).length < 33200)
  find(root, item => item.tag === 'button' && text(item) === '重试协作')!.props.onClick()
  assert.deepEqual(actions, ['cancel-parent', 'retry-parent'])
})

test('coding collaboration labels worktrees and displays authoritative branch and commit metadata', async t => {
  const Panel = await currentComponent(t, 'components/CollaborationPanel.vue')
  const codingTurn = { ...parent, taskKind: 'coding' as const }
  const child = Object.assign(stage('coding-child', 'child', 'completed', { title: 'Implement parser', result: 'Changed parser and added coverage.' }), {
    worktree: 'C:/work/omnis/child-1', branch: 'agent/parser', baseCommit: 'base123', commit: 'commit456',
  }) as CollaborationStage
  const root = node('root'), app = renderer.createApp(Panel, { turn: codingTurn, detail: { ...evidence, stages: [child] } }); app.mount(root)
  t.after(() => app.unmount())
  assert.match(text(root), /协作编码/)
  assert.match(text(root), /编码子任务进行中/)
  assert.match(text(root), /独立工作树/)
  assert.match(text(root), /C:\/work\/omnis\/child-1/)
  assert.match(text(root), /agent\/parser/)
  assert.match(text(root), /base123/)
  assert.match(text(root), /commit456/)
  assert.match(text(root), /Changed parser and added coverage\./)
})

test('nested analysis evidence displays the actual follow-up question, result, and status', async t => {
  const Panel = await currentComponent(t, 'components/CollaborationPanel.vue')
  const delegated = Object.assign(stage('nested-child', 'child', 'completed', { title: 'Trace import path', result: 'Root answer.' }), {
    delegation: { question: 'Which module owns parsing?', result: 'The parser module owns it.', status: 'failed' as const, error: 'Read-only tool timed out.' },
  }) as CollaborationStage
  const root = node('root'), app = renderer.createApp(Panel, { turn: { ...parent, nestedAnalysis: true }, detail: { ...evidence, stages: [delegated] } }); app.mount(root)
  t.after(() => app.unmount())
  assert.match(text(root), /可继续追问 1 次/)
  assert.match(text(root), /只读追问/)
  assert.match(text(root), /Which module owns parsing\?/)
  assert.match(text(root), /The parser module owns it\./)
  assert.match(text(root), /Read-only tool timed out\./)
  assert.match(text(root), /失败/)
})

test('automatic coding shows the actual stage tool and text-only delegation without claiming child worktrees', async t => {
  const Panel = await currentComponent(t, 'components/CollaborationPanel.vue')
  const root = node('root'), app = renderer.createApp(Panel, { turn: { ...parent, taskKind: 'coding', autoDelegate: true, delegationEngines: ['claude'], maxTasks: 0 }, detail: { ...evidence, stages: [stage('auto-child', 'child', 'completed', { engineId: 'claude', title: 'Independent review', usage: { ...usage, cachedTokens: 23 } })] } }); app.mount(root)
  t.after(() => app.unmount())
  assert.match(text(root), /自动协作/)
  assert.match(text(root), /文本|文字/)
  assert.match(text(root), /Claude Code/)
  assert.match(text(root), /缓存 23/)
  assert.match(text(root), /不限制|不限/)
  assert.doesNotMatch(text(root), /1–2|最多 2|编码子任务进行中|独立工作树中的编码子任务/)
})

test('native session state is visible only for an observed native receipt and distinguishes fresh and resumed sessions', async t => {
  const Panel = await currentComponent(t, 'components/NativeSessionStatus.vue')
  const observed = { ...parent, nativeSession: { resumed: true, model: 'claude-fixture', updatedAt: '2026-12-15T00:00:00Z' } }
  const root = node('root'), app = renderer.createApp(Panel, { turn: observed }); app.mount(root)
  t.after(() => app.unmount())
  assert.match(text(root), /已续接/); assert.match(text(root), /claude-fixture/)
  app._instance!.props.turn = { ...observed, nativeSession: { ...observed.nativeSession, resumed: false } }; await nextTick()
  assert.match(text(root), /新会话/); assert.doesNotMatch(text(root), /已续接/)
  app._instance!.props.turn = parent; await nextTick()
  assert.equal(text(root), '')
})

test('partial collaboration exposes required gaps, dependency receipts and retry reuse', async t => {
  const Panel = await currentComponent(t, 'components/CollaborationPanel.vue')
  const source = stage('required-source', 'child', 'failed', { taskId: 'source', required: true, title: 'Original source', error: 'Missing approved original' })
  const dependent = stage('dependent', 'child', 'failed', { dependsOn: ['source'], blockedBy: ['source'], materialScope: 'Approved excerpt', deliverable: 'Cited totals' })
  const retained = stage('retained', 'child', 'completed', { reusedFrom: { turnId: 'old-turn', stageId: 'old-stage' }, result: 'Preserved checked receipt' })
  const root = node('root'), app = renderer.createApp(Panel, { turn: { ...parent, status: 'completed', autoDelegate: true, collaborationOutcome: 'partial' }, detail: { ...evidence, phase: 'completed', outcome: 'partial', totalUsage: { inputTokens: 12, outputTokens: 6, cachedTokens: null, costUsd: null }, stages: [source, dependent, retained] } }); app.mount(root)
  t.after(() => app.unmount())
  assert.match(text(root), /部分完成|部分结果/)
  assert.match(text(root), /必要|必需/)
  assert.match(text(root), /依赖.*Original source/s)
  assert.match(text(root), /Approved excerpt/); assert.match(text(root), /Cited totals/)
  assert.match(text(root), /沿用|复用/); assert.match(text(root), /12/); assert.match(text(root), /未知/)
  assert.doesNotMatch(text(root), /已验证并合并|所有步骤成功/)
})
