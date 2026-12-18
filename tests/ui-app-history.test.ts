import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, extname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { compileScript, parse } from '@vue/compiler-sfc'
import ts from 'typescript'
import { createRenderer, nextTick } from 'vue'
import type { Bootstrap, Message, Session, SessionDetail, SessionHistoryPage, Turn, Workspace } from '../src/shared/types.ts'
import type { useWorkbench } from '../src/ui/useWorkbench.ts'
import { createTaskIntentDraft } from '../src/ui/task-intent.ts'
import { documentDrafts } from '../src/ui/documents.ts'

const until = async (condition: () => boolean) => {
  for (let attempt = 0; attempt < 200 && !condition(); attempt++) await new Promise<void>(resolve => setImmediate(resolve))
  assert.ok(condition(), 'App fixture did not settle')
}

// Compile the current full App setup on every mount. Only unrendered child
// components are replaced; submission, history and positioning handlers stay real.
async function currentApp(t: TestContext) {
  const filename = fileURLToPath(new URL('../src/ui/App.vue', import.meta.url))
  const { descriptor } = parse(await readFile(filename, 'utf8'), { filename })
  const compiled = compileScript(descriptor, { id: 'app-history-regression' })
  const source = ts.createSourceFile('App.ts', compiled.content, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS)
  const transformed = ts.transform(source, [context => root => ts.visitNode(root, function visit(node): ts.VisitResult<ts.Node> {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      if (node.importClause?.isTypeOnly) return undefined
      const specifier = node.moduleSpecifier.text
      if (specifier.endsWith('.vue')) {
        const name = node.importClause?.name
        return name ? ts.factory.createVariableStatement(undefined, ts.factory.createVariableDeclarationList([
          ts.factory.createVariableDeclaration(name, undefined, undefined, ts.factory.createObjectLiteralExpression()),
        ], ts.NodeFlags.Const)) : undefined
      }
      const target = specifier.startsWith('.')
        ? pathToFileURL(resolve(dirname(filename), specifier + (extname(specifier) ? '' : '.ts'))).href
        : import.meta.resolve(specifier)
      return ts.factory.updateImportDeclaration(node, node.modifiers, node.importClause, ts.factory.createStringLiteral(target), node.attributes)
    }
    return ts.visitEachChild(node, visit, context)
  }) as ts.SourceFile])
  const emitted = ts.transpileModule(ts.createPrinter().printFile(transformed.transformed[0]!), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText
  transformed.dispose()
  const directory = await mkdtemp(join(tmpdir(), 'omnis-current-app-history-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const modulePath = join(directory, 'App.mjs')
  await writeFile(modulePath, emitted)
  return (await import(pathToFileURL(modulePath).href)).default
}

const sessions: Session[] = ['a', 'b'].map(id => ({ id, workspaceId: 'workspace', title: id, engineId: 'local', archived: false, createdAt: '', updatedAt: '' }))
const messages = (...ids: number[]): Message[] => ids.map(n => ({ id: `m${n}`, sessionId: 'a', turnId: `t${n}`, role: 'user', content: `Message ${n}`, createdAt: '' }))
const page = (ids: number[], hasOlder = false, hasNewer = false): SessionHistoryPage => ({ messages: messages(...ids), turns: [], page: { oldestId: ids.length ? `m${ids[0]}` : null, newestId: ids.length ? `m${ids.at(-1)}` : null, hasOlder, hasNewer } })
const detail = (ids: number[], id = 'a'): SessionDetail => { const p = page(ids, true); return { session: sessions.find(s => s.id === id)!, messages: p.messages, turns: p.turns, history: p.page } }
const receipt: Turn = { id: 'submitted', sessionId: 'a', prompt: 'Original prompt', engineId: 'openai', taskKind: 'conversation', status: 'queued', clientRequestId: 'unused', createdAt: '', startedAt: null, completedAt: null, error: null, usage: { inputTokens: null, outputTokens: null, cachedTokens: null, costUsd: null } }

async function mountApp(t: TestContext, guideStorage?: Map<string, string>) {
  const component = await currentApp(t)
  const data: Bootstrap = {
    sessions, workspaces: [{ id: 'workspace', name: 'Fixture', path: '/fixture', isGit: false, createdAt: '' }, { id: 'workspace-b', name: 'Second Fixture', path: '/fixture-b', isGit: false, createdAt: '' }],
    engines: [{ id: 'openai', name: 'API', ready: true, description: '', capabilities: { steer: false, tools: false, write: false } }],
    settings: { dataDir: '/fixture', maxParallel: 2, autoArchiveDays: 7, openaiBaseUrl: '', openaiModel: '', apiKeyConfigured: false, codexModel: '', host: '127.0.0.1', port: 1 },
    stats: { queued: 0, running: 0, completed: 0, assetBytes: 0 },
  }
  type Request = { path: string; body: any; resolve(response: Response): void; reject(cause: unknown): void }
  const requests: Request[] = []
  let position = 'initial'
  const location = guideStorage ? { pathname: '/guide', search: '?workspace=workspace' } : { pathname: '/', search: '' }
  const browser = Object.assign(new EventTarget(), { location, innerWidth: 1424, history: { pushState(_state: unknown, _title: string, path: string) { const url = new URL(path, 'http://fixture'); location.pathname = url.pathname; location.search = url.search } } })
  if (guideStorage) Object.assign(browser, { sessionStorage: {
    getItem: (key: string) => guideStorage.get(key) ?? null,
    setItem: (key: string, value: string) => guideStorage.set(key, value),
    removeItem: (key: string) => guideStorage.delete(key),
  } })
  const globals = {
    window: browser,
    document: { activeElement: null, querySelector: () => null, getElementById: (id: string) => ({ id, getBoundingClientRect: () => ({ top: 100 }), scrollIntoView() { position = id }, classList: { add() {}, remove() {} } }) },
    localStorage: { getItem: () => null, setItem() {} },
    EventSource: class { static OPEN = 1; readyState = 1; close() {} },
  }
  const previous = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  t.mock.method(globalThis, 'fetch', async (path: string, init?: RequestInit) => {
    if (path === '/api/auth') return Response.json({ authenticated: true })
    if (path === '/api/bootstrap') return Response.json(data)
    if (path.startsWith('/api/assets?')) return Response.json([])
    if (path.startsWith('/api/evolution?')) return Response.json({ traces: [] })
    return new Promise<Response>((resolve, reject) => requests.push({ path, body: init?.body ? JSON.parse(String(init.body)) : undefined, resolve, reject }))
  })
  const renderer = createRenderer<object, object>({ createElement: () => ({}), createText: () => ({}), createComment: () => ({}), insert() {}, remove() {}, setText() {}, setElementText() {}, patchProp() {}, parentNode: () => null, nextSibling: () => null })
  const app = renderer.createApp({ ...component, render: () => null }); app.mount({})
  const view = app._instance!.setupState as any
  const w = view.app as ReturnType<typeof useWorkbench>
  t.after(() => { app.unmount(); for (const [key, descriptor] of previous) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key) } })
  view.scrollArea = { scrollHeight: 9000, scrollTop: 100, clientHeight: 600, scrollTo() { position = 'latest' }, querySelector: () => ({ id: 'message-m9', getBoundingClientRect: () => ({ top: 100 }) }) }
  await w.initialize()
  w.connection.value = 'online'
  if (guideStorage) {
    const request = requests.find(row => row.path === '/api/sessions/b')
    assert.ok(request, 'reload should restore the last conversation in this workspace')
    request.resolve(Response.json(detail([9, 10], 'b')))
    await until(() => !w.loadingSession.value)
  } else {
    const selecting = view.selectSession('a'); requests.at(-1)!.resolve(Response.json(detail([9, 10]))); await selecting
  }
  function send() {
    w.prompt.value = 'Original prompt'; w.taskKind.value = 'conversation'; w.attachments.value = [{ name: 'notes.md', content: 'Captured notes' }]
    const sending = view.send() as Promise<void>
    const post = requests.at(-1)!
    assert.equal(post.path, '/api/sessions/a/turns', 'the exact submission must start before send first yields')
    assert.equal(post.body.prompt, 'Original prompt'); assert.equal(post.body.engineId, 'openai')
    assert.deepEqual(post.body.attachments, [{ name: 'notes.md', content: 'Captured notes' }])
    return { sending, post }
  }
  async function refreshAfter(post: Request) {
    const count = requests.length
    post.resolve(Response.json({ ...receipt, clientRequestId: post.body.clientRequestId }))
    await until(() => requests.length > count)
    const refresh = requests.at(-1)!
    assert.equal(refresh.path, '/api/sessions/a')
    return refresh
  }
  async function finish(sending: Promise<void>, refresh: Request) {
    refresh.resolve(Response.json(detail([9, 10, 11])))
    await until(() => !w.busy.value)
    await nextTick(); await new Promise<void>(resolve => setImmediate(resolve))
    // Settle an unexpected automatic latest request too, so the regression
    // reports its wrong visible window instead of hanging on the old handler.
    if (requests.at(-1)!.path === '/api/sessions/a/history') requests.at(-1)!.resolve(Response.json(page([10, 11], true)))
    await sending
  }
  return { w, view, requests, location, browser, data, send, refreshAfter, finish, position: () => position }
}

test('only completed assistant replies with user requirements offer review, and older failures leave the composer', async t => {
  const { w, view } = await mountApp(t)
  const sample = detail([1, 2, 3, 4, 5, 6])
  sample.turns = ['failed', 'interrupted', 'cancelled', 'completed', 'completed', 'completed'].map((status, i) => ({
    ...receipt, id: 't' + (i + 1), taskKind: 'conversation', status: status as Turn['status'],
    completionCriteria: { text: i === 3 ? '回答问题；说明关键依据，并标出无法确认的事项。' : '给出三条', requiredFiles: [] },
  }))
  sample.messages.push(...messages(1, 2, 3, 4, 5).map(row => ({ ...row, id: 'reply-' + row.id, role: 'assistant' as const })))
  w.detail.value = sample
  assert.deepEqual([...view.acceptanceMessageIds], ['reply-m5'])
  assert.equal(view.attentionTurn, null)
})

test('switching a failed conversation to API prepares the prompt without sending or replacing another draft', async t => {
  const { w, view, requests } = await mountApp(t)
  const failed: Turn = { ...receipt, engineId: 'codex', taskKind: 'conversation', prompt: '你好', status: 'failed', error: 'failed to connect to Responses WebSocket' }
  w.detail.value = { ...detail([1]), turns: [failed] }
  w.bootstrap.value = { ...w.bootstrap.value!, engines: [{ id: 'openai', name: 'API', ready: true, description: '', capabilities: { steer: false, tools: false, write: false } }] }
  w.taskKind.value = 'conversation'; w.engineId.value = 'codex'
  const before = requests.length
  assert.equal(view.attentionTurn.id, failed.id)
  w.prompt.value = '自己的草稿'
  view.switchFailedChatToApi()
  assert.equal(w.prompt.value, '自己的草稿'); assert.equal(w.engineId.value, 'codex')
  w.prompt.value = ''
  view.switchFailedChatToApi()
  assert.equal(w.prompt.value, '你好'); assert.equal(w.engineId.value, 'openai')
  assert.equal(requests.length, before)
})

test('App send follows latest when no later history or source intent occurs', async t => {
  const h = await mountApp(t), { sending, post } = h.send()
  await h.finish(sending, await h.refreshAfter(post))
  assert.equal(h.position(), 'latest')
  assert.equal(h.view.followsBottom, true)
})

test('App send preserves a newer same-session memory source while its submission is pending', async t => {
  const h = await mountApp(t), { sending, post } = h.send()
  h.w.prompt.value = 'Edited after clicking'; h.w.attachments.value[0]!.content = 'Edited after clicking'
  const source = h.view.showSource('a', 'm1'); h.requests.at(-1)!.resolve(Response.json(page([1, 2], false, true))); await source
  assert.equal(h.position(), 'message-m1')
  await h.finish(sending, await h.refreshAfter(post))
  assert.deepEqual(h.w.detail.value?.messages.map(message => message.id), ['m1', 'm2'])
  assert.equal(h.position(), 'message-m1')
  assert.equal(h.view.followsBottom, false)
  assert.deepEqual(post.body.attachments, [{ name: 'notes.md', content: 'Captured notes' }])
})

test('App send preserves paging initiated while its post-submit refresh is pending', async t => {
  const h = await mountApp(t), { sending, post } = h.send()
  const refresh = await h.refreshAfter(post)
  const older = h.view.pageHistory('older'); h.requests.at(-1)!.resolve(Response.json(page([7, 8], true, true))); await older
  await h.finish(sending, refresh)
  assert.deepEqual(h.w.detail.value?.messages.map(message => message.id), ['m7', 'm8', 'm9', 'm10'])
  assert.equal(h.view.followsBottom, false)
})

test('App send cannot reclaim latest after leaving and returning to the same session', async t => {
  const h = await mountApp(t), { sending, post } = h.send()
  const leaving = h.view.selectSession('b'); h.requests.at(-1)!.resolve(Response.json(detail([], 'b'))); await leaving
  const returning = h.view.selectSession('a'); h.requests.at(-1)!.resolve(Response.json(detail([9, 10]))); await returning
  const source = h.view.showSource('a', 'm1'); h.requests.at(-1)!.resolve(Response.json(page([1, 2], false, true))); await source
  await h.finish(sending, await h.refreshAfter(post))
  assert.deepEqual(h.w.detail.value?.messages.map(message => message.id), ['m1', 'm2'])
  assert.equal(h.position(), 'message-m1')
  assert.equal(h.view.followsBottom, false)
})

test('App send keeps the captured payload and request identity when a source jump precedes an uncertain retry', async t => {
  const h = await mountApp(t), { sending, post } = h.send()
  const source = h.view.showSource('a', 'm1'); h.requests.at(-1)!.resolve(Response.json(page([1, 2], false, true))); await source
  post.reject(new Error('Fixture connection lost'))
  await until(() => !h.w.busy.value)
  await nextTick(); await new Promise<void>(resolve => setImmediate(resolve))
  if (h.requests.at(-1)!.path === '/api/sessions/a/history') h.requests.at(-1)!.resolve(Response.json(page([10, 11], true)))
  await sending
  h.w.prompt.value = 'Edited while uncertain'; h.w.attachments.value = [{ name: 'other.md', content: 'Unsent edits' }]
  h.w.connection.value = 'online'
  const retrying = h.view.send() as Promise<void>, retry = h.requests.at(-1)!
  assert.equal(retry.path, '/api/sessions/a/turns')
  assert.deepEqual(retry.body, post.body)
  await h.finish(retrying, await h.refreshAfter(retry))
})

test('document writing accepts a completed reply only from the currently selected session', async t => {
  const h = await mountApp(t)
  const reply: Message = { id: 'reply-a', sessionId: 'a', turnId: 'reply-turn', role: 'assistant', content: 'The exact approved reply.', createdAt: '' }
  const completed: Turn = { id: 'reply-turn', sessionId: 'a', prompt: 'draft', engineId: 'local', status: 'completed', clientRequestId: 'request-reply', createdAt: '', startedAt: '', completedAt: '', error: null, usage: { inputTokens: null, outputTokens: null, cachedTokens: null, costUsd: null } }
  h.w.detail.value = { ...h.w.detail.value!, messages: [reply], turns: [completed] }

  h.view.saveReply({ ...reply, id: 'stale-reply-b', sessionId: 'b', content: 'Wrong session source.' })
  assert.equal(h.view.documentSource, null, 'a stale reply must not be attached to the selected session\'s document editor')

  const saving = h.view.saveReply(reply)
  const post = h.requests.at(-1)!
  assert.equal(post.path, '/api/documents/from-message')
  assert.deepEqual(post.body, { messageId: reply.id })
  const asset = { id:'asset-a', documentId:'doc-a', workspaceId:'workspace', sessionId:'a', sourceMessageId:reply.id, version:1, status:'available', kind:'artifact' }
  post.resolve(Response.json({ document: {id:'doc-a',workspaceId:'workspace',title:'Saved'}, asset, content:reply.content }))
  await until(() => h.requests.at(-1)?.path === '/api/sessions/a')
  h.requests.at(-1)!.resolve(Response.json(detail([9, 10])))
  await saving
  assert.equal(h.view.documentAssetId, 'asset-a')
  assert.equal(h.view.activeTab, 'documents')
})

test('document intent handoff creates a save target when no conversation is open', async t => {
  const h = await mountApp(t)
  h.w.selectWorkspace('')
  const draft = createTaskIntentDraft({
    mode: 'smart', target: 'document', goal: '打开复核报告', sources: [],
    scope: { workspaceId: null, sessionId: null, taskKind: 'conversation', engineId: 'local' },
    delivery: 'document', document: { title: '复核报告', content: '保留完整正文。' },
  })
  const opening = h.view.handleTaskIntentHandoff({ target: 'document', draft }) as Promise<void>
  await until(() => h.requests.some(request => request.path === '/api/workspaces/general'))
  const general: Workspace = { id: 'intent-workspace', name: '通用空间', path: '/intent-workspace', isGit: false, createdAt: '' }
  h.data.workspaces.push(general)
  h.requests.find(request => request.path === '/api/workspaces/general')!.resolve(Response.json(general))
  await until(() => h.requests.some(request => request.path === '/api/sessions' && request.body?.workspaceId === 'intent-workspace'))
  const create = h.requests.find(request => request.path === '/api/sessions' && request.body?.workspaceId === 'intent-workspace')!
  const session: Session = { id: 'intent-session', workspaceId: 'intent-workspace', title: '新对话', engineId: 'local', archived: false, createdAt: '', updatedAt: '' }
  create.resolve(Response.json(session))
  await until(() => h.requests.some(request => request.path === '/api/sessions/intent-session'))
  h.requests.find(request => request.path === '/api/sessions/intent-session')!.resolve(Response.json({ session, messages: [], turns: [] } satisfies SessionDetail))
  await opening

  assert.equal(h.w.sessionId.value, session.id)
  assert.equal(h.view.activeTab, 'documents')
  assert.match(h.view.documentIntentDraftId, /^intent:intent-/)
  const saved = documentDrafts().get(documentDrafts().key('intent-workspace', session.id, h.view.documentIntentDraftId))!
  assert.equal(saved.title, '复核报告')
  assert.equal(saved.content, '保留完整正文。')
  assert.equal(saved.snapshot, null, 'the handoff stages an editable local draft and does not save it')
  assert.ok(h.view.referenceNotice.includes('不会自动'))
  const appSource = await readFile(resolve('src/ui/App.vue'), 'utf8')
  const panelSource = await readFile(resolve('src/ui/components/ResourcePanel.vue'), 'utf8')
  assert.match(appSource, /:document-draft-id="documentIntentDraftId"/)
  assert.match(panelSource, /:draft-id="documentDraftId"/)
})

test('visiting the guide and returning keeps the selected conversation and its unsent work', async t => {
  const h = await mountApp(t)
  h.w.prompt.value = 'Unsent notes'
  h.w.attachments.value = [{ name: 'details.md', content: 'Reference' }]
  h.w.setCriteriaDraft({ text: 'Include the notes', requiredFiles: [] })
  const before = h.requests.length
  h.view.navigateView('guide')
  await nextTick()
  assert.deepEqual(h.location, { pathname: '/guide', search: '?workspace=workspace' })
  h.view.navigateView('chat')
  await nextTick()
  assert.equal(h.w.sessionId.value, 'a')
  assert.equal(h.w.detail.value?.session.id, 'a')
  assert.equal(h.w.prompt.value, 'Unsent notes')
  assert.equal(h.w.criteriaDraft.value?.text, 'Include the notes')
  assert.equal(h.w.attachments.value[0]?.name, 'details.md')
  assert.equal(h.requests.length, before)
})

test('a guide reload restores the previous conversation separately from the workspace draft', async t => {
  const h = await mountApp(t, new Map([
    ['omnis.lastSelection', 'b'],
    ['omnis.drafts.v1', JSON.stringify([['workspace:workspace', 'Project notes'], ['b', 'Open conversation notes']])],
  ]))
  assert.equal(h.view.mainView, 'guide')
  h.view.navigateView('chat')
  assert.equal(h.w.sessionId.value, 'b')
  assert.equal(h.w.prompt.value, 'Open conversation notes')
  h.w.selectWorkspace('workspace')
  assert.equal(h.w.prompt.value, 'Project notes')
})

test('workspace deep links preserve each workspace composer draft and attachment in page memory', async t => {
  const h = await mountApp(t)
  h.w.selectWorkspace('workspace')
  h.w.prompt.value = 'Draft for workspace A'
  h.w.attachments.value = [{ name: 'a.md', content: 'workspace A source' }]
  h.location.search = '?workspace=workspace-b'
  h.browser.dispatchEvent(new Event('popstate'))
  assert.equal(h.w.workspaceId.value, 'workspace-b')
  assert.equal(h.w.prompt.value, '')
  h.w.prompt.value = 'Draft for workspace B'
  h.location.search = '?workspace=workspace'
  h.browser.dispatchEvent(new Event('popstate'))
  assert.equal(h.w.workspaceId.value, 'workspace')
  assert.equal(h.w.prompt.value, 'Draft for workspace A')
  assert.equal((h.w.attachments.value[0] as { content: string }).content, 'workspace A source')
})
