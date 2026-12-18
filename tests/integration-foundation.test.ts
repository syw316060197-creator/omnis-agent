import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { startServer } from '../src/server/server.ts'
import { Repository } from '../src/server/repository.ts'
import type { AppSettings, Bootstrap, Session, SessionHistoryPage, Turn } from '../src/shared/types.ts'
import type { ModelConfiguration } from '../src/shared/model-config.ts'

test('model routes use auth/origin protection, hot readiness and safe persisted settings', async () => {
  const root = await mkdtemp(join(tmpdir(), 'omnis-model-http-'))
  const dataDir = join(root, 'data'), secret = 'dummy-only-foundation-key'
  let app = await startServer({ dataDir, port: 0 }), cookie = ''
  const request = (path: string, method = 'GET', body?: unknown, origin = app.url) => fetch(app.url + '/api' + path, { method, headers: { Cookie: cookie, Origin: origin, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  const login = async () => { const r = await request('/auth', 'POST', { token: app.token }); cookie = r.headers.get('set-cookie')!.split(';')[0] }
  try {
    assert.equal((await request('/model-config')).status, 401)
    await login()
    assert.equal((await request('/model-config/profiles', 'POST', { name: 'Fixture', baseUrl: 'http://127.0.0.1:1/v1', model: 'fixture' }, 'https://foreign.invalid')).status, 403)
    const created = await request('/model-config/profiles', 'POST', { name: 'Fixture', baseUrl: 'http://127.0.0.1:1/v1', model: 'fixture-model', apiKey: secret })
    assert.equal(created.status, 201)
    const publicBody = await created.text(); assert.equal(publicBody.includes(secret), false)
    const config = JSON.parse(publicBody) as ModelConfiguration, profile = config.profiles.find(p => p.name === 'Fixture')!
    assert.ok(profile.id); assert.equal(profile.apiKeyConfigured, true)
    assert.equal((await request('/model-config', 'PATCH', { activeProfileId: profile.id, archivistModel: 'summary-model', toolsmithModel: 'tool-model' })).status, 200)
    const bootstrap = await (await request('/bootstrap')).json() as Bootstrap
    assert.equal(bootstrap.engines.find(e => e.id === 'openai')?.ready, true)
    assert.equal(bootstrap.settings.openaiModel, 'fixture-model'); assert.equal(bootstrap.settings.apiKeyConfigured, true)
    const text = JSON.stringify(bootstrap); assert.equal(text.includes(secret), false)
    assert.equal((await request('/model-config/profiles/' + profile.id, 'PATCH', { name: 'Renamed' })).status, 200)
    const changedOrigin = await request('/model-config/profiles/' + profile.id, 'PATCH', { baseUrl: 'http://localhost:2/v1' }); assert.equal(changedOrigin.status, 400)
    await app.close(); cookie = ''; app = await startServer({ dataDir, port: 0 }); await login()
    const recovered = await (await request('/model-config')).json() as ModelConfiguration
    assert.equal(recovered.activeProfileId, profile.id); assert.equal(recovered.archivistModel, 'summary-model')
    assert.equal(recovered.profiles.find(p => p.id === profile.id)?.apiKeyConfigured, true)
    await request('/model-config/profiles/' + profile.id, 'DELETE')
    const disabled = await (await request('/bootstrap')).json() as Bootstrap
    assert.equal(disabled.engines.find(e => e.id === 'openai')?.ready, false)
    assert.equal(disabled.settings.openaiBaseUrl, ''); assert.equal(disabled.settings.apiKeyConfigured, false)
  } finally { await app.close(); await rm(root, { recursive: true, force: true }) }
})

test('execution defaults validate atomically, persist and apply only to new sessions/submissions', async () => {
  const root = await mkdtemp(join(tmpdir(), 'omnis-default-http-')), dataDir = join(root, 'data')
  const app = await startServer({ dataDir, port: 0 })
  try {
    const auth = await fetch(app.url + '/api/auth', { method: 'POST', headers: { Origin: app.url, 'Content-Type': 'application/json' }, body: JSON.stringify({ token: app.token }) })
    const cookie = auth.headers.get('set-cookie')!.split(';')[0]
    const request = (path: string, method = 'GET', body?: unknown) => fetch(app.url + '/api' + path, { method, headers: { Cookie: cookie, Origin: app.url, 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
    const initial = await (await request('/settings')).json() as AppSettings
    assert.equal(initial.defaultEngineId, 'auto'); assert.equal(initial.defaultTimeoutSeconds, 600)
    for (const bad of [0, 3601, 1.5, '5', null]) assert.equal((await request('/settings', 'PATCH', { defaultTimeoutSeconds: bad, codexModel: 'must-not-save' })).status, 400)
    assert.equal((await request('/settings', 'PATCH', { defaultEngineId: 'missing' })).status, 400)
    assert.equal((await (await request('/settings')).json() as AppSettings).codexModel, initial.codexModel)
    assert.equal((await request('/settings', 'PATCH', { defaultEngineId: 'openai', defaultTimeoutSeconds: 45 })).status, 200)
    const workspace = await (await request('/workspaces', 'POST', { name: 'Fixture' })).json() as { id: string }
    const explicit = await (await request('/sessions', 'POST', { workspaceId: workspace.id, engineId: 'local' })).json() as Session
    const inherited = await (await request('/sessions', 'POST', { workspaceId: workspace.id })).json() as Session
    assert.equal(inherited.engineId, 'openai', 'unavailable explicit defaults stay selected')
    const submit = (clientRequestId: string, timeoutSeconds?: number) => request(`/sessions/${explicit.id}/turns`, 'POST', { prompt: 'Inspect own fixture', clientRequestId, taskKind: 'diagnostic', ...(timeoutSeconds ? { timeoutSeconds } : {}) })
    const defaultTurn = await (await submit('default-timeout')).json() as Turn
    const overridden = await (await submit('explicit-timeout', 12)).json() as Turn
    await request('/settings', 'PATCH', { defaultTimeoutSeconds: 90 })
    const duplicate = await submit('default-timeout')
    assert.equal(duplicate.status, 202, 'a changed default cannot change an already accepted request identity')
    assert.equal((await duplicate.json() as Turn).id, defaultTurn.id)
    const sqlite = new DatabaseSync(join(dataDir, 'state.sqlite'), { readOnly: true })
    try {
      assert.equal(sqlite.prepare('SELECT timeout_seconds AS value FROM turns WHERE id=?').get(defaultTurn.id)?.value, 45)
      assert.equal(sqlite.prepare('SELECT timeout_seconds AS value FROM turns WHERE id=?').get(overridden.id)?.value, 12)
    } finally { sqlite.close() }
    assert.equal((await (await request(`/sessions/${explicit.id}`)).json() as any).session.engineId, 'local')
  } finally { await app.close(); await rm(root, { recursive: true, force: true }) }
})

test('history routes reach old messages and validate bounded session-owned cursors', async () => {
  const root = await mkdtemp(join(tmpdir(), 'omnis-history-http-')), dataDir = join(root, 'data')
  let app = await startServer({ dataDir, port: 0 }); await app.close()
  const repository = new Repository(join(dataDir, 'state.sqlite'))
  const workspace = repository.createWorkspace('Fixture', root, false), session = repository.createSession(workspace.id, 'History', 'local')
  for (let i = 0; i < 105; i++) { const turn = repository.enqueue(session.id, `Message ${i}`, 'local', `request-${i}`); repository.claimNext(); repository.finish(turn.id, 'completed', `Response ${i}`) }
  const ids = [...repository.exportMessages(session.id)].map(m => m.id); repository.close()
  app = await startServer({ dataDir, port: 0 })
  const auth = await fetch(app.url + '/api/auth', { method: 'POST', headers: { Origin: app.url, 'Content-Type': 'application/json' }, body: JSON.stringify({ token: app.token }) })
  const cookie = auth.headers.get('set-cookie')!.split(';')[0]
  const history = (query = '') => fetch(`${app.url}/api/sessions/${session.id}/history${query}`, { headers: { Cookie: cookie } })
  try {
    const latest = await (await history()).json() as SessionHistoryPage
    assert.equal(latest.messages.length, 100); assert.equal(latest.page.hasOlder, true); assert.equal(latest.page.hasNewer, false)
    const old = await (await history(`?anchor=${ids[0]}&limit=10`)).json() as SessionHistoryPage
    assert.equal(old.messages[0]?.id, ids[0]); assert.equal(old.messages.length, 10); assert.equal(old.page.hasNewer, true)
    for (const query of ['?limit=201', '?limit=1.5', '?limit=0', '?limit=abc', '?before=missing', `?anchor=${ids[0]}&after=${ids[1]}`, '?limit=1&limit=2']) assert.equal((await history(query)).status, 400)
  } finally { await app.close(); await rm(root, { recursive: true, force: true }) }
})
