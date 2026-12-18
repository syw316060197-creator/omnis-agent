import test from 'node:test'
import assert from 'node:assert/strict'
import { createAttachmentManifest, SubmissionLedger } from '../src/ui/state.ts'
import { submitWithIdentity } from '../src/ui/submission.ts'

test('an uncertain submission binds the original criteria and file list across reloads', () => {
  const values = new Map<string, string>()
  const store = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value) }, removeItem: (key: string) => { values.delete(key) } }
  const ledger = new SubmissionLedger(store, () => 'original')
  const payload = { prompt: 'write', engineId: 'codex', completionCriteria: { text: 'summary', requiredFiles: ['result.md'] } }
  ledger.begin('a', payload)
  payload.completionCriteria.requiredFiles[0] = 'changed.md'
  assert.deepEqual(ledger.pending('a')?.completionCriteria?.requiredFiles, ['result.md'])
  const restored = new SubmissionLedger(store)
  assert.throws(() => restored.begin('a', payload), /尚未确认/)
  assert.deepEqual(restored.pending('a')?.completionCriteria, { text: 'summary', requiredFiles: ['result.md'] })
  assert.equal(restored.begin('a', restored.pending('a')!).clientRequestId, 'original')
})

test('an unresolved attachment submission cannot be sent again until its files are restored', async () => {
  const source = { name: 'notes.md', content: 'original source text' }
  const values = new Map<string, string>([['omnis.pending.v1', JSON.stringify([
    ['session-a', { prompt: 'Use the notes', engineId: 'local', clientRequestId: 'request-a', attachmentsRequired: true, attachmentManifest: createAttachmentManifest([source]) }],
  ])]])
  const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value) }, removeItem: (key: string) => { values.delete(key) } }
  const ledger = new SubmissionLedger(storage)
  let sends = 0

  await assert.rejects(submitWithIdentity(ledger, 'session-a', ledger.pending('session-a')!, async () => { sends++ }), /附件/)
  assert.equal(sends, 0)
  assert.equal(ledger.pending('session-a')?.clientRequestId, 'request-a')
})

test('a recovered submission keeps its document version without persisting the document text', () => {
  let stored = ''
  const storage = { getItem: () => stored, setItem: (_key: string, value: string) => { stored = value }, removeItem: () => { stored = '' } }
  const source = { name: 'notes.md', content: 'private notes', assetId: 'file-1', assetVersion: 1 }
  new SubmissionLedger(storage).begin('session', { engineId: 'local', prompt: 'summarize', attachments: [source] })
  assert.ok(!stored.includes(source.content))
  const ledger = new SubmissionLedger(storage)
  assert.equal(ledger.provideAttachments('session', [{ ...source, assetVersion: 2 }]), false)
  assert.equal(ledger.provideAttachments('session', [{ name: source.name, content: source.content }]), true)
  assert.deepEqual(ledger.pending('session')?.attachments, [source])
})
