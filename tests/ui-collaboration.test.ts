import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createRenderer, nextTick } from 'vue'
import type { AppEvent, Bootstrap, SessionDetail, Turn } from '../src/shared/types.ts'
import type { CollaborationDetail } from '../src/shared/collaboration.ts'
import { SubmissionLedger } from '../src/ui/state.ts'
import { analysisChildEngineBlocker, codingCollaborationBlocker, childModelBlocker, taskKindBlocker } from '../src/ui/workbench.ts'
import { useWorkbench } from '../src/ui/useWorkbench.ts'

function storage() {
  const values = new Map<string, string>()
  return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value) }, removeItem: (key: string) => { values.delete(key) } }
}
const usage = { inputTokens: null, outputTokens: null, cachedTokens: null, costUsd: null }
const sessions = ['a', 'b'].map(id => ({ id, workspaceId: 'workspace', title: id, engineId: 'codex', archived: false, createdAt: '2026-12-11T00:00:00Z', updatedAt: '2026-12-11T00:00:00Z' }))
const data: Bootstrap = {
  sessions, workspaces: [{ id: 'workspace', name: 'Fixture', path: '/fixture', isGit: true, createdAt: '' }],
  engines: [{ id: 'codex', name: 'Codex', ready: true, description: '', capabilities: { steer: false, tools: true, write: true, fileWrite: true, shellExec: true, projectRead: true } }],
  settings: { dataDir: '/fixture', maxParallel: 1, autoArchiveDays: 7, openaiBaseUrl: '', openaiModel: '', apiKeyConfigured: false, codexModel: '', host: '127.0.0.1', port: 1 },
  stats: { queued: 0, running: 0, completed: 0, assetBytes: 0 },
}
const turn = (id = 'root-a', overrides: Partial<Turn> = {}): Turn => ({ id, sessionId: 'a', prompt: 'Review project', engineId: 'codex', taskKind: 'analysis', collaboration: true, status: 'running', clientRequestId: id, usage, createdAt: '', startedAt: null, completedAt: null, error: null, ...overrides })
const detail = (id = 'a', turns: Turn[] = []): SessionDetail => ({ session: sessions.find(s => s.id === id)!, messages: [], turns })
const collaboration = (turnId = 'root-a', phase: CollaborationDetail['phase'] = 'planning'): CollaborationDetail => ({ turnId, phase, createdAt: '', startedAt: null, deadlineAt: null, stages: [] })
const until = async (condition: () => boolean) => {
  for (let attempt = 0; attempt < 100 && !condition(); attempt++) await new Promise<void>(resolve => setImmediate(resolve))
  assert.ok(condition(), 'local UI fixture did not settle')
}

async function mountWorkbench(t: TestContext, persisted = storage(), initial: Record<string, SessionDetail> = {}, bootstrap = data) {
  type Request = { path: string; body: any; init?: RequestInit; resolve(response: Response): void; reject(cause: unknown): void }
  const requests: Request[] = []
  let source: { onmessage?: (event: { data: string }) => void; onopen?: () => void } | undefined
  const globals = {
    window: Object.assign(new EventTarget(), { sessionStorage: persisted }),
    EventSource: class { static OPEN = 1; readyState = 1; onmessage?: (event: { data: string }) => void; onopen?: () => void; constructor() { source = this }; close() {} },
  }
  const previous = Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const)
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { configurable: true, writable: true, value })
  t.mock.method(globalThis, 'fetch', async (path: string, init?: RequestInit) => {
    if (path === '/api/auth') return Response.json({ authenticated: init?.method !== 'DELETE' })
    if (path === '/api/bootstrap') return Response.json(bootstrap)
    const session = /^\/api\/sessions\/([^/]+)$/.exec(path)?.[1]
    if (session) return Response.json(initial[session] ?? detail(session))
    return new Promise<Response>((resolve, reject) => requests.push({ path, init, body: init?.body ? JSON.parse(String(init.body)) : undefined, resolve, reject }))
  })
  const renderer = createRenderer<object, object>({ createElement: () => ({}), createText: () => ({}), createComment: () => ({}), insert() {}, remove() {}, setText() {}, setElementText() {}, patchProp() {}, parentNode: () => null, nextSibling: () => null })
  let w!: ReturnType<typeof useWorkbench>
  const app = renderer.createApp({ setup() { w = useWorkbench(); return () => null } }); app.mount({})
  let mounted = true
  const stop = () => {
    if (!mounted) return
    mounted = false; app.unmount()
    for (const [key, descriptor] of previous) { if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key) }
  }
  t.after(stop)
  await w.initialize()
  await w.selectSession('a')
  return { w, requests, stop, persisted, open: () => source?.onopen?.(), emit: (event: Partial<AppEvent>) => source?.onmessage?.({ data: JSON.stringify(event) }) }
}

test('analysis requires declared project-read capability and still respects engine readiness', () => {
  const engine = data.engines[0]!
  assert.match(taskKindBlocker({ ...engine, capabilities: { ...engine.capabilities, projectRead: undefined } }, 'analysis'), /读取|只读|分析/)
  assert.equal(taskKindBlocker(engine, 'analysis'), '')
  assert.match(taskKindBlocker({ ...engine, ready: false, reason: 'CLI unavailable' }, 'analysis'), /CLI unavailable/)
  assert.equal(analysisChildEngineBlocker(engine), '')
  assert.match(analysisChildEngineBlocker({ ...engine, ready: false, reason: 'CLI unavailable' }), /CLI unavailable/)
  assert.match(analysisChildEngineBlocker({ ...engine, id: 'local' }), /仅支持/)
  assert.match(analysisChildEngineBlocker({ ...engine, capabilities: { ...engine.capabilities, projectRead: undefined } }), /只读/)
  assert.equal(codingCollaborationBlocker(data.workspaces[0], engine), '')
  assert.match(codingCollaborationBlocker({ isGit: false }, engine), /Git/)
  assert.match(codingCollaborationBlocker(data.workspaces[0], { ...engine, ready: false, reason: 'CLI unavailable' }), /CLI unavailable/)
  assert.match(codingCollaborationBlocker(data.workspaces[0], { ...engine, capabilities: { ...engine.capabilities, shellExec: undefined } }), /命令/)
  assert.equal(childModelBlocker('review-v2'), '')
  assert.match(childModelBlocker('review model'), /空格/)
  assert.match(childModelBlocker('-review'), /连字符/)
  assert.match(childModelBlocker('m'.repeat(129)), /128/)
})

test('collaboration identity survives storage reload and cannot change while uncertain', () => {
  const persisted = storage(), ledger = new SubmissionLedger(persisted, () => 'request-analysis')
  const payload = { prompt: 'Review', engineId: 'codex', taskKind: 'analysis' as const, collaboration: true }
  ledger.begin('a', payload)
  const reloaded = new SubmissionLedger(persisted, () => 'replacement')
  assert.deepEqual(reloaded.pending('a'), { ...payload, clientRequestId: 'request-analysis' })
  assert.throws(() => reloaded.begin('a', { ...payload, collaboration: false }), /尚未确认/)
  assert.equal(reloaded.begin('a', payload).clientRequestId, 'request-analysis')
})

function automaticBootstrap(): Bootstrap {
  const bootstrap = structuredClone(data)
  bootstrap.engines[0]!.capabilities.textDelegation = true
  bootstrap.engines.push({ id: 'claude', name: 'Claude Code', ready: true, description: '', capabilities: { steer: false, tools: true, write: true, fileWrite: true, shellExec: true, projectRead: true, nativeChat: true, textDelegation: true } })
  bootstrap.settings.delegationEngines = ['codex', 'claude']
  bootstrap.settings.maxCollaborationTasks = 0
  bootstrap.settings.delegationTokenBudget = 25000
  return bootstrap
}

test('Gemini coding waits for a fixed model before sending', async t => {
  const bootstrap = structuredClone(data)
  bootstrap.engines.push({ ...bootstrap.engines[0]!, id: 'gemini', name: 'Gemini CLI' })
  const h = await mountWorkbench(t, storage(), {}, bootstrap)
  h.w.engineId.value = 'gemini'; h.w.taskKind.value = 'coding'; h.w.prompt.value = 'Edit project'
  for (const model of ['', 'auto', 'auto-gemini', 'flash', 'pro']) {
    h.w.bootstrap.value!.settings.geminiModel = model
    assert.match(h.w.submissionError.value, /固定模型/)
    await h.w.submit()
    assert.equal(h.requests.length, 0)
  }
  h.w.bootstrap.value!.settings.geminiModel = 'gemini-fixture'
  assert.equal(h.w.submissionError.value, '')
})

test('automatic delegation requires explicit permissions and supported capabilities without widening task access', async t => {
  const bootstrap = automaticBootstrap(), h = await mountWorkbench(t, storage(), {}, bootstrap)
  assert.equal(h.w.autoDelegate.value, false)
  h.w.autoDelegate.value = true; h.w.prompt.value = 'Compare independent ideas'
  assert.equal(h.w.autoDelegationError.value, '')
  h.w.bootstrap.value!.settings.delegationEngines = []
  assert.match(h.w.submissionError.value, /允许|授权|名单/)
  await h.w.submit(); assert.equal(h.requests.length, 0)
  h.w.bootstrap.value!.settings.delegationEngines = ['claude']
  h.w.bootstrap.value!.engines.find(engine => engine.id === 'claude')!.capabilities.textDelegation = false
  assert.match(h.w.submissionError.value, /可用|委派/)
  h.w.bootstrap.value!.engines.find(engine => engine.id === 'claude')!.capabilities.textDelegation = true
  h.w.attachments.value = [{ kind: 'image', name: 'image.png', mimeType: 'image/png', data: 'AA==' }]
  assert.match(h.w.submissionError.value, /图片/)
  h.w.attachments.value = []
  h.w.engineId.value = 'claude'
  h.w.bootstrap.value!.engines.find(engine => engine.id === 'claude')!.capabilities.nativeChat = false
  assert.match(h.w.submissionError.value, /对话|只读/)
})

test('automatic delegation is mutually exclusive with manual collaboration and submits only its explicit opt-in', async t => {
  const h = await mountWorkbench(t, storage(), {}, automaticBootstrap())
  h.w.taskKind.value = 'analysis'; h.w.collaboration.value = true; h.w.nestedAnalysis.value = true
  h.w.autoDelegate.value = true
  assert.equal(h.w.collaboration.value, false); assert.equal(h.w.nestedAnalysis.value, false)
  h.w.collaboration.value = true
  assert.equal(h.w.autoDelegate.value, false)
  h.w.autoDelegate.value = true; h.w.prompt.value = 'Compare independent ideas'
  const sending = h.w.submit(), sent = h.requests.at(-1)!
  assert.equal(sent.body.autoDelegate, true); assert.equal(sent.body.collaboration, false)
  assert.equal(sent.body.delegationEngines, undefined)
  assert.equal(sent.body.maxTasks, undefined); assert.equal(sent.body.tokenBudget, undefined)
  assert.equal(sent.body.nestedAnalysis, undefined); assert.equal(sent.body.childEngineId, undefined)
  sent.resolve(Response.json(turn('auto-parent', { autoDelegate: true }))); await sending
})

test('automatic submission keeps its opt-in across uncertain reload even after settings change', async t => {
  const persisted = storage(), bootstrap = automaticBootstrap(), h = await mountWorkbench(t, persisted, {}, bootstrap)
  h.w.autoDelegate.value = true; h.w.prompt.value = 'Review independent material'
  const first = h.w.submit(), sent = h.requests.at(-1)!
  sent.reject(new TypeError('Response lost')); await first; h.stop()
  bootstrap.settings.delegationEngines = []; bootstrap.settings.maxCollaborationTasks = 6; bootstrap.settings.delegationTokenBudget = 1
  const reloaded = await mountWorkbench(t, persisted, {}, bootstrap)
  assert.equal(reloaded.w.autoDelegate.value, true)
  const retry = reloaded.w.submit(), retried = reloaded.requests.at(-1)!
  assert.deepEqual(retried.body, sent.body)
  retried.resolve(Response.json(turn('auto-parent', { autoDelegate: true }))); await retry
  assert.equal(reloaded.w.autoDelegate.value, false, 'a recovered opt-in expires with the original request')
})

test('automatic authorization is part of the submission identity and remains a snapshot', () => {
  const persisted = storage(), ledger = new SubmissionLedger(persisted, () => 'auto-id')
  const payload = { prompt: 'Compare', engineId: 'codex', autoDelegate: true, delegationEngines: ['claude' as const], maxTasks: 0 }
  ledger.begin('a', payload)
  payload.delegationEngines.push('codex' as 'claude')
  const reloaded = new SubmissionLedger(persisted)
  assert.deepEqual(reloaded.pending('a')?.delegationEngines, ['claude'])
  assert.throws(() => reloaded.begin('a', { ...payload, delegationEngines: ['claude'], maxTasks: 6 }), /尚未确认/)
  assert.throws(() => reloaded.begin('a', { ...payload, delegationEngines: ['claude'], autoDelegate: false }), /尚未确认/)
})

test('analysis collaboration is off by default and session draft choices survive switching and reload', async t => {
  const h = await mountWorkbench(t)
  assert.equal(h.w.collaboration.value, false)
  h.w.taskKind.value = 'analysis'; h.w.collaboration.value = true; h.w.prompt.value = 'Keep analysis A'
  h.w.attachments.value = [{ name: 'notes.md', content: 'Captured reference' }]
  await h.w.selectSession('b')
  assert.equal(h.w.collaboration.value, false)
  await h.w.selectSession('a')
  assert.equal(h.w.taskKind.value, 'analysis'); assert.equal(h.w.collaboration.value, true)
  h.stop()
  const reloaded = await mountWorkbench(t, h.persisted)
  assert.equal(reloaded.w.prompt.value, 'Keep analysis A')
  assert.equal(reloaded.w.taskKind.value, 'analysis'); assert.equal(reloaded.w.collaboration.value, true)
  assert.deepEqual(reloaded.w.attachments.value, [])
  assert.equal(reloaded.w.needsAttachmentRecovery.value, true)
  assert.equal(reloaded.w.restoreMissingAttachments([{ name: 'notes.md', content: 'Different reference' }]), false)
  assert.equal(reloaded.w.needsAttachmentRecovery.value, true)
  assert.equal(reloaded.w.restoreMissingAttachments([{ name: 'notes.md', content: 'Captured reference' }]), true)
  assert.equal(reloaded.w.needsAttachmentRecovery.value, false)
  assert.equal(reloaded.w.collaboration.value, true)
  assert.deepEqual(reloaded.w.attachments.value, [{ name: 'notes.md', content: 'Captured reference' }])
})

test('uncertain analysis submission reload sends exactly its captured collaboration payload and ID', async t => {
  const h = await mountWorkbench(t)
  h.w.prompt.value = 'Review'; h.w.taskKind.value = 'analysis'; h.w.collaboration.value = true
  const first = h.w.submit(), sent = h.requests.at(-1)!
  assert.equal(sent.body.taskKind, 'analysis'); assert.equal(sent.body.collaboration, true)
  sent.reject(new TypeError('Response lost')); await first; h.stop()
  const reloaded = await mountWorkbench(t, h.persisted)
  assert.equal(reloaded.w.collaboration.value, true); assert.equal(reloaded.w.pending.value?.clientRequestId, sent.body.clientRequestId)
  reloaded.w.collaboration.value = false; reloaded.w.taskKind.value = 'conversation'; reloaded.w.prompt.value = 'Unsent edits'
  const retry = reloaded.w.submit(), retried = reloaded.requests.at(-1)!
  assert.deepEqual(retried.body, sent.body)
  retried.resolve(Response.json(turn('accepted', { clientRequestId: sent.body.clientRequestId }))); await retry
  assert.equal(reloaded.w.pending.value, null)
})

test('an old uncertain ordinary submission overrides a newer analysis draft without adopting its options', async t => {
  const persisted = storage()
  persisted.setItem('omnis.composer.v2', JSON.stringify([['a', { taskKind: 'analysis', collaboration: true, childEngineId: 'openai', childModel: 'new', nestedAnalysis: true, engineId: 'codex', attachments: [{ name: 'newer.md', content: 'Unsent draft' }] }]]))
  new SubmissionLedger(persisted, () => 'legacy-uncertain').begin('a', { prompt: 'Legacy prompt', engineId: 'codex' })
  const h = await mountWorkbench(t, persisted)
  assert.equal(h.w.collaboration.value, false)
  assert.equal(h.w.taskKind.value, 'conversation', 'legacy submissions without an explicit task kind use the safer conversation default')
  assert.deepEqual(h.w.attachments.value, [])
  assert.deepEqual([h.w.childEngineId.value, h.w.childModel.value, h.w.nestedAnalysis.value], ['', '', false])
  const retry = h.w.submit(), sent = h.requests.at(-1)!
  assert.deepEqual(sent.body, { prompt: 'Legacy prompt', engineId: 'codex', clientRequestId: 'legacy-uncertain' })
  sent.resolve(Response.json(turn('legacy-receipt', { collaboration: undefined, taskKind: undefined }))); await retry
})

test('parent retry preserves collaboration identity in its persistent ledger across uncertainty', async t => {
  const h = await mountWorkbench(t), parent = turn('failed-root', { status: 'failed' })
  const first = h.w.retry(parent), sent = h.requests.at(-1)!
  assert.equal(sent.path, '/api/turns/failed-root/retry')
  sent.reject(new TypeError('Retry response lost')); await assert.rejects(first)
  const pending = new SubmissionLedger(h.persisted).pending('retry:failed-root')
  assert.equal(pending?.taskKind, 'analysis'); assert.equal(pending?.collaboration, true)
  const retry = h.w.retry(parent), retried = h.requests.at(-1)!
  assert.deepEqual(retried.body, sent.body)
  retried.resolve(Response.json(turn('new-root'))); await retry
})

test('coding collaboration submits only for a Git workspace on Codex and carries the user opt-in', async t => {
  const bootstrap = structuredClone(data)
  bootstrap.workspaces.push({ id: 'plain', name: 'Plain folder', path: '/plain', isGit: false, createdAt: '' })
  const h = await mountWorkbench(t, storage(), {}, bootstrap)
  h.w.prompt.value = 'Implement the feature'
  h.w.taskKind.value = 'coding'
  h.w.collaboration.value = true
  assert.equal(h.w.codingCollaborationError.value, '')
  const sending = h.w.submit()
  const sent = h.requests.at(-1)!
  sent.resolve(Response.json(turn('coding-parent', { taskKind: 'coding', collaboration: true })))
  await sending
  assert.equal(sent.body.taskKind, 'coding')
  assert.equal(sent.body.collaboration, true)

  h.w.workspaceId.value = 'plain'
  h.w.prompt.value = 'Implement in a plain folder'
  h.w.collaboration.value = true
  assert.match(h.w.codingCollaborationError.value, /Git/)
  const requestCount = h.requests.length
  await h.w.submit()
  assert.equal(h.requests.length, requestCount)
  h.w.collaboration.value = false
  const sendingOrdinary = h.w.submit()
  assert.equal(h.requests.length, requestCount + 1)
  const ordinary = h.requests.at(-1)!
  assert.equal(ordinary.body.collaboration, false)
  ordinary.resolve(Response.json(turn('plain-parent', { taskKind: 'coding', collaboration: false })))
  await sendingOrdinary
})

test('analysis child engine and model are optional, validated and preserved in uncertain submission identity', async t => {
  const bootstrap = structuredClone(data)
  bootstrap.engines.push({ id: 'openai', name: 'OpenAI', ready: true, description: '', capabilities: { steer: false, tools: true, write: false, projectRead: true } })
  bootstrap.settings.openaiModel = 'analysis-default'
  const persisted = storage(), h = await mountWorkbench(t, persisted, {}, bootstrap)
  h.w.taskKind.value = 'analysis'
  h.w.collaboration.value = true
  h.w.childEngineId.value = 'openai'
  h.w.childModel.value = 'review-model-v2'
  h.w.prompt.value = 'Review the architecture'
  const first = h.w.submit(), sent = h.requests.at(-1)!
  sent.reject(new TypeError('Response lost'))
  await first
  assert.equal(sent.body.childEngineId, 'openai')
  assert.equal(sent.body.childModel, 'review-model-v2')
  h.stop()

  const reloaded = await mountWorkbench(t, persisted, {}, bootstrap)
  assert.equal(reloaded.w.childEngineId.value, 'openai')
  assert.equal(reloaded.w.childModel.value, 'review-model-v2')
  reloaded.w.childEngineId.value = ''
  reloaded.w.childModel.value = 'new-unsent-edit'
  const retry = reloaded.w.submit(), retried = reloaded.requests.at(-1)!
  assert.deepEqual(retried.body, sent.body)
  retried.resolve(Response.json(turn('analysis-parent', { clientRequestId: sent.body.clientRequestId })))
  await retry
})

test('analysis child-model overrides reject whitespace and control characters before a request is queued', async t => {
  const h = await mountWorkbench(t)
  h.w.taskKind.value = 'analysis'
  h.w.collaboration.value = true
  h.w.childModel.value = 'model with spaces'
  h.w.prompt.value = 'Review'
  await h.w.submit()
  assert.equal(h.requests.length, 0)
  assert.match(h.w.collaborationError.value, /模型|空格|控制/)
  assert.equal(h.w.pending.value, null)
})

test('switching task kinds clears child analysis routing choices', async t => {
  const h = await mountWorkbench(t)
  h.w.taskKind.value = 'analysis'
  h.w.childEngineId.value = 'openai'
  h.w.childModel.value = 'review-v2'
  h.w.taskKind.value = 'coding'
  assert.equal(h.w.childEngineId.value, '')
  assert.equal(h.w.childModel.value, '')
})

test('nested analysis is opt-in, resets with collaboration, and keeps its uncertain submission identity', async t => {
  const persisted = storage(), h = await mountWorkbench(t, persisted)
  h.w.taskKind.value = 'analysis'
  h.w.collaboration.value = true
  assert.equal(h.w.nestedAnalysis.value, false)
  h.w.nestedAnalysis.value = true
  h.w.prompt.value = 'Review recursively'
  const first = h.w.submit(), sent = h.requests.at(-1)!
  assert.equal(sent.body.nestedAnalysis, true)
  sent.reject(new TypeError('Response lost'))
  await first
  h.stop()
  const reloaded = await mountWorkbench(t, persisted)
  assert.equal(reloaded.w.nestedAnalysis.value, true)
  reloaded.w.nestedAnalysis.value = false
  reloaded.w.prompt.value = 'Edited while uncertain'
  const retry = reloaded.w.submit(), retried = reloaded.requests.at(-1)!
  assert.deepEqual(retried.body, sent.body)
  retried.resolve(Response.json(turn('nested-parent', { nestedAnalysis: true })))
  await retry
  reloaded.w.taskKind.value = 'coding'
  assert.equal(reloaded.w.nestedAnalysis.value, false)
})

test('stored coding collaboration becomes a blocking error when its Git/Codex prerequisites disappear', async t => {
  const bootstrap = structuredClone(data)
  bootstrap.workspaces[0]!.isGit = false
  const h = await mountWorkbench(t, storage(), {}, bootstrap)
  h.w.taskKind.value = 'coding'
  h.w.collaboration.value = true
  h.w.prompt.value = 'Keep collaboration'
  assert.match(h.w.submissionError.value, /Git/)
  await h.w.submit()
  assert.equal(h.requests.length, 0)
})

test('legacy and ordinary turns never request collaboration details', async t => {
  const legacy = turn('legacy', { taskKind: undefined, collaboration: undefined })
  const ordinary = turn('ordinary', { collaboration: false })
  const h = await mountWorkbench(t, storage(), { a: detail('a', [legacy, ordinary]) })
  await nextTick()
  assert.equal(h.requests.length, 0)
  assert.deepEqual(h.w.collaborationDetails.value, {})
})

test('collaboration events reload authoritative details once at a time and parent status reloads final evidence', async t => {
  const h = await mountWorkbench(t, storage(), { a: detail('a', [turn()]) })
  await until(() => h.requests.length === 1)
  assert.equal(h.requests[0]!.path, '/api/turns/root-a/collaboration')
  assert.equal(h.requests[0]!.init?.credentials, 'same-origin')
  h.emit({ type: 'collaboration.updated', sessionId: 'b', payload: { turnId: 'root-a' } })
  h.emit({ type: 'collaboration.updated', sessionId: 'a', payload: { turnId: 'other-root' } })
  h.emit({ type: 'collaboration.updated', sessionId: 'a', payload: { turnId: 'root-a', phase: 'do not trust event content' } })
  h.emit({ type: 'collaboration.updated', sessionId: 'a', payload: { turnId: 'root-a' } })
  assert.equal(h.requests.length, 1, 'in-flight detail reads must not overlap')
  h.requests[0]!.resolve(Response.json(collaboration()))
  await until(() => h.requests.length === 2)
  h.requests[1]!.resolve(Response.json(collaboration('root-a', 'waiting')))
  await until(() => h.w.collaborationDetails.value['root-a']?.phase === 'waiting')
  assert.deepEqual(h.w.detail.value?.messages, [])
  h.w.detail.value = detail('a', [turn('root-a', { status: 'completed' })])
  await until(() => h.requests.length === 3)
  h.requests[2]!.resolve(Response.json(collaboration('root-a', 'completed')))
  await until(() => h.w.collaborationDetails.value['root-a']?.phase === 'completed')
})

test('a late collaboration response is rejected after leaving and returning to the same session and turn', async t => {
  const h = await mountWorkbench(t, storage(), { a: detail('a', [turn()]) })
  await until(() => h.requests.length === 1)
  await h.w.selectSession('b')
  await h.w.selectSession('a')
  await until(() => h.requests.length === 2)
  h.requests[1]!.resolve(Response.json(collaboration('root-a', 'synthesizing')))
  await until(() => h.w.collaborationDetails.value['root-a']?.phase === 'synthesizing')
  h.requests[0]!.resolve(Response.json(collaboration('root-a', 'planning')))
  await new Promise<void>(resolve => setImmediate(resolve))
  assert.equal(h.w.collaborationDetails.value['root-a']?.phase, 'synthesizing')
})

test('reconnecting reloads stage evidence even while the visible parent status remains running', async t => {
  const h = await mountWorkbench(t, storage(), { a: detail('a', [turn()]) })
  await until(() => h.requests.length === 1)
  h.requests[0]!.resolve(Response.json(collaboration()))
  await until(() => h.w.collaborationDetails.value['root-a']?.phase === 'planning')
  h.open()
  await until(() => h.requests.length === 2)
  h.requests[1]!.resolve(Response.json(collaboration('root-a', 'synthesizing')))
  await until(() => h.w.collaborationDetails.value['root-a']?.phase === 'synthesizing')
  assert.equal(h.w.detail.value?.turns[0]?.status, 'running')
})

test('removing a parent turn rejects its pending detail and stale unauthorized failures do not unpair', async t => {
  const h = await mountWorkbench(t, storage(), { a: detail('a', [turn()]) })
  await until(() => h.requests.length === 1)
  h.w.detail.value = detail('a', [turn('replacement')])
  await until(() => h.requests.length === 2)
  h.requests[0]!.resolve(Response.json({ error: 'Stale credential error' }, { status: 401 }))
  h.requests[1]!.resolve(Response.json(collaboration('replacement', 'waiting')))
  await until(() => h.w.collaborationDetails.value.replacement?.phase === 'waiting')
  assert.equal(h.w.authenticated.value, true)
  assert.equal(h.w.collaborationDetails.value['root-a'], undefined)
  assert.equal(h.w.error.value, '')
})

test('current detail errors remain visible and a manual refresh recovers without leaking a mismatched turn', async t => {
  const h = await mountWorkbench(t, storage(), { a: detail('a', [turn()]) })
  await until(() => h.requests.length === 1)
  h.requests[0]!.resolve(Response.json(collaboration('wrong-parent')))
  await until(() => !!h.w.collaborationErrors.value['root-a'])
  assert.equal(h.w.collaborationDetails.value['root-a'], undefined)
  assert.match(h.w.collaborationErrors.value['root-a']!, /不匹配/)
  const reload = h.w.refreshCollaboration('root-a')
  h.requests[1]!.resolve(Response.json({ error: 'Fixture offline' }, { status: 503 })); await reload
  assert.equal(h.w.collaborationErrors.value['root-a'], 'Fixture offline')
  const recovered = h.w.refreshCollaboration('root-a')
  h.requests[2]!.resolve(Response.json(collaboration('root-a', 'completed'))); await recovered
  assert.equal(h.w.collaborationDetails.value['root-a']?.phase, 'completed')
  assert.equal(h.w.collaborationErrors.value['root-a'], undefined)
})

test('a current authenticated detail failure unpairs and clears selected evidence', async t => {
  const h = await mountWorkbench(t, storage(), { a: detail('a', [turn()]) })
  await until(() => h.requests.length === 1)
  h.requests[0]!.resolve(Response.json({ error: 'Current token expired' }, { status: 401 }))
  await until(() => !h.w.authenticated.value)
  assert.equal(h.w.detail.value, null)
  assert.deepEqual(h.w.collaborationDetails.value, {})
  assert.match(h.w.error.value, /凭据/)
})
