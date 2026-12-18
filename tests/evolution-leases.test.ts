import test from 'node:test'
import assert from 'node:assert/strict'
import { CapabilityLeases, startCapabilityBridge } from '../src/server/evolution-integration.js'

test('capability leases bind workspace context, stop on revoke and never accept arbitrary names', async () => {
  const leases = new CapabilityLeases()
  const calls: unknown[] = []
  const signal = new AbortController()
  const first = leases.issue(async (name, args) => { calls.push({ workspace: 'one', name, args }); return { workspace: 'one' } }, signal.signal)
  const second = leases.issue(async () => ({ workspace: 'two' }), signal.signal)
  assert.notEqual(first.token, second.token)
  assert.deepEqual(await leases.call(first.token, 'capability_search', { query: 'normalize' }), { workspace: 'one' })
  await assert.rejects(leases.call(first.token, 'shell', {}), /Unknown/)
  first.revoke()
  await assert.rejects(leases.call(first.token, 'capability_search', { query: 'normalize' }), /expired|invalid/i)
  assert.deepEqual(await leases.call(second.token, 'capability_search', { query: 'normalize' }), { workspace: 'two' })
  signal.abort()
  await assert.rejects(leases.call(second.token, 'capability_search', { query: 'normalize' }), /cancel|abort|expired/i)
  leases.close()
  assert.equal(calls.length, 1)
})

test('revocation cancels active capability calls and requests are bounded per turn', async () => {
  const leases = new CapabilityLeases()
  let arrived!: () => void
  const started = new Promise<void>(resolve => { arrived = resolve })
  const lease = leases.issue(async (_name, _args, signal) => { arrived(); await new Promise<void>((_resolve, reject) => signal!.addEventListener('abort', () => reject(new Error('call aborted')), { once: true })); return null }, new AbortController().signal)
  const pending = leases.call(lease.token, 'capability_search', { query: 'normalize' })
  const rejected = assert.rejects(pending, /aborted/)
  await started; lease.revoke(); await rejected
  const limited = leases.issue(async () => [], new AbortController().signal)
  for (let i = 0; i < 64; i++) await leases.call(limited.token, 'capability_search', { query: 'normalize' })
  await assert.rejects(leases.call(limited.token, 'capability_search', { query: 'normalize' }), /limit/i)
  leases.close()
})

test('private bridge requires exact loopback origin and an active scoped bearer', async () => {
  const leases = new CapabilityLeases()
  const lease = leases.issue(async () => ({ workspace: 'scoped' }), new AbortController().signal)
  const bridge = await startCapabilityBridge(leases)
  const call = (token: string, origin: string) => fetch(bridge.url + '/api/evolution/bridge', { method: 'POST', headers: { Authorization: `Bearer ${token}`, Origin: origin, 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'capability_search', arguments: { query: 'normalize' } }) })
  try {
    assert.equal((await call(lease.token, 'https://foreign.invalid')).status, 403)
    assert.equal((await call('not-the-lease', bridge.url)).status, 401)
    const response = await call(lease.token, bridge.url)
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { workspace: 'scoped' })
    lease.revoke()
    assert.equal((await call(lease.token, bridge.url)).status, 401)
  } finally { leases.close(); await bridge.close() }
})
