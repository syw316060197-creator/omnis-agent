import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { createServer } from 'node:net'
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const powershell = join(process.env.SystemRoot ?? 'C:/Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
const quote = (value: string) => `'${value.replaceAll("'", "''")}'`
type Ready = { type: 'ready'; url: string; dataDir: string }

async function freePort() {
  const server = createServer()
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const port = (server.address() as { port: number }).port
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
  return port
}

async function within<T>(promise: Promise<T>, milliseconds: number, message: () => string) {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(message())), milliseconds) })])
  } finally { if (timer) clearTimeout(timer) }
}

async function forceCleanup(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) return
  const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
  await new Promise(resolve => killer.once('close', resolve))
}

for (const entrypoint of ['start.ps1', 'start-lan.ps1']) {
  test(`source ${entrypoint} starts and stops through Windows PowerShell 5 with custom parameters`, { skip: process.platform !== 'win32', timeout: 45000 }, async () => {
    const temporary = await mkdtemp(join(tmpdir(), 'omnis source 启动-'))
    const fixture = join(temporary, 'checkout'), dataDir = join(temporary, 'custom data 数据'), statePath = join(temporary, 'restored.json')
    const port = await freePort()
    let child: ChildProcess | undefined
    try {
      await mkdir(join(fixture, 'scripts'), { recursive: true })
      await mkdir(join(fixture, 'node_modules'))
      await mkdir(join(fixture, 'dist', 'server'), { recursive: true })
      for (const script of ['start.ps1', 'start-lan.ps1']) await copyFile(join(root, 'scripts', script), join(fixture, 'scripts', script))
      await writeFile(join(fixture, 'package.json'), JSON.stringify({ type: 'module' }))
      // Run the unchanged source launcher against the real daemon without requiring a prior
      // production build. This tiny entrypoint uses the test suite's installed tsx dependency.
      await writeFile(join(fixture, 'dist', 'server', 'main.js'), `import { register } from ${JSON.stringify(import.meta.resolve('tsx/esm/api'))};\nregister();\nawait import(${JSON.stringify(new URL('../src/server/main.ts', import.meta.url).href)});\n`)
      const wrapper = join(temporary, 'invoke.ps1')
      await writeFile(wrapper, '\ufeff' + `$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSVersion.Major -ne 5) { throw 'This regression must execute Windows PowerShell 5.' }
& ${quote(join(fixture, 'scripts', entrypoint))} -SkipBuild -DataDir ${quote(dataDir)} -Port ${port}
if ($LASTEXITCODE -ne 0) { throw "Launcher exit code: $LASTEXITCODE" }
@{ OMNIS_HOST = $env:OMNIS_HOST; OMNIS_PORT = $env:OMNIS_PORT; OMNIS_DATA_DIR = $env:OMNIS_DATA_DIR; Location = (Get-Location).Path } | ConvertTo-Json -Compress | Set-Content -LiteralPath ${quote(statePath)} -Encoding UTF8
`)
      const inherited = { OMNIS_HOST: 'previous-host', OMNIS_PORT: '7', OMNIS_DATA_DIR: join(temporary, 'previous data') }
      child = spawn(powershell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', wrapper], {
        cwd: temporary, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...process.env, ...inherited, OMNIS_ACCESS_TOKEN: '', OMNIS_API_KEY: '', OMNIS_API_BASE_URL: '', OMNIS_MODEL: '' },
      })
      let stdout = '', stderr = ''
      child.stderr!.on('data', chunk => { stderr += chunk.toString() })
      const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => child!.once('exit', (code, signal) => resolve({ code, signal })))
      const ready = await within(new Promise<Ready>((resolve, reject) => {
        child!.stdout!.on('data', chunk => {
          stdout += chunk.toString()
          for (const line of stdout.split('\n')) {
            try { const value = JSON.parse(line); if (value.type === 'ready') resolve(value) } catch { /* Host messages and incomplete lines are not readiness. */ }
          }
        })
        child!.once('error', reject)
        child!.once('exit', code => reject(new Error(`Launcher exited (${code}) before readiness:\n${stderr}`)))
      }), 20000, () => `No ready line:\n${stdout}\n${stderr}`)
      assert.equal(ready.dataDir, dataDir)
      assert.equal(new URL(ready.url).port, String(port))
      const health = await (await fetch(`${ready.url}/api/health`)).json()
      assert.equal(health.status, 'ok')
      assert.equal((await fetch(`${ready.url}/api/bootstrap`)).status, 401)
      const token = (await readFile(join(dataDir, 'access-token'), 'utf8')).trim()
      const auth = await fetch(`${ready.url}/api/auth`, { method: 'POST', headers: { Origin: ready.url, 'Content-Type': 'application/json' }, body: JSON.stringify({ token }) })
      assert.equal(auth.status, 200)
      const cookie = auth.headers.get('set-cookie')!.split(';')[0]
      const headers = { Origin: ready.url, Cookie: cookie }
      const bootstrap = await (await fetch(`${ready.url}/api/bootstrap`, { headers })).json()
      assert.equal(bootstrap.settings.dataDir, dataDir)
      assert.equal(bootstrap.settings.host, entrypoint === 'start-lan.ps1' ? '0.0.0.0' : '127.0.0.1')
      assert.equal(bootstrap.settings.port, port)
      assert.deepEqual(bootstrap.workspaces, [])
      assert.equal((await fetch(`${ready.url}/api/shutdown`, { method: 'POST', headers })).status, 200)
      assert.deepEqual(await within(exited, 10000, () => `Launcher did not exit:\n${stderr}`), { code: 0, signal: null })
      assert.deepEqual(JSON.parse((await readFile(statePath, 'utf8')).replace(/^\uFEFF/, '')), { ...inherited, Location: temporary })
      assert.equal((stdout + stderr).includes(token), false)
      await assert.rejects(fetch(`${ready.url}/api/health`, { signal: AbortSignal.timeout(1000) }))
    } finally {
      if (child) await forceCleanup(child)
      await rm(temporary, { recursive: true, force: true })
    }
  })
}
