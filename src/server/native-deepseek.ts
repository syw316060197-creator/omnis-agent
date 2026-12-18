import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Engine, EngineCapabilities, Usage } from '../shared/types.js'
import type { EngineAdapter, ExecutionRequest, ExecutionResult } from './engines.js'
import type { NativeCommand } from './native-discovery.js'
import { unknownUsage } from './errors.js'
import { engineEnvironment, runProcess } from './process.js'

type DeepSeekCommand = NativeCommand
type DeepSeekEvent = Record<string, unknown>

const MAX_PROMPT_CHARS = 400000
const MAX_RESPONSE_CHARS = 131072
const MAX_SESSION_ID_CHARS = 200
const MAX_MODEL_CHARS = 200

function object(value: unknown): DeepSeekEvent | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as DeepSeekEvent : undefined
}

function numeric(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null
}

function parseEvent(line: string): DeepSeekEvent {
  try {
    const event = object(JSON.parse(line) as unknown)
    if (!event) throw new Error('expected an object')
    return event
  } catch {
    throw new Error('DeepSeek dsh produced invalid JSON output')
  }
}

function validIdentity(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= MAX_SESSION_ID_CHARS && !/[\x00-\x1f\x7f]/.test(value)
}

function errorMessage(event: DeepSeekEvent): string {
  const nested = object(event.error)
  const code = typeof nested?.code === 'string' ? nested.code : typeof event.code === 'string' ? event.code : undefined
  const message = typeof nested?.message === 'string' ? nested.message : typeof event.message === 'string' ? event.message : undefined
  return message ?? (code ? `DeepSeek reported execution failure (${code})` : 'DeepSeek reported execution failure')
}

class DeepSeekProtocol {
  private sessionId?: string
  private finalText?: string
  private finalSeen = false
  private failure?: string
  private stepCount = 0
  private totals = { inputTokens: 0, outputTokens: 0, cachedTokens: 0 }
  private known = { inputTokens: true, outputTokens: true, cachedTokens: true }

  constructor(private readonly expectedSessionId?: string) {}

  line(line: string): void {
    const event = parseEvent(line)
    if (this.finalSeen) throw new Error('DeepSeek dsh produced a duplicate terminal final event')

    if (!this.sessionId && event.type !== 'session' && event.type !== 'error') {
      throw new Error('DeepSeek dsh did not open the session before output')
    }

    if (event.type === 'session') {
      if (this.sessionId) throw new Error('DeepSeek dsh produced more than one opening session event')
      if (!validIdentity(event.sessionId)) throw new Error('DeepSeek dsh returned an invalid session ID')
      if (this.expectedSessionId !== undefined && event.sessionId !== this.expectedSessionId) {
        throw new Error('DeepSeek dsh resumed a different session identity than requested')
      }
      this.sessionId = event.sessionId
      return
    }

    if (event.type === 'error') {
      this.failure = errorMessage(event)
      return
    }

    if (event.type === 'status' && event.phase === 'step_end') {
      this.recordUsage(event.usage)
      return
    }

    if (event.type === 'final') {
      if (event.sessionId !== this.sessionId) throw new Error('DeepSeek dsh terminal session identity mismatch')
      const reason = object(event.reason)
      if (reason?.kind !== 'completed') {
        if (reason) this.failure = errorMessage(reason)
        else this.failure = 'DeepSeek dsh exited without a completed terminal reason'
        this.finalSeen = true
        return
      }
      if (typeof event.text !== 'string') throw new Error('DeepSeek dsh completed without final response text')
      if (event.text.length > MAX_RESPONSE_CHARS) throw new Error('DeepSeek dsh response output limit exceeded')
      this.finalText = event.text
      this.finalSeen = true
    }
  }

  private recordUsage(value: unknown): void {
    this.stepCount++
    const usage = object(value)
    // dsh reports uncached input separately from cache reads and writes.
    const input = numeric(usage?.inputTokens)
    const read = usage?.cacheReadTokens === undefined ? 0 : numeric(usage.cacheReadTokens)
    const write = usage?.cacheWriteTokens === undefined ? 0 : numeric(usage.cacheWriteTokens)
    const values = {
      inputTokens: input === null || read === null || write === null ? null : numeric(input + read + write),
      outputTokens: numeric(usage?.outputTokens),
      cachedTokens: numeric(usage?.cacheReadTokens),
    }
    for (const key of Object.keys(values) as Array<keyof typeof values>) {
      const current = values[key]
      if (current === null) this.known[key] = false
      else {
        const total = this.totals[key] + current
        if (Number.isSafeInteger(total)) this.totals[key] = total
        else this.known[key] = false
      }
    }
  }

  result(): ExecutionResult {
    if (this.failure) throw new Error(this.failure)
    if (!this.sessionId || !this.finalSeen || this.finalText === undefined) {
      throw new Error('DeepSeek dsh exited without a completed terminal final event')
    }
    const usage: Usage = this.stepCount === 0 ? unknownUsage() : {
      inputTokens: this.known.inputTokens ? this.totals.inputTokens : null,
      outputTokens: this.known.outputTokens ? this.totals.outputTokens : null,
      cachedTokens: this.known.cachedTokens ? this.totals.cachedTokens : null,
      costUsd: null,
    }
    return { content: this.finalText, usage, nativeSessionId: this.sessionId }
  }
}

function assertRequest(request: ExecutionRequest): void {
  if (request.readOnly || request.delegated) {
    throw new Error('DeepSeek dsh cannot safely provide no-tool read-only conversation or text delegation; these modes are unsupported')
  }
  if (request.persistNativeSession === false) {
    throw new Error('DeepSeek dsh cannot disable native session persistence; non-persistent turns are unsupported')
  }
  if (request.isolatedCoding || request.managedMcp || request.tools || request.project || request.capabilities || request.images?.length) {
    throw new Error('DeepSeek dsh does not support isolated coding, managed tools, project context, capabilities, or images')
  }

  const prompt = request.nativePrompt ?? request.prompt
  if (typeof prompt !== 'string' || !prompt.trim() || prompt.length > MAX_PROMPT_CHARS) {
    throw new Error('DeepSeek dsh prompt is empty or exceeds the supported text limit')
  }
  if (request.nativeSessionId !== undefined && !validIdentity(request.nativeSessionId)) {
    throw new Error('DeepSeek session ID is invalid')
  }
  if (request.nativeModel !== undefined && (!request.nativeModel.trim() || request.nativeModel.length > MAX_MODEL_CHARS || request.nativeModel.startsWith('-') || /[\s\x00-\x1f\x7f]/.test(request.nativeModel))) {
    throw new Error('DeepSeek model name is invalid')
  }
}

function descriptor(command: DeepSeekCommand | null): Engine {
  const capabilities: EngineCapabilities = {
    steer: false, tools: true, write: true, fileWrite: true, shellExec: true, streamOutput: false, toolCalling: true,
    projectRead: false, maxContextChars: MAX_PROMPT_CHARS, nativeSession: true, nativeChat: false, textDelegation: false,
  }
  return {
    id: 'deepseek', name: 'DeepSeek Harness CLI', ready: command !== null, capabilities,
    description: 'Runs DeepSeek Harness with its native coding tools and exact session continuity. No-tool chat, text delegation, and non-persistent turns are unsupported.',
    ...(!command ? { reason: 'DeepSeek Harness (dsh) executable not found. Install dsh and sign in locally.' } : {}),
  }
}

/** Builds a DeepSeek Harness adapter from an explicitly discovered executable. */
export function deepseekEngine(command: DeepSeekCommand | null): EngineAdapter {
  return {
    descriptor: descriptor(command),
    async execute(request) {
      if (!command) throw new Error('DeepSeek Harness (dsh) executable not found')
      assertRequest(request)

      let overlayRoot: string | undefined
      try {
        const args = [...command.prefix, '--profile', 'headless']
        if (request.nativeModel) {
          overlayRoot = await mkdtemp(join(tmpdir(), 'omnis-dsh-model-'))
          const overlayPath = join(overlayRoot, 'model-overlay.yml')
          const overlay = [{ id: 'agent-default-model', config: { provider: 'deepseek-official', model: request.nativeModel } }]
          await writeFile(overlayPath, JSON.stringify(overlay) + '\n', { encoding: 'utf8', flag: 'wx' })
          args.push('--patch', overlayPath)
        }
        args.push('--json')
        if (request.nativeSessionId !== undefined) args.push('--session-id', request.nativeSessionId)
        args.push('--approval-policy', 'never', '-')

        const result = await runProcess(command.command, args, {
          cwd: request.workspace.path, input: request.nativePrompt ?? request.prompt, signal: request.signal,
          timeoutMs: request.timeoutMs, env: { ...engineEnvironment(), ...command.env }, maxOutputBytes: 2097152,
        })
        const protocol = new DeepSeekProtocol(request.nativeSessionId)
        const stdout = result.stdout.trim()
        if (!stdout && result.code !== 0) {
          throw new Error(`DeepSeek dsh exited with code ${result.code}${result.stderr.trim() ? `: ${result.stderr.trim().slice(0, 1000)}` : ''}`)
        }
        for (const line of stdout.split(/\r?\n/).filter(line => line.trim())) protocol.line(line)
        const completed = protocol.result()
        if (result.code !== 0) {
          throw new Error(`DeepSeek dsh exited with code ${result.code}${result.stderr.trim() ? `: ${result.stderr.trim().slice(0, 1000)}` : ''}`)
        }
        return completed
      } finally {
        if (overlayRoot) await rm(overlayRoot, { recursive: true, force: true })
      }
    },
  }
}
