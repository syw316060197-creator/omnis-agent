import test from 'node:test'
import assert from 'node:assert/strict'
import { handleMemoryKnowledgeRoute } from '../src/server/memory-knowledge-routes.js'

test('memory knowledge routes stay under their namespace and dispatch scoped review data', async () => {
  const calls: unknown[] = []
  const service = {
    overview: (workspaceId: string) => ({ workspaceId }),
    search: (workspaceId: string, query: string, limit: number) => ({ workspaceId, query, limit }),
    curate: (id: string, body: unknown) => { calls.push(['curate', id, body]); return { id } },
    discover: (workspaceId: string) => ({ workspaceId, discovered: true }),
    review: async (id: string, body: unknown) => { calls.push(['review', id, body]); return { id, reviewState: 'accepted' } },
  }
  const request = (method: string, path: string, query = new URLSearchParams(), body: Record<string, unknown> = {}) => handleMemoryKnowledgeRoute(service as never, { method, path, query, body })
  assert.equal(await request('GET', '/api/memories'), null)
  assert.deepEqual((await request('GET', '/api/memory-knowledge', new URLSearchParams('workspaceId=work')))?.body, { workspaceId: 'work' })
  assert.deepEqual((await request('GET', '/api/memory-knowledge/search', new URLSearchParams('workspaceId=work&q=sqlite&limit=7')))?.body, { workspaceId: 'work', query: 'sqlite', limit: 7 })
  await request('PATCH', '/api/memory-knowledge/memories/memory-1', new URLSearchParams(), { workspaceId: 'work', pinned: true })
  const review = await request('POST', '/api/memory-knowledge/candidates/candidate-1/review', new URLSearchParams(), { workspaceId: 'work', verdict: 'accepted', approved: true, sourceFingerprint: 'a'.repeat(64) })
  assert.equal(review?.status, 200)
  assert.deepEqual(calls, [
    ['curate', 'memory-1', { workspaceId: 'work', pinned: true }],
    ['review', 'candidate-1', { workspaceId: 'work', verdict: 'accepted', approved: true, sourceFingerprint: 'a'.repeat(64) }],
  ])
})

test('memory knowledge search enforces request bounds and decodes ids safely', async () => {
  const service = { overview: () => ({}), search: () => [], curate: () => ({}), discover: () => ({}), review: async () => ({}) }
  const request = (method: string, path: string, query = new URLSearchParams(), body: Record<string, unknown> = {}) => handleMemoryKnowledgeRoute(service as never, { method, path, query, body })
  await assert.rejects(request('GET', '/api/memory-knowledge/search', new URLSearchParams('workspaceId=w&q=' + 'x'.repeat(257))), /256/i)
  await assert.rejects(request('GET', '/api/memory-knowledge/search', new URLSearchParams('workspaceId=w&limit=51')), /limit/i)
  await assert.rejects(request('PATCH', '/api/memory-knowledge/memories/%ZZ', new URLSearchParams(), { workspaceId: 'w' }), /encoding/i)
})

test('memory routes expose explicitly selected personal search and session-scoped task recall', async () => {
  const calls: unknown[] = []
  const service = {
    search: (workspaceId: string, query: string, limit: number, scope: string) => ({ workspaceId, query, limit, scope }),
    taskRecall: (workspaceId: string, sessionId: string) => ({ workspaceId, sessionId, entries: [] }),
    setTaskRecall: (workspaceId: string, sessionId: string, memoryId: string, changes: unknown) => { calls.push([workspaceId, sessionId, memoryId, changes]); return { workspaceId, sessionId, entries: [changes] } },
  }
  const request = (method: string, path: string, query = new URLSearchParams(), body: Record<string, unknown> = {}) => handleMemoryKnowledgeRoute(service as never, { method, path, query, body })
  assert.deepEqual((await request('GET', '/api/memory-knowledge/search', new URLSearchParams('workspaceId=w&q=personal&scope=personal')))?.body, { workspaceId: 'w', query: 'personal', limit: 50, scope: 'personal' })
  assert.deepEqual((await request('GET', '/api/memory-knowledge/recall', new URLSearchParams('workspaceId=w&sessionId=s')))?.body, { workspaceId: 'w', sessionId: 's', entries: [] })
  await request('PATCH', '/api/memory-knowledge/recall/s/m', new URLSearchParams(), { workspaceId: 'w', correction: 'Use light mode for this task.' })
  assert.deepEqual(calls, [['w', 's', 'm', { correction: 'Use light mode for this task.' }]])
  await assert.rejects(request('GET', '/api/memory-knowledge/search', new URLSearchParams('workspaceId=w&scope=global')), /scope/i)
})

test('memory governance routes preserve workspace scope and expose history and reversible actions', async () => {
  const calls: unknown[] = []
  const service = {
    correct: (id: string, value: unknown) => { calls.push(['correct', id, value]); return { id } },
    forget: (id: string, value: unknown) => { calls.push(['forget', id, value]); return { id } },
    restore: (id: string, value: unknown) => { calls.push(['restore', id, value]); return { id } },
    undo: (id: string, value: unknown) => { calls.push(['undo', id, value]); return { id } },
    history: (workspace: string, id: string, scope: string) => ({ workspace, id, scope }),
  }
  const request = (method: string, path: string, query = new URLSearchParams(), body: Record<string, unknown> = {}) => handleMemoryKnowledgeRoute(service as never, { method, path, query, body })
  for (const action of ['correct', 'forget', 'restore', 'undo']) await request('POST', `/api/memory-knowledge/memories/m/${action}`, new URLSearchParams(), { workspaceId: 'w', requestId: 'one' })
  assert.equal(calls.length, 4)
  assert.deepEqual((await request('GET', '/api/memory-knowledge/memories/m/history', new URLSearchParams('workspaceId=w&scope=personal')))?.body, { workspace: 'w', id: 'm', scope: 'personal' })
  await assert.rejects(request('GET', '/api/memory-knowledge/memories/m/history', new URLSearchParams('scope=personal')), /workspaceId/i)
})
