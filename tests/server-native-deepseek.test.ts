import test from 'node:test'
import assert from 'node:assert/strict'
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deepseekEngine } from '../src/server/native-deepseek.js'
import type { ExecutionRequest } from '../src/server/engines.js'

function request(path: string, overrides: Partial<ExecutionRequest> = {}): ExecutionRequest {
  return { workspace: { id: 'dsh-fixture', name: 'Temporary dsh fixture', path, isGit: false, createdAt: '' }, prompt: 'fallback prompt', context: [], memory: '', signal: new AbortController().signal, timeoutMs: 10000, codexModel: '', ...overrides }
}

async function cliDouble(body: string) {
  const root = await mkdtemp(join(tmpdir(), 'omnis-dsh-fixture-'))
  const script = join(root, 'dsh-double.cjs')
  await writeFile(script, body, 'utf8')
  return { root, command: { command: process.execPath, prefix: [script] } }
}

// Released @deepseek-ai/dsh-headless@0.3.0-rc.2: camelCase step usage and final.reason.
function protocol(sessionId = 'session-dsh-fixture', steps: unknown[] = [{ inputTokens: 10, outputTokens: 4, cacheReadTokens: 7 }, { inputTokens: 6, outputTokens: 3, cacheReadTokens: 2 }]): string {
  return 'const emit=e=>process.stdout.write(JSON.stringify(e)+String.fromCharCode(10));'
    + 'emit({type:"session",sessionId:' + JSON.stringify(sessionId) + ',cwd:process.cwd()});'
    + 'emit({type:"status",phase:"turn_start",turn:1});'
    + 'for(const [step,usage] of ' + JSON.stringify(steps) + '.entries()){emit({type:"status",phase:"step_start",turn:1,step});emit({type:"status",phase:"step_end",turn:1,step,...usage===null?{}:{usage}})}'
    + 'emit({type:"text",text:"truncated event preview",truncated:true});'
    + 'emit({type:"status",phase:"turn_end",turn:1,reason:{kind:"completed"}});'
    + 'emit({type:"final",sessionId:' + JSON.stringify(sessionId) + ',reason:{kind:"completed"},text:"DeepSeek fixture response"});'
}

test('missing dsh reports not ready and unsafe modes are honestly unavailable', async () => {
  const adapter = deepseekEngine(null)
  assert.equal(adapter.descriptor.id, 'deepseek')
  assert.equal(adapter.descriptor.ready, false)
  assert.match(adapter.descriptor.reason ?? '', /dsh.*not found|not found.*dsh/i)
  assert.equal(adapter.descriptor.capabilities.nativeSession, true)
  assert.equal(adapter.descriptor.capabilities.nativeChat, false)
  assert.equal(adapter.descriptor.capabilities.textDelegation, false)
  assert.equal(adapter.descriptor.capabilities.projectRead, false)
  await assert.rejects(adapter.execute(request(tmpdir())), /not found|unavailable/i)
})

test('direct dsh coding uses released protocol, exact stdin, native workspace, and observed usage', async () => {
  const fixture = await cliDouble('const fs=require("node:fs"),args=process.argv.slice(2);'
    + 'if(JSON.stringify(args)!==JSON.stringify(["--profile","headless","--json","--approval-policy","never","-"]))throw Error("Wrong protocol: "+JSON.stringify(args));'
    + 'if(process.cwd()!==' + JSON.stringify(tmpdir()) + ')throw Error("Workspace changed");'
    + 'if(fs.readFileSync(0,"utf8")!=="composed native prompt\\n")throw Error("Prompt changed");'
    + 'if(process.env.OMNIS_ACCESS_TOKEN||process.env.OMNIS_API_KEY)throw Error("Daemon secret leaked");' + protocol())
  const old = { access: process.env.OMNIS_ACCESS_TOKEN, api: process.env.OMNIS_API_KEY }
  process.env.OMNIS_ACCESS_TOKEN = 'test-only-access'; process.env.OMNIS_API_KEY = 'test-only-key'
  try {
    const adapter = deepseekEngine(fixture.command)
    assert.equal(adapter.descriptor.capabilities.tools, true)
    assert.equal(adapter.descriptor.capabilities.fileWrite, true)
    assert.equal(adapter.descriptor.capabilities.shellExec, true)
    const result = await adapter.execute(request(tmpdir(), { nativePrompt: 'composed native prompt\n' }))
    assert.equal(result.content, 'DeepSeek fixture response')
    assert.equal(result.nativeSessionId, 'session-dsh-fixture')
    assert.deepEqual(result.usage, { inputTokens: 25, outputTokens: 7, cachedTokens: 9, costUsd: null })
  } finally {
    if (old.access === undefined) delete process.env.OMNIS_ACCESS_TOKEN; else process.env.OMNIS_ACCESS_TOKEN = old.access
    if (old.api === undefined) delete process.env.OMNIS_API_KEY; else process.env.OMNIS_API_KEY = old.api
    await rm(fixture.root, { recursive: true, force: true })
  }
})

test('desktop Electron mode reaches only the DeepSeek child process', async () => {
  const fixture = await cliDouble('if(process.env.ELECTRON_RUN_AS_NODE!=="1"){process.stderr.write("missing child Electron mode");process.exitCode=23}else{' + protocol() + '}')
  const previous = process.env.ELECTRON_RUN_AS_NODE
  delete process.env.ELECTRON_RUN_AS_NODE
  try {
    const result = await deepseekEngine({ ...fixture.command, env: { ELECTRON_RUN_AS_NODE: '1' } }).execute(request(tmpdir()))
    assert.equal(result.content, 'DeepSeek fixture response')
    assert.equal(process.env.ELECTRON_RUN_AS_NODE, undefined)
  } finally {
    if (previous === undefined) delete process.env.ELECTRON_RUN_AS_NODE; else process.env.ELECTRON_RUN_AS_NODE = previous
    await rm(fixture.root, { recursive: true, force: true })
  }
})

test('dsh resumes the exact requested identity and preserves opaque whitespace', async () => {
  const sessionId = ' session-opaque-native-id '
  const fixture = await cliDouble('const fs=require("node:fs"),args=process.argv.slice(2);'
    + 'if(args[args.indexOf("--session-id")+1]!==' + JSON.stringify(sessionId) + ')throw Error("Identity changed");'
    + 'if(args.includes("--resume")||args.includes("--continue")||args.includes("--permission-mode")||args.includes("--patch"))throw Error("Native settings changed");'
    + 'if(fs.readFileSync(0,"utf8")!=="resume prompt")throw Error("Prompt missing");' + protocol(sessionId))
  try {
    const result = await deepseekEngine(fixture.command).execute(request(tmpdir(), { nativeSessionId: sessionId, nativePrompt: 'resume prompt', persistNativeSession: true }))
    assert.equal(result.nativeSessionId, sessionId)
  } finally { await rm(fixture.root, { recursive: true, force: true }) }
})

test('explicit dsh model uses a temporary official patch and cleans it after execution', async () => {
  const fixture = await cliDouble('const fs=require("node:fs"),args=process.argv.slice(2);'
    + 'if(args.includes("--model"))throw Error("Unsupported --model");const path=args[args.indexOf("--patch")+1];'
    + 'if(!path||args.indexOf("--patch")>args.indexOf("--json"))throw Error("Patch is not launcher flag");'
    + 'const patch=JSON.parse(fs.readFileSync(path,"utf8"));if(JSON.stringify(patch)!==JSON.stringify([{id:"agent-default-model",config:{provider:"deepseek-official",model:"deepseek-fixture"}}]))throw Error("Wrong model overlay");'
    + 'fs.writeFileSync(require("node:path").join(process.env.DSH_FIXTURE_ROOT,"model-path.txt"),path);' + protocol())
  const oldRoot = process.env.DSH_FIXTURE_ROOT; process.env.DSH_FIXTURE_ROOT = fixture.root
  try {
    await deepseekEngine(fixture.command).execute(request(tmpdir(), { nativeModel: 'deepseek-fixture' }))
    const modelPath = await readFile(join(fixture.root, 'model-path.txt'), 'utf8')
    await assert.rejects(access(modelPath), { code: 'ENOENT' })
  } finally {
    if (oldRoot === undefined) delete process.env.DSH_FIXTURE_ROOT; else process.env.DSH_FIXTURE_ROOT = oldRoot
    await rm(fixture.root, { recursive: true, force: true })
  }
})

test('dsh sums disjoint uncached, read and write inputs, preserves unknowns and counts reasoning only once', async () => {
  const fixture = await cliDouble('const input=require("node:fs").readFileSync(0,"utf8");'
    + 'if(input==="missing-step"){' + protocol('session-usage', [{ inputTokens: 10, outputTokens: 4, cacheReadTokens: 7 }, null]) + '}'
    + 'else if(input==="missing-cache"){' + protocol('session-usage', [{ inputTokens: 10, outputTokens: 4 }]) + '}'
    + 'else if(input==="cached"){' + protocol('session-usage', [{ inputTokens: 314, outputTokens: 24, cacheReadTokens: 768, cacheWriteTokens: 9, reasoningTokens: 6 }]) + '}'
    + 'else if(input==="invalid-cache"){' + protocol('session-usage', [{ inputTokens: 10, outputTokens: 4, cacheReadTokens: 7, cacheWriteTokens: -1 }]) + '}'
    + 'else if(input==="invalid"){' + protocol('session-usage', [{ inputTokens: -1, outputTokens: 4, cacheReadTokens: '7' }]) + '}'
    + 'else{' + protocol('session-usage', []) + '}')
  try {
    const adapter = deepseekEngine(fixture.command)
    assert.deepEqual((await adapter.execute(request(tmpdir(), { nativePrompt: 'missing-step' }))).usage, { inputTokens: null, outputTokens: null, cachedTokens: null, costUsd: null })
    assert.deepEqual((await adapter.execute(request(tmpdir(), { nativePrompt: 'missing-cache' }))).usage, { inputTokens: 10, outputTokens: 4, cachedTokens: null, costUsd: null })
    assert.deepEqual((await adapter.execute(request(tmpdir(), { nativePrompt: 'cached' }))).usage, { inputTokens: 1091, outputTokens: 24, cachedTokens: 768, costUsd: null })
    assert.deepEqual((await adapter.execute(request(tmpdir(), { nativePrompt: 'invalid-cache' }))).usage, { inputTokens: null, outputTokens: 4, cachedTokens: 7, costUsd: null })
    assert.deepEqual((await adapter.execute(request(tmpdir(), { nativePrompt: 'invalid' }))).usage, { inputTokens: null, outputTokens: 4, cachedTokens: null, costUsd: null })
    assert.deepEqual((await adapter.execute(request(tmpdir(), { nativePrompt: 'none' }))).usage, { inputTokens: null, outputTokens: null, cachedTokens: null, costUsd: null })
  } finally { await rm(fixture.root, { recursive: true, force: true }) }
})

test('dsh refuses unsafe and unsupported contexts before starting a process', async () => {
  const fixture = await cliDouble('require("node:fs").writeFileSync(require("node:path").join(process.env.DSH_FIXTURE_ROOT,"started"),"started");' + protocol())
  const oldRoot = process.env.DSH_FIXTURE_ROOT; process.env.DSH_FIXTURE_ROOT = fixture.root
  const extras: Partial<ExecutionRequest>[] = [
    { readOnly: true }, { readOnly: true, persistNativeSession: true }, { delegated: true, nativeSessionId: 'do-not-resume' },
    { isolatedCoding: true }, { persistNativeSession: false }, { managedMcp: true },
    { tools: { instructions: '', async call() { return [] } } as ExecutionRequest['tools'] },
    { project: { instructions: '' } as ExecutionRequest['project'] }, { capabilities: { catalog: '', async call() { return [] } } },
    { images: [{ name: 'fixture.png', mimeType: 'image/png', data: 'AA==' }] },
  ]
  try {
    const adapter = deepseekEngine(fixture.command)
    for (const extra of extras) await assert.rejects(adapter.execute(request(tmpdir(), extra)), /does not support|cannot safely|unsupported/i)
    await assert.rejects(access(join(fixture.root, 'started')), { code: 'ENOENT' })
  } finally {
    if (oldRoot === undefined) delete process.env.DSH_FIXTURE_ROOT; else process.env.DSH_FIXTURE_ROOT = oldRoot
    await rm(fixture.root, { recursive: true, force: true })
  }
})

test('dsh validates prompt, session, and model before process execution', async () => {
  const fixture = await cliDouble('throw Error("Must not start")')
  try {
    const adapter = deepseekEngine(fixture.command)
    await assert.rejects(adapter.execute(request(tmpdir(), { nativePrompt: '    ' })), /prompt|text|task/i)
    await assert.rejects(adapter.execute(request(tmpdir(), { nativePrompt: 'x'.repeat(400001) })), /limit|prompt/i)
    for (const nativeSessionId of ['', ' ', 'a'.repeat(201), 'session-\u0000']) await assert.rejects(adapter.execute(request(tmpdir(), { nativeSessionId })), /session.*invalid/i)
    for (const nativeModel of ['', ' ', 'a'.repeat(201), 'model\u0000']) await assert.rejects(adapter.execute(request(tmpdir(), { nativeModel })), /model.*invalid/i)
  } finally { await rm(fixture.root, { recursive: true, force: true }) }
})

test('dsh requires a successful terminal contract and rejects partial or mismatched results', async () => {
  const fixture = await cliDouble('const input=require("node:fs").readFileSync(0,"utf8"),out=e=>process.stdout.write(JSON.stringify(e)+String.fromCharCode(10));'
    + 'if(input==="malformed")process.stdout.write("not-json\\n");'
    + 'else if(input==="missing")out({type:"session",sessionId:"session-test"});'
    + 'else if(input==="error"){out({type:"error",message:"fixture authorization denied"});process.exitCode=1}'
    + 'else if(input==="reason"){out({type:"session",sessionId:"session-test"});out({type:"final",sessionId:"session-test",reason:{kind:"error",error:{code:"FIXTURE_DENIED",message:"fixture tool failure"}},text:"partial"});process.exitCode=1}'
    + 'else if(input==="exit"){' + protocol('session-test') + 'process.stderr.write("fixture loader failed");process.exitCode=9}'
    + 'else if(input==="mismatch"){out({type:"session",sessionId:"session-test"});out({type:"final",sessionId:"session-other",reason:{kind:"completed"},text:"wrong"})}'
    + 'else if(input==="null-reason"){out({type:"session",sessionId:"session-test"});out({type:"final",sessionId:"session-test",reason:null,text:"partial"})}'
    + 'else if(input==="huge"){out({type:"session",sessionId:"session-test"});out({type:"final",sessionId:"session-test",reason:{kind:"completed"},text:"x".repeat(131073)})}'
    + 'else{out({type:"session",sessionId:"session-test"});out({type:"final",sessionId:"session-test",reason:{kind:"completed"},text:"first"});out({type:"final",sessionId:"session-test",reason:{kind:"completed"},text:"second"})}')
  try {
    const adapter = deepseekEngine(fixture.command)
    for (const [nativePrompt, expected] of [
      ['malformed', /invalid JSON/i], ['missing', /completed|terminal|final/i], ['error', /fixture authorization denied/i],
      ['reason', /fixture tool failure|FIXTURE_DENIED/i], ['exit', /code 9.*fixture loader failed/i],
      ['mismatch', /session.*mismatch|identity/i], ['null-reason', /completed|terminal|final/i],
      ['huge', /output limit/i], ['duplicate', /final|terminal|duplicate/i],
    ] as const) await assert.rejects(adapter.execute(request(tmpdir(), { nativePrompt })), expected)
  } finally { await rm(fixture.root, { recursive: true, force: true }) }
})

test('dsh cancellation and timeout stop the owned child process', async () => {
  const fixture = await cliDouble('setInterval(()=>{},1000)')
  const controller = new AbortController()
  const pending = deepseekEngine(fixture.command).execute(request(tmpdir(), { signal: controller.signal }))
  const timer = setTimeout(() => controller.abort(), 80)
  try {
    await assert.rejects(pending, /cancel/i)
    await assert.rejects(deepseekEngine(fixture.command).execute(request(tmpdir(), { timeoutMs: 50 })), /timed out/i)
  } finally { clearTimeout(timer); controller.abort(); await rm(fixture.root, { recursive: true, force: true }) }
})
