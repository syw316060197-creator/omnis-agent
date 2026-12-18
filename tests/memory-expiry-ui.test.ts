import assert from 'node:assert/strict'
import test from 'node:test'
import type { TestContext } from 'node:test'
import type { LayeredMemory, MemoryKnowledgeOverview } from '../src/shared/memory-layers.ts'
import type { ArchivistOverview } from '../src/shared/archivist.ts'
import { find, mountComponent, until } from './ui-platform-renderer.ts'

const overview: ArchivistOverview = { settings: { enabled: false, idleMinutes: 30, maxJobsPerDay: 2 }, jobs: [], ready: true, reason: null }
const knowledge: MemoryKnowledgeOverview = { workspaceId: 'w', memories: [], candidates: [], layers: { decision: 0, constraint: 0, failure: 0, task: 0, preference: 0, note: 0 } }

function useTimezone(t: TestContext, timezone: string) {
  const previous = process.env.TZ
  process.env.TZ = timezone
  t.after(() => {
    if (previous === undefined) delete process.env.TZ
    else process.env.TZ = previous
  })
}

function memory(expiresAt: string): LayeredMemory {
  return {
    id: 'm1', workspaceId: 'w', sessionId: 's1', title: 'Decision', content: 'Keep this decision.',
    sourceMessageId: null, createdAt: '2099-01-01T00:00:00.000Z',
    curation: { layer: 'decision', priority: 0, pinned: false, expiresAt },
  }
}

async function mountMemory(t: TestContext, row: LayeredMemory) {
  let current = row
  const mounted = await mountComponent(t, 'src/ui/components/MemoryPanel.vue', () => ({ workspaceId: 'w', sessionId: null, revision: 0 }), (path, init) => {
    if (path === '/memories?workspaceId=w') return [current]
    if (path === '/archivist?workspaceId=w') return overview
    if (path === '/memory-knowledge?workspaceId=w') return knowledge
    if (path === '/memory-knowledge/memories/m1' && init?.method === 'PATCH') {
      const body = JSON.parse(String(init.body)) as { expiresAt: string | null }
      current = { ...current, curation: { ...current.curation!, ...(body.expiresAt ? { expiresAt: body.expiresAt } : { expiresAt: undefined }) } }
      return current
    }
    return {}
  })
  const expiryInput = () => find(mounted.root, item => item.tag === 'input' && item.props.type === 'date')
  await until(() => Boolean(expiryInput()?.value))
  return { ...mounted, expiryInput }
}

test('setting an expiry in Shanghai stores the local day end and expires during the next morning', async t => {
  useTimezone(t, 'Asia/Shanghai')
  t.mock.method(Date, 'now', () => Date.UTC(2099, 11, 14, 18)) // 2099-12-15 02:00 in Shanghai
  const { root, calls, expiryInput } = await mountMemory(t, memory('2099-12-20T15:59:59.999Z'))
  const input = expiryInput()!
  assert.equal(input.value, '2099-12-20')

  input.value = '2099-12-14'
  input.props.onChange({ target: { value: '2099-12-14' } })
  await until(() => calls.some(call => call.path === '/memory-knowledge/memories/m1' && call.method === 'PATCH'))

  const saved = calls.find(call => call.path === '/memory-knowledge/memories/m1' && call.method === 'PATCH')!
  assert.deepEqual(saved.body, { workspaceId: 'w', expiresAt: '2099-12-14T15:59:59.999Z' })
  await until(() => Boolean(find(root, item => item.tag === 'p' && item.props.class === 'memory-warning' && item.text.includes('已过期'))))
  assert.equal(expiryInput()?.value, '2099-12-14')
})

test('loading and saving an expiry in Los Angeles keeps its local calendar date', async t => {
  useTimezone(t, 'America/Los_Angeles')
  const { root, calls, expiryInput } = await mountMemory(t, memory('2099-12-15T07:59:59.999Z'))
  assert.equal(expiryInput()?.value, '2099-12-14')

  const input = expiryInput()!
  input.value = '2099-12-15'
  input.props.onChange({ target: { value: '2099-12-15' } })
  await until(() => calls.some(call => call.path === '/memory-knowledge/memories/m1' && call.method === 'PATCH'))

  const saved = calls.find(call => call.path === '/memory-knowledge/memories/m1' && call.method === 'PATCH')!
  assert.deepEqual(saved.body, { workspaceId: 'w', expiresAt: '2099-12-16T07:59:59.999Z' })
  await until(() => expiryInput()?.value === '2099-12-15')
  assert.equal(find(root, item => item.tag === 'input' && item.props.type === 'date')?.value, '2099-12-15')
})
