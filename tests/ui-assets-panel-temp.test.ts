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
  patchProp: (target, key, _previous, value) => { target.props[key] = value; if (key === 'value') { target.value = value; target._value = value } }, parentNode: target => target.parent, nextSibling: target => target.parent?.children[target.parent.children.indexOf(target) + 1] ?? null,
  insert(target, parent, anchor) { if (target.parent) target.parent.children.splice(target.parent.children.indexOf(target), 1); const index = anchor ? parent.children.indexOf(anchor) : -1; parent.children.splice(index < 0 ? parent.children.length : index, 0, target); target.parent = parent },
  remove(target) { if (target.parent) target.parent.children.splice(target.parent.children.indexOf(target), 1); target.parent = null },
})
const all = (root: Node): Node[] => [root, ...root.children.flatMap(all)]
const text = (root: Node): string => (root.tag === '#comment' ? '' : root.text) + root.children.map(text).join('')
const find = (root: Node, predicate: (item: Node) => boolean) => all(root).find(predicate)
const until = async (condition: () => boolean) => { for (let count = 0; count < 100 && !condition(); count++) await new Promise<void>(resolve => setImmediate(resolve)); assert.ok(condition(), 'assets panel did not settle') }

function domGlobals(t: TestContext) {
  const globals = { Document: class {}, ShadowRoot: class {}, document: { activeElement: null } }
  const previous = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  t.after(() => { for (const [key, descriptor] of previous) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key) } })
}

async function assetsComponent(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'omnis-assets-ui-'))
  t.after(() => rm(directory, { force: true, recursive: true }))
  const filename = fileURLToPath(new URL('../src/ui/components/AssetsPanel.vue', import.meta.url)), target = join(directory, 'assets.mjs')
  const { descriptor } = parse(await readFile(filename, 'utf8'), { filename })
  const result = compileScript(descriptor, { id: filename })
  const template = compileTemplate({ source: descriptor.template!.content, filename, id: filename, compilerOptions: { bindingMetadata: result.bindings } })
  const source = ts.createSourceFile('component.ts', `${result.content.replace('export default ', 'const __component = ')}\n${template.code}\n__component.render = render; export default __component`, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS)
  const transformed = ts.transform(source, [context => root => ts.visitNode(root, function visit(item): ts.VisitResult<ts.Node> {
    if (ts.isImportDeclaration(item) && ts.isStringLiteral(item.moduleSpecifier)) {
      if (item.importClause?.isTypeOnly) return undefined
      const specifier = item.moduleSpecifier.text
      const path = specifier.startsWith('.') ? pathToFileURL(resolve(dirname(filename), specifier + (extname(specifier) ? '' : '.ts'))).href : import.meta.resolve(specifier)
      return ts.factory.updateImportDeclaration(item, item.modifiers, item.importClause, ts.factory.createStringLiteral(path), item.attributes)
    }
    return ts.visitEachChild(item, visit, context)
  }) as ts.SourceFile])
  const emitted = ts.transpileModule(ts.createPrinter().printFile(transformed.transformed[0]!), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText
  transformed.dispose(); await writeFile(target, emitted)
  return (await import(pathToFileURL(target).href)).default
}

const base = { workspaceId: 'assets-workspace', sessionId: 'origin-session', kind: 'artifact', status: 'available', sizeBytes: 24, createdAt: '2026-12-13T00:00:00Z' }
const assets = [
  { ...base, id: 'old-version', documentId: 'roadmap', version: 1, name: 'Roadmap.md' },
  { ...base, id: 'new-version', documentId: 'roadmap', version: 2, name: 'Roadmap updated.md' },
  { ...base, id: 'current-doc', sessionId: 'current-session', documentId: 'current-doc-id', version: 1, name: 'Current notes.md' },
  { ...base, id: 'session-export', sessionId: 'current-session', name: 'Session export.md' },
]

test('assets panel shows latest document versions, supports history and filtering, and opens references', async t => {
  domGlobals(t)
  const Panel = await assetsComponent(t), calls: string[] = [], references: unknown[] = [], opened: unknown[] = []
  t.mock.method(globalThis, 'fetch', async (path: string) => {
    calls.push(path)
    if (path === '/api/assets?workspaceId=assets-workspace') return Response.json(assets)
    if (path.startsWith('/api/workspaces/assets-workspace/usage?')) return Response.json({})
    if (path === '/api/bootstrap') return Response.json({ sessions: [{ id: 'origin-session', title: 'Roadmap review' }, { id: 'current-session', title: 'Current meeting' }] })
    if (path === '/api/assets/new-version/reference') return Response.json({ assetId: 'new-version', workspaceId: 'assets-workspace', name: 'Roadmap updated.md', content: '# Latest text' })
    throw new Error(`Unexpected API ${path}`)
  })
  const root = node('root'), app = renderer.createApp(Panel, { workspaceId: 'assets-workspace', sessionId: 'current-session', onReference: (value: unknown) => references.push(value), onOpenDocument: (asset: unknown) => opened.push(asset) }); app.mount(root)
  t.after(() => app.unmount())
  const view = app._instance!.setupState as any
  await until(() => !view.loading)

  assert.equal(view.visible.length, 3, 'the default view hides superseded document versions')
  assert.equal(text(root).includes('Roadmap.md'), false)
  assert.equal(text(root).includes('Roadmap updated.md'), true)
  view.query = 'Roadmap.md'; await nextTick()
  assert.deepEqual(view.visible, [], 'searching an older filename does not surface it unless history is enabled')
  view.query = ''
  view.showVersions = true; await nextTick()
  assert.equal(view.visible.length, 4)
  view.onlySession = true; await nextTick()
  assert.deepEqual(view.visible.map((asset: { id: string }) => asset.id).sort(), ['current-doc', 'session-export'])
  view.onlySession = false; view.query = 'Roadmap review'; await nextTick()
  assert.deepEqual(view.visible.map((asset: { id: string }) => asset.id).sort(), ['new-version', 'old-version'])

  const title = find(root, item => item.props.class === 'asset-name' && text(item).includes('Roadmap updated.md'))!
  title.props.onClick()
  assert.equal((opened[0] as { id: string }).id, 'new-version')
  const card = find(root, item => item.tag === 'article' && text(item).includes('Roadmap updated.md'))!
  find(card, item => item.props['aria-label'] === '引用成果')!.props.onClick()
  await until(() => references.length === 1)
  assert.deepEqual(references[0], { assetId: 'new-version', workspaceId: 'assets-workspace', name: 'Roadmap updated.md', content: '# Latest text' })
  assert.ok(calls.includes('/api/assets/new-version/reference'))
})
