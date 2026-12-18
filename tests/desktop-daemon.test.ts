import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { connectOrStartDaemon, daemonConfig } from '../src/desktop/daemon.js'

async function fixture(options: { version?: string; authenticated?: boolean; dataDir?: string } = {}) {
  const dataDir = await mkdtemp(join(tmpdir(), 'omnis-desktop-'))
  await writeFile(join(dataDir, 'access-token'), 'local-pairing-token')
  const server = createServer((request, response) => {
    response.setHeader('Content-Type', 'application/json')
    if (request.url === '/api/health') return response.end(JSON.stringify({ status: 'ok', version: options.version ?? '4.0.1', requiresAuth: true, uptime: 1 }))
    if (request.url === '/api/auth' && request.method === 'POST') {
      let body = ''
      request.on('data', chunk => { body += chunk })
      request.on('end', () => {
        if (options.authenticated === false || JSON.parse(body).token !== 'local-pairing-token') {
          response.writeHead(401).end('{"error":"Unauthorized"}')
          return
        }
        response.setHeader('Set-Cookie', 'omnis_session=opaque-session; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000')
        response.end('{"ok":true}')
      })
      return
    }
    if (request.url === '/api/bootstrap' && request.headers.cookie === 'omnis_session=opaque-session') {
      return response.end(JSON.stringify({ settings: { dataDir: options.dataDir ?? dataDir } }))
    }
    response.writeHead(401).end('{"error":"Unauthorized"}')
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = (server.address() as { port: number }).port
  return { dataDir, port, server, close: async () => {
    await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
    await rm(dataDir, { recursive: true, force: true })
  } }
}

function launchOptions(dataDir: string, port: number) {
  return { config: daemonConfig({ OMNIS_DATA_DIR: dataDir, OMNIS_PORT: String(port), OMNIS_HOST: '127.0.0.1' }), executable: process.execPath, entrypoint: join(dataDir, 'must-not-start.js'), startupTimeoutMs: 3000 }
}

test('compatible daemon is reused only after token authentication and matching data directory', async () => {
  const existing = await fixture()
  try {
    const connection = await connectOrStartDaemon(launchOptions(existing.dataDir, existing.port))
    assert.equal(connection.owned, false)
    assert.equal(connection.token, 'local-pairing-token')
    assert.equal(connection.cookie.httpOnly, true)
    assert.equal(connection.cookie.sameSite, 'strict')
    await connection.stop()
    assert.equal((await fetch(`${connection.url}/api/health`)).status, 200, 'closing desktop must leave an external daemon alive')
  } finally { await existing.close() }
})

test('occupied port with incompatible version is rejected instead of spawning a duplicate daemon', async () => {
  const existing = await fixture({ version: '3.0.0' })
  try { await assert.rejects(connectOrStartDaemon(launchOptions(existing.dataDir, existing.port)), /compatible|version/i) }
  finally { await existing.close() }
})

test('daemon reuse fails when authentication or local data directory identity differs', async () => {
  for (const options of [{ authenticated: false }, { dataDir: join(tmpdir(), 'different-omnis-data') }]) {
    const existing = await fixture(options)
    try { await assert.rejects(connectOrStartDaemon(launchOptions(existing.dataDir, existing.port)), /authentication|data directory/i) }
    finally { await existing.close() }
  }
})

test('owned child readiness is authenticated and IPC shutdown completes before stop resolves', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'omnis-desktop-child-'))
  const entrypoint = join(dataDir, 'daemon.cjs')
  await writeFile(join(dataDir, 'access-token'), 'local-pairing-token')
  await writeFile(entrypoint, `
const { createServer } = require('node:http');
const { writeFileSync } = require('node:fs');
const { join } = require('node:path');
const server = createServer((req, res) => {
  res.setHeader('Content-Type', 'application/json');
  if (req.url === '/api/health') return res.end(JSON.stringify({ status: 'ok', version: '4.0.1', uptime: 1, requiresAuth: true }));
  if (req.url === '/api/auth') {
    res.setHeader('Set-Cookie', 'omnis_session=owned-session; HttpOnly; SameSite=Strict; Path=/');
    return res.end('{"ok":true}');
  }
  if (req.url === '/api/bootstrap' && req.headers.cookie === 'omnis_session=owned-session') return res.end(JSON.stringify({settings:{dataDir: process.env.OMNIS_DATA_DIR}}));
  res.writeHead(401).end('{}');
});
server.listen(0, '127.0.0.1', () => console.log(JSON.stringify({ type: 'ready', url: 'http://127.0.0.1:' + server.address().port, dataDir: process.env.OMNIS_DATA_DIR })));
process.on('message', message => { if (message.type === 'shutdown') server.close(() => { writeFileSync(join(process.env.OMNIS_DATA_DIR, 'closed'), 'clean'); process.exit(0); }); });
process.on('disconnect', () => server.close(() => process.exit(0)));
`)
  try {
    const connection = await connectOrStartDaemon({ ...launchOptions(dataDir, 0), entrypoint })
    assert.equal(connection.owned, true)
    assert.equal((await fetch(`${connection.url}/api/health`)).status, 200)
    await connection.stop()
    assert.equal(await readFile(join(dataDir, 'closed'), 'utf8'), 'clean')
    await assert.rejects(fetch(`${connection.url}/api/health`))
  } finally { await rm(dataDir, { recursive: true, force: true }) }
})

test('daemon config rejects a non-local host and invalid ports before any process is started', () => {
  assert.throws(() => daemonConfig({ OMNIS_HOST: 'example.com' }), /local|host/i)
  for (const port of ['-1', '65536', 'not-a-port', '1.5']) assert.throws(() => daemonConfig({ OMNIS_PORT: port }), /port/i)
  assert.equal(daemonConfig({ OMNIS_HOST: '0.0.0.0', OMNIS_PORT: '4318' }).url, 'http://127.0.0.1:4318')
})
