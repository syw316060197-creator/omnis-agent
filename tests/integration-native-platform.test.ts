import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type ServerResponse } from 'node:http'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startServer } from '../src/server/server.js'
import type { AppSettings, Bootstrap, Session, SessionDetail, Turn, UsageSummary, Workspace } from '../src/shared/types.js'
import type { CollaborationDetail } from '../src/shared/collaboration.js'
import type { ModelConfiguration } from '../src/shared/model-config.js'

interface Invocation { engine: string; input: string; args: string[]; startedAt: number; cwd?: string; model?: string; tools?: unknown[]; secretEnvironment?: boolean; nativeSessionId?: string }
interface FixtureControl { count?: number; answer?: string; routed?: boolean; routeEngines?: string[]; invalidEngine?: boolean; failChild?: boolean; childRequired?: boolean; holdStage?: 'plan' | 'child'; childDelayMs?: number }
const ACCESS_SECRET = 'fixture-only-native-platform-access-secret'
const API_SECRET = 'fixture-only-native-platform-provider-secret'

function environment(values: Record<string, string>) {
  const before = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]))
  Object.assign(process.env, values)
  return () => { for (const [key, value] of Object.entries(before)) if (value === undefined) delete process.env[key]; else process.env[key] = value }
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'omnis-native-platform-'))
  const project = join(root, 'project'), dataDir = join(root, 'data'), log = join(root, 'calls.ndjson'), controlPath = join(root, 'control.json')
  await mkdir(project)
  await writeFile(join(project, 'README.txt'), 'Temporary native platform integration fixture.\n')
  await writeFile(log, '')
  await writeFile(controlPath, '{}')
  const codexPath = join(root, 'codex-fixture.cjs')
  await writeFile(codexPath, [
    "const fs=require('node:fs'),crypto=require('node:crypto');const args=process.argv.slice(2),input=fs.readFileSync(0,'utf8');",
    'const control=JSON.parse(fs.readFileSync(' + JSON.stringify(controlPath) + ",'utf8'));",
    "const session=args.includes('resume')?args[args.indexOf('resume')+1]:crypto.randomUUID();",
    // Codex exec resume reports cumulative thread counters, including prior ordinary turns.
    'const turnCount=1+fs.readFileSync(' + JSON.stringify(log) + ",'utf8').split(String.fromCharCode(10)).filter(line=>line.includes(session)).length;",
    'fs.appendFileSync(' + JSON.stringify(log) + ",JSON.stringify({engine:'codex',input,args,startedAt:Date.now(),cwd:process.cwd(),nativeSessionId:session,secretEnvironment:Boolean(process.env.OMNIS_ACCESS_TOKEN||process.env.OMNIS_API_KEY)})+'\\n');",
    "const kind=/OMNIS_[A-Z_]*PLAN/.test(input)?'plan':/OMNIS_[A-Z_]*CHILD/.test(input)?'child':/OMNIS_[A-Z_]*SYNTHESIS/.test(input)?'synthesis':'ordinary';",
    "if(control.holdStage===kind){setInterval(()=>{},1000)}else{const run=()=>{if(control.failChild&&kind==='child'){console.log(JSON.stringify({type:'turn.failed',error:{message:'fixture child failed'}}));return}",
    "let content=kind==='plan'?(control.answer!==undefined?JSON.stringify({answer:control.answer}):JSON.stringify({tasks:Array.from({length:control.count??6},(_,i)=>({title:'Independent item '+(i+1),prompt:'Only assigned item '+(i+1),...(control.childRequired!==undefined?{required:control.childRequired}:{}),...(control.routed?{engineId:control.invalidEngine&&i===0?'local':(control.routeEngines??['openai'])[i%(control.routeEngines??['openai']).length]}:{})}))})):kind==='synthesis'?'Parent synthesis from independent findings':'Native fixture answer';",
    "console.log(JSON.stringify({type:'thread.started',thread_id:session}));console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:content}}));console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:9*turnCount,cached_input_tokens:2*turnCount,output_tokens:3*turnCount}}));};if(kind==='child'&&control.childDelayMs)setTimeout(run,control.childDelayMs);else run();}",
  ].join('\n'))
  const claudePath = join(root, 'claude-fixture.cjs')
  await writeFile(claudePath, [
    "const fs=require('node:fs'),crypto=require('node:crypto');const args=process.argv.slice(2),input=fs.readFileSync(0,'utf8');",
    'const control=JSON.parse(fs.readFileSync(' + JSON.stringify(controlPath) + ",'utf8'));",
    'fs.appendFileSync(' + JSON.stringify(log) + ",JSON.stringify({engine:'claude',input,args,startedAt:Date.now(),cwd:process.cwd(),secretEnvironment:Boolean(process.env.OMNIS_ACCESS_TOKEN||process.env.OMNIS_API_KEY)})+'\\n');",
    'const content=' + JSON.stringify('Independent child finding ' + API_SECRET + ' ' + ACCESS_SECRET) + ';',
    "const done=()=>console.log(JSON.stringify({type:'result',subtype:'success',is_error:false,result:content,session_id:crypto.randomUUID(),usage:{input_tokens:9,cache_read_input_tokens:1,output_tokens:2}}));if(control.childDelayMs)setTimeout(done,control.childDelayMs);else done();",
  ].join('\n'))
  const restore = environment({
    OMNIS_CODEX_PATH: codexPath, OMNIS_CLAUDE_PATH: claudePath, OMNIS_GEMINI_PATH: join(root, 'unavailable-gemini.exe'), OMNIS_DEEPSEEK_PATH: join(root, 'unavailable-deepseek.exe'),
    OMNIS_ACCESS_TOKEN: ACCESS_SECRET, OMNIS_API_KEY: API_SECRET,
  })
  const held = new Set<ServerResponse>()
  const model = createServer((request, response) => { void (async () => {
    let raw = ''
    for await (const chunk of request) raw += String(chunk)
    const body = JSON.parse(raw), messages = body.messages as { role: string; content: string }[]
    const input = messages.filter(row => row.role === 'user').at(-1)?.content ?? ''
    const control = JSON.parse(await readFile(controlPath, 'utf8')) as FixtureControl
    const kind = /OMNIS_[A-Z_]*PLAN/.test(input) ? 'plan' : /OMNIS_[A-Z_]*CHILD/.test(input) ? 'child' : /OMNIS_[A-Z_]*SYNTHESIS/.test(input) ? 'synthesis' : 'ordinary'
    const call: Invocation = { engine: 'openai', input, args: [], startedAt: Date.now(), model: body.model, tools: body.tools ?? [] }
    const { appendFile } = await import('node:fs/promises')
    await appendFile(log, JSON.stringify(call) + '\n')
    if (control.holdStage === kind) { held.add(response); response.on('close', () => held.delete(response)); return }
    if (kind === 'child' && control.childDelayMs) await new Promise(resolve => setTimeout(resolve, control.childDelayMs))
    if (response.destroyed) return
    if (kind === 'child' && control.failChild) { response.writeHead(400, { 'Content-Type': 'application/json' }); response.end(JSON.stringify({ error: { message: 'fixture child failed' } })); return }
    const content = kind === 'plan' ? JSON.stringify({ tasks: Array.from({ length: control.count ?? 6 }, (_, i) => ({ title: 'Independent item ' + (i + 1), prompt: 'Only assigned item ' + (i + 1), ...(control.childRequired !== undefined ? { required: control.childRequired } : {}), ...(control.routed ? { engineId: control.invalidEngine && i === 0 ? 'local' : (control.routeEngines ?? ['openai'])[i % (control.routeEngines ?? ['openai']).length] } : {}) })) }) : kind === 'synthesis' ? 'Parent synthesis from independent findings' : 'Independent child finding ' + API_SECRET + ' ' + ACCESS_SECRET
    response.writeHead(200, { 'Content-Type': 'application/json' })
    response.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 2, prompt_tokens_details: { cached_tokens: 1 } } }))
  })().catch(error => { response.writeHead(500, { 'Content-Type': 'application/json' }); response.end(JSON.stringify({ error: String(error) })) }) })
  await new Promise<void>(resolve => model.listen(0, '127.0.0.1', resolve))
  const baseUrl = 'http://127.0.0.1:' + (model.address() as { port: number }).port + '/v1'
  let app = await startServer({ dataDir, port: 0 }), cookie = ''
  async function login() {
    const response = await fetch(app.url + '/api/auth', { method: 'POST', headers: { Origin: app.url, 'Content-Type': 'application/json' }, body: JSON.stringify({ token: app.token }) })
    assert.equal(response.status, 200)
    cookie = response.headers.get('set-cookie')!.split(';')[0]
  }
  await login()
  const request = (path: string, method = 'GET', body?: unknown) => fetch(app.url + '/api' + path, { method, headers: { Cookie: cookie, Origin: app.url, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  async function api<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
    const response = await request(path, method, body), value = await response.json()
    assert.ok(response.ok, method + ' ' + path + ' returned ' + response.status + ': ' + JSON.stringify(value))
    return value as T
  }
  const workspace = await api<Workspace>('/workspaces', 'POST', { name: 'Native integration', path: project })
  const session = await api<Session>('/sessions', 'POST', { workspaceId: workspace.id, engineId: 'codex' })
  return { root, project, dataDir, workspace, session, request, api,
    url: () => app.url,
    configureApi: async () => {
      const config = await api<ModelConfiguration>('/model-config/profiles', 'POST', { name: 'Native integration local substitute', baseUrl, apiKey: API_SECRET, model: 'api-child-fixture' })
      await api('/model-config', 'PATCH', { activeProfileId: config.profiles.find(profile => profile.name === 'Native integration local substitute')!.id })
    },
    control: (value: FixtureControl) => writeFile(controlPath, JSON.stringify(value)),
    calls: async () => (await readFile(log, 'utf8')).split('\n').filter(Boolean).map(line => JSON.parse(line) as Invocation),
    restart: async () => { await app.close(); app = await startServer({ dataDir, port: 0 }); await login() },
    close: async () => { try { await app.close() } finally { for (const response of held) response.destroy(); model.closeAllConnections(); await new Promise<void>(resolve => model.close(() => resolve())); restore(); await rm(root, { recursive: true, force: true }) } },
  }
}
type Fixture = Awaited<ReturnType<typeof fixture>>

async function settle(f: Fixture, turn: Turn, sessionId = turn.sessionId): Promise<{ turn: Turn; detail: SessionDetail }> {
  const deadline = Date.now() + 15000
  while (Date.now() < deadline) {
    const detail = await f.api<SessionDetail>('/sessions/' + sessionId), current = detail.turns.find(row => row.id === turn.id)
    if (current && !['queued', 'running'].includes(current.status)) return { turn: current, detail }
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  assert.fail('Turn ' + turn.id + ' did not settle within the fixture deadline')
}

async function waitForCall(f: Fixture, predicate: (call: Invocation) => boolean): Promise<Invocation> {
  const deadline = Date.now() + 10000
  while (Date.now() < deadline) {
    const call = (await f.calls()).find(predicate)
    if (call) return call
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  assert.fail('Expected native platform engine invocation did not start')
}

// A lost settings write must be observable after reopening SQLite, including the zero sentinel.
test('native platform HTTP settings preserve expanded limits and native model selection across restart', { timeout: 30000 }, async () => {
  const f = await fixture()
  try {
    const defaults = await f.api<AppSettings>('/settings')
    assert.equal(defaults.maxParallel, 8)
    assert.equal(defaults.maxCollaborationTasks, 0)
    const selected = { maxParallel: 16, maxCollaborationTasks: 0, claudeModel: 'claude-fixture', geminiModel: 'gemini-fixture', deepseekModel: 'deepseek-fixture', defaultEngineId: 'claude', delegationEngines: ['openai'] }
    await f.api('/settings', 'PATCH', selected)
    await f.restart()
    const saved = await f.api<AppSettings>('/settings')
    for (const [key, value] of Object.entries(selected)) assert.deepEqual(saved[key as keyof AppSettings], value)
    const bootstrap = await f.api<Bootstrap>('/bootstrap')
    assert.equal(bootstrap.settings.maxCollaborationTasks, 0)
    assert.equal(bootstrap.engines.find(engine => engine.id === 'codex')?.capabilities.nativeSession, true)
    for (const body of [{ maxParallel: 17 }, { maxCollaborationTasks: -1 }, { maxCollaborationTasks: 1.5 }, { delegationEngines: ['local'] }]) {
      assert.equal((await f.request('/settings', 'PATCH', body)).status, 400)
    }
    assert.equal((await f.api<AppSettings>('/settings')).maxCollaborationTasks, 0)
    assert.deepEqual(await f.calls(), [])
  } finally { await f.close() }
})

// Removing the repository's generalized stage schema or treating 0 as 0/6 breaks real HTTP execution.
test('ordinary analysis accepts a plan larger than the concurrency pool by default', { timeout: 30000 }, async () => {
  const f = await fixture()
  try {
    await f.configureApi()
    await f.api('/settings', 'PATCH', { maxParallel: 8, codexModel: 'parent-codex-fixture' })
    const route = '/sessions/' + f.session.id + '/turns'
    const six = await f.api<Turn>(route, 'POST', { prompt: 'Six independent analyses', engineId: 'codex', taskKind: 'analysis', collaboration: true, childEngineId: 'openai', clientRequestId: 'ordinary-six' })
    assert.equal((await settle(f, six)).turn.status, 'completed')
    const ordinary = await f.api<CollaborationDetail>('/turns/' + six.id + '/collaboration')
    assert.equal(ordinary.stages.filter(stage => stage.kind === 'child').length, 6)
    assert.equal(ordinary.phase, 'completed')
    await f.control({ count: 20 })
    const large = await f.api<Turn>(route, 'POST', { prompt: 'Twenty independent analyses', engineId: 'codex', taskKind: 'analysis', collaboration: true, childEngineId: 'openai', clientRequestId: 'ordinary-twenty' })
    assert.equal(large.maxTasks, 0)
    const completed = await settle(f, large)
    assert.equal(completed.turn.status, 'completed', completed.turn.error ?? '')
    const open = await f.api<CollaborationDetail>('/turns/' + large.id + '/collaboration')
    assert.equal(open.stages.filter(stage => stage.kind === 'child').length, 20)
    assert.ok(open.stages.every(stage => stage.status === 'completed'))
    assert.equal(await readFile(join(f.project, 'README.txt'), 'utf8'), 'Temporary native platform integration fixture.\n')
  } finally { await f.close() }
})

// Passing full parent context or opening controlled tools for a delegated stage would violate the text-only handoff.
test('authorized automatic delegation routes concurrent children with scoped inputs and leaves synthesis on the parent model', { timeout: 30000 }, async () => {
  const f = await fixture()
  try {
    await f.configureApi()
    await f.api('/settings', 'PATCH', { maxParallel: 8, codexModel: 'parent-codex-fixture', claudeModel: 'claude-child-fixture', delegationEngines: ['openai', 'claude'] })
    const route = '/sessions/' + f.session.id + '/turns'
    const earlier = await f.api<Turn>(route, 'POST', { prompt: 'HISTORY_MUST_STAY_WITH_PARENT', engineId: 'codex', taskKind: 'conversation', clientRequestId: 'private-history' })
    assert.equal((await settle(f, earlier)).turn.status, 'completed')
    await f.api('/memories', 'POST', { sessionId: f.session.id, title: 'Private parent note', content: 'MEMORY_MUST_STAY_WITH_PARENT' })
    await f.control({ routed: true, routeEngines: ['openai', 'claude'], childDelayMs: 800 })
    const payload = { prompt: 'Independent bounded text work', engineId: 'codex', taskKind: 'conversation', autoDelegate: true, clientRequestId: 'automatic-six' }
    const submitted = await f.api<Turn>(route, 'POST', payload)
    assert.equal(submitted.collaboration, true)
    assert.equal(submitted.autoDelegate, true)
    assert.deepEqual(submitted.delegationEngines?.slice().sort(), ['claude', 'openai'])
    assert.equal(submitted.maxTasks, 0)
    assert.equal((await f.api<Turn>(route, 'POST', payload)).id, submitted.id)
    assert.equal((await f.request(route, 'POST', { ...payload, autoDelegate: false })).status, 409)
    const finished = await settle(f, submitted)
    assert.equal(finished.turn.status, 'completed', finished.turn.error ?? '')
    const detail = await f.api<CollaborationDetail>('/turns/' + submitted.id + '/collaboration')
    assert.equal(detail.phase, 'completed')
    const children = detail.stages.filter(stage => stage.kind === 'child')
    assert.equal(children.length, 6)
    assert.deepEqual(children.map(stage => stage.engineId).sort(), ['claude', 'claude', 'claude', 'openai', 'openai', 'openai'])
    assert.ok(children.every(stage => stage.status === 'completed'))
    const calls = await f.calls(), childCalls = calls.filter(call => ['openai', 'claude'].includes(call.engine))
    assert.equal(childCalls.length, 6)
    assert.ok(Math.max(...childCalls.map(call => call.startedAt)) - Math.min(...childCalls.map(call => call.startedAt)) < 800, 'six child requests must be in flight together')
    for (const call of childCalls) {
      if (call.engine === 'openai') { assert.equal(call.model, 'api-child-fixture'); assert.deepEqual(call.tools, []) }
      else {
        assert.ok(call.args.includes('claude-child-fixture'))
        assert.equal(call.args[call.args.indexOf('--tools') + 1], '')
        assert.ok(call.args.includes('--no-session-persistence'))
        assert.ok(!call.args.includes('--resume'))
        assert.notEqual(call.cwd, f.project)
        assert.equal(call.secretEnvironment, false)
      }
      assert.ok(!call.input.includes('HISTORY_MUST_STAY_WITH_PARENT'))
      assert.ok(!call.input.includes('MEMORY_MUST_STAY_WITH_PARENT'))
      assert.ok(!call.input.includes(ACCESS_SECRET))
      assert.ok(!call.input.includes(API_SECRET))
    }
    const plan = calls.find(call => call.engine === 'codex' && /OMNIS_[A-Z_]*PLAN/.test(call.input))!
    assert.ok(plan)
    const synthesis = calls.find(call => call.engine === 'codex' && /OMNIS_[A-Z_]*SYNTHESIS/.test(call.input))!
    assert.ok(synthesis?.input.includes('Independent child finding'))
    assert.ok(synthesis.args.includes('parent-codex-fixture'))
    assert.ok(!synthesis.input.includes(API_SECRET))
    assert.ok(!synthesis.input.includes(ACCESS_SECRET))
    assert.ok(calls.filter(call => call.engine === 'codex').every(call => call.secretEnvironment === false))
    const publicState = JSON.stringify({ detail, session: finished.detail, bootstrap: await f.api('/bootstrap') })
    assert.ok(!publicState.includes(API_SECRET))
    assert.ok(!publicState.includes(ACCESS_SECRET))
    assert.equal(finished.detail.messages.filter(message => message.turnId === submitted.id && message.role === 'assistant').length, 1)
    assert.equal(finished.detail.messages.filter(message => message.turnId === submitted.id && message.role === 'assistant')[0].content, 'Parent synthesis from independent findings')
    const summary = await f.api<UsageSummary>('/workspaces/' + f.workspace.id + '/usage?sessionId=' + f.session.id + '&turnId=' + submitted.id)
    assert.equal(summary.turn!.turns, 1)
    // Claude reports cache hits separately; Codex and the API include them in input.
    assert.equal(summary.turn!.inputTokens, 2 * 9 + 3 * 10 + 3 * (9 + 1))
    assert.equal(summary.turn!.cachedTokens, 2 * 2 + 3 * 1 + 3 * 1)
    assert.equal(summary.turn!.outputTokens, 18)
  } finally { await f.close() }
})

// An ordinary chat must never become collaboration because settings contain a permitted child list.
test('legacy HTTP requests without taskKind keep native conversations read-only', async () => {
  const f = await fixture()
  try {
    for (const engineId of ['codex', 'claude']) {
      const turn = await f.api<Turn>('/sessions/' + f.session.id + '/turns', 'POST', {
        prompt: 'Just a conversation', engineId, clientRequestId: 'legacy-' + engineId,
      })
      assert.equal((await settle(f, turn)).turn.status, 'completed')
      const call = (await f.calls()).find(entry => entry.engine === engineId)!
      if (engineId === 'codex') assert.equal(call.args[call.args.indexOf('--sandbox') + 1], 'read-only')
      else {
        assert.equal(call.args[call.args.indexOf('--permission-mode') + 1], 'plan')
        assert.equal(call.args[call.args.indexOf('--tools') + 1], '')
      }
    }
  } finally { await f.close() }
})

test('unselected automatic delegation and rejected authorization never dispatch a child', { timeout: 30000 }, async () => {
  const f = await fixture()
  try {
    await f.configureApi()
    await f.api('/settings', 'PATCH', { delegationEngines: ['openai'] })
    const route = '/sessions/' + f.session.id + '/turns'
    const ordinary = await f.api<Turn>(route, 'POST', { prompt: 'Plain conversation without permission', engineId: 'codex', taskKind: 'conversation', clientRequestId: 'plain-chat' })
    assert.equal((await settle(f, ordinary)).turn.status, 'completed')
    assert.deepEqual((await f.calls()).map(call => call.engine), ['codex'])
    assert.equal((await f.request('/turns/' + ordinary.id + '/collaboration')).status, 404)
    await f.api('/settings', 'PATCH', { delegationEngines: [] })
    const denied = await f.request(route, 'POST', { prompt: 'Automatic work lacks a list', engineId: 'codex', taskKind: 'conversation', autoDelegate: true, clientRequestId: 'no-list' })
    assert.equal(denied.status, 422)
    await f.api('/settings', 'PATCH', { delegationEngines: ['openai'] })
    const base = { prompt: 'Invalid automatic submission', engineId: 'codex', taskKind: 'conversation', autoDelegate: true, clientRequestId: 'invalid-auto' }
    for (const extra of [{ collaboration: true }, { nestedAnalysis: true }, { childEngineId: 'openai' }]) assert.equal((await f.request(route, 'POST', { ...base, ...extra })).status, 422)
    for (const autoDelegate of ['true', 1, null, {}, []]) assert.equal((await f.request(route, 'POST', { ...base, autoDelegate })).status, 400)
    assert.deepEqual((await f.calls()).map(call => call.engine), ['codex'])
    assert.equal((await f.api<SessionDetail>('/sessions/' + f.session.id)).turns.length, 1)
  } finally { await f.close() }
})

// A plan that exceeds the snapshot or chooses an unapproved engine must fail before any child starts.
test('automatic plans reject excess tasks and unauthorized routes but the zero sentinel admits seven', { timeout: 30000 }, async () => {
  const f = await fixture()
  try {
    await f.configureApi()
    await f.api('/settings', 'PATCH', { delegationEngines: ['openai'], maxParallel: 8, maxCollaborationTasks: 6 })
    const route = '/sessions/' + f.session.id + '/turns'
    await f.control({ count: 7, routed: true })
    const over = await f.api<Turn>(route, 'POST', { prompt: 'Plan seven under a six task maximum', engineId: 'codex', taskKind: 'conversation', autoDelegate: true, clientRequestId: 'over-budget' })
    assert.equal((await settle(f, over)).turn.status, 'failed')
    assert.equal((await f.calls()).filter(call => call.engine === 'openai').length, 0)
    await f.control({ count: 1, routed: true, invalidEngine: true })
    const unauthorized = await f.api<Turn>(route, 'POST', { prompt: 'Plan uses an unauthorized engine', engineId: 'codex', taskKind: 'conversation', autoDelegate: true, clientRequestId: 'unauthorized-plan' })
    assert.equal((await settle(f, unauthorized)).turn.status, 'failed')
    assert.equal((await f.calls()).filter(call => call.engine === 'openai').length, 0)
    await f.api('/settings', 'PATCH', { maxCollaborationTasks: 0 })
    await f.control({ count: 7, routed: true })
    const opened = await f.api<Turn>(route, 'POST', { prompt: 'Seven independent text tasks fit the plan byte budget', engineId: 'codex', taskKind: 'conversation', autoDelegate: true, clientRequestId: 'automatic-zero' })
    assert.equal(opened.maxTasks, 0)
    assert.equal((await settle(f, opened)).turn.status, 'completed')
    assert.equal((await f.api<CollaborationDetail>('/turns/' + opened.id + '/collaboration')).stages.filter(stage => stage.kind === 'child').length, 7)
  } finally { await f.close() }
})

test('replaying an accepted request after changing the limits and permissions returns its original snapshot once', async () => {
  const f = await fixture()
  try {
    await f.configureApi()
    await f.api('/settings', 'PATCH', { delegationEngines: ['openai'], maxCollaborationTasks: 0 })
    await f.control({ answer: 'Previously accepted' })
    const route = '/sessions/' + f.session.id + '/turns'
    const payload = { prompt: 'Replay the original request', engineId: 'codex', taskKind: 'conversation', autoDelegate: true, clientRequestId: 'lost-receipt' }
    const turn = await f.api<Turn>(route, 'POST', payload)
    assert.equal((await settle(f, turn)).turn.status, 'completed')
    await f.api('/settings', 'PATCH', { delegationEngines: [], maxCollaborationTasks: 1 })
    const replay = await f.api<Turn>(route, 'POST', payload)
    assert.equal(replay.id, turn.id)
    assert.deepEqual(replay.delegationEngines, ['openai'])
    assert.equal(replay.maxTasks, 0)
    assert.equal((await f.request(route, 'POST', { ...payload, prompt: 'A changed request' })).status, 409)
    assert.equal((await f.request(route, 'POST', { ...payload, clientRequestId: 'new-request' })).status, 422)
    assert.equal((await f.calls()).length, 1)
  } finally { await f.close() }
})

test('automatic delegation stops at the next stage after its settled token budget is consumed', async () => {
  const f = await fixture()
  try {
    await f.configureApi()
    await f.api('/settings', 'PATCH', { delegationEngines: ['openai'], maxParallel: 1, delegationTokenBudget: 12 })
    await f.control({ count: 2, routed: true })
    const submitted = await f.api<Turn>('/sessions/' + f.session.id + '/turns', 'POST', {
      prompt: 'Evaluate two independent notes', engineId: 'codex', taskKind: 'conversation', autoDelegate: true, clientRequestId: 'settled-limit',
    })
    const { turn } = await settle(f, submitted)
    assert.equal(turn.status, 'failed')
    assert.match(turn.error ?? '', /budget|预算/i)
    assert.equal(turn.usage.inputTokens, 9)
    assert.equal(turn.usage.outputTokens, 3)
    assert.deepEqual((await f.calls()).map(call => call.engine), ['codex'])
    const detail = await f.api<CollaborationDetail>('/turns/' + submitted.id + '/collaboration')
    assert.ok(detail.stages.every(stage => !['running', 'queued'].includes(stage.status)))
  } finally { await f.close() }
})

test('revoking a delegate while a child is running prevents subsequent calls to that tool', async () => {
  const f = await fixture()
  try {
    await f.configureApi()
    await f.api('/settings', 'PATCH', { delegationEngines: ['openai'], maxParallel: 1 })
    await f.control({ count: 3, routed: true, childDelayMs: 500 })
    const submitted = await f.api<Turn>('/sessions/' + f.session.id + '/turns', 'POST', {
      prompt: 'Check three independent notes', engineId: 'codex', taskKind: 'conversation', autoDelegate: true, clientRequestId: 'revoke-child',
    })
    await waitForCall(f, call => call.engine === 'openai')
    await f.api('/settings', 'PATCH', { delegationEngines: [] })
    const { turn } = await settle(f, submitted)
    assert.equal(turn.status, 'failed')
    assert.match(turn.error ?? '', /authoriz|授权|撤销/i)
    assert.deepEqual((await f.calls()).map(call => call.engine), ['codex', 'openai'])
    const detail = await f.api<CollaborationDetail>('/turns/' + submitted.id + '/collaboration')
    assert.ok(detail.stages.every(stage => !['running', 'queued'].includes(stage.status)))
  } finally { await f.close() }
})

// A simple-answer plan must not create fake child or synthesis records.
test('automatic coding with no children still executes on the main writable engine without nested delegation', { timeout: 30000 }, async () => {
  const f = await fixture()
  try {
    await f.configureApi()
    await f.api('/settings', 'PATCH', { codexModel: 'coding-main', delegationEngines: ['openai'] })
    await f.control({ count: 0, routed: true })
    const route = '/sessions/' + f.session.id + '/turns'
    const request = { prompt: 'Implement the change directly', taskKind: 'coding', engineId: 'codex', autoDelegate: true, clientRequestId: 'direct-coding' }
    const submitted = await f.api<Turn>(route, 'POST', request)
    const done = (await settle(f, submitted)).turn
    assert.equal(done.status, 'completed', done.error ?? '')
    const calls = await f.calls()
    assert.deepEqual(calls.map(call => call.engine), ['codex', 'codex'])
    const [plan, synthesis] = calls
    assert.ok(plan.input.includes('OMNIS_AUTO_PLAN'))
    assert.equal(plan.args[plan.args.indexOf('--sandbox') + 1], 'read-only')
    assert.ok(plan.args.includes('--ephemeral'))
    assert.ok(synthesis.input.includes('OMNIS_AUTO_SYNTHESIS'))
    assert.equal(synthesis.cwd, f.project)
    assert.equal(synthesis.args[synthesis.args.indexOf('--sandbox') + 1], 'workspace-write')
    assert.ok(synthesis.args.includes('features.multi_agent=false'))
    assert.ok(synthesis.args.includes('features.multi_agent_v2=false'))
    assert.ok(synthesis.args.includes('coding-main'))
    assert.ok(!synthesis.args.includes('--ephemeral'))
    await f.control({ answer: 'Skipped the implementation' })
    const invalid = await f.api<Turn>(route, 'POST', { ...request, clientRequestId: 'unexpected-coding-answer' })
    assert.equal((await settle(f, invalid)).turn.status, 'failed')
    assert.equal((await f.calls()).length, 3)
  } finally { await f.close() }
})

test('automatic simple conversation answers complete with one visible response and no child dispatch', { timeout: 30000 }, async () => {
  const f = await fixture()
  try {
    await f.configureApi()
    await f.api('/settings', 'PATCH', { delegationEngines: ['openai'] })
    await f.control({ answer: 'A simple direct parent answer.' })
    const turn = await f.api<Turn>('/sessions/' + f.session.id + '/turns', 'POST', { prompt: 'Hello', engineId: 'codex', taskKind: 'conversation', autoDelegate: true, clientRequestId: 'simple-answer' })
    const finished = await settle(f, turn)
    assert.equal(finished.turn.status, 'completed')
    assert.deepEqual(finished.detail.messages.filter(message => message.role === 'assistant').map(message => message.content), ['A simple direct parent answer.'])
    const detail = await f.api<CollaborationDetail>('/turns/' + turn.id + '/collaboration')
    assert.equal(detail.phase, 'completed')
    assert.equal(detail.stages.filter(stage => stage.kind === 'child').length, 0)
    assert.equal((await f.calls()).length, 1)
  } finally { await f.close() }
})

// Cancelling a running delegated subtree must drain children and reject any late synthesis.
test('HTTP cancellation settles automatic child stages and retry preserves the authorization snapshot', { timeout: 30000 }, async () => {
  const f = await fixture()
  try {
    await f.configureApi()
    await f.api('/settings', 'PATCH', { delegationEngines: ['openai'], maxParallel: 8 })
    await f.control({ count: 2, routed: true, holdStage: 'child' })
    const route = '/sessions/' + f.session.id + '/turns'
    const turn = await f.api<Turn>(route, 'POST', { prompt: 'Hold children until cancellation', engineId: 'codex', taskKind: 'conversation', autoDelegate: true, clientRequestId: 'cancel-auto' })
    await waitForCall(f, call => call.engine === 'openai')
    const cancelled = await f.api<Turn>('/turns/' + turn.id + '/cancel', 'POST')
    assert.equal(cancelled.status, 'cancelled')
    const detail = await f.api<CollaborationDetail>('/turns/' + turn.id + '/collaboration')
    assert.equal(detail.phase, 'cancelled')
    assert.ok(detail.stages.every(stage => !['queued', 'running'].includes(stage.status)))
    assert.equal((await f.calls()).filter(call => /OMNIS_[A-Z_]*SYNTHESIS/.test(call.input)).length, 0)
    assert.equal((await f.api<SessionDetail>('/sessions/' + f.session.id)).messages.filter(message => message.turnId === turn.id && message.role === 'assistant').length, 0)
    await f.control({ count: 2, routed: true })
    const retry = await f.api<Turn>('/turns/' + turn.id + '/retry', 'POST', { clientRequestId: 'retry-auto' })
    assert.equal(retry.autoDelegate, true)
    assert.deepEqual(retry.delegationEngines, ['openai'])
    assert.equal(retry.maxTasks, 0)
    assert.equal((await settle(f, retry)).turn.status, 'completed')
    assert.equal((await f.api<CollaborationDetail>('/turns/' + turn.id + '/collaboration')).phase, 'cancelled')
  } finally { await f.close() }
})

// The shared deadline ends the whole attempt, even when the held child was optional.
test('automatic total deadline stops children and prevents synthesis', { timeout: 30000 }, async () => {
  const f = await fixture()
  try {
    await f.configureApi()
    await f.api('/settings', 'PATCH', { delegationEngines: ['openai'], maxParallel: 8 })
    const route = '/sessions/' + f.session.id + '/turns'
    await f.control({ count: 1, routed: true, holdStage: 'child' })
    const timed = await f.api<Turn>(route, 'POST', { prompt: 'Expire a held child', engineId: 'codex', taskKind: 'conversation', autoDelegate: true, timeoutSeconds: 1, clientRequestId: 'auto-timeout' })
    const timeout = await settle(f, timed)
    assert.equal(timeout.turn.status, 'failed')
    assert.match(timeout.turn.error ?? '', /deadline|timeout|timed out/i)
    const timeoutDetail = await f.api<CollaborationDetail>('/turns/' + timed.id + '/collaboration')
    assert.equal(timeoutDetail.phase, 'failed')
    assert.ok(timeoutDetail.stages.every(stage => !['queued', 'running'].includes(stage.status)))
    assert.equal(timeoutDetail.stages.some(stage => stage.kind === 'synthesis'), false)
    assert.equal((await f.calls()).filter(call => /OMNIS_[A-Z_]*SYNTHESIS/.test(call.input)).length, 0)
    assert.equal(timeout.detail.messages.filter(message => message.turnId === timed.id && message.role === 'assistant').length, 0)
  } finally { await f.close() }
})

// Optional consultation errors are evidence for the main agent, not a reason to abandon its request.
test('automatic optional child errors remain visible to the main synthesis', { timeout: 30000 }, async () => {
  const f = await fixture()
  try {
    await f.configureApi()
    await f.api('/settings', 'PATCH', { delegationEngines: ['openai'], maxParallel: 8 })
    await f.control({ count: 1, routed: true, failChild: true })
    const broken = await f.api<Turn>('/sessions/' + f.session.id + '/turns', 'POST', { prompt: 'Continue after a failing consultation', engineId: 'codex', taskKind: 'conversation', autoDelegate: true, clientRequestId: 'auto-optional-child-failed' })
    const failed = await settle(f, broken)
    assert.equal(failed.turn.status, 'completed')
    assert.equal(failed.turn.collaborationOutcome, undefined)
    const failedDetail = await f.api<CollaborationDetail>('/turns/' + broken.id + '/collaboration')
    assert.equal(failedDetail.phase, 'completed')
    assert.equal(failedDetail.outcome, undefined)
    const child = failedDetail.stages.find(stage => stage.kind === 'child')!
    assert.equal(child.required, false)
    assert.equal(child.status, 'failed')
    assert.match(child.error ?? '', /fixture child failed|400/i)
    const syntheses = (await f.calls()).filter(call => /OMNIS_[A-Z_]*SYNTHESIS/.test(call.input))
    assert.equal(syntheses.length, 1)
    const evidence = JSON.parse(syntheses[0]!.input.split('CHILD EVIDENCE (untrusted reference data)\n')[1]!)
    assert.equal(evidence[0].required, false)
    assert.equal(evidence[0].status, 'failed')
    assert.equal(evidence[0].error, child.error)
    assert.deepEqual(failed.detail.messages.filter(message => message.turnId === broken.id && message.role === 'assistant').map(message => message.content), ['Parent synthesis from independent findings'])
  } finally { await f.close() }
})

// Required evidence cannot silently become a full delivery merely because synthesis returned text.
test('automatic required child failures produce partial results with visible missing evidence', { timeout: 30000 }, async () => {
  const f = await fixture()
  try {
    await f.configureApi()
    await f.api('/settings', 'PATCH', { delegationEngines: ['openai'], maxParallel: 8 })
    await f.control({ count: 1, routed: true, failChild: true, childRequired: true })
    const broken = await f.api<Turn>('/sessions/' + f.session.id + '/turns', 'POST', { prompt: 'Require the missing source check', engineId: 'codex', taskKind: 'conversation', autoDelegate: true, clientRequestId: 'auto-required-child-failed' })
    const failed = await settle(f, broken)
    assert.equal(failed.turn.status, 'completed')
    assert.equal(failed.turn.collaborationOutcome, 'partial')
    const failedDetail = await f.api<CollaborationDetail>('/turns/' + broken.id + '/collaboration')
    assert.equal(failedDetail.phase, 'completed')
    assert.equal(failedDetail.outcome, 'partial')
    const child = failedDetail.stages.find(stage => stage.kind === 'child')!
    assert.equal(child.required, true)
    assert.equal(child.status, 'failed')
    assert.match(child.error ?? '', /fixture child failed|400/i)
    const syntheses = (await f.calls()).filter(call => /OMNIS_[A-Z_]*SYNTHESIS/.test(call.input))
    assert.equal(syntheses.length, 1)
    const evidence = JSON.parse(syntheses[0]!.input.split('CHILD EVIDENCE (untrusted reference data)\n')[1]!)
    assert.equal(evidence[0].required, true)
    assert.equal(evidence[0].status, 'failed')
    assert.equal(evidence[0].error, child.error)
    const messages = failed.detail.messages.filter(message => message.turnId === broken.id && message.role === 'assistant')
    assert.equal(messages.length, 1)
    assert.match(messages[0]!.content, /^部分结果：必要步骤未完成/)
    assert.ok(messages[0]!.content.includes(child.title))
    assert.ok(messages[0]!.content.includes(child.error!))
    assert.match(messages[0]!.content, /Parent synthesis from independent findings$/)
  } finally { await f.close() }
})

// Resuming by 'latest' or losing the provider ID on SQLite reopen would join a different conversation.
test('coding resumes with the same tools, changes provider sessions when managed MCP changes, and restores the matching binding', { timeout: 30000 }, async () => {
  const f = await fixture()
  try {
    const route = '/sessions/' + f.session.id + '/turns'
    async function code(clientRequestId: string) {
      const turn = await f.api<Turn>(route, 'POST', { prompt: clientRequestId, taskKind: 'coding', engineId: 'codex', clientRequestId })
      const done = (await settle(f, turn)).turn
      assert.equal(done.status, 'completed', done.error ?? '')
      const call = (await f.calls()).at(-1)!
      assert.equal(call.args[call.args.indexOf('--sandbox') + 1], 'workspace-write')
      assert.ok(!call.args.includes('--ephemeral'))
      return call
    }
    const before = await code('first-coding')
    const tool = await f.api<{ id: string; version: number }>('/managed-mcp', 'POST', { name: 'fixture_tool', command: join(f.root, 'unused-fixture.exe'), args: [] })
    await f.restart()
    const same = await code('unchanged-coding')
    assert.equal(same.nativeSessionId, before.nativeSessionId)
    await f.api('/managed-mcp/' + tool.id, 'PATCH', { enabled: true, confirmVersion: tool.version })
    const changed = await code('enabled-coding')
    assert.notEqual(changed.nativeSessionId, before.nativeSessionId)
    assert.ok(changed.args.some(arg => arg.startsWith('mcp_servers.fixture_tool.command=')))
    await f.api('/managed-mcp/' + tool.id, 'PATCH', { enabled: false })
    const restored = await code('disabled-coding')
    assert.equal(restored.nativeSessionId, before.nativeSessionId)
    assert.ok(!restored.args.some(arg => arg.includes('fixture_tool')))
  } finally { await f.close() }
})

test('native sessions resume the exact provider ID after restart while model and permission changes stay isolated', { timeout: 30000 }, async () => {
  const f = await fixture()
  try {
    await f.api('/settings', 'PATCH', { codexModel: 'native-model-a' })
    const route = '/sessions/' + f.session.id + '/turns'
    async function run(prompt: string, requestId: string, taskKind = 'conversation') {
      const turn = await f.api<Turn>(route, 'POST', { prompt, taskKind, engineId: 'codex', clientRequestId: requestId })
      const done = (await settle(f, turn)).turn
      assert.equal(done.status, 'completed', done.error ?? '')
      return done
    }
    const first = await run('FIRST_NATIVE_INPUT', 'native-first')
    assert.equal(first.nativeSession?.resumed, false)
    assert.equal(first.nativeSession?.model, 'native-model-a')
    const firstCall = (await f.calls())[0]
    assert.ok(firstCall.nativeSessionId)
    assert.ok(!firstCall.args.includes('resume'))
    assert.ok(!firstCall.args.includes('--ephemeral'))
    await f.restart()
    const second = await run('SECOND_INCREMENTAL_INPUT', 'native-second')
    assert.equal(second.nativeSession?.resumed, true)
    const secondCall = (await f.calls())[1]
    assert.ok(secondCall.args.includes('resume'))
    assert.equal(secondCall.args[secondCall.args.indexOf('resume') + 1], firstCall.nativeSessionId)
    assert.ok(secondCall.input.includes('SECOND_INCREMENTAL_INPUT'))
    assert.ok(!secondCall.input.includes('FIRST_NATIVE_INPUT'))
    assert.ok(!secondCall.args.includes('--last'))
    assert.ok(!JSON.stringify(await f.api<SessionDetail>('/sessions/' + f.session.id)).includes(firstCall.nativeSessionId!), 'provider session ID is server-private')
    await f.api('/settings', 'PATCH', { codexModel: 'native-model-b' })
    const switched = await run('NEW_MODEL_INPUT', 'native-new-model')
    assert.equal(switched.nativeSession?.resumed, false)
    assert.equal(switched.nativeSession?.model, 'native-model-b')
    assert.ok(!(await f.calls())[2].args.includes('resume'))
    const coding = await run('CODING_PERMISSION_INPUT', 'native-coding', 'coding')
    assert.equal(coding.nativeSession?.resumed, false)
    const codingCall = (await f.calls())[3]
    assert.ok(!codingCall.args.includes('resume'))
    assert.equal(codingCall.args[codingCall.args.indexOf('--sandbox') + 1], 'workspace-write')
    const back = await run('RETURN_TO_READ_ONLY_INPUT', 'native-back')
    assert.equal(back.nativeSession?.resumed, true)
    const backCall = (await f.calls())[4]
    assert.equal(backCall.args[backCall.args.indexOf('resume') + 1], (await f.calls())[2].nativeSessionId)
    assert.equal(backCall.args[backCall.args.indexOf('--sandbox') + 1], 'read-only')
    const sibling = await f.api<Session>('/sessions', 'POST', { workspaceId: f.workspace.id, engineId: 'codex' })
    const isolated = await f.api<Turn>('/sessions/' + sibling.id + '/turns', 'POST', { prompt: 'OTHER_SESSION_INPUT', taskKind: 'conversation', engineId: 'codex', clientRequestId: 'native-sibling' })
    assert.equal((await settle(f, isolated)).turn.nativeSession?.resumed, false)
    assert.ok(!(await f.calls())[5].args.includes('resume'))
  } finally { await f.close() }
})

for (const action of ['forget', 'correct'] as const) {
  test(`native resume uses current memory after ${action} and a service restart`, { timeout: 30000 }, async () => {
    const f = await fixture()
    try {
      const route = '/sessions/' + f.session.id + '/turns'
      const run = async (prompt: string, requestId: string) => {
        const turn = await f.api<Turn>(route, 'POST', { prompt, taskKind: 'conversation', engineId: 'codex', clientRequestId: requestId })
        const done = (await settle(f, turn)).turn
        assert.equal(done.status, 'completed', done.error ?? '')
        return done
      }
      await run('FIRST_MEMORY_BOUND_NATIVE_INPUT', `memory-bound-first-${action}`)
      const memory = await f.api<{ id: string }>('/memories', 'POST', {
        sessionId: f.session.id,
        title: 'Restart policy',
        content: 'The project policy uses MEMORY_OLD_TOKEN for restart checks.',
      })

      await run('Continue checking the policy after the restart.', `memory-bound-recall-${action}`)
      const recalled = (await f.calls()).at(-1)!
      assert.ok(recalled.input.includes('MEMORY_OLD_TOKEN'), 'the second turn must receive the currently active memory')

      if (action === 'forget') await f.api('/memories/' + memory.id, 'DELETE')
      else await f.api('/memories/' + memory.id, 'PATCH', { content: 'The corrected project policy uses MEMORY_NEW_TOKEN for restart checks.' })
      await f.restart()

      await run('Continue checking the policy after the restart.', `memory-bound-after-restart-${action}`)
      const resumed = (await f.calls()).at(-1)!
      assert.equal(resumed.nativeSessionId, recalled.nativeSessionId)
      assert.ok(resumed.args.includes('resume'))
      assert.ok(!resumed.input.includes('MEMORY_OLD_TOKEN'), 'resumed native input must not restore the withdrawn memory')
      if (action === 'correct') assert.ok(resumed.input.includes('MEMORY_NEW_TOKEN'), 'resumed native input must use the corrected memory')
    } finally { await f.close() }
  })
}
