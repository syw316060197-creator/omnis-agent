import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, extname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { compileScript, compileTemplate, parse } from '@vue/compiler-sfc'
import ts from 'typescript'
import { createRenderer, h, nextTick, ref } from 'vue'
import type { TaskKind } from '../src/shared/types.ts'
import type { TaskIntentDraft } from '../src/shared/task-intent.ts'
import { createTaskIntentDraft, inferTaskIntent, normalizeTaskIntentSources, isProjectAnalysisRequest } from '../src/ui/task-intent.ts'
import { defaultTaskKind } from '../src/ui/workbench.ts'
import { documentDrafts } from '../src/ui/documents.ts'
import { stageTaskIntentDocument } from '../src/ui/task-intent.ts'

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

async function mountIntent(t: import('node:test').TestContext, initialGoal: string, codingAvailable = true) {
  const directory = await mkdtemp(join(tmpdir(), 'omnis-intent-panel-'))
  t.after(() => rm(directory, { force: true, recursive: true }))
  const filename = resolve('src/ui/components/TaskIntentComposer.vue')
  const source = await readFile(filename, 'utf8'), { descriptor } = parse(source, { filename })
  const script = compileScript(descriptor, { id: filename })
  const templateCode = compileTemplate({ source: descriptor.template!.content, filename, id: filename, compilerOptions: { bindingMetadata: script.bindings, hoistStatic: false } })
  const componentSource = script.content.replace('export default ', 'const __component = ') + '\n' + templateCode.code + '\n__component.render = render; export default __component'
  const sourceFile = ts.createSourceFile('intent.ts', componentSource, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS)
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
  const componentFile = join(directory, 'intent.mjs'); await writeFile(componentFile, emitted)
  const component = await import(pathToFileURL(componentFile).href + '?t=' + Math.random())
  const goal = ref(initialGoal), mode = ref('smart'), workspaceId = ref('workspace-a'), handoffs: unknown[] = [], root = node('root')
  const panel = ref<any>()
  const app = renderer.createApp({ setup() { return () => h(component.default, {
    ref: panel, goal: goal.value, mode: mode.value, workspaceId: workspaceId.value, workspaceName: 'Alpha', sessionId: 'session-a',
    taskKind: 'conversation', engineId: 'openai', engineName: 'OpenAI', sources: [{ name: 'notes.md', content: 'source text' }],
    codingAvailable, onUpdate: undefined, 'onUpdate:mode': (value: string) => { mode.value = value }, onHandoff: (value: unknown) => handoffs.push(value),
  }, { goal: () => h('textarea', { 'aria-label': '任务内容', value: goal.value }) }) } })
  app.mount(root); t.after(() => app.unmount())
  await nextTick()
  return { root, goal, mode, workspaceId, handoffs, panel }
}

test('intent routing stays local, deterministic, and draft-only across entry modes', () => {
  assert.deepEqual(inferTaskIntent('', 'smart'), {
    target: 'chat', label: '对话', reason: '没有足够信息时保留普通对话。', requiresReview: false,
  })
  assert.equal(inferTaskIntent('每天 09:00 检查项目风险', 'smart').target, 'schedule')
  assert.equal(inferTaskIntent('把这些要点整理成一份项目总结文稿', 'smart').target, 'document')
  assert.equal(inferTaskIntent('修复项目里的登录 bug', 'smart').target, 'coding')
  assert.equal(inferTaskIntent('先拆解目标，再分步核验并复核结论', 'autonomous').target, 'workflow')
  assert.equal(inferTaskIntent('每天检查，并整理成文稿', 'quick').target, 'chat')
  assert.equal(inferTaskIntent('修复项目里的登录 bug', 'smart').requiresReview, true)
})

test('new model work defaults to a read-only conversation, while local stays diagnostic', () => {
  assert.equal(defaultTaskKind('codex'), 'conversation')
  assert.equal(defaultTaskKind('openai'), 'conversation')
  assert.equal(defaultTaskKind('local'), 'diagnostic')
})

test('intent draft copies bounded text materials and keeps scope, budget, and delivery editable', () => {
  const sources = [{ name: 'notes.md', content: '原始资料' }]
  const input = {
    mode: 'autonomous' as const,
    target: 'workflow' as const,
    goal: '核验发布目标',
    sources,
    scope: { workspaceId: 'workspace-a', sessionId: 'session-a', taskKind: 'analysis' as TaskKind, engineId: 'openai' },
    budget: { maxAttempts: 4, maxTokens: 12000, maxCostUsd: 2 },
    delivery: 'workflow' as const,
  }
  const draft: TaskIntentDraft = createTaskIntentDraft(input)
  sources[0]!.content = 'mutated after handoff'
  assert.equal(draft.sources[0]!.content, '原始资料')
  assert.deepEqual(draft.scope, input.scope)
  assert.deepEqual(draft.budget, input.budget)
  assert.equal(draft.delivery, 'workflow')
})

test('workflow overrides survive task-center handoff as per-run routing and policy settings', () => {
  const draft = createTaskIntentDraft({
    mode: 'autonomous', target: 'workflow', goal: '复核发布准备', sources: [],
    scope: { workspaceId: 'workspace-a', sessionId: null, taskKind: 'analysis', engineId: 'openai' },
    budget: { maxAttempts: 5, maxTokens: 20000 }, delivery: 'workflow',
    workflow: {
      roleEngines: { planner: { engineId: 'openai', model: 'planner-v2' }, reviewer: { engineId: 'codex' } },
      adaptiveReplanning: true, earlyFinish: false,
    },
  })
  assert.deepEqual(draft.workflow, {
    roleEngines: { planner: { engineId: 'openai', model: 'planner-v2' }, reviewer: { engineId: 'codex' } },
    adaptiveReplanning: true, earlyFinish: false,
  })
})

test('reviewed document handoff stages the full report without copying unrelated sources', () => {
  const report = 'reviewed report\n'.repeat(9000)
  const draft = createTaskIntentDraft({
    mode: 'autonomous', target: 'document', goal: '打开复核报告', sources: [{ name: 'unrelated.md', content: 'do not copy this' }],
    scope: { workspaceId: 'workspace-doc', sessionId: 'session-doc', taskKind: 'analysis', engineId: 'openai' },
    delivery: 'document',
    document: { title: '复核报告', content: report, sourceSessionId: 'session-doc', sourceMessageId: 'message-doc' },
  })
  const staged = stageTaskIntentDocument(draft, 'draft-doc', 'workspace-doc', 'session-doc')
  const store = documentDrafts()
  const key = store.key('workspace-doc', 'session-doc', 'source:message-doc')
  const saved = store.get(key)!
  assert.equal(saved.content, report)
  assert.equal(saved.title, '复核报告')
  assert.equal(saved.snapshot, null)
  assert.ok(staged.sourceMessage)
  assert.equal(staged.sourceMessage.id, 'message-doc')
  assert.equal(saved.content.includes('do not copy this'), false)
})

test('project reads require an explicit request for the selected project, and no contrary instructions', () => {
  for (const goal of ['分析这个项目', '请帮我查看当前仓库的目录结构', '检查本项目的依赖']) assert.equal(isProjectAnalysisRequest(goal), true, goal)
  for (const goal of ['如何分析这个项目', '别查看当前仓库', '不要读取代码，只分析这个项目', '能帮我分析一个项目吗', '请翻译“分析这个项目”', '这段代码是什么意思', '记住：分析这个项目时先看说明', '只看附件，分析这个项目']) assert.equal(isProjectAnalysisRequest(goal), false, goal)
})

test('only schedule handoffs carry the exact managed asset identity', () => {
  const source = { name: 'a.md', content: 'A', assetId: 'a', assetVersion: 3 }
  const draft = createTaskIntentDraft({ mode: 'smart', target: 'schedule', goal: '每周汇总', sources: [source], scope: { workspaceId: 'w', sessionId: 's', taskKind: 'analysis', engineId: 'openai' }, delivery: 'schedule' })
  assert.deepEqual(draft.sources, [source])
  assert.deepEqual(normalizeTaskIntentSources([source]), [{ name: 'a.md', content: 'A' }])
})

test('intent sources enforce text limits before a workflow handoff', () => {
  assert.deepEqual(normalizeTaskIntentSources([{ name: 'a.md', content: 'A' }]), [{ name: 'a.md', content: 'A' }])
  assert.throws(() => normalizeTaskIntentSources(Array.from({ length: 5 }, (_, index) => ({ name: `${index}.md`, content: '' }))), /4/)
  assert.throws(() => normalizeTaskIntentSources([{ name: 'big.md', content: '中'.repeat(33000) }]), /64 KiB/)
  assert.throws(() => normalizeTaskIntentSources([{ name: 'a.md', content: 'a'.repeat(64 * 1024) }, { name: 'b.md', content: 'b'.repeat(64 * 1024) }, { name: 'c.md', content: 'c' }]), /128 KiB/)
})

test('task intent card summarizes editable scope and opens a reviewed schedule draft without saving it', async t => {
  const { root, handoffs, panel } = await mountIntent(t, '每天 09:00 检查项目风险', true)
  assert.equal(panel.value.review, true)
  assert.equal(find(root, item => item.tag === 'button'), undefined)
  panel.value.openHandoff()
  await nextTick()
  assert.equal(handoffs.length, 1)
  assert.equal((handoffs[0] as any).target, 'schedule')
  assert.equal((handoffs[0] as any).draft.goal, '每天 09:00 检查项目风险')
  assert.deepEqual((handoffs[0] as any).draft.sources, [{ name: 'notes.md', content: 'source text' }])
})

test('ordinary conversation keeps the typed goal out of the task review card', async t => {
  const goal = '请解释这段文字'
  assert.equal(inferTaskIntent(goal, 'smart').target, 'chat')
  const { root } = await mountIntent(t, goal, true)
  assert.equal(find(root, item => item.props['aria-label'] === '任务草稿卡片'), undefined)
  assert.equal(text(root).includes(goal), false)
})

test('task input keeps its accessible label without a duplicate visible heading', async t => {
  const { root } = await mountIntent(t, '', true)
  assert.ok(find(root, item => item.tag === 'textarea' && item.props['aria-label'] === '任务内容'))
  assert.equal(text(root).includes('任务内容'), false)
})

test('document draft does not echo a long task prompt into its review card', async t => {
  const goal = `撰写一份文稿：${'补充材料和背景说明。'.repeat(80)}`
  assert.equal(inferTaskIntent(goal, 'smart').target, 'document')
  const { root } = await mountIntent(t, goal, true)
  assert.match(text(root), /撰写文稿/)
  assert.equal(text(root).includes(goal), false)
})

test('coding opens a permission review without authorizing writes even on a ready worktree', async t => {
  const { panel, handoffs } = await mountIntent(t, '修复项目里的登录 bug', true)
  panel.value.openHandoff()
  assert.equal((handoffs[0] as any).target, 'coding')
  assert.equal((handoffs[0] as any).authorization, undefined)
})
test('route override survives punctuation but never leaks to a different workspace', async t => {
  const { root, panel, goal, workspaceId } = await mountIntent(t, '每天九点提醒我')
  find(root, item => item.props['aria-label'] === '任务路线')!.props['onUpdate:modelValue']('chat')
  goal.value += '。'
  await nextTick()
  assert.equal(panel.value.target, 'chat')
  workspaceId.value = 'workspace-b'
  await nextTick()
  assert.equal(panel.value.target, 'schedule')
})
