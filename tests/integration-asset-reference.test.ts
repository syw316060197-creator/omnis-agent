import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startServer } from '../src/server/server.ts'

test('chat verifies exact saved versions, keeps references on retry, and never changes a snapshot silently', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'omnis-ref-'))
  const app = await startServer({ dataDir, port: 0, host: '127.0.0.1' })
  let cookie = ''
  async function request(path: string, body?: unknown, expected = 0, method = body ? 'POST' : 'GET') {
    const response = await fetch(app.url + '/api' + path, { method, headers: { Origin: app.url, Cookie: cookie, 'Content-Type': 'application/json' }, body: JSON.stringify(body) })
    if (path === '/auth') cookie = response.headers.get('set-cookie')!.split(';')[0]
    const json: any = await response.json()
    assert.ok(expected ? response.status === expected : response.ok, path + ' ' + JSON.stringify(json))
    return json
  }
  try {
    await request('/auth', {token: app.token})
    const workspace = await request('/workspaces', {name: 'A'})
    const session = await request('/sessions', {workspaceId: workspace.id, engineId: 'local'})
    const other = await request('/sessions', {workspaceId: (await request('/workspaces', {name: 'B'})).id, engineId: 'local'})
    const create = {workspaceId: workspace.id, sessionId: session.id, requestId: 'first', title: 'Notes', content: 'v1 text'}
    const saved = await request('/documents', create)
    const {assetId, assetVersion, name, content} = await request('/assets/' + saved.asset.id + '/reference')
    const reference = {assetId, assetVersion, name, content}
    const payload = {clientRequestId: 'submission', prompt: 'examine', engineId: 'local', attachments: [reference]}
    const path = '/sessions/' + session.id + '/turns'
    await request('/documents/' + saved.document.id, {...create, baseVersion: 1, requestId: 'second', content: 'v2 text'}, 0, 'PUT')
    const turn = await request(path, payload)
    assert.deepEqual(turn.assetReferences, [{assetId, assetVersion, name}])
    assert.equal(turn.userPrompt, payload.prompt)
    assert.deepEqual(turn.textAttachments, [{ name, content }])
    assert.ok(turn.prompt.includes(content) && !turn.prompt.includes(assetId) && !turn.prompt.includes('v2 text'))
    await request(path, {...payload, attachments: [{name, content}]}, 409)
    for (const change of [{assetVersion: 2}, {name: 'other.md'}, {content: 'v2 text'}]) {
      await request(path, {...payload, clientRequestId:'invalid', attachments:[{...reference,...change}]},409)
    }
    await request(path, {...payload, clientRequestId: 'partial', attachments:[{assetId, name, content}]},400)
    await request('/sessions/' + other.id + '/turns', {...payload, clientRequestId:'foreign'},409)
    await request('/assets/' + assetId + '/trash', {})
    assert.equal((await request(path, payload)).id, turn.id)
    await request(path, {...payload, clientRequestId:'after-trash'},409)
    await request('/turns/' + turn.id + '/retry', {clientRequestId: 'no-retry'},409)
    await request('/assets/' + assetId + '/restore', {})
    const history = await request('/sessions/' + session.id)
    assert.deepEqual(history.turns[0].assetReferences, turn.assetReferences)
    assert.equal(history.turns[0].userPrompt, payload.prompt)
    assert.deepEqual(history.turns[0].textAttachments, [{ name, content }])
    assert.equal(history.messages[0].content, turn.prompt)
  } finally {await app.close(); await rm(dataDir,{recursive:true, force:true})}
})
