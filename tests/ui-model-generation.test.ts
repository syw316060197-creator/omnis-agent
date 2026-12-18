import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { nextTick } from 'vue'
import { all, find, mountComponent, text, until } from './ui-panels-renderer.ts'
import type { ApiModelProfile, ModelConfiguration } from '../src/shared/model-config.ts'
import type { ModelConfigurationWithStatus } from '../src/shared/model-connection-status.ts'

const profile: ApiModelProfile = { id: 'primary', name: '工作连接', baseUrl: 'https://api.example.test/v1', model: 'fixture-model', protocol: 'responses', apiKeyConfigured: true, source: 'saved', contextTokens: 100000, pricing: { inputUsdPerMillionTokens: null, outputUsdPerMillionTokens: null }, lowCostModel: null, lowCostContextTokens: null, lowCostPricing: null, useLowCostModelForReadOnly: false }
const config = (activeProfileId: string | null): ModelConfiguration => ({ profiles: [profile], activeProfileId, archivistModel: '', toolsmithModel: '', childAnalysisModel: '', backupProfileId: null, allowReadOnlyBackup: false })

async function panel(t: TestContext, data: ModelConfigurationWithStatus) {
  return mountComponent(t, 'src/ui/components/ModelConnections.vue', () => ({}), (path, init) => {
    if (path === '/model-config' && (init?.method ?? 'GET') === 'GET') return data
    if (path === '/model-config/models') return { ok: true, models: ['fixture-model', 'another-model'], message: 'Model list read' }
    if (path === '/model-config/check-generation' || path === '/model-config/test-connection') return { ok: true, message: '生成验证成功；此请求可能产生模型费用。' }
    throw new Error('Unexpected request ' + path)
  })
}

test('model connection panel separates directory discovery from a user-triggered generation check', async t => {
  const h = await panel(t, config('primary'))
  const discovery = find(h.root, item => item.tag === 'button' && item.props['aria-label'] === '获取模型列表')!
  const generation = find(h.root, item => item.tag === 'button' && text(item).includes('测试连接'))!
  assert.ok(discovery); assert.ok(generation)
  assert.equal(h.calls.filter(call => call.method === 'POST').length, 0, 'opening settings must not send a model request')
  assert.match(text(h.root), /可能产生费用/)
  assert.equal(!!find(h.root, item => item.props['aria-label'] === '模型生成记录'), false, 'no empty history rows before the first success')
  assert.equal(generation.props.disabled, false)
  discovery.props.onClick()
  await until(() => !!find(h.body, item => item.props.role === 'option'))
  assert.equal(h.calls.at(-1)!.path, '/model-config/models')
  const input = find(h.root, item => item.props.role === 'combobox')!
  assert.equal(input.props['aria-expanded'], true)
  assert.deepEqual(all(h.body).filter(item => item.props.role === 'option').map(text), ['fixture-model', 'another-model'])
  assert.doesNotMatch(text(h.root), /从检测结果选择|检测连接与模型|Model list read/)
  find(h.body, item => item.props.role === 'option' && text(item) === 'fixture-model')!.props.onClick()
  await nextTick()
  assert.equal(input.props['aria-expanded'], false)
  assert.equal(h.calls.some(call => call.path.endsWith('/check-generation')), false)
  const checking = generation.props.onClick(); await nextTick()
  assert.match(text(h.root), /等待模型回复.*30 秒/)
  assert.equal(generation.props.disabled, true)
  await checking; await nextTick()
  assert.deepEqual(h.calls.at(-1), { path: '/model-config/check-generation', method: 'POST', body: { profileId: 'primary' } })
  assert.match(text(h.root), /连接成功/)
  const history = find(h.root, item => item.props['aria-label'] === '模型生成记录')!
  assert.match(text(history), /最近生成测试成功/)
  assert.doesNotMatch(text(history), /最近日常对话成功|尚无成功记录/)
  assert.equal(all(history).filter(item => item.tag === 'time').length, 1)
})

test('Enter keeps a hand-typed model ID without submitting the profile, before and after discovery', async t => {
  const h = await panel(t, config('primary'))
  const input = find(h.root, item => item.props.role === 'combobox')!
  const discovery = find(h.root, item => item.props['aria-label'] === '获取模型列表')!
  for (const loaded of [false, true]) {
    if (loaded) {
      discovery.props.onClick()
      await until(() => !!find(h.body, item => item.props.role === 'option'))
    }
    input.props.onInput({ target: { value: 'manual-model' } })
    await nextTick()
    let prevented = false
    input.props.onKeydown({ key: 'Enter', preventDefault() { prevented = true } })
    await nextTick()
    assert.equal(prevented, true)
    assert.equal(input.props['aria-expanded'], false)
  }
  assert.deepEqual(h.calls.map(call => call.path), ['/model-config', '/model-config/models'])
})

test('model connection panel tests an inactive profile without activating it', async t => {
  const h = await panel(t, config(null))
  const generation = find(h.root, item => item.tag === 'button' && text(item).includes('测试连接'))!
  assert.equal(generation.props.disabled, false)
  await generation.props.onClick()
  assert.deepEqual(h.calls.filter(call => call.method === 'POST'), [{ path: '/model-config/test-connection', method: 'POST', body: { profileId: 'primary', baseUrl: profile.baseUrl, protocol: profile.protocol, model: profile.model } }])
})

test('the model panel displays independent test and daily conversation success times for the selected connection', async t => {
  const h = await panel(t, { ...config('primary'), connectionStatus: [
    { profileId: profile.id, baseUrl: profile.baseUrl, model: profile.model, protocol: profile.protocol!, lastTestSuccessAt: '2026-12-17T10:00:00.000Z', lastConversationSuccessAt: '2026-12-17T11:00:00.000Z' },
    { profileId: profile.id, baseUrl: profile.baseUrl, model: 'another-model', protocol: profile.protocol!, lastConversationSuccessAt: '2026-12-17T12:00:00.000Z' },
  ] })
  const history = find(h.root, item => item.props['aria-label'] === '模型生成记录')
  assert.ok(history)
  assert.match(text(history), /最近生成测试成功/)
  assert.match(text(history), /最近日常对话成功/)
  assert.deepEqual(all(history).filter(item => item.tag === 'time').map(item => item.props.datetime), ['2026-12-17T10:00:00.000Z', '2026-12-17T11:00:00.000Z'])
  const discovery = find(h.root, item => item.props['aria-label'] === '获取模型列表')!
  discovery.props.onClick()
  await until(() => !!find(h.body, item => item.props.role === 'option'))
  assert.deepEqual(all(history).filter(item => item.tag === 'time').map(item => item.props.datetime), ['2026-12-17T10:00:00.000Z', '2026-12-17T11:00:00.000Z'])
})

test('a user can fetch models from the memory field after reopening settings, without changing the main model', async t => {
  const h = await panel(t, config('primary'))
  const fetchButton = find(h.root, item => item.props['aria-label'] === '获取记忆整理模型列表')
  assert.ok(fetchButton, 'memory model fetch is reachable next to the field')
  assert.deepEqual(h.calls.map(call => call.path), ['/model-config'])
  fetchButton.props.onClick()
  await until(() => !!find(h.body, item => item.props.role === 'option'))
  assert.equal(find(h.body, item => item.props.role === 'listbox')!.props['aria-label'], '记忆整理模型可用模型')
  assert.equal(all(h.body).filter(item => item.props.role === 'listbox').length, 1)
  find(h.body, item => item.props.role === 'option' && text(item) === 'another-model')!.props.onClick()
  await nextTick()
  assert.equal(find(h.root, item => item.props['aria-label'] === '记忆整理模型')!.props.value, 'another-model')
  assert.equal(find(h.root, item => item.props.id === 'model-id')!.props.value, 'fixture-model')
  assert.deepEqual(h.calls.map(call => call.path), ['/model-config', '/model-config/models'])
  const ability = find(h.root, item => item.props['aria-label'] === '能力生成模型')!
  ability.props.onClick()
  await nextTick()
  assert.equal(find(h.body, item => item.props.role === 'listbox')!.props['aria-label'], '能力生成模型可用模型')
  assert.equal(h.calls.length, 2, 'subsequent fields reuse the directory')
})
