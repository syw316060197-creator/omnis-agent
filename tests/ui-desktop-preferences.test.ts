import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { compileScript, compileTemplate, parse } from '@vue/compiler-sfc'
import ts from 'typescript'
import { createRenderer, nextTick } from 'vue'

type Node = { tag: string; text: string; props: Record<string, any>; children: Node[]; parent: Node | null; [key: string]: any }
const node = (tag: string, text = ''): Node => ({ tag, tagName: tag.toUpperCase(), text, props: {}, children: [], parent: null, style: {}, get options() { return this.children.filter((item: Node) => item.tag === 'option') }, getRootNode() { return { activeElement: null } }, addEventListener() {}, removeEventListener() {}, setAttribute() {}, removeAttribute() {}, focus() {} })
const renderer = createRenderer<Node, Node>({
  createElement: tag => node(tag), createText: text => node('#text', text), createComment: text => node('#comment', text),
  setText: (target, text) => { target.text = text }, setElementText: (target, text) => { target.text = text; target.children = [] },
  patchProp: (target, key, _previous, value) => { target.props[key] = value }, parentNode: target => target.parent, nextSibling: target => target.parent?.children[target.parent.children.indexOf(target) + 1] ?? null,
  insert(target, parent, anchor) { if (target.parent) target.parent.children.splice(target.parent.children.indexOf(target), 1); const index = anchor ? parent.children.indexOf(anchor) : -1; parent.children.splice(index < 0 ? parent.children.length : index, 0, target); target.parent = parent },
  remove(target) { if (target.parent) target.parent.children.splice(target.parent.children.indexOf(target), 1); target.parent = null },
})
const all = (root: Node): Node[] => [root, ...root.children.flatMap(all)]
const text = (root: Node): string => (root.tag === '#comment' ? '' : root.text) + root.children.map(text).join('')
const find = (root: Node, predicate: (item: Node) => boolean) => all(root).find(predicate)
const until = async (condition: () => boolean) => { for (let i = 0; i < 100 && !condition(); i++) await new Promise<void>(resolve => setImmediate(resolve)); assert.ok(condition(), 'desktop preferences did not settle') }
class FakeDocument { activeElement: unknown = null }
class FakeShadowRoot { activeElement: unknown = null }

async function panel(t: TestContext, bridge: Record<string, (...args: any[]) => any>) {
  const directory = await mkdtemp(join(tmpdir(), 'omnis-desktop-preferences-'))
  t.after(() => rm(directory, { force: true, recursive: true }))
  const filename = fileURLToPath(new URL('../src/ui/components/DesktopPreferences.vue', import.meta.url))
  const source = await readFile(filename, 'utf8'), { descriptor } = parse(source, { filename })
  const script = compileScript(descriptor, { id: filename })
  const template = compileTemplate({ source: descriptor.template!.content, filename, id: filename, compilerOptions: { bindingMetadata: script.bindings } })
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
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', { configurable: true, writable: true, value: { omnis: bridge } })
  t.after(() => previousWindow ? Object.defineProperty(globalThis, 'window', previousWindow) : Reflect.deleteProperty(globalThis, 'window'))
  for (const [key, value] of Object.entries({ Document: FakeDocument, ShadowRoot: FakeShadowRoot, document: new FakeDocument() })) {
    const previous = Object.getOwnPropertyDescriptor(globalThis, key)
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
    t.after(() => previous ? Object.defineProperty(globalThis, key, previous) : Reflect.deleteProperty(globalThis, key))
  }
  const value = await import(pathToFileURL(component).href + '?t=' + Math.random())
  const root = node('root'), app = renderer.createApp(value.default)
  app.mount(root); t.after(() => app.unmount())
  await until(() => !text(root).includes('正在读取'))
  await nextTick()
  return { root }
}

test('desktop preferences persist only after an explicit save and expose an explicit exit', async t => {
  const calls: string[] = []
  const current = { closeToTray: false, launchAtLogin: false, notifications: false }
  const { root } = await panel(t, {
    desktopPreferences: async () => ({ ...current }),
    updateDesktopPreferences: async value => { calls.push(JSON.stringify(value)); Object.assign(current, value); return { ...current } },
    exitDesktop: async () => { calls.push('exit') },
  })
  assert.match(text(root), /默认关闭/)
  assert.doesNotMatch(text(root), /尚未保存/)
  const checkboxes = all(root).filter(item => item.tag === 'input' && item.props.type === 'checkbox')
  checkboxes[0]!.props['onUpdate:modelValue'](true)
  await nextTick()
  assert.equal(calls.length, 0)
  assert.match(text(root), /尚未保存/)
  find(root, item => item.tag === 'button' && text(item).includes('保存桌面设置'))!.props.onClick()
  await until(() => calls.length === 1)
  await until(() => text(root).includes('设置已保存'))
  assert.doesNotMatch(text(root), /尚未保存/)
  assert.deepEqual(JSON.parse(calls[0]!), { closeToTray: true, launchAtLogin: false, notifications: false })
  find(root, item => item.tag === 'button' && text(item).includes('退出并停止'))!.props.onClick()
  await until(() => calls.includes('exit'))
})
