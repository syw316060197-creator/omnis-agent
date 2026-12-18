import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { Repository } from '../src/server/repository.js'

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-archivist-repository-'))
  const repository = new Repository(join(dir, 'state.sqlite'))
  const workspace = repository.createWorkspace('Fixture', dir, false)
  const session = repository.createSession(workspace.id, 'Archive fixture', 'openai')
  return { dir, repository, workspace, session, async close() { repository.close(); await rm(dir, { recursive: true, force: true }) } }
}
function completed(repository: Repository, sessionId: string, prompt = 'Question', answer = 'Answer', usage?: Parameters<Repository['finish']>[3]) {
  const turn = repository.enqueue(sessionId, prompt, 'openai', randomUUID())
  assert.equal(repository.claimNext()?.id, turn.id)
  return repository.finish(turn.id, 'completed', answer, usage)
}

test('memory edits preserve the existing source and reject fields outside title/content', async () => {
  const f = await fixture()
  try {
    completed(f.repository, f.session.id)
    const source = f.repository.messages(f.session.id)[0]
    const memory = f.repository.createMemory(f.session.id, 'Original', 'Original content', source.id)
    assert.equal(typeof f.repository.updateMemory, 'function', 'memory editing must be a repository operation')
    const edited = f.repository.updateMemory(memory.id, { title: 'Edited', content: 'Changed by the user' })
    assert.equal(edited.id, memory.id)
    assert.equal(edited.sourceMessageId, source.id)
    assert.equal(edited.sessionId, f.session.id)
    assert.equal(edited.createdAt, memory.createdAt)
    assert.equal(edited.content, 'Changed by the user')
    assert.ok(edited.updatedAt)
    assert.throws(() => f.repository.updateMemory(memory.id, { sourceMessageId: 'forged' } as never), /unknown|title.*content/i)
    assert.throws(() => f.repository.updateMemory(memory.id, { content: '' }), /content/i)
    assert.throws(() => f.repository.updateMemory(memory.id, { content: 'x'.repeat(12001) }), /content/i)
    assert.throws(() => f.repository.updateMemory('missing', { title: 'Edited' }), /not found/i)
  } finally { await f.close() }
})

test('usage totals retain unknown components and known subtotals at turn/session/workspace scopes', async () => {
  const f = await fixture()
  try {
    const first = completed(f.repository, f.session.id, 'Known', 'Known result', { inputTokens: 11, outputTokens: 4, cachedTokens: 2, costUsd: 0.01 })
    completed(f.repository, f.session.id, 'Partial', 'Partial result', { inputTokens: 7, outputTokens: null, cachedTokens: null, costUsd: null })
    const other = f.repository.createSession(f.workspace.id, 'Other session', 'openai')
    completed(f.repository, other.id, 'Other', 'Other result', { inputTokens: 3, outputTokens: 6, cachedTokens: 0, costUsd: 0.02 })
    assert.equal(typeof f.repository.usageSummary, 'function', 'usage summary must use all persisted turns')
    const summary = f.repository.usageSummary(f.workspace.id, f.session.id, first.id)
    assert.deepEqual(summary.session, { inputTokens: 18, outputTokens: null, cachedTokens: null, costUsd: null, knownInputTokens: 18, knownOutputTokens: 4, unknownTurns: 1, turns: 2 })
    assert.deepEqual(summary.workspace, { inputTokens: 21, outputTokens: null, cachedTokens: null, costUsd: null, knownInputTokens: 21, knownOutputTokens: 10, unknownTurns: 1, turns: 3 })
    assert.deepEqual(summary.turn, { inputTokens: 11, outputTokens: 4, cachedTokens: 2, costUsd: 0.01, knownInputTokens: 11, knownOutputTokens: 4, unknownTurns: 0, turns: 1 })
    assert.throws(() => f.repository.usageSummary(f.workspace.id, other.id, first.id), /belong|session/i)
    const anotherWorkspace = f.repository.createWorkspace('Foreign', join(f.dir, 'foreign'), false)
    assert.throws(() => f.repository.usageSummary(anotherWorkspace.id, f.session.id), /belong|workspace/i)
    assert.equal(f.repository.usageSummary(anotherWorkspace.id).workspace.inputTokens, 0)
  } finally { await f.close() }
})

test('task kinds are persisted, compare for idempotency, and survive retry while legacy submissions remain valid', async () => {
  const f = await fixture()
  try {
    const turn = f.repository.enqueue(f.session.id, 'Task', 'openai', 'kind-request', 600, undefined, 'conversation')
    assert.equal(turn.taskKind, 'conversation')
    assert.equal(f.repository.enqueue(f.session.id, 'Task', 'openai', 'kind-request', 600, undefined, 'conversation').id, turn.id)
    assert.throws(() => f.repository.enqueue(f.session.id, 'Task', 'openai', 'kind-request', 600, undefined, 'coding'), /different/i)
    assert.throws(() => f.repository.enqueue(f.session.id, 'Task', 'openai', 'kind-request'), /different/i)
    f.repository.claimNext(); f.repository.finish(turn.id, 'failed', '', undefined, 'Fixture failure')
    const retry = f.repository.retry(turn.id, 'kind-retry')
    assert.equal(retry.taskKind, 'conversation')
    f.repository.cancel(retry.id)
    const legacy = f.repository.enqueue(f.session.id, 'Legacy', 'openai', 'legacy')
    assert.equal(legacy.taskKind, undefined)
    assert.equal(f.repository.enqueue(f.session.id, 'Legacy', 'openai', 'legacy').id, legacy.id)
    assert.throws(() => f.repository.enqueue(f.session.id, 'Invalid', 'openai', 'invalid', 600, undefined, 'bogus' as never), /taskKind/i)
  } finally { await f.close() }
})

test('archivist reads every completed message and excludes failed-turn content beyond the UI history window', async () => {
  const f = await fixture()
  try {
    for (let i = 0; i < 110; i++) completed(f.repository, f.session.id, `Question ${i}`, `Answer ${i}`)
    const failed = f.repository.enqueue(f.session.id, 'Excluded failed question', 'openai', randomUUID())
    f.repository.claimNext(); f.repository.finish(failed.id, 'failed', 'Excluded failed answer')
    assert.equal(typeof f.repository.archivistSource, 'function', 'archive source must read completed history independently of detail()')
    const source = f.repository.archivistSource(f.session.id)
    assert.equal(f.repository.detail(f.session.id).messages.length, 200)
    assert.equal(source.messages.length, 220)
    assert.equal(source.messages[0].content, 'Question 0')
    assert.equal(source.messages.at(-1)?.content, 'Answer 109')
    assert.equal(source.turnIds.length, 110)
    assert.equal(source.messages.some(message => message.content.includes('Excluded')), false)
    const next = f.repository.enqueue(f.session.id, 'New question', 'openai', randomUUID())
    assert.throws(() => f.repository.archivistSource(f.session.id), /queued|running|eligible/i)
    f.repository.cancel(next.id)
    assert.notEqual(f.repository.archivistSource(f.session.id).sourceSnapshot, source.sourceSnapshot, 'a newly arrived message invalidates the source even when its turn is cancelled')
  } finally { await f.close() }
})

test('archivist rejects oversized source and unresolved interrupted work without silently choosing a suffix', async () => {
  const f = await fixture()
  try {
    assert.equal(typeof f.repository.archivistSource, 'function')
    for (let i = 0; i < 5; i++) completed(f.repository, f.session.id, `Question ${i}`, '界'.repeat(40000))
    assert.throws(() => f.repository.archivistSource(f.session.id), /512.*KiB|source.*limit/i)
    const other = f.repository.createSession(f.workspace.id, 'Interrupted', 'openai')
    completed(f.repository, other.id)
    const interrupted = f.repository.enqueue(other.id, 'Interrupted', 'openai', randomUUID())
    f.repository.claimNext(); f.repository.interruptRunning('Fixture restart')
    assert.throws(() => f.repository.archivistSource(other.id), /interrupted/i)
    const retried = f.repository.retry(interrupted.id, randomUUID())
    f.repository.claimNext(); f.repository.finish(retried.id, 'completed', 'Explicit retry completed')
    assert.equal(f.repository.archivistSource(other.id).turnIds.length, 2)
  } finally { await f.close() }
})
