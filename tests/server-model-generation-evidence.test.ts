import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { createEngines, type ExecutionRequest } from '../src/server/engines.js'
import type { ApiModelRuntimeConfiguration } from '../src/shared/model-config.js'
import { listenHttp } from '../src/server/http-port.js'

function execution(): ExecutionRequest {
  return { workspace: { id: 'fixture', name: 'Fixture', path: tmpdir(), isGit: false, createdAt: '2026-12-17T12:00:00.000Z' }, prompt: 'fixture question', context: [], memory: '', signal: new AbortController().signal, timeoutMs: 5_000, codexModel: '', modelConnectionPurpose: 'conversation' }
}

async function provider(reply: (response: import('node:http').ServerResponse, model: string) => void) {
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', chunk => { body += String(chunk) })
    request.on('end', () => reply(response, JSON.parse(body).model))
  })
  await listenHttp(server, 0, '127.0.0.1')
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, async close() { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) } }
}
const complete = (response: import('node:http').ServerResponse, content = 'fixture answer') => response.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] }))
const configuration = (baseUrl: string): ApiModelRuntimeConfiguration => ({ profileId: 'original', baseUrl, apiKey: 'dummy-do-not-persist-key', model: 'main-model', protocol: 'chat-completions', contextTokens: 100_000, pricing: { inputUsdPerMillionTokens: null, outputUsdPerMillionTokens: null }, lowCostModel: null, lowCostContextTokens: null, lowCostPricing: null, useLowCostModelForReadOnly: false, backupProfile: null, allowReadOnlyBackup: false })

test('actual generation success reports the captured connection and model without credentials after configuration changes', async () => {
  let respond: (() => void) | undefined
  const local = await provider(response => { respond = () => complete(response) })
  const receipts: any[] = []
  const selected = configuration(local.baseUrl)
  try {
    const engine = (await createEngines({ apiConfig: () => selected, onApiGenerationSuccess: receipt => receipts.push(receipt) })).get('openai')!
    const running = engine.execute({ ...execution(), apiModel: 'specific-model' })
    for (let index = 0; !respond && index < 100; index++) await new Promise<void>(resolve => setImmediate(resolve))
    assert.ok(respond)
    Object.assign(selected, { profileId: 'later', baseUrl: 'https://later.invalid/v1', model: 'later-model', apiKey: 'dummy-later-key' })
    assert.equal(receipts.length, 0)
    respond()
    assert.equal((await running).content, 'fixture answer')
    assert.equal(receipts.length, 1)
    assert.deepEqual({ ...receipts[0], completedAt: undefined }, { profileId: 'original', baseUrl: local.baseUrl, protocol: 'chat-completions', model: 'specific-model', purpose: 'conversation', completedAt: undefined })
    assert.ok(Number.isFinite(Date.parse(receipts[0].completedAt)))
    assert.doesNotMatch(JSON.stringify(receipts), /apiKey|dummy-do-not-persist-key|dummy-later-key|fixture question|fixture answer/)
  } finally { respond?.(); await local.close() }
})

test('failed, cancelled and empty generations cannot record a successful conversation', async () => {
  const local = await provider((response, model) => {
    if (model === 'denied') { response.writeHead(403); response.end('denied') }
    else complete(response, model === 'empty' ? '  ' : 'fixture answer')
  })
  const receipts: any[] = [], selected = configuration(local.baseUrl)
  try {
    const engine = (await createEngines({ apiConfig: () => selected, onApiGenerationSuccess: receipt => receipts.push(receipt) })).get('openai')!
    await assert.rejects(engine.execute({ ...execution(), apiModel: 'denied' }))
    await engine.execute({ ...execution(), apiModel: 'empty' })
    const controller = new AbortController(); controller.abort()
    await assert.rejects(engine.execute({ ...execution(), signal: controller.signal }))
    assert.deepEqual(receipts, [])
  } finally { await local.close() }
})

test('successful backup generation records the backup identity and a broken observer cannot replace the reply', async () => {
  const local = await provider((response, model) => {
    if (model === 'main-model') { response.writeHead(503); response.end(JSON.stringify({ error: { message: 'Temporarily unavailable', code: 'server_error' } })) }
    else complete(response)
  })
  const receipts: any[] = [], selected = configuration(local.baseUrl)
  selected.backupProfile = { ...selected, profileId: 'backup', apiKey: 'dummy-backup-key', model: 'backup-model' }
  selected.allowReadOnlyBackup = true
  try {
    const engine = (await createEngines({ apiConfig: () => selected, onApiGenerationSuccess: receipt => { receipts.push(receipt); throw new Error('observer unavailable') } })).get('openai')!
    const result = await engine.execute({ ...execution(), readOnly: true })
    assert.equal(result.content, 'fixture answer')
    assert.equal(receipts.length, 1)
    assert.equal(receipts[0].profileId, 'backup')
    assert.equal(receipts[0].model, 'backup-model')
    assert.doesNotMatch(JSON.stringify(receipts), /dummy-backup-key|apiKey/)
  } finally { await local.close() }
})

test('background generation receipts remain distinct from daily conversations', async () => {
  const local = await provider(response => complete(response)), receipts: any[] = []
  try {
    const engine = (await createEngines({ apiConfig: () => configuration(local.baseUrl), onApiGenerationSuccess: receipt => receipts.push(receipt) })).get('openai')!
    await engine.execute({ ...execution(), modelConnectionPurpose: undefined })
    assert.equal(receipts[0]?.purpose, 'generation')
  } finally { await local.close() }
})

test('the engine reports the first provider model once across successful tool rounds', async () => {
  let requests = 0, toolCalls = 0
  const local = await provider(response => {
    requests++
    response.end(JSON.stringify(requests === 1
      ? { model: 'actual-model-first', choices: [{ finish_reason: 'tool_calls', message: { content: null, tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'fixture_lookup', arguments: '{}' } }] } }] }
      : { model: 'actual-model-second', choices: [{ finish_reason: 'stop', message: { content: 'fixture answer' } }] }))
  })
  const observed: string[] = []
  try {
    const engine = (await createEngines({ apiConfig: () => configuration(local.baseUrl) })).get('openai')!
    const result = await engine.execute({ ...execution(), onObservedModel: model => observed.push(model), tools: {
      instructions: 'A fixture lookup is available.',
      definitions: [{ name: 'fixture_lookup', description: 'Look up a fixture value.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } }],
      async call() { toolCalls++; return { value: 12 } },
    } })
    assert.equal(result.content, 'fixture answer')
    assert.equal(requests, 2)
    assert.equal(toolCalls, 1)
    assert.deepEqual(observed, ['actual-model-first'])
  } finally { await local.close() }
})

test('a later tool round cannot inherit the verified identity of a changed or missing model', async () => {
  for (const next of ['changed-model', undefined]) {
    let requests = 0, toolCalls = 0
    const local = await provider(response => {
      requests++
      response.end(JSON.stringify(requests > 2 ? { choices: [{ message: { content: 'unexpected' } }] } : {
        model: requests === 1 ? 'original-model' : next,
        choices: [{ finish_reason: 'tool_calls', message: { content: null, tool_calls: [{ id: 'call-' + requests, type: 'function', function: { name: 'fixture_lookup', arguments: '{}' } }] } }],
      }))
    })
    try {
      const engine = (await createEngines({ apiConfig: () => configuration(local.baseUrl) })).get('openai')!
      await assert.rejects(engine.execute({ ...execution(), onObservedModel: () => {}, tools: {
        instructions: 'A fixture lookup is available.',
        definitions: [{ name: 'fixture_lookup', description: 'Look up a fixture value.', inputSchema: { type: 'object', properties: {}, additionalProperties: false } }],
        async call() { toolCalls++; return { value: 12 } },
      } }), /模型身份/)
      assert.equal(requests, 2); assert.equal(toolCalls, 1)
    } finally { await local.close() }
  }
})

test('missing, invalid and failed provider models do not become observations or requested-model guesses', async () => {
  const local = await provider((response, model) => {
    if (model === 'denied') response.writeHead(403)
    const observed = model === 'missing' ? undefined : model === 'denied' ? 'unavailable-model' : model === 'blank' ? '   ' : model === 'oversized' ? 'x'.repeat(201) : 'invalid\u0000model'
    response.end(JSON.stringify({ model: observed, choices: [{ finish_reason: 'stop', message: { content: 'fixture answer' } }] }))
  })
  const observed: string[] = []
  try {
    const engine = (await createEngines({ apiConfig: () => configuration(local.baseUrl) })).get('openai')!
    for (const model of ['missing', 'blank', 'oversized', 'control']) await engine.execute({ ...execution(), apiModel: model, onObservedModel: value => observed.push(value) })
    await assert.rejects(engine.execute({ ...execution(), apiModel: 'denied', onObservedModel: value => observed.push(value) }))
    assert.deepEqual(observed, [])
  } finally { await local.close() }
})
