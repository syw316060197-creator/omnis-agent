import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { setImmediate as immediate } from 'node:timers/promises'
import { Repository } from '../src/server/repository.js'
import { Scheduler } from '../src/server/queue.js'
import type { EngineAdapter } from '../src/server/engines.js'
import { unknownUsage } from '../src/server/errors.js'
import { listenHttp } from '../src/server/http-port.js'

async function load() {
  const module = await import('../src/server/model-config.js').catch(() => null)
  assert.ok(module?.ModelConfigStore, 'Persistent model configuration must be implemented')
  return module
}
function environment(values: Record<string, string> = {}) {
  const next = { OMNIS_API_BASE_URL: '', OMNIS_API_KEY: '', OMNIS_MODEL: '', OMNIS_ARCHIVIST_MODEL: '', ...values }
  const previous = Object.fromEntries(Object.keys(next).map(key => [key, process.env[key]]))
  Object.assign(process.env, next)
  return () => { for (const [key, value] of Object.entries(previous)) if (value === undefined) delete process.env[key]; else process.env[key] = value }
}
async function fixture(values: Record<string, string> = {}) {
  const restore = environment(values), directory = await mkdtemp(join(tmpdir(), 'omnis-model-settings-'))
  try {
    const { ModelConfigStore } = await load(), store = await ModelConfigStore.open(directory)
    return { directory, store, ModelConfigStore, async close() { restore(); await rm(directory, { recursive: true, force: true }) } }
  } catch (error) { restore(); await rm(directory, { recursive: true, force: true }); throw error }
}
const draft = (name = 'Local fixture') => ({ name, baseUrl: 'http://127.0.0.1:12345/v1', model: 'fixture-model' })
async function localServer(handler: (request: IncomingMessage, response: ServerResponse) => void) {
  const server = createServer(handler)
  await listenHttp(server, 0, '127.0.0.1')
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, async close() { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) } }
}

test('save and activate selects only the new keyed profile in the same write and persists it', async () => {
  const f = await fixture()
  try {
    const first = await f.store.create({ ...draft('Only saved'), apiKey: 'dummy-inactive-key' })
    assert.equal(first.activeProfileId, null)
    await assert.rejects(f.store.create({ ...draft(), activate: true }), /apiKey/i)
    await assert.rejects(f.store.create({ ...draft(), activate: 'true', apiKey: 'dummy-invalid-key' }), /activate/i)
    assert.deepEqual(f.store.view(), first)
    const active = await f.store.create({ ...draft('For chat'), apiKey: 'dummy-activated-key', activate: true })
    assert.equal(active.activeProfileId, active.profiles[1].id)
    assert.equal((await f.ModelConfigStore.open(f.directory)).active()?.profileId, active.profiles[1].id)
    assert.equal((await f.store.create({ ...draft('Another draft'), activate: false })).activeProfileId, active.profiles[1].id)
  } finally { await f.close() }
})

test('unedited Archivist environment model initializes role settings and an explicit saved blank wins after restart', async () => {
  const f = await fixture({ OMNIS_ARCHIVIST_MODEL: 'legacy-summary-fixture' })
  try {
    assert.equal(f.store.view().archivistModel, 'legacy-summary-fixture')
    await f.store.configure({ archivistModel: '' })
    assert.equal((await f.ModelConfigStore.open(f.directory)).view().archivistModel, '')
    process.env.OMNIS_ARCHIVIST_MODEL = 'x'.repeat(201)
    assert.equal((await f.ModelConfigStore.open(f.directory)).view().archivistModel, '', 'saved role settings ignore later ambient defaults')
  } finally { await f.close() }
})

test('child analysis role model persists independently of provider profiles and migrates old files to the empty fallback', async () => {
  const f = await fixture()
  try {
    await writeFile(join(f.directory, 'model-config.json'), JSON.stringify({ version: 1, profiles: [], archivistModel: '', toolsmithModel: '' }))
    const { ModelConfigStore } = await import('../src/server/model-config.js')
    const old = await ModelConfigStore.open(f.directory)
    assert.equal(old.view().childAnalysisModel, '')
    const saved = await old.configure({ childAnalysisModel: '  child-analysis-v2  ' })
    assert.equal(saved.childAnalysisModel, 'child-analysis-v2')
    const restarted = await ModelConfigStore.open(f.directory)
    assert.equal(restarted.view().childAnalysisModel, 'child-analysis-v2')
    assert.deepEqual(restarted.view().profiles, [], 'the role override must not create another provider profile')
    await restarted.configure({ childAnalysisModel: '' })
    assert.equal((await ModelConfigStore.open(f.directory)).view().childAnalysisModel, '')
  } finally { await f.close() }
})

test('child analysis model IDs reject whitespace-only, controls, leading hyphens, and values over 128 characters', async () => {
  const f = await fixture()
  try {
    assert.equal((await f.store.configure({ childAnalysisModel: '  ' })).childAnalysisModel, '')
    for (const childAnalysisModel of ['-private', ' model\nname', 'bad\u007fvalue', 'x'.repeat(129)]) {
      await assert.rejects(f.store.configure({ childAnalysisModel }), /childAnalysisModel/i, JSON.stringify(childAnalysisModel))
      assert.equal(f.store.view().childAnalysisModel, '')
    }
    assert.equal((await f.store.configure({ childAnalysisModel: '  compatible-child-model  ' })).childAnalysisModel, 'compatible-child-model')
  } finally { await f.close() }
})

test('a URL whose canonical encoding exceeds the bound is rejected before it can make saved settings unreadable', async () => {
  const f = await fixture()
  try {
    await assert.rejects(f.store.create({ ...draft(), baseUrl: 'http://127.0.0.1:12345/' + '界'.repeat(300) }), /baseUrl/i)
    assert.equal((await f.ModelConfigStore.open(f.directory)).view().profiles.length, 0)
  } finally { await f.close() }
})

test('environment fallback is read-only and explicit disable and selection survive restart', async () => {
  const f = await fixture({ OMNIS_API_BASE_URL: 'http://127.0.0.1:12345/v1', OMNIS_API_KEY: 'dummy-env-secret', OMNIS_MODEL: 'env-model' })
  try {
    const initial = f.store.view(), env = initial.profiles[0]
    assert.equal(env.source, 'environment'); assert.equal(initial.activeProfileId, env.id)
    assert.equal(f.store.active()?.model, 'env-model')
    await assert.rejects(f.store.update(env.id, { name: 'Override environment' }), /read.only|environment/i)
    await assert.rejects(f.store.remove(env.id), /read.only|environment/i)
    await f.store.configure({ activeProfileId: null })
    assert.equal((await f.ModelConfigStore.open(f.directory)).active(), null)
    const saved = await f.store.create({ ...draft(), apiKey: 'dummy-saved-secret' }), id = saved.profiles.find(profile => profile.source === 'saved')!.id
    assert.equal(saved.activeProfileId, null, 'creating does not silently activate a profile')
    await f.store.configure({ activeProfileId: id, archivistModel: 'summary-model', toolsmithModel: 'forge-model' })
    const restarted = await f.ModelConfigStore.open(f.directory)
    assert.equal(restarted.active()?.apiKey, 'dummy-saved-secret')
    assert.equal(restarted.view().archivistModel, 'summary-model'); assert.equal(restarted.view().toolsmithModel, 'forge-model')
    await restarted.remove(id)
    assert.equal((await f.ModelConfigStore.open(f.directory)).active(), null, 'deleting active does not select environment')
  } finally { await f.close() }
})

test('API protocol defaults safely, persists per profile, and migrates old profiles to Chat Completions', async () => {
  const f = await fixture({ OMNIS_API_BASE_URL: 'http://127.0.0.1:12345/v1', OMNIS_API_KEY: 'dummy-env-protocol-key', OMNIS_MODEL: 'env-model', OMNIS_API_PROTOCOL: 'responses' })
  try {
    assert.equal(f.store.view().profiles[0].protocol, 'responses')
    assert.equal(f.store.active()?.protocol, 'responses')

    const defaults = await f.store.create({ ...draft(), apiKey: 'dummy-default-protocol-key' })
    const defaultProfile = defaults.profiles.find(profile => profile.source === 'saved')!
    assert.equal(defaultProfile.protocol, 'chat-completions')
    const responses = await f.store.create({ ...draft('Responses profile'), protocol: 'responses', apiKey: 'dummy-responses-profile-key' })
    const responsesProfile = responses.profiles.find(profile => profile.name === 'Responses profile')!
    await f.store.configure({ activeProfileId: responsesProfile.id })
    assert.equal(f.store.active()?.protocol, 'responses')
    await f.store.update(responsesProfile.id, { protocol: 'chat-completions' })
    assert.equal(f.store.active()?.protocol, 'chat-completions')
    await assert.rejects(f.store.update(responsesProfile.id, { protocol: 'unknown' }), /protocol/i)
    assert.equal((await f.ModelConfigStore.open(f.directory)).active()?.protocol, 'chat-completions')

    const legacy = await fixture()
    try {
      const oldProfile = await legacy.store.create({ ...draft('Legacy profile') })
      await legacy.store.configure({ activeProfileId: oldProfile.profiles[0].id })
      const file = join(legacy.directory, 'model-config.json')
      const saved = JSON.parse(await readFile(file, 'utf8'))
      delete saved.profiles[0].protocol
      await writeFile(file, JSON.stringify(saved))
      const migrated = await legacy.ModelConfigStore.open(legacy.directory)
      assert.equal(migrated.view().profiles[0].protocol, 'chat-completions')
      assert.equal(migrated.active()?.protocol, 'chat-completions')
    } finally { await legacy.close() }
  } finally { await f.close() }
})

test('profiles persist context limits, configured pricing and explicitly selected read-only low-cost models', async () => {
  const f = await fixture()
  try {
    const pricing = { inputUsdPerMillionTokens: 1.25, outputUsdPerMillionTokens: 4.5 }
    const lowCostPricing = { inputUsdPerMillionTokens: 0.12, outputUsdPerMillionTokens: 0.45 }
    const created = await f.store.create({
      ...draft(), apiKey: 'dummy-priced-profile-key', contextTokens: 64000, lowCostContextTokens: 32000,
      pricing, lowCostModel: 'fixture-cheap-model', lowCostPricing, useLowCostModelForReadOnly: true,
    })
    const profile = created.profiles[0]
    assert.equal(profile.contextTokens, 64000)
    assert.deepEqual(profile.pricing, pricing)
    assert.equal(profile.lowCostModel, 'fixture-cheap-model')
    assert.equal(profile.lowCostContextTokens, 32000)
    assert.deepEqual(profile.lowCostPricing, lowCostPricing)
    assert.equal(profile.useLowCostModelForReadOnly, true)
    await f.store.configure({ activeProfileId: profile.id })
    const active = f.store.active()!
    assert.equal(active.contextTokens, 64000)
    assert.deepEqual(active.pricing, pricing)
    assert.equal(active.lowCostModel, 'fixture-cheap-model')
    assert.equal(active.lowCostContextTokens, 32000)
    assert.deepEqual(active.lowCostPricing, lowCostPricing)
    assert.equal(active.useLowCostModelForReadOnly, true)

    const restarted = await f.ModelConfigStore.open(f.directory)
    assert.equal(restarted.view().profiles[0].contextTokens, 64000)
    assert.deepEqual(restarted.active()?.pricing, pricing)
    assert.equal(restarted.active()?.lowCostModel, 'fixture-cheap-model')
    assert.equal(restarted.active()?.lowCostContextTokens, 32000)
    assert.deepEqual(restarted.active()?.lowCostPricing, lowCostPricing)
    assert.equal(restarted.active()?.useLowCostModelForReadOnly, true)
  } finally { await f.close() }
})

test('backup routing requires a distinct configured profile and explicit read-only authorization', async () => {
  const f = await fixture()
  try {
    const primary = await f.store.create({ ...draft('Primary'), apiKey: 'dummy-primary-profile-key' })
    const backup = await f.store.create({ ...draft('Backup'), baseUrl: 'https://backup.example.test/v1', model: 'backup-model', apiKey: 'dummy-backup-profile-key' })
    const primaryId = primary.profiles[0].id, backupId = backup.profiles.find(profile => profile.id !== primaryId)!.id
    await f.store.configure({ activeProfileId: primaryId, backupProfileId: backupId, allowReadOnlyBackup: true })
    const runtime = f.store.active()!
    assert.equal(runtime.profileId, primaryId)
    assert.equal(runtime.allowReadOnlyBackup, true)
    assert.equal(runtime.backupProfile?.profileId, backupId)
    assert.equal(runtime.backupProfile?.apiKey, 'dummy-backup-profile-key')
    assert.equal(JSON.stringify(f.store.view()).includes('dummy-backup-profile-key'), false)

    await assert.rejects(f.store.configure({ backupProfileId: primaryId }), /distinct|different|active/i)
    await f.store.configure({ allowReadOnlyBackup: false })
    assert.equal(f.store.active()?.allowReadOnlyBackup, false)
    await f.store.remove(backupId)
    assert.equal(f.store.view().backupProfileId, null)
    assert.equal(f.store.active()?.backupProfile, null)
  } finally { await f.close() }
})

test('model settings reject invalid context limits, prices and enabled low-cost models without partial persistence', async () => {
  const f = await fixture()
  try {
    const invalid = [
      { ...draft(), contextTokens: 1023 },
      { ...draft(), contextTokens: 64000.5 },
      { ...draft(), contextTokens: 2000001 },
      { ...draft(), pricing: { inputUsdPerMillionTokens: -1, outputUsdPerMillionTokens: 2 } },
      { ...draft(), pricing: { inputUsdPerMillionTokens: 1, outputUsdPerMillionTokens: Number.POSITIVE_INFINITY } },
      { ...draft(), useLowCostModelForReadOnly: true },
      { ...draft(), lowCostModel: 'fixture-cheap-model', lowCostContextTokens: 2000001 },
      { ...draft(), lowCostModel: 'fixture-cheap-model', lowCostPricing: { inputUsdPerMillionTokens: 1, outputUsdPerMillionTokens: -1 } },
    ]
    for (const profile of invalid) await assert.rejects(f.store.create(profile), /contextTokens|pricing|lowCostModel|profile|read-only routing/i)
    assert.equal(f.store.view().profiles.length, 0)
    assert.equal((await f.ModelConfigStore.open(f.directory)).view().profiles.length, 0)
  } finally { await f.close() }
})

test('configured model rates estimate observed usage without turning unknown values into zero', async () => {
  const { estimateModelCostUsd } = await import('../src/shared/model-config.js')
  const pricing = { inputUsdPerMillionTokens: 1.25, outputUsdPerMillionTokens: 4.5 }
  assert.equal(estimateModelCostUsd?.({ inputTokens: 200000, outputTokens: 10000 }, pricing) ?? null, 0.295)
  assert.equal(estimateModelCostUsd?.({ inputTokens: null, outputTokens: 10000 }, pricing) ?? null, null)
  assert.equal(estimateModelCostUsd?.({ inputTokens: 200000, outputTokens: 10000 }, { ...pricing, outputUsdPerMillionTokens: null }) ?? null, null)
})

test('profile credentials are protected on disk and omitted from public mutation and read responses', async () => {
  const f = await fixture()
  try {
    const view = await f.store.create({ ...draft(), apiKey: 'dummy-dpapi-secret-界-123456789' })
    assert.equal(view.profiles[0].apiKeyConfigured, true)
    assert.equal(JSON.stringify(view).includes('dummy-dpapi-secret'), false)
    assert.equal('apiKey' in view.profiles[0], false)
    for (const name of await readdir(f.directory)) {
      const bytes = await readFile(join(f.directory, name))
      assert.equal(bytes.includes(Buffer.from('dummy-dpapi-secret')), false, name)
    }
    const reopened = await f.ModelConfigStore.open(f.directory)
    await reopened.configure({ activeProfileId: view.profiles[0].id })
    assert.equal(reopened.active()?.apiKey, 'dummy-dpapi-secret-界-123456789', 'real platform protection round-trips a Unicode dummy key')
    view.profiles[0].name = 'Mutated caller copy'
    assert.equal(f.store.view().profiles[0].name, 'Local fixture')
  } finally { await f.close() }
})

test('blank keys retain credentials, explicit clearing removes them, and origin changes require re-entry', async () => {
  const f = await fixture()
  try {
    const id = (await f.store.create({ ...draft(), apiKey: 'dummy-original-key' })).profiles[0].id
    await f.store.configure({ activeProfileId: id })
    await f.store.update(id, { name: 'Renamed', apiKey: '   ', baseUrl: 'http://127.0.0.1:12345/another' })
    assert.equal(f.store.active()?.apiKey, 'dummy-original-key')
    await assert.rejects(f.store.update(id, { baseUrl: 'http://127.0.0.1:12346/v1' }), /origin|re.enter|replace/i)
    assert.equal(f.store.active()?.baseUrl, 'http://127.0.0.1:12345/another')
    await f.store.update(id, { baseUrl: 'http://127.0.0.1:12346/v1', apiKey: 'dummy-replacement-key' })
    assert.equal(f.store.active()?.apiKey, 'dummy-replacement-key')
    await f.store.update(id, { clearApiKey: true })
    assert.equal(f.store.active()?.apiKey, '')
    assert.equal((await f.ModelConfigStore.open(f.directory)).view().profiles[0].apiKeyConfigured, false)
    assert.equal(f.store.redact('dummy-original-key dummy-replacement-key'), '[redacted] [redacted]', 'retired keys remain in process redaction for in-flight work')
  } finally { await f.close() }
})

test('invalid or oversized configuration is rejected without persisting partial state or revealing input', async () => {
  const f = await fixture()
  try {
    for (const baseUrl of ['file:///tmp/x', 'https://user:dummy-url-secret@example.invalid/v1', 'https://@example.invalid/v1', 'https://example.invalid/v1?token=dummy-query-secret', 'https://example.invalid/v1#fragment', 'https://example.invalid/v1?', 'x'.repeat(3000)]) {
      await assert.rejects(f.store.create({ ...draft(), baseUrl }), error => { assert.doesNotMatch(String(error), /dummy-url-secret|dummy-query-secret/); return true })
    }
    for (const bad of [{ ...draft(), name: '' }, { ...draft(), model: 'x'.repeat(300) }, { ...draft(), apiKey: 'x'.repeat(9000) }, { ...draft(), vendor: 'unsupported' }]) await assert.rejects(f.store.create(bad))
    await assert.rejects(f.store.configure({ activeProfileId: 'missing' }))
    await assert.rejects(f.store.configure({ archivistModel: 9 }))
    await assert.rejects(f.store.configure({ unknown: true }))
    assert.equal(f.store.view().profiles.length, 0)
    assert.equal((await f.ModelConfigStore.open(f.directory)).view().profiles.length, 0)
  } finally { await f.close() }
})

test('an incomplete environment profile cannot reuse its key for an unsaved discovery origin', async () => {
  let calls = 0
  const local = await localServer((_request, response) => { calls++; response.end('{"data":[]}') })
  const f = await fixture({ OMNIS_API_KEY: 'dummy-incomplete-env-key' })
  try {
    const result = await f.store.probe({ profileId: f.store.view().profiles[0].id, baseUrl: local.baseUrl })
    assert.equal(result.ok, false); assert.match(result.message, /origin|re.enter/i); assert.equal(calls, 0)
  } finally { await f.close(); await local.close() }
})

test('serialized concurrent writes preserve all profiles and enforce the saved profile bound after restart', async () => {
  const f = await fixture()
  try {
    await Promise.all(Array.from({ length: 20 }, (_, index) => f.store.create(draft(`Fixture ${index}`))))
    await assert.rejects(f.store.create(draft('Over limit')), /20|limit/i)
    const ids = f.store.view().profiles.map(profile => profile.id)
    assert.equal(new Set(ids).size, 20)
    await Promise.all(ids.map((id, index) => f.store.update(id, { name: `Updated ${index}` })))
    await Promise.all([f.store.configure({ archivistModel: 'summary' }), f.store.configure({ toolsmithModel: 'forge' }), f.store.configure({ activeProfileId: ids[7] })])
    const view = (await f.ModelConfigStore.open(f.directory)).view()
    assert.equal(view.profiles.length, 20); assert.ok(view.profiles.every(profile => profile.name.startsWith('Updated ')))
    assert.equal(view.archivistModel, 'summary'); assert.equal(view.toolsmithModel, 'forge'); assert.equal(view.activeProfileId, ids[7])
    assert.equal((await readdir(f.directory)).some(name => name.endsWith('.tmp')), false)
  } finally { await f.close() }
})

test('a corrupt saved file fails closed and is preserved for recovery', async () => {
  const f = await fixture()
  try {
    await f.store.create(draft())
    const file = join(f.directory, 'model-config.json'), corrupt = '{"version":1,"profiles": "broken"}'
    await writeFile(file, corrupt)
    await assert.rejects(f.ModelConfigStore.open(f.directory), /configuration|saved|read/i)
    assert.equal(await readFile(file, 'utf8'), corrupt)
  } finally { await f.close() }
})

test('model discovery uses only GET models, deduplicates IDs and redacts credentials from returned data', async () => {
  const seen: { method?: string; url?: string; authorization?: string }[] = []
  const local = await localServer((request, response) => {
    seen.push({ method: request.method, url: request.url, authorization: request.headers.authorization })
    response.end(JSON.stringify({ data: [{ id: 'model-a' }, { id: 'model-a' }, { id: 'model-b' }, { id: 'dummy-probe-key' }, { id: '' }, { id: 1 }, { id: 'x'.repeat(300) }] }))
  })
  const f = await fixture()
  try {
    const view = await f.store.create({ ...draft(), baseUrl: local.baseUrl + '/v1', apiKey: 'dummy-probe-key' })
    const result = await f.store.probe({ profileId: view.profiles[0].id })
    assert.equal(result.ok, true); assert.deepEqual(result.models, ['model-a', 'model-b', '[redacted]'])
    assert.deepEqual(seen, [{ method: 'GET', url: '/v1/models', authorization: 'Bearer dummy-probe-key' }])
    assert.equal(JSON.stringify(result).includes('dummy-probe-key'), false)
  } finally { await f.close(); await local.close() }
})

test('unsaved discovery never reuses a saved key on a different origin and accepts an explicit replacement', async () => {
  let calls = 0, authorization: string | undefined
  const local = await localServer((request, response) => { calls++; authorization = request.headers.authorization; response.end('{"data":[{"id":"manual-model"}]}') })
  const f = await fixture()
  try {
    const id = (await f.store.create({ ...draft(), apiKey: 'dummy-private-origin-key' })).profiles[0].id
    const blocked = await f.store.probe({ profileId: id, baseUrl: local.baseUrl + '/v1' })
    assert.equal(blocked.ok, false); assert.match(blocked.message, /origin|re.enter|key/i); assert.equal(calls, 0)
    const result = await f.store.probe({ profileId: id, baseUrl: local.baseUrl + '/v1', apiKey: 'dummy-new-origin-key' })
    assert.equal(result.ok, true); assert.equal(authorization, 'Bearer dummy-new-origin-key'); assert.equal(calls, 1)
    assert.equal(f.store.view().profiles[0].baseUrl, 'http://127.0.0.1:12345/v1', 'probe does not save editor changes')
  } finally { await f.close(); await local.close() }
})

test('unsupported, redirected, excessive and malformed discovery responses fail honestly with manual IDs available', async () => {
  let redirected = 0
  const local = await localServer((request, response) => {
    if (request.url === '/redirect/models') { response.writeHead(302, { Location: '/followed/models' }); response.end() }
    else if (request.url === '/followed/models') { redirected++; response.end('{"data":[]}') }
    else if (request.url === '/unsupported/models') { response.writeHead(404); response.end('dummy-failure-key') }
    else if (request.url === '/huge/models') response.end('x'.repeat(1048577))
    else if (request.url === '/many/models') response.end(JSON.stringify({ data: Array.from({ length: 1500 }, (_, index) => ({ id: `fixture-${index}` })) }))
    else response.end('not JSON dummy-failure-key')
  })
  const f = await fixture()
  try {
    for (const path of ['/redirect', '/unsupported', '/huge', '/invalid']) {
      const result = await f.store.probe({ baseUrl: local.baseUrl + path, apiKey: 'dummy-failure-key' })
      assert.equal(result.ok, false); assert.deepEqual(result.models, []); assert.match(result.message, /manual|type.*model/i); assert.doesNotMatch(result.message, /dummy-failure-key/)
    }
    assert.equal(redirected, 0)
    const bounded = await f.store.probe({ baseUrl: local.baseUrl + '/many' })
    assert.ok(bounded.models.length <= 1000, 'discovery model list is bounded')
  } finally { await f.close(); await local.close() }
})

test('model discovery aborts a stalled owned HTTP fixture within its ten-second deadline', { timeout: 15000 }, async () => {
  const local = await localServer(() => {})
  const f = await fixture()
  try {
    const started = performance.now(), result = await f.store.probe({ baseUrl: local.baseUrl })
    assert.equal(result.ok, false); assert.match(result.message, /timeout|timed out|10.second/i)
    assert.ok(performance.now() - started < 12000)
  } finally { await f.close(); await local.close() }
})

test('model routes return full safe configuration and leave unknown paths and methods unhandled', async () => {
  const f = await fixture()
  try {
    const module = await import('../src/server/model-config-routes.js').catch(() => null)
    assert.ok(module?.handleModelConfigRoute, 'Model configuration HTTP route helper must be implemented')
    const route = (method: string, path: string, body: unknown = {}) => module.handleModelConfigRoute(f.store, { method, path, body })
    assert.equal(await route('GET', '/api/other'), null); assert.equal(await route('PUT', '/api/model-config'), null)
    const created = await route('POST', '/api/model-config/profiles', { ...draft(), apiKey: 'dummy-route-key' })
    assert.equal(created?.status, 201)
    const id = (created!.body as any).profiles[0].id
    await route('PATCH', '/api/model-config/profiles/' + id, { name: 'Route edit' })
    await route('PATCH', '/api/model-config', { activeProfileId: id })
    const read = await route('GET', '/api/model-config')
    assert.equal((read!.body as any).activeProfileId, id); assert.equal((read!.body as any).profiles[0].name, 'Route edit')
    assert.equal(JSON.stringify(read).includes('dummy-route-key'), false)
    const removed = await route('DELETE', '/api/model-config/profiles/' + id)
    assert.equal((removed!.body as any).activeProfileId, null); assert.deepEqual((removed!.body as any).profiles, [])
    await assert.rejects(route('PATCH', '/api/model-config/profiles/%ZZ', {}), /encoding|identifier/i)
  } finally { await f.close() }
})

test('scheduler obtains fresh secrets for new executions while each stream retains its split-key protection', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'omnis-model-redaction-')), repository = new Repository(join(directory, 'state.sqlite'))
  let current = ['dummy-first-secret'], started = false, release!: () => void
  const held = new Promise<void>(resolve => { release = resolve }), deltas: string[] = []
  const adapter: EngineAdapter = { descriptor: { id: 'fixture', name: 'Fixture', description: '', ready: true, capabilities: { steer: false, tools: false, write: false, streamOutput: true } }, async execute(request) {
    if (request.prompt === 'first') { request.onDelta?.('prefix dummy-first-'); started = true; await held; request.onDelta?.('secret suffix'); return { content: 'first', usage: unknownUsage() } }
    request.onDelta?.('next dummy-second-'); request.onDelta?.('secret done'); return { content: 'second', usage: unknownUsage() }
  } }
  const scheduler = new Scheduler(repository, new Map([['fixture', adapter]]), text => text, undefined, { secrets: () => current, publish: (type, payload: any) => { if (type === 'message.delta') deltas.push(payload.content) } })
  const until = async (condition: () => boolean) => { for (let n = 0; n < 200 && !condition(); n++) await immediate(); assert.ok(condition()) }
  try {
    const workspace = repository.createWorkspace('Fixture', directory, false), session = repository.createSession(workspace.id, 'Fixture', 'fixture')
    repository.enqueue(session.id, 'first', 'fixture', randomUUID()); scheduler.notify(); await until(() => started)
    current = ['dummy-second-secret']; release(); await until(() => scheduler.isIdle())
    repository.enqueue(session.id, 'second', 'fixture', randomUUID()); scheduler.notify(); await until(() => scheduler.isIdle())
    assert.equal(deltas.join(''), 'prefix [redacted] suffixnext [redacted] done')
  } finally { release(); await scheduler.close(); repository.close(); await rm(directory, { recursive: true, force: true }) }
})
