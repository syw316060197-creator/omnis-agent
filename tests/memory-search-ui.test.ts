import test from 'node:test'
import assert from 'node:assert/strict'
import { useMemories } from '../src/ui/useMemories.ts'
import type { api } from '../src/ui/api.ts'
import type { Memory } from '../src/shared/types.ts'
import type { ArchivistOverview } from '../src/shared/archivist.ts'

const overview: ArchivistOverview = { settings: { enabled: false, idleMinutes: 30, maxJobsPerDay: 2 }, jobs: [], ready: true, reason: null }
function row(id: string, workspaceId: string): Memory {
  return { id, workspaceId, sessionId: `session-${id}`, title: id, content: `content ${id}`, sourceMessageId: null, createdAt: '2026-01-01T00:00:00.000Z' }
}
function harness() {
  const calls: { path: string; resolve(value: unknown): void; reject(value: unknown): void }[] = []
  const request = ((path: string) => new Promise((resolve, reject) => calls.push({ path, resolve, reject }))) as typeof api
  return { state: useMemories(request), calls }
}

test('memory search encodes the query and only accepts results from the latest query', async () => {
  const { state, calls } = harness()
  state.setScope('workspace-one', 'session-one')
  const first = state.search('cache')
  const latest = state.search('SQLite & migration')

  assert.equal(calls[0]!.path, '/memories?workspaceId=workspace-one&q=cache')
  assert.equal(calls[1]!.path, '/memories?workspaceId=workspace-one&q=SQLite%20%26%20migration')
  calls[1]!.resolve([row('latest', 'workspace-one')]); await latest
  calls[0]!.resolve([row('stale', 'workspace-one')]); await first
  assert.deepEqual(state.memories.value.map(item => item.id), ['latest'])
  assert.equal(state.query.value, 'SQLite & migration')
})

test('workspace switching reissues the active search and ignores the old workspace response', async () => {
  const { state, calls } = harness()
  state.setScope('workspace-one', 'session-one')
  const old = state.search('deployment')
  state.setScope('workspace-two', 'session-two')
  const fresh = state.refresh()

  assert.equal(calls[0]!.path, '/memories?workspaceId=workspace-one&q=deployment')
  assert.equal(calls[1]!.path, '/memories?workspaceId=workspace-two&q=deployment')
  calls[1]!.resolve([row('fresh', 'workspace-two')]); calls[2]!.resolve(overview); calls[3]!.resolve({ workspaceId: 'workspace-two', memories: [], candidates: [], layers: { decision: 0, constraint: 0, failure: 0, task: 0, note: 0 } })
  await fresh
  calls[0]!.resolve([row('old', 'workspace-one')]); await old
  assert.deepEqual(state.memories.value.map(item => item.id), ['fresh'])
  assert.equal(state.memories.value[0]?.workspaceId, 'workspace-two')
})

test('failed memory searches expose a retryable error and clear the searching state', async () => {
  const { state, calls } = harness()
  state.setScope('workspace-one', null)
  const pending = state.search('missing')
  calls[0]!.reject(new Error('Search service unavailable'))
  await pending
  assert.equal(state.loading.value, false)
  assert.equal(state.error.value, 'Search service unavailable')
  assert.deepEqual(state.memories.value, [])
})

test('editing a searched memory reloads ranked matches so a changed non-match disappears', async () => {
  const { state, calls } = harness()
  state.setScope('workspace-one', null)
  const searching = state.search('SQLite')
  calls[0]!.resolve([row('sqlite-note', 'workspace-one')]); await searching

  const saving = state.save('sqlite-note', { title: 'Unrelated', content: 'Updated details' })
  calls[1]!.resolve({ ...row('sqlite-note', 'workspace-one'), title: 'Unrelated', content: 'Updated details' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls[2]!.path, '/memories?workspaceId=workspace-one&q=SQLite')
  calls[2]!.resolve([])
  await saving
  assert.deepEqual(state.memories.value, [])
})
