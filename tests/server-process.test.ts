import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { Server } from 'node:net'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { runProcess } from '../src/server/process.js'
import { CodexProtocol } from '../src/server/engines.js'

test('a detached descendant cannot outlive its exited parent or hold runProcess pipes open', { timeout: 15000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'omnis-orphan-'))
  const pidFile = join(root, 'orphan.json')
  const script = `const {spawn}=require('node:child_process');const fs=require('node:fs');const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,windowsHide:true,stdio:['ignore',1,2]});fs.writeFileSync(process.argv[1],JSON.stringify({parent:process.pid,child:child.pid}));child.unref()`
  const controller = new AbortController()
  const running = runProcess(process.execPath, ['-e', script, pidFile], { cwd: root, signal: controller.signal, timeoutMs: 10000 }).then(value => ({ value, error: null }), error => ({ value: null, error }))
  let descendant = 0
  const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }
  try {
    let parent = 0
    for (let i = 0; i < 200; i++) {
      try { const pids = JSON.parse(await readFile(pidFile, 'utf8')); descendant = pids.child; parent = pids.parent; break } catch { await new Promise(resolve => setTimeout(resolve, 25)) }
    }
    assert.ok(descendant > 0)
    for (let i = 0; i < 100 && alive(parent); i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(alive(parent), false, 'fixture root has already exited')
    controller.abort()
    const result = await Promise.race([running, new Promise<null>(resolve => setTimeout(() => resolve(null), 1500))])
    assert.notEqual(result, null, 'cancellation must settle after the root PID has disappeared')
    assert.equal(alive(descendant), false, 'detached descendant must not survive ownership cleanup')
  } finally {
    controller.abort()
    if (descendant && alive(descendant)) try { process.kill(descendant, 'SIGKILL') } catch {}
    await running
    await rm(root, { recursive: true, force: true })
  }
})

test('process cancellation terminates an actual descendant process', async () => {
  const root = await mkdtemp(join(tmpdir(), 'omnis-process-'))
  const pidFile = join(root, 'pid.txt')
  const script = `const {spawn}=require('node:child_process');const fs=require('node:fs');const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});fs.writeFileSync(process.argv[1],String(child.pid));setInterval(()=>{},1000)`
  const controller = new AbortController()
  const running = runProcess(process.execPath, ['-e', script, pidFile], { cwd: root, signal: controller.signal, timeoutMs: 15000 })
  let descendant = 0
  try {
    for (let i = 0; i < 100; i++) {
      try { descendant = Number(await readFile(pidFile, 'utf8')); break } catch { await new Promise(resolve => setTimeout(resolve, 25)) }
    }
    assert.ok(descendant > 0)
    controller.abort()
    await assert.rejects(running, /cancel|abort/i)
    let alive = true
    for (let i = 0; i < 100 && alive; i++) {
      try { process.kill(descendant, 0); await new Promise(resolve => setTimeout(resolve, 25)) } catch { alive = false }
    }
    assert.equal(alive, false, 'descendant must be terminated, not merely the shell parent')
  } finally { controller.abort(); await running.catch(() => {}); await rm(root, { recursive: true, force: true }) }
})

test('Windows process ownership kills root and detached descendants if the daemon is forcibly terminated', { skip: process.platform !== 'win32', timeout: 15000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'omnis-owner-death-'))
  const pidFile = join(root, 'children.json')
  const program = `const {spawn}=require('node:child_process');const fs=require('node:fs');const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{detached:true,windowsHide:true,stdio:['ignore',1,2]});fs.writeFileSync(process.argv[1],JSON.stringify({parent:process.pid,child:child.pid}));setInterval(()=>{},1000)`
  const daemonCode = `import {runProcess} from ${JSON.stringify(new URL('../src/server/process.ts', import.meta.url).href)};await runProcess(process.execPath,['-e',${JSON.stringify(program)},${JSON.stringify(pidFile)}],{cwd:${JSON.stringify(root)},timeoutMs:10000})`
  const daemon = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', daemonCode], { cwd: process.cwd(), windowsHide: true, stdio: 'ignore' })
  const daemonExited = new Promise<void>(resolve => daemon.once('exit', () => resolve()))
  let pids: { parent: number; child: number } | undefined
  const alive = (pid: number) => { try { process.kill(pid, 0); return true } catch { return false } }
  try {
    for (let i = 0; i < 200; i++) {
      try { pids = JSON.parse(await readFile(pidFile, 'utf8')); break } catch { await new Promise(resolve => setTimeout(resolve, 25)) }
    }
    assert.ok(pids)
    daemon.kill('SIGKILL')
    await daemonExited
    for (let i = 0; i < 200 && (alive(pids.parent) || alive(pids.child)); i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(alive(pids.parent), false)
    assert.equal(alive(pids.child), false)
  } finally {
    daemon.kill('SIGKILL')
    if (pids) for (const pid of [pids.parent, pids.child]) if (alive(pid)) try { process.kill(pid, 'SIGKILL') } catch {}
    await daemonExited
    // A terminated Windows job can briefly retain its working directory handle.
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('owned process preserves exact Windows arguments, Unicode stdin and root exit status', async () => {
  const args = ['space value', 'quote"inside', 'backslash\\', 'trailing slash\\\\', '前文💻', '']
  const input = '用户输入\nquoted "text" and \\ paths\n'.repeat(2000)
  const script = `const fs=require('node:fs');process.stdout.write(JSON.stringify({args:process.argv.slice(1),input:fs.readFileSync(0,'utf8')}));process.exitCode=7`
  const result = await runProcess(process.execPath, ['-e', script, ...args], { cwd: tmpdir(), input, timeoutMs: 10000 })
  assert.equal(result.code, 7)
  assert.deepEqual(JSON.parse(result.stdout), { args, input })
})

test('owned launcher resolves executable names from the explicit child PATH', async () => {
  const env = { ...process.env }
  for (const key of Object.keys(env)) if (key.toLowerCase() === 'path') delete env[key]
  env.PATH = dirname(process.execPath)
  const result = await runProcess(basename(process.execPath), ['-e', 'process.stdout.write("path resolved")'], { cwd: tmpdir(), env, timeoutMs: 5000 })
  assert.equal(result.code, 0)
  assert.equal(result.stdout, 'path resolved')
})

test('synchronous spawn rejection releases its Windows control pipe', { skip: process.platform !== 'win32' }, async () => {
  // Warm the native helper before the snapshot so only control-pipe lifecycle is measured.
  await runProcess(process.execPath, ['-e', ''], { cwd: tmpdir(), timeoutMs: 5000 })
  const handles = () => (process as typeof process & { _getActiveHandles(): unknown[] })._getActiveHandles().filter(handle => handle instanceof Server) as Server[]
  const before = new Set(handles())
  try {
    await assert.rejects(runProcess(process.execPath, ['\0'], { cwd: tmpdir(), timeoutMs: 5000 }), /null bytes|invalid|must be/i)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(handles().filter(server => !before.has(server) && server.listening).length, 0, 'invalid spawn arguments must not leave a named-pipe server listening')
  } finally {
    // Ensure the intentional red test cannot strand the test runner.
    for (const server of handles()) if (!before.has(server)) server.close()
  }
})

test('process output and duration are bounded', async () => {
  await assert.rejects(runProcess(process.execPath, ['-e', "setInterval(()=>process.stdout.write('x'.repeat(8192)),1)"], { cwd: tmpdir(), timeoutMs: 5000, maxOutputBytes: 16384 }), /output.*limit/i)
  await assert.rejects(runProcess(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { cwd: tmpdir(), timeoutMs: 80 }), /timed out/i)
})

test('strict process stdout rejects malformed UTF-8 bytes including an incomplete final character', async () => {
  for (const bytes of [[0x22, 0xff, 0x22], [0x22, 0xc0, 0xaf, 0x22], [0x22, 0xed, 0xa0, 0x80, 0x22], [0x61, 0xe2, 0x82]]) {
    await assert.rejects(runProcess(process.execPath, ['-e', `process.stdout.write(Buffer.from(${JSON.stringify(bytes)}))`], { cwd: tmpdir(), timeoutMs: 5000, strictStdoutUtf8: true }), /stdout.*UTF-8/i)
  }
})

test('strict process stdout preserves fragmented Unicode and a correctly encoded replacement character', async () => {
  const script = `const chunks=[[0x22,0xe7],[0x95,0x8c,0xf0,0x9f],[0x92,0xbb,0xef],[0xbf,0xbd,0x22,0x0a]];let index=0;const timer=setInterval(()=>{process.stdout.write(Buffer.from(chunks[index++]));if(index===chunks.length)clearInterval(timer)},40)`
  const lines: string[] = []
  const result = await runProcess(process.execPath, ['-e', script], { cwd: tmpdir(), timeoutMs: 5000, strictStdoutUtf8: true, onLine: line => lines.push(line) })
  assert.equal(result.code, 0); assert.equal(result.stdout, '"界💻�"\n'); assert.deepEqual(lines, ['"界💻�"'])
})

test('default process stdout retains replacement decoding for existing callers', async () => {
  const result = await runProcess(process.execPath, ['-e', 'process.stdout.write(Buffer.from([0x22,0xff,0x22]))'], { cwd: tmpdir(), timeoutMs: 5000 })
  assert.equal(result.code, 0); assert.equal(result.stdout, '"�"')
})

test('Codex JSON protocol detects failure despite exit zero and preserves known usage', () => {
  const failed = new CodexProtocol()
  failed.line(JSON.stringify({ type: 'turn.failed', error: { message: 'sandbox denied write' } }))
  assert.throws(() => failed.result(), /sandbox denied write/)
  const success = new CodexProtocol()
  success.line(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Actual agent output' } }))
  success.line(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 30, cached_input_tokens: 10, output_tokens: 5 } }))
  assert.deepEqual(success.result(), { content: 'Actual agent output', usage: { inputTokens: 30, cachedTokens: 10, outputTokens: 5, costUsd: null } })
  assert.throws(() => new CodexProtocol().result(), /completed/i)
})
