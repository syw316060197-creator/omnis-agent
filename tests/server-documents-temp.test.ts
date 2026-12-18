import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Repository } from '../src/server/repository.ts'
import { HttpError } from '../src/server/errors.ts'
import { handleDocumentRoute } from '../src/server/documents.ts'

async function fixture() {
  const dataDir = await mkdtemp(join(tmpdir(), 'omnis-documents-'))
  await Promise.all([mkdir(join(dataDir, 'vault')), mkdir(join(dataDir, 'trash'))])
  const repository = new Repository(':memory:')
  const workspace = repository.createWorkspace('Docs', dataDir, false)
  const session = repository.createSession(workspace.id, 'Draft', 'local')
  const turn = repository.enqueue(session.id, 'Write a note', 'local', 'user-request')
  repository.claimNext()
  repository.finish(turn.id, 'completed', 'Original assistant response')
  const sourceMessage = repository.messages(session.id).at(-1)!
  return { dataDir, repository, workspace, session, sourceMessage, close: async () => { repository.close(); await rm(dataDir, { recursive: true, force: true }) } }
}

test('saved documents keep immutable versions, replay request IDs, and reject stale edits', async () => {
  const f = await fixture()
  try {
    const createBody = { workspaceId: f.workspace.id, sessionId: f.session.id, sourceMessageId: f.sourceMessage.id, requestId: 'save-1', title: 'Release notes', content: '# Release notes\n\nFirst draft.' }
    const created = (await handleDocumentRoute(f.repository, f.dataDir, { method: 'POST', path: '/api/documents', body: createBody }))!.body as any
    assert.equal(created.document.currentVersion, 1)
    assert.equal(created.asset.version, 1)
    assert.equal(created.asset.sourceMessageId, f.sourceMessage.id)
    assert.equal(created.content, '# Release notes\n\nFirst draft.')

    const repeated = (await handleDocumentRoute(f.repository, f.dataDir, { method: 'POST', path: '/api/documents', body: createBody }))!.body as any
    assert.equal(repeated.asset.id, created.asset.id)

    const saved = (await handleDocumentRoute(f.repository, f.dataDir, { method: 'PUT', path: `/api/documents/${created.document.id}`, body: { sessionId: f.session.id, baseVersion: 1, requestId: 'save-2', title: 'Release notes revised', content: '# Release notes\n\nSecond draft.' } }))!.body as any
    assert.equal(saved.document.currentVersion, 2)
    assert.equal(saved.asset.previousVersionId, created.asset.id)

    const replayOld = (await handleDocumentRoute(f.repository, f.dataDir, { method: 'POST', path: '/api/documents', body: createBody }))!.body as any
    assert.equal(replayOld.document.currentVersion, 1, 'an uncertain request replays its saved result, not a newer edit')
    assert.equal(replayOld.content, '# Release notes\n\nFirst draft.')

    await assert.rejects(handleDocumentRoute(f.repository, f.dataDir, { method: 'PUT', path: `/api/documents/${created.document.id}`, body: { sessionId: f.session.id, baseVersion: 1, requestId: 'stale-save', title: 'Conflicting notes', content: '# Conflict' } }), (error: unknown) => error instanceof HttpError && error.status === 409)
    const versions = (await handleDocumentRoute(f.repository, f.dataDir, { method: 'GET', path: `/api/documents/${created.document.id}/versions` }))!.body as any[]
    assert.deepEqual(versions.map(row => row.version), [2, 1])
    assert.equal(await readFile(saved.asset.path, 'utf8'), '# Release notes\n\nSecond draft.')
  } finally { await f.close() }
})

test('version restore preserves history, available references are bounded, and trash cannot be referenced', async () => {
  const f = await fixture()
  try {
    const original = (await handleDocumentRoute(f.repository, f.dataDir, { method: 'POST', path: '/api/documents', body: { workspaceId: f.workspace.id, sessionId: f.session.id, sourceMessageId: f.sourceMessage.id, requestId: 'r-create', title: 'Plan', content: 'One' } }))!.body as any
    const updated = (await handleDocumentRoute(f.repository, f.dataDir, { method: 'PUT', path: `/api/documents/${original.document.id}`, body: { sessionId: f.session.id, baseVersion: 1, requestId: 'r-update', title: 'Plan', content: 'Two' } }))!.body as any
    const restored = (await handleDocumentRoute(f.repository, f.dataDir, { method: 'POST', path: `/api/documents/${original.document.id}/restore`, body: { sessionId: f.session.id, baseVersion: 2, requestId: 'r-restore', versionId: original.asset.id } }))!.body as any
    assert.equal(restored.asset.version, 3)
    assert.equal(restored.asset.previousVersionId, updated.asset.id)
    assert.equal(restored.asset.sourceMessageId, f.sourceMessage.id)
    assert.equal(restored.content, 'One')
    const reference = (await handleDocumentRoute(f.repository, f.dataDir, { method: 'GET', path: `/api/assets/${restored.asset.id}/reference` }))!.body as any
    assert.equal(reference.content, 'One')
    f.repository.saveAsset({ ...restored.asset, status: 'trashed' })
    await assert.rejects(handleDocumentRoute(f.repository, f.dataDir, { method: 'GET', path: `/api/assets/${restored.asset.id}/reference` }), (error: unknown) => error instanceof HttpError && error.status === 410)
  } finally { await f.close() }
})

test('document creation rejects a source from another session and non-Markdown-sized content', async () => {
  const f = await fixture()
  try {
    const other = f.repository.createSession(f.workspace.id, 'Other', 'local')
    const body = { workspaceId: f.workspace.id, sessionId: other.id, sourceMessageId: f.sourceMessage.id, requestId: 'bad-source', title: 'Wrong source', content: '# Note' }
    await assert.rejects(handleDocumentRoute(f.repository, f.dataDir, { method: 'POST', path: '/api/documents', body }), (error: unknown) => error instanceof HttpError && error.status === 400)
    await assert.rejects(handleDocumentRoute(f.repository, f.dataDir, { method: 'POST', path: '/api/documents', body: { ...body, sessionId: f.session.id, sourceMessageId: undefined, requestId: 'too-large', content: 'x'.repeat(512 * 1024 + 1) } }), (error: unknown) => error instanceof HttpError && error.status === 413)
    await assert.rejects(handleDocumentRoute(f.repository, f.dataDir, { method: 'POST', path: '/api/documents', body: { ...body, sessionId: f.session.id, sourceMessageId: undefined, requestId: 'unpaired', content: '\ud800' } }), (error: unknown) => error instanceof HttpError && error.status === 415)
  } finally { await f.close() }
})

test('document metadata and version history survive repository restart and large assets cannot be referenced', async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'omnis-document-restart-'))
  await Promise.all([mkdir(join(dataDir, 'vault')), mkdir(join(dataDir, 'trash'))])
  const database = join(dataDir, 'state.sqlite')
  let repository = new Repository(database)
  try {
    const workspace = repository.createWorkspace('Restart', dataDir, false)
    const session = repository.createSession(workspace.id, 'Writing', 'local')
    const turn = repository.enqueue(session.id, 'Write', 'local', 'restart-user')
    repository.claimNext(); repository.finish(turn.id, 'completed', 'Source')
    const source = repository.messages(session.id).at(-1)!
    const created = (await handleDocumentRoute(repository, dataDir, { method: 'POST', path: '/api/documents', body: { workspaceId: workspace.id, sessionId: session.id, sourceMessageId: source.id, requestId: 'persist', title: 'Persistent', content: 'x'.repeat(65 * 1024) } }))!.body as any
    repository.close()
    repository = new Repository(database)
    const reopened = (await handleDocumentRoute(repository, dataDir, { method: 'GET', path: `/api/documents/${created.document.id}` }))!.body as any
    assert.equal(reopened.document.currentVersion, 1)
    assert.equal(reopened.asset.sourceMessageId, source.id)
    await assert.rejects(handleDocumentRoute(repository, dataDir, { method: 'GET', path: `/api/assets/${created.asset.id}/reference` }), (error: unknown) => error instanceof HttpError && error.status === 413)
  } finally { repository.close(); await rm(dataDir, { recursive: true, force: true }) }
})

test('a failed turn retries its original saved version and rejects a new retry after trashing it', async () => {
  const f = await fixture()
  try {
    const { repository, dataDir, session, workspace } = f
    const body = { workspaceId: workspace.id, sessionId: session.id, requestId: 'version', title: 'Notes', content: 'Original' }
    const { asset } = (await handleDocumentRoute(repository, dataDir, { method: 'POST', path: '/api/documents', body }))!.body as any
    const references = [{ assetId: asset.id, assetVersion: 1, name: asset.name }]
    const turn = repository.enqueue(session.id, 'Read original', 'local', 'first', 60, undefined, 'conversation', false, undefined, undefined, false, undefined, undefined, undefined, undefined, undefined, undefined, references)
    assert.equal(repository.claimNext()?.id, turn.id)
    repository.finish(turn.id, 'failed', 'test failure')
    const retry = repository.retry(turn.id, 'retry')
    assert.deepEqual(retry.assetReferences, references)
    assert.equal(retry.prompt, turn.prompt)
    repository.saveAsset({ ...asset, status: 'trashed' })
    assert.equal(repository.retry(turn.id, 'retry').id, retry.id)
    assert.throws(() => repository.retry(turn.id, 'other-retry'), /引用的成果版本/)
  } finally { await f.close() }
})
