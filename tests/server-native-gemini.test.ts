import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { geminiEngine } from '../src/server/native-gemini.js'
import type { EngineAdapter, ExecutionRequest } from '../src/server/engines.js'

type NativeRequest = ExecutionRequest & {
  nativeSessionId?: string
  nativeModel?: string
  nativePrompt?: string
  delegated?: boolean
  persistNativeSession?: boolean
}
type NativeResult = Awaited<ReturnType<EngineAdapter['execute']>> & { nativeSessionId?: string }

function request(path: string, overrides: Partial<NativeRequest> = {}): NativeRequest {
  return {
    workspace: { id: 'fixture', name: 'Temporary fixture', path, isGit: false, createdAt: '2026-12-15T00:00:00.000Z' },
    prompt: 'fallback prompt', context: [], memory: '', signal: new AbortController().signal, timeoutMs: 10000, codexModel: '',
    ...overrides,
  }
}

async function cliDouble(source: string): Promise<{ root: string; command: { command: string; prefix: string[] } }> {
  const root = await mkdtemp(join(tmpdir(), 'omnis-gemini-fixture-'))
  const script = join(root, 'gemini-double.cjs')
  await writeFile(script, source, 'utf8')
  return { root, command: { command: process.execPath, prefix: [script] } }
}

function protocol(sessionId = 'dba0c756-f415-4ff1-9a4c-9c94d4bc0218'): string {
  const events = [
    { type: 'init', session_id: sessionId, model: 'gemini-fixture' },
    { type: 'message', role: 'assistant', content: 'Gemini fixture response' },
    { type: 'result', status: 'success', stats: { input_tokens: 12, output_tokens: 5, cached: 4 } },
  ]
  return `process.stdout.write(${JSON.stringify(events.map(event => JSON.stringify(event)).join('\n') + '\n')})`
}

test('unavailable Gemini CLI reports not ready and never attempts execution', async () => {
  const adapter = geminiEngine(null)
  assert.equal(adapter.descriptor.id, 'gemini')
  assert.equal(adapter.descriptor.ready, false)
  assert.match(adapter.descriptor.reason ?? '', /not found/i)
  await assert.rejects(adapter.execute(request(tmpdir())), /not found/i)
})

test('Gemini coding resumes the exact session, uses the configured model and native prompt, and reports observed usage', async () => {
  const resumedId = 'dba0c756-f415-4ff1-9a4c-9c94d4bc0218'
  const nextId = resumedId
  const fixture = await cliDouble(`const fs=require('node:fs'),args=process.argv.slice(2);const input=fs.readFileSync(0,'utf8');const value=(name)=>args[args.indexOf(name)+1];if(value('--resume')!==${JSON.stringify(resumedId)})throw Error('Resume ID changed');if(value('--model')!=='gemini-fixture')throw Error('Configured model was not applied');if(value('--output-format')!=='stream-json')throw Error('JSONL output was not requested');if(value('--approval-mode')!=='default')throw Error('Native approvals were bypassed');if(value('--prompt')!=='')throw Error('Prompt was placed in process arguments');if(args.includes('--yolo')||args.includes('--sandbox'))throw Error('Native coding mode was constrained or approvals were bypassed');if(process.cwd()!==${JSON.stringify(tmpdir())})throw Error('Coding left the workspace');if(input!=='composed native prompt')throw Error('Native prompt was not used');${protocol(nextId)}`)
  try {
    const adapter = geminiEngine(fixture.command)
    const capabilities = adapter.descriptor.capabilities as unknown as Record<string, unknown>
    assert.equal(capabilities.nativeSession, true)
    assert.equal(capabilities.nativeChat, false)
    assert.equal(capabilities.textDelegation, false)
    const result = await adapter.execute(request(tmpdir(), { nativeSessionId: resumedId, nativeModel: 'gemini-fixture', nativePrompt: 'composed native prompt' })) as NativeResult
    assert.equal(result.nativeSessionId, nextId)
    assert.equal(result.content, 'Gemini fixture response')
    assert.deepEqual(result.usage, { inputTokens: 12, cachedTokens: 4, outputTokens: 5, costUsd: null })
  } finally { await rm(fixture.root, { recursive: true, force: true }) }
})

test('Gemini file evidence pairs structured tool requests with successful results only', async () => {
  const session = 'dba0c756-f415-4ff1-9a4c-9c94d4bc0218'
  const events = [
    { type: 'init', session_id: session },
    { type: 'tool_use', tool_id: 'read-1', tool_name: 'read_file', parameters: { path: 'PRIVATE_PATH' } },
    { type: 'tool_result', tool_id: 'read-1', status: 'success', output: 'PRIVATE_CONTENT' },
    { type: 'tool_use', tool_id: 'write-1', tool_name: 'write_file', parameters: { path: 'PRIVATE_PATH', content: 'PRIVATE_CONTENT' } },
    { type: 'tool_result', tool_id: 'write-1', status: 'success', output: 'PRIVATE_CONTENT' },
    { type: 'tool_use', tool_id: 'run-1', tool_name: 'run_shell_command', parameters: { command: 'cat PRIVATE_PATH' } },
    { type: 'tool_result', tool_id: 'run-1', status: 'success', output: 'PRIVATE_CONTENT' },
    { type: 'tool_use', tool_id: 'failed-1', tool_name: 'write_file', parameters: { path: 'PRIVATE_PATH' } },
    { type: 'tool_result', tool_id: 'failed-1', status: 'error', output: 'PRIVATE_CONTENT' },
    { type: 'result', status: 'success', stats: { input_tokens: 2, output_tokens: 1 } },
  ]
  const fixture = await cliDouble(`process.stdout.write(${JSON.stringify(events.map(event => JSON.stringify(event)).join('\n') + '\n')})`)
  const evidence: string[] = []
  try {
    const result = await geminiEngine(fixture.command).execute(request(fixture.root, { nativeModel: 'gemini-fixture', onNativeEvidence: kind => evidence.push(kind) }))
    assert.deepEqual(result.usage, { inputTokens: 2, outputTokens: 1, cachedTokens: null, costUsd: null })
    assert.deepEqual(evidence, ['read', 'write'])
    assert.doesNotMatch(JSON.stringify(evidence), /PRIVATE|read-1|write-1/)
  } finally { await rm(fixture.root, { recursive: true, force: true }) }
})

test('Gemini refuses read-only, delegated, and non-persistent execution before spawning a CLI', async () => {
  const fixture = await cliDouble(`throw Error('Unsupported Gemini request must not start')`)
  try {
    const adapter = geminiEngine(fixture.command)
    const readOnly = request(fixture.root, { readOnly: true })
    const delegated = request(fixture.root, { delegated: true })
    const nonPersistent = request(fixture.root, { persistNativeSession: false })
    await assert.rejects(adapter.execute(readOnly), /read.only|no.tool|unsupported/i)
    await assert.rejects(adapter.execute(delegated), /delegat|no.tool|unsupported/i)
    await assert.rejects(adapter.execute(nonPersistent), /persist|session|unsupported/i)
  } finally { await rm(fixture.root, { recursive: true, force: true }) }
})

test('Gemini rejects unsupported platform contexts instead of silently widening access', async () => {
  const fixture = await cliDouble(`throw Error('Unsupported Gemini request must not start')`)
  const base = request(fixture.root)
  const forbidden: Partial<NativeRequest>[] = [
    { isolatedCoding: true },
    { managedMcp: true },
    { tools: { instructions: '', async call() { return [] } } as NativeRequest['tools'] },
    { project: { instructions: '' } as NativeRequest['project'] },
    { capabilities: { catalog: '', async call() { return [] } } },
    { images: [{ name: 'fixture.png', mimeType: 'image/png', data: 'AA==' }] },
  ]
  try {
    const adapter = geminiEngine(fixture.command)
    for (const extra of forbidden) await assert.rejects(adapter.execute({ ...base, ...extra }), /unsupported|does not support|cannot/i)
  } finally { await rm(fixture.root, { recursive: true, force: true }) }
})

test('Gemini protocol and process failures reject instead of returning partial results', async () => {
  const fixture = await cliDouble(`const fs=require('node:fs'),input=fs.readFileSync(0,'utf8');if(input==='failure'){process.stdout.write(JSON.stringify({type:'result',status:'error',error:{message:'fixture denied'}})+String.fromCharCode(10))}else if(input==='missing-result'){process.stdout.write(JSON.stringify({type:'init',session_id:'dba0c756-f415-4ff1-9a4c-9c94d4bc0218'})+String.fromCharCode(10))}else{process.stdout.write('not-json'+String.fromCharCode(10))}`)
  const adapter = geminiEngine(fixture.command)
  try {
    await assert.rejects(adapter.execute(request(tmpdir(), { nativeModel: 'gemini-fixture', nativePrompt: 'failure' })), /fixture denied|execution failure|exit code/i)
    await assert.rejects(adapter.execute(request(tmpdir(), { nativeModel: 'gemini-fixture', nativePrompt: 'missing-result' })), /completed result/i)
    await assert.rejects(adapter.execute(request(tmpdir(), { nativeModel: 'gemini-fixture', nativePrompt: 'malformed' })), /invalid JSON/i)
  } finally { await rm(fixture.root, { recursive: true, force: true }) }
})

test('cancellation stops the native Gemini child process', async () => {
  const fixture = await cliDouble(`setInterval(()=>{},1000)`)
  const controller = new AbortController()
  const execution = geminiEngine(fixture.command).execute(request(fixture.root, { nativeModel: 'gemini-fixture', signal: controller.signal }))
  const timer = setTimeout(() => controller.abort(), 80)
  try { await assert.rejects(execution, /cancel/i) }
  finally { clearTimeout(timer); controller.abort(); await rm(fixture.root, { recursive: true, force: true }) }
})

test('Gemini rejects non-UUID session selectors and malformed model names before launching', async () => {
  const fixture = await cliDouble(`throw Error('Invalid selector must not start')`)
  try {
    const adapter = geminiEngine(fixture.command)
    for (const nativeSessionId of ['latest', '1', 'short-prefix', '']) {
      await assert.rejects(adapter.execute(request(fixture.root, { nativeModel: 'gemini-fixture', nativeSessionId })), /session ID is invalid/i)
    }
    await assert.rejects(adapter.execute(request(fixture.root, { nativeModel: '--yolo' })), /model name is invalid/i)
  } finally { await rm(fixture.root, { recursive: true, force: true }) }
})

test('Gemini requires an explicit fixed model and refuses automatic model routing before spawning', async () => {
  const fixture = await cliDouble(`throw Error('unexpected spawn')`)
  try {
    const adapter = geminiEngine(fixture.command)
    for (const nativeModel of [undefined, 'auto', 'AUTO', 'auto-gemini-2.5', 'auto-gemini-3', 'pro', 'flash', 'flash-lite']) {
      await assert.rejects(adapter.execute(request(fixture.root, { nativeModel })), /explicit|automatic|auto model|model routing/i)
    }
  } finally { await rm(fixture.root, { recursive: true, force: true }) }
})

test('Gemini rejects malformed session IDs returned by the native protocol', async () => {
  const fixture = await cliDouble(`process.stdout.write(JSON.stringify({type:'init',session_id:'latest'})+String.fromCharCode(10)+JSON.stringify({type:'result',status:'success'})+String.fromCharCode(10))`)
  try {
    await assert.rejects(geminiEngine(fixture.command).execute(request(fixture.root, { nativeModel: 'gemini-fixture' })), /session ID|session id/i)
  } finally { await rm(fixture.root, { recursive: true, force: true }) }
})

test('Gemini rejects a resumed session that returns a different native session ID', async () => {
  const requested = 'dba0c756-f415-4ff1-9a4c-9c94d4bc0218'
  const fixture = await cliDouble(protocol('9e4d9a27-2024-4571-b3d7-40e759eea0b8'))
  try {
    await assert.rejects(geminiEngine(fixture.command).execute(request(fixture.root, { nativeModel: 'gemini-fixture', nativeSessionId: requested })), /session ID.*match|resumed session/i)
  } finally { await rm(fixture.root, { recursive: true, force: true }) }
})
