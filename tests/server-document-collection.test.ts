import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Repository } from '../src/server/repository.ts'
import { HttpError } from '../src/server/errors.ts'
import * as documents from '../src/server/documents.ts'
import type { DocumentSnapshot } from '../src/shared/documents.ts'
import type { Turn } from '../src/shared/types.ts'

async function fixture() {
  const dataDir = await mkdtemp(join(tmpdir(), 'omnis-collection-'))
  await Promise.all([mkdir(join(dataDir, 'vault')), mkdir(join(dataDir, 'trash'))])
  const database = join(dataDir, 'state.sqlite')
  const repository = new Repository(database)
  const workspace = repository.createWorkspace('Weekly reports', dataDir, false)
  const session = repository.createSession(workspace.id, 'Writing session', 'local')
  const turn = repository.enqueue(session.id, '帮我写一份周报', 'local', 'user-request')
  repository.claimNext()
  const completed = repository.finish(turn.id, 'completed', '# 本周周报\n\n进度：完成统计。\n风险：数据待核对。\n下周计划：验证发布。')
  const message = repository.messages(session.id).at(-1)!
  let closed = false
  const closeDatabase = () => { if (!closed) { repository.close(); closed = true } }
  return { dataDir, database, repository, workspace, session, completed, message, closeDatabase, close: async () => { closeDatabase(); await rm(dataDir, { recursive: true, force: true }) } }
}

const collect = (repository: Repository, dataDir: string, turn: Turn & { delivery?: 'answer' | 'document' }) => {
  assert.equal(typeof documents.collectCompletedTurn, 'function', 'completed writing has an automatic collection hook')
  return documents.collectCompletedTurn(repository, dataDir, turn)
}
const fromMessage = async (repository: Repository, dataDir: string, messageId: string, requestId?: string) => {
  const response = await documents.handleDocumentRoute(repository, dataDir, { method: 'POST', path: '/api/documents/from-message', body: { messageId, ...(requestId ? { requestId } : {}) } })
  assert.equal(response?.status, 201)
  return response!.body as DocumentSnapshot
}

test('completed writing is collected with exact delivered text and immutable source provenance', async () => {
  const f = await fixture()
  try {
    const saved = await collect(f.repository, f.dataDir, { ...f.completed, delivery: 'document' })
    assert.equal(saved?.document.title, '本周周报')
    assert.equal(saved?.content, f.message.content)
    assert.equal(saved?.asset.sourceMessageId, f.message.id)
    assert.equal(saved?.asset.sessionId, f.session.id)
    assert.equal(saved?.asset.workspaceId, f.workspace.id)
    assert.equal(saved?.provenance?.messageId, f.message.id)
    assert.equal(await readFile(saved!.asset.path, 'utf8'), f.message.content)
  } finally { await f.close() }
})

test('a headingless delivery uses this request and its reference pins the delivered asset version', async () => {
  const f = await fixture()
  try {
    const turn = f.repository.enqueue(f.session.id, '请帮我写一份项目周报，分三行。\n资料在这里', 'local', 'second')
    f.repository.claimNext()
    const done = f.repository.finish(turn.id, 'completed', '进度：完成统计。\n风险：无。\n下周计划：验证发布。')
    const saved = await collect(f.repository, f.dataDir, { ...done, delivery: 'document' })
    assert.equal(saved?.document.title, '项目周报')
    const ref = (await documents.handleDocumentRoute(f.repository, f.dataDir, { method: 'GET', path: '/api/assets/' + saved!.asset.id + '/reference' }))!.body as { assetId: string; assetVersion: number }
    assert.equal(ref.assetId, saved!.asset.id)
    assert.equal(ref.assetVersion, saved!.asset.version)
  } finally { await f.close() }
})

test('automatic collection skips normal answers, failed turns, empty text and missing-material questions', async () => {
  const f = await fixture()
  try {
    assert.equal(await collect(f.repository, f.dataDir, f.completed), null)
    assert.equal(await collect(f.repository, f.dataDir, { ...f.completed, delivery: 'answer' }), null)
    for (const [name, status, content] of [
      ['failed', 'failed', '# Partial output'],
      ['empty', 'completed', ''],
      ['question', 'completed', '请提供本周的工作记录或资料位置，我才能据此撰写周报。'],
    ] as const) {
      const turn = f.repository.enqueue(f.session.id, '写周报', 'local', name)
      f.repository.claimNext()
      const finished = f.repository.finish(turn.id, status, content)
      assert.equal(await collect(f.repository, f.dataDir, { ...finished, delivery: 'document' }), null, name)
    }
    assert.equal(f.repository.assets(f.workspace.id).length, 0)
    assert.deepEqual(await readdir(join(f.dataDir, 'vault')), [])
  } finally { await f.close() }
})

test('automatic and manual preservation converge under concurrent retries and independent click IDs', async () => {
  const f = await fixture()
  try {
    const [automatic, manual, again] = await Promise.all([
      collect(f.repository, f.dataDir, { ...f.completed, delivery: 'document' }),
      fromMessage(f.repository, f.dataDir, f.message.id, 'first-click'),
      fromMessage(f.repository, f.dataDir, f.message.id, 'another-click'),
    ])
    assert.equal(manual.asset.id, automatic?.asset.id)
    assert.equal(again.asset.id, manual.asset.id)
    assert.equal(f.repository.documents(f.workspace.id).length, 1)
    assert.equal(f.repository.assets(f.workspace.id).length, 1)
    assert.equal((await readdir(join(f.dataDir, 'vault'))).length, 1)
    const lookup = (await documents.handleDocumentRoute(f.repository, f.dataDir, { method: 'GET', path: `/api/documents/from-message/${f.message.id}` }))!.body as DocumentSnapshot
    assert.equal(lookup.asset.id, manual.asset.id)
  } finally { await f.close() }
})

test('one click can preserve a normal answer while user, failed and foreign sources are rejected', async () => {
  const f = await fixture()
  try {
    const saved = await fromMessage(f.repository, f.dataDir, f.message.id)
    assert.equal(saved.content, f.message.content)
    const user = f.repository.messages(f.session.id)[0]!
    await assert.rejects(fromMessage(f.repository, f.dataDir, user.id), (error: unknown) => error instanceof HttpError && error.status === 400)
    const failed = f.repository.enqueue(f.session.id, 'failed attempt', 'local', 'failed-source')
    f.repository.claimNext(); f.repository.finish(failed.id, 'failed', 'An incomplete reply')
    const failedMessage = f.repository.messages(f.session.id).at(-1)!
    await assert.rejects(fromMessage(f.repository, f.dataDir, failedMessage.id), (error: unknown) => error instanceof HttpError && error.status === 400)
    await assert.rejects(documents.handleDocumentRoute(f.repository, f.dataDir, { method: 'POST', path: '/api/documents/from-message', body: { messageId: f.message.id, workspaceId: 'foreign-workspace', content: 'changed' } }), (error: unknown) => error instanceof HttpError && error.status === 400)
  } finally { await f.close() }
})

test('reopening and retrying a collected reply preserves its original version after later edits and restart', async () => {
  const f = await fixture()
  let reopened: Repository | undefined
  try {
    const original = await fromMessage(f.repository, f.dataDir, f.message.id)
    const edited = (await documents.handleDocumentRoute(f.repository, f.dataDir, { method: 'PUT', path: `/api/documents/${original.document.id}`, body: { sessionId: f.session.id, requestId: 'edit-2', baseVersion: 1, title: '本周周报（复核）', content: '# 已复核\n\n进度更新。' } }))!.body as DocumentSnapshot
    assert.equal(edited.asset.previousVersionId, original.asset.id)
    assert.equal(edited.asset.sourceMessageId, f.message.id)
    f.closeDatabase()
    reopened = new Repository(f.database)
    const replay = await fromMessage(reopened, f.dataDir, f.message.id, 'after-restart')
    assert.equal(replay.asset.id, original.asset.id)
    assert.equal(replay.document.currentVersion, 1)
    assert.equal(replay.content, f.message.content)
    assert.equal(reopened.document(original.document.id).currentVersion, 2)
    assert.equal(reopened.assets(f.workspace.id).length, 2)
  } finally { reopened?.close(); await f.close() }
})

test('a trashed original reply is not silently recreated or redirected to a newer edit', async () => {
  const f = await fixture()
  try {
    const original = await fromMessage(f.repository, f.dataDir, f.message.id)
    f.repository.saveAsset({ ...original.asset, status: 'trashed' })
    await assert.rejects(fromMessage(f.repository, f.dataDir, f.message.id), (error: unknown) => error instanceof HttpError && error.status === 410)
    await assert.rejects(collect(f.repository, f.dataDir, { ...f.completed, delivery: 'document' }), (error: unknown) => error instanceof HttpError && error.status === 410)
    assert.equal(f.repository.assets(f.workspace.id).length, 1)
  } finally { await f.close() }
})

test('explicit authored document saves retain their request identity when source text or title is changed', async () => {
  const f = await fixture()
  try {
    const body = { workspaceId: f.workspace.id, sessionId: f.session.id, sourceMessageId: f.message.id, requestId: 'authored-save', title: 'My authored title', content: f.message.content }
    const first = (await documents.handleDocumentRoute(f.repository, f.dataDir, { method: 'POST', path: '/api/documents', body }))!.body as DocumentSnapshot
    assert.equal(first.document.title, 'My authored title')
    await assert.rejects(documents.handleDocumentRoute(f.repository, f.dataDir, { method: 'POST', path: '/api/documents', body: { ...body, title: 'Different title' } }), (error: unknown) => error instanceof HttpError && error.status === 409)
    assert.equal(f.repository.documents(f.workspace.id).length, 1)
  } finally { await f.close() }
})

test('a collected document rejects altered bytes rather than silently changing the referenced version', async () => {
  const f = await fixture()
  try {
    const saved = await fromMessage(f.repository, f.dataDir, f.message.id)
    await writeFile(saved.asset.path, saved.content.replace('本周', '下周'))
    await assert.rejects(fromMessage(f.repository, f.dataDir, f.message.id), (e: unknown) => e instanceof HttpError && e.status === 409)
    await assert.rejects(documents.handleDocumentRoute(f.repository, f.dataDir, { method: 'GET', path: `/api/assets/${saved.asset.id}/reference` }), (e: unknown) => e instanceof HttpError && e.status === 409)
  } finally { await f.close() }
})
