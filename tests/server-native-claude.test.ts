import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { claudeEngine } from '../src/server/native-claude.js'
import type { EngineAdapter, ExecutionRequest } from '../src/server/engines.js'

type NativeRequest = ExecutionRequest & { nativeSessionId?: string; nativeModel?: string; nativePrompt?: string; delegated?: boolean; persistNativeSession?: boolean }
type NativeResult = Awaited<ReturnType<EngineAdapter['execute']>> & { nativeSessionId?: string }

function request(path: string, overrides: Partial<NativeRequest> = {}): NativeRequest {
  return { workspace: { id: 'fixture', name: 'Temporary fixture', path, isGit: false, createdAt: '2026-12-15T00:00:00.000Z' }, prompt: 'fallback prompt', context: [], memory: '', signal: new AbortController().signal, timeoutMs: 10000, codexModel: '', ...overrides }
}

async function cliDouble(body: string): Promise<{ root: string; command: { command: string; prefix: string[] } }> {
  const root = await mkdtemp(join(tmpdir(), 'omnis-claude-fixture-'))
  const script = join(root, 'claude-double.cjs')
  await writeFile(script, body, 'utf8')
  return { root, command: { command: process.execPath, prefix: [script] } }
}

const protocol = (sessionId = '7de62e66-6e9c-4990-8677-23e7bc853461') => `process.stdout.write(JSON.stringify({type:'system',subtype:'init',session_id:${JSON.stringify(sessionId)}})+String.fromCharCode(10));process.stdout.write(JSON.stringify({type:'result',subtype:'success',is_error:false,result:'Claude fixture response',session_id:${JSON.stringify(sessionId)},total_cost_usd:0.0125,usage:{input_tokens:4,cache_creation_input_tokens:2,cache_read_input_tokens:3,output_tokens:5}})+String.fromCharCode(10))`

test('unavailable Claude CLI reports not ready and never attempts execution', async () => {
  const adapter = claudeEngine(null)
  assert.equal(adapter.descriptor.id, 'claude')
  assert.equal(adapter.descriptor.ready, false)
  assert.match(adapter.descriptor.reason ?? '', /not found/i)
  await assert.rejects(adapter.execute(request(tmpdir())), /not found/i)
})

test('read-only plain conversation disables access, uses nativePrompt, and records observed session and cache usage', async () => {
  const fixture = await cliDouble(`const fs=require('node:fs'),args=process.argv.slice(2);const input=fs.readFileSync(0,'utf8');if(!args.includes('--print')||!args.includes('--safe-mode')||!args.includes('--disable-slash-commands')||!args.includes('--strict-mcp-config'))throw Error('Missing safe CLI mode');if(args[args.indexOf('--tools')+1]!=='')throw Error('Built-in tools are available');if(args[args.indexOf('--mcp-config')+1]!==JSON.stringify({mcpServers:{}}))throw Error('MCP configuration is not empty');if(args[args.indexOf('--permission-mode')+1]!=='plan')throw Error('Read-only permission mode is missing');if(input!=='composed native prompt')throw Error('Native prompt was not used');if(process.env.OMNIS_ACCESS_TOKEN||process.env.OMNIS_API_KEY)throw Error('Daemon secrets leaked');${protocol()}`)
  const old = { access: process.env.OMNIS_ACCESS_TOKEN, api: process.env.OMNIS_API_KEY }
  process.env.OMNIS_ACCESS_TOKEN = 'test-only-daemon-token'; process.env.OMNIS_API_KEY = 'test-only-daemon-key'
  try {
    const adapter = claudeEngine(fixture.command)
    const capabilities = adapter.descriptor.capabilities as unknown as Record<string, unknown>
    assert.equal(capabilities.projectRead, false)
    assert.equal(capabilities.nativeSession, true)
    assert.equal(capabilities.textDelegation, true)
    assert.equal(capabilities.nativeChat, true)
    const result = await adapter.execute(request(fixture.root, { readOnly: true, persistNativeSession: true, nativePrompt: 'composed native prompt' })) as NativeResult
    assert.equal(result.content, 'Claude fixture response')
    assert.equal(result.nativeSessionId, '7de62e66-6e9c-4990-8677-23e7bc853461')
    assert.deepEqual(result.usage, { inputTokens: 9, cachedTokens: 3, outputTokens: 5, costUsd: 0.0125 })
  } finally {
    if (old.access === undefined) delete process.env.OMNIS_ACCESS_TOKEN; else process.env.OMNIS_ACCESS_TOKEN = old.access
    if (old.api === undefined) delete process.env.OMNIS_API_KEY; else process.env.OMNIS_API_KEY = old.api
    await rm(fixture.root, { recursive: true, force: true })
  }
})

test('Claude file evidence requires a completed structured file tool result', async () => {
  const session = '7de62e66-6e9c-4990-8677-23e7bc853461'
  const events = [
    { type: 'assistant', message: { content: [
      { type: 'tool_use', id: 'read-1', name: 'Read', input: { file_path: 'PRIVATE_PATH' } },
      { type: 'tool_use', id: 'write-1', name: 'Write', input: { file_path: 'PRIVATE_PATH', content: 'PRIVATE_CONTENT' } },
      { type: 'tool_use', id: 'run-1', name: 'Bash', input: { command: 'cat PRIVATE_PATH' } },
    ] } },
    { type: 'user', message: { content: [
      { type: 'tool_result', tool_use_id: 'read-1', content: 'PRIVATE_CONTENT' },
      { type: 'tool_result', tool_use_id: 'write-1', content: 'PRIVATE_CONTENT' },
      { type: 'tool_result', tool_use_id: 'run-1', content: 'PRIVATE_CONTENT' },
    ] } },
    { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'failed-write', name: 'Edit', input: { file_path: 'PRIVATE_PATH' } }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'failed-write', is_error: true, content: 'PRIVATE_CONTENT' }] } },
    { type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: session, usage: { input_tokens: 1, output_tokens: 1 } },
  ]
  const fixture = await cliDouble(`process.stdout.write(${JSON.stringify(events.map(event => JSON.stringify(event)).join('\n') + '\n')})`)
  const evidence: string[] = []
  try {
    const result = await claudeEngine(fixture.command).execute(request(fixture.root, { onNativeEvidence: kind => evidence.push(kind) }))
    assert.equal(result.content, 'ok')
    assert.deepEqual(evidence, ['read', 'write'])
    assert.doesNotMatch(JSON.stringify(evidence), /PRIVATE|read-1|write-1/)
  } finally { await rm(fixture.root, { recursive: true, force: true }) }
})

test('direct coding resumes the exact native session ID in the workspace and permits native CLI tools', async () => {
  const resumedId = '7de62e66-6e9c-4990-8677-23e7bc853461'
  const fixture = await cliDouble(`const fs=require('node:fs'),args=process.argv.slice(2);if(args[args.indexOf('--resume')+1]!==${JSON.stringify(resumedId)})throw Error('Resume ID changed');if(args[args.indexOf('--model')+1]!=='claude-fixture')throw Error('Model was not applied');if(args.includes('--continue')||args.includes('--tools')||args.includes('--safe-mode'))throw Error('Direct native coding was constrained as a plain conversation');if(process.cwd()!==${JSON.stringify(tmpdir())})throw Error('Direct coding left the workspace');if(fs.readFileSync(0,'utf8')!=='resume prompt')throw Error('Native resume prompt missing');${protocol('7de62e66-6e9c-4990-8677-23e7bc853461')}`)
  try {
    const result = await claudeEngine(fixture.command).execute(request(tmpdir(), { nativeSessionId: resumedId, nativeModel: 'claude-fixture', nativePrompt: 'resume prompt' })) as NativeResult
    assert.equal(result.nativeSessionId, resumedId)
    assert.equal(result.content, 'Claude fixture response')
  } finally { await rm(fixture.root, { recursive: true, force: true }) }
})

test('Claude rejects a resumed session that returns a different native session ID', async () => {
  const resumedId = '7de62e66-6e9c-4990-8677-23e7bc853461'
  const fixture = await cliDouble(protocol('054c114b-25ec-4943-94f1-3cf25deecad7'))
  try {
    await assert.rejects(claudeEngine(fixture.command).execute(request(tmpdir(), { nativeSessionId: resumedId })), /session ID.*match|resumed session/i)
  } finally { await rm(fixture.root, { recursive: true, force: true }) }
})

test('Claude can suppress native delegation while keeping the writable resumed session', async () => {
  const sessionId = '7de62e66-6e9c-4990-8677-23e7bc853461'
  const fixture = await cliDouble(`const args=process.argv.slice(2);if(args[args.indexOf('--resume')+1]!==${JSON.stringify(sessionId)})throw Error('Session resume was lost');if(args[args.indexOf('--permission-mode')+1]!=='default')throw Error('Writable permission mode changed');if(args.includes('--safe-mode')||args.includes('--tools'))throw Error('Coding tools were disabled');if(args[args.indexOf('--disallowedTools')+1]!=='Agent')throw Error('Native delegation was not disabled');${protocol(sessionId)}`)
  try {
    const result = await claudeEngine(fixture.command).execute(request(tmpdir(), { nativeSessionId: sessionId, persistNativeSession: true, suppressNativeDelegation: true })) as NativeResult
    assert.equal(result.nativeSessionId, sessionId)
    assert.equal(result.content, 'Claude fixture response')
  } finally { await rm(fixture.root, { recursive: true, force: true }) }
})

test('Claude rejects malformed native session IDs from persistent turns', async () => {
  const fixture = await cliDouble(protocol('latest'))
  try {
    await assert.rejects(claudeEngine(fixture.command).execute(request(tmpdir())), /invalid or missing session ID/i)
  } finally { await rm(fixture.root, { recursive: true, force: true }) }
})

test('Claude disables native session storage when the queue marks a turn non-persistent', async () => {
  const sessionId = '7de62e66-6e9c-4990-8677-23e7bc853461'
  const fixture = await cliDouble(`const args=process.argv.slice(2);if(args.includes('--resume'))throw Error('Non-persistent turns must not resume');if(!args.includes('--no-session-persistence'))throw Error('Non-persistent turns must disable session storage');${protocol(sessionId)}`)
  try {
    const result = await claudeEngine(fixture.command).execute(request(fixture.root, { nativeSessionId: sessionId, persistNativeSession: false })) as NativeResult
    assert.equal(result.content, 'Claude fixture response')
    assert.equal(result.nativeSessionId, undefined)
  } finally { await rm(fixture.root, { recursive: true, force: true }) }
})

test('legacy read-only Claude calls stay ephemeral unless main-session persistence is explicit', async () => {
  const fixture = await cliDouble(`const args=process.argv.slice(2);if(args.includes('--resume')||!args.includes('--no-session-persistence'))throw Error('Legacy read-only turn persisted or resumed');${protocol()}`)
  try {
    const result = await claudeEngine(fixture.command).execute(request(fixture.root, { readOnly: true, nativeSessionId: 'must-not-resume' })) as NativeResult
    assert.equal(result.nativeSessionId, undefined)
  } finally { await rm(fixture.root, { recursive: true, force: true }) }
})

test('delegated Claude turn runs without tools from an empty temporary directory and does not persist a session', async () => {
  const fixture = await cliDouble(`const fs=require('node:fs'),args=process.argv.slice(2);if(args.includes('--resume')||!args.includes('--no-session-persistence'))throw Error('Delegation must be independent');if(args[args.indexOf('--tools')+1]!==''||args[args.indexOf('--permission-mode')+1]!=='plan')throw Error('Delegation has tools');if(fs.readdirSync(process.cwd()).length!==0)throw Error('Delegation directory is not empty');if(process.cwd()===${JSON.stringify(tmpdir())})throw Error('Delegation did not get a private temp directory');${protocol()}`)
  try {
    const result = await claudeEngine(fixture.command).execute(request(fixture.root, { delegated: true, nativeSessionId: 'must-not-resume', nativePrompt: 'independent text task' })) as NativeResult
    assert.equal(result.content, 'Claude fixture response')
    assert.equal(result.nativeSessionId, undefined)
  } finally { await rm(fixture.root, { recursive: true, force: true }) }
})

test('read-only mode rejects workspace and tool contexts before spawning Claude', async () => {
  const fixture = await cliDouble(`throw Error('Claude must not start for an unsupported request')`)
  const base = request(fixture.root, { readOnly: true })
  const forbidden: Partial<NativeRequest>[] = [
    { isolatedCoding: true }, { managedMcp: true }, { tools: { instructions: '', async call() { return [] } } as NativeRequest['tools'] },
    { project: { instructions: '' } as NativeRequest['project'] }, { capabilities: { catalog: '', async call() { return [] } } },
    { images: [{ name: 'fixture.png', mimeType: 'image/png', data: 'AA==' }] },
  ]
  try {
    const adapter = claudeEngine(fixture.command)
    for (const extra of forbidden) await assert.rejects(adapter.execute({ ...base, ...extra }), /unsupported|does not support|cannot/i)
  } finally { await rm(fixture.root, { recursive: true, force: true }) }
})

test('CLI protocol and process failures reject instead of returning partial or fabricated results', async () => {
  const fixture = await cliDouble(`const args=process.argv.slice(2),input=require('node:fs').readFileSync(0,'utf8');if(input.includes('protocol-error')){process.stdout.write(JSON.stringify({type:'result',subtype:'error_during_execution',is_error:true,result:'fixture denied'})+String.fromCharCode(10));process.exitCode=17}else if(input.includes('missing-result')){process.stdout.write(JSON.stringify({type:'system',subtype:'init',session_id:'7de62e66-6e9c-4990-8677-23e7bc853461'})+String.fromCharCode(10))}else{process.stdout.write('not-json'+String.fromCharCode(10))}`)
  const adapter = claudeEngine(fixture.command)
  try {
    await assert.rejects(adapter.execute(request(tmpdir(), { readOnly: true, nativePrompt: 'protocol-error' })), /fixture denied|exit code/i)
    await assert.rejects(adapter.execute(request(tmpdir(), { readOnly: true, nativePrompt: 'missing-result' })), /completed result/i)
    await assert.rejects(adapter.execute(request(tmpdir(), { readOnly: true, nativePrompt: 'malformed' })), /invalid JSON/i)
  } finally { await rm(fixture.root, { recursive: true, force: true }) }
})

test('cancellation stops the native Claude child process', async () => {
  const fixture = await cliDouble(`setInterval(()=>{},1000)`)
  const controller = new AbortController()
  const execution = claudeEngine(fixture.command).execute(request(fixture.root, { signal: controller.signal }))
  const timer = setTimeout(() => controller.abort(), 80)
  try { await assert.rejects(execution, /cancel/i) }
  finally { clearTimeout(timer); controller.abort(); await rm(fixture.root, { recursive: true, force: true }) }
})

test('Claude rejects non-UUID session selectors and malformed model names before launching', async () => {
  const fixture = await cliDouble(`throw Error('Invalid selector must not start')`)
  try {
    const adapter = claudeEngine(fixture.command)
    for (const nativeSessionId of ['latest', '1', 'short-prefix', '']) {
      await assert.rejects(adapter.execute(request(fixture.root, { nativeSessionId })), /session ID is invalid/i)
    }
    await assert.rejects(adapter.execute(request(fixture.root, { nativeModel: '--dangerously-skip-permissions' })), /model name is invalid/i)
  } finally { await rm(fixture.root, { recursive: true, force: true }) }
})
