import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Repository } from '../src/server/repository.ts'
import { HttpError } from '../src/server/errors.ts'
import { collectCompletedTurn, handleDocumentRoute } from '../src/server/documents.ts'
import * as files from '../src/server/collected-files.ts'

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'omnis-output-'))
  const dataDir = join(root, 'data'), workspaceDir = join(root, 'project')
  await Promise.all([mkdir(join(dataDir, 'vault'), { recursive: true }), mkdir(join(dataDir, 'trash'), { recursive: true }), mkdir(workspaceDir)])
  const database = join(dataDir, 'state.sqlite'), repository = new Repository(database)
  const workspace = repository.createWorkspace('Deliverables', workspaceDir, false)
  const session = repository.createSession(workspace.id, 'Outputs', 'local')
  const turn = repository.enqueue(session.id, 'Generate the report file', 'local', 'output-request')
  repository.claimNext()
  return { root, dataDir, workspaceDir, database, repository, workspace, session, turn, close: async () => { repository.close(); await rm(root, { recursive: true, force: true }) } }
}

test('only explicit output events become bounded immutable artifacts with their true session and message', async () => {
  const f = await fixture()
  try {
    const report = join(f.workspaceDir, 'report.csv')
    await writeFile(report, 'name,count\nA,3\n')
    await writeFile(join(f.workspaceDir, 'not-generated.txt'), 'preexisting')
    f.repository.recordOutputFile(f.turn.id, report)
    const completed = f.repository.finish(f.turn.id, 'completed', 'Created report.csv.')
    assert.equal(await collectCompletedTurn(f.repository, f.dataDir, completed), null)
    const assets = f.repository.assets(f.workspace.id)
    assert.equal(assets.length, 1)
    const asset = assets[0]!
    assert.equal(asset.name, 'report.csv')
    assert.equal(asset.workspaceId, f.workspace.id)
    assert.equal(asset.sessionId, f.session.id)
    assert.equal(asset.sourceMessageId, f.repository.messages(f.session.id).at(-1)!.id)
    assert.equal(asset.documentId, undefined)
    assert.equal(await readFile(asset.path, 'utf8'), 'name,count\nA,3\n')
    await writeFile(report, 'changed later')
    await Promise.all([collectCompletedTurn(f.repository, f.dataDir, completed), collectCompletedTurn(f.repository, f.dataDir, completed)])
    assert.equal(f.repository.assets(f.workspace.id).length, 1)
    assert.equal(await readFile(asset.path, 'utf8'), 'name,count\nA,3\n')
    const reference = await handleDocumentRoute(f.repository, f.dataDir, { method: 'GET', path: `/api/assets/${asset.id}/reference` })
    assert.equal((reference!.body as { content: string }).content, 'name,count\nA,3\n')
  } finally { await f.close() }
})

test('unknown, unsafe, hidden, unsupported, empty and failed or isolated partial outputs are not collected', async () => {
  const f = await fixture()
  try {
    await mkdir(join(f.workspaceDir, '.omnis-worktree'))
    await writeFile(join(f.workspaceDir, '.omnis-worktree', 'unmerged.md'), '# Not merged')
    await writeFile(join(f.root, 'outside.md'), '# Outside')
    await writeFile(join(f.workspaceDir, 'source.ts'), 'export const value = 1')
    await writeFile(join(f.workspaceDir, 'empty.txt'), '')
    await writeFile(join(f.workspaceDir, 'not-really-recorded.md'), '# Caller forged output')
    await writeFile(join(f.workspaceDir, 'too-large.txt'), Buffer.alloc(20 * 1024 * 1024 + 1, 65))
    for (const name of ['../outside.md', '.omnis-worktree/unmerged.md', 'source.ts', 'empty.txt', 'missing.pdf', 'too-large.txt']) f.repository.recordOutputFile(f.turn.id, name)
    const completed = f.repository.finish(f.turn.id, 'completed', 'No delivered file.')
    await collectCompletedTurn(f.repository, f.dataDir, { ...completed, outputFiles: ['not-really-recorded.md'] })
    assert.deepEqual(f.repository.assets(f.workspace.id), [])
    assert.deepEqual(await readdir(join(f.dataDir, 'vault')), [])
    for (const [status, outcome] of [['failed', undefined], ['completed', 'partial']] as const) {
      const turn = f.repository.enqueue(f.session.id, 'Generate a file', 'local', status + outcome)
      f.repository.claimNext()
      await writeFile(join(f.workspaceDir, 'partial.txt'), 'Not a completed delivery')
      f.repository.recordOutputFile(turn.id, 'partial.txt')
      const finished = f.repository.finish(turn.id, status, 'Partial')
      await collectCompletedTurn(f.repository, f.dataDir, { ...finished, ...(outcome ? { collaborationOutcome: outcome } : {}) })
    }
    assert.deepEqual(f.repository.assets(f.workspace.id), [])
  } finally { await f.close() }
})

test('collected files remain the original snapshot across restart and trash never creates a replacement', async () => {
  const f = await fixture()
  let restarted: Repository | undefined, closed = false
  try {
    await writeFile(join(f.workspaceDir, 'report.txt'), 'First delivered version')
    f.repository.recordOutputFile(f.turn.id, 'report.txt')
    const completed = f.repository.finish(f.turn.id, 'completed', 'Created report.txt')
    await collectCompletedTurn(f.repository, f.dataDir, completed)
    const asset = f.repository.assets(f.workspace.id)[0]!
    assert.ok(asset)
    f.repository.close(); closed = true
    restarted = new Repository(f.database)
    await writeFile(join(f.workspaceDir, 'report.txt'), 'Different later file')
    await collectCompletedTurn(restarted, f.dataDir, completed)
    assert.equal(restarted.assets(f.workspace.id).length, 1)
    assert.equal(await readFile(asset.path, 'utf8'), 'First delivered version')
    assert.equal(typeof files.moveManagedAsset, 'function')
    const trashed = await files.moveManagedAsset(restarted, f.dataDir, asset, 'trashed')
    await collectCompletedTurn(restarted, f.dataDir, completed)
    assert.equal(restarted.assets(f.workspace.id).length, 1)
    await assert.rejects(files.readManagedAsset(f.dataDir, trashed), (e: unknown) => e instanceof HttpError && e.status === 410)
    const restored = await files.moveManagedAsset(restarted, f.dataDir, trashed, 'available')
    assert.equal(restored.id, asset.id)
    assert.equal((await files.readManagedAsset(f.dataDir, restored)).bytes.toString(), 'First delivered version')
  } finally { restarted?.close(); if (closed) await rm(f.root, { recursive: true, force: true }); else await f.close() }
})

test('managed file reads reject replacement bytes and hostile metadata paths', async () => {
  const f = await fixture()
  try {
    await writeFile(join(f.workspaceDir, 'report.txt'), 'Original bytes')
    f.repository.recordOutputFile(f.turn.id, 'report.txt')
    const completed = f.repository.finish(f.turn.id, 'completed', 'Created report.txt')
    await collectCompletedTurn(f.repository, f.dataDir, completed)
    const asset = f.repository.assets(f.workspace.id)[0]!
    assert.ok(asset)
    assert.equal(typeof files.readManagedAsset, 'function')
    await assert.rejects(files.readManagedAsset(f.dataDir, { ...asset, path: join(f.workspaceDir, 'report.txt') }), (e: unknown) => e instanceof HttpError && e.status === 403)
    await writeFile(asset.path, 'Replaced bytes')
    await assert.rejects(files.readManagedAsset(f.dataDir, asset), (e: unknown) => e instanceof HttpError && e.status === 409)
    await assert.rejects(handleDocumentRoute(f.repository, f.dataDir, { method: 'GET', path: `/api/assets/${asset.id}/reference` }), (e: unknown) => e instanceof HttpError && e.status === 409)
  } finally { await f.close() }
})

test('output capture rejects symlinks even when they point back inside the workspace', async t => {
  const f = await fixture()
  try {
    await writeFile(join(f.workspaceDir, 'original.txt'), 'Not generated through this alias')
    try { await symlink(join(f.workspaceDir, 'original.txt'), join(f.workspaceDir, 'alias.txt'), 'file') }
    catch (e) { if ((e as NodeJS.ErrnoException).code === 'EPERM') { t.skip('Host does not allow test symlinks'); return } throw e }
    f.repository.recordOutputFile(f.turn.id, 'alias.txt')
    const completed = f.repository.finish(f.turn.id, 'completed', 'Alias only')
    await collectCompletedTurn(f.repository, f.dataDir, completed)
    assert.deepEqual(f.repository.assets(f.workspace.id), [])
  } finally { await f.close() }
})
