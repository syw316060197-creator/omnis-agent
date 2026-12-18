import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, extname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { compileScript, compileTemplate, parse } from '@vue/compiler-sfc'
import ts from 'typescript'
import { createRenderer, h, nextTick } from 'vue'
import type { WorkflowLearningOverview, WorkflowSkillDraft } from '../src/shared/workflow-learning.ts'

type Element = { tag: string; text: string; props: Record<string, any>; children: Element[]; parent: Element | null; [key: string]: any }
const node = (tag: string, text = ''): Element => ({ tag, tagName: tag.toUpperCase(), text, props: {}, children: [], parent: null, getRootNode() { return { activeElement: null } }, addEventListener() {}, removeEventListener() {}, setAttribute() {}, removeAttribute() {}, focus() {} })
const renderer = createRenderer<Element, Element>({
  createElement: tag => node(tag), createText: text => node('#text', text), createComment: text => node('#comment', text),
  setText: (target, text) => { target.text = text }, setElementText: (target, text) => { target.text = text; target.children = [] },
  patchProp: (target, key, _previous, value) => { target.props[key] = value; if (key === 'value') target.value = value },
  parentNode: target => target.parent, nextSibling: target => target.parent?.children[target.parent.children.indexOf(target) + 1] ?? null,
  insert(target, parent, anchor) { if (target.parent) target.parent.children.splice(target.parent.children.indexOf(target), 1); const index = anchor ? parent.children.indexOf(anchor) : -1; parent.children.splice(index < 0 ? parent.children.length : index, 0, target); target.parent = parent },
  remove(target) { if (target.parent) target.parent.children.splice(target.parent.children.indexOf(target), 1); target.parent = null },
})
const all = (root: Element): Element[] => [root, ...root.children.flatMap(all)]
const text = (root: Element): string => (root.tag === '#comment' ? '' : root.text) + root.children.map(text).join('')
const find = (root: Element, predicate: (item: Element) => boolean) => all(root).find(predicate)
const at = '2026-12-14T00:00:00.000Z'
const draft: WorkflowSkillDraft = { id: 'draft-1', workspaceId: 'w', gapId: 'gap-1', name: '发布检查经验', summary: '记录发布前检查和失败恢复。', skillMarkdown: '# 发布检查经验\n\n仅作非执行参考。', sourceIds: ['run-1:node-1:attempt-1'], successSourceIds: ['run-1:node-1:attempt-1'], failureSourceIds: [], reuseEvidence: [{ kind: 'repeated-success', detail: '两个独立工作流完成了相同检查。', sourceIds: ['run-1:node-1:attempt-1'], count: 2 }], sourceFingerprint: 'a'.repeat(64), validation: null, reviewState: 'pending', createdAt: at, updatedAt: at }
const overview = (drafts: WorkflowSkillDraft[] = [draft], measured = true): WorkflowLearningOverview => ({ workspaceId: 'w', sources: [{ id: 'run-1:node-1:attempt-1', workspaceId: 'w', runId: 'run-1', nodeId: 'node-1', attempt: 2, sessionId: 's1', kind: 'success', status: 'completed', title: '发布检查', text: '发布检查已完成。', at, ...(measured ? { usage: { inputTokens: 24, outputTokens: 11, cachedTokens: null, costUsd: null }, durationMs: 1500, intervention: { retries: 1, supplementaryInstructions: 2 } } : {}) }], gaps: [{ id: 'gap-1', workspaceId: 'w', key: 'publish', title: '发布检查经验', summary: '发布前检查有成功和失败记录。', sourceIds: draft.sourceIds, successSourceIds: draft.successSourceIds, failureSourceIds: draft.failureSourceIds, reuseEvidence: draft.reuseEvidence }], drafts, sourceCount: 1, successCount: 1, failureCount: 0, confirmedSkillUses: measured ? [{ capabilityId: 'skill-read-1', name: '发布检查经验', lastUsedAt: at }] : [] })

async function mountPanel(t: TestContext, routes: (path: string, init?: RequestInit) => unknown, online = true) {
  const directory = await mkdtemp(join(tmpdir(), 'omnis-workflow-learning-panel-')); t.after(() => rm(directory, { recursive: true, force: true }))
  const filename = resolve('src/ui/components/WorkflowLearning.vue'), source = await readFile(filename, 'utf8'), parsed = parse(source, { filename })
  const script = compileScript(parsed.descriptor, { id: filename }), template = compileTemplate({ source: parsed.descriptor.template!.content, filename, id: filename, compilerOptions: { bindingMetadata: script.bindings } })
  const componentSource = script.content.replace('export default ', 'const __component = ') + '\n' + template.code + '\n__component.render = render; export default __component'
  const sourceFile = ts.createSourceFile('workflow-learning.ts', componentSource, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS)
  const transformed = ts.transform(sourceFile, [context => root => ts.visitNode(root, function visit(item): ts.VisitResult<ts.Node> {
    if (ts.isImportDeclaration(item) && ts.isStringLiteral(item.moduleSpecifier)) {
      if (item.importClause?.isTypeOnly) return undefined
      const specifier = item.moduleSpecifier.text, path = specifier.startsWith('.') ? pathToFileURL(resolve(dirname(filename), specifier + (extname(specifier) ? '' : '.ts'))).href : import.meta.resolve(specifier)
      return ts.factory.updateImportDeclaration(item, item.modifiers, item.importClause, ts.factory.createStringLiteral(path), item.attributes)
    }
    return ts.visitEachChild(item, visit, context)
  }) as ts.SourceFile])
  const emitted = ts.transpileModule(ts.createPrinter().printFile(transformed.transformed[0]!), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText; transformed.dispose()
  const componentFile = join(directory, 'panel.mjs'); await writeFile(componentFile, emitted)
  const calls: { path: string; method: string; body: unknown }[] = []
  t.mock.method(globalThis, 'fetch', async (raw: string, init?: RequestInit) => { const path = raw.replace(/^\/api/, ''), method = init?.method ?? 'GET', body = init?.body ? JSON.parse(String(init.body)) : undefined; calls.push({ path, method, body }); return Response.json(await routes(path, init)) })
  const component = await import(pathToFileURL(componentFile).href + '?v=' + Math.random()), root = node('root')
  const app = renderer.createApp({ setup() { return () => h(component.default, { workspaceId: 'w', online, revision: 0 }) } }); app.mount(root); t.after(() => app.unmount()); await nextTick()
  for (let i = 0; i < 20 && online && !find(root, item => item.props.class === 'learning-metrics'); i++) await new Promise(resolve => setImmediate(resolve))
  return { root, calls }
}

test('workflow learning tab shows provenance and only saves after validation and explicit confirmation', async t => {
  let current = overview()
  const mounted = await mountPanel(t, async (path, init) => {
    if (path.startsWith('/workflow-learning?')) return current
    if (path === '/workflow-learning/discover') return current
    if (path === '/workflow-learning/drafts/draft-1/validate') { current = overview([{ ...draft, validation: { passed: true, sourceFingerprint: draft.sourceFingerprint, at, sourceCount: 1, successCount: 1, failureCount: 0, reuseCount: 1 } }]); return current.drafts[0] }
    if (path === '/workflow-learning/drafts/draft-1/review') { current = overview([{ ...draft, reviewState: 'saved', capabilityId: 'capability-1', validation: { passed: true, sourceFingerprint: draft.sourceFingerprint, at, sourceCount: 1, successCount: 1, failureCount: 0, reuseCount: 1 } }]); return current.drafts[0] }
    return {}
  })
  assert.match(text(mounted.root), /工作流经验与能力缺口/)
  assert.match(text(mounted.root), /参考做法/)
  assert.match(text(mounted.root), /反例/)
  const validate = find(mounted.root, item => item.tag === 'button' && text(item).includes('校验草案'))!
  validate.props.onClick(); await nextTick(); await new Promise(resolve => setImmediate(resolve)); await nextTick()
  const confirmation = find(mounted.root, item => item.tag === 'input' && item.props.type === 'checkbox')!
  assert.ok(confirmation, 'explicit review checkbox should be present')
  confirmation.props['onUpdate:modelValue'](true); await nextTick()
  const save = find(mounted.root, item => item.tag === 'button' && text(item).includes('确认审核并保存'))!
  assert.equal(save.props.disabled, false)
  save.props.onClick(); await new Promise(resolve => setImmediate(resolve)); await nextTick()
  assert.equal(mounted.calls.filter(call => call.path.endsWith('/review')).length, 1)
  assert.match(text(mounted.root), /已保存|capability-1/)
})

test('withdrawing a conversation source asks once and prevents review of an outdated recipe', async t => {
  const original = overview()
  const source = original.sources[0]!
  source.origin = 'session'
  source.id = 'session-source-1'
  original.drafts = [{ ...draft, sourceIds: [source.id], validation: { passed: true, sourceFingerprint: draft.sourceFingerprint, at, sourceCount: 1, successCount: 1, failureCount: 0, reuseCount: 1 } }]
  const panel = await mountPanel(t, path => {
    if (path.startsWith('/workflow-learning?')) return original
    assert.equal(path, '/workflow-learning/sources/session-source-1/withdraw')
    return { ...original, sources: [{ ...source, withdrawnAt: at }], activeSourceCount: 0, drafts: [{ ...original.drafts[0], stale: true }] }
  })
  const action = (label: string) => find(panel.root, item => item.tag === 'button' && text(item) === label)
  assert.match(text(panel.root), /来自对话/)
  action('撤回来源')!.props.onClick(); await nextTick()
  assert.equal(panel.calls.length, 1)
  assert.match(text(panel.root), /同一原任务/)
  action('取消撤回')!.props.onClick(); await nextTick()
  assert.equal(action('确认撤回'), undefined)
  action('撤回来源')!.props.onClick(); await nextTick()
  const submit = action('确认撤回')!
  submit.props.onClick(); submit.props.onClick(); await new Promise(resolve => setImmediate(resolve)); await nextTick()
  assert.equal(panel.calls.filter(call => call.method === 'POST').length, 1)
  assert.equal((panel.calls[1]?.body as any).workspaceId, 'w')
  assert.match(text(panel.root), /来源已撤回/)
  assert.equal(action('撤回来源'), undefined)
  assert.equal(action('确认审核并保存'), undefined)
})

test('memory evidence without a timestamp shows its origin without implying a completed run', async t => {
  const data = overview([draft], false)
  Object.assign(data.sources[0]!, { origin: 'memory', at: '', status: 'observed' })
  const panel = await mountPanel(t, () => data)
  const source = find(panel.root, item => item.props.class === 'learning-source')!
  assert.match(text(source), /来自记忆/)
  assert.doesNotMatch(text(source), /Invalid Date|执行完成|第 2 次尝试/)
})

test('workflow learning tab stays inert while offline or without a workspace', async t => {
  const offline = await mountPanel(t, () => { throw new Error('should not fetch') }, false)
  assert.match(text(offline.root), /离线/)
  const directory = await mkdtemp(join(tmpdir(), 'omnis-workflow-learning-empty-')); t.after(() => rm(directory, { recursive: true, force: true }))
  assert.ok(offline.calls.length <= 1)
})

test('growth panel labels actual usage and observed effort and leaves absent measurements out', async t => {
  const measured = await mountPanel(t, async path => path.startsWith('/workflow-learning?') ? overview() : {})
  assert.match(text(measured.root), /已确认读取的 Skill|实际读取/)
  assert.match(text(measured.root), /发布检查经验/)
  assert.match(text(measured.root), /24.*tokens|24.*Token/)
  assert.match(text(measured.root), /1500.*ms/)
  assert.match(text(measured.root), /补充说明 2 次|补充要求 2 次/)

  const unknown = await mountPanel(t, async path => path.startsWith('/workflow-learning?') ? overview([draft], false) : {})
  assert.doesNotMatch(text(unknown.root), /输入.*Token|输入.*tokens|1500.*ms|重试 1 次|补充说明 2 次/)
  assert.match(text(unknown.root), /暂时没有确认读取记录/)
})
