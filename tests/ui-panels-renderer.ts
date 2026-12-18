import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, extname, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import type { TestContext } from 'node:test'
import { compileScript, compileTemplate, parse } from '@vue/compiler-sfc'
import ts from 'typescript'
import { createRenderer, h, nextTick } from 'vue'

export type Element = { tag: string; text: string; props: Record<string, any>; children: Element[]; parent: Element | null; [key: string]: any }
export const node = (tag: string, text = ''): Element => ({ tag, tagName: tag.toUpperCase(), text, props: {}, style: {}, children: [], parent: null, get options() { return this.children.filter((item: Element) => item.tag === 'option') }, getRootNode() { return { activeElement: null } }, addEventListener() {}, removeEventListener() {}, setAttribute() {}, removeAttribute() {}, focus() { if (globalThis.document instanceof FakeDocument) globalThis.document.activeElement = this } })
export const all = (root: Element): Element[] => [root, ...root.children.flatMap(all)]
export const text = (root: Element): string => (root.tag === '#comment' ? '' : root.text) + root.children.map(text).join('')
export const find = (root: Element, predicate: (item: Element) => boolean) => all(root).find(predicate)
export const labeled = (root: Element, label: string): Element => { const found = find(root, item => item.props['aria-label'] === label); assert.ok(found, `missing field ${label}`); return found }
export const button = (root: Element, label: string): Element => { const found = find(root, item => item.tag === 'button' && text(item) === label); assert.ok(found, `missing button ${label}`); return found }
export const until = async (condition: () => boolean) => { for (let i = 0; i < 180 && !condition(); i++) await new Promise<void>(resolve => setImmediate(resolve)); assert.ok(condition(), 'UI did not settle') }
const renderer = createRenderer<Element, Element>({
  querySelector: selector => selector === 'body' ? (globalThis.document as any).body : null,
  createElement: tag => node(tag), createText: text => node('#text', text), createComment: text => node('#comment', text),
  setText: (target, text) => { target.text = text }, setElementText: (target, text) => { target.text = text; target.children = [] },
  patchProp: (target, key, _previous, value) => { target.props[key] = value; if (key === 'value') { target.value = value; target._value = value } },
  parentNode: target => target.parent, nextSibling: target => target.parent?.children[target.parent.children.indexOf(target) + 1] ?? null,
  insert(target, parent, anchor) { if (target.parent) target.parent.children.splice(target.parent.children.indexOf(target), 1); const index = anchor ? parent.children.indexOf(anchor) : -1; parent.children.splice(index < 0 ? parent.children.length : index, 0, target); target.parent = parent },
  remove(target) { if (target.parent) target.parent.children.splice(target.parent.children.indexOf(target), 1); target.parent = null },
})

class MemoryStorage {
  data = new Map<string, string>()
  getItem(key: string) { return this.data.get(key) ?? null }
  setItem(key: string, value: string) { this.data.set(key, value) }
  removeItem(key: string) { this.data.delete(key) }
}
class FakeDocument extends EventTarget { activeElement: unknown = null; body = node('body') }
class FakeShadowRoot { activeElement: unknown = null }

/** Compile real Vue components for the same lightweight renderer used by the existing UI tests. */
export async function mountComponent(t: TestContext, relativePath: string, props: () => Record<string, unknown>, routes: (path: string, init?: RequestInit) => unknown = () => ({})) {
  const directory = await mkdtemp(join(tmpdir(), 'omnis-panels-ui-'))
  const compiled = new Map<string, string>()
  async function compile(filename: string): Promise<string> {
    const known = compiled.get(filename)
    if (known) return known
    const output = join(directory, `component-${compiled.size}.mjs`)
    compiled.set(filename, output)
    const source = await readFile(filename, 'utf8'), { descriptor } = parse(source, { filename })
    const script = compileScript(descriptor, { id: filename })
    const templateCode = compileTemplate({ source: descriptor.template!.content, filename, id: filename, compilerOptions: { bindingMetadata: script.bindings, hoistStatic: false } })
    assert.deepEqual(templateCode.errors, [])
    const importPaths = new Map<string, string>()
    for (const item of ts.createSourceFile(filename, script.content, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS).statements) {
      if (!ts.isImportDeclaration(item) || !ts.isStringLiteral(item.moduleSpecifier) || item.importClause?.isTypeOnly) continue
      const specifier = item.moduleSpecifier.text
      if (specifier.endsWith('.vue')) importPaths.set(specifier, pathToFileURL(await compile(resolve(dirname(filename), specifier))).href)
    }
    const componentSource = script.content.replace('export default ', 'const __component = ') + '\n' + templateCode.code + '\n__component.render = render; export default __component'
    const sourceFile = ts.createSourceFile('component.ts', componentSource, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS)
    const transformed = ts.transform(sourceFile, [context => root => ts.visitNode(root, function visit(item): ts.VisitResult<ts.Node> {
      if (ts.isImportDeclaration(item) && ts.isStringLiteral(item.moduleSpecifier)) {
        if (item.importClause?.isTypeOnly) return undefined
        const specifier = item.moduleSpecifier.text
        if (specifier.endsWith('.css')) return undefined
        const path = importPaths.get(specifier) ?? (specifier.startsWith('.') ? pathToFileURL(resolve(dirname(filename), specifier + (extname(specifier) ? '' : '.ts'))).href : import.meta.resolve(specifier))
        return ts.factory.updateImportDeclaration(item, item.modifiers, item.importClause, ts.factory.createStringLiteral(path), item.attributes)
      }
      return ts.visitEachChild(item, visit, context)
    }) as ts.SourceFile])
    await writeFile(output, ts.transpileModule(ts.createPrinter().printFile(transformed.transformed[0]!), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText)
    transformed.dispose()
    return output
  }
  const calls: { path: string; method: string; body: any }[] = []
  let pendingFetches = 0
  t.mock.method(globalThis, 'fetch', async (raw: string | URL | Request, init?: RequestInit) => {
    const path = String(raw).replace(/^\/api/, ''), method = init?.method ?? 'GET', body = init?.body ? JSON.parse(String(init.body)) : undefined
    calls.push({ path, method, body })
    pendingFetches++
    try { return Response.json(await routes(path, init)) }
    finally { pendingFetches-- }
  })
  const previousGlobals = new Map<string, PropertyDescriptor | undefined>()
  for (const [key, value] of Object.entries({ Document: FakeDocument, ShadowRoot: FakeShadowRoot, document: new FakeDocument(), localStorage: new MemoryStorage(), window: new EventTarget() })) {
    previousGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key))
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  }
  const component = await import(pathToFileURL(await compile(resolve(relativePath))).href)
  const root = node('root'), app = renderer.createApp({ setup() { return () => h(component.default, props()) } })
  app.config.errorHandler = (cause, _instance, info) => { console.error('Component error:', info, cause) }
  app.mount(root)
  const settle = async () => { for (let i = 0; i < 100 && pendingFetches; i++) await new Promise<void>(resolve => setImmediate(resolve)); await new Promise<void>(resolve => setImmediate(resolve)); await nextTick() }
  t.after(async () => {
    await settle()
    app.unmount()
    await nextTick()
    for (const [key, previous] of previousGlobals) previous ? Object.defineProperty(globalThis, key, previous) : Reflect.deleteProperty(globalThis, key)
    await rm(directory, { force: true, recursive: true })
  })
  await settle()
  await nextTick()
  return { root, calls, body: (globalThis.document as any).body as Element }
}
