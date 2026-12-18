import assert from 'node:assert/strict'
import test from 'node:test'
import { nextTick, ref } from 'vue'
import { all, button, labeled, mountComponent, text, until } from './ui-platform-renderer.ts'

const data = {
  engines: ['local', 'codex', 'deepseek', 'openai'].map(id => ({ id, name: id, ready: true, description: '', capabilities: { tools: false, write: false, steer: false } })),
  engineEvidence: { codex: { usage: '2026-12-15T10:30:00Z' } },
}
const path = 'src/ui/components/EngineDiagnostics.vue'
const summary = { engineId: 'codex', status: 'checked', discovery: 'found', version: '1.2.3', authentication: 'unverified', checkedAt: '2026-12-16T10:30:00Z' }

test('version checks never imply login and evidence availability is independent of version checks', async t => {
  const online = ref(false)
  let finish!: (value: unknown) => void
  const { root, calls } = await mountComponent(t, path, () => ({ data, online: online.value }), () => new Promise(resolve => { finish = resolve }))
  const card = labeled(root, 'codex 引擎状态')
  assert.equal(all(root).find(el => el.tag === 'article')?.props['aria-label'], 'codex 引擎状态')
  assert.match(text(card), /文件读取暂无记录/)
  assert.match(text(card), /用量返回已观察/)
  assert.match(text(card), /命令已找到/)
  assert.match(text(labeled(root, 'deepseek 引擎状态')), /文件读取无法观测/)
  assert.doesNotMatch(text(labeled(root, 'local 引擎状态')), /文件读取|认证未验证/)
  assert.equal(calls.length, 0)
  assert.equal(button(root, '检查所有 CLI 版本').props.disabled, true)
  online.value = true
  await nextTick()
  const check = labeled(root, '检查 codex 版本')
  check.props.onClick()
  check.props.onClick()
  await nextTick()
  assert.equal(all(root).filter(el => el.tag === 'button' && !el.props.disabled).length, 0)
  assert.deepEqual(calls, [{ path: '/engines/codex/diagnostics', method: 'POST', body: {} }])
  finish(summary)
  await until(() => text(root).includes('1.2.3'))
  assert.match(text(card), /认证未验证/)
})

test('a batch check clears a previous request error and presents per-engine failures', async t => {
  const { root } = await mountComponent(t, path, () => ({ data, online: true }), route => {
    if (route !== '/engines/diagnostics') throw Error('temporary error')
    return { codex: summary, deepseek: { ...summary, engineId: 'deepseek', status: 'failed', failure: 'timeout', version: null } }
  })
  labeled(root, '检查 codex 版本').props.onClick()
  await until(() => text(root).includes('temporary error'))
  button(root, '检查所有 CLI 版本').props.onClick()
  await until(() => text(root).includes('超时'))
  assert.doesNotMatch(text(root), /temporary error/)
  assert.match(text(root), /1.2.3/)
})
