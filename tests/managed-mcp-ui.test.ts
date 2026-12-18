import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { compileScript, compileTemplate, parse } from '@vue/compiler-sfc'
import ts from 'typescript'
import { createRenderer, nextTick } from 'vue'

type Node = { tag: string; text: string; props: Record<string, any>; children: Node[]; parent: Node | null; [key: string]: any }
const node = (tag: string, text = ''): Node => ({ tag, text, props: {}, children: [], parent: null, style: {}, addEventListener() {}, removeEventListener() {}, setAttribute() {}, removeAttribute() {}, getRootNode() { return { activeElement: null } }, focus() {} })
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

async function component(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'omnis-managed-mcp-ui-'))
  t.after(() => rm(directory, { force: true, recursive: true }))
  const filename = fileURLToPath(new URL('../src/ui/components/ManagedMcpPanel.vue', import.meta.url))
  const { descriptor } = parse(await readFile(filename, 'utf8'), { filename })
  const script = compileScript(descriptor, { id: 'managed-mcp-panel-test' })
  const template = compileTemplate({ source: descriptor.template!.content, filename, id: 'managed-mcp-panel-test', compilerOptions: { bindingMetadata: script.bindings } })
  const source = ts.createSourceFile('component.ts', `${script.content.replace('export default ', 'const __component = ')}\n${template.code}\n__component.render = render; export default __component`, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS)
  const transformed = ts.transform(source, [context => root => ts.visitNode(root, function visit(item): ts.VisitResult<ts.Node> {
    if (ts.isImportDeclaration(item) && ts.isStringLiteral(item.moduleSpecifier)) {
      if (item.importClause?.isTypeOnly) return undefined
      const specifier = item.moduleSpecifier.text
      const path = specifier.startsWith('.') ? pathToFileURL(resolve(dirname(filename), specifier + (specifier.endsWith('.vue') ? '' : '.ts'))).href : import.meta.resolve(specifier)
      return ts.factory.updateImportDeclaration(item, item.modifiers, item.importClause, ts.factory.createStringLiteral(path), item.attributes)
    }
    return ts.visitEachChild(item, visit, context)
  }) as ts.SourceFile])
  const emitted = ts.transpileModule(ts.createPrinter().printFile(transformed.transformed[0]!), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText
  transformed.dispose()
  const target = join(directory, 'ManagedMcpPanel.mjs')
  await writeFile(target, emitted)
  return (await import(pathToFileURL(target).href)).default
}

test('third-party MCP UI requires separate enable confirmation and displays no credential or probe controls', async t => {
  const Panel = await component(t)
  const requests: { path: string; method: string; body?: unknown }[] = []
  let entries: any[] = []
  t.mock.method(globalThis, 'fetch', async (path: string, options: RequestInit = {}) => {
    const method = options.method ?? 'GET', body = options.body === undefined ? undefined : JSON.parse(String(options.body))
    requests.push({ path, method, body })
    if (method === 'GET') return Response.json(entries)
    if (method === 'POST') {
      const entry = { id: 'reader-id', name: body.name, command: body.command, args: body.args, version: 1, enabled: false, approvedVersion: null, createdAt: 'now', updatedAt: 'now' }
      entries = [entry]; return Response.json(entry)
    }
    if (method === 'PATCH' && body.enabled === true) {
      entries = [{ ...entries[0], enabled: true, approvedVersion: 1 }]; return Response.json(entries[0])
    }
    if (method === 'PATCH') {
      entries = [{ ...entries[0], ...body, version: 2, enabled: false, approvedVersion: null }]; return Response.json(entries[0])
    }
    throw new Error(`Unexpected ${method} ${path}`)
  })
  let changes = 0
  const root = node('root'), app = renderer.createApp(Panel, { onChanged: () => { changes++ } })
  const previousGlobals = ['Document', 'ShadowRoot'].map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  Object.defineProperty(globalThis, 'Document', { configurable: true, value: class Document {} })
  Object.defineProperty(globalThis, 'ShadowRoot', { configurable: true, value: class ShadowRoot {} })
  app.mount(root); t.after(() => app.unmount())
  t.after(() => { for (const [key, descriptor] of previousGlobals) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key) } })
  for (let i = 0; i < 8 && !text(root).includes('注册本地 MCP'); i++) { await new Promise<void>(resolve => setImmediate(resolve)); await nextTick() }
  assert.match(text(root), /本机执行/)
  assert.match(text(root), /Codex 所在账户的本机权限/)
  assert.doesNotMatch(text(root), /检测连接/)
  assert.equal(all(root).some(item => item.props.type === 'password'), false, 'the configuration form must not accept credential fields')
  const setInput = (label: string, value: unknown) => {
    const input = find(root, item => item.props['aria-label'] === label)
    assert.ok(input, `missing field ${label}`)
    input.props['onUpdate:modelValue'](value)
  }
  setInput('MCP 安全名称', 'reader')
  setInput('MCP 执行文件绝对路径', 'C:\\Tools\\reader.exe')
  setInput('MCP 参数 JSON', '["--safe"]')
  await find(root, item => item.tag === 'form')!.props.onSubmit({ preventDefault() {} })
  await nextTick()
  assert.deepEqual(requests[1]?.body, { name: 'reader', command: 'C:\\Tools\\reader.exe', args: ['--safe'] })
  const enable = find(root, item => item.tag === 'button' && text(item).includes('启用…'))!
  await enable.props.onClick(); await nextTick()
  assert.match(text(root), /当前版本为 v1/)
  assert.equal(requests.filter(request => request.method === 'PATCH').length, 0, 'first enable click only opens confirmation')
  await find(root, item => item.tag === 'button' && text(item).includes('确认启用 v1'))!.props.onClick()
  await nextTick()
  assert.deepEqual(requests.find(request => request.method === 'PATCH')?.body, { enabled: true, confirmVersion: 1 })
  assert.equal(changes, 2, 'register and enable both refresh the composer scope')
  await find(root, item => item.tag === 'button' && text(item).includes('编辑'))!.props.onClick()
  setInput('MCP 参数 JSON', '["--safe", "two words"]')
  await find(root, item => item.tag === 'form')!.props.onSubmit({ preventDefault() {} })
  await nextTick()
  assert.deepEqual(requests.filter(request => request.method === 'PATCH')[1]?.body, { args: ['--safe', 'two words'] })
  assert.match(text(root), /已停用|需重新确认/)
})
