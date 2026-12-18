import { spawn, type ChildProcess } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { homedir, networkInterfaces } from 'node:os'
import { dirname, join, resolve } from 'node:path'

export interface DaemonConfig {
  dataDir: string
  host: string
  port: number
  url: string
  tokenOverride?: string
}

export interface AuthCookie {
  url: string
  name: string
  value: string
  path: string
  httpOnly: true
  secure: boolean
  sameSite: 'strict'
  expirationDate?: number
}

export interface DaemonConnection {
  url: string
  host: string
  dataDir: string
  token: string
  cookie: AuthCookie
  owned: boolean
  stop(): Promise<void>
}

interface LaunchOptions {
  executable: string
  entrypoint: string
  config?: DaemonConfig
  env?: NodeJS.ProcessEnv
  startupTimeoutMs?: number
  onUnexpectedExit?: (message: string) => void
}

export function daemonConfig(env: NodeJS.ProcessEnv = process.env): DaemonConfig {
  const portText = env.OMNIS_PORT ?? '4318'
  const port = Number(portText)
  if (!/^\d+$/.test(portText) || !Number.isInteger(port) || port < 0 || port > 65535) throw new Error('OMNIS_PORT must be an integer from 0 to 65535')
  const host = env.OMNIS_HOST === 'localhost' ? '127.0.0.1' : env.OMNIS_HOST || '127.0.0.1'
  const localAddresses = Object.values(networkInterfaces()).flat().filter(Boolean).map(item => item!.address)
  if (!['127.0.0.1', 'localhost', '0.0.0.0', '::', '::1'].includes(host) && !localAddresses.includes(host)) {
    throw new Error('OMNIS_HOST must bind a local interface')
  }
  const connectHost = host === '0.0.0.0' ? '127.0.0.1' : host === '::' ? '::1' : host
  const dataDir = resolve(env.OMNIS_DATA_DIR || (process.platform === 'win32'
    ? join(env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local'), 'OmnisAgent')
    : join(homedir(), '.local', 'share', 'omnis-agent')))
  return { dataDir, host, port, url: new URL(`http://${connectHost.includes(':') ? `[${connectHost}]` : connectHost}:${port}`).origin, tokenOverride: env.OMNIS_ACCESS_TOKEN }
}

function sameDirectory(first: string, second: string): boolean {
  return process.platform === 'win32' ? resolve(first).toLowerCase() === resolve(second).toLowerCase() : resolve(first) === resolve(second)
}

async function localToken(config: DaemonConfig): Promise<string> {
  let token = config.tokenOverride
  if (!token) {
    try { token = (await readFile(join(config.dataDir, 'access-token'), 'utf8')).trim() }
    catch { throw new Error('The local access token could not be read from the expected data directory') }
  }
  if (!token || token.length > 4096 || /[\r\n]/.test(token)) throw new Error('The local access token is invalid')
  return token
}

async function compatibleHealth(url: string): Promise<boolean> {
  let response: Response
  try { response = await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1500), redirect: 'error' }) }
  catch { return false }
  let health: { status?: unknown; version?: unknown; requiresAuth?: unknown }
  try { health = await response.json() as typeof health } catch { throw new Error('The configured port belongs to an incompatible service') }
  if (!response.ok || health.status !== 'ok' || health.version !== '4.0.1' || health.requiresAuth !== true) {
    throw new Error('The configured port does not expose a compatible OmnisAgent version (4.0.1)')
  }
  return true
}

function authenticationCookie(response: Response, url: string): AuthCookie {
  const raw = response.headers.getSetCookie().find(value => value.startsWith('omnis_session='))
  if (!raw) throw new Error('Daemon authentication returned no session cookie')
  const parts = raw.split(';').map(value => value.trim())
  const value = parts[0].slice('omnis_session='.length)
  const attributes = new Map(parts.slice(1).map(part => { const [name, ...rest] = part.split('='); return [name.toLowerCase(), rest.join('=')] }))
  if (!value || !/^[\x21-\x7E]+$/.test(value) || !attributes.has('httponly') || attributes.get('samesite')?.toLowerCase() !== 'strict' || attributes.get('path') !== '/') {
    throw new Error('Daemon authentication returned an unsafe session cookie')
  }
  const cookie: AuthCookie = { url, name: 'omnis_session', value, path: '/', httpOnly: true, secure: attributes.has('secure'), sameSite: 'strict' }
  const maxAge = Number(attributes.get('max-age'))
  if (attributes.has('max-age') && Number.isFinite(maxAge) && maxAge > 0) cookie.expirationDate = Date.now() / 1000 + maxAge
  return cookie
}

async function authenticate(url: string, config: DaemonConfig): Promise<{ token: string; cookie: AuthCookie; host: string }> {
  const token = await localToken(config)
  const response = await fetch(`${url}/api/auth`, {
    method: 'POST', headers: { 'Content-Type': 'application/json', Origin: url }, body: JSON.stringify({ token }),
    signal: AbortSignal.timeout(4000), redirect: 'error',
  })
  if (!response.ok) throw new Error('Daemon authentication failed; the process on this port does not match the local access token')
  const cookie = authenticationCookie(response, url)
  const bootstrap = await fetch(`${url}/api/bootstrap`, {
    headers: { Cookie: `${cookie.name}=${cookie.value}` }, signal: AbortSignal.timeout(4000), redirect: 'error',
  })
  if (!bootstrap.ok) throw new Error('Daemon authentication could not be verified')
  const state = await bootstrap.json() as { settings?: { dataDir?: unknown; host?: unknown } }
  if (typeof state.settings?.dataDir !== 'string' || !sameDirectory(state.settings.dataDir, config.dataDir)) {
    throw new Error('The daemon data directory differs from the expected local data directory')
  }
  return { token, cookie, host: typeof state.settings.host === 'string' ? state.settings.host : config.host }
}

function waitForExit(child: ChildProcess, timeout: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve(true)
  return new Promise(resolveExit => {
    const finish = (exited: boolean) => { clearTimeout(timer); child.off('exit', onExit); resolveExit(exited) }
    const onExit = () => finish(true)
    const timer = setTimeout(() => finish(false), timeout)
    child.once('exit', onExit)
  })
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) return
  if (child.connected) { try { child.send({ type: 'shutdown' }, () => {}) } catch { /* The daemon may have exited between the connected check and send. */ } }
  else if (process.platform !== 'win32') child.kill('SIGTERM')
  if (await waitForExit(child, 8000)) return
  if (process.platform === 'win32') {
    await new Promise<void>(resolveKill => {
      const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
      killer.once('error', () => resolveKill())
      killer.once('exit', () => resolveKill())
    })
  } else {
    try { process.kill(-child.pid, 'SIGKILL') } catch { child.kill('SIGKILL') }
  }
  if (!await waitForExit(child, 3000)) throw new Error('The owned daemon did not stop; close its process before restarting OmnisAgent')
}

function readyFromChild(child: ChildProcess, config: DaemonConfig, timeoutMs: number): Promise<string> {
  return new Promise((resolveReady, reject) => {
    let buffer = ''
    const finish = (error?: Error, url?: string) => {
      clearTimeout(timer)
      child.stdout?.off('data', onData)
      child.off('error', onError)
      child.off('exit', onExit)
      if (error) reject(error); else resolveReady(url!)
    }
    const onError = (error: Error) => finish(new Error(`Unable to start the local daemon: ${error.message}`))
    const onExit = (code: number | null) => finish(new Error(`The local daemon exited before readiness (code ${code ?? 'unknown'}). Check the port, data directory, and runtime.`))
    const onData = (chunk: Buffer) => {
      buffer += chunk.toString('utf8')
      if (buffer.length > 65536) return finish(new Error('The local daemon produced an invalid readiness response'))
      for (;;) {
        const end = buffer.indexOf('\n')
        if (end < 0) return
        const line = buffer.slice(0, end).trim()
        buffer = buffer.slice(end + 1)
        let message: { type?: string; url?: string; dataDir?: string }
        try { message = JSON.parse(line) as typeof message } catch { continue }
        if (!message || typeof message !== 'object' || message.type !== 'ready') continue
        try {
          const actual = new URL(message.url!)
          const expected = new URL(config.url)
          if (actual.protocol !== 'http:' || actual.hostname !== expected.hostname || actual.username || actual.password ||
            actual.pathname !== '/' || actual.search || actual.hash ||
            (config.port !== 0 && actual.port !== expected.port) || typeof message.dataDir !== 'string' || !sameDirectory(message.dataDir, config.dataDir)) {
            throw new Error('The local daemon returned an unexpected readiness address or data directory')
          }
          finish(undefined, actual.origin)
        } catch (error) { finish(error instanceof Error ? error : new Error('Invalid daemon readiness response')) }
        return
      }
    }
    const timer = setTimeout(() => finish(new Error('Timed out while waiting for the local daemon to become ready')), timeoutMs)
    child.stdout?.on('data', onData)
    child.once('error', onError)
    child.once('exit', onExit)
  })
}

export async function connectOrStartDaemon(options: LaunchOptions): Promise<DaemonConnection> {
  const config = options.config ?? daemonConfig(options.env)
  if (config.port !== 0 && await compatibleHealth(config.url)) {
    const auth = await authenticate(config.url, config)
    return { url: config.url, dataDir: config.dataDir, ...auth, owned: false, stop: async () => {} }
  }
  const child = spawn(options.executable, [options.entrypoint], {
    cwd: dirname(options.entrypoint), windowsHide: true, detached: process.platform !== 'win32',
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: { ...process.env, ...options.env, ELECTRON_RUN_AS_NODE: '1', OMNIS_DATA_DIR: config.dataDir, OMNIS_HOST: config.host, OMNIS_PORT: String(config.port),
      ...(config.tokenOverride ? { OMNIS_ACCESS_TOKEN: config.tokenOverride } : {}) },
  })
  // Drain stderr without forwarding possible credentials or unbounded engine output to the UI.
  child.stderr?.on('data', () => {})
  let stopping = false
  let stopPromise: Promise<void> | undefined
  const stop = () => { stopping = true; return stopPromise ??= stopChild(child) }
  try {
    // A cold Windows launch can spend tens of seconds loading the packaged runtime.
    // An explicit timeout still wins, and child exit rejects immediately.
    const startupTimeout = options.startupTimeoutMs ?? (process.platform === 'win32' ? 90_000 : 15_000)
    const url = await readyFromChild(child, config, startupTimeout)
    child.stdout?.resume()
    if (!await compatibleHealth(url)) throw new Error('The daemon reported readiness but its health endpoint is unavailable')
    const auth = await authenticate(url, config)
    child.once('exit', code => { if (!stopping) options.onUnexpectedExit?.(`The local daemon stopped unexpectedly (code ${code ?? 'unknown'}). Active work may have been interrupted.`) })
    if (child.exitCode !== null || child.signalCode !== null) throw new Error('The local daemon stopped during startup')
    return { url, dataDir: config.dataDir, ...auth, owned: true, stop }
  } catch (error) {
    await stop()
    throw error
  }
}
