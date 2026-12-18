import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startServer } from '../src/server/server.ts'

test('paired clients can retrieve an original personal file after restart without adding it to project context', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'omnis-library-http-'))
  const start = () => startServer({ dataDir, port: 0, host: '127.0.0.1' })
  let app = await start()
  let cookie = ''
  const request = (path: string, body?: unknown) => fetch(app.url + '/api' + path, {
    method: body ? 'POST' : 'GET', headers: { Cookie: cookie, Origin: app.url, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  })
  async function pair() {
    const login = await request('/auth', { token: app.token })
    cookie = login.headers.get('set-cookie')!.split(';')[0]!
  }
  try {
    assert.equal((await request('/library')).status, 401)
    await pair()
    const original = '本机资料 LIBRARY_ONLY_523\r\n'
    const uploaded = await request('/library/imports', { attachment: { kind: 'text', name: '个人笔记.txt', content: original } })
    assert.equal(uploaded.status, 201, await uploaded.clone().text())
    const item = await uploaded.json() as {id: string}
    await app.close()
    app = await start()
    cookie = ''
    const filePath = '/library/items/' + item.id
    assert.equal((await request(filePath + '/download')).status, 401)
    await pair()
    const download = await request(filePath + '/download')
    assert.equal(download.status, 200)
    assert.equal(download.headers.get('cache-control'), 'no-store')
    assert.match(download.headers.get('content-disposition') ?? '', /attachment;.*%E4%B8%AA/)
    assert.equal(await download.text(), original)
    assert.doesNotMatch(await (await request('/bootstrap')).text(), /LIBRARY_ONLY_523/)
    assert.doesNotMatch(await (await request('/memories')).text(), /LIBRARY_ONLY_523/)
    const reference = await (await request(filePath + '/reference')).json() as { content: string }
    assert.equal(reference.content, original)
  } finally { await app.close(); await rm(dataDir, { recursive: true, force: true }) }
})
