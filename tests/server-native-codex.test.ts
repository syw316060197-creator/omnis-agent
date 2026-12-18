import test from 'node:test'
import assert from 'node:assert/strict'
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { CodexProtocol, createEngines, type ExecutionRequest } from '../src/server/engines.js'

const THREAD_ID = '0199a213-81c0-7800-8aa1-bbab2a035a53'

function request(path: string): ExecutionRequest {
  return { workspace: { id: 'fixture', name: 'Temporary fixture', path, isGit: false, createdAt: '' },
    prompt: 'current turn', context: [{ id: 'old', sessionId: 's', turnId: 't', role: 'user', content: 'PRIVATE_HISTORY', createdAt: '' }],
    memory: 'PRIVATE_MEMORY', handoff: 'PRIVATE_HANDOFF', codexModel: 'legacy-model', timeoutMs: 10000, signal: new AbortController().signal }
}

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), 'omnis-native-codex-')), entry = join(root, 'codex.mjs')
  await writeFile(entry, `import {readFileSync,readdirSync} from 'node:fs';
const args=process.argv.slice(2), input=readFileSync(0,'utf8'), resume=args.indexOf('resume');
if(input==='WAIT'){setInterval(()=>{},1000)}else if(input==='MALFORMED'){console.log('not-json')}else{
const thread_id=input==='WRONG_THREAD'?'0199a213-81c0-7800-8aa1-bbab2a035a54':resume>=0?args[resume+1]:'${THREAD_ID}';
console.log(JSON.stringify({type:'thread.started',thread_id}));
if(input==='OUTPUT_FILES')console.log(JSON.stringify({type:'item.completed',item:{type:'file_change',status:'completed',changes:[{kind:'add',path:'report.md'},{kind:'update',path:'notes.md'},{kind:'delete',path:'removed.md'}]}}));
console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:JSON.stringify({args,input,cwd:process.cwd(),entries:readdirSync('.'),daemonSecret:process.env.OMNIS_ACCESS_TOKEN,apiSecret:process.env.OMNIS_API_KEY})}}));
if(input==='FAIL')console.log(JSON.stringify({type:'turn.failed',error:{message:'fixture failure'}}));
else console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:100,cached_input_tokens:64,output_tokens:7}}));}`)
  const previous = process.env.OMNIS_CODEX_PATH
  process.env.OMNIS_CODEX_PATH = entry
  const engine = (await createEngines()).get('codex')!
  return { root, engine, close: async () => { previous === undefined ? delete process.env.OMNIS_CODEX_PATH : process.env.OMNIS_CODEX_PATH = previous; await rm(root, { recursive: true, force: true }) } }
}

function configs(args: string[]): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  for (let i = 0; i < args.length; i++) if (args[i] === '-c') {
    const raw = args[++i], split = raw.indexOf('=')
    result[raw.slice(0, split)] = JSON.parse(raw.slice(split + 1))
  }
  return result
}

test('Codex reports the actual completed thread and usage, and ordinary coding retains native tools', async () => {
  const f = await fixture()
  try {
    assert.equal(f.engine.descriptor.capabilities.nativeSession, true)
    assert.equal(f.engine.descriptor.capabilities.nativeChat, true)
    assert.equal(f.engine.descriptor.capabilities.textDelegation, true)
    const result = await f.engine.execute({ ...request(f.root), persistNativeSession: true })
    assert.equal(result.nativeSessionId, THREAD_ID)
    assert.deepEqual(result.usage, { inputTokens: 100, cachedTokens: 64, outputTokens: 7, costUsd: null })
    const seen = JSON.parse(result.content)
    assert.equal(seen.cwd, f.root)
    assert.equal(seen.args[seen.args.indexOf('--sandbox') + 1], 'workspace-write')
    assert.equal(seen.args.includes('--ephemeral'), false)
    assert.equal(seen.args.includes('--ignore-user-config'), false)
    assert.equal(configs(seen.args)['features.multi_agent'], undefined)
    assert.match(seen.input, /PRIVATE_HISTORY[\s\S]*current turn/)
  } finally { await f.close() }
})

test('Codex capability context does not remove writable persistent coding tools', async () => {
  const f = await fixture()
  try {
    const input = { ...request(f.root), persistNativeSession: true, capabilities: { catalog: 'fixture hints', async call() { return {} } } }
    const result = await f.engine.execute(input)
    const seen = JSON.parse(result.content), config = configs(seen.args)
    assert.equal(seen.args[seen.args.indexOf('--sandbox') + 1], 'workspace-write')
    assert.equal(seen.args.includes('--ephemeral'), false)
    assert.equal(config['features.multi_agent'], undefined)
    assert.equal(result.nativeSessionId, THREAD_ID)
  } finally { await f.close() }
})

test('Codex can suppress native delegation without restricting the resumable main coding turn', async () => {
  const f = await fixture()
  try {
    const input = { ...request(f.root), nativeSessionId: THREAD_ID, persistNativeSession: true, suppressNativeDelegation: true }
    const result = await f.engine.execute(input)
    const seen = JSON.parse(result.content), config = configs(seen.args), resume = seen.args.indexOf('resume')
    assert.equal(seen.args[seen.args.indexOf('--sandbox') + 1], 'workspace-write')
    assert.equal(seen.args.includes('--ephemeral'), false)
    assert.equal(config['features.multi_agent'], false)
    assert.equal(config['features.multi_agent_v2'], false)
    assert.equal(config['features.shell_tool'], undefined)
    assert.deepEqual(seen.args.slice(resume), ['resume', THREAD_ID, '-'])
    assert.equal(result.nativeSessionId, THREAD_ID)
  } finally { await f.close() }
})

test('Codex resumes only the exact provided thread with complete current input and explicit native model', async () => {
  const f = await fixture()
  try {
    const result = await f.engine.execute({ ...request(f.root), nativeSessionId: THREAD_ID, nativeModel: 'selected-model', nativePrompt: 'Complete current turn only', persistNativeSession: true })
    const seen = JSON.parse(result.content), resume = seen.args.indexOf('resume')
    assert.ok(resume > seen.args.indexOf('exec'))
    assert.deepEqual(seen.args.slice(resume), ['resume', THREAD_ID, '-'])
    assert.equal(seen.args.includes('--last'), false)
    assert.equal(seen.args.includes('--ephemeral'), false)
    assert.equal(seen.args[seen.args.indexOf('--model') + 1], 'selected-model')
    assert.ok(seen.args.indexOf('--sandbox') < resume)
    assert.ok(seen.args.indexOf('--json') < resume)
    assert.equal(seen.input, 'Complete current turn only')
    assert.equal(result.nativeSessionId, THREAD_ID)
    await assert.rejects(f.engine.execute({ ...request(f.root), persistNativeSession: true, nativeSessionId: THREAD_ID, nativePrompt: 'WRONG_THREAD' }), /thread|session/i)
    await assert.rejects(f.engine.execute({ ...request(f.root), persistNativeSession: true, nativeSessionId: '--last' }), /session.*invalid|invalid.*session/i)
  } finally { await f.close() }
})

test('Codex read-only main conversations resume with native tools and ambient MCP disabled', async () => {
  const f = await fixture()
  try {
    const result = await f.engine.execute({ ...request(f.root), readOnly: true, nativeSessionId: THREAD_ID, persistNativeSession: true })
    const seen = JSON.parse(result.content), config = configs(seen.args)
    assert.deepEqual(seen.args.slice(seen.args.indexOf('resume')), ['resume', THREAD_ID, '-'])
    assert.equal(seen.args[seen.args.indexOf('--sandbox') + 1], 'read-only')
    assert.equal(seen.args.includes('--ephemeral'), false)
    assert.ok(seen.args.includes('--ignore-user-config'))
    assert.deepEqual(config.mcp_servers, {})
    for (const feature of ['apps', 'plugins', 'hooks', 'shell_tool', 'unified_exec', 'browser_use', 'computer_use', 'image_generation', 'multi_agent', 'multi_agent_v2', 'view_image']) assert.equal(config[`features.${feature}`], false, feature)
  } finally { await f.close() }
})

test('Codex delegated text tasks use a fresh temporary cwd, no project permissions or sessions, and remove it afterward', async () => {
  const f = await fixture()
  try {
    const result = await f.engine.execute({ ...request(f.root), nativePrompt: 'Independent text task', delegated: true, nativeSessionId: THREAD_ID, persistNativeSession: true, managedMcp: true,
      project: { instructions: 'PRIVATE_PROJECT', definitions: [], async call() { throw new Error('must never call') }, mcp: { command: 'PRIVATE_MCP', args: [], env: {} } },
      capabilities: { catalog: 'PRIVATE_CATALOG', async call() { throw new Error('must never call') } } })
    const seen = JSON.parse(result.content), config = configs(seen.args)
    assert.notEqual(seen.cwd, f.root)
    assert.deepEqual(seen.entries, [])
    assert.equal(seen.input, 'Independent text task')
    assert.equal(seen.args.includes('resume'), false)
    assert.equal(seen.args[seen.args.indexOf('--sandbox') + 1], 'read-only')
    assert.ok(seen.args.includes('--ignore-user-config') && seen.args.includes('--ignore-rules') && seen.args.includes('--ephemeral'))
    assert.deepEqual(config.mcp_servers, {})
    assert.equal(config['features.multi_agent'], false)
    assert.equal(config['features.shell_tool'], false)
    assert.doesNotMatch(JSON.stringify(seen), /PRIVATE_HISTORY|PRIVATE_MEMORY|PRIVATE_HANDOFF|PRIVATE_PROJECT|PRIVATE_MCP|PRIVATE_CATALOG/)
    assert.equal(result.nativeSessionId, undefined)
    await assert.rejects(access(seen.cwd))
  } finally { await f.close() }
})

test('Codex isolated coding and nonpersistent requests cannot resume or expose a persistent ID', async () => {
  const f = await fixture()
  try {
    for (const options of [{ persistNativeSession: false }, { isolatedCoding: true }, { readOnly: true }]) {
      const result = await f.engine.execute({ ...request(f.root), nativeSessionId: THREAD_ID, ...options })
      const seen = JSON.parse(result.content)
      assert.equal(seen.args.includes('resume'), false)
      assert.ok(seen.args.includes('--ephemeral'))
      assert.equal(result.nativeSessionId, undefined)
      if ('isolatedCoding' in options) assert.equal(configs(seen.args)['features.multi_agent'], false)
    }
  } finally { await f.close() }
})

test('Codex failures, malformed output, timeout and abort never produce successful results', async () => {
  const f = await fixture()
  try {
    await assert.rejects(f.engine.execute({ ...request(f.root), nativePrompt: 'FAIL' }), /fixture failure/)
    await assert.rejects(f.engine.execute({ ...request(f.root), nativePrompt: 'MALFORMED' }), /invalid JSON/)
    await assert.rejects(f.engine.execute({ ...request(f.root), nativePrompt: 'WAIT', timeoutMs: 80 }), /timed out/)
    const controller = new AbortController(), running = f.engine.execute({ ...request(f.root), nativePrompt: 'WAIT', signal: controller.signal })
    setTimeout(() => controller.abort(), 80)
    await assert.rejects(running, /cancelled/)
  } finally { await f.close() }
})

test('Codex malformed or absent token fields stay unknown instead of being estimated', () => {
  const protocol = new CodexProtocol()
  protocol.line(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: -1, output_tokens: '7', cached_input_tokens: null } }))
  assert.deepEqual(protocol.result(false).usage, { inputTokens: null, outputTokens: null, cachedTokens: null, costUsd: null })
})

test('Codex does not report a persistent success when the CLI omitted its thread ID', () => {
  const protocol = new CodexProtocol()
  protocol.line(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 2, output_tokens: 1 } }))
  assert.throws(() => protocol.result(true), /thread ID/i)
})

test('Codex permits a complete legacy result without requiring a thread ID', () => {
  const protocol = new CodexProtocol()
  protocol.line(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Finished without a session' } }))
  protocol.line(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 2, output_tokens: 1 } }))
  const result = protocol.result()
  assert.equal(result.content, 'Finished without a session')
  assert.equal(result.nativeSessionId, undefined)
})

test('Codex reports file evidence only from structured successful file and tool events', () => {
  const evidence: string[] = []
  const protocol = new CodexProtocol(undefined, undefined, (kind: string) => evidence.push(kind))
  protocol.line(JSON.stringify({ type: 'item.completed', item: { type: 'file_change', changes: [
    { kind: 'add', path: 'PRIVATE_PATH' }, { kind: 'delete', path: 'OLD_PATH' },
  ] } }))
  protocol.line(JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: 'cat PRIVATE_PATH', exit_code: 0 } }))
  protocol.line(JSON.stringify({ type: 'item.completed', item: { type: 'mcp_tool_call', server: 'fixture', tool: 'read_file', status: 'completed', output: 'PRIVATE_CONTENT' } }))
  protocol.line(JSON.stringify({ type: 'item.completed', item: { type: 'mcp_tool_call', server: 'fixture', tool: 'write_file', status: 'failed', output: 'PRIVATE_CONTENT' } }))
  protocol.line(JSON.stringify({ type: 'item.completed', item: { type: 'file_change', status: 'failed', changes: [{ kind: 'update', path: 'PRIVATE_PATH' }] } }))
  protocol.line(JSON.stringify({ type: 'item.completed', item: { type: 'file_change', changes: [{}] } }))
  protocol.line(JSON.stringify({ type: 'item.completed', item: { type: 'mcp_tool_call', tool: 'write_file', status: 'completed', result: { isError: true } } }))

  assert.deepEqual(evidence, ['write', 'read'])
  assert.doesNotMatch(JSON.stringify(evidence), /PRIVATE|OLD_PATH/)
})

test('Codex output files come only from successful structured additions and updates', () => {
  const files: string[] = []
  const protocol = new CodexProtocol(undefined, undefined, undefined, path => files.push(path))
  protocol.line(JSON.stringify({ type: 'item.started', item: { type: 'file_change', changes: [{ kind: 'add', path: 'not-finished.txt' }] } }))
  protocol.line(JSON.stringify({ type: 'item.completed', item: { type: 'file_change', changes: [
    { kind: 'add', path: 'reports/new.md' }, { kind: 'update', path: 'reports/existing.md' },
    { kind: 'delete', path: 'reports/deleted.md' }, { kind: 'unknown', path: 'unknown.md' },
    null, {}, { kind: 'add', path: '   ' }, { kind: 'update', path: 42 },
  ] } }))
  protocol.line(JSON.stringify({ type: 'item.completed', item: { type: 'file_change', status: 'completed', changes: [{ kind: 'update', path: 'complete.txt' }] } }))
  protocol.line(JSON.stringify({ type: 'item.completed', item: { type: 'file_change', status: 'failed', changes: [{ kind: 'add', path: 'failed.txt' }] } }))
  protocol.line(JSON.stringify({ type: 'item.completed', item: { type: 'file_change', status: 'completed', error: { message: 'failed' }, changes: [{ kind: 'add', path: 'error.txt' }] } }))
  protocol.line(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Created claimed.txt' } }))
  protocol.line(JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', command: 'echo success > claimed.txt', exit_code: 0 } }))
  assert.deepEqual(files, ['reports/new.md', 'reports/existing.md', 'complete.txt'])
})

test('the Codex adapter forwards CLI file-change output paths to the request collector', async () => {
  const f = await fixture(), files: string[] = []
  try {
    await f.engine.execute({ ...request(f.root), nativePrompt: 'OUTPUT_FILES', onOutputFile: path => files.push(path) })
    assert.deepEqual(files, ['report.md', 'notes.md'])
  } finally { await f.close() }
})
