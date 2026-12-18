import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Repository } from '../src/server/repository.js'

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), 'omnis-managed-mcp-'))
  const repository = new Repository(join(directory, 'state.sqlite'))
  const { ManagedMcp } = await import('../src/server/managed-mcp.js')
  const manager = new ManagedMcp(repository)
  return { manager, repository, async close() { repository.close(); await rm(directory, { recursive: true, force: true }) } }
}

test('creation sanitizes a safe key and stays disabled without probing or storing environment credentials', async () => {
  const f = await fixture()
  try {
    const entry = f.manager.create({ name: '  Read Files  ', command: 'C:\\Tools\\reader.exe', args: ['--mode', 'safe'] })
    assert.equal(entry.name, 'read_files')
    assert.equal(entry.command, 'C:\\Tools\\reader.exe')
    assert.deepEqual(entry.args, ['--mode', 'safe'])
    assert.equal(entry.enabled, false)
    assert.equal(entry.version, 1)
    assert.equal(entry.approvedVersion, null)
    assert.deepEqual(f.manager.codexArgs(), [])
    assert.deepEqual(f.manager.list(), [entry])
  } finally { await f.close() }
})

test('registration rejects relative executables, inline environment values, and malformed argument arrays', async () => {
  const f = await fixture()
  try {
    for (const body of [
      { name: 'reader', command: 'reader.exe', args: [] },
      { name: 'reader', command: '/usr/local/bin/reader', args: [], env: { TOKEN: 'dummy-secret' } },
      { name: 'reader', command: '/usr/local/bin/reader', args: ['ok', 12] },
      { name: '!!!', command: '/usr/local/bin/reader', args: [] },
    ]) assert.throws(() => f.manager.create(body), /name|command|args|environment/i)
    assert.deepEqual(f.manager.list(), [])
  } finally { await f.close() }
})

test('only an explicit confirmation for the current version enables a server and edits revoke approval', async () => {
  const f = await fixture()
  try {
    const created = f.manager.create({ name: 'reader', command: '/usr/local/bin/reader', args: ['--safe'] })
    assert.throws(() => f.manager.update(created.id, { enabled: true, confirmVersion: 2 }), /version|confirmation|confirm/i)
    const approved = f.manager.update(created.id, { enabled: true, confirmVersion: 1 })
    assert.equal(approved.enabled, true)
    assert.equal(approved.approvedVersion, 1)
    assert.deepEqual(f.manager.codexArgs(), ['-c', 'mcp_servers.reader.command="/usr/local/bin/reader"', '-c', 'mcp_servers.reader.args=["--safe"]'])

    const edited = f.manager.update(created.id, { args: ['--safe', 'a=b', 'say "hi"'] })
    assert.equal(edited.version, 2)
    assert.equal(edited.enabled, false)
    assert.equal(edited.approvedVersion, null)
    assert.deepEqual(f.manager.codexArgs(), [])
    assert.throws(() => f.manager.update(created.id, { enabled: true, confirmVersion: 1 }), /version|confirmation|confirm/i)
    const reapproved = f.manager.update(created.id, { enabled: true, confirmVersion: 2 })
    assert.deepEqual(f.manager.codexArgs(), ['-c', 'mcp_servers.reader.command="/usr/local/bin/reader"', '-c', 'mcp_servers.reader.args=["--safe", "a=b", "say \\\"hi\\\""]'])
    assert.equal(reapproved.approvedVersion, 2)
  } finally { await f.close() }
})

test('safe-name collisions and reserved Omnis MCP keys are rejected', async () => {
  const f = await fixture()
  try {
    f.manager.create({ name: 'Read Files', command: '/usr/local/bin/one', args: [] })
    assert.throws(() => f.manager.create({ name: 'read-files', command: '/usr/local/bin/two', args: [] }), /conflict|already|name/i)
    for (const name of ['omnis', 'omnis_project']) assert.throws(() => f.manager.create({ name, command: '/usr/local/bin/other', args: [] }), /reserved|conflict|name/i)
    assert.equal(f.manager.list().length, 1)
  } finally { await f.close() }
})

test('removal immediately removes registered configuration', async () => {
  const f = await fixture()
  try {
    const created = f.manager.create({ name: 'reader', command: '/usr/local/bin/reader', args: [] })
    assert.deepEqual(f.manager.remove(created.id), { ok: true })
    assert.deepEqual(f.manager.list(), [])
    assert.deepEqual(f.manager.codexArgs(), [])
  } finally { await f.close() }
})

test('persisted registrations survive Repository restart and tampered server names never reach Codex arguments', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'omnis-managed-mcp-restart-'))
  const filename = join(directory, 'state.sqlite')
  let repository = new Repository(filename)
  try {
    const { ManagedMcp } = await import('../src/server/managed-mcp.js')
    const manager = new ManagedMcp(repository)
    const created = manager.create({ name: 'reader', command: 'C:\\Tools\\reader.exe', args: ['--ok'] })
    manager.update(created.id, { enabled: true, confirmVersion: 1 })
    repository.close()
    repository = new Repository(filename)
    const reopened = new ManagedMcp(repository)
    assert.equal(reopened.list()[0]?.enabled, true)
    assert.deepEqual(reopened.codexArgs(), ['-c', 'mcp_servers.reader.command="C:\\\\Tools\\\\reader.exe"', '-c', 'mcp_servers.reader.args=["--ok"]'])

    const corrupted = reopened.list()[0]!
    repository.setSetting('managedMcpEntries', [{ ...corrupted, name: 'reader.command="oops"' }])
    assert.throws(() => reopened.codexArgs(), /invalid|safe|settings/i)
  } finally { repository.close(); await rm(directory, { recursive: true, force: true }) }
})
