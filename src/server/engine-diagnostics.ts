import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { EngineCapabilities, EngineDiagnosticSummary } from '../shared/types.js'
import { discoverNativeCommand, isNativeEngineId, type NativeCommand } from './native-discovery.js'
import { runProcess } from './process.js'

export type EngineDiagnosticStatus = 'checked' | 'not-found' | 'failed' | 'unknown-engine'
export type EngineDiagnosticFailure = 'timeout' | 'output-limit' | 'execution' | 'nonzero-exit' | 'empty-output' | 'invalid-version'

/** A bounded, serializable record suitable for retaining as the last manual CLI check. */
export type { EngineDiagnosticSummary } from '../shared/types.js'

export interface EngineVersionCheckOptions {
  declaredCapabilities?: EngineCapabilities | null
  /** Tests and callers may lower these bounds; hard maximums remain enforced. */
  timeoutMs?: number
  maxOutputBytes?: number
}

const DEFAULT_TIMEOUT_MS = 2500
const MAX_TIMEOUT_MS = 5000
const DEFAULT_OUTPUT_BYTES = 8192
const MAX_OUTPUT_BYTES = 16384
const MAX_VERSION_LENGTH = 64

function bounded(value: number | undefined, fallback: number, maximum: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  return Math.max(1, Math.min(maximum, Math.floor(value)))
}

function summary(
  engineId: string,
  status: EngineDiagnosticStatus,
  discovery: EngineDiagnosticSummary['discovery'],
  checkedAt: string | null,
  declaredCapabilities: EngineCapabilities | null,
  version: string | null = null,
  failure: EngineDiagnosticFailure | null = null,
): EngineDiagnosticSummary {
  return {
    engineId,
    status,
    discovery,
    version,
    checkedAt,
    authentication: 'unverified',
    declaredCapabilities: declaredCapabilities ? { ...declaredCapabilities } : null,
    failure,
  }
}

function versionLine(output: string): string | null {
  const clean = output.trim()
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const match = clean.match(/\b(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/)
  return match?.[1] && match[1].length <= MAX_VERSION_LENGTH ? match[1] : null
}

function executionFailure(error: unknown): EngineDiagnosticFailure {
  const message = error instanceof Error ? error.message : ''
  if (/timed out/i.test(message)) return 'timeout'
  if (/output limit exceeded/i.test(message)) return 'output-limit'
  return 'execution'
}

const allowedRuntimeEnvironment = new Set(['PATH', 'SYSTEMROOT', 'WINDIR', 'SYSTEMDRIVE', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TZ'])

function isolatedVersionEnvironment(commandEnv: NodeJS.ProcessEnv | undefined, home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && allowedRuntimeEnvironment.has(key.toUpperCase())) env[key] = value
  }
  env.HOME = home
  env.TMP = home
  env.TEMP = home
  if (process.platform === 'win32') env.USERPROFILE = home
  if (commandEnv?.ELECTRON_RUN_AS_NODE === '1') env.ELECTRON_RUN_AS_NODE = '1'
  return env
}

/** Runs only the supplied discovered native command with --version in a disposable home and minimal environment. */
export async function runNativeVersionCheck(engineId: string, command: NativeCommand | null, options: EngineVersionCheckOptions = {}): Promise<EngineDiagnosticSummary> {
  const declared = options.declaredCapabilities ?? null
  if (!isNativeEngineId(engineId)) return summary(engineId, 'unknown-engine', 'unknown', null, null)

  const checkedAt = new Date().toISOString()
  if (!command) return summary(engineId, 'not-found', 'not-found', checkedAt, declared)

  let home: string | undefined
  try {
    home = await mkdtemp(join(tmpdir(), 'omnis-engine-version-home-'))
    const result = await runProcess(command.command, [...command.prefix, '--version'], {
      cwd: home,
      timeoutMs: bounded(options.timeoutMs, DEFAULT_TIMEOUT_MS, MAX_TIMEOUT_MS),
      maxOutputBytes: bounded(options.maxOutputBytes, DEFAULT_OUTPUT_BYTES, MAX_OUTPUT_BYTES),
      env: isolatedVersionEnvironment(command.env, home),
    })
    if (result.code !== 0) return summary(engineId, 'failed', 'found', checkedAt, declared, null, 'nonzero-exit')
    const version = versionLine(result.stdout || result.stderr)
    if (!version) return summary(engineId, 'failed', 'found', checkedAt, declared, null, 'invalid-version')
    return summary(engineId, 'checked', 'found', checkedAt, declared, version)
  } catch (error) {
    return summary(engineId, 'failed', 'found', checkedAt, declared, null, executionFailure(error))
  } finally {
    if (home) await rm(home, { recursive: true, force: true }).catch(() => {})
  }
}

/** Discovers the fixed native executable, then runs only its --version check. */
export async function checkNativeEngineVersion(engineId: string, options: EngineVersionCheckOptions = {}): Promise<EngineDiagnosticSummary> {
  if (!isNativeEngineId(engineId)) return runNativeVersionCheck(engineId, null, options)
  const command = await discoverNativeCommand(engineId)
  return runNativeVersionCheck(engineId, command, options)
}
