import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startServer } from '../src/server/server.js'

const summary = JSON.stringify({ summary: 'Recorded the completed conversation.', decisions: [], pitfalls: [], tools: [], changedFiles: [] })
const event = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`
async function until(check: () => boolean | Promise<boolean>) {
  for (let i = 0; i < 250; i++) { if (await check()) return; await new Promise(resolve => setTimeout(resolve, 10)) }
  assert.fail('condition did not become true')
}
async function fixture(handle: (body: any, response: ServerResponse) => void) {
  const errors: unknown[] = []
  const provider = createServer((request, response) => {
    let raw = ''; request.on('data', data => { raw += data }); request.on('end', () => {
      try { handle(JSON.parse(raw), response) } catch (error) { errors.push(error); response.writeHead(500); response.end('{}') }
    })
  })
  await new Promise<void>(resolve => provider.listen(0, '127.0.0.1', resolve))
  const env = { OMNIS_API_BASE_URL: `http://127.0.0.1:${(provider.address() as AddressInfo).port}/v1`, OMNIS_API_KEY: 'fixture-secret-123456', OMNIS_MODEL: 'conversation-fixture', OMNIS_ARCHIVIST_MODEL: 'summary-fixture' }
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]])); Object.assign(process.env, env)
  const dir = await mkdtemp(join(tmpdir(), 'omnis-background-http-'))
  const app = await startServer({ dataDir: dir, port: 0, host: '127.0.0.1' })
  const login = await fetch(app.url + '/api/auth', { method: 'POST', headers: { Origin: app.url, 'Content-Type': 'application/json' }, body: JSON.stringify({ token: app.token }) })
  const cookie = login.headers.get('set-cookie')!.split(';')[0]
  const request = (path: string, method = 'GET', body?: unknown) => fetch(app.url + '/api' + path, { method, headers: { Origin: app.url, Cookie: cookie, 'Content-Type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
  const json = async (path: string, method = 'GET', body?: unknown): Promise<any> => { const response = await request(path, method, body); assert.ok(response.ok, `${method} ${path}: ${response.status} ${response.ok ? '' : await response.text()}`); return response.json() }
  const workspace = await json('/workspaces', 'POST', { name: 'Fixture' })
  const session = await json('/sessions', 'POST', { workspaceId: workspace.id, engineId: 'openai' })
  return { app, request, json, workspace, session, async close() { await app.close(); provider.closeAllConnections(); await new Promise<void>(resolve => provider.close(() => resolve())); for (const [key, value] of Object.entries(previous)) value === undefined ? delete process.env[key] : process.env[key] = value; await rm(dir, { recursive: true, force: true }); if (errors.length) throw errors[0] } }
}

test('HTTP Archivist preserves source, deduplicates, emits memory update, and preempts on foreground work', async () => {
  const requests: any[] = []; let hold = false, held: ServerResponse | undefined, disconnected = false
  const f = await fixture((body, response) => {
    requests.push(body)
    if (body.model === 'summary-fixture') {
      assert.equal(body.stream, false); assert.equal(body.tools, undefined)
      if (hold) { held = response; response.on('close', () => { disconnected = true }); return }
      response.end(JSON.stringify({ choices: [{ message: { content: summary }, finish_reason: 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 5 } }))
    } else response.end(JSON.stringify({ choices: [{ message: { content: 'Completed conversation.' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 2 } }))
  })
  const submit = (id: string) => f.json(`/sessions/${f.session.id}/turns`, 'POST', { prompt: 'Discuss the approach.', engineId: 'openai', taskKind: 'conversation', clientRequestId: id })
  const complete = async (id: string) => until(async () => (await f.json(`/sessions/${f.session.id}`)).turns.some((turn: any) => turn.id === id && turn.status === 'completed'))
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined
  try {
    assert.equal((await fetch(f.app.url + '/api/archivist')).status, 401)
    const overview = await f.json('/archivist'); assert.equal(overview.settings.enabled, false); assert.equal(overview.ready, true)
    const first = await submit('first'); await complete(first.id)
    reader = (await f.request('/events')).body!.getReader()
    let wire = ''; const listening = (async () => { while (true) { const chunk = await reader!.read(); if (chunk.done) return; wire += new TextDecoder().decode(chunk.value) } })()
    const job = await f.json(`/sessions/${f.session.id}/remember`, 'POST', {})
    await until(async () => (await f.json('/archivist')).jobs.some((row: any) => row.id === job.id && row.status === 'completed'))
    const memories = await f.json(`/memories?workspaceId=${f.workspace.id}`)
    assert.equal(memories.length, 1); assert.equal(memories[0].autoGenerated, true); assert.equal(memories[0].sourceSessionId, f.session.id)
    await until(() => wire.includes('memory.') && wire.includes('archivist.job.updated'))
    const duplicate = await f.json(`/sessions/${f.session.id}/remember`, 'POST', {}); assert.equal(duplicate.id, job.id)
    assert.equal(requests.filter(body => body.model === 'summary-fixture').length, 2)
    const next = await submit('second'); await complete(next.id)
    hold = true; const interrupted = await f.json(`/sessions/${f.session.id}/remember`, 'POST', {})
    await until(() => !!held)
    const foreground = await submit('third'); await complete(foreground.id)
    await until(() => disconnected)
    const jobs = (await f.json('/archivist')).jobs
    assert.equal(jobs.find((row: any) => row.id === interrupted.id).status, 'interrupted')
    assert.equal((await f.json(`/memories?workspaceId=${f.workspace.id}`)).length, 1)
    await reader.cancel(); await listening
  } finally { await reader?.cancel().catch(() => {}); held?.destroy(); await f.close() }
})

test('queue SSE redacts split credentials and never completes truncated streams', async () => {
  let response: ServerResponse | undefined
  const f = await fixture((_body, res) => {
    response = res; res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write(event({ choices: [{ index: 0, delta: { content: 'Start fixture-sec' } }] }))
  })
  const reader = (await f.request('/events')).body!.getReader(); let wire = ''
  const listening = (async () => { while (true) { const chunk = await reader.read(); if (chunk.done) return; wire += new TextDecoder().decode(chunk.value) } })()
  try {
    const turn = await f.json(`/sessions/${f.session.id}/turns`, 'POST', { prompt: 'Stream please', taskKind: 'conversation', clientRequestId: 'stream' })
    await until(() => wire.includes('message.delta')); assert.ok(!wire.includes('fixture-sec'))
    response!.write(event({ choices: [{ index: 0, delta: { content: 'ret-123456 remainder' } }] }))
    await until(() => wire.includes('[redacted]'))
    response!.end()
    await until(async () => (await f.json(`/sessions/${f.session.id}`)).turns[0].status === 'failed')
    const detail = await f.json(`/sessions/${f.session.id}`)
    assert.equal(detail.turns[0].id, turn.id); assert.ok(!detail.messages.some((message: any) => message.role === 'assistant'))
    assert.ok(!wire.includes('fixture-secret-123456')); await reader.cancel(); await listening
  } finally { await reader.cancel().catch(() => {}); response?.destroy(); await f.close() }
})
