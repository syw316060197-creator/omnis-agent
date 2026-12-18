import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { listenHttp } from '../src/server/http-port.js'

test('HTTP listeners reject browser-forbidden ports and ephemeral ports are fetchable', async () => {
  const server = createServer((_request, response) => response.end('reachable'))
  await assert.rejects(listenHttp(server, 6000, '127.0.0.1'), /browser|HTTP|port/i)
  assert.equal(server.listening, false)
  await assert.rejects(listenHttp(server, 4190, '127.0.0.1'), /browser|HTTP|port/i)
  const port = await listenHttp(server, 0, '127.0.0.1')
  try { assert.equal(await (await fetch(`http://127.0.0.1:${port}`)).text(), 'reachable') }
  finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) }
})
