import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { link, lstat, mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { fileURLToPath } from 'node:url'
import { Repository } from '../src/server/repository.ts'
import { handleDocumentRoute } from '../src/server/documents.ts'

const run = promisify(execFile)
const script = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'scripts', 'data-backup.mjs')

async function cli(...args: string[]) {
  try {
    const result = await run(process.execPath, [script, ...args], { encoding: 'utf8', windowsHide: true })
    return { ...result, code: 0 }
  } catch (error: any) {
    return { stdout: error.stdout ?? '', stderr: error.stderr ?? '', code: error.code ?? 1 }
  }
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'omnis-backup-'))
  const data = join(root, 'data'), backup = join(root, 'backup'), restored = join(root, 'restored')
  await mkdir(data)
  await mkdir(join(data, 'nested'))
  await writeFile(join(data, 'settings.json'), JSON.stringify({ apiKey: 'super-secret-key', model: 'fixture' }))
  await writeFile(join(data, 'nested', 'notes.txt'), 'private workspace notes')
  const db = new DatabaseSync(join(data, 'state.sqlite'))
  db.exec('create table records (id integer primary key, value text); insert into records(value) values (\'hello\')')
  db.close()
  return { root, data, backup, restored }
}

async function treeSnapshot(root: string) {
  const entries: Array<{ path: string; type: 'directory' | 'file'; size: number; sha256?: string }> = []
  async function visit(directory: string, prefix = '') {
    for (const name of (await readdir(directory)).sort()) {
      const path = join(directory, name), relativePath = prefix ? `${prefix}/${name}` : name
      const info = await lstat(path)
      if (info.isDirectory()) {
        entries.push({ path: relativePath, type: 'directory', size: 0 })
        await visit(path, relativePath)
      } else {
        const content = await readFile(path)
        entries.push({ path: relativePath, type: 'file', size: content.length, sha256: createHash('sha256').update(content).digest('hex') })
      }
    }
  }
  await visit(root)
  return entries.sort((left, right) => left.path.localeCompare(right.path))
}

function backupArgs(data: string, backup: string) { return ['backup', '--data-dir', data, '--output', backup] }

test('backup output contains no data-directory contents or secrets', async t => {
  const f = await fixture(); t.after(() => rm(f.root, { recursive: true, force: true }))
  const made = await cli(...backupArgs(f.data, f.backup))
  assert.equal(made.code, 0, made.stderr)
  assert.doesNotMatch(made.stdout + made.stderr, /super-secret-key|private workspace notes/)
  assert.match(made.stdout, /"verified"\s*:\s*true/)
})

test('backup, verify, and restore preserve files and SQLite data', async t => {
  const f = await fixture(); t.after(() => rm(f.root, { recursive: true, force: true }))
  assert.equal((await cli(...backupArgs(f.data, f.backup))).code, 0)
  const checked = await cli('verify', '--backup', f.backup)
  assert.equal(checked.code, 0, checked.stderr)
  assert.match(checked.stdout, /"sqliteDatabases"\s*:\s*1/)
  const restored = await cli('restore', '--backup', f.backup, '--target', f.restored)
  assert.equal(restored.code, 0, restored.stderr)
  assert.equal(await readFile(join(f.restored, 'settings.json'), 'utf8'), await readFile(join(f.data, 'settings.json'), 'utf8'))
  assert.equal(await readFile(join(f.restored, 'nested', 'notes.txt'), 'utf8'), 'private workspace notes')
  const db = new DatabaseSync(join(f.restored, 'state.sqlite'))
  assert.equal(db.prepare('pragma integrity_check').get().integrity_check, 'ok')
  assert.equal(db.prepare('select value from records').get().value, 'hello')
  db.close()
})

test('Repository WAL backup stays immutable and restore rebases only managed runtime paths', async t => {
  const root = await mkdtemp(join(tmpdir(), 'omnis-backup-repository-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const data = join(root, 'source data'), backup = join(root, 'backup'), restored = join(root, 'restored data')
  const managedWorkspace = join(data, 'workspaces', randomUUID())
  const customWorkspace = join(data, 'workspaces', 'external-project')
  const externalWorkspace = join(root, 'external workspace')
  await Promise.all([
    mkdir(join(data, 'vault'), { recursive: true }), mkdir(join(data, 'trash'), { recursive: true }),
    mkdir(managedWorkspace, { recursive: true }), mkdir(customWorkspace, { recursive: true }), mkdir(externalWorkspace),
  ])

  const repository = new Repository(join(data, 'state.sqlite'))
  const managed = repository.createWorkspace('Managed', managedWorkspace, false)
  const nestedExternal = repository.createWorkspace('Nested external', customWorkspace, false)
  const external = repository.createWorkspace('External', externalWorkspace, false)
  const session = repository.createSession(managed.id, 'Report', 'local')
  const created = (await handleDocumentRoute(repository, data, {
    method: 'POST', path: '/api/documents',
    body: { workspaceId: managed.id, sessionId: session.id, requestId: 'backup-document', title: 'Backup report', content: '# Restored report\n' },
  }))!.body as any
  repository.close()

  const sourceBefore = await treeSnapshot(data)
  const made = await cli(...backupArgs(data, backup))
  assert.equal(made.code, 0, made.stderr)
  const backupBefore = await treeSnapshot(backup)
  const manifest = JSON.parse(await readFile(join(backup, 'manifest.json'), 'utf8'))
  assert.deepEqual(await treeSnapshot(join(backup, 'data')), manifest.entries.map((entry: any) => ({
    path: entry.path, type: entry.type, size: entry.size, ...(entry.type === 'file' ? { sha256: entry.sha256 } : {}),
  })))
  assert.equal(manifest.sourceDataDirectory, data)

  for (let attempt = 0; attempt < 2; attempt++) {
    const checked = await cli('verify', '--backup', backup)
    assert.equal(checked.code, 0, checked.stderr)
  }
  const restoredResult = await cli('restore', '--backup', backup, '--target', restored)
  assert.equal(restoredResult.code, 0, restoredResult.stderr)
  assert.deepEqual(await treeSnapshot(data), sourceBefore, 'backup must not change the source database or create source sidecars')
  assert.deepEqual(await treeSnapshot(backup), backupBefore, 'verification and restore must not mutate the backup payload')

  const restoredRepository = new Repository(join(restored, 'state.sqlite'))
  try {
    assert.equal(restoredRepository.workspace(managed.id).path, join(restored, 'workspaces', managedWorkspace.split(/[\\/]/).at(-1)!))
    assert.equal(restoredRepository.workspace(nestedExternal.id).path, customWorkspace)
    assert.equal(restoredRepository.workspace(external.id).path, externalWorkspace)
    const reopened = (await handleDocumentRoute(restoredRepository, restored, { method: 'GET', path: `/api/documents/${created.document.id}` }))!.body as any
    assert.equal(reopened.content, '# Restored report\n')
    assert.equal(reopened.asset.path, join(restored, 'vault', `${created.asset.id}.md`))
  } finally { restoredRepository.close() }
})

test('verify rejects a tampered backup payload', async t => {
  const f = await fixture(); t.after(() => rm(f.root, { recursive: true, force: true }))
  assert.equal((await cli(...backupArgs(f.data, f.backup))).code, 0)
  await writeFile(join(f.backup, 'data', 'settings.json'), 'tampered')
  const result = await cli('verify', '--backup', f.backup)
  assert.notEqual(result.code, 0)
  assert.match(result.stderr, /hash|checksum|changed|tamper/i)
  assert.doesNotMatch(result.stderr, /super-secret-key/)
})

test('backup refuses a data directory with an active daemon lock', async t => {
  const f = await fixture(); t.after(() => rm(f.root, { recursive: true, force: true }))
  await writeFile(join(f.data, 'daemon.lock'), JSON.stringify({ pid: process.pid, nonce: 'active' }))
  const result = await cli(...backupArgs(f.data, f.backup))
  assert.notEqual(result.code, 0)
  assert.match(result.stderr, /locked|running/i)
})

test('backup refuses linked data entries', async t => {
  const f = await fixture(); t.after(() => rm(f.root, { recursive: true, force: true }))
  const external = join(f.root, 'outside')
  await mkdir(external)
  await writeFile(join(external, 'secret.txt'), 'outside')
  try { await symlink(external, join(f.data, 'linked'), 'junction') }
  catch (error: any) {
    if (['EPERM', 'EACCES', 'ENOTSUP'].includes(error.code)) return t.skip('This Windows account cannot create a junction')
    throw error
  }
  const result = await cli(...backupArgs(f.data, f.backup))
  assert.notEqual(result.code, 0)
  assert.match(result.stderr, /symbolic|link|junction/i)
})

test('backup refuses hard-linked data files', async t => {
  const f = await fixture(); t.after(() => rm(f.root, { recursive: true, force: true }))
  await link(join(f.data, 'settings.json'), join(f.data, 'settings-copy.json'))
  const result = await cli(...backupArgs(f.data, f.backup))
  assert.notEqual(result.code, 0)
  assert.match(result.stderr, /hard-link|linked/i)
})

test('backup refuses an output nested in its source directory', async t => {
  const f = await fixture(); t.after(() => rm(f.root, { recursive: true, force: true }))
  const result = await cli(...backupArgs(f.data, join(f.data, 'backups', 'one')))
  assert.notEqual(result.code, 0)
  assert.match(result.stderr, /overlap|inside|source/i)
})

test('backup rejects a corrupt SQLite database and publishes no partial snapshot', async t => {
  const f = await fixture(); t.after(() => rm(f.root, { recursive: true, force: true }))
  await writeFile(join(f.data, 'broken.sqlite'), 'not a SQLite database')
  const result = await cli(...backupArgs(f.data, f.backup))
  assert.notEqual(result.code, 0)
  assert.match(result.stderr, /sqlite|database|integrity/i)
  await assert.rejects(readFile(join(f.backup, 'manifest.json')))
})

test('restore refuses a target that already contains data', async t => {
  const f = await fixture(); t.after(() => rm(f.root, { recursive: true, force: true }))
  assert.equal((await cli(...backupArgs(f.data, f.backup))).code, 0)
  await mkdir(f.restored)
  await writeFile(join(f.restored, 'existing.txt'), 'keep me')
  const result = await cli('restore', '--backup', f.backup, '--target', f.restored)
  assert.notEqual(result.code, 0)
  assert.match(result.stderr, /exist|empty|target/i)
  assert.equal(await readFile(join(f.restored, 'existing.txt'), 'utf8'), 'keep me')
})

test('restore refuses a target overlapping the backup directory', async t => {
  const f = await fixture(); t.after(() => rm(f.root, { recursive: true, force: true }))
  assert.equal((await cli(...backupArgs(f.data, f.backup))).code, 0)
  const result = await cli('restore', '--backup', f.backup, '--target', join(f.backup, 'restored'))
  assert.notEqual(result.code, 0)
  assert.match(result.stderr, /overlap|inside|backup/i)
})
