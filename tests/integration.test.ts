import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startServer } from '../src/server/server.js'
import type { Asset, Bootstrap, Memory, Session, SessionDetail, Turn, Workspace } from '../src/shared/types.js'

// Catches broken contracts between the real client workflow, durable storage and owned files.
test('HTTP workbench workflow persists messages, notes and exported assets through restart', { timeout: 30000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'omnis-integration-'))
  const dataDir = join(root, 'data')
  const project = join(root, 'project')
  const web = join(root, 'web')
  await mkdir(project)
  await mkdir(web)
  await writeFile(join(project, 'hello.txt'), 'A local project fixture.\n')
  await writeFile(join(web, 'index.html'), '<!doctype html><title>Integration fixture</title>')
  let app: Awaited<ReturnType<typeof startServer>> | undefined
  let cookie = ''
  async function authenticate() {
    const response = await fetch(`${app!.url}/api/auth`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: app!.url },
      body: JSON.stringify({ token: app!.token }),
    })
    assert.equal(response.status, 200)
    cookie = response.headers.get('set-cookie')?.split(';')[0] ?? ''
    assert.ok(cookie, 'pairing must establish an authenticated cookie')
  }
  async function api<T>(path: string, method = 'GET', body?: unknown): Promise<T> {
    const response = await fetch(`${app!.url}/api${path}`, {
      method, headers: { Cookie: cookie, Origin: app!.url, 'Content-Type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const result = await response.json()
    assert.ok(response.ok, `${method} ${path}: ${response.status} ${JSON.stringify(result)}`)
    return result as T
  }
  try {
    app = await startServer({ dataDir, port: 0, host: '127.0.0.1', staticDir: web })
    assert.equal((await fetch(`${app.url}/api/bootstrap`)).status, 401)
    assert.match(await (await fetch(app.url)).text(), /Integration fixture/)
    await authenticate()
    const workspace = await api<Workspace>('/workspaces', 'POST', { name: '临时验收项目', path: project })
    const session = await api<Session>('/sessions', 'POST', { workspaceId: workspace.id, title: '本地诊断验收', engineId: 'local' })
    const streamController = new AbortController()
    const stream = await fetch(`${app.url}/api/events`, { headers: { Cookie: cookie }, signal: streamController.signal })
    assert.match(stream.headers.get('content-type') ?? '', /text\/event-stream/)
    const reader = stream.body!.getReader()
    const eventRead = reader.read()
    const submitted = await api<Turn>(`/sessions/${session.id}/turns`, 'POST', {
      prompt: '检查当前工作区', engineId: 'local', clientRequestId: 'integration-stable-request',
    })
    const duplicate = await api<Turn>(`/sessions/${session.id}/turns`, 'POST', {
      prompt: '检查当前工作区', engineId: 'local', clientRequestId: 'integration-stable-request',
    })
    assert.equal(duplicate.id, submitted.id, 'lost responses must not create a duplicate execution')
    await eventRead
    streamController.abort()
    await reader.cancel().catch(() => {})
    let detail: SessionDetail
    const deadline = Date.now() + 10000
    do {
      detail = await api<SessionDetail>(`/sessions/${session.id}`)
      if (detail.turns[0]?.status === 'completed') break
      await new Promise(resolve => setTimeout(resolve, 40))
    } while (Date.now() < deadline)
    assert.equal(detail!.turns.length, 1)
    assert.equal(detail!.turns[0].status, 'completed')
    assert.equal(detail!.messages.filter(message => message.role === 'user').length, 1)
    const answer = detail!.messages.find(message => message.role === 'assistant')!
    assert.ok(answer?.content.length, 'local diagnostics must return real inspection output')
    assert.equal(detail!.turns[0].usage.costUsd, null, 'unpriced execution is not reported as a free model call')
    const note = await api<Memory>('/memories', 'POST', {
      sessionId: session.id, title: '验收记录', content: '这个项目用于临时验收。', sourceMessageId: answer.id,
    })
    assert.equal(note.sourceMessageId, answer.id)
    const asset = await api<Asset>(`/sessions/${session.id}/export`, 'POST')
    const exported = await fetch(`${app.url}/api/assets/${asset.id}/download`, { headers: { Cookie: cookie } })
    assert.equal(exported.status, 200)
    assert.match(await exported.text(), /检查当前工作区/)
    assert.equal((await api<Asset>(`/assets/${asset.id}/trash`, 'POST')).status, 'trashed')
    assert.equal((await fetch(`${app.url}/api/assets/${asset.id}/download`, { headers: { Cookie: cookie } })).status, 410)
    assert.equal((await api<Asset>(`/assets/${asset.id}/restore`, 'POST')).status, 'available')
    assert.equal(await readFile(join(project, 'hello.txt'), 'utf8'), 'A local project fixture.\n')
    await api(`/sessions/${session.id}`, 'PATCH', { archived: true })
    await app.close()
    app = await startServer({ dataDir, port: 0, host: '127.0.0.1', staticDir: web })
    await authenticate()
    const bootstrap = await api<Bootstrap>('/bootstrap')
    assert.equal(bootstrap.sessions.find(item => item.id === session.id)?.archived, true)
    const recovered = await api<SessionDetail>(`/sessions/${session.id}`)
    assert.deepEqual(recovered.messages, detail!.messages)
    assert.equal((await api<Memory[]>(`/memories?workspaceId=${workspace.id}`))[0].id, note.id)
    assert.equal((await api<Asset[]>(`/assets?workspaceId=${workspace.id}`))[0].status, 'available')
  } finally {
    await app?.close()
    await rm(root, { recursive: true, force: true })
  }
})
