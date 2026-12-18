import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Message, Session, Turn } from '../src/shared/types.js'
import { HttpError } from '../src/server/errors.js'
import { Repository } from '../src/server/repository.js'

async function withRepository(run: (db: Repository, session: Session, messages: Message[]) => void | Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-history-'))
  const messages: Message[] = []
  const db = new Repository(join(dir, 'state.sqlite'), (type, payload) => {
    if (type === 'message.created') messages.push(payload as Message)
  })
  try {
    const workspace = db.createWorkspace('Disposable history', dir, false)
    const session = db.createSession(workspace.id, 'History', 'local')
    await run(db, session, messages)
  } finally { db.close(); await rm(dir, { recursive: true, force: true }) }
}

function appendCancelled(db: Repository, sessionId: string, count: number): Turn[] {
  const turns: Turn[] = []
  for (let i = 0; i < count; i++) {
    const turn = db.enqueue(sessionId, `message-${i}`, 'local', `${sessionId}-cancelled-${i}`)
    turns.push(db.cancel(turn.id))
  }
  return turns
}

const contentRange = (start: number, count: number) => Array.from({ length: count }, (_, i) => `message-${start + i}`)
const hasStatus = (status: number) => (error: unknown) => error instanceof HttpError && error.status === status

test('history and detail keep bounded latest windows in insertion order even when all timestamps match', async t => {
  t.mock.method(Date.prototype, 'toISOString', () => '2026-12-10T00:00:00.000Z')
  await withRepository((db, session, messages) => {
    appendCancelled(db, session.id, 250)
    assert.equal(typeof db.sessionHistory, 'function', 'bounded history paging must be available')
    const latest = db.sessionHistory(session.id)
    assert.deepEqual(latest.messages.map(message => message.content), contentRange(150, 100))
    assert.equal(new Set(latest.messages.map(message => message.createdAt)).size, 1)
    assert.deepEqual(latest.page, { oldestId: messages[150]!.id, newestId: messages[249]!.id, hasOlder: true, hasNewer: false })
    const detail = db.detail(session.id)
    assert.deepEqual(detail.messages.map(message => message.content), contentRange(50, 200))
    assert.equal(detail.turns.length, 200)
    assert.deepEqual(detail.history, { oldestId: messages[50]!.id, newestId: messages[249]!.id, hasOlder: true, hasNewer: false })
  })
})

test('exclusive before and after pages traverse the complete history without gaps or duplicate messages', async () => {
  await withRepository((db, session, messages) => {
    appendCancelled(db, session.id, 250)
    const older = db.sessionHistory(session.id, { before: messages[150]!.id, limit: 60 })
    assert.deepEqual(older.messages.map(message => message.content), contentRange(90, 60))
    assert.deepEqual(older.page, { oldestId: messages[90]!.id, newestId: messages[149]!.id, hasOlder: true, hasNewer: true })
    const newer = db.sessionHistory(session.id, { after: messages[149]!.id, limit: 60 })
    assert.deepEqual(newer.messages.map(message => message.content), contentRange(150, 60))
    assert.deepEqual(newer.page, { oldestId: messages[150]!.id, newestId: messages[209]!.id, hasOlder: true, hasNewer: true })

    let page = db.sessionHistory(session.id)
    let all = page.messages
    while (page.page.hasOlder) {
      page = db.sessionHistory(session.id, { before: page.page.oldestId! })
      all = [...page.messages, ...all]
    }
    assert.deepEqual(all.map(message => message.content), contentRange(0, 250))
    assert.equal(new Set(all.map(message => message.id)).size, 250)
    assert.equal(page.page.hasNewer, true)
    assert.equal(page.page.oldestId, messages[0]!.id)

    const final = db.sessionHistory(session.id, { after: messages[209]!.id, limit: 200 })
    assert.deepEqual(final.messages.map(message => message.content), contentRange(210, 40))
    assert.equal(final.page.hasOlder, true)
    assert.equal(final.page.hasNewer, false)
    assert.deepEqual(db.sessionHistory(session.id, { before: messages[0]!.id }).page,
      { oldestId: null, newestId: null, hasOlder: false, hasNewer: true })
    assert.deepEqual(db.sessionHistory(session.id, { after: messages[249]!.id }).page,
      { oldestId: null, newestId: null, hasOlder: true, hasNewer: false })
  })
})

test('an old memory source opens a bounded anchor page with its referenced turns and usable surrounding context', async () => {
  await withRepository((db, session, messages) => {
    const turns = appendCancelled(db, session.id, 250)
    const memory = db.createMemory(session.id, 'Old source', 'A retained source link', messages[17]!.id)
    assert.equal(db.detail(session.id).messages.some(message => message.id === memory.sourceMessageId), false)
    const anchored = db.sessionHistory(session.id, { anchor: memory.sourceMessageId!, limit: 7 })
    assert.deepEqual(anchored.messages.map(message => message.content), contentRange(14, 7))
    assert.deepEqual(anchored.turns.map(turn => turn.id), turns.slice(14, 21).map(turn => turn.id))
    assert.deepEqual(anchored.page, { oldestId: messages[14]!.id, newestId: messages[20]!.id, hasOlder: true, hasNewer: true })
    assert.deepEqual(db.sessionHistory(session.id, { anchor: memory.sourceMessageId!, limit: 1 }).messages.map(message => message.id), [memory.sourceMessageId])

    const first = db.sessionHistory(session.id, { anchor: messages[0]!.id, limit: 7 })
    assert.deepEqual(first.messages.map(message => message.content), contentRange(0, 7))
    assert.equal(first.page.hasOlder, false)
    assert.equal(first.page.hasNewer, true)
    const last = db.sessionHistory(session.id, { anchor: messages[249]!.id, limit: 7 })
    assert.deepEqual(last.messages.map(message => message.content), contentRange(243, 7))
    assert.equal(last.page.hasOlder, true)
    assert.equal(last.page.hasNewer, false)
    const defaultAnchor = db.sessionHistory(session.id, { anchor: memory.sourceMessageId! })
    assert.equal(defaultAnchor.messages.length, 100)
    assert.ok(defaultAnchor.messages.some(message => message.id === memory.sourceMessageId))
  })
})

test('global sequence gaps from other sessions never enter a page or distort its boundaries', async () => {
  await withRepository((db, session, messages) => {
    const other = db.createSession(session.workspaceId, 'Other history', 'local')
    for (let i = 0; i < 8; i++) {
      db.cancel(db.enqueue(other.id, `foreign-${i}`, 'local', `foreign-${i}`).id)
      db.cancel(db.enqueue(session.id, `owned-${i}`, 'local', `owned-${i}`).id)
    }
    const owned = messages.filter(message => message.sessionId === session.id)
    const page = db.sessionHistory(session.id, { after: owned[1]!.id, limit: 3 })
    assert.deepEqual(page.messages.map(message => message.content), ['owned-2', 'owned-3', 'owned-4'])
    assert.deepEqual(page.page, { oldestId: owned[2]!.id, newestId: owned[4]!.id, hasOlder: true, hasNewer: true })
    assert.ok(page.turns.every(turn => turn.sessionId === session.id))
  })
})

test('history rejects invalid limits and ambiguous, missing, or foreign message cursors', async () => {
  await withRepository((db, session, messages) => {
    appendCancelled(db, session.id, 2)
    const ownId = messages[0]!.id
    const other = db.createSession(session.workspaceId, 'Foreign cursor', 'local')
    appendCancelled(db, other.id, 1)
    const foreignId = messages.at(-1)!.id
    for (const cursor of ['before', 'after', 'anchor'] as const) {
      for (const value of ['not-a-message', foreignId, '', '   ', null, 42]) {
        assert.throws(() => db.sessionHistory(session.id, { [cursor]: value } as never), hasStatus(400))
      }
    }
    for (const limit of [0, -1, 201, 1.5, NaN, Infinity, '2', null]) {
      assert.throws(() => db.sessionHistory(session.id, { limit } as never), hasStatus(400))
    }
    for (const cursors of [{ before: ownId, after: ownId }, { before: ownId, anchor: ownId }, { after: ownId, anchor: ownId }]) {
      assert.throws(() => db.sessionHistory(session.id, cursors), hasStatus(400))
    }
    assert.throws(() => db.sessionHistory('missing-session'), hasStatus(404))
    assert.equal(db.sessionHistory(session.id, { limit: 200 }).messages.length, 2)
    assert.equal(db.sessionHistory(session.id, { limit: 1 }).messages[0]!.id, messages[1]!.id)
  })
})

test('an empty session has explicit empty history boundaries', async () => {
  await withRepository((db, session) => {
    const page = { oldestId: null, newestId: null, hasOlder: false, hasNewer: false }
    assert.deepEqual(db.sessionHistory(session.id), { messages: [], turns: [], page })
    assert.deepEqual(db.detail(session.id), { session, messages: [], turns: [], history: page })
  })
})

test('detail loads referenced, recent and live turns once for its message page', async () => {
  await withRepository((db, session) => {
    const turns = appendCancelled(db, session.id, 4)
    const internals = db as unknown as {
      historyTurns: (id: string, referencedIds: string[], includeRecent?: boolean) => Turn[]
    }
    const loadTurns = internals.historyTurns.bind(db)
    const recentFlags: boolean[] = []
    internals.historyTurns = (id, referencedIds, includeRecent) => {
      recentFlags.push(Boolean(includeRecent))
      return loadTurns(id, referencedIds, includeRecent)
    }

    const detail = db.detail(session.id)
    assert.deepEqual(recentFlags, [true])
    assert.deepEqual(detail.turns.map(turn => turn.id), turns.map(turn => turn.id))
  })
})

test('detail and history pages retain every old running or queued control exactly once', async () => {
  await withRepository((db, session, messages) => {
    const running = db.enqueue(session.id, 'Old running work', 'local', 'old-running')
    assert.equal(db.claimNext()?.id, running.id)
    const queued = db.enqueue(session.id, 'Old queued work', 'local', 'old-queued')
    const queuedAgain = db.enqueue(session.id, 'Another old queued task', 'local', 'old-queued-again')
    const cancelled = appendCancelled(db, session.id, 220)
    const other = db.createSession(session.workspaceId, 'Foreign live turn', 'local')
    db.enqueue(other.id, 'Foreign queued work', 'local', 'foreign-queued')
    const controls = [running.id, queued.id, queuedAgain.id]
    const detail = db.detail(session.id)
    assert.equal(detail.messages.length, 200)
    assert.deepEqual(detail.turns.map(turn => turn.id), [...controls, ...cancelled.slice(-200).map(turn => turn.id)])
    const latest = db.sessionHistory(session.id)
    assert.deepEqual(latest.turns.map(turn => turn.id), [...controls, ...cancelled.slice(-100).map(turn => turn.id)])
    assert.equal(latest.turns.find(turn => turn.id === running.id)?.status, 'running')
    assert.equal(latest.turns.filter(turn => turn.status === 'queued').length, 2)
    const anchored = db.sessionHistory(session.id, { anchor: messages[0]!.id, limit: 2 })
    assert.deepEqual(anchored.turns.map(turn => turn.id), controls)
    for (const turns of [detail.turns, latest.turns, anchored.turns]) {
      assert.equal(new Set(turns.map(turn => turn.id)).size, turns.length)
      assert.ok(turns.every(turn => turn.sessionId === session.id))
    }
    assert.equal(db.claimNext()?.sessionId, other.id, 'reading history must preserve the existing session execution lock')
  })
})

test('the actual old blocking interrupted turn remains retryable without reviving a resolved interruption', async () => {
  await withRepository((db, session, messages) => {
    const resolved = db.enqueue(session.id, 'Resolved interruption', 'local', 'resolved-root')
    db.claimNext(); db.interruptRunning('first restart')
    const completedRetry = db.retry(resolved.id, 'resolved-retry')
    assert.equal(db.claimNext()?.id, completedRetry.id)
    db.finish(completedRetry.id, 'completed', 'Resolved earlier interruption')
    const blocking = db.enqueue(session.id, 'Actual blocking work', 'local', 'actual-blocking')
    assert.equal(db.claimNext()?.id, blocking.id)
    db.interruptRunning('second restart')
    const queued = db.enqueue(session.id, 'Wait for real retry', 'local', 'blocked-followup')
    const cancelled = appendCancelled(db, session.id, 220)
    const detail = db.detail(session.id)
    assert.deepEqual(detail.turns.map(turn => turn.id), [blocking.id, queued.id, ...cancelled.slice(-200).map(turn => turn.id)])
    const page = db.sessionHistory(session.id)
    assert.deepEqual(page.turns.map(turn => turn.id), [blocking.id, queued.id, ...cancelled.slice(-100).map(turn => turn.id)])
    assert.equal(page.turns.find(turn => turn.id === blocking.id)?.status, 'interrupted')
    assert.equal(page.turns.some(turn => turn.id === resolved.id), false)
    const oldSource = db.sessionHistory(session.id, { anchor: messages[0]!.id, limit: 1 })
    assert.deepEqual(oldSource.turns.map(turn => turn.id), [resolved.id, blocking.id, queued.id])
    assert.equal(db.claimNext(), null)
    db.retry(resolved.id, 'retry-unrelated-old-interruption')
    assert.equal(db.claimNext(), null, 'an unrelated retry cannot release the actual blocked session')
    const retry = db.retry(page.turns.find(turn => turn.id === blocking.id)!.id, 'retry-actual-blocker')
    assert.equal(db.claimNext()?.id, retry.id)
    db.finish(retry.id, 'completed', 'Recovered actual interruption')
    assert.equal(db.claimNext()?.id, queued.id)
    const recovered = db.sessionHistory(session.id)
    assert.equal(recovered.turns.some(turn => turn.id === blocking.id), false, 'the old blocker is no longer a live recovery control')
  })
})
