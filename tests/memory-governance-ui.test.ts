import assert from 'node:assert/strict'
import test from 'node:test'
import { useMemories } from '../src/ui/useMemories.ts'
import type { api } from '../src/ui/api.ts'

function harness() {
  const calls: { path: string; body: unknown; resolve(value: unknown): void }[] = []
  const request = ((path: string, init?: { body?: unknown }) => new Promise(resolve => calls.push({ path, body: init?.body, resolve }))) as typeof api
  return { state: useMemories(request), calls }
}

test('a stale recall load cannot overwrite a newer one-task correction', async () => {
  const { state, calls } = harness()
  state.setScope('w', 's')
  const old = state.refreshTaskRecall()
  const correction = state.setTaskRecall('m', { correction: 'Only this task.' })
  calls[1]!.resolve({ workspaceId: 'w', sessionId: 's', entries: [{ memoryId: 'm', correction: 'Only this task.' }] })
  await correction
  calls[0]!.resolve({ workspaceId: 'w', sessionId: 's', entries: [] })
  await old
  assert.equal(state.recall.value?.entries[0]?.correction, 'Only this task.')
})

test('forget and restore use scoped reversible memory actions instead of deleting source history', async () => {
  const { state, calls } = harness()
  state.setScope('w', 's')
  const forgotten = state.remove('m')
  assert.equal(calls[0]!.path, '/memory-knowledge/memories/m/forget')
  assert.equal((calls[0]!.body as { workspaceId: string }).workspaceId, 'w')
  calls[0]!.resolve({ id: 'm', workspaceId: 'w', lifecycle: { status: 'forgotten' } })
  await forgotten
  const restoring = state.restore('m')
  assert.equal(calls[1]!.path, '/memory-knowledge/memories/m/restore')
  calls[1]!.resolve({ id: 'm', workspaceId: 'w', lifecycle: { status: 'active' } })
  await restoring
  assert.equal(state.memories.value[0]?.lifecycle?.status, 'active')
})

test('an old history request cannot replace the cleared history after a newer correction', async () => {
  const { state, calls } = harness()
  state.setScope('w', 's')
  const old = state.loadHistory('m')
  const correction = state.save('m', { title: '周报偏好', content: '周报先写风险。' })
  calls[1]!.resolve({ id: 'm', workspaceId: 'w', title: '周报偏好', content: '周报先写风险。' })
  await correction
  calls[0]!.resolve([{ id: 'stale', memoryId: 'm', action: 'correct', content: '旧内容' }])
  await old
  assert.equal(state.history.value.m, undefined)
})
