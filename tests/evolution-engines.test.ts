import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { CodexProtocol, createEngines, findCodex, type ExecutionRequest } from '../src/server/engines.js'
import { Repository } from '../src/server/repository.js'
import { EvolutionService } from '../src/server/evolution/service.js'
import type { TraceStep } from '../src/shared/evolution.js'

test('auto discovery prefers the installed app CLI while explicit paths retain precedence', { skip: process.platform !== 'win32' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'omnis-cli-discovery-'))
  const previous = { LOCALAPPDATA: process.env.LOCALAPPDATA, OMNIS_CODEX_PATH: process.env.OMNIS_CODEX_PATH }
  const binary = join(root, 'OpenAI', 'Codex', 'bin', 'current', 'codex.exe')
  await mkdir(join(root, 'OpenAI', 'Codex', 'bin', 'current'), { recursive: true }); await writeFile(binary, 'lookup fixture; never execute')
  process.env.LOCALAPPDATA = root; delete process.env.OMNIS_CODEX_PATH
  try {
    assert.equal((await findCodex())?.command, binary)
    process.env.OMNIS_CODEX_PATH = join(root, 'explicit.js'); await writeFile(process.env.OMNIS_CODEX_PATH, '')
    assert.deepEqual(await findCodex(), { command: process.execPath, prefix: [process.env.OMNIS_CODEX_PATH] })
  } finally { for (const [key, value] of Object.entries(previous)) value === undefined ? delete process.env[key] : process.env[key] = value; await rm(root, { recursive: true, force: true }) }
})

test('Codex traces preserve actual command/file/tool evidence without inferring unseen work', () => {
  const observed: TraceStep[] = []
  const protocol = new CodexProtocol(step => observed.push(step))
  protocol.line(JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: 'node --version', aggregated_output: 'v22.19.0', exit_code: 0 } }))
  protocol.line(JSON.stringify({ type: 'item.completed', item: { type: 'file_change', changes: [{ path: 'output.json', kind: 'add' }], status: 'completed' } }))
  protocol.line(JSON.stringify({ type: 'item.completed', item: { type: 'mcp_tool_call', server: 'omnis', tool: 'capabilities_run', status: 'completed' } }))
  protocol.line(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Finished.' } }))
  protocol.line(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }))
  assert.deepEqual(observed.map(step => step.kind), ['command', 'file', 'tool'])
  assert.equal(observed[0].label, 'node --version')
  assert.equal(observed[0].output, 'v22.19.0')
  assert.equal(observed[0].exitCode, 0)
  assert.match(observed[1].label, /output.json/)
  assert.equal(protocol.result().content, 'Finished.')
})

function request(): ExecutionRequest {
  return { workspace: { id: 'workspace', name: 'Fixture', path: tmpdir(), isGit: false, createdAt: new Date().toISOString() }, prompt: 'Normalize these values', context: [], memory: '', signal: new AbortController().signal, timeoutMs: 10000, codexModel: '' }
}

test('capability system prefix and two public schemas stay fixed as metadata and notes change', async () => {
  const fixture = await provider(() => ({ choices: [{ message: { role: 'assistant', content: 'Hello.' } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }))
  try {
    const engine = (await createEngines()).get('openai')!
    for (const [memory, catalog] of [['', ''], ['PROJECT_NOTE_SENTINEL', 'DYNAMIC_CAPABILITY_SENTINEL'], ['changed notes', '中文摘要'.repeat(2000)]]) {
      await engine.execute({ ...request(), memory, capabilities: { catalog, async call() { throw new Error('Ordinary conversation needs no tool invocation') } } })
    }
    const [empty, changed, huge] = fixture.bodies
    assert.deepEqual(empty.tools.map((tool: any) => tool.function.name), ['capability_search', 'capability_invoke'])
    for (const body of [changed, huge]) {
      assert.deepEqual(body.tools, empty.tools)
      assert.deepEqual(body.messages[0], empty.messages[0])
      assert.equal(body.messages.filter((message: any) => message.role === 'system').length, 1)
    }
    assert.doesNotMatch(changed.messages[0].content, /PROJECT_NOTE_SENTINEL|DYNAMIC_CAPABILITY_SENTINEL/)
    assert.match(changed.messages.at(-1).content, /Normalize these values[\s\S]*DYNAMIC_CAPABILITY_SENTINEL/)
    assert.ok(Buffer.byteLength(huge.messages.at(-1).content) < 2000)
    assert.equal(empty.messages.at(-1).content, request().prompt)
  } finally { await fixture.close() }
})

async function provider(handler: (body: any, round: number) => unknown) {
  const bodies: any[] = []
  const server = createServer(async (req, res) => {
    let text = ''
    for await (const chunk of req) text += String(chunk)
    const body = JSON.parse(text); bodies.push(body)
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(handler(body, bodies.length)))
  })
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve))
  const variables = { OMNIS_API_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, OMNIS_API_KEY: 'local-test-only', OMNIS_MODEL: 'local-model' }
  const original = Object.fromEntries(Object.keys(variables).map(key => [key, process.env[key]]))
  Object.assign(process.env, variables)
  return { bodies, close: async () => { for (const [key, value] of Object.entries(original)) value === undefined ? delete process.env[key] : process.env[key] = value; await new Promise<void>(resolve => server.close(() => resolve())) } }
}

test('compatible API executes bounded capability calls and aggregates reported usage across rounds', async () => {
  const fixture = await provider((_body, round) => round === 1
    ? { choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'call-1', type: 'function', function: { name: 'capability_invoke', arguments: JSON.stringify({ operation: 'run', id: 'capability', version: 1, input: { text: ' hi ' }, requestId: 'stable-1' }) } }] }, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 10, completion_tokens: 4 } }
    : { choices: [{ message: { role: 'assistant', content: 'Normalized: hi' }, finish_reason: 'stop' }], usage: { prompt_tokens: 12, completion_tokens: 3 } })
  const calls: any[] = []
  const steps: TraceStep[] = []
  try {
    const engine = (await createEngines()).get('openai')!
    const result = await engine.execute({ ...request(), onTrace: step => steps.push(step), capabilities: { catalog: 'capability: normalize text', async call(name, args) { calls.push({ name, args }); return { output: 'hi' } } } })
    assert.equal(calls.length, 1)
    assert.equal(calls[0].name, 'capability_invoke')
    assert.equal(calls[0].args.requestId, 'stable-1')
    assert.equal(fixture.bodies[0].tools.length, 2)
    assert.doesNotMatch(fixture.bodies[0].messages[0].content, /normalize text/); assert.match(fixture.bodies[0].messages.at(-1).content, /normalize text/)
    assert.equal(fixture.bodies[1].messages.at(-1).role, 'tool')
    assert.equal(fixture.bodies[1].messages.at(-1).tool_call_id, 'call-1')
    assert.equal(result.content, 'Normalized: hi')
    assert.equal(result.usage.inputTokens, 22)
    assert.equal(result.usage.outputTokens, 7)
    assert.equal(result.usage.cachedTokens, null)
    assert.equal(result.usage.costUsd, null)
    assert.equal(steps.length, 1)
    assert.equal(steps[0].kind, 'tool')
    assert.equal(steps[0].label, 'capability_invoke')
    assert.deepEqual(JSON.parse(steps[0].output!), { arguments: { operation: 'run', id: 'capability', version: 1, input: { text: ' hi ' }, requestId: 'stable-1' }, result: { output: 'hi' } })
  } finally { await fixture.close() }
})

test('compatible capability loop stops repeated calls and unknown usage stays unknown', async () => {
  const fixture = await provider((_body, round) => ({ choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: `call-${round}`, type: 'function', function: { name: 'capability_search', arguments: '{"query":"normalize"}' } }] }, finish_reason: 'tool_calls' }] }))
  let calls = 0
  try {
    const engine = (await createEngines()).get('openai')!
    await assert.rejects(engine.execute({ ...request(), capabilities: { catalog: '', async call() { calls++; return [] } } }), /limit|round/i)
    assert.ok(calls <= 8)
    assert.ok(fixture.bodies.length <= 8)
  } finally { await fixture.close() }
})

test('API round exhaustion does not record capabilities whose results cannot reach the model', async () => {
  const root = await mkdtemp(join(tmpdir(), 'omnis-round-offers-'))
  const repository = new Repository(join(root, 'state.sqlite'))
  const workspace = repository.createWorkspace('Round limit fixture', root, false)
  const session = repository.createSession(workspace.id, 'Round limit fixture', 'openai')
  const service = await EvolutionService.open({ dataDir: root, workspaceExists: id => id === workspace.id,
    resolveTurn: id => ({ turn: repository.getTurn(id), session, workspace }), isIdle: () => false })
  const fixture = await provider((_body, round) => ({ choices: [{ message: { role: 'assistant', content: null,
    tool_calls: [{ id: `call-${round}`, type: 'function', function: { name: 'capability_search', arguments: JSON.stringify({ query: round === 8 ? 'uniquequartz' : 'unmatchednebula' }) } }] }, finish_reason: 'tool_calls' }] }))
  try {
    const capability = await service.create({ workspaceId: workspace.id, name: 'uniquequartz', summary: 'Final-round-only match', kind: 'skill', skillMarkdown: '# Recipe' })
    repository.enqueue(session.id, 'Search repeatedly', 'openai', crypto.randomUUID())
    const turn = repository.claimNext()!
    service.startTrace(turn, workspace.id, 'local-model')
    const context = { workspaceId: workspace.id, turnId: turn.id, engineId: 'openai', model: 'local-model' }
    const engine = (await createEngines()).get('openai')!
    await assert.rejects(engine.execute({ ...request(), workspace, capabilities: { catalog: '',
      call: (name, args, signal) => service.call(name, args, context, signal) } }), /round limit/i)
    assert.equal(fixture.bodies.length, 8)
    assert.equal(fixture.bodies.at(-1).messages.at(-1).tool_call_id, 'call-7')
    assert.equal(fixture.bodies.some(body => body.messages.some((message: any) => message.role === 'tool' && message.content.includes(capability.id))), false)
    assert.deepEqual(service.trace(turn.id).offeredCapabilityIds, [], 'undeliverable results must not become offered capabilities')
  } finally { await fixture.close(); await service.close(); repository.close(); await rm(root, { recursive: true, force: true }) }
})

test('a tool failure is returned as data so the model can choose the escape hatch', async () => {
  const fixture = await provider((_body, round) => round === 1
    ? { choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'bad', type: 'function', function: { name: 'capability_invoke', arguments: '{"operation":"run","id":"melted","version":1,"input":null,"requestId":"bad"}' } }] } }] }
    : { choices: [{ message: { role: 'assistant', content: 'I will use a recipe instead.' } }], usage: { prompt_tokens: 4, completion_tokens: 2 } })
  try {
    const result = await (await createEngines()).get('openai')!.execute({ ...request(), capabilities: { catalog: '', async call() { throw new Error('Tool is melted') } } })
    assert.match(fixture.bodies[1].messages.at(-1).content, /melted/)
    assert.equal(result.usage.inputTokens, null)
  } finally { await fixture.close() }
})

test('compatible API forwards a receipt containing valid maximum-sized input and output', async () => {
  const values = Array(32767).fill(0)
  const receipt = { id: 'receipt', capabilityId: 'tool', version: 1, input: values, output: values, status: 'completed', engineId: 'openai', model: 'fixture', workspaceId: 'workspace', turnId: 'turn', clientRequestId: 'maximum-values', error: null, durationMs: 1, feedback: 'unrated', createdAt: new Date().toISOString() }
  const fixture = await provider((_body, round) => round === 1
    ? { choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id: 'large', type: 'function', function: { name: 'capability_invoke', arguments: '{"operation":"run","id":"tool","version":1,"input":null,"requestId":"large"}' } }] } }] }
    : { choices: [{ message: { role: 'assistant', content: 'Received complete result.' } }] })
  try {
    const result = await (await createEngines()).get('openai')!.execute({ ...request(), capabilities: { catalog: '', async call() { return receipt as any } } })
    assert.equal(result.content, 'Received complete result.')
    assert.deepEqual(JSON.parse(fixture.bodies[1].messages.at(-1).content), receipt)
  } finally { await fixture.close() }
})
