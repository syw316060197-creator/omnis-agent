import test, { type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createRenderer, nextTick } from 'vue'
import type { AppSettings } from '../src/shared/types.ts'
import type { ApiModelProfile, ModelConfiguration } from '../src/shared/model-config.ts'
import { useModelSettings } from '../src/ui/useModelSettings.ts'
import { useSettingsDefaults } from '../src/ui/useSettingsDefaults.ts'
import { readFile } from 'node:fs/promises'

const profile: ApiModelProfile = { id: 'primary', name: '工作连接', baseUrl: 'https://api.example.test/v1', model: 'manual-model', protocol: 'chat-completions', apiKeyConfigured: true, source: 'saved', contextTokens: 100000, pricing: { inputUsdPerMillionTokens: null, outputUsdPerMillionTokens: null }, lowCostModel: null, lowCostContextTokens: null, lowCostPricing: null, useLowCostModelForReadOnly: false }
const environment: ApiModelProfile = { ...structuredClone(profile), id: 'environment', name: '环境配置', baseUrl: 'https://env.example.test/v1', model: 'environment-model', apiKeyConfigured: true, source: 'environment' }
const configuration = (profiles = [profile], activeProfileId: string | null = profiles[0]?.id ?? null): ModelConfiguration => ({ profiles: structuredClone(profiles), activeProfileId, archivistModel: '', toolsmithModel: '', childAnalysisModel: '', backupProfileId: null, allowReadOnlyBackup: false })
const settings: AppSettings = { dataDir: '/test/settings', maxParallel: 2, autoArchiveDays: 7, openaiBaseUrl: '', openaiModel: '', apiKeyConfigured: false, codexModel: '', host: '127.0.0.1', port: 4318 }

test('empty API setup uses the editor hint without duplicate summary, empty card, or disabled create action', async () => {
  const source = await readFile('src/ui/components/ModelConnections.vue', 'utf8')
  assert.match(source, /v-if="activeProfile" class="model-active-summary"/)
  assert.ok(source.includes('button v-if="config?.profiles.length" class="button secondary"'))
  assert.doesNotMatch(source, /class="model-empty"/)
  assert.match(source, /保存并启用/)
  assert.match(source, /仅保存/)
})

function mountSettings(t: TestContext) {
  const calls: { path: string; method: string; body: unknown; signal?: AbortSignal | null; resolve(value: unknown, status?: number): void; reject(cause: unknown): void }[] = []
  t.mock.method(globalThis, 'fetch', (path: string, options: RequestInit = {}) => new Promise<Response>((resolve, reject) => {
    calls.push({ path, signal: options.signal, method: options.method ?? 'GET', body: options.body === undefined ? undefined : JSON.parse(String(options.body)), resolve: (value, status = 200) => resolve(Response.json(value, { status })), reject })
  }))
  const renderer = createRenderer<object, object>({
    createElement: () => ({}), createText: () => ({}), createComment: () => ({}),
    insert() {}, remove() {}, setText() {}, setElementText() {}, patchProp() {}, parentNode: () => null, nextSibling: () => null,
  })
  let models!: ReturnType<typeof useModelSettings>, defaults!: ReturnType<typeof useSettingsDefaults>
  let saved = 0
  const app = renderer.createApp({ setup() { models = useModelSettings(() => { saved++ }); defaults = useSettingsDefaults(settings, () => { saved++ }); return () => null } })
  app.mount({}); t.after(() => app.unmount())
  async function load(value = configuration()) { const pending = models.refresh(); calls.at(-1)!.resolve(value); await pending }
  return { models, defaults, calls, load, saves: () => saved }
}

test('an empty setup can create a connection and only adopts the confirmed public result', async t => {
  const h = mountSettings(t); await h.load(configuration([]))
  assert.equal(h.models.selectedProfile.value, null)
  Object.assign(h.models.editor, { name: ' 新连接 ', baseUrl: 'https://new.example.test/v1', model: ' typed-model ', protocol: 'responses', apiKey: 'dummy-create-secret' })
  const pending = h.models.saveProfile()
  assert.equal(h.calls.at(-1)!.path, '/api/model-config/profiles'); assert.equal(h.calls.at(-1)!.method, 'POST')
  assert.deepEqual(h.calls.at(-1)!.body, { name: '新连接', baseUrl: 'https://new.example.test/v1', model: 'typed-model', protocol: 'responses', contextTokens: 100000, pricing: { inputUsdPerMillionTokens: null, outputUsdPerMillionTokens: null }, lowCostModel: null, lowCostContextTokens: null, lowCostPricing: null, useLowCostModelForReadOnly: false, apiKey: 'dummy-create-secret' })
  assert.equal(h.models.config.value!.profiles.length, 0)
  assert.equal(h.saves(), 0)
  const created = { ...profile, id: 'new', name: '新连接', baseUrl: 'https://new.example.test/v1', model: 'typed-model', protocol: 'responses' as const }
  h.calls.at(-1)!.resolve(configuration([created], null)); await pending
  assert.equal(h.models.selectedProfile.value?.id, 'new')
  assert.equal(h.models.editor.apiKey, '')
  assert.equal(h.models.editorDirty.value, false)
  assert.equal(h.models.editor.protocol, 'responses')
  assert.equal(h.models.config.value!.activeProfileId, null)
  assert.equal(h.saves(), 1)
})

test('new connections can use the model name and explicitly activate in a single save', async t => {
  const h = mountSettings(t); await h.load(configuration([]))
  Object.assign(h.models.editor, { baseUrl: profile.baseUrl, model: ' manual-model ', apiKey: 'dummy-create-secret' })
  const pending = h.models.saveProfile(true)
  assert.equal(h.calls.length, 2)
  assert.equal(h.calls[1].path, '/api/model-config/profiles')
  assert.equal((h.calls[1].body as any).activate, true)
  assert.equal((h.calls[1].body as any).name, 'manual-model')
  assert.equal(h.models.activeProfile.value, null)
  h.calls[1].resolve(configuration([{ ...profile, name: profile.model }]))
  await pending
  assert.equal(h.models.activeProfile.value?.id, profile.id)
  assert.equal(h.models.editor.apiKey, '')
  assert.equal(h.calls.length, 2)
})

test('editing metadata omits a blank replacement key and clearing requires an explicit flag', async t => {
  const h = mountSettings(t); await h.load()
  h.models.editor.name = '重命名'
  let pending = h.models.saveProfile()
  assert.deepEqual(h.calls.at(-1)!.body, { name: '重命名', baseUrl: 'https://api.example.test/v1', model: 'manual-model', protocol: 'chat-completions', contextTokens: 100000, pricing: { inputUsdPerMillionTokens: null, outputUsdPerMillionTokens: null }, lowCostModel: null, lowCostContextTokens: null, lowCostPricing: null, useLowCostModelForReadOnly: false })
  h.calls.at(-1)!.resolve(configuration([{ ...profile, name: '重命名' }])); await pending
  assert.equal(h.models.selectedProfile.value?.apiKeyConfigured, true)
  h.models.editor.clearApiKey = true
  pending = h.models.saveProfile()
  assert.deepEqual(h.calls.at(-1)!.body, { name: '重命名', baseUrl: 'https://api.example.test/v1', model: 'manual-model', protocol: 'chat-completions', contextTokens: 100000, pricing: { inputUsdPerMillionTokens: null, outputUsdPerMillionTokens: null }, lowCostModel: null, lowCostContextTokens: null, lowCostPricing: null, useLowCostModelForReadOnly: false, clearApiKey: true })
  h.calls.at(-1)!.resolve(configuration([{ ...profile, name: '重命名', apiKeyConfigured: false }])); await pending
  assert.equal(h.models.selectedProfile.value?.apiKeyConfigured, false)
  assert.equal(h.models.editor.clearApiKey, false)
})

test('changing the origin cannot reuse a stored secret for saving or discovery', async t => {
  const h = mountSettings(t); await h.load()
  h.models.editor.baseUrl = 'https://another.example.test/v1'
  const before = h.calls.length
  await h.models.saveProfile(); await h.models.probeModels()
  assert.equal(h.calls.length, before)
  assert.match(h.models.error.value, /密钥/)
  h.models.editor.clearApiKey = true
  const probe = h.models.probeModels()
  assert.deepEqual(h.calls.at(-1)!.body, { baseUrl: 'https://another.example.test/v1' })
  h.calls.at(-1)!.resolve({ ok: true, models: ['new-model'], message: '读取成功' }); await probe
  assert.deepEqual(h.models.probe.value?.models, ['new-model'])
  h.models.editor.clearApiKey = false; h.models.editor.apiKey = 'dummy-reentered-secret'
  const saving = h.models.saveProfile()
  assert.deepEqual(h.calls.at(-1)!.body, { name: '工作连接', baseUrl: 'https://another.example.test/v1', model: 'manual-model', protocol: 'chat-completions', apiKey: 'dummy-reentered-secret', contextTokens: 100000, pricing: { inputUsdPerMillionTokens: null, outputUsdPerMillionTokens: null }, lowCostModel: null, lowCostContextTokens: null, lowCostPricing: null, useLowCostModelForReadOnly: false })
  h.calls.at(-1)!.resolve(configuration([{ ...profile, baseUrl: 'https://another.example.test/v1' }])); await saving
  assert.equal(h.models.editor.apiKey, '')
})

test('unsupported discovery and network failures keep manual model IDs usable', async t => {
  const h = mountSettings(t); await h.load()
  let pending = h.models.probeModels()
  assert.deepEqual(h.calls.at(-1)!.body, { profileId: 'primary', baseUrl: 'https://api.example.test/v1' })
  assert.equal(h.calls.at(-1)!.path, '/api/model-config/models')
  assert.equal(h.calls.at(-1)!.method, 'POST')
  h.calls.at(-1)!.resolve({ ok: false, models: [], message: '此服务不支持模型列表，请手动填写模型 ID。' }); await pending
  assert.equal(h.models.probe.value?.ok, false)
  assert.equal(h.models.editor.model, 'manual-model')
  h.models.editor.model = 'another-manual-id'
  pending = h.models.probeModels(); h.calls.at(-1)!.reject(new TypeError('连接已断开')); await pending
  assert.match(h.models.probeError.value, /连接已断开/)
  assert.equal(h.models.editor.model, 'another-manual-id')
  const save = h.models.saveProfile()
  assert.equal((h.calls.at(-1)!.body as { model: string }).model, 'another-manual-id')
  h.calls.at(-1)!.resolve(configuration([{ ...profile, model: 'another-manual-id' }])); await save
})

test('late model discovery cannot populate another profile or changed connection details', async t => {
  const h = mountSettings(t); await h.load(configuration([profile, environment]))
  let pending = h.models.probeModels(); const old = h.calls.at(-1)!
  h.models.selectProfile('environment')
  old.resolve({ ok: true, models: ['wrong-profile-model'], message: 'Old response' }); await pending
  assert.equal(h.models.probe.value, null); assert.equal(h.models.probing.value, false)
  h.models.selectProfile('primary')
  pending = h.models.probeModels()
  h.models.editor.baseUrl = 'https://api.example.test/other-v1'; await nextTick()
  h.calls.at(-1)!.resolve({ ok: true, models: ['old-endpoint-model'], message: 'Old response' }); await pending
  assert.equal(h.models.probe.value, null)
})

test('activation and deletion follow server selection without optimistic readiness or fallback', async t => {
  const h = mountSettings(t); await h.load(configuration([profile, environment], null))
  let pending = h.models.activateProfile('primary')
  assert.equal(h.models.config.value!.activeProfileId, null)
  assert.deepEqual(h.calls.at(-1)!.body, { activeProfileId: 'primary' })
  h.calls.at(-1)!.resolve({ error: '此连接不可用' }, 400); await pending
  assert.equal(h.models.config.value!.activeProfileId, null); assert.equal(h.saves(), 0)
  pending = h.models.activateProfile('primary'); h.calls.at(-1)!.resolve(configuration([profile, environment], 'primary')); await pending
  assert.equal(h.models.config.value!.activeProfileId, 'primary')
  pending = h.models.deleteProfile()
  assert.equal(h.calls.at(-1)!.path, '/api/model-config/profiles/primary'); assert.equal(h.calls.at(-1)!.method, 'DELETE')
  h.calls.at(-1)!.resolve(configuration([environment], null)); await pending
  assert.equal(h.models.config.value!.activeProfileId, null)
  assert.equal(h.calls.filter(call => call.method === 'PATCH').length, 2)
})

test('environment entries stay read only while discovery and explicit selection remain available', async t => {
  const h = mountSettings(t); await h.load(configuration([environment]))
  h.models.editor.name = 'Cannot save'; const before = h.calls.length
  await h.models.saveProfile(); await h.models.deleteProfile()
  assert.equal(h.calls.length, before)
  assert.equal(h.models.readOnly.value, true)
  const pending = h.models.probeModels()
  assert.deepEqual(h.calls.at(-1)!.body, { profileId: 'environment' })
  h.calls.at(-1)!.resolve({ ok: true, models: ['environment-model'], message: '读取成功' }); await pending
  assert.deepEqual(h.models.probe.value?.models, ['environment-model'])
})

test('role model overrides trim explicit IDs and preserve edits after a failed save', async t => {
  const h = mountSettings(t); await h.load()
  h.models.roles.archivistModel = ' memory-small '; h.models.roles.toolsmithModel = '  '
  let pending = h.models.saveRoles()
  assert.equal(h.calls.at(-1)!.path, '/api/model-config')
  assert.deepEqual(h.calls.at(-1)!.body, { archivistModel: 'memory-small', toolsmithModel: '', childAnalysisModel: '' })
  h.calls.at(-1)!.resolve({ error: '无法保存配置' }, 500); await pending
  assert.equal(h.models.roles.archivistModel, ' memory-small '); assert.equal(h.models.rolesDirty.value, true)
  pending = h.models.saveRoles()
  h.calls.at(-1)!.resolve({ ...configuration(), archivistModel: 'memory-small' }); await pending
  assert.equal(h.models.roles.archivistModel, 'memory-small'); assert.equal(h.models.rolesDirty.value, false)
})

test('child analysis model role loads and saves edits through the existing API profile configuration', async t => {
  const h = mountSettings(t); await h.load({ ...configuration(), childAnalysisModel: 'child-analysis-before' })
  assert.equal(h.models.roles.childAnalysisModel, 'child-analysis-before')
  h.models.roles.childAnalysisModel = ' child-analysis-after '
  assert.equal(h.models.rolesDirty.value, true)
  const pending = h.models.saveRoles()
  assert.deepEqual(h.calls.at(-1)!.body, { archivistModel: '', toolsmithModel: '', childAnalysisModel: 'child-analysis-after' })
  h.calls.at(-1)!.resolve({ ...configuration(), childAnalysisModel: 'child-analysis-after' }); await pending
  assert.equal(h.models.roles.childAnalysisModel, 'child-analysis-after')
  assert.equal(h.models.rolesDirty.value, false)
  assert.equal(h.calls.filter(call => call.path === '/api/model-config/profiles').length, 0, 'role selection must reuse the current provider profile')
})

test('older public configurations without child analysis role display an empty fallback', async t => {
  const h = mountSettings(t)
  const older = configuration() as ModelConfiguration & { childAnalysisModel?: string }
  delete older.childAnalysisModel
  await h.load(older)
  assert.equal(h.models.roles.childAnalysisModel, '')
  assert.equal(h.models.rolesDirty.value, false)
})

test('invalid child analysis model IDs stay in the editor and are not submitted', async t => {
  const h = mountSettings(t); await h.load()
  for (const childModel of ['-private', 'bad\nmodel', 'x'.repeat(129)]) {
    h.models.roles.childAnalysisModel = childModel
    await h.models.saveRoles()
  }
  assert.equal(h.calls.filter(call => call.method === 'PATCH').length, 0)
  assert.equal(h.models.rolesDirty.value, true)
  assert.match(h.models.error.value, /连字符|128|控制/)
})

test('failed saves do not expose a replacement secret in displayed errors', async t => {
  const h = mountSettings(t); await h.load()
  h.models.editor.apiKey = 'dummy-private-key'
  const pending = h.models.saveProfile()
  h.calls.at(-1)!.resolve({ error: 'Rejected dummy-private-key' }, 400); await pending
  assert.equal(h.models.error.value.includes('dummy-private-key'), false)
  assert.equal(h.models.editor.apiKey, 'dummy-private-key')
  assert.equal(h.saves(), 0)
})

test('execution defaults save all explicit choices and adopt only server confirmation', async t => {
  const h = mountSettings(t)
  assert.equal(h.defaults.draft.defaultEngineId, 'auto'); assert.equal(h.defaults.draft.defaultTimeoutSeconds, 600)
  Object.assign(h.defaults.draft, { defaultEngineId: 'openai', defaultTimeoutSeconds: 42, codexModel: ' custom-codex ' })
  const pending = h.defaults.save()
  assert.deepEqual(h.calls.at(-1)!.body, { maxParallel: 2, autoArchiveDays: 7, codexModel: 'custom-codex', claudeModel: '', geminiModel: '', deepseekModel: '', delegationEngines: [], maxCollaborationTasks: 0, delegationTokenBudget: 0, defaultEngineId: 'openai', defaultTimeoutSeconds: 42 })
  assert.equal(h.defaults.dirty.value, true); assert.equal(h.saves(), 0)
  h.calls.at(-1)!.resolve({ ...settings, codexModel: 'custom-codex', defaultEngineId: 'openai', defaultTimeoutSeconds: 42 }); await pending
  assert.equal(h.defaults.dirty.value, false); assert.equal(h.defaults.draft.defaultEngineId, 'openai'); assert.equal(h.saves(), 1)
})

test('native models, explicit delegation permissions and zero task cap survive a confirmed defaults save', async t => {
  const h = mountSettings(t)
  assert.deepEqual(h.defaults.draft.delegationEngines, [])
  Object.assign(h.defaults.draft, { defaultEngineId: 'claude', claudeModel: ' claude-fixture ', geminiModel: 'gemini-fixture', deepseekModel: 'dsh-fixture', delegationEngines: ['gemini', 'deepseek'], maxParallel: 16, maxCollaborationTasks: 0, delegationTokenBudget: 75000 })
  const saving = h.defaults.save()
  assert.equal(h.calls.length, 1)
  const body = h.calls[0]!.body as Partial<AppSettings>
  assert.equal(body.claudeModel, 'claude-fixture'); assert.equal(body.maxParallel, 16)
  assert.equal(body.maxCollaborationTasks, 0); assert.equal(body.delegationTokenBudget, 75000)
  assert.deepEqual(body.delegationEngines, ['gemini', 'deepseek'])
  h.calls[0]!.resolve({ ...settings, ...body }); await saving
  assert.equal(h.defaults.dirty.value, false)
  h.defaults.draft.delegationEngines.push('codex')
  assert.equal(h.defaults.dirty.value, true, 'permission edits must not mutate the confirmed baseline')
})

test('native defaults accept 200 characters after trimming external spaces', async t => {
  const h = mountSettings(t)
  h.defaults.draft.geminiModel = ' ' + 'm'.repeat(200) + ' '
  const saving = h.defaults.save()
  assert.equal(h.calls.length, 1)
  const body = h.calls[0]!.body as Partial<AppSettings>
  assert.equal(body.geminiModel, 'm'.repeat(200))
  h.calls[0]!.resolve({ ...settings, ...body }); await saving
  assert.equal(h.defaults.dirty.value, false)
})

test('invalid native model, concurrency, delegation cap and token budget never leave the defaults editor', async t => {
  const h = mountSettings(t)
  for (const value of [0, 17, 1.2]) { h.defaults.draft.maxParallel = value; await h.defaults.save() }
  h.defaults.draft.maxParallel = 8
  for (const value of [-1, Number.MAX_SAFE_INTEGER + 1, 1.2]) { h.defaults.draft.maxCollaborationTasks = value; await h.defaults.save() }
  h.defaults.draft.maxCollaborationTasks = 0
  for (const value of [-1, 10000001, 1.2]) { h.defaults.draft.delegationTokenBudget = value; await h.defaults.save() }
  h.defaults.draft.delegationTokenBudget = 0
  for (const model of ['-unsafe', 'bad\nmodel', 'bad model', 'x'.repeat(201)]) {
    h.defaults.draft.claudeModel = model
    const saving = h.defaults.save()
    assert.equal(h.calls.length, 0)
    await saving
  }
  assert.equal(h.calls.length, 0)
  assert.equal(h.defaults.dirty.value, true)
})

test('invalid timeout never reaches the server and a failed defaults save retains the draft', async t => {
  const h = mountSettings(t)
  for (const timeout of [0, 1.5, 3601]) { h.defaults.draft.defaultTimeoutSeconds = timeout; await h.defaults.save() }
  assert.equal(h.calls.length, 0); assert.match(h.defaults.error.value, /1.*3600/)
  h.defaults.draft.defaultTimeoutSeconds = 60
  const pending = h.defaults.save(); h.calls.at(-1)!.resolve({ error: '设置未保存' }, 500); await pending
  assert.equal(h.defaults.draft.defaultTimeoutSeconds, 60); assert.equal(h.defaults.dirty.value, true); assert.equal(h.saves(), 0)
})

test('saving an already normalized numeric default clears its unsaved state', async t => {
  const h = mountSettings(t)
  h.defaults.draft.defaultTimeoutSeconds = 90
  assert.equal(h.defaults.dirty.value, true)
  const pending = h.defaults.save()
  h.calls.at(-1)!.resolve({ ...settings, defaultEngineId: 'auto', defaultTimeoutSeconds: 90 }); await pending
  assert.equal(h.defaults.dirty.value, false)
  assert.equal(h.defaults.notice.value.length > 0, true)
})

test('a late refresh cannot restore a deleted connection or overwrite a dirty model edit', async t => {
  const h = mountSettings(t); await h.load()
  const refreshing = h.models.refresh(), refreshCall = h.calls.at(-1)!
  const deleting = h.models.deleteProfile()
  h.calls.at(-1)!.resolve(configuration([], null)); await deleting
  refreshCall.resolve(configuration()); await refreshing
  assert.deepEqual(h.models.config.value?.profiles, [])
  await h.load()
  h.models.editor.model = 'unsaved-model'
  const nextRefresh = h.models.refresh()
  h.calls.at(-1)!.resolve(configuration([{ ...profile, name: 'Updated by another device' }])); await nextRefresh
  assert.equal(h.models.editor.model, 'unsaved-model')
  assert.equal(h.models.editorDirty.value, true)
})

test('a failed initial configuration load can retry without claiming a saved connection', async t => {
  const h = mountSettings(t)
  let pending = h.models.refresh()
  h.calls.at(-1)!.resolve({ error: '主机暂时离线' }, 503); await pending
  assert.equal(h.models.config.value, null); assert.equal(h.models.loading.value, false)
  assert.match(h.models.error.value, /离线/)
  pending = h.models.refresh(); h.calls.at(-1)!.resolve(configuration([environment])); await pending
  assert.equal(h.models.error.value, ''); assert.equal(h.models.selectedProfile.value?.source, 'environment')
  assert.equal(h.saves(), 0)
})

test('profile editor saves context size, pricing and an explicit low-cost read-only model', async t => {
  const h = mountSettings(t); await h.load()
  Object.assign(h.models.editor, {
    contextTokens: 64000,
    inputUsdPerMillionTokens: '1.25', outputUsdPerMillionTokens: '4.5',
    lowCostModel: 'fixture-cheap-model', lowCostContextTokens: '32000', lowCostInputUsdPerMillionTokens: '0.12', lowCostOutputUsdPerMillionTokens: '0.45',
    useLowCostModelForReadOnly: true,
  })
  const pending = h.models.saveProfile()
  assert.deepEqual(h.calls.at(-1)!.body, {
    name: '工作连接', baseUrl: 'https://api.example.test/v1', model: 'manual-model', protocol: 'chat-completions',
    contextTokens: 64000, pricing: { inputUsdPerMillionTokens: 1.25, outputUsdPerMillionTokens: 4.5 },
    lowCostModel: 'fixture-cheap-model', lowCostContextTokens: 32000, lowCostPricing: { inputUsdPerMillionTokens: 0.12, outputUsdPerMillionTokens: 0.45 },
    useLowCostModelForReadOnly: true,
  })
  const priced = { ...profile, contextTokens: 64000, pricing: { inputUsdPerMillionTokens: 1.25, outputUsdPerMillionTokens: 4.5 }, lowCostModel: 'fixture-cheap-model', lowCostContextTokens: 32000, lowCostPricing: { inputUsdPerMillionTokens: 0.12, outputUsdPerMillionTokens: 0.45 }, useLowCostModelForReadOnly: true }
  h.calls.at(-1)!.resolve(configuration([priced])); await pending
  assert.equal(h.models.editor.contextTokens, 64000)
  assert.equal(h.models.editor.inputUsdPerMillionTokens, '1.25')
  assert.equal(h.models.editor.useLowCostModelForReadOnly, true)
  assert.equal(h.models.editor.lowCostContextTokens, '32000')
  assert.equal(h.models.editorDirty.value, false)
})

test('invalid model limits and prices stay in the editor without sending a save request', async t => {
  const h = mountSettings(t); await h.load()
  Object.assign(h.models.editor, { contextTokens: 64000.5, inputUsdPerMillionTokens: '-1', outputUsdPerMillionTokens: '4' })
  await h.models.saveProfile()
  assert.equal(h.calls.filter(call => call.method === 'POST' || call.method === 'PATCH').length, 0)
  assert.equal(h.models.editorDirty.value, true)
  assert.match(h.models.error.value, /tokens|价格|费用|context/i)
})

test('backup channel selection is separately saved and requires explicit authorization', async t => {
  const backup = { ...profile, id: 'backup', name: '备用连接', model: 'backup-model', apiKeyConfigured: false }
  const h = mountSettings(t); await h.load(configuration([profile, backup], profile.id))
  Object.assign(h.models.backup, { backupProfileId: 'backup', allowReadOnlyBackup: true })
  assert.equal(h.models.backupDirty.value, true)
  const pending = h.models.saveBackupSettings()
  assert.equal(h.calls.at(-1)!.path, '/api/model-config')
  assert.deepEqual(h.calls.at(-1)!.body, { backupProfileId: 'backup', allowReadOnlyBackup: true })
  h.calls.at(-1)!.resolve({ ...configuration([profile, backup], profile.id), backupProfileId: 'backup', allowReadOnlyBackup: true }); await pending
  assert.equal(h.models.backup.backupProfileId, 'backup')
  assert.equal(h.models.backup.allowReadOnlyBackup, true)
  assert.equal(h.models.backupDirty.value, false)
})

test('numeric number-input values are normalized before pricing and low-cost saves', async t => {
  const h = mountSettings(t); await h.load()
  Object.assign(h.models.editor as unknown as Record<string, unknown>, {
    inputUsdPerMillionTokens: 1.25, outputUsdPerMillionTokens: 4.5,
    lowCostModel: 'fixture-cheap-model', lowCostContextTokens: 32000,
    lowCostInputUsdPerMillionTokens: 0.12, lowCostOutputUsdPerMillionTokens: 0.45,
  })
  const pending = h.models.saveProfile()
  assert.deepEqual(h.calls.at(-1)!.body, {
    name: '工作连接', baseUrl: 'https://api.example.test/v1', model: 'manual-model', protocol: 'chat-completions',
    contextTokens: 100000, pricing: { inputUsdPerMillionTokens: 1.25, outputUsdPerMillionTokens: 4.5 },
    lowCostModel: 'fixture-cheap-model', lowCostContextTokens: 32000, lowCostPricing: { inputUsdPerMillionTokens: 0.12, outputUsdPerMillionTokens: 0.45 },
    useLowCostModelForReadOnly: false,
  })
  h.calls.at(-1)!.resolve(configuration([{ ...profile, pricing: { inputUsdPerMillionTokens: 1.25, outputUsdPerMillionTokens: 4.5 }, lowCostModel: 'fixture-cheap-model', lowCostContextTokens: 32000, lowCostPricing: { inputUsdPerMillionTokens: 0.12, outputUsdPerMillionTokens: 0.45 } }])); await pending
  assert.equal(h.models.editorDirty.value, false)
})

test('server-cleared backup settings are adopted after activation and deletion', async t => {
  const backupProfile = { ...profile, id: 'backup', name: '备用连接', model: 'backup-model' }
  const initial = configuration([profile, backupProfile], profile.id)
  const h = mountSettings(t); await h.load({ ...initial, backupProfileId: 'backup', allowReadOnlyBackup: true })
  let pending = h.models.activateProfile('backup')
  h.calls.at(-1)!.resolve({ ...initial, activeProfileId: 'backup', backupProfileId: null, allowReadOnlyBackup: false }); await pending
  assert.equal(h.models.backup.backupProfileId, '')
  assert.equal(h.models.backup.allowReadOnlyBackup, false)

  await h.models.selectProfile('primary')
  await h.models.selectProfile('backup')
  pending = h.models.deleteProfile()
  h.calls.at(-1)!.resolve(configuration([profile], 'primary')); await pending
  assert.equal(h.models.backup.backupProfileId, '')
  assert.equal(h.models.backup.allowReadOnlyBackup, false)
})

test('generation validation only sends a profile selector after the explicit check action', async t => {
  const h = mountSettings(t); await h.load()
  assert.equal(h.calls.length, 1)
  assert.equal(h.models.canCheckGeneration.value, true)
  const probing = h.models.probeModels()
  h.calls.at(-1)!.resolve({ ok: true, models: ['manual-model'], message: '目录已读取' }); await probing
  assert.equal(h.calls.some(call => call.path.endsWith('/check-generation')), false)
  const pending = h.models.checkGeneration()
  assert.equal(h.calls.at(-1)!.path, '/api/model-config/check-generation')
  assert.equal(h.calls.at(-1)!.method, 'POST')
  assert.deepEqual(h.calls.at(-1)!.body, { profileId: 'primary' })
  assert.equal(h.models.checkingGeneration.value, true)
  await h.models.checkGeneration()
  assert.equal(h.calls.filter(call => call.path.endsWith('/check-generation')).length, 1)
  h.calls.at(-1)!.resolve({ ok: true, message: '生成验证通过' }); await pending
  assert.equal(h.models.generationCheck.value?.ok, true)
  assert.equal(h.models.probe.value?.ok, true)
  assert.equal(h.models.checkingGeneration.value, false)
  assert.equal(h.saves(), 0)
})

test('an edited model reuses only its own saved key, and environment credentials stay read-only', async t => {
  const h = mountSettings(t); await h.load(configuration([profile, environment], 'primary'))
  h.models.editor.model = 'unsaved-model'
  const checking = h.models.checkGeneration()
  assert.deepEqual(h.calls.at(-1)!.body, { profileId: profile.id, baseUrl: profile.baseUrl, model: 'unsaved-model', protocol: profile.protocol })
  h.calls.at(-1)!.resolve({ ok: true, message: '成功' }); await checking
  h.models.editor.baseUrl = 'https://elsewhere.example.test/'
  await h.models.checkGeneration()
  assert.equal(h.calls.length, 2)
  h.models.selectProfile('environment')
  await h.models.checkGeneration()
  assert.equal(h.calls.length, 2)
  await h.load(configuration([environment], 'environment'))
  const pending = h.models.checkGeneration()
  assert.deepEqual(h.calls.at(-1)!.body, { profileId: 'environment' })
  h.calls.at(-1)!.resolve({ ok: true, message: '生成验证通过' }); await pending
  await h.load(configuration([{ ...profile, apiKeyConfigured: false }], 'primary'))
  assert.equal(h.models.canCheckGeneration.value, false)
  await h.models.checkGeneration()
  assert.equal(h.calls.filter(call => call.path.endsWith('/check-generation')).length, 1)
})

test('testing a new connection needs no name, save or activation and never sends a second request', async t => {
  const h = mountSettings(t); await h.load(configuration([]))
  Object.assign(h.models.editor, { baseUrl: profile.baseUrl, model: ' typed ', protocol: 'responses', apiKey: 'dummy-key' })
  const checking = h.models.checkGeneration()
  assert.equal(h.calls.at(-1)!.path, '/api/model-config/test-connection')
  assert.deepEqual(h.calls.at(-1)!.body, { baseUrl: profile.baseUrl, protocol: 'responses', model: 'typed', apiKey: 'dummy-key' })
  await h.models.checkGeneration(); await h.models.probeModels()
  assert.equal(h.calls.length, 2)
  h.calls.at(-1)!.resolve({ ok: false, message: 'HTTP 401 dummy-key' }); await checking
  assert.doesNotMatch(h.models.generationCheck.value!.message, /dummy-key/)
  assert.equal(h.models.editorDirty.value, true)
  assert.equal(h.saves(), 0)
})

test('model choices stay available after saving and enabling the same connection, until the address or key changes', async t => {
  const h = mountSettings(t); await h.load(configuration([]))
  Object.assign(h.models.editor, { baseUrl: profile.baseUrl, model: profile.model, apiKey: 'dummy-discovery-key' })
  const listing = h.models.probeModels()
  const models = [profile.model, 'other-model']
  h.calls.at(-1)!.resolve({ ok: true, models, message: 'ok' }); await listing
  const testRequest = h.models.checkGeneration()
  h.calls.at(-1)!.resolve({ ok: true, message: 'ok' }); await testRequest
  h.models.editor.name = '工作连接'
  assert.equal(h.models.generationCheck.value?.ok, true)
  const save = h.models.saveProfile()
  h.calls.at(-1)!.resolve(configuration([profile], null)); await save
  assert.deepEqual(h.models.probe.value?.models, models)
  const enable = h.models.activateProfile(profile.id)
  h.calls.at(-1)!.resolve(configuration()); await enable
  assert.deepEqual(h.models.probe.value?.models, models)
  assert.equal(h.calls.filter(item => item.path.endsWith('/models')).length, 1)
  h.models.editor.apiKey = 'dummy-changed-key'
  assert.equal(h.models.probe.value, null)
})

test('late generation validation cannot mark a different connection or changed model as verified', async t => {
  const h = mountSettings(t); await h.load(configuration([profile, environment], 'primary'))
  let pending = h.models.checkGeneration(), old = h.calls.at(-1)!
  h.models.selectProfile('environment')
  old.resolve({ ok: true, message: '旧连接通过' }); await pending
  assert.equal(h.models.generationCheck.value, null)
  assert.equal(h.models.checkingGeneration.value, false)
  h.models.selectProfile('primary')
  pending = h.models.checkGeneration(); old = h.calls.at(-1)!
  h.models.editor.model = 'changed-model'
  old.resolve({ ok: true, message: '旧模型通过' }); await pending
  assert.equal(h.models.generationCheck.value, null)
})

test('a failed generation validation does not claim discovery, mutate selection or retry', async t => {
  const h = mountSettings(t); await h.load()
  const pending = h.models.checkGeneration()
  h.calls.at(-1)!.resolve({ ok: false, message: '生成验证失败（HTTP 403）。' }); await pending
  assert.equal(h.models.generationCheck.value?.ok, false)
  assert.equal(h.models.probe.value, null)
  assert.equal(h.models.config.value!.activeProfileId, 'primary')
  assert.equal(h.calls.filter(call => call.path.endsWith('/check-generation')).length, 1)
  assert.equal(h.saves(), 0)
})

test('model settings retain independent test and real conversation successes after a failed test and refresh', async t => {
  const h = mountSettings(t)
  const data = { ...configuration(), connectionStatus: [{ profileId: profile.id, baseUrl: profile.baseUrl, model: profile.model, protocol: profile.protocol, lastTestSuccessAt: '2026-12-17T10:00:00.000Z', lastConversationSuccessAt: '2026-12-17T11:00:00.000Z' }] }
  await h.load(data)
  assert.equal(h.models.selectedConnectionStatus.value?.lastTestSuccessAt, '2026-12-17T10:00:00.000Z')
  assert.equal(h.models.selectedConnectionStatus.value?.lastConversationSuccessAt, '2026-12-17T11:00:00.000Z')
  const pending = h.models.checkGeneration()
  h.calls.at(-1)!.resolve({ ok: false, message: '生成验证超时，30 秒内未收到完整回复。可以稍后再试。' }); await pending
  assert.equal(h.models.generationCheck.value?.ok, false)
  assert.equal(h.models.selectedConnectionStatus.value?.lastTestSuccessAt, '2026-12-17T10:00:00.000Z')
  await h.load(data)
  assert.equal(h.models.selectedConnectionStatus.value?.lastConversationSuccessAt, '2026-12-17T11:00:00.000Z')
  h.models.editor.model = 'different-model'
  assert.equal(h.models.selectedConnectionStatus.value, null)
  h.models.editor.model = profile.model
  assert.equal(h.models.selectedConnectionStatus.value?.lastTestSuccessAt, '2026-12-17T10:00:00.000Z')
  h.models.editor.baseUrl = 'https://another.example.test/v1'
  assert.equal(h.models.selectedConnectionStatus.value, null)
})

test('listing models cannot record a generation success and a later failure retains the successful short test time', async t => {
  const h = mountSettings(t); await h.load()
  const listing = h.models.probeModels()
  h.calls.at(-1)!.resolve({ ok: true, models: [profile.model], message: 'Model discovery completed.' }); await listing
  assert.equal(h.models.selectedConnectionStatus.value, null)
  let pending = h.models.checkGeneration()
  h.calls.at(-1)!.resolve({ ok: true, message: '生成验证成功。' }); await pending
  const successfulAt = h.models.selectedConnectionStatus.value?.lastTestSuccessAt
  assert.ok(successfulAt && Number.isFinite(Date.parse(successfulAt)))
  assert.equal(h.models.selectedConnectionStatus.value?.lastConversationSuccessAt, undefined)
  pending = h.models.checkGeneration()
  h.calls.at(-1)!.resolve({ ok: false, message: '请求受限（HTTP 429）。' }); await pending
  assert.equal(h.models.selectedConnectionStatus.value?.lastTestSuccessAt, successfulAt)
  h.models.selectProfile(null); h.models.selectProfile(profile.id)
  assert.equal(h.models.selectedConnectionStatus.value?.lastTestSuccessAt, successfulAt)
})

test('a successful test uses server connection evidence without replacing its time with the browser clock', async t => {
  const h = mountSettings(t); await h.load()
  const pending = h.models.checkGeneration()
  h.calls.at(-1)!.resolve({ ok: true, message: '生成验证成功。', connectionStatus: [{
    profileId: profile.id, baseUrl: profile.baseUrl, model: profile.model, protocol: profile.protocol,
    lastTestSuccessAt: '2026-12-17T10:00:00.000Z', lastConversationSuccessAt: '2026-12-17T09:00:00.000Z',
  }] }); await pending
  assert.equal(h.models.selectedConnectionStatus.value?.lastTestSuccessAt, '2026-12-17T10:00:00.000Z')
  assert.equal(h.models.selectedConnectionStatus.value?.lastConversationSuccessAt, '2026-12-17T09:00:00.000Z')
  assert.equal(h.calls.filter(call => call.path.endsWith('/check-generation')).length, 1)
})

test('a successful unsaved test keeps its server completion time without requiring persisted history', async t => {
  const h = mountSettings(t); await h.load(configuration([]))
  Object.assign(h.models.editor, { baseUrl: profile.baseUrl, model: profile.model, apiKey: 'dummy-draft-key' })
  const pending = h.models.checkGeneration()
  h.calls.at(-1)!.resolve({ ok: true, message: '生成验证成功。', completedAt: '2026-12-17T10:00:00.000Z', connectionStatus: [] }); await pending
  assert.equal(h.models.selectedConnectionStatus.value?.lastTestSuccessAt, '2026-12-17T10:00:00.000Z')
  assert.equal(h.models.selectedConnectionStatus.value?.lastConversationSuccessAt, undefined)
  assert.equal(h.models.config.value!.profiles.length, 0)
  assert.equal(h.saves(), 0)
})

test('a slow model can finish before the browser gives up, while a missing server result stays bounded', async t => {
  const h = mountSettings(t); await h.load()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.mock.method(AbortSignal, 'timeout', (ms: number) => {
    const timer = new AbortController()
    setTimeout(() => timer.abort(new DOMException('Timed out', 'TimeoutError')), ms)
    return timer.signal
  })
  const listing = h.models.probeModels(), directory = h.calls.at(-1)!
  t.mock.timers.tick(15_000)
  assert.equal(directory.signal?.aborted, true)
  directory.reject(directory.signal!.reason); await listing
  const active = h.models.checkGeneration(), first = h.calls.at(-1)!
  t.mock.timers.tick(18_000)
  assert.equal(first.signal?.aborted, false)
  first.resolve({ ok: true, message: '收到完整回复' }); await active
  assert.equal(h.models.generationCheck.value?.ok, true)
  h.models.editor.model = 'edited-model'
  const draft = h.models.checkGeneration(), second = h.calls.at(-1)!
  t.mock.timers.tick(30_000)
  assert.equal(second.signal?.aborted, false)
  t.mock.timers.tick(5_000)
  assert.equal(second.signal?.aborted, true)
  second.reject(second.signal!.reason); await draft
  assert.match(h.models.generationError.value, /超时/)
  assert.equal(h.models.checkingGeneration.value, false)
  assert.equal(h.calls.length, 4)
})

test('the client reports a generation response timeout and local authentication failure without another model request', async t => {
  const h = mountSettings(t); await h.load()
  let pending = h.models.checkGeneration()
  h.calls.at(-1)!.reject(new DOMException('The operation timed out.', 'TimeoutError')); await pending
  assert.match(h.models.generationError.value, /超时/)
  assert.equal(h.models.selectedConnectionStatus.value, null)
  pending = h.models.checkGeneration()
  h.calls.at(-1)!.resolve({ error: 'dummy-key hidden details' }, 401); await pending
  assert.match(h.models.generationError.value, /登录|鉴权|认证/)
  assert.doesNotMatch(h.models.generationError.value, /dummy-key|hidden details/)
  assert.equal(h.calls.filter(call => call.path.endsWith('/check-generation')).length, 2)
})
