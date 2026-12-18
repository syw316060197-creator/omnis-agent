import assert from 'node:assert/strict'
import test from 'node:test'
import { nextTick, ref } from 'vue'
import type { Turn } from '../src/shared/types.ts'
import { button, find, labeled, mountComponent, text, until } from './ui-platform-renderer.ts'

function completedTurn(overrides: Partial<Turn> = {}): Turn {
  return {
    id: 'turn-1', sessionId: 'session-1', prompt: 'Create a report.', engineId: 'local', taskKind: 'coding',
    completionCriteria: { text: 'Report the result and caveats.', requiredFiles: ['report.md', 'notes.txt'] },
    acceptance: { status: 'pending', note: null, fileChecks: [
      { path: 'report.md', status: 'unchecked' }, { path: 'notes.txt', status: 'unchecked' },
    ], updatedAt: null },
    status: 'completed', createdAt: '', startedAt: '', completedAt: '', error: null,
    usage: { inputTokens: null, outputTokens: null, cachedTokens: null, costUsd: null }, clientRequestId: 'request-1',
    ...overrides,
  }
}

async function expanded(root: Parameters<typeof find>[0]) {
  const disclosure = find(root, item => item.tag === 'button' && item.props['aria-controls'])!
  assert.ok(disclosure, 'acceptance disclosure button should exist')
  disclosure.props.onClick()
  await nextTick()
  const details = find(root, item => item.props.id === disclosure.props['aria-controls'])
  assert.ok(details)
  assert.equal(details.props.hidden, false)
  return details
}

test('a refresh and a file recheck preserve the review in progress and pick up execution changes', async t => {
  const turn = ref(completedTurn({ status: 'running' }))
  const checked = completedTurn({ acceptance: { status: 'pending', note: null, fileChecks: [
    { path: 'report.md', status: 'present' }, { path: 'notes.txt', status: 'present' },
  ], updatedAt: null } })
  const { root } = await mountComponent(t, 'src/ui/components/TurnAcceptance.vue', () => ({ turn: turn.value, online: true }), () => checked)
  await expanded(root)
  const note = labeled(root, '验收备注')
  note.props.onInput({ target: { value: '核对到一半' } })
  turn.value = completedTurn()
  await nextTick()
  assert.equal(note.props.value, '核对到一半')
  assert.equal(button(root, '检查必需文件').props.disabled, false)
  button(root, '检查必需文件').props.onClick()
  await until(() => !button(root, '标记通过').props.disabled)
  assert.equal(note.props.value, '核对到一半')
  assert.match(note.props.id, /turn-1/)
  assert.equal(button(root, '标记通过').props.disabled, false)
})

test('shows an optional review with file status without an outstanding approval notice', async t => {
  const { root } = await mountComponent(t, 'src/ui/components/TurnAcceptance.vue', () => ({ turn: completedTurn(), online: true }))
  const disclosure = find(root, item => item.tag === 'button' && item.props['aria-controls'])!
  assert.ok(disclosure)
  assert.equal(disclosure.props['aria-expanded'], false)
  assert.match(text(disclosure), /核对结果/)
  assert.doesNotMatch(text(disclosure), /待验收/)
  assert.match(text(disclosure), /待检查 2 项文件/)
  assert.equal(find(root, item => item.props.id === disclosure.props['aria-controls'])?.props.hidden, true)
})

test('explains completion criteria and file checks and blocks passing until all required files exist', async t => {
  const { root } = await mountComponent(t, 'src/ui/components/TurnAcceptance.vue', () => ({ turn: completedTurn(), online: true }))
  await expanded(root)
  assert.match(text(labeled(root, '完成标准')), /Report the result and caveats./)
  assert.match(text(root), /只检查文件是否存在.*核对内容/)
  const accept = button(root, '标记通过')
  assert.equal(accept.props.disabled, true)
  assert.equal(button(root, '标记未通过').props.disabled, false)
  assert.equal(labeled(root, '验收备注').props.maxlength, '4000')
})

test('rechecks files through the API and emits the server-updated turn', async t => {
  const initial = completedTurn()
  const checked = completedTurn({ acceptance: { status: 'pending', note: null, fileChecks: [
    { path: 'report.md', status: 'present' }, { path: 'notes.txt', status: 'present' },
  ], updatedAt: '2026-12-16T10:00:00.000Z' } })
  let emitted: Turn | undefined
  const { root, calls } = await mountComponent(t, 'src/ui/components/TurnAcceptance.vue', () => ({ turn: initial, online: true, onUpdated: (turn: Turn) => { emitted = turn } }), path => path === '/turns/turn-1/acceptance/check' ? checked : {})
  await expanded(root)
  button(root, '检查必需文件').props.onClick()
  await until(() => calls.some(call => call.path === '/turns/turn-1/acceptance/check'))
  await until(() => emitted?.acceptance.fileChecks.every(check => check.status === 'present'))
  assert.deepEqual(calls.find(call => call.path === '/turns/turn-1/acceptance/check'), { path: '/turns/turn-1/acceptance/check', method: 'POST', body: {} })
  assert.deepEqual(emitted, checked)
  assert.equal(button(root, '标记通过').props.disabled, false)
})

test('allows revising a decision and prevents duplicate submissions while a decision is in flight', async t => {
  const accepted = completedTurn({ acceptance: { status: 'accepted', note: 'Reviewed.', fileChecks: [
    { path: 'report.md', status: 'present' }, { path: 'notes.txt', status: 'present' },
  ], updatedAt: '2026-12-16T10:01:00.000Z' } })
  const rejected = completedTurn({ acceptance: { status: 'rejected', note: 'Needs changes.', fileChecks: accepted.acceptance.fileChecks, updatedAt: '2026-12-16T10:02:00.000Z' } })
  let emitted: Turn | undefined
  const releases: ((turn: Turn) => void)[] = []
  const { root, calls } = await mountComponent(t, 'src/ui/components/TurnAcceptance.vue', () => ({ turn: completedTurn({ acceptance: { ...accepted.acceptance, status: 'pending' } }), online: true, onUpdated: (turn: Turn) => { emitted = turn } }), () => new Promise<Turn>(resolve => { releases.push(resolve) }))
  await expanded(root)
  const accept = button(root, '标记通过')
  accept.props.onClick()
  accept.props.onClick()
  await nextTick()
  assert.equal(calls.filter(call => call.method === 'POST').length, 1)
  assert.equal(accept.props.disabled, true)
  releases[0]!(accepted)
  await until(() => emitted?.acceptance.status === 'accepted')
  const reject = button(root, '标记未通过')
  assert.equal(reject.props.disabled, false)
  reject.props.onClick()
  await until(() => calls.filter(call => call.method === 'POST').length === 2)
  releases[1]!(rejected)
  await until(() => emitted?.acceptance.status === 'rejected')
  assert.deepEqual(calls[0], { path: '/turns/turn-1/acceptance', method: 'POST', body: { status: 'accepted', note: 'Reviewed.' } })
  assert.deepEqual(calls[1], { path: '/turns/turn-1/acceptance', method: 'POST', body: { status: 'rejected', note: 'Reviewed.' } })
  assert.deepEqual(emitted, rejected)
})

test('disables decisions while offline or before a turn is terminal and reports request errors', async t => {
  const offline = await mountComponent(t, 'src/ui/components/TurnAcceptance.vue', () => ({ turn: completedTurn({ acceptance: { status: 'pending', note: null, fileChecks: [
    { path: 'report.md', status: 'present' }, { path: 'notes.txt', status: 'present' },
  ], updatedAt: null } }), online: false }))
  await expanded(offline.root)
  assert.equal(button(offline.root, '标记通过').props.disabled, true)

  const running = await mountComponent(t, 'src/ui/components/TurnAcceptance.vue', () => ({ turn: completedTurn({ status: 'running', acceptance: { status: 'pending', note: null, fileChecks: [
    { path: 'report.md', status: 'present' }, { path: 'notes.txt', status: 'present' },
  ], updatedAt: null } }), online: true }))
  await expanded(running.root)
  assert.equal(button(running.root, '标记通过').props.disabled, true)

  const failed = await mountComponent(t, 'src/ui/components/TurnAcceptance.vue', () => ({ turn: completedTurn({ acceptance: { status: 'pending', note: null, fileChecks: [
    { path: 'report.md', status: 'present' }, { path: 'notes.txt', status: 'present' },
  ], updatedAt: null } }), online: true }), () => { throw new Error('offline request') })
  await expanded(failed.root)
  button(failed.root, '标记通过').props.onClick()
  await until(() => text(failed.root).includes('offline request'))
  assert.equal(find(failed.root, item => item.props.role === 'alert') !== undefined, true)
})

test('reports failed file checks and disables decisions when the turn has no completion criteria', async t => {
  const failedChecks = completedTurn({ acceptance: { status: 'pending', note: null, fileChecks: [
    { path: 'report.md', status: 'missing' }, { path: 'notes.txt', status: 'unsafe' },
  ], updatedAt: null } })
  const failed = await mountComponent(t, 'src/ui/components/TurnAcceptance.vue', () => ({ turn: failedChecks, online: true }))
  assert.match(text(failed.root), /缺少 1 项文件/)
  assert.match(text(failed.root), /1 项路径未通过/)
  await expanded(failed.root)
  assert.equal(button(failed.root, '标记通过').props.disabled, true)

  const noCriteria = await mountComponent(t, 'src/ui/components/TurnAcceptance.vue', () => ({ turn: completedTurn({ completionCriteria: undefined, acceptance: { status: 'pending', note: null, fileChecks: [], updatedAt: null } }), online: true }))
  await expanded(noCriteria.root)
  assert.equal(button(noCriteria.root, '标记通过').props.disabled, true)
  assert.equal(button(noCriteria.root, '标记未通过').props.disabled, true)
})
