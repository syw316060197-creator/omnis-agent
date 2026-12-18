import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, readdir, rm, rename, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startServer } from '../src/server/server.js'

test('HTTP requires authentication, rejects foreign origins, contains paths and preserves owned exports', async () => {
  const root = await mkdtemp(join(tmpdir(), 'omnis-http-'))
  const project = join(root, 'project'), outside = join(root, 'outside')
  await mkdir(project); await mkdir(outside)
  await writeFile(join(project, 'notes.txt'), 'real local content')
  await writeFile(join(outside, 'secret.txt'), 'outside workspace')
  await symlink(outside, join(project, 'escape'), process.platform === 'win32' ? 'junction' : 'dir')
  const app = await startServer({ dataDir: join(root, 'data'), port: 0, host: '127.0.0.1' })
  let cookie = ''
  async function request(path: string, method = 'GET', body?: unknown, origin = app.url) {
    return fetch(app.url + path, { method, headers: { Cookie: cookie, Origin: origin, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) }, body: body === undefined ? undefined : JSON.stringify(body) })
  }
  try {
    const publicHealth = await (await request('/api/health')).json() as Record<string, unknown>
    assert.deepEqual(Object.keys(publicHealth).sort(), ['requiresAuth', 'status', 'uptime', 'version'])
    assert.equal((await request('/api/bootstrap')).status, 401)
    assert.equal((await request('/api/auth', 'POST', { token: app.token }, 'http://127.0.0.1.evil.test')).status, 403)
    const auth = await request('/api/auth', 'POST', { token: app.token })
    assert.equal(auth.status, 200)
    assert.match(auth.headers.get('set-cookie')!, /HttpOnly/)
    cookie = auth.headers.get('set-cookie')!.split(';')[0]
    const bad = await request('/api/workspaces', 'POST', { name: 'Denied', path: project }, 'https://foreign.invalid')
    assert.equal(bad.status, 403)
    const w = await (await request('/api/workspaces', 'POST', { name: 'Project', path: project })).json() as { id: string; name: string }
    assert.ok(w.id)
    const renamedWorkspace = await (await request(`/api/workspaces/${w.id}`, 'PATCH', { name: 'Project Renamed' })).json() as { name: string }
    assert.equal(renamedWorkspace.name, 'Project Renamed')
    assert.equal((await request(`/api/workspaces/${w.id}/file?path=../outside/secret.txt`)).status, 403)
    assert.equal((await request(`/api/workspaces/${w.id}/file?path=escape/secret.txt`)).status, 403)
    const file = await (await request(`/api/workspaces/${w.id}/file?path=notes.txt`)).json() as { content: string }
    assert.equal(file.content, 'real local content')
    const s = await (await request('/api/sessions', 'POST', { workspaceId: w.id, title: 'Real diagnostic', engineId: 'local' })).json() as { id: string }
    const t = await (await request(`/api/sessions/${s.id}/turns`, 'POST', { prompt: 'Inspect this folder', clientRequestId: 'diagnostic', engineId: 'local' })).json() as { id: string }
    let detail: any
    for (let i = 0; i < 100; i++) {
      detail = await (await request(`/api/sessions/${s.id}`)).json()
      if (detail.turns.find((turn: any) => turn.id === t.id)?.status === 'completed') break
      await new Promise(resolve => setTimeout(resolve, 25))
    }
    assert.equal(detail.turns[0].status, 'completed')
    assert.match(detail.messages.find((m: any) => m.role === 'assistant').content, /notes.txt/)
    assert.equal(detail.turns[0].usage.costUsd, null)
    const memory = await (await request('/api/memories', 'POST', { sessionId: s.id, title: 'Observed', content: 'Real note', sourceMessageId: detail.messages[0].id })).json() as { id: string }
    assert.ok(memory.id)
    assert.equal((await request('/api/memories', 'POST', { sessionId: s.id, title: 'Bad', content: 'Wrong source', sourceMessageId: 'missing' })).status, 400)
    const asset = await (await request(`/api/sessions/${s.id}/export`, 'POST')).json() as { id: string; path: string }
    assert.match(await (await request(`/api/assets/${asset.id}/download`)).text(), /Inspect this folder/)
    assert.equal((await (await request(`/api/assets/${asset.id}/trash`, 'POST')).json() as any).status, 'trashed')
    assert.equal((await request(`/api/assets/${asset.id}/download`)).status, 410)
    assert.equal((await (await request(`/api/assets/${asset.id}/restore`, 'POST')).json() as any).status, 'available')
    assert.match(await readFile(asset.path, 'utf8'), /Real diagnostic/)
    assert.equal(await readFile(join(project, 'notes.txt'), 'utf8'), 'real local content')
    await rename(join(root, 'data', 'vault'), join(root, 'data', 'vault-original'))
    await symlink(outside, join(root, 'data', 'vault'), process.platform === 'win32' ? 'junction' : 'dir')
    assert.equal((await request(`/api/assets/${asset.id}/trash`, 'POST')).status, 403)
    assert.equal(await readFile(join(outside, 'secret.txt'), 'utf8'), 'outside workspace')
    await rename(project, join(root, 'project-original'))
    await symlink(outside, project, process.platform === 'win32' ? 'junction' : 'dir')
    assert.equal((await request(`/api/workspaces/${w.id}/file?path=secret.txt`)).status, 403)
    await rename(join(root, 'data', 'workspaces'), join(root, 'data', 'workspaces-original'))
    await symlink(outside, join(root, 'data', 'workspaces'), process.platform === 'win32' ? 'junction' : 'dir')
    const before = await readdir(outside)
    assert.equal((await request('/api/workspaces', 'POST', { name: 'Must stay inside managed directory' })).status, 403)
    assert.deepEqual(await readdir(outside), before, 'creating an owned workspace must not create directories through a replaced parent')
    assert.equal((await request('/api/settings', 'PATCH', { maxParallel: 17 })).status, 400)
    for (const codexModel of ['model\0injected', 'model\nnext', 'model\rnext', 'model\tname', 'model\u007f']) assert.equal((await request('/api/settings', 'PATCH', { codexModel })).status, 400)
  } finally { await app.close(); await rm(root, { recursive: true, force: true }) }
})

test('body, authentication guesses, binary previews and replay buffers are bounded', async () => {
  const root = await mkdtemp(join(tmpdir(), 'omnis-bounds-'))
  await writeFile(join(root, 'binary.bin'), Buffer.from([1, 0, 2]))
  await writeFile(join(root, 'large.txt'), 'a'.repeat(270000))
  const app = await startServer({ dataDir: join(root, 'data'), port: 0 })
  const auth = await fetch(app.url + '/api/auth', { method: 'POST', headers: { Origin: app.url, 'Content-Type': 'application/json' }, body: JSON.stringify({ token: app.token }) })
  const cookie = auth.headers.get('set-cookie')!.split(';')[0]
  const headers = { Cookie: cookie, Origin: app.url, 'Content-Type': 'application/json' }
  const sse = new AbortController()
  try {
    const large = await fetch(app.url + '/api/workspaces', { method: 'POST', headers, body: JSON.stringify({ name: 'x'.repeat(1048576) }) })
    assert.equal(large.status, 413)
    const workspace = await (await fetch(app.url + '/api/workspaces', { method: 'POST', headers, body: JSON.stringify({ name: 'Bounds', path: root }) })).json() as { id: string }
    const session = await (await fetch(app.url + '/api/sessions', { method: 'POST', headers, body: JSON.stringify({ workspaceId: workspace.id, engineId: 'local' }) })).json() as { id: string }
    assert.equal((await fetch(`${app.url}/api/sessions/${session.id}/export`, { method: 'POST', headers, body: JSON.stringify({ unused: 'a'.repeat(1048576) }) })).status, 413)
    const binary = await fetch(`${app.url}/api/workspaces/${workspace.id}/file?path=binary.bin`, { headers })
    assert.equal(binary.status, 415)
    const text = await (await fetch(`${app.url}/api/workspaces/${workspace.id}/file?path=large.txt`, { headers })).json() as { content: string; truncated: boolean }
    assert.equal(text.content.length, 262144)
    assert.equal(text.truncated, true)
    const response = await fetch(app.url + '/api/events', { headers: { ...headers, 'Last-Event-ID': '1' }, signal: sse.signal })
    const reader = response.body!.getReader()
    let received = ''
    while (!received.includes('state.reset')) received += new TextDecoder().decode((await reader.read()).value)
    assert.match(received, /Replay window expired/)
    await reader.cancel(); sse.abort()
    for (let i = 0; i < 20; i++) assert.equal((await fetch(app.url + '/api/auth', { method: 'POST', headers, body: '{"token":"wrong"}' })).status, 401)
    assert.equal((await fetch(app.url + '/api/auth', { method: 'POST', headers, body: '{"token":"wrong"}' })).status, 429)
  } finally { sse.abort(); await app.close(); await rm(root, { recursive: true, force: true }) }
})

test('one daemon owns a data directory and competing stale-lock recoveries cannot both start', async () => {
  const root = await mkdtemp(join(tmpdir(), 'omnis-lock-'))
  let running: Awaited<ReturnType<typeof startServer>>[] = []
  try {
    await writeFile(join(root, 'daemon.lock'), JSON.stringify({ pid: 2147483647, nonce: 'stale-test-owner' }))
    const results = await Promise.allSettled(Array.from({ length: 4 }, () => startServer({ dataDir: root, port: 0 })))
    running = results.filter((result): result is PromiseFulfilledResult<Awaited<ReturnType<typeof startServer>>> => result.status === 'fulfilled').map(result => result.value)
    assert.equal(running.length, 1)
    await assert.rejects(startServer({ dataDir: root, port: 0 }), /already owns|locked|recovery/i)
    assert.equal((await fetch(running[0].url + '/api/health')).status, 200)
  } finally { await Promise.all(running.map(app => app.close())); await rm(root, { recursive: true, force: true }) }
})
