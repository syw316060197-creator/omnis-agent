import assert from 'node:assert/strict'
import test, { type TestContext } from 'node:test'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { compileScript, compileTemplate, parse } from '@vue/compiler-sfc'
import ts from 'typescript'
import { createRenderer, nextTick } from 'vue'
import type { DocumentSnapshot } from '../src/shared/documents.ts'
import { documentDrafts } from '../src/ui/documents.ts'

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
const until = async (condition: () => boolean) => { for (let count = 0; count < 100 && !condition(); count++) await new Promise<void>(resolve => setImmediate(resolve)); assert.ok(condition(), 'document panel did not settle') }
function domGlobals(t: TestContext) {
  const globals = { Document: class {}, ShadowRoot: class {}, document: { activeElement: null } }
  const previous = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  t.after(() => { for (const [key, descriptor] of previous) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key) } })
}

async function currentComponent(t: TestContext) {
  const directory = await mkdtemp(join(tmpdir(), 'omnis-document-ui-'))
  t.after(() => rm(directory, { force: true, recursive: true }))
  const filename = fileURLToPath(new URL('../src/ui/components/DocumentsPanel.vue', import.meta.url)), target = join(directory, 'document.mjs')
  const { descriptor } = parse(await readFile(filename, 'utf8'), { filename })
  const result = compileScript(descriptor, { id: filename })
  const template = compileTemplate({ source: descriptor.template!.content, filename, id: filename, compilerOptions: { bindingMetadata: result.bindings } })
  const source = ts.createSourceFile('component.ts', `${result.content.replace('export default ', 'const __component = ')}\n${template.code}\n__component.render = render; export default __component`, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS)
  const transformed = ts.transform(source, [context => root => ts.visitNode(root, function visit(item): ts.VisitResult<ts.Node> {
    if (ts.isImportDeclaration(item) && ts.isStringLiteral(item.moduleSpecifier)) {
      if (item.importClause?.isTypeOnly) return undefined
      const specifier = item.moduleSpecifier.text
      const path = specifier === './DesktopHandoff.vue' ? 'data:text/javascript,export default {render(){return null}}'
        : specifier.startsWith('.') ? pathToFileURL(resolve(dirname(filename), specifier + (extname(specifier) ? '' : '.ts'))).href : import.meta.resolve(specifier)
      return ts.factory.updateImportDeclaration(item, item.modifiers, item.importClause, ts.factory.createStringLiteral(path), item.attributes)
    }
    return ts.visitEachChild(item, visit, context)
  }) as ts.SourceFile])
  const emitted = ts.transpileModule(ts.createPrinter().printFile(transformed.transformed[0]!), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText
  transformed.dispose(); await writeFile(target, emitted)
  return (await import(pathToFileURL(target).href)).default
}

const saved: DocumentSnapshot = {
  document: { id: 'panel-document', workspaceId: 'panel-workspace', title: 'Draft title', currentVersion: 1, currentAssetId: 'panel-asset', createdAt: '2026-12-13T00:00:00Z', updatedAt: '2026-12-13T00:00:00Z' },
  asset: { id: 'panel-asset', workspaceId: 'panel-workspace', sessionId: 'panel-session', documentId: 'panel-document', version: 1, name: 'Draft title.md', path: '/managed/asset.md', kind: 'artifact', status: 'available', sizeBytes: 12, createdAt: '2026-12-13T00:00:00Z', sourceMessageId: 'panel-source' },
  content: 'Edited draft', provenance: { sessionId: 'panel-session', sessionTitle: 'Original conversation', sessionArchived: false, workspaceId: 'panel-workspace', workspaceName: 'Panel project', messageId: 'panel-source' },
}

test('the rendered editor enables saving a copied reply, retains failed save identity, and survives tool unmount', async t => {
  domGlobals(t)
  const Panel = await currentComponent(t), calls: { path: string; body?: any }[] = [], dirtyStates: boolean[] = []
  let saves = 0
  t.mock.method(globalThis, 'fetch', async (path: string, init?: RequestInit) => {
    calls.push({ path, body: init?.body ? JSON.parse(String(init.body)) : undefined })
    if (path === '/api/documents') { if (++saves === 1) throw new TypeError('Connection lost'); return Response.json(saved) }
    if (path === '/api/documents/panel-document/versions') return Response.json([saved.asset])
    throw new Error(`Unexpected API ${path}`)
  })
  const props = { workspaceId: 'panel-workspace', sessionId: 'panel-session', sourceMessage: { id: 'panel-source', sessionId: 'panel-session', title: 'Draft title', content: 'Original copied reply' }, onDirtyChange: (_id: string, dirty: boolean) => dirtyStates.push(dirty) }
  const root = node('root'), first = renderer.createApp(Panel, props); first.mount(root)
  await nextTick()
  const firstView = first._instance!.setupState as any
  assert.equal(firstView.dirty, true)
  assert.equal(find(root, item => item.tag === 'button' && text(item).includes('保存为成果'))!.props.disabled, false)
  firstView.draft.content = 'Edited draft'; await nextTick(); await firstView.save()
  assert.match(firstView.error, /Connection lost/)
  assert.equal(firstView.canEdit, false)
  const sent = calls[0]!.body
  first.unmount()
  const secondRoot = node('root'), second = renderer.createApp(Panel, props); second.mount(secondRoot)
  t.after(() => second.unmount())
  await nextTick()
  const secondView = second._instance!.setupState as any
  assert.equal(secondView.draft.content, 'Edited draft')
  assert.equal(secondView.draft.pending.body.requestId, sent.requestId)
  await secondView.sendPending()
  await until(() => secondView.draft.snapshot?.asset.id === 'panel-asset')
  assert.equal(calls[1]!.body.requestId, sent.requestId)
  assert.equal(calls[1]!.body.content, 'Edited draft')
  assert.equal(secondView.dirty, false)
  assert.equal(dirtyStates.at(-1), false)
})

test('cross-session documents show original provenance while current input session stays separate', async t => {
  domGlobals(t)
  const Panel = await currentComponent(t)
  t.mock.method(globalThis, 'fetch', async (path: string) => {
    if (path === '/api/assets/panel-asset/document') return Response.json(saved)
    if (path === '/api/documents/panel-document/versions') return Response.json([saved.asset])
    throw new Error(`Unexpected API ${path}`)
  })
  const sources: unknown[][] = [], root = node('root'), app = renderer.createApp(Panel, { workspaceId: 'panel-workspace', sessionId: 'other-panel-session', assetId: 'panel-asset', onOpenSource: (...source: unknown[]) => sources.push(source) }); app.mount(root)
  t.after(() => app.unmount())
  await until(() => text(root).includes('Original conversation'))
  assert.match(text(root), /跨会话成果/)
  const view = app._instance!.setupState as any
  assert.equal(view.source.sessionId, 'panel-session')
  assert.equal(view.draft.snapshot.asset.sessionId, 'panel-session')
})

test('a late save cannot block or overwrite another reply draft in the same editor', async t => {
  domGlobals(t)
  const Panel = await currentComponent(t)
  let finish!: (response: Response) => void
  t.mock.method(globalThis, 'fetch', (path: string) => {
    if (path === '/api/documents/from-message') return new Promise<Response>(resolve => { finish = resolve })
    throw new Error(`Unexpected API ${path}`)
  })
  const root = node('root'), app = renderer.createApp(Panel, { workspaceId: 'switch-workspace', sessionId: 'switch-session', sourceMessage: { id: 'switch-source-a', sessionId: 'switch-session', title: 'First', content: 'First reply' } }); app.mount(root)
  t.after(() => app.unmount())
  await nextTick()
  const view = app._instance!.setupState as any
  const pending = view.save()
  app._instance!.props.sourceMessage = { id: 'switch-source-b', sessionId: 'switch-session', title: 'Second', content: 'Second reply' }
  await nextTick()
  assert.equal(view.draft.content, 'Second reply')
  assert.equal(view.canEdit, true, 'an in-flight save belongs to the first target only')
  finish(Response.json({ ...saved, document: { ...saved.document, id: 'switch-document', workspaceId: 'switch-workspace' }, asset: { ...saved.asset, workspaceId: 'switch-workspace', sessionId: 'switch-session' } }))
  await pending; await nextTick()
  assert.equal(view.draft.content, 'Second reply')
})

test('the editor rechecks saved version availability before attaching a visible draft', async t => {
  domGlobals(t)
  const Panel = await currentComponent(t)
  let available = true
  t.mock.method(globalThis, 'fetch', async (path: string) => {
    if (path === '/api/assets/panel-asset/document') return available ? Response.json(saved) : Response.json({ error: 'Version is now in trash' }, { status: 410 })
    if (path === '/api/documents/panel-document/versions') return Response.json([saved.asset])
    throw new Error(`Unexpected API ${path}`)
  })
  const references: unknown[] = [], root = node('root'), app = renderer.createApp(Panel, { workspaceId: 'panel-workspace', sessionId: 'reference-session', assetId: 'panel-asset', onReference: (value: unknown) => references.push(value) }); app.mount(root)
  t.after(() => app.unmount())
  const view = app._instance!.setupState as any
  await until(() => !view.loading)
  await view.reference()
  assert.equal((references.pop() as any).assetVersion, 1)
  view.draft.content = 'Unsaved paragraph'
  await view.reference()
  assert.deepEqual(references.pop(), { name: 'Draft title（草稿）.md', content: 'Unsaved paragraph', workspaceId: 'panel-workspace' })
  available = false
  await view.reference()
  assert.deepEqual(references, [])
  assert.match(view.error, /trash/)
})

test('print and Office export use the latest unsaved Markdown draft', async t => {
  domGlobals(t)
  const Panel = await currentComponent(t), calls: { path: string; init?: RequestInit }[] = []
  t.mock.method(globalThis, 'fetch', async (path: string, init?: RequestInit) => {
    calls.push({ path, init })
    return new Response('office bytes', { headers: { 'Content-Disposition': 'attachment; filename="Updated draft.pptx"' } })
  })

  const printed: { title: string; lang: string; heading: string; body: string; printCalls: number } = { title: '', lang: '', heading: '', body: '', printCalls: 0 }
  const headChildren: { tag: string; textContent: string }[] = []
  const printDocument = {
    get title() { return headChildren.find(child => child.tag === 'title')?.textContent ?? '' },
    set title(value: string) {
      const title = headChildren.find(child => child.tag === 'title')
      if (title) title.textContent = value
      else headChildren.push({ tag: 'title', textContent: value })
    },
    documentElement: { lang: '' },
    head: { replaceChildren(...children: { tag: string; textContent: string }[]) { headChildren.splice(0, headChildren.length, ...children) } },
    body: { replaceChildren(...children: { tag: string; textContent: string }[]) { printed.heading = children[0]!.textContent; printed.body = children[1]!.textContent } },
    createElement(tag: string) { return { tag, textContent: '' } },
  }
  const printWindow = { document: printDocument, opener: {}, closed: false, addEventListener() {}, focus() {}, print() { printed.printCalls++ } }
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { open: () => printWindow, setTimeout: (callback: () => void) => callback() } })
  t.after(() => { if (previousWindow) Object.defineProperty(globalThis, 'window', previousWindow); else Reflect.deleteProperty(globalThis, 'window') })
  let downloaded: { href: string; filename: string } | null = null
  const anchor = { href: '', download: '', click() { downloaded = { href: this.href, filename: this.download } }, remove() {} }
  const testDocument = globalThis.document as unknown as { createElement: (tag: string) => typeof anchor; body: { append: (element: typeof anchor) => void } }
  testDocument.createElement = () => anchor
  testDocument.body = { append() {} }
  t.mock.method(URL, 'createObjectURL', () => 'blob:temporary-office-file')
  t.mock.method(URL, 'revokeObjectURL', () => {})

  const root = node('root'), app = renderer.createApp(Panel, { workspaceId: 'print-workspace', sessionId: 'print-session', sourceMessage: { id: 'print-source', sessionId: 'print-session', title: 'Original', content: 'Original reply' } }); app.mount(root)
  t.after(() => app.unmount())
  await nextTick()
  const view = app._instance!.setupState as any
  view.draft.title = 'Updated draft.md'
  view.draft.content = '# Current draft\n\nUnsaved **changes**.'
  view.officeFormat = 'pptx'
  await nextTick()

  view.printDocument()
  assert.equal(printDocument.title, 'Updated draft.md')
  assert.equal(printDocument.documentElement.lang, 'zh-CN')
  assert.equal(printed.heading, 'Updated draft.md')
  assert.equal(printed.body, '# Current draft\n\nUnsaved **changes**.')
  assert.equal(printed.printCalls, 1)

  await view.exportOffice()
  assert.equal(calls.length, 1)
  assert.equal(calls[0]!.path, '/api/office/export')
  assert.equal(calls[0]!.init?.method, 'POST')
  assert.deepEqual(JSON.parse(String(calls[0]!.init?.body)), { title: 'Updated draft', content: '# Current draft\n\nUnsaved **changes**.', format: 'pptx' })
  assert.deepEqual(downloaded, { href: 'blob:temporary-office-file', filename: 'Updated draft.pptx' })
})

test('a saved reply reopens as its saved document without recreating an unsaved source draft', async t => {
  domGlobals(t)
  const Panel = await currentComponent(t)
  t.mock.method(globalThis, 'fetch', async (path: string) => {
    if (path === '/api/documents/from-message') return Response.json(saved)
    if (path === '/api/documents/panel-document/versions') return Response.json([saved.asset])
    throw new Error(`Unexpected API ${path}`)
  })
  const props = { workspaceId: 'panel-workspace', sessionId: 'saved-reopen-session', sourceMessage: { id: 'saved-reopen-source', sessionId: 'saved-reopen-session', title: 'Draft title', content: 'Edited draft' } }
  const first = renderer.createApp(Panel, props); first.mount(node('root'))
  await nextTick()
  await (first._instance!.setupState as any).save()
  first.unmount()
  const root = node('root'), second = renderer.createApp(Panel, props); second.mount(root)
  t.after(() => second.unmount())
  await nextTick()
  const view = second._instance!.setupState as any
  assert.equal(view.dirty, false)
  assert.equal(view.draft.snapshot?.asset.id, 'panel-asset')
  assert.equal(documentDrafts().dirty('panel-workspace', 'saved-reopen-session'), false)
  assert.doesNotMatch(text(root), /未保存/)
})

test('clean cached documents refresh the editable head while an old source stays pinned to its version', async t => {
  domGlobals(t)
  const Panel = await currentComponent(t)
  let head = saved
  t.mock.method(globalThis, 'fetch', async (path: string) => {
    if (path === '/api/assets/panel-asset/document') return Response.json({ ...saved, document: head.document })
    if (path === '/api/documents/panel-document') return Response.json(head)
    if (path === '/api/documents/panel-document/versions') return Response.json(head.asset.id === saved.asset.id ? [saved.asset] : [head.asset, saved.asset])
    throw new Error(`Unexpected API ${path}`)
  })
  const app = renderer.createApp(Panel, { workspaceId: 'panel-workspace', sessionId: 'version-refresh-session', assetId: 'panel-asset', revision: 1 }); app.mount(node('root'))
  t.after(() => app.unmount())
  const view = app._instance!.setupState as any
  await until(() => !view.loading)
  head = { ...saved, document: { ...saved.document, currentVersion: 2, currentAssetId: 'panel-asset-v2' }, asset: { ...saved.asset, id: 'panel-asset-v2', version: 2, previousVersionId: 'panel-asset' }, content: 'A newer saved revision' }
  app._instance!.props.revision = 2
  await until(() => !view.loading && view.draft.versions.length === 2)
  assert.equal(view.draft.content, 'A newer saved revision')
  assert.equal(view.draft.baseVersion, 2)
  assert.equal(view.historical.asset.id, 'panel-asset', 'the explicit source link keeps displaying the immutable old version')
  assert.equal(view.dirty, false)
  view.historical = null
  view.draft.content = 'My unsaved local revision'
  await nextTick()
  app._instance!.props.revision = 3
  await nextTick()
  assert.equal(view.draft.content, 'My unsaved local revision')
  assert.equal(view.dirty, true)
})

test('switching intent draft IDs restores each unsaved draft independently', async t => {
  domGlobals(t)
  const Panel = await currentComponent(t), store = documentDrafts()
  const makeDraft = (title: string, content: string) => ({ title, content, baselineTitle: '', baselineContent: '', snapshot: null, versions: [], baseVersion: 0, conflict: false, pending: null })
  store.set(store.key('intent-draft-workspace', 'intent-draft-session', 'intent:first'), makeDraft('First', 'First report'))
  store.set(store.key('intent-draft-workspace', 'intent-draft-session', 'intent:second'), makeDraft('Second', 'Second report'))
  const app = renderer.createApp(Panel, { workspaceId: 'intent-draft-workspace', sessionId: 'intent-draft-session', draftId: 'intent:first' }); app.mount(node('root'))
  t.after(() => app.unmount())
  await nextTick()
  const view = app._instance!.setupState as any
  view.draft.content = 'First report edited locally'
  await nextTick()
  app._instance!.props.draftId = 'intent:second'
  await nextTick()
  assert.equal(view.draft.content, 'Second report')
  app._instance!.props.draftId = 'intent:first'
  await nextTick()
  assert.equal(view.draft.content, 'First report edited locally')
})

test('saving a copy keeps the original reply linked to its original saved document', async t => {
  domGlobals(t)
  const Panel = await currentComponent(t)
  const copy = { ...saved, document: { ...saved.document, id: 'copy-doc', currentAssetId: 'copy-asset' }, asset: { ...saved.asset, id: 'copy-asset', documentId: 'copy-doc' }, content: 'A separately edited copy' }
  t.mock.method(globalThis, 'fetch', async (path: string) => {
    if (path === '/api/documents/from-message') return Response.json(saved)
    if (path === '/api/documents') return Response.json(copy)
    if (path === '/api/documents/panel-document/versions') return Response.json([saved.asset])
    if (path === '/api/documents/copy-doc/versions') return Response.json([copy.asset])
    throw new Error(`Unexpected API ${path}`)
  })
  const props = { workspaceId: 'panel-workspace', sessionId: 'copy-source-session', sourceMessage: { id: 'copy-source', sessionId: 'copy-source-session', title: 'Draft title', content: 'Edited draft' } }
  const first = renderer.createApp(Panel, props); first.mount(node('root')); await nextTick()
  const view = first._instance!.setupState as any
  await view.save()
  view.draft.content = copy.content; await nextTick()
  await view.save(true)
  assert.equal(view.draft.snapshot.document.id, 'copy-doc')
  assert.equal(view.dirty, false)
  first.unmount()
  const second = renderer.createApp(Panel, props); second.mount(node('root')); t.after(() => second.unmount()); await nextTick()
  const reopened = second._instance!.setupState as any
  assert.equal(reopened.draft.snapshot?.document.id, saved.document.id)
  assert.equal(reopened.draft.content, saved.content)
  assert.equal(reopened.dirty, false)
})

test('saving a later version retains the reply alias and clears its old unsaved hint', async t => {
  domGlobals(t)
  const Panel = await currentComponent(t)
  const revision = { ...saved, document: { ...saved.document, currentVersion: 2, currentAssetId: 'alias-v2' }, asset: { ...saved.asset, id: 'alias-v2', version: 2 }, content: 'A revised document' }
  t.mock.method(globalThis, 'fetch', async (path: string, init?: RequestInit) => {
    if (path === '/api/documents/from-message') return Response.json(saved)
    if (path === '/api/documents/panel-document' && init?.method === 'PUT') return Response.json(revision)
    if (path === '/api/documents/panel-document/versions') return Response.json([revision.asset, saved.asset])
    throw new Error(`Unexpected API ${path}`)
  })
  const props = { workspaceId: 'panel-workspace', sessionId: 'version-alias-session', sourceMessage: { id: 'version-alias-source', sessionId: 'version-alias-session', title: 'Draft title', content: 'Edited draft' } }
  const first = renderer.createApp(Panel, props); first.mount(node('root')); await nextTick()
  const view = first._instance!.setupState as any
  await view.save(); view.draft.content = revision.content; await nextTick(); await view.save()
  first.unmount()
  const second = renderer.createApp(Panel, props); second.mount(node('root')); t.after(() => second.unmount()); await nextTick()
  const reopened = second._instance!.setupState as any
  assert.equal(reopened.draft.snapshot?.asset.id, revision.asset.id)
  assert.equal(reopened.dirty, false)
})
