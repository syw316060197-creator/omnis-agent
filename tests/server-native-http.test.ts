import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startServer } from '../src/server/server.js'
import type { AppSettings, Bootstrap, Session, Turn, Workspace } from '../src/shared/types.js'

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'omnis-native-http-')), project = join(root, 'project'), dataDir = join(root, 'data')
  await mkdir(project)
  const codex = join(root, 'codex-fixture.cjs')
  await writeFile(codex, `const fs=require('node:fs');const args=process.argv.slice(2);if(args.includes('--version')){fs.appendFileSync(__filename+'.calls','v');setTimeout(()=>console.log('codex-cli 1.2.3'),150);return}if(args.includes('--help')){console.log('exec resume --json --sandbox --ephemeral --ignore-user-config --ignore-rules');process.exit(0)}const input=fs.readFileSync(0,'utf8');const text=/OMNIS_[A-Z_]*PLAN/.test(input)?JSON.stringify({tasks:[]}):'HTTP fixture result';console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text}}));console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:2,output_tokens:1}}));`)
  const provider = createServer(async (request, response) => {
    const chunks: Buffer[] = []
    for await (const chunk of request) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    const input = JSON.stringify(body.messages ?? body.input)
    const content = /OMNIS_[A-Z_]*PLAN/.test(input) ? JSON.stringify({ tasks: [] }) : 'HTTP fixture result'
    response.setHeader('Content-Type', 'application/json')
    response.end(JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }], usage: { prompt_tokens: 2, completion_tokens: 1 } }))
  })
  await new Promise<void>(resolve => provider.listen(0, '127.0.0.1', resolve))
  const values = { OMNIS_CODEX_PATH: codex, OMNIS_CLAUDE_PATH: join(root, 'missing-claude.exe'), OMNIS_GEMINI_PATH: join(root, 'missing-gemini.exe'), OMNIS_DEEPSEEK_PATH: join(root, 'missing-deepseek.exe'), OMNIS_API_BASE_URL: 'http://127.0.0.1:' + (provider.address() as { port: number }).port + '/v1', OMNIS_API_KEY: 'http-fixture-only-key', OMNIS_MODEL: 'http-fixture-model' }
  const old = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]))
  Object.assign(process.env, values)
  let app = await startServer({ dataDir, port: 0, host: '127.0.0.1' }), cookie = ''
  async function login() {
    const response = await fetch(app.url + '/api/auth', { method: 'POST', headers: { Origin: app.url, 'Content-Type': 'application/json' }, body: JSON.stringify({ token: app.token }) })
    assert.equal(response.status, 200)
    cookie = response.headers.get('set-cookie')!.split(';')[0]
  }
  await login()
  const request = (path: string, method = 'GET', body?: unknown) => fetch(app.url + '/api' + path, { method, headers: { Cookie: cookie, Origin: app.url, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  async function api<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
    const response = await request(path, method, body), value = await response.json()
    assert.ok(response.ok, method + ' ' + path + ': ' + response.status + ' ' + JSON.stringify(value))
    return value as T
  }
  const workspace = await api<Workspace>('/workspaces', 'POST', { name: 'Temporary HTTP fixture', path: project })
  const session = await api<Session>('/sessions', 'POST', { workspaceId: workspace.id, engineId: 'codex' })
  return { api, request, workspace, session,
    versionCalls: () => readFile(codex + '.calls', 'utf8'),
    anonymous: (path: string) => fetch(app.url + '/api' + path, { method: 'POST', headers: { Origin: app.url, 'Content-Type': 'application/json' }, body: '{}' }),
    restart: async () => { await app.close(); app = await startServer({ dataDir, port: 0, host: '127.0.0.1' }); await login() },
    close: async () => {
      try { await app.close() } finally {
        provider.closeAllConnections(); await new Promise<void>(resolve => provider.close(() => resolve()))
        for (const [key, value] of Object.entries(old)) if (value === undefined) delete process.env[key]; else process.env[key] = value
        await rm(root, { recursive: true, force: true })
      }
    },
  }
}

test('CLI version checks are authenticated, share concurrent work and persist without queuing a model task', async () => {
  const f = await fixture()
  try {
    assert.equal((await f.anonymous('/engines/diagnostics')).status, 401)
    for (const id of ['local', 'openai', 'other']) assert.equal((await f.request('/engines/' + id + '/diagnostics', 'POST', {})).status, 404)
    for (const path of ['/engines/diagnostics', '/engines/codex/diagnostics']) {
      assert.equal((await f.request(path, 'POST', { args: ['--help'] })).status, 400)
    }
    const [single, all] = await Promise.all([
      f.api<any>('/engines/codex/diagnostics', 'POST', {}),
      f.api<any>('/engines/diagnostics', 'POST', {}),
    ])
    assert.equal(single.version, '1.2.3')
    assert.equal(single.authentication, 'unverified')
    assert.equal(await f.versionCalls(), 'v')
    assert.deepEqual(all.codex, single)
    assert.deepEqual(Object.keys(all).sort(), ['claude', 'codex', 'deepseek', 'gemini'])
    for (const id of ['claude', 'deepseek', 'gemini']) assert.equal(all[id].status, 'not-found')
    await f.restart()
    const data = await f.api<Bootstrap>('/bootstrap')
    assert.deepEqual(data.engineDiagnostics, all)
    assert.deepEqual(data.engineEvidence?.codex, {})
    assert.deepEqual((await f.api<{ turns: Turn[] }>('/sessions/' + f.session.id)).turns, [])
  } finally { await f.close() }
})

test('HTTP native settings persist authorization, models, expanded scheduling limits and zero sentinels', async () => {
  const f = await fixture()
  try {
    const defaults = await f.api<AppSettings>('/settings')
    assert.equal(defaults.maxParallel, 8)
    assert.equal(defaults.maxCollaborationTasks, 0)
    assert.equal(defaults.delegationTokenBudget, 0)
    assert.deepEqual(defaults.delegationEngines, [])
    const selected = { maxParallel: 16, maxCollaborationTasks: 0, delegationTokenBudget: 10000000, codexModel: 'retained-codex', claudeModel: 'claude-fixture', geminiModel: 'gemini-fixture', deepseekModel: 'deepseek-fixture', defaultEngineId: 'gemini', delegationEngines: ['codex', 'openai'], autoArchiveDays: 14, defaultTimeoutSeconds: 120 }
    await f.api('/settings', 'PATCH', selected)
    await f.restart()
    const saved = await f.api<AppSettings>('/settings')
    for (const [key, value] of Object.entries(selected)) assert.deepEqual(saved[key as keyof AppSettings], value)
    const bootstrap = await f.api<Bootstrap>('/bootstrap')
    assert.deepEqual(bootstrap.settings.delegationEngines, ['codex', 'openai'])
    const session = await f.api<Session>('/sessions', 'POST', { workspaceId: f.workspace.id })
    assert.equal(session.engineId, 'gemini')
    await f.api('/settings', 'PATCH', { maxParallel: 2, maxCollaborationTasks: 500, delegationTokenBudget: 0, claudeModel: '', delegationEngines: [] })
    await f.restart()
    assert.equal((await f.api<AppSettings>('/settings')).maxParallel, 2, 'existing explicit scheduling values must survive reopening')
    assert.equal((await f.api<AppSettings>('/settings')).maxCollaborationTasks, 500)
    assert.deepEqual((await f.api<AppSettings>('/settings')).delegationEngines, [])
  } finally { await f.close() }
})

test('HTTP settings reject invalid native models, permission lists and numeric limits before changing settings', async () => {
  const f = await fixture()
  try {
    await f.api('/settings', 'PATCH', { codexModel: 'kept', maxParallel: 3 })
    for (const body of [
      { maxParallel: 0 }, { maxParallel: 17 }, { maxParallel: 1.5 }, { maxParallel: '8' },
      { maxCollaborationTasks: -1 }, { maxCollaborationTasks: Number.MAX_SAFE_INTEGER + 1 }, { maxCollaborationTasks: 1.5 }, { maxCollaborationTasks: null },
      { delegationTokenBudget: -1 }, { delegationTokenBudget: 10000001 }, { delegationTokenBudget: 1.5 }, { delegationTokenBudget: '0' },
      { delegationEngines: ['local'] }, { delegationEngines: ['openai', 'openai'] }, { delegationEngines: 'openai' }, { delegationEngines: [null] },
      { defaultEngineId: 'unknown' }, { claudeModel: null }, { geminiModel: 'x'.repeat(201) }, { deepseekModel: 'model\nnext' },
      { claudeModel: 'two models' }, { geminiModel: '--unsafe' }, { deepseekModel: ' ' },
      { codexModel: '--help' }, { codexModel: 'two models' },
    ]) {
      const response = await f.request('/settings', 'PATCH', { codexModel: 'must-not-be-written', ...body })
      assert.equal(response.status, 400, JSON.stringify(body))
    }
    for (const key of ['codexModel', 'claudeModel', 'geminiModel', 'deepseekModel']) for (const value of ['bad\0model', 'bad\rmodel', 'bad\tmodel', 'bad\u007fmodel']) {
      assert.equal((await f.request('/settings', 'PATCH', { [key]: value })).status, 400)
    }
    assert.equal((await f.api<AppSettings>('/settings')).codexModel, 'kept')
    assert.equal((await f.api<AppSettings>('/settings')).maxParallel, 3)
  } finally { await f.close() }
})

test('HTTP rejects unsafe native task modes and requires a pinned Gemini model before accepting work', async () => {
  const f = await fixture()
  try {
    let sequence = 0
    const submit = (engineId: string, taskKind?: string) => f.request('/sessions/' + f.session.id + '/turns', 'POST', { clientRequestId: 'native-mode-' + ++sequence, engineId, taskKind, prompt: 'Review the supplied text' })
    for (const engine of ['deepseek', 'gemini']) {
      for (const kind of [undefined, 'conversation', 'analysis']) assert.equal((await submit(engine, kind)).status, 422, engine + ':' + kind)
    }
    for (const geminiModel of ['', 'auto', 'auto-gemini-3', 'flash']) {
      await f.api('/settings', 'PATCH', { geminiModel })
      const response = await submit('gemini', 'coding')
      assert.equal(response.status, 422)
      assert.match(JSON.stringify(await response.json()), /Gemini.*模型/)
    }
    assert.equal((await f.api<{ turns: Turn[] }>('/sessions/' + f.session.id)).turns.length, 0)
  } finally { await f.close() }
})

test('HTTP auto delegation requires explicit opt-in and rejects incompatible requests before queueing', async () => {
  const f = await fixture()
  try {
    let requestNumber = 0
    const submit = (extra: Record<string, unknown>) => f.request('/sessions/' + f.session.id + '/turns', 'POST', { prompt: 'Inspect only supplied text', clientRequestId: 'invalid-auto-' + ++requestNumber, engineId: 'codex', taskKind: 'conversation', ...extra })
    const badType = await submit({ autoDelegate: 'true' })
    assert.equal(badType.status, 400)
    for (const extra of [
      { autoDelegate: true, collaboration: true, taskKind: 'analysis' },
      { autoDelegate: true, taskKind: 'diagnostic', engineId: 'local' },
      { autoDelegate: true, nestedAnalysis: true, taskKind: 'analysis' },
      { autoDelegate: true, childEngineId: 'openai', taskKind: 'analysis' },
      { autoDelegate: true, childModel: 'override', taskKind: 'analysis' },
    ]) assert.equal((await submit(extra)).status, 422, JSON.stringify(extra))
    const noPermission = await submit({ autoDelegate: true, delegationEngines: ['openai'] })
    assert.equal(noPermission.status, 422)
    assert.match(JSON.stringify(await noPermission.json()), /至少|可用|委派/)
    assert.equal((await f.api<{ turns: Turn[] }>('/sessions/' + f.session.id)).turns.length, 0)
    const ordinary = await submit({ autoDelegate: false })
    assert.equal(ordinary.status, 202)
    const turn = await ordinary.json() as Turn
    assert.equal(Boolean(turn.collaboration), false)
    assert.equal(Boolean(turn.autoDelegate), false)
  } finally { await f.close() }
})

test('HTTP automatic and manual collaboration snapshot authorized settings without request overrides', async () => {
  const f = await fixture()
  try {
    await f.api('/settings', 'PATCH', { delegationEngines: ['codex', 'openai', 'claude'], maxCollaborationTasks: 0 })
    const turn = await f.api<Turn>('/sessions/' + f.session.id + '/turns', 'POST', { prompt: 'Compare supplied text', clientRequestId: 'valid-auto', engineId: 'codex', taskKind: 'conversation', autoDelegate: true, maxTasks: 256, delegationEngines: ['gemini'] })
    assert.equal(turn.collaboration, true)
    assert.equal(turn.autoDelegate, true)
    assert.deepEqual(turn.delegationEngines, ['openai'])
    assert.equal(turn.maxTasks, 0)
    const manual = await f.api<Turn>('/sessions/' + f.session.id + '/turns', 'POST', { prompt: 'Analyze this temporary folder', clientRequestId: 'valid-manual', engineId: 'openai', taskKind: 'analysis', collaboration: true })
    assert.equal(manual.collaboration, true)
    assert.equal(Boolean(manual.autoDelegate), false)
    assert.equal(manual.maxTasks, 0)
  } finally { await f.close() }
})
