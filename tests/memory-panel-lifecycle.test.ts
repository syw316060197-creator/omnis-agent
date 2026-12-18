import assert from 'node:assert/strict'
import test from 'node:test'
import { nextTick } from 'vue'
import type { ArchivistOverview } from '../src/shared/archivist.ts'
import type { LayeredMemory, MemoryKnowledgeOverview } from '../src/shared/memory-layers.ts'
import { button, find, labeled, mountComponent, text, until } from './ui-platform-renderer.ts'

const overview: ArchivistOverview = { settings: { enabled: false, idleMinutes: 30, maxJobsPerDay: 2 }, jobs: [], ready: true, reason: null }
const knowledge: MemoryKnowledgeOverview = { workspaceId: 'w', memories: [], candidates: [], layers: { decision: 0, constraint: 0, failure: 0, task: 0, preference: 1, note: 0 } }
const original: LayeredMemory = { id: 'm', workspaceId: 'w', sessionId: 's', title: '周报结构', content: '周报先写进度。', sourceMessageId: 'msg', createdAt: '2026-12-17T12:00:00Z', curation: { layer: 'preference', pinned: false, priority: 0 }, lifecycle: { status: 'active' } }

test('the memory panel shows the automatic collection state before opening settings', async t => {
  const { root } = await mountComponent(t, 'src/ui/components/MemoryPanel.vue', () => ({ workspaceId: 'w', sessionId: 's', revision: 0 }), path => path.startsWith('/memories?') ? [] : path.startsWith('/archivist?') ? overview : path.startsWith('/memory-knowledge/recall?') ? { workspaceId: 'w', sessionId: 's', entries: [] } : knowledge)
  await until(() => text(root).includes('记忆整理员'))
  assert.match(text(root), /自动整理已关闭/)
  assert.equal(find(root, item => item.tag === 'input' && item.props.type === 'checkbox'), undefined)
})

test('Chinese memory panel controls separate next-task corrections from durable edits and reversible forgetting', async t => {
  let memory = original
  const sources: unknown[] = []
  const { root, calls } = await mountComponent(t, 'src/ui/components/MemoryPanel.vue', () => ({ workspaceId: 'w', sessionId: 's', revision: 0, onSource: (...args: unknown[]) => sources.push(args) }), (path, init) => {
    if (path === '/memories?workspaceId=w') return [memory]
    if (path === '/archivist?workspaceId=w') return overview
    if (path === '/memory-knowledge?workspaceId=w') return { ...knowledge, memories: [memory] }
    if (path.startsWith('/memory-knowledge/recall?')) return { workspaceId: 'w', sessionId: 's', entries: [] }
    if (path === '/memory-knowledge/recall/s/m') { const body = JSON.parse(String(init?.body)); return { workspaceId: 'w', sessionId: 's', entries: [{ memoryId: 'm', correction: body.correction }] } }
    if (path === '/memory-knowledge/memories/m/correct') { const body = JSON.parse(String(init?.body)); memory = { ...memory, title: body.title, content: body.content, lifecycle: { status: 'active', revisionId: 'corrected' } }; return memory }
    if (path === '/memory-knowledge/memories/m/forget') { memory = { ...memory, lifecycle: { status: 'forgotten', revisionId: 'forgotten' } }; return memory }
    if (path === '/memory-knowledge/memories/m/restore') { memory = { ...memory, lifecycle: { status: 'active', revisionId: 'restored' } }; return memory }
    if (path.includes('/history?')) return [{ id: 'corrected', memoryId: 'm', workspaceId: 'w', action: 'correct', createdAt: '2026-12-17T12:01:00Z', content: '以后周报先写风险。' }]
    throw new Error('Unexpected route ' + path)
  })
  await until(() => text(root).includes('周报结构'))
  button(root, '纠正下一任务召回').props.onClick(); await nextTick()
  const correction = find(root, item => item.tag === 'textarea')!
  correction.props['onUpdate:modelValue']('仅这次周报先写风险。'); await nextTick()
  find(root, item => item.tag === 'form' && item.props.class === 'memory-task-correction')!.props.onSubmit({ preventDefault() {} })
  await until(() => text(root).includes('已保存下一任务的临时纠正'))
  assert.equal(memory.content, '周报先写进度。')
  assert.deepEqual(calls.find(call => call.path === '/memory-knowledge/recall/s/m')?.body, { workspaceId: 'w', correction: '仅这次周报先写风险。' })

  labeled(root, '更正长期记忆').props.onClick(); await nextTick()
  const editForm = find(root, item => item.tag === 'form' && item.props.class === 'memory-edit')!
  find(editForm, item => item.tag === 'textarea')!.props['onUpdate:modelValue']('以后周报先写风险。'); await nextTick()
  editForm.props.onSubmit({ preventDefault() {} })
  await until(() => memory.content === '以后周报先写风险。' && text(root).includes('长期记忆已更正'))
  button(root, '查看更正与忘记历史').props.onClick()
  await until(() => text(root).includes('更正长期内容'))
  button(root, '来源消息').props.onClick()
  assert.deepEqual(sources, [['s', 'msg']])

  labeled(root, '忘记记忆').props.onClick(); await nextTick()
  button(root, '确认忘记').props.onClick()
  await until(() => text(root).includes('撤回忘记'))
  assert.equal(memory.lifecycle?.status, 'forgotten')
  button(root, '撤回忘记').props.onClick()
  await until(() => memory.lifecycle?.status === 'active' && text(root).includes('已撤回忘记'))
  assert.equal(calls.some(call => call.method === 'DELETE'), false)
})
