import type { Engine, EngineCapabilities, Usage } from '../shared/types.js'
import { hasFixedGeminiModel } from '../shared/native-models.js'
import type { EngineAdapter, ExecutionRequest, ExecutionResult } from './engines.js'
import { unknownUsage } from './errors.js'
import { engineEnvironment, runProcess } from './process.js'

type GeminiCommand = { command: string; prefix: string[] }
type GeminiEvent = Record<string, unknown>

const MAX_PROMPT_CHARS = 400000
const MAX_RESPONSE_CHARS = 131072
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function numeric(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

function object(value: unknown): GeminiEvent | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as GeminiEvent : undefined
}

function parseEvent(line: string): GeminiEvent {
  try {
    const value: unknown = JSON.parse(line)
    const event = object(value)
    if (!event) throw new Error('expected an object')
    return event
  } catch { throw new Error('Gemini produced invalid JSON output') }
}

function protocolResult(stdout: string, resumedSessionId?: string, onNativeEvidence?: ExecutionRequest['onNativeEvidence']): ExecutionResult {
  const raw = stdout.trim()
  if (!raw) throw new Error('Gemini exited without a completed result')
  let sessionId: string | undefined
  let result: GeminiEvent | undefined
  let content = ''
  let failure: string | undefined
  const pendingFileTools = new Map<string, 'read' | 'write'>()
  for (const line of raw.split(/\r?\n/).filter(line => line.trim())) {
    const event = parseEvent(line)
    if (event.type === 'init' && typeof event.session_id === 'string' && event.session_id) sessionId = event.session_id
    else if (event.type === 'tool_use' && typeof event.tool_id === 'string' && typeof event.tool_name === 'string') {
      if (['read_file', 'read_many_files'].includes(event.tool_name)) pendingFileTools.set(event.tool_id, 'read')
      else if (['write_file', 'replace', 'edit_file', 'apply_patch'].includes(event.tool_name)) pendingFileTools.set(event.tool_id, 'write')
    } else if (event.type === 'tool_result' && typeof event.tool_id === 'string') {
      const kind = pendingFileTools.get(event.tool_id)
      pendingFileTools.delete(event.tool_id)
      if (kind && event.status === 'success') onNativeEvidence?.(kind)
    }
    else if (event.type === 'message' && event.role === 'assistant' && typeof event.content === 'string') content += event.content
    else if (event.type === 'error' && event.severity === 'error') failure = typeof event.message === 'string' ? event.message : 'Gemini reported execution failure'
    else if (event.type === 'result') result = event
    if (content.length > MAX_RESPONSE_CHARS) throw new Error('Gemini response output limit exceeded')
  }
  if (!result) throw new Error('Gemini exited without a completed result')
  const error = object(result.error)
  if (failure || result.status !== 'success' || error) throw new Error(failure ?? (typeof error?.message === 'string' ? error.message : 'Gemini reported execution failure'))
  if (!sessionId || !UUID.test(sessionId)) throw new Error('Gemini returned an invalid or missing session ID')
  if (resumedSessionId && sessionId !== resumedSessionId) throw new Error('Gemini resumed session ID did not match the requested session')
  const stats = object(result.stats)
  const usage: Usage = stats ? {
    inputTokens: numeric(stats.input_tokens),
    outputTokens: numeric(stats.output_tokens),
    cachedTokens: numeric(stats.cached),
    costUsd: null,
  } : unknownUsage()
  return { content, usage, nativeSessionId: sessionId }
}

function assertRequest(request: ExecutionRequest): void {
  // Plan mode still has read tools; the CLI has no supported no-session-persistence switch.
  // Reject these requests before startup rather than loading workspace/custom integrations.
  if (request.readOnly || request.delegated) throw new Error('Gemini CLI cannot guarantee no-tool read-only conversation or text delegation; these modes are unsupported')
  if (request.persistNativeSession === false) throw new Error('Gemini CLI cannot disable native session persistence; non-persistent turns are unsupported')
  if (request.isolatedCoding || request.managedMcp || request.tools || request.project || request.capabilities || request.images?.length) {
    throw new Error('Gemini CLI does not support isolated coding, managed tools, project context, capabilities, or images')
  }
  const prompt = request.nativePrompt ?? request.prompt
  if (typeof prompt !== 'string' || prompt.length > MAX_PROMPT_CHARS) throw new Error('Gemini prompt exceeds the supported text limit')
  if (typeof request.nativeModel !== 'string' || !hasFixedGeminiModel(request.nativeModel.trim())) {
    throw new Error('Gemini CLI requires an explicit fixed model; automatic model routing is unsupported')
  }
  if (request.nativeModel !== undefined && (!request.nativeModel.trim() || request.nativeModel.length > 200 || request.nativeModel.startsWith('-') || /[\s\x00-\x1f]/.test(request.nativeModel))) throw new Error('Gemini model name is invalid')
  if (request.nativeSessionId !== undefined && !UUID.test(request.nativeSessionId)) throw new Error('Gemini session ID is invalid')
}

function descriptor(command: GeminiCommand | null): Engine {
  const capabilities: EngineCapabilities = {
    steer: false, tools: true, write: true, fileWrite: true, shellExec: true, streamOutput: false, toolCalling: true,
    projectRead: false, maxContextChars: MAX_PROMPT_CHARS, nativeSession: true, nativeChat: false, textDelegation: false,
  }
  return {
    id: 'gemini', name: 'Gemini CLI', ready: command !== null, capabilities,
    description: 'Runs Gemini CLI directly for native coding with exact session continuity and an explicitly selected fixed model. No-tool chat, text delegation, and non-persistent turns are unsupported.',
    ...(!command ? { reason: 'Gemini executable not found. Install Gemini CLI and sign in locally.' } : {}),
  }
}

/** Uses the installed CLI protocol without a shell, implicit session selection, or approval bypass. */
export function geminiEngine(command: GeminiCommand | null): EngineAdapter {
  return {
    descriptor: descriptor(command),
    async execute(request) {
      if (!command) throw new Error('Gemini executable not found')
      assertRequest(request)
      const args = [...command.prefix, '--prompt', '', '--output-format', 'stream-json', '--approval-mode', 'default']
      if (request.nativeModel) args.push('--model', request.nativeModel)
      if (request.nativeSessionId) args.push('--resume', request.nativeSessionId)
      const result = await runProcess(command.command, args, {
        cwd: request.workspace.path, input: request.nativePrompt ?? request.prompt,
        signal: request.signal, timeoutMs: request.timeoutMs, env: engineEnvironment(), maxOutputBytes: 2097152,
      })
      if (result.code !== 0 && !result.stdout.trim()) throw new Error(`Gemini exited with code ${result.code}${result.stderr.trim() ? `: ${result.stderr.trim().slice(0, 1000)}` : ''}`)
      const completed = protocolResult(result.stdout, request.nativeSessionId, request.onNativeEvidence)
      if (result.code !== 0) throw new Error(`Gemini exited with code ${result.code}${result.stderr.trim() ? `: ${result.stderr.trim().slice(0, 1000)}` : ''}`)
      return completed
    },
  }
}
