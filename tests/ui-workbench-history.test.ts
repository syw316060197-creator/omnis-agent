import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createRenderer } from 'vue'
import { useWorkbench } from '../src/ui/useWorkbench.ts'
import type { Bootstrap, Message, Session, SessionDetail, SessionHistoryPage, Turn } from '../src/shared/types.ts'

const sessions: Session[] = ['a', 'b'].map(id => ({ id, workspaceId: 'workspace', title: id, engineId: 'local', archived: false, createdAt: '', updatedAt: '' }))
const messages = (...ids: number[]): Message[] => ids.map(n => ({ id: `m${n}`, sessionId: 'a', turnId: `t${n}`, role: 'user', content: `Message ${n}`, createdAt: '' }))
const page = (ids: number[], hasOlder = false, hasNewer = false): SessionHistoryPage => ({ messages: messages(...ids), turns: [], page: { oldestId: ids.length ? `m${ids[0]}` : null, newestId: ids.length ? `m${ids.at(-1)}` : null, hasOlder, hasNewer } })
const detail = (ids: number[], hasOlder = false, id = 'a'): SessionDetail => { const p = page(ids, hasOlder); return { session: sessions.find(s => s.id === id)!, messages: p.messages, turns: p.turns, history: p.page } }

async function mount(t: TestContext) {
  const data: Bootstrap = {
    sessions, workspaces: [{ id: 'workspace', name: 'Fixture', path: '/fixture', isGit: false, createdAt: '' }],
    engines: [
      { id: 'local', name: 'Local', ready: true, description: '', capabilities: { steer: false, tools: false, write: false } },
      { id: 'openai', name: 'API', ready: true, description: '', capabilities: { steer: false, tools: false, write: false } },
      { id: 'codex', name: 'Codex', ready: false, description: '', reason: 'Install Codex', capabilities: { steer: false, tools: false, write: false } },
    ],
    settings: { dataDir: '/fixture', maxParallel: 2, autoArchiveDays: 7, openaiBaseUrl: '', openaiModel: '', apiKeyConfigured: false, codexModel: '', host: '127.0.0.1', port: 1 },
    stats: { queued: 0, running: 0, completed: 0, assetBytes: 0 },
  }
  const requests: { path: string; body: any; resolve(value: Response): void; reject(cause: unknown): void }[] = []
  const globals = { window: new EventTarget(), EventSource: class { static OPEN = 1; readyState = 1; close() {} } }
  const previous = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  t.mock.method(globalThis, 'fetch', async (path: string, init?: RequestInit) => {
    if (path === '/api/auth') return Response.json({ authenticated: true })
    if (path === '/api/bootstrap') return Response.json(data)
    return new Promise<Response>((resolve, reject) => requests.push({ path, body: init?.body ? JSON.parse(String(init.body)) : undefined, resolve, reject }))
  })
  const renderer = createRenderer<object, object>({ createElement: () => ({}), createText: () => ({}), createComment: () => ({}), insert() {}, remove() {}, setText() {}, setElementText() {}, patchProp() {}, parentNode: () => null, nextSibling: () => null })
  let w!: ReturnType<typeof useWorkbench>
  const app = renderer.createApp({ setup() { w = useWorkbench(); return () => null } }); app.mount({})
  t.after(() => { app.unmount(); for (const [key, descriptor] of previous) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key) } })
  await w.initialize()
  async function select(ids: number[], hasOlder = false) { const p = w.selectSession('a'); requests.at(-1)!.resolve(Response.json(detail(ids, hasOlder))); await p }
  return { w, requests, select, data }
}

test('older pages remain contiguous and survive a live refresh without duplicate messages', async t => {
  const { w, requests, select } = await mount(t); await select([3, 4], true)
  const older = w.loadHistory('older'); assert.match(requests.at(-1)!.path, /history\?before=m3/)
  requests.at(-1)!.resolve(Response.json(page([1, 2], false, true))); assert.equal(await older, true)
  assert.deepEqual(w.detail.value?.messages.map(m => m.id), ['m1', 'm2', 'm3', 'm4'])
  const refresh = w.refresh(); requests.at(-1)!.resolve(Response.json(detail([3, 4, 5], true))); await refresh
  assert.deepEqual(w.detail.value?.messages.map(m => m.id), ['m1', 'm2', 'm3', 'm4', 'm5'])
  assert.deepEqual(w.detail.value?.history, { oldestId: 'm1', newestId: 'm5', hasOlder: false, hasNewer: false })
})

test('an old source replaces the window and a disjoint refresh cannot join a hidden gap', async t => {
  const { w, requests, select } = await mount(t); await select([9, 10], true)
  const source = w.loadSource('m1'); assert.match(requests.at(-1)!.path, /anchor=m1/)
  requests.at(-1)!.resolve(Response.json(page([1, 2], false, true))); assert.equal(await source, true)
  const refresh = w.refresh(); requests.at(-1)!.resolve(Response.json(detail([10, 11], true))); await refresh
  assert.deepEqual(w.detail.value?.messages.map(m => m.id), ['m1', 'm2'])
  assert.equal(w.detail.value?.history?.hasNewer, true)
  const newer = w.loadHistory('newer'); assert.match(requests.at(-1)!.path, /after=m2/)
  requests.at(-1)!.resolve(Response.json(page([3, 4], true, true))); await newer
  assert.deepEqual(w.detail.value?.messages.map(m => m.id), ['m1', 'm2', 'm3', 'm4'])
  const latest = w.loadHistory('latest'); assert.equal(requests.at(-1)!.path, '/api/sessions/a/history')
  requests.at(-1)!.resolve(Response.json(page([10, 11], true))); await latest
  assert.deepEqual(w.detail.value?.messages.map(m => m.id), ['m10', 'm11'])
})

test('a source jump fences an earlier refresh and another source jump', async t => {
  const { w, requests, select } = await mount(t); await select([9, 10], true)
  const refresh = w.refresh(), oldRefresh = requests.at(-1)!
  const first = w.loadSource('m1'), firstRequest = requests.at(-1)!
  const second = w.loadSource('m4'), secondRequest = requests.at(-1)!
  secondRequest.resolve(Response.json(page([4, 5], true, true))); await second
  oldRefresh.resolve(Response.json(detail([10, 11], true))); await refresh
  firstRequest.resolve(Response.json({ error: 'Stale unauthorized' }, { status: 401 })); await first
  assert.equal(w.authenticated.value, true); assert.equal(w.historyError.value, '')
  assert.deepEqual(w.detail.value?.messages.map(m => m.id), ['m4', 'm5'])
})

test('leaving a session fences its pending history and clears paging feedback', async t => {
  const { w, requests, select } = await mount(t); await select([3, 4], true)
  const older = w.loadHistory('older'), oldRequest = requests.at(-1)!
  const other = w.selectSession('b'); requests.at(-1)!.resolve(Response.json(detail([], false, 'b'))); await other
  oldRequest.reject(new Error('Old request disconnected')); await older
  assert.equal(w.detail.value?.session.id, 'b'); assert.equal(w.historyLoading.value, false); assert.equal(w.historyError.value, '')
})

test('a missing source reports an error while preserving visible history and permits retry', async t => {
  const { w, requests, select } = await mount(t); await select([9, 10], true)
  const source = w.loadSource('missing'); requests.at(-1)!.resolve(Response.json({ error: 'Source no longer exists' }, { status: 400 })); assert.equal(await source, false)
  assert.equal(w.historyError.value, 'Source no longer exists'); assert.equal(w.historyLoading.value, false)
  assert.deepEqual(w.detail.value?.messages.map(m => m.id), ['m9', 'm10'])
  assert.equal(await w.loadSource('m9'), true); assert.equal(w.historyError.value, '')
})

test('a refresh that no longer overlaps loaded latest history preserves a visible gap boundary', async t => {
  const { w, requests, select } = await mount(t); await select([1, 2])
  const refresh = w.refresh(); requests.at(-1)!.resolve(Response.json(detail([8, 9], true))); await refresh
  assert.deepEqual(w.detail.value?.messages.map(m => m.id), ['m1', 'm2'])
  assert.equal(w.detail.value?.history?.hasNewer, true)
})

test('blank auto composer follows API activation ahead of Codex and respects manual selection and drafts', async t => {
  const { w, data } = await mount(t)
  data.engines[1]!.ready = false; data.engines[2]!.ready = true
  await w.refresh()
  assert.equal(w.engineId.value, 'codex')
  data.engines[1]!.ready = true
  await w.refresh()
  assert.equal(w.engineId.value, 'openai')
  w.engineId.value = 'codex'
  await w.refresh()
  assert.equal(w.engineId.value, 'codex')
  w.prompt.value = '保留我的草稿'
  data.settings.defaultEngineId = 'openai'
  await w.refresh()
  assert.equal(w.prompt.value, '保留我的草稿'); assert.equal(w.engineId.value, 'codex')
})

test('auto uses a ready API and explicit unavailable defaults remain selected for new sessions', async t => {
  const { w, requests, select, data } = await mount(t)
  assert.equal(w.engineId.value, 'openai')
  await select([1]); w.engineId.value = 'local'
  data.settings.defaultEngineId = 'codex'
  const refresh = w.refresh(); requests.at(-1)!.resolve(Response.json(detail([1]))); await refresh
  const creating = w.createSession(); assert.equal(requests.at(-1)!.body.engineId, 'codex')
  requests.at(-1)!.reject(new Error('Fixture ends before creation')); await creating
  assert.equal(w.engineId.value, 'local', 'changing a default must not reset the existing session composer')
})

const turn = (id: string, status: Turn['status']): Turn => ({ id, sessionId: 'a', prompt: 'Task', engineId: 'local', status, createdAt: '', startedAt: null, completedAt: null, error: null, usage: { inputTokens: null, outputTokens: null, cachedTokens: null, costUsd: null }, clientRequestId: id })
test('a refresh during pagination keeps completed controls authoritative when an older page arrives', async t => {
  const { w, requests } = await mount(t)
  const selecting = w.selectSession('a'); requests.at(-1)!.resolve(Response.json({ ...detail([3, 4], true), turns: [turn('t4', 'running')] })); await selecting
  const older = w.loadHistory('older'), oldRequest = requests.at(-1)!
  const refresh = w.refresh(); requests.at(-1)!.resolve(Response.json({ ...detail([3, 4], true), turns: [turn('t4', 'completed')] })); await refresh
  oldRequest.resolve(Response.json({ ...page([1, 2], false, true), turns: [turn('t4', 'running')] })); await older
  assert.deepEqual(w.activeTurns.value, [])
  assert.equal(w.detail.value?.turns.find(t => t.id === 't4')?.status, 'completed')
  assert.deepEqual(w.detail.value?.messages.map(m => m.id), ['m1', 'm2', 'm3', 'm4'])
})

test('a page resolving after a live refresh converges the visible window with the refreshed reply', async t => {
  const { w, requests } = await mount(t)
  const selecting = w.selectSession('a'); requests.at(-1)!.resolve(Response.json({ ...detail([3, 4], true), turns: [turn('t4', 'running')] })); await selecting
  const older = w.loadHistory('older'), oldPage = requests.at(-1)!
  const refresh = w.refresh(); requests.at(-1)!.resolve(Response.json({ ...detail([3, 4, 5], true), turns: [turn('t4', 'completed'), turn('t5', 'completed')] })); await refresh
  assert.deepEqual(w.detail.value?.messages.map(m => m.id), ['m3', 'm4'], 'a refresh during pagination must not replace the in-flight history window')
  oldPage.resolve(Response.json({ ...page([1, 2], false, true), turns: [turn('t4', 'running')] })); await older
  assert.deepEqual(w.detail.value?.messages.map(m => m.id), ['m1', 'm2', 'm3', 'm4', 'm5'])
  assert.deepEqual(w.detail.value?.history, { oldestId: 'm1', newestId: 'm5', hasOlder: false, hasNewer: false })
  assert.equal(w.detail.value?.turns.find(t => t.id === 't4')?.status, 'completed')
  assert.equal(w.detail.value?.turns.find(t => t.id === 't5')?.status, 'completed')
})

test('resolved old blockers disappear when no displayed message references them', async t => {
  const { w, requests } = await mount(t)
  const selecting = w.selectSession('a'); requests.at(-1)!.resolve(Response.json({ ...detail([9, 10], true), turns: [turn('old-blocker', 'interrupted')] })); await selecting
  const refresh = w.refresh(); requests.at(-1)!.resolve(Response.json(detail([9, 10], true))); await refresh
  assert.equal(w.detail.value?.turns.some(t => t.id === 'old-blocker'), false)
})

test('a refresh started before a source jump cannot restore its older running controls', async t => {
  const { w, requests, select } = await mount(t); await select([9, 10], true)
  const refresh = w.refresh(), oldRefresh = requests.at(-1)!
  const source = w.loadSource('m1'); requests.at(-1)!.resolve(Response.json({ ...page([1, 2], false, true), turns: [turn('t2', 'completed')] })); await source
  oldRefresh.resolve(Response.json({ ...detail([9, 10], true), turns: [turn('t2', 'running')] })); await refresh
  assert.deepEqual(w.activeTurns.value, [])
  assert.equal(w.detail.value?.turns.find(t => t.id === 't2')?.status, 'completed')
})

test('a late initial selection cannot replace an anchor loaded after a newer refresh', async t => {
  const { w, requests } = await mount(t)
  const selecting = w.selectSession('a'), original = requests.at(-1)!
  const refresh = w.refresh(); requests.at(-1)!.resolve(Response.json(detail([9, 10], true))); await refresh
  const source = w.loadSource('m1'); requests.at(-1)!.resolve(Response.json(page([1, 2], false, true))); await source
  original.resolve(Response.json(detail([9, 10], true))); await selecting
  assert.deepEqual(w.detail.value?.messages.map(m => m.id), ['m1', 'm2'])
  assert.equal(w.loadingSession.value, false)
})

test('a late initial selection failure cannot log out a newer source window', async t => {
  const { w, requests } = await mount(t)
  const selecting = w.selectSession('a'), original = requests.at(-1)!
  const refresh = w.refresh(); requests.at(-1)!.resolve(Response.json(detail([9, 10], true))); await refresh
  const source = w.loadSource('m1'); requests.at(-1)!.resolve(Response.json(page([1, 2], false, true))); await source
  original.resolve(Response.json({ error: 'Old unauthorized' }, { status: 401 })); await selecting
  assert.equal(w.authenticated.value, true)
  assert.deepEqual(w.detail.value?.messages.map(m => m.id), ['m1', 'm2'])
  assert.equal(w.error.value, '')
})

test('refreshing a short latest page keeps earlier overlapping messages in sequence order', async t => {
  const { w, requests, select } = await mount(t); await select([9, 10], true)
  const refresh = w.refresh(); requests.at(-1)!.resolve(Response.json(detail([7, 8, 9, 10, 11], false))); await refresh
  assert.deepEqual(w.detail.value?.messages.map(m => m.id), ['m7', 'm8', 'm9', 'm10', 'm11'])
  assert.deepEqual(w.detail.value?.history, { oldestId: 'm7', newestId: 'm11', hasOlder: false, hasNewer: false })
})
