import assert from 'node:assert/strict'
import test from 'node:test'
import type { TestContext } from 'node:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { compileScript, compileTemplate, parse } from '@vue/compiler-sfc'
import { createRenderer, nextTick } from 'vue'
import ts from 'typescript'
import { WindowsDesktopAutomation, type WindowsAutomationRequest, type WindowsAutomationRunner } from '../src/desktop/windows-automation.js'
import type { DesktopControlRef, DesktopWindowTarget } from '../src/shared/types.js'

type RenderNode = { tag: string; text: string; props: Record<string, any>; children: RenderNode[]; parent: RenderNode | null; [key: string]: any }
const makeNode = (tag: string, text = ''): RenderNode => ({ tag, tagName: tag.toUpperCase(), text, props: {}, children: [], parent: null, get options() { return this.children.filter((item: RenderNode) => item.tag === 'option') }, getRootNode() { return { activeElement: null } }, addEventListener() {}, removeEventListener() {}, setAttribute() {}, removeAttribute() {} })
const renderer = createRenderer<RenderNode, RenderNode>({
  createElement: tag => makeNode(tag), createText: text => makeNode('#text', text), createComment: text => makeNode('#comment', text),
  setText: (target, text) => { target.text = text }, setElementText: (target, text) => { target.text = text; target.children = [] },
  patchProp: (target, key, _previous, value) => { target.props[key] = value; if (key === 'value') target.value = value },
  parentNode: target => target.parent, nextSibling: target => target.parent?.children[target.parent.children.indexOf(target) + 1] ?? null,
  insert(target, parent, anchor) { if (target.parent) target.parent.children.splice(target.parent.children.indexOf(target), 1); const index = anchor ? parent.children.indexOf(anchor) : -1; parent.children.splice(index < 0 ? parent.children.length : index, 0, target); target.parent = parent },
  remove(target) { if (target.parent) target.parent.children.splice(target.parent.children.indexOf(target), 1); target.parent = null },
})
const allNodes = (root: RenderNode): RenderNode[] => [root, ...root.children.flatMap(allNodes)]
const renderText = (root: RenderNode): string => (root.tag === '#comment' ? '' : root.text) + root.children.map(renderText).join('')
const waitUntil = async (condition: () => boolean) => { for (let count = 0; count < 100 && !condition(); count++) await new Promise<void>(resolve => setImmediate(resolve)); assert.ok(condition(), 'desktop handoff did not settle') }

async function loadHandoffComponent(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'omnis-desktop-handoff-'))
  t.after(() => rm(directory, { force: true, recursive: true }))
  const filename = fileURLToPath(new URL('../src/ui/components/DesktopHandoff.vue', import.meta.url)), target = join(directory, 'handoff.mjs')
  const { descriptor } = parse(await readFile(filename, 'utf8'), { filename })
  const compiled = compileScript(descriptor, { id: filename })
  const template = compileTemplate({ source: descriptor.template!.content, filename, id: filename, compilerOptions: { bindingMetadata: compiled.bindings } })
  const source = ts.createSourceFile('handoff.ts', `${compiled.content.replace('export default ', 'const __component = ')}\n${template.code}\n__component.render = render; export default __component`, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS)
  const transformed = ts.transform(source, [context => root => ts.visitNode(root, function visit(item): ts.VisitResult<ts.Node> {
    if (ts.isImportDeclaration(item) && ts.isStringLiteral(item.moduleSpecifier)) {
      if (item.importClause?.isTypeOnly) return undefined
      const specifier = item.moduleSpecifier.text
      const path = specifier.startsWith('.') ? pathToFileURL(resolve(dirname(filename), specifier.endsWith('.ts') ? specifier : `${specifier}.ts`)).href : import.meta.resolve(specifier)
      return ts.factory.updateImportDeclaration(item, item.modifiers, item.importClause, ts.factory.createStringLiteral(path), item.attributes)
    }
    return ts.visitEachChild(item, visit, context)
  }) as ts.SourceFile])
  const emitted = ts.transpileModule(ts.createPrinter().printFile(transformed.transformed[0]!), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText
  transformed.dispose(); await writeFile(target, emitted)
  return (await import(pathToFileURL(target).href)).default
}

function withDesktopBridge(t: TestContext, omnis: Record<string, (...args: any[]) => any>) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { omnis } })
  t.after(() => { if (previous) Object.defineProperty(globalThis, 'window', previous); else Reflect.deleteProperty(globalThis, 'window') })
}

function installRendererDocument(t: TestContext) {
  const globals = { Document: class {}, ShadowRoot: class {}, document: { activeElement: null } }
  const previous = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  t.after(() => { for (const [key, descriptor] of previous) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key) } })
}

const target: DesktopWindowTarget = { id: '51:8192', title: 'Fixture editor', processName: 'fixture-editor' }
const field: DesktopControlRef = { id: 3, label: 'Message editor', role: 'text' }

function fixture(confirmed: boolean) {
  const requests: WindowsAutomationRequest[] = []
  const confirmations: string[] = []
  const runner: WindowsAutomationRunner = {
    run: async request => {
      requests.push(request)
      if (request.action === 'snapshot') return { target, controls: [field] }
      return { ok: true }
    },
  }
  const automation = new WindowsDesktopAutomation(runner, async detail => {
    confirmations.push(detail)
    return confirmed
  })
  return { automation, requests, confirmations }
}

test('cross-app handoff previews its destination and exact multiline text in a local confirmation', async () => {
  const { automation, requests, confirmations } = fixture(true)
  const title = '网页摘录：可见内容'
  const text = '第一段内容\n第二段内容'

  await automation.handoff(target, field, title, text)

  assert.equal(confirmations.length, 1)
  assert.match(confirmations[0]!, /Fixture editor/)
  assert.match(confirmations[0]!, /Message editor/)
  assert.match(confirmations[0]!, /网页摘录：可见内容/)
  assert.match(confirmations[0]!, /第一段内容\n第二段内容/)
  assert.deepEqual(requests, [
    { action: 'snapshot', target },
    { action: 'handoff', target, control: field, text },
  ])
})

test('rejecting the native handoff confirmation performs no text action', async () => {
  const { automation, requests, confirmations } = fixture(false)

  await assert.rejects(automation.handoff(target, field, '文稿', '不会写入'), /取消/i)

  assert.equal(confirmations.length, 1)
  assert.equal(requests.some(request => request.action === 'handoff'), false)
})

test('handoff requires a safe text field, a title, and bounded printable text', async () => {
  const { automation, requests, confirmations } = fixture(true)

  await assert.rejects(automation.handoff(target, { id: 4, label: 'Send', role: 'button' }, '摘录', '正文'), /desktop control/i)
  await assert.rejects(automation.handoff(target, field, ' ', '正文'), /title/i)
  await assert.rejects(automation.handoff(target, field, '摘录', ''), /empty/i)
  await assert.rejects(automation.handoff(target, field, '摘录', 'a'.repeat(512 * 1024 + 1)), /512|limit|long/i)
  await assert.rejects(automation.handoff(target, field, '摘录', '正文\u0000内容'), /control|printable/i)

  assert.equal(confirmations.length, 0)
  assert.deepEqual(requests, [])
})

test('shared handoff previews the selected window and editable excerpt, then uses only the desktop bridge', async t => {
  installRendererDocument(t)
  const Component = await loadHandoffComponent(t)
  const selected: DesktopWindowTarget = { id: 'opaque-window', title: 'Fixture editor', processName: 'fixture-editor' }
  const control: DesktopControlRef = { id: 8, label: 'Body field', role: 'text' }
  const calls: unknown[][] = []
  let httpCalls = 0
  withDesktopBridge(t, {
    desktopWindows: async () => [selected],
    desktopControls: async target => { assert.equal((target as DesktopWindowTarget).id, selected.id); return [control] },
    desktopHandoff: async (...args) => { calls.push(args) },
  })
  t.mock.method(globalThis, 'fetch', async () => { httpCalls++; throw new Error('Handoff must stay on desktop IPC') })

  const root = makeNode('root'), app = renderer.createApp(Component, { title: '网页摘录', text: '摘录原文\n第二行' })
  app.mount(root); t.after(() => app.unmount())
  const view = app._instance!.setupState as any
  await view.openHandoff()
  view.selectedWindowId = selected.id
  await view.selectWindow()
  view.selectedControlKey = `${control.id}:${control.role}`
  view.content = '用户确认后的摘要\n保留第二行'
  await nextTick()

  assert.match(renderText(root), /Fixture editor/)
  assert.match(renderText(root), /Body field/)
  assert.equal(allNodes(root).find(item => item.tag === 'textarea')?.value, '用户确认后的摘要\n保留第二行')
  await view.handoff()

  assert.deepEqual(calls, [[selected, control, '网页摘录', '用户确认后的摘要\n保留第二行']])
  assert.equal(httpCalls, 0)
  assert.match(view.notice, /已交接/)
})

test('shared handoff shows a native refusal and never falls back to an HTTP write', async t => {
  installRendererDocument(t)
  const Component = await loadHandoffComponent(t)
  const selected: DesktopWindowTarget = { id: 'opaque-window', title: 'Fixture editor', processName: 'fixture-editor' }
  const control: DesktopControlRef = { id: 8, label: 'Body field', role: 'text' }
  let handoffCalls = 0, httpCalls = 0
  withDesktopBridge(t, {
    desktopWindows: async () => [selected],
    desktopControls: async () => [control],
    desktopHandoff: async () => { handoffCalls++; throw new Error('本机操作已取消') },
  })
  t.mock.method(globalThis, 'fetch', async () => { httpCalls++; throw new Error('No remote fallback') })

  const app = renderer.createApp(Component, { title: '文稿', text: '草稿正文' })
  app.mount(makeNode('root')); t.after(() => app.unmount())
  const view = app._instance!.setupState as any
  await view.openHandoff()
  view.selectedWindowId = selected.id
  await view.selectWindow()
  view.selectedControlKey = `${control.id}:${control.role}`
  await view.handoff()

  assert.equal(handoffCalls, 1)
  assert.equal(httpCalls, 0)
  assert.match(view.error, /取消/)
  assert.equal(view.notice, '')
})
