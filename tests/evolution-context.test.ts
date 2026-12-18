import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Repository } from '../src/server/repository.js'
import { EvolutionService } from '../src/server/evolution/service.js'
import { CapabilityLeases, instrumentEvolution } from '../src/server/evolution-integration.js'
import { CAPABILITY_HINT_BYTES, selectCapabilityHints } from '../src/server/evolution/context.js'
import { assertCapabilityArguments, capabilityToolDefinitions } from '../src/server/evolution/tool-definitions.js'
import { createEngines } from '../src/server/engines.js'
import type { CapabilitySummary } from '../src/shared/evolution.js'

test('hint budget counts escaped UTF-8 and records exactly the complete returned summaries', () => {
  const items: CapabilitySummary[] = Array.from({ length: 300 }, (_, i) => ({ id: `id-${i}`, name: '中文'.repeat(100), summary: '\u0001'.repeat(500), kind: 'skill', status: 'active', version: 1 }))
  const hints = selectCapabilityHints(items)
  assert.ok(Buffer.byteLength(hints.catalog) <= CAPABILITY_HINT_BYTES)
  assert.deepEqual(hints.ids, hints.catalog ? JSON.parse(hints.catalog).map((item: any) => item.id) : [])
  assert.ok(hints.ids.length <= 3)
  assert.deepEqual(selectCapabilityHints([]), { catalog: '', ids: [] })
})

test('public operations reject stale-shape and cross-operation fields before forwarding', () => {
  assert.deepEqual(capabilityToolDefinitions.map(tool => tool.name), ['capability_search', 'capability_invoke'])
  for (const args of [
    { operation: 'run', id: 'a', input: null, requestId: 'r' },
    { operation: 'run', id: 'a', version: 0, input: null, requestId: 'r' },
    { operation: 'read', id: 'a', source: 'ignored' },
    { operation: 'scratch', source: 'function run(x) {return x}', input: null, id: 'a' },
    { operation: 'bypass', id: 'a', reason: 'unsuitable' },
  ]) assert.throws(() => assertCapabilityArguments('capability_invoke', args))
  assert.throws(() => assertCapabilityArguments('capabilities_list', {}), /Unknown/)
  assert.throws(() => assertCapabilityArguments('capability_search', { query: 'a', limit: 9 }), /limit/)
  assert.doesNotThrow(() => assertCapabilityArguments('capability_search', { query: '𠀀'.repeat(512) }))
  assert.throws(() => assertCapabilityArguments('capability_search', { query: '𠀀'.repeat(513) }), /query/)
  assert.doesNotThrow(() => assertCapabilityArguments('capability_invoke', { operation: 'scratch', source: 'function run(x){return x}', input: [1, 2] }))
})

test('local routing stays bounded with hundreds of capabilities and offers only relevant delivered matches', async () => {
  const root = await mkdtemp(join(tmpdir(), 'omnis-context-'))
  const repository = new Repository(join(root, 'state.sqlite'))
  const workspace = repository.createWorkspace('Fixture', root, false)
  const session = repository.createSession(workspace.id, 'Fixture', 'openai')
  const service = await EvolutionService.open({ dataDir: root, workspaceExists: id => id === workspace.id,
    resolveTurn(id) { const turn = repository.getTurn(id); return { turn, session: repository.session(turn.sessionId), workspace } }, isIdle: () => false })
  const leases = new CapabilityLeases()
  const instrument = instrumentEvolution(service, repository, leases, () => 'http://127.0.0.1:1')
  const bytes = Buffer.byteLength(JSON.stringify(capabilityToolDefinitions))
  function route(prompt: string, engine = 'openai') {
    const turn = repository.enqueue(session.id, prompt, engine, crypto.randomUUID())
    const active = repository.claimNext()!; assert.equal(active.id, turn.id)
    const result = instrument(active, workspace, new AbortController().signal)
    result.finish(repository.finish(turn.id, 'completed', 'fixture'))
    return { hints: result.capabilities?.catalog, trace: service.trace(turn.id) }
  }
  try {
    assert.equal(route('你好').hints, '')
    const match = await service.create({ workspaceId: workspace.id, kind: 'skill', name: '视频字幕 subtitle', summary: '合并视频字幕', skillMarkdown: '# SOURCE_SHOULD_NOT_BE_IN_HINT' })
    for (let i = 0; i < 220; i++) await service.create({ workspaceId: workspace.id, kind: 'skill', name: `other${i}`, summary: `unrelated${i}`, skillMarkdown: '# Recipe' })
    assert.equal(route('你好').hints, '')
    const found = route('处理视频字幕 subtitle')
    assert.ok(Buffer.byteLength(found.hints!) <= CAPABILITY_HINT_BYTES)
    assert.ok(JSON.parse(found.hints!).some((item: any) => item.id === match.id))
    assert.doesNotMatch(found.hints!, /SOURCE_SHOULD_NOT/)
    assert.deepEqual(found.trace.offeredCapabilityIds, JSON.parse(found.hints!).map((item: any) => item.id))
    assert.deepEqual(route('randomnomatch').trace.offeredCapabilityIds, [])
    const local = route('视频字幕', 'local')
    assert.equal(local.hints, undefined); assert.deepEqual(local.trace.offeredCapabilityIds, [])
    assert.doesNotThrow(() => route('a'.repeat(4000)))
    assert.equal(Buffer.byteLength(JSON.stringify(capabilityToolDefinitions)), bytes)
  } finally { leases.close(); await service.close(); repository.close(); await rm(root, { recursive: true, force: true }) }
})

test('API instrumentation uses the selected model in trace and capability decisions throughout a running turn', async () => {
  const root = await mkdtemp(join(tmpdir(), 'omnis-selected-model-context-'))
  const repository = new Repository(join(root, 'state.sqlite'))
  const workspace = repository.createWorkspace('Fixture', root, false)
  const session = repository.createSession(workspace.id, 'Fixture', 'openai')
  const service = await EvolutionService.open({ dataDir: root, workspaceExists: id => id === workspace.id,
    resolveTurn(id) { const turn = repository.getTurn(id); return { turn, session: repository.session(turn.sessionId), workspace } }, isIdle: () => false })
  const leases = new CapabilityLeases(), previous = process.env.OMNIS_MODEL
  process.env.OMNIS_MODEL = 'ambient-model'
  let model = 'selected-model'
  try {
    const capability = await service.create({ workspaceId: workspace.id, kind: 'skill', name: 'Fixture recipe', summary: 'Fixture work', skillMarkdown: '# Recipe' })
    const instrument = instrumentEvolution(service, repository, leases, () => 'http://127.0.0.1:1', undefined, () => model)
    const turn = repository.enqueue(session.id, 'Fixture work', 'openai', crypto.randomUUID())
    assert.equal(repository.claimNext()?.id, turn.id)
    const running = instrument(repository.getTurn(turn.id), workspace, new AbortController().signal)
    model = 'later-model'
    await running.capabilities!.call('capability_invoke', { operation: 'bypass', id: capability.id, version: capability.version, reason: 'fixture decision' }, new AbortController().signal)
    running.finish(repository.finish(turn.id, 'completed', 'fixture'))
    assert.equal(service.trace(turn.id).model, 'selected-model')
    assert.deepEqual(service.get(capability.id).health.map(item => ({ model: item.model, bypasses: item.bypasses })), [{ model: 'selected-model', bypasses: { count: 1, total: 1, rate: 1 } }])
  } finally { previous === undefined ? delete process.env.OMNIS_MODEL : process.env.OMNIS_MODEL = previous; leases.close(); await service.close(); repository.close(); await rm(root, { recursive: true, force: true }) }
})

test('native adapter keeps its owned prefix stable and places dynamic matches after the current request', async () => {
  const root = await mkdtemp(join(tmpdir(), 'omnis-native-prefix-'))
  const original = process.env.OMNIS_CODEX_PATH
  const entry = join(root, 'fixture.cjs')
  await writeFile(entry, `const input=require('node:fs').readFileSync(0,'utf8');console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:input}}));console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:1,output_tokens:1}}));`)
  process.env.OMNIS_CODEX_PATH = entry
  try {
    const engine = (await createEngines()).get('codex')!
    const outputs: string[] = []
    for (const catalog of ['', 'CAPABILITY_SENTINEL']) {
      const result = await engine.execute({ workspace: { id: 'fixture', name: 'Fixture', path: root, isGit: false, createdAt: new Date().toISOString() }, prompt: 'CURRENT_SENTINEL', memory: 'NOTES_SENTINEL', context: [], codexModel: '', timeoutMs: 10000, signal: new AbortController().signal, capabilities: { catalog, async call() { return [] } } })
      outputs.push(result.content)
    }
    assert.equal(outputs[0].split('\n\nPROJECT NOTES')[0], outputs[1].split('\n\nPROJECT NOTES')[0])
    assert.ok(outputs[1].indexOf('CAPABILITY_SENTINEL') > outputs[1].indexOf('CURRENT_SENTINEL'))
    assert.ok(outputs[0].endsWith('CURRENT_SENTINEL'))
  } finally { original === undefined ? delete process.env.OMNIS_CODEX_PATH : process.env.OMNIS_CODEX_PATH = original; await rm(root, { recursive: true, force: true }) }
})
