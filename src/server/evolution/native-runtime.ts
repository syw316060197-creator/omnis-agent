import { lstat, mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import { dirname, extname, join, resolve, relative, isAbsolute, sep } from 'node:path'
import { performance } from 'node:perf_hooks'
import type { Capability, CapabilityRuntimeInfo, InputSchema, JsonValue, SandboxResult } from '../../shared/evolution.js'
import { HttpError } from '../errors.js'
import { runProcess } from '../process.js'
import { containedPath, trustedRoot } from '../files.js'
import { assertInput, assertJsonValue, MAX_JSON_BYTES, MAX_NATIVE_JSON_BYTES } from './schema.js'

export const NATIVE_TIMEOUT_MS = 10000
let activeNative = 0

export function runtimeInfo(runtime?: Capability['runtime']): CapabilityRuntimeInfo {
  return runtime === 'uv-python'
    ? { runtime, hostFilesystem: true, hostNetwork: true, sourceBytes: MAX_NATIVE_JSON_BYTES, inputBytes: MAX_NATIVE_JSON_BYTES, outputBytes: MAX_NATIVE_JSON_BYTES, timeoutMs: NATIVE_TIMEOUT_MS, uvVersion: '>=0.4.0', pythonVersion: '>=3.11' }
    : { runtime: 'quickjs', hostFilesystem: false, hostNetwork: false, sourceBytes: MAX_JSON_BYTES, inputBytes: MAX_JSON_BYTES, outputBytes: MAX_JSON_BYTES, timeoutMs: 5000 }
}

export function assertNativeSource(source: string): void {
  if (!/^# \/\/\/ script\r?\n(?:#.*\r?\n)+# \/\/\/(?:\r?\n|$)/m.test(source)) throw new HttpError(400, 'Native source requires a PEP 723 script metadata header')
}

/** Host execution is explicit: this only removes inherited secrets, not filesystem/network access. */
function nativeEnvironment(cwd: string): NodeJS.ProcessEnv {
  const allowed = new Set(['path', 'pathext', 'systemroot', 'windir', 'comspec', 'temp', 'tmp', 'userprofile', 'localappdata', 'appdata', 'programfiles', 'programfiles(x86)', 'programdata', 'homedrive', 'homepath', 'home', 'lang', 'lc_all'])
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) if (allowed.has(key.toLowerCase())) env[key] = value
  env.UV_PYTHON_DOWNLOADS = 'never'; env.UV_NO_CONFIG = '1'; env.UV_NO_PROGRESS = '1'
  env.PYTHONNOUSERSITE = '1'; env.PYTHONUTF8 = '1'; env.PYTHONIOENCODING = 'utf-8'
  // Approved validation may populate this managed cache; later invocations are offline.
  env.UV_CACHE_DIR = join(dirname(cwd), 'uv-cache')
  return env
}

function uvCommand(): { command: string; prefix: string[] } {
  const selected = process.env.OMNIS_UV_PATH?.trim() || 'uv'
  // An explicitly configured local JS executable makes process contracts portable to offline tests.
  if (['.js', '.cjs', '.mjs'].includes(extname(selected).toLowerCase())) return { command: process.execPath, prefix: [resolve(selected)] }
  return { command: selected, prefix: [] }
}

function compatible(version: string, minimum: number[]): boolean {
  const parts = version.split('.').map(Number)
  for (let i = 0; i < minimum.length; i++) { if ((parts[i] ?? 0) > minimum[i]) return true; if ((parts[i] ?? 0) < minimum[i]) return false }
  return true
}

async function checkRuntime(cwd: string, signal?: AbortSignal): Promise<{ uvVersion: string; pythonVersion: string }> {
  const executable = uvCommand(), env = nativeEnvironment(cwd)
  let uvVersion: string
  try {
    const version = await runProcess(executable.command, [...executable.prefix, '--no-config', '--version'], { cwd, signal, env, timeoutMs: 5000, maxOutputBytes: 4096 })
    const match = /^uv\s+(\d+\.\d+\.\d+)(?:\s|$)/.exec(version.stdout.trim())
    if (version.code !== 0 || !match) throw new Error('invalid uv version response')
    uvVersion = match[1]
  } catch (error) {
    if (signal?.aborted) throw new HttpError(499, 'Native runtime check cancelled')
    throw new HttpError(503, `uv is unavailable. Install uv >=0.4.0 or configure OMNIS_UV_PATH, then retry. ${error instanceof Error ? error.message.slice(0, 300) : ''}`)
  }
  if (!compatible(uvVersion, [0, 4, 0])) throw new HttpError(503, 'Native execution requires uv >=0.4.0; update uv and retry explicitly')
  let pythonVersion: string
  try {
    const version = await runProcess(executable.command, [...executable.prefix, '--no-config', 'run', '--no-project', '--no-python-downloads', '--offline', '--python', '>=3.11', 'python', '-I', '-c', 'import sys; print(".".join(map(str, sys.version_info[:3])))'], { cwd, signal, env, timeoutMs: 5000, maxOutputBytes: 4096 })
    pythonVersion = version.stdout.trim()
    if (version.code !== 0 || !/^\d+\.\d+\.\d+$/.test(pythonVersion) || !compatible(pythonVersion, [3, 11, 0])) throw new Error('No compatible installed Python')
  } catch {
    if (signal?.aborted) throw new HttpError(499, 'Native runtime check cancelled')
    throw new HttpError(503, 'Native execution requires installed Python >=3.11. Install it explicitly, then retry; automatic Python downloads are disabled.')
  }
  return { uvVersion, pythonVersion }
}

async function withRunDirectory<T>(root: string, task: (cwd: string) => Promise<T>): Promise<T> {
  await mkdir(root, { recursive: true, mode: 0o700 })
  const base = await trustedRoot(root)
  if ((await lstat(base)).isSymbolicLink()) throw new HttpError(403, 'Native managed root cannot be a symbolic link')
  const cache = join(base, 'uv-cache')
  await mkdir(cache, { recursive: true, mode: 0o700 }); await trustedRoot(cache)
  const cwd = await mkdtemp(join(base, 'run-'))
  try { return await task(cwd) }
  finally {
    const rel = relative(base, resolve(cwd))
    if (isAbsolute(rel) || rel === '..' || rel.startsWith(`..${sep}`) || !rel.startsWith('run-')) throw new Error('Refusing to remove an unmanaged native run directory')
    const safe = await containedPath(base, rel).catch(() => null)
    const entry = safe === cwd ? await lstat(cwd).catch(() => null) : null
    if (safe !== cwd || !entry?.isDirectory() || entry.isSymbolicLink()) throw new HttpError(409, 'Native managed run directory changed; cleanup refused')
    await rm(safe, { recursive: true, force: true })
  }
}

export async function checkNativeRuntime(root: string, signal?: AbortSignal): Promise<{ uvVersion: string; pythonVersion: string }> {
  return withRunDirectory(root, cwd => checkRuntime(cwd, signal))
}

/** Caller must verify artifact integrity and version-bound approval before entry. No native scratch API exists. */
export async function runNative(source: string, input: JsonValue, schema: InputSchema, root: string, validation: boolean, signal?: AbortSignal): Promise<SandboxResult> {
  if (signal?.aborted) throw new HttpError(499, 'Native execution cancelled')
  if (!source.trim() || Buffer.byteLength(source) > MAX_NATIVE_JSON_BYTES) throw new HttpError(400, 'Native source must contain 1–262144 UTF-8 bytes')
  assertNativeSource(source); assertInput(schema, input, MAX_NATIVE_JSON_BYTES)
  if (activeNative >= 2) throw new HttpError(429, 'Native runtime capacity reached; at most two processes may execute')
  activeNative++
  const started = performance.now()
  const deadline = new AbortController()
  const timer = setTimeout(() => deadline.abort(new Error('Native execution deadline exceeded (10 seconds including runtime checks)')), NATIVE_TIMEOUT_MS)
  const executionSignal = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal
  try {
    return await withRunDirectory(root, async cwd => {
      await checkRuntime(cwd, executionSignal)
      const file = join(cwd, 'source.py')
      await writeFile(file, source, { flag: 'wx', mode: 0o600 })
      const executable = uvCommand()
      try {
        const result = await runProcess(executable.command, [...executable.prefix, '--no-config', 'run', '--no-project', '--no-python-downloads', '--python', '>=3.11', ...(validation ? [] : ['--offline']), '--script', file, '--input-stdin'], { cwd, signal: executionSignal, env: nativeEnvironment(cwd), input: JSON.stringify(input), timeoutMs: Math.max(1, NATIVE_TIMEOUT_MS - (performance.now() - started)), maxOutputBytes: MAX_NATIVE_JSON_BYTES, strictStdoutUtf8: true })
        if (result.code !== 0) throw new HttpError(422, `Native execution exited with code ${result.code}: ${result.stderr.slice(0, 1000)}`)
        let output: unknown
        try { output = JSON.parse(result.stdout); assertJsonValue(output, 'Native output', MAX_NATIVE_JSON_BYTES) }
        catch { throw new HttpError(422, 'Native output must be one bounded JSON value (256 KiB maximum, depth 16); send diagnostic logs to stderr') }
        return { output: output as JsonValue, durationMs: performance.now() - started }
      } catch (error) {
        if (error instanceof HttpError) throw error
        const message = error instanceof Error ? error.message : String(error)
        throw new HttpError(signal?.aborted ? 499 : /timed out/i.test(message) ? 408 : 422, `Native execution failed: ${message.slice(0, 1000)}`)
      }
    })
  } catch (error) {
    if (deadline.signal.aborted) throw new HttpError(408, 'Native execution deadline exceeded (10 seconds including runtime checks)')
    throw error
  } finally { clearTimeout(timer); activeNative-- }
}
