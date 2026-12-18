import assert from 'node:assert/strict'
import test from 'node:test'
import { documentDrafts, officeExportName, type EditableDocumentDraft } from '../src/ui/documents.ts'
import * as documents from '../src/ui/documents.ts'
import type { DocumentSnapshot } from '../src/shared/documents.ts'

test('drafts survive tool unmounts, keep sessions distinct, and retain exact uncertain saves', () => {
  const store = documentDrafts()
  const key = store.key('workspace', 'one', 'source:message')
  const request = { method: 'POST' as const, path: '/documents', body: { requestId: 'save-request', content: 'Exact draft at send' } }
  const draft: EditableDocumentDraft = { title: 'A', content: 'Text', baselineTitle: '', baselineContent: '', snapshot: null, versions: [], baseVersion: 0, conflict: false, pending: request }
  store.set(key, draft)
  assert.equal(store.dirty('workspace', 'one'), true)
  assert.equal(store.dirty('workspace', 'two'), false)
  draft.pending!.body.content = 'Changed local input'
  assert.equal(store.get(key)!.pending!.body.content, 'Exact draft at send')
  assert.equal(documentDrafts().get(key)!.content, 'Text')
  store.move(key, store.key('workspace', 'one', 'doc:saved'))
  assert.equal(store.get(key), undefined)
  assert.equal(store.get(store.key('workspace', 'one', 'doc:saved'))!.title, 'A')
})

test('Office download names use a plain safe filename and the selected format', () => {
  assert.equal(officeExportName('../Q4: Notes.md', 'docx'), '.._Q4_ Notes.docx')
  assert.equal(officeExportName('  ', 'pptx'), 'document.pptx')
})

test('one-click preservation adopts an unchanged source draft and keeps a different unsaved edit', async t => {
  const store = documentDrafts()
  const snapshot: DocumentSnapshot = { document: { id: 'one-click-doc', workspaceId: 'one-click-workspace', title: 'Report', currentVersion: 1, currentAssetId: 'one-click-asset', createdAt: '2026-12-17T00:00:00Z', updatedAt: '2026-12-17T00:00:00Z' }, asset: { id: 'one-click-asset', workspaceId: 'one-click-workspace', sessionId: 'one-click-session', sourceMessageId: 'one-click-message', documentId: 'one-click-doc', version: 1, name: 'Report.md', path: '/managed/report.md', kind: 'artifact', status: 'available', sizeBytes: 13, createdAt: '2026-12-17T00:00:00Z' }, content: 'Exact reply' }
  const key = store.key('one-click-workspace', 'one-click-session', 'source:one-click-message')
  const initial: EditableDocumentDraft = { title: 'Original session', content: 'Exact reply', baselineTitle: '', baselineContent: '', snapshot: null, versions: [], baseVersion: 0, conflict: false, pending: null, sourceOriginal: { title: 'Original session', content: 'Exact reply' } }
  store.set(key, initial)
  t.mock.method(globalThis, 'fetch', async (path: string, init?: RequestInit) => {
    assert.equal(path, '/api/documents/from-message')
    assert.equal(init?.method, 'POST')
    assert.deepEqual(JSON.parse(String(init?.body)), { messageId: 'one-click-message' })
    return Response.json(snapshot)
  })
  assert.equal(typeof documents.saveReplyAsDocument, 'function', 'one click saves the original reply before opening its editor')
  const saved = await documents.saveReplyAsDocument('one-click-message')
  assert.equal(saved.asset.id, 'one-click-asset')
  assert.equal(store.dirty('one-click-workspace', 'one-click-session'), false)
  assert.equal(store.get(key)?.snapshot?.asset.id, 'one-click-asset')

  const edited = { ...initial, content: 'My unsubmitted changes' }
  store.set(key, edited)
  await documents.saveReplyAsDocument('one-click-message')
  assert.equal(store.get(key)?.content, 'My unsubmitted changes')
  assert.equal(store.dirty('one-click-workspace', 'one-click-session'), true)
})

test('an untouched reply draft cannot overwrite an existing edited document during one-click preservation', () => {
  const store = documentDrafts(), workspaceId = 'overlap-workspace', sessionId = 'overlap-session'
  const snapshot: DocumentSnapshot = { document: { id: 'overlap-doc', workspaceId, title: 'Report', currentVersion: 1, currentAssetId: 'overlap-asset', createdAt: '', updatedAt: '' }, asset: { id: 'overlap-asset', workspaceId, sessionId, sourceMessageId: 'overlap-source', documentId: 'overlap-doc', version: 1, name: 'Report.md', path: '/managed/report.md', kind: 'artifact', status: 'available', sizeBytes: 5, createdAt: '' }, content: 'Reply' }
  const documentKey = store.key(workspaceId, sessionId, 'doc:overlap-doc'), sourceKey = store.key(workspaceId, sessionId, 'source:overlap-source')
  store.set(documentKey, { ...documents.savedDocumentDraft(snapshot), content: 'My important local edit' })
  store.set(sourceKey, { title: 'Report', content: 'Reply', baselineTitle: '', baselineContent: '', snapshot: null, versions: [], baseVersion: 0, conflict: false, pending: null, sourceOriginal: { title: 'Report', content: 'Reply' } })
  documents.rememberSavedDocument(snapshot)
  assert.equal(store.get(documentKey)?.content, 'My important local edit')
  assert.equal(store.dirty(workspaceId, sessionId), true)
})
