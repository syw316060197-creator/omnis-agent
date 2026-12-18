import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile, spawn, type ChildProcess } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
type Ready = { type: 'ready'; url: string; dataDir: string }

async function launch(dataDir: string) {
  const child = spawn(process.execPath, ['--import', 'tsx', 'src/server/main.ts'], {
    cwd: root, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: { ...process.env, OMNIS_DATA_DIR: dataDir, OMNIS_HOST: '127.0.0.1', OMNIS_PORT: '0',
      OMNIS_ACCESS_TOKEN: '', OMNIS_API_KEY: '', OMNIS_API_BASE_URL: '', OMNIS_MODEL: '' },
  })
  let stdout = '', stderr = ''
  child.stderr!.on('data', chunk => { stderr += chunk.toString() })
  const exit = new Promise<{code: number | null, signal: NodeJS.Signals | null}>(resolve => {
    child.once('exit', (code, signal) => resolve({ code, signal }))
  })
  const ready = new Promise<Ready>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`No ready line: ${stderr}`)), 10000)
    child.stdout!.on('data', chunk => {
      stdout += chunk.toString()
      for (const line of stdout.split('\n')) {
        try {
          const value = JSON.parse(line)
          if (value.type === 'ready') { clearTimeout(timer); resolve(value) }
        } catch { /* Partial lines and non-protocol diagnostics are not readiness. */ }
      }
    })
    child.once('error', error => { clearTimeout(timer); reject(error) })
    child.once('exit', code => { clearTimeout(timer); reject(new Error(`Daemon exited (${code}): ${stderr}`)) })
  })
  return { child, exit, ready, output: () => stdout + stderr }
}

async function forceCleanup(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) return
  if (process.platform === 'win32') {
    const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
    await new Promise(resolve => killer.once('close', resolve))
  } else child.kill('SIGKILL')
}

async function boundedExit(runtime: Awaited<ReturnType<typeof launch>>) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([runtime.exit, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('Daemon did not exit after graceful shutdown')), 7000)
    })])
  } finally { if (timer) clearTimeout(timer) }
}

test('real daemon emits no token and handles desktop IPC and local HTTP shutdown', {timeout: 45000}, async () => {
  const dataDir = await mkdtemp(join(tmpdir(), 'omnis-launch-'))
  let runtime: Awaited<ReturnType<typeof launch>> | undefined
  try {
    runtime = await launch(dataDir)
    const first = await runtime.ready
    assert.equal(first.dataDir, dataDir)
    const token = (await readFile(join(dataDir, 'access-token'), 'utf8')).trim()
    assert.ok(token.length >= 32)
    const health = await (await fetch(`${first.url}/api/health`)).json()
    assert.equal(health.status, 'ok')
    assert.equal(JSON.stringify(health).includes(dataDir), false)
    assert.equal(runtime.output().includes(token), false)
    runtime.child.send({ type: 'shutdown' })
    assert.deepEqual(await boundedExit(runtime), { code: 0, signal: null })
    runtime = await launch(dataDir)
    const second = await runtime.ready
    assert.equal((await readFile(join(dataDir, 'access-token'), 'utf8')).trim(), token)
    const unauthenticated = await fetch(`${second.url}/api/shutdown`, {method: 'POST', headers:{Origin:second.url}})
    assert.equal(unauthenticated.status, 401)
    const auth = await fetch(`${second.url}/api/auth`, { method:'POST', headers:{'Content-Type':'application/json',Origin:second.url}, body:JSON.stringify({token}) })
    assert.equal(auth.status, 200)
    const cookie = auth.headers.get('set-cookie')!.split(';')[0]
    const shutdown = await fetch(`${second.url}/api/shutdown`, { method:'POST', headers:{Cookie:cookie,Origin:second.url} })
    assert.equal(shutdown.status, 200)
    assert.deepEqual(await boundedExit(runtime), { code: 0, signal: null })
    assert.equal(runtime.output().includes(token), false)
    if (process.platform === 'win32') {
      runtime = await launch(dataDir)
      const third = await runtime.ready
      const powershell = join(process.env.SystemRoot ?? 'C:/Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
      const stopped = await promisify(execFile)(powershell, ['-NoProfile', '-NonInteractive', '-File', join(root, 'scripts', 'stop.ps1'),
        '-DataDir', dataDir, '-Port', new URL(third.url).port], { windowsHide: true, timeout: 15000, env: { ...process.env, OMNIS_ACCESS_TOKEN: '' } })
      assert.match(stopped.stdout, /shutdown requested/)
      assert.deepEqual(await boundedExit(runtime), { code: 0, signal: null })
    }
  } finally {
    if (runtime) await forceCleanup(runtime.child)
    await rm(dataDir, {recursive:true,force:true})
  }
})
