import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AddressInfo } from 'node:net'
import { createEngines, type ExecutionRequest } from '../src/server/engines.js'
import { listenHttp } from '../src/server/http-port.js'

function fixtureRequest(path: string): ExecutionRequest {
  return { workspace: { id: 'fixture', path, name: 'Temporary fixture', isGit: false, createdAt: new Date().toISOString() }, prompt: 'Current request', context: [{ id: 'previous', sessionId: 'session', turnId: 'turn', role: 'user', content: 'Previous context', createdAt: new Date().toISOString() }], memory: 'Project note', signal: new AbortController().signal, timeoutMs: 10000, codexModel: '' }
}
function environment(values: Record<string, string>) {
  const old = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]))
  Object.assign(process.env, values)
  return () => { for (const [key, value] of Object.entries(old)) if (value === undefined) delete process.env[key]; else process.env[key] = value }
}

test('Codex npm wrapper executes known JavaScript entry without a shell, passes bounded context and rejects protocol failures', async () => {
  const root = await mkdtemp(join(tmpdir(), 'omnis-codex-'))
  const entry = join(root, 'node_modules', '@openai', 'codex', 'bin')
  await mkdir(entry, { recursive: true })
  await writeFile(join(root, 'codex.cmd'), '@echo This wrapper must never run\r\nexit /b 91')
  await writeFile(join(entry, 'codex.js'), `const fs=require('node:fs');const args=process.argv.slice(2);const input=fs.readFileSync(0,'utf8');if(args.join('|')!=='--ask-for-approval|never|exec|--ignore-user-config|--ignore-rules|--ephemeral|--json|--color|never|--sandbox|workspace-write|--skip-git-repo-check|-')throw Error('Unsafe invocation');if(process.env.OMNIS_ACCESS_TOKEN||process.env.OMNIS_API_KEY)throw Error('Leaked daemon secret');if(!input.includes('Previous context')||!input.includes('Project note')||!input.includes('Current request'))throw Error('Missing context');if(input.includes('force protocol failure')){console.log(JSON.stringify({type:'turn.failed',error:{message:'fixture denied'}}))}else{console.log(JSON.stringify({type:'thread.started',thread_id:'0199a213-81c0-7800-8aa1-bbab2a035a53'}));console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'Executed in '+process.cwd()}}));console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:9,output_tokens:3}}))}`)
  const restore = environment({ OMNIS_CODEX_PATH: join(root, 'codex.cmd'), OMNIS_ACCESS_TOKEN: 'fixture-daemon-secret', OMNIS_API_KEY: 'fixture-api-secret' })
  try {
    const engines = await createEngines(), adapter = engines.get('codex')!
    assert.equal(adapter.descriptor.ready, true)
    const result = await adapter.execute(fixtureRequest(root))
    assert.equal(result.content, 'Executed in ' + root)
    assert.equal(result.usage.inputTokens, 9)
    assert.equal(result.usage.cachedTokens, null)
    await assert.rejects(adapter.execute({ ...fixtureRequest(root), prompt: 'Current request: force protocol failure' }), /fixture denied/)
  } finally { restore(); await rm(root, { recursive: true, force: true }) }
})

test('Codex non-zero exits prefer the structured reason and compact repeated Responses WebSocket diagnostics', async () => {
  const root = await mkdtemp(join(tmpdir(), 'omnis-codex-errors-'))
  const entry = join(root, 'codex.js')
  const restore = environment({ OMNIS_CODEX_PATH: entry })
  const repeated = Array.from({ length: 40 }, (_, index) => `2026-12-16T12:00:${String(index % 60).padStart(2, '0')}.000Z ERROR codex_api::endpoint::responses_websocket: failed to connect to Responses WebSocket stage=Unknown`).join('\n')
  try {
    await writeFile(entry, `process.stdout.write(${JSON.stringify(JSON.stringify({ type: 'turn.failed', error: { message: 'Selected model is unavailable' } }) + '\n')});process.stderr.write(${JSON.stringify(repeated)});process.exitCode=1`)
    const adapter = (await createEngines()).get('codex')!
    await assert.rejects(adapter.execute(fixtureRequest(root)), error => {
      assert.equal((error as Error).message, 'Codex exited with code 1: Selected model is unavailable')
      return true
    })

    const fallback = repeated.replaceAll('stage=Unknown', 'stage=Unknown Bearer fixture-sensitive-token')
    await writeFile(entry, `process.stderr.write(${JSON.stringify(fallback)});process.exitCode=1`)
    await assert.rejects(adapter.execute(fixtureRequest(root)), error => {
      const message = (error as Error).message
      assert.match(message, /Responses WebSocket/i)
      assert.match(message, /failed to connect/)
      assert.match(message, /stage=Unknown/)
      assert.match(message, /Bearer \[redacted\]/)
      assert.doesNotMatch(message, /fixture-sensitive-token/)
      assert.ok(message.length < 2000)
      assert.equal(message.match(/failed to connect/g)?.length, 1)
      return true
    })
  } finally { restore(); await rm(root, { recursive: true, force: true }) }
})

test('conversational adapter makes a real local HTTP request with explicit no-tools context and preserves unknown usage', async () => {
  let captured: any
  const server = createServer((req, res) => {
    let body = ''
    req.on('data', chunk => { body += String(chunk) })
    req.on('end', () => { captured = { path: req.url, authorization: req.headers.authorization, body: JSON.parse(body) }; res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ choices: [{ message: { content: 'Local protocol response' }, finish_reason: 'stop' }], usage: { prompt_tokens: 7, completion_tokens: 2 } })) })
  })
  await listenHttp(server, 0, '127.0.0.1')
  const restore = environment({ OMNIS_API_BASE_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, OMNIS_API_KEY: 'test-only-not-a-real-key', OMNIS_MODEL: 'local-protocol-fixture' })
  try {
    const adapter = (await createEngines()).get('openai')!
    const result = await adapter.execute(fixtureRequest(tmpdir()))
    assert.equal(captured.path, '/v1/chat/completions')
    assert.equal(captured.authorization, 'Bearer test-only-not-a-real-key')
    assert.match(captured.body.messages[0].content, /no tools or filesystem access/)
    assert.equal(captured.body.messages.at(-1).content, 'Current request')
    assert.equal(captured.body.tools, undefined)
    assert.equal(result.content, 'Local protocol response')
    assert.equal(result.usage.costUsd, null)
    assert.equal(result.usage.cachedTokens, null)
  } finally { restore(); await new Promise<void>(resolve => server.close(() => resolve())) }
})

test('API readiness updates immediately and each execution snapshots provider, key and model before its first await', async () => {
  const requests: { path: string; authorization?: string; model: string }[] = []
  const server = createServer((request, response) => {
    let body = ''
    request.on('data', chunk => { body += String(chunk) })
    request.on('end', () => {
      const parsed = JSON.parse(body)
      requests.push({ path: request.url!, authorization: request.headers.authorization, model: parsed.model })
      response.setHeader('Content-Type', 'application/json')
      response.end(JSON.stringify(requests.length === 1 ? { choices: [{ message: { tool_calls: [{ id: 'fixture-call', type: 'function', function: { name: 'capability_search', arguments: '{"query":"fixture"}' } }] }, finish_reason: 'tool_calls' }] } : { choices: [{ message: { content: 'Snapshot response' }, finish_reason: 'stop' }] }))
    })
  })
  await listenHttp(server, 0, '127.0.0.1')
  let current: { baseUrl: string; apiKey: string; model: string } | null = null
  try {
    const adapter = (await createEngines({ apiConfig: () => current })).get('openai')!
    assert.equal(adapter.descriptor.ready, false)
    const selected = { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/before`, apiKey: 'dummy-before-key', model: 'before-model' }
    current = selected
    assert.equal(adapter.descriptor.ready, true)
    const running = adapter.execute({ ...fixtureRequest(tmpdir()), capabilities: { catalog: '', async call() { return [] } } })
    // Mutate the object returned by the provider while the first dynamic tool import awaits.
    selected.baseUrl = selected.baseUrl.replace('/before', '/after'); selected.apiKey = 'dummy-after-key'; selected.model = 'after-model'
    assert.equal((await running).content, 'Snapshot response')
    assert.deepEqual(requests, [
      { path: '/before/chat/completions', authorization: 'Bearer dummy-before-key', model: 'before-model' },
      { path: '/before/chat/completions', authorization: 'Bearer dummy-before-key', model: 'before-model' }
    ])
    await adapter.execute(fixtureRequest(tmpdir()))
    assert.deepEqual(requests[2], { path: '/after/chat/completions', authorization: 'Bearer dummy-after-key', model: 'after-model' })
    current = null
    assert.equal(adapter.descriptor.ready, false)
    await assert.rejects(adapter.execute(fixtureRequest(tmpdir())), /configured|activate/i)
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) }
})

test('a captured API adapter retains provider, key, model and readiness across later saves and disable', async () => {
  const requests: { path: string; authorization?: string; model: string }[] = []
  const server = createServer(async (request, response) => {
    const parts: Buffer[] = []
    for await (const part of request) parts.push(part)
    const body = JSON.parse(Buffer.concat(parts).toString('utf8'))
    requests.push({ path: request.url!, authorization: request.headers.authorization, model: body.model })
    response.setHeader('Content-Type', 'application/json')
    response.end('{"choices":[{"message":{"content":"Captured fixture"},"finish_reason":"stop"}]}')
  })
  await listenHttp(server, 0, '127.0.0.1')
  const original = { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/before`, apiKey: 'dummy-captured-before-key', model: 'before-model' }
  let current: typeof original | null = original
  try {
    const live = (await createEngines({ apiConfig: () => current })).get('openai')!
    const captured = live.snapshot?.() ?? live
    original.baseUrl = original.baseUrl.replace('/before', '/after'); original.apiKey = 'dummy-captured-after-key'; original.model = 'after-model'
    await captured.execute(fixtureRequest(tmpdir()))
    current = null
    assert.equal(live.descriptor.ready, false)
    assert.equal(captured.descriptor.ready, true)
    await captured.execute(fixtureRequest(tmpdir()))
    assert.deepEqual(requests, [
      { path: '/before/chat/completions', authorization: 'Bearer dummy-captured-before-key', model: 'before-model' },
      { path: '/before/chat/completions', authorization: 'Bearer dummy-captured-before-key', model: 'before-model' },
    ])
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) }
})

test('API delegation stays on its selected main model, strips ambient tools and does not fall back after failure', async () => {
  const requests: any[] = [], routes: any[] = []
  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    requests.push({ path: req.url, body })
    res.setHeader('Content-Type', 'application/json')
    if (body.messages.at(-1).content === 'FAIL') { res.writeHead(400); res.end('{"error":{"message":"fixture failure"}}') }
    else res.end('{"choices":[{"message":{"content":"delegated answer"},"finish_reason":"stop"}],"usage":{"prompt_tokens":12,"completion_tokens":3,"prompt_tokens_details":{"cached_tokens":5}}}')
  })
  await listenHttp(server, 0, '127.0.0.1')
  const baseUrl = 'http://127.0.0.1:' + (server.address() as AddressInfo).port
  const config = { baseUrl: baseUrl + '/main', apiKey: 'fixture-main', model: 'main-model', protocol: 'chat-completions' as const, useLowCostModelForReadOnly: true, lowCostModel: 'cheap-model', allowReadOnlyBackup: true,
    backupProfile: { profileId: 'backup', baseUrl: baseUrl + '/backup', apiKey: 'fixture-backup', model: 'backup-model', protocol: 'chat-completions' as const, contextTokens: 4096, pricing: { inputUsdPerMillionTokens: null, outputUsdPerMillionTokens: null } } }
  try {
    const engine = (await createEngines({ apiConfig: () => config })).get('openai')!
    assert.equal(engine.descriptor.capabilities.textDelegation, true)
    let calls = 0
    const req = { ...fixtureRequest(tmpdir()), delegated: true, readOnly: true, modelRoute: 'low-cost' as const, onModelRoute: (route: unknown) => routes.push(route),
      context: [], memory: '', capabilities: { catalog: 'PRIVATE_CATALOG', async call() { calls++; return {} } },
      project: { instructions: 'PRIVATE_PROJECT', definitions: [], async call() { calls++; return {} } } }
    const result = await engine.execute(req)
    assert.equal(result.content, 'delegated answer')
    assert.deepEqual(result.usage, { inputTokens: 12, outputTokens: 3, cachedTokens: 5, costUsd: null })
    assert.equal(requests[0].body.model, 'main-model')
    assert.equal(requests[0].body.tools, undefined)
    assert.doesNotMatch(JSON.stringify(requests), /PRIVATE_CATALOG|PRIVATE_PROJECT|cheap-model/)
    assert.equal(routes[0].selected, 'main')
    assert.equal(calls, 0)
    await assert.rejects(engine.execute({ ...req, prompt: 'FAIL' }), /fixture failure/)
    assert.equal(requests.length, 2)
    assert.ok(requests.every(item => item.path === '/main/chat/completions' && item.body.model === 'main-model'))
  } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())) }
})
