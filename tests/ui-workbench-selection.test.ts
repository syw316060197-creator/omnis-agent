import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createRenderer } from 'vue'
import { hasExplicitCriteria, useWorkbench } from '../src/ui/useWorkbench.ts'
import type { Bootstrap, Session, SessionDetail, Turn } from '../src/shared/types.ts'
import { createAttachmentManifest } from '../src/ui/state.ts'

const sessions: Session[] = ['a', 'b'].map(id => ({ id, workspaceId: `workspace-${id}`, title: `Session ${id}`, engineId: 'local', archived: false, createdAt: '2026-12-08T00:00:00Z', updatedAt: '2026-12-08T00:00:00Z' }))
function memoryStorage() {
  const values = new Map<string, string>()
  return {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value) },
    removeItem: (key: string) => { values.delete(key) },
    contents: () => [...values.values()].join('\n'),
  }
}
const bootstrap: Bootstrap = {
  workspaces: ['a', 'b'].map(id => ({ id: `workspace-${id}`, name: `Workspace ${id}`, path: `/test/${id}`, isGit: false, createdAt: '2026-12-08T00:00:00Z' })),
  sessions,
  engines: ['openai', 'codex'].map(id => ({ id, name: id, ready: true, description: '', capabilities: { steer: false, tools: false, write: false, nativeChat: true } })),
  settings: { dataDir: '/test/data', maxParallel: 2, autoArchiveDays: 7, openaiBaseUrl: '', openaiModel: '', apiKeyConfigured: false, codexModel: '', host: '127.0.0.1', port: 4318 },
  stats: { queued: 0, running: 0, completed: 0, assetBytes: 0 },
}
const sessionDetail = (id: string, title = `Session ${id}`, turns: Turn[] = []): SessionDetail => ({ session: { ...sessions.find(row => row.id === id)!, title }, messages: [], turns })

async function mountWorkbench(t: TestContext, store = memoryStorage()) {
  const requests: { id: string; method: string; body?: unknown; resolve: (value: Response) => void; reject: (cause: unknown) => void }[] = []
  let eventSource: { onmessage?: (event: { data: string }) => void } | undefined
  const browserGlobals = {
    window: Object.assign(new EventTarget(), { sessionStorage: store }),
    EventSource: class {
      static OPEN = 1
      readyState = 1
      onmessage?: (event: { data: string }) => void
      constructor() { eventSource = this }
      close() {}
    },
  }
  const previous = new Map(Object.keys(browserGlobals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]))
  for (const [key, value] of Object.entries(browserGlobals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  let unmount = () => {}
  t.after(() => {
    unmount()
    for (const [key, descriptor] of previous) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key) }
  })
  t.mock.method(globalThis, 'fetch', async (input: string, options?: RequestInit) => {
    if (input === '/api/auth') return Response.json({ authenticated: options?.method !== 'DELETE' })
    if (input === '/api/bootstrap') return Response.json(bootstrap)
    const turn = /^\/api\/sessions\/([^/]+)\/turns$/.exec(input)
    if (turn && options?.method === 'POST') return new Promise<Response>((resolve, reject) => { requests.push({ id: turn[1]!, method: 'POST', body: JSON.parse(String(options.body)), resolve, reject }) })
    const match = /^\/api\/sessions\/([^/]+)$/.exec(input)
    assert.ok(match, `Unexpected API request: ${input}`)
    return new Promise<Response>((resolve, reject) => { requests.push({ id: match[1]!, method: options?.method ?? 'GET', resolve, reject }) })
  })
  const renderer = createRenderer<object, object>({
    createElement: () => ({}), createText: () => ({}), createComment: () => ({}),
    insert() {}, remove() {}, setText() {}, setElementText() {}, patchProp() {}, parentNode: () => null, nextSibling: () => null,
  })
  let workbench!: ReturnType<typeof useWorkbench>
  const app = renderer.createApp({ setup() { workbench = useWorkbench(); return () => null } })
  app.mount({})
  unmount = () => app.unmount()
  await workbench.initialize()
  assert.equal(workbench.authenticated.value, true)
  return { workbench, requests, store, emitEvent: (event: unknown) => eventSource?.onmessage?.({ data: JSON.stringify(event) }) }
}

test('one-turn project read and Git consent do not change future conversation permissions', async t => {
  const { workbench: w, requests } = await mountWorkbench(t)
  const selected = w.selectSession('a')
  requests.shift()!.resolve(Response.json(sessionDetail('a')))
  await selected
  w.engineId.value = 'openai'
  for (const scope of ['analysis','isolatedCoding',undefined] as const) {
    // Each successful submit reloads the bootstrap, including the test engines.
    w.workspace.value!.isGit = true
    for (const engine of w.engines.value) Object.assign(engine.capabilities, { projectRead: true, fileWrite: engine.id === 'codex', shellExec: engine.id === 'codex' })
    w.prompt.value = 'test ' + scope
    const sent = w.submit('answer', scope)
    const post = requests.shift()!
    assert.ok(post, w.error.value || String(scope))
    const data = post.body as any
    assert.equal(data.taskKind, scope === 'isolatedCoding' ? 'coding' : scope ?? 'conversation')
    assert.equal(data.engineId, scope === 'isolatedCoding' ? 'codex' : 'openai')
    assert.equal(data.collaboration, scope === 'isolatedCoding')
    assert.equal(w.engineId.value, 'openai')
    assert.equal(w.taskKind.value, 'conversation')
    post.resolve(Response.json({ id: 'accepted' }))
    await new Promise<void>(resolve => setImmediate(resolve))
    requests.shift()?.resolve(Response.json(sessionDetail('a')))
    await sent
  }
})

test('criteria follow their draft, submit once, and remain optional after a receipt', async t => {
  const { workbench: w, requests } = await mountWorkbench(t)
  const choose = async (id: string) => {
    const selected = w.selectSession(id)
    requests.shift()!.resolve(Response.json(sessionDetail(id)))
    await selected
  }
  await choose('a')
  w.prompt.value = 'Inspect A'
  w.criteriaDraft.value = { text: '检查版本', requiredFiles: ['docs/report.md'] }
  await choose('b')
  assert.equal(w.criteriaDraft.value, null)
  assert.equal(w.completionCriteria.value.text, '')
  assert.equal(w.taskKind.value, 'conversation')
  assert.match(w.criteriaSuggestion.value, /说明原因/)
  await choose('a')
  assert.equal(w.completionCriteria.value.text, '检查版本')
  const submitted = w.submit()
  const post = requests.shift()!
  assert.deepEqual((post.body as any).completionCriteria, { text: '检查版本', requiredFiles: ['docs/report.md'] })
  post.resolve(Response.json({ id: 'accepted' }))
  await new Promise<void>(resolve => setImmediate(resolve))
  requests.shift()?.resolve(Response.json(sessionDetail('a')))
  await submitted
  assert.equal(w.criteriaDraft.value, null)
  assert.equal(w.completionCriteria.value.text, '')
  assert.equal(w.prompt.value, '')
})

test('untouched suggestions stay out of submissions for every task kind', async t => {
  const { workbench: w, requests } = await mountWorkbench(t)
  const selected = w.selectSession('a')
  requests.shift()!.resolve(Response.json(sessionDetail('a')))
  await selected
  const capabilities = { steer: true, tools: true, write: true, fileWrite: true, shellExec: true, projectRead: true }
  const readyEngines = [
    { id: 'openai', name: 'API', ready: true, description: '', capabilities },
    { id: 'codex', name: 'Codex', ready: true, description: '', capabilities },
  ]
  const scenarios = [
    { taskKind: 'conversation' as const, engineId: 'openai' },
    { taskKind: 'coding' as const, engineId: 'codex' },
    { taskKind: 'analysis' as const, engineId: 'codex' },
  ]
  for (const [index, scenario] of scenarios.entries()) {
    w.bootstrap.value = { ...w.bootstrap.value!, engines: readyEngines }
    w.taskKind.value = scenario.taskKind
    w.engineId.value = scenario.engineId
    w.prompt.value = '你好'
    assert.equal(w.criteriaDraft.value, null)
    assert.equal(w.completionCriteria.value.text, '')
    const sending = w.submit()
    const post = requests.shift()!
    assert.equal(post.method, 'POST')
    assert.equal(Object.hasOwn(post.body as object, 'completionCriteria'), false, scenario.taskKind + ' must not submit its untouched suggestion')
    post.resolve(Response.json({ id: 'turn-' + index, clientRequestId: (post.body as { clientRequestId: string }).clientRequestId }))
    await new Promise<void>(resolve => setImmediate(resolve))
    const refresh = requests.shift()!
    assert.equal(refresh.method, 'GET')
    refresh.resolve(Response.json(sessionDetail('a')))
    await sending
  }
})

test('historical default suggestions are not explicit criteria, while custom decisions stay visible', () => {
  const defaults = [
    ['conversation', '回答问题；说明关键依据，并标出无法确认的事项。', 'openai'],
    ['analysis', '给出结论、支持结论的证据，以及主要限制或不确定项。', 'codex'],
    ['coding', '完成目标变更；说明改动文件、行为变化及实际运行的验证。', 'codex'],
    ['diagnostic', '说明检查范围、观察到的证据，以及未能检查的部分。', 'local'],
  ] as const
  const base = {
    id: 'turn', sessionId: 'a', prompt: '你好', status: 'failed', createdAt: '', startedAt: null, completedAt: null,
    error: 'failed', usage: { inputTokens: null, outputTokens: null, cachedTokens: null, costUsd: null }, clientRequestId: 'request',
  } satisfies Omit<Turn, 'taskKind' | 'completionCriteria' | 'acceptance'>
  for (const [taskKind, text, engineId] of defaults) {
    const turn: Turn = { ...base, taskKind, engineId, completionCriteria: { text, requiredFiles: [] } }
    assert.equal(hasExplicitCriteria(turn), false, taskKind + ' default should be filtered')
    assert.equal(hasExplicitCriteria({ ...turn, completionCriteria: { text: text + ' 自定义', requiredFiles: [] } }), true)
    assert.equal(hasExplicitCriteria({ ...turn, completionCriteria: { text: '', requiredFiles: ['docs/result.md'] } }), true)
    assert.equal(hasExplicitCriteria({ ...turn, acceptance: { status: 'accepted', note: null, fileChecks: [], updatedAt: '' } }), true)
    assert.equal(hasExplicitCriteria({ ...turn, acceptance: { status: 'rejected', note: 'needs changes', fileChecks: [], updatedAt: '' } }), true)
  }
  assert.equal(hasExplicitCriteria({ ...base, engineId: 'openai', acceptance: { status: 'pending', note: null, fileChecks: [], updatedAt: null } }), false)
})

test('criteria survive prompt edits and a page reload in the same workspace', async t => {
  const store = memoryStorage()
  const criteria = { text: '核对输出', requiredFiles: ['docs/out.txt'] }
  await t.test('save a draft before closing the page', async page => {
    const { workbench: w } = await mountWorkbench(page, store)
    w.selectWorkspace('workspace-a')
    w.setCriteriaDraft(criteria)
    w.prompt.value = '继续输入'
  })
  const { workbench: reloaded } = await mountWorkbench(t, store)
  reloaded.selectWorkspace('workspace-a')
  assert.deepEqual(reloaded.criteriaDraft.value, criteria)
  await reloaded.logout()
  assert.equal(reloaded.criteriaDraft.value, null)
})

test('clearing criteria omits the field and a late receipt never erases another session’s draft', async t => {
  const { workbench: w, requests } = await mountWorkbench(t)
  const choose = async (id: string) => {
    const selected = w.selectSession(id)
    requests.shift()!.resolve(Response.json(sessionDetail(id)))
    await selected
  }
  await choose('a')
  w.prompt.value = 'Inspect A'
  w.setCriteriaDraft({ text: '  ', requiredFiles: [] })
  const submitted = w.submit()
  const post = requests.shift()!
  assert.ok(!Object.hasOwn(post.body as object, 'completionCriteria'))
  await choose('b')
  w.setCriteriaDraft({ text: '另一个会话', requiredFiles: [] })
  post.resolve(Response.json({ id: 'accepted' }))
  await new Promise<void>(resolve => setImmediate(resolve))
  requests.shift()?.resolve(Response.json(sessionDetail('b')))
  await submitted
  assert.equal(w.criteriaDraft.value?.text, '另一个会话')
})

test('unsent workspace drafts keep references isolated before a session exists', async t => {
  const { workbench: w, store } = await mountWorkbench(t)
  w.selectWorkspace('workspace-a')
  w.prompt.value = 'Inspect A'
  w.attachments.value = [{ kind: 'image', name: 'a.png', mimeType: 'image/png', data: 'cHJpdmF0ZS1pbWFnZQ==' }, { name: 'a.md', content: 'private workspace A body' }]
  assert.equal(store.contents().includes('private workspace A body'), false, 'attachment source text must stay in page memory')
  assert.equal(store.contents().includes('cHJpdmF0ZS1pbWFnZQ=='), false, 'attachment binary data must stay in page memory')
  w.selectWorkspace('workspace-b')
  assert.equal(w.prompt.value, '')
  assert.deepEqual(w.attachments.value, [])
  w.prompt.value = 'Inspect B'
  w.selectWorkspace('workspace-a')
  assert.equal(w.prompt.value, 'Inspect A')
  assert.equal(w.attachments.value[0]?.name, 'a.png')
  assert.equal((w.attachments.value[1] as { content: string }).content, 'private workspace A body')
  w.selectWorkspace('workspace-b')
  assert.equal(w.prompt.value, 'Inspect B')
})

test('a reloaded uncertain submission waits for its receipt and exact attachment reselect before retry', async t => {
  const attachment = { name: 'private.md', content: 'original page-only content' }
  const store = memoryStorage()
  store.setItem('omnis.pending.v1', JSON.stringify([['a', {
    prompt: 'Use the private notes', engineId: 'local', taskKind: 'conversation', clientRequestId: 'request-a',
    attachmentsRequired: true, attachmentManifest: createAttachmentManifest([attachment]),
  }]]))
  const { workbench: w, requests } = await mountWorkbench(t, store)
  const selecting = w.selectSession('a')
  requests[0]!.resolve(Response.json(sessionDetail('a')))
  await selecting

  assert.equal(w.prompt.value, 'Use the private notes')
  assert.equal(w.pending.value?.clientRequestId, 'request-a')
  assert.equal(w.needsAttachmentRecovery.value, true)
  await w.submit()
  assert.equal(requests.some(request => request.method === 'POST'), false, 'an unresolved request must not retry without its original files')
  assert.equal(w.restoreMissingAttachments([{ name: 'private.md', content: 'different content' }]), false)
  assert.match(w.attachmentRecoveryError.value, /不匹配/)
  assert.equal(requests.some(request => request.method === 'POST'), false)

  assert.equal(w.restoreMissingAttachments([attachment]), true)
  assert.equal(w.needsAttachmentRecovery.value, false)
  const sending = w.submit()
  const post = requests.find(request => request.method === 'POST')!
  assert.ok(post, 'a verified reselect should allow the retry')
  assert.equal((post.body as { clientRequestId: string }).clientRequestId, 'request-a')
  assert.deepEqual((post.body as { attachments: unknown }).attachments, [attachment])
  assert.equal(store.contents().includes('original page-only content'), false, 'the retry ledger must remain free of source text')

  post.resolve(Response.json({ id: 'turn-a' }))
  await new Promise<void>(resolve => setImmediate(resolve))
  const refresh = requests.filter(request => request.method === 'GET').at(-1)!
  refresh.resolve(Response.json(sessionDetail('a')))
  await sending
})

test('a reloaded workspace draft keeps its prompt but requires its missing attachment before session creation', async t => {
  const attachment = { name: 'draft.md', content: 'draft source stays in memory' }
  const store = memoryStorage()
  store.setItem('omnis.drafts.v1', JSON.stringify([['workspace:workspace-a', 'Continue the draft']]))
  store.setItem('omnis.composer.v2', JSON.stringify([['workspace:workspace-a', {
    engineId: 'local', taskKind: 'diagnostic', attachmentsRequired: true, attachmentManifest: createAttachmentManifest([attachment]),
  }]]))
  const { workbench: w, requests } = await mountWorkbench(t, store)
  w.selectWorkspace('workspace-a')

  assert.equal(w.prompt.value, 'Continue the draft')
  assert.deepEqual(w.attachments.value, [])
  assert.equal(w.needsAttachmentRecovery.value, true)
  await w.submit()
  assert.equal(w.error.value, w.attachmentRecoveryError.value)
  assert.equal(requests.length, 0, 'a missing source file must not create a session or submit a partial prompt')
  assert.equal(store.contents().includes('draft source stays in memory'), false)
})

test('legacy composer attachment bodies are sanitized on load and require a fresh selection', async t => {
  const store = memoryStorage()
  store.setItem('omnis.drafts.v1', JSON.stringify([['workspace:workspace-a', 'Continue the older draft']]))
  store.setItem('omnis.composer.v2', JSON.stringify([['workspace:workspace-a', {
    engineId: 'local', taskKind: 'diagnostic', attachments: [{ name: 'legacy.md', content: 'legacy browser stored source' }],
  }]]))
  const { workbench: w } = await mountWorkbench(t, store)

  assert.equal(w.prompt.value, 'Continue the older draft')
  assert.deepEqual(w.attachments.value, [])
  assert.equal(w.needsAttachmentRecovery.value, true)
  assert.equal(store.contents().includes('legacy browser stored source'), false)
})

test('the first session reload reconciles accepted submission and workflow retry receipts before enabling retry', async t => {
  const store = memoryStorage()
  store.setItem('omnis.pending.v1', JSON.stringify([
    ['a', { prompt: 'already accepted', engineId: 'codex', taskKind: 'coding', collaboration: true, clientRequestId: 'request-accepted', completionCriteria: { text: 'old task', requiredFiles: [] }, attachmentsRequired: true, attachmentManifest: createAttachmentManifest([{ name: 'notes.md', content: 'page-only source' }]) }],
    ['retry:turn-retry', { prompt: 'retry accepted', engineId: 'local', clientRequestId: 'retry-accepted' }],
  ]))
  const turn = (id: string, clientRequestId: string): Turn => ({ id, sessionId: 'a', prompt: id, engineId: 'local', status: 'queued', createdAt: '', startedAt: null, completedAt: null, error: null, usage: { inputTokens: null, outputTokens: null, cachedTokens: null, costUsd: null }, clientRequestId })
  const { workbench: w, requests } = await mountWorkbench(t, store)
  const selecting = w.selectSession('a')
  requests[0]!.resolve(Response.json(sessionDetail('a', 'Session a', [turn('turn-accepted', 'request-accepted'), turn('turn-retry', 'retry-accepted')])))
  await selecting

  assert.equal(w.pending.value, null)
  assert.equal(w.taskKind.value, 'conversation')
  assert.equal(w.collaboration.value, false)
  assert.equal(w.prompt.value, '')
  assert.equal(w.criteriaDraft.value, null)
  assert.equal(w.needsAttachmentRecovery.value, false)
  assert.equal(store.contents().includes('request-accepted'), false)
  assert.equal(store.contents().includes('retry-accepted'), false)
})

test('switching workspace clears a pending session load and ignores its later response', async t => {
  const { workbench: w, requests } = await mountWorkbench(t)
  const pending = w.selectSession('a')
  assert.equal(w.loadingSession.value, true)
  w.selectWorkspace('workspace-b')
  assert.equal(w.loadingSession.value, false)
  requests[0].resolve(Response.json(sessionDetail('a')))
  await pending
  assert.equal(w.workspaceId.value, 'workspace-b')
  assert.equal(w.sessionId.value, null)
  assert.equal(w.detail.value, null)
  assert.equal(w.loadingSession.value, false)
})
test('a prompt edited immediately before switching stays with its originating session', async t => {
  const { workbench: w, requests } = await mountWorkbench(t)
  const first = w.selectSession('a'); requests[0].resolve(Response.json(sessionDetail('a'))); await first
  w.prompt.value = 'Keep this in A'
  const second = w.selectSession('b'); requests[1].resolve(Response.json(sessionDetail('b'))); await second
  assert.equal(w.prompt.value, '')
  const returned = w.selectSession('a'); requests[2].resolve(Response.json(sessionDetail('a'))); await returned
  assert.equal(w.prompt.value, 'Keep this in A')
})

test('an older same-session response cannot finish or populate a newer pending selection', async t => {
  const { workbench: w, requests } = await mountWorkbench(t)
  const first = w.selectSession('a')
  const second = w.selectSession('a')
  requests[0].resolve(Response.json(sessionDetail('a', 'Older snapshot')))
  await first
  assert.equal(w.detail.value, null)
  assert.equal(w.loadingSession.value, true)
  requests[1].resolve(Response.json(sessionDetail('a', 'Current snapshot')))
  await second
  assert.equal(w.detail.value?.session.title, 'Current snapshot')
  assert.equal(w.loadingSession.value, false)
})

test('returning to a session does not let its old response overwrite the current result', async t => {
  const { workbench: w, requests } = await mountWorkbench(t)
  const first = w.selectSession('a')
  w.selectWorkspace('workspace-b')
  const second = w.selectSession('a')
  requests[1].resolve(Response.json(sessionDetail('a', 'Current snapshot')))
  await second
  requests[0].resolve(Response.json(sessionDetail('a', 'Older snapshot')))
  await first
  assert.equal(w.detail.value?.session.title, 'Current snapshot')
  assert.equal(w.loadingSession.value, false)
})

for (const failure of ['network', 'unauthorized'] as const) {
  test(`a stale ${failure} failure cannot corrupt the current session or finish its load`, async t => {
    const { workbench: w, requests } = await mountWorkbench(t)
    const first = w.selectSession('a')
    w.selectWorkspace('workspace-b')
    const second = w.selectSession('b')
    if (failure === 'network') requests[0].reject(new TypeError('Old request disconnected'))
    else requests[0].resolve(Response.json({ error: 'Old request expired' }, { status: 401 }))
    await first
    assert.equal(w.error.value, '')
    assert.equal(w.authenticated.value, true)
    assert.equal(w.loadingSession.value, true)
    assert.equal(w.workspaceId.value, 'workspace-b')
    assert.equal(w.sessionId.value, 'b')
    requests[1].resolve(Response.json(sessionDetail('b')))
    await second
    assert.equal(w.detail.value?.session.id, 'b')
    assert.equal(w.loadingSession.value, false)
  })
}

test('a current session failure remains visible and finishes its own load', async t => {
  const { workbench: w, requests } = await mountWorkbench(t)
  const current = w.selectSession('a')
  requests[0].reject(new TypeError('Current request disconnected'))
  await current
  assert.equal(w.error.value, 'Current request disconnected')
  assert.equal(w.connection.value, 'offline')
  assert.equal(w.loadingSession.value, false)
})

test('a refresh started before a new same-session selection cannot overwrite its result', async t => {
  const { workbench: w, requests } = await mountWorkbench(t)
  const first = w.selectSession('a')
  requests[0].resolve(Response.json(sessionDetail('a')))
  await first
  const refresh = w.refresh()
  const second = w.selectSession('a')
  requests[2].resolve(Response.json(sessionDetail('a', 'Current snapshot')))
  await second
  requests[1].resolve(Response.json(sessionDetail('a', 'Older refresh')))
  await refresh
  assert.equal(w.detail.value?.session.title, 'Current snapshot')
})

test('a previous selection refresh failure cannot erase a newly loaded session', async t => {
  const { workbench: w, requests } = await mountWorkbench(t)
  const first = w.selectSession('a')
  requests[0].resolve(Response.json(sessionDetail('a')))
  await first
  const refresh = w.refresh()
  const second = w.selectSession('a')
  requests[2].resolve(Response.json(sessionDetail('a', 'Current snapshot')))
  await second
  requests[1].resolve(Response.json({ error: 'Old request expired' }, { status: 401 }))
  await refresh
  assert.equal(w.authenticated.value, true)
  assert.equal(w.error.value, '')
  assert.equal(w.detail.value?.session.title, 'Current snapshot')
})

test('draft prompts persist per session across switches and turn.progress tracks live steps', async t => {
  const { workbench: w, requests, emitEvent } = await mountWorkbench(t)
  const first = w.selectSession('a')
  requests[0].resolve(Response.json(sessionDetail('a')))
  await first
  w.prompt.value = 'Draft for session A'
  await Promise.resolve()
  const second = w.selectSession('b')
  requests[1].resolve(Response.json(sessionDetail('b')))
  await second
  assert.equal(w.prompt.value, '')
  w.prompt.value = 'Draft for session B'
  await Promise.resolve()
  const back = w.selectSession('a')
  requests[2].resolve(Response.json(sessionDetail('a')))
  await back
  assert.equal(w.prompt.value, 'Draft for session A')

  emitEvent({ id: 1, type: 'turn.progress', sessionId: 'a', payload: { turnId: 'turn-1', kind: 'command', label: 'npm test', at: '2026-12-09T00:00:00Z' }, createdAt: '2026-12-09T00:00:00Z' })
  assert.equal(w.turnProgress.value['turn-1']?.length, 1)
  assert.equal(w.turnProgress.value['turn-1']?.[0]?.label, 'npm test')
})

test('streaming deltas stay transient, ignore other sessions, and clear on a session switch', async t => {
  const { workbench: w, requests, emitEvent } = await mountWorkbench(t)
  const selected = w.selectSession('a'); requests[0].resolve(Response.json(sessionDetail('a'))); await selected
  emitEvent({ id: 1, type: 'message.delta', sessionId: 'a', payload: { turnId: 'turn-a', content: 'Hello ' } })
  emitEvent({ id: 2, type: 'message.delta', sessionId: 'a', payload: { turnId: 'turn-a', content: 'world' } })
  emitEvent({ id: 2, type: 'message.delta', sessionId: 'a', payload: { turnId: 'turn-a', content: 'world' } })
  emitEvent({ id: 3, type: 'message.delta', sessionId: 'b', payload: { turnId: 'turn-b', content: 'private' } })
  assert.equal(w.streamingDrafts.value['turn-a'], 'Hello world')
  assert.equal(w.streamingDrafts.value['turn-b'], undefined)
  assert.deepEqual(w.detail.value?.messages, [])
  w.selectWorkspace('workspace-b')
  assert.deepEqual(w.streamingDrafts.value, {})
})

test('attachments and explicit task kind restore only for their session and clear at workspace switch', async t => {
  const { workbench: w, requests } = await mountWorkbench(t)
  const first = w.selectSession('a'); requests[0].resolve(Response.json(sessionDetail('a'))); await first
  w.attachments.value = [{ name: 'notes.md', content: 'only A' }]
  w.taskKind.value = 'conversation'
  const second = w.selectSession('b'); requests[1].resolve(Response.json(sessionDetail('b'))); await second
  assert.deepEqual(w.attachments.value, [])
  const back = w.selectSession('a'); requests[2].resolve(Response.json(sessionDetail('a'))); await back
  assert.deepEqual(w.attachments.value, [{ name: 'notes.md', content: 'only A' }])
  assert.equal(w.taskKind.value, 'conversation')
  w.selectWorkspace('workspace-b')
  assert.deepEqual(w.attachments.value, [])
})

test('an unsent engine choice survives a session round trip and a refresh', async t => {
  const { workbench: w, requests } = await mountWorkbench(t)
  const first = w.selectSession('a'); requests[0].resolve(Response.json(sessionDetail('a'))); await first
  w.engineId.value = 'codex'; w.taskKind.value = 'conversation'; w.prompt.value = 'Use my selected Codex engine'
  const second = w.selectSession('b'); requests[1].resolve(Response.json(sessionDetail('b'))); await second
  assert.equal(w.engineId.value, 'openai')
  const back = w.selectSession('a'); requests[2].resolve(Response.json(sessionDetail('a'))); await back
  assert.equal(w.engineId.value, 'codex')
  const refresh = w.refresh(); requests[3].resolve(Response.json(sessionDetail('a'))); await refresh
  assert.equal(w.engineId.value, 'codex')
  assert.equal(w.taskKind.value, 'conversation')
})
