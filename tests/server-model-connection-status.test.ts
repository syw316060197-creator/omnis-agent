import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Repository } from '../src/server/repository.js'
import { readModelConnectionStatuses, recordConversationSuccess, recordModelTestSuccess } from '../src/server/model-connection-status.js'

const identity = { profileId: 'fixture-profile', baseUrl: 'https://api.example.test/v1', model: 'fixture-model', protocol: 'responses' as const }

test('connection evidence persists separate test and conversation successes while ignoring background work and older receipts', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'omnis-model-status-')), path = join(directory, 'state.sqlite')
  let repository = new Repository(path)
  try {
    recordModelTestSuccess(repository, identity, '2026-12-17T10:00:00.000Z')
    recordConversationSuccess(repository, { ...identity, purpose: 'conversation', completedAt: '2026-12-17T11:00:00.000Z' })
    recordConversationSuccess(repository, { ...identity, purpose: 'generation', completedAt: '2026-12-17T12:00:00.000Z' })
    recordConversationSuccess(repository, { ...identity, purpose: 'conversation', completedAt: '2026-12-17T09:00:00.000Z' })
    assert.deepEqual(readModelConnectionStatuses(repository), [{ ...identity, lastTestSuccessAt: '2026-12-17T10:00:00.000Z', lastConversationSuccessAt: '2026-12-17T11:00:00.000Z' }])
    repository.close(); repository = new Repository(path)
    assert.equal(readModelConnectionStatuses(repository)[0]?.lastConversationSuccessAt, '2026-12-17T11:00:00.000Z')
  } finally { repository.close(); await rm(directory, { recursive: true, force: true }) }
})

test('connection evidence keeps providers, models and protocols distinct and stores only the public identity', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'omnis-model-status-')), repository = new Repository(join(directory, 'state.sqlite'))
  try {
    recordConversationSuccess(repository, { ...identity, apiKey: 'dummy-never-store-key', content: 'private conversation', purpose: 'conversation', completedAt: '2026-12-17T11:00:00.000Z' } as any)
    recordModelTestSuccess(repository, { ...identity, baseUrl: identity.baseUrl + '/' }, '2026-12-17T12:00:00.000Z')
    recordModelTestSuccess(repository, { ...identity, model: 'other-model' }, '2026-12-17T12:01:00.000Z')
    recordModelTestSuccess(repository, { ...identity, protocol: 'chat-completions' }, '2026-12-17T12:02:00.000Z')
    recordModelTestSuccess(repository, { ...identity, baseUrl: 'https://other.example.test/v1' }, '2026-12-17T12:03:00.000Z')
    const stored = readModelConnectionStatuses(repository)
    assert.equal(stored.length, 4)
    assert.equal(stored.find(item => item.baseUrl === identity.baseUrl && item.model === identity.model && item.protocol === 'responses')?.lastTestSuccessAt, '2026-12-17T12:00:00.000Z')
    assert.doesNotMatch(JSON.stringify(repository.setting('modelConnectionStatus', {})), /dummy-never-store-key|apiKey|private conversation|content/)
    stored[0]!.model = 'mutated-client-copy'
    assert.doesNotMatch(JSON.stringify(readModelConnectionStatuses(repository)), /mutated-client-copy/)
  } finally { repository.close(); await rm(directory, { recursive: true, force: true }) }
})

test('damaged evidence and invalid or credential-bearing identities cannot be advertised as success', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'omnis-model-status-')), repository = new Repository(join(directory, 'state.sqlite'))
  try {
    repository.setSetting('modelConnectionStatus', [{ ...identity, lastTestSuccessAt: 'not-a-date', lastConversationSuccessAt: '2026-12-17T11:00:00.000Z', apiKey: 'dummy-stored-key' }, null, { profileId: 'bad' }])
    assert.deepEqual(readModelConnectionStatuses(repository), [{ ...identity, lastConversationSuccessAt: '2026-12-17T11:00:00.000Z' }])
    for (const baseUrl of ['https://user:password@example.test/v1', 'https://api.example.test/v1?key=secret', 'file:///private']) {
      recordModelTestSuccess(repository, { ...identity, baseUrl }, '2026-12-17T12:00:00.000Z')
    }
    recordModelTestSuccess(repository, identity, 'invalid-date')
    assert.equal(readModelConnectionStatuses(repository).length, 1)
    assert.equal(readModelConnectionStatuses(repository)[0]?.lastTestSuccessAt, undefined)
  } finally { repository.close(); await rm(directory, { recursive: true, force: true }) }
})
