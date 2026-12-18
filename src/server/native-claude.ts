import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Engine, EngineCapabilities, Usage } from '../shared/types.js'
import { unknownUsage } from './errors.js'
import type { EngineAdapter, ExecutionRequest, ExecutionResult } from './engines.js'
import { engineEnvironment, runProcess } from './process.js'

type ClaudeCommand = { command: string; prefix: string[] }
type ClaudeRequest = ExecutionRequest & { nativeSessionId?: string; nativeModel?: string; nativePrompt?: string; delegated?: boolean; persistNativeSession?: boolean }
type ClaudeResult = ExecutionResult & { nativeSessionId?: string }
type ClaudeEvent = Record<string, unknown>

const MAX_RESPONSE_CHARS = 131072
const MAX_PROMPT_CHARS = 400000
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const EMPTY_MCP_CONFIG = JSON.stringify({ mcpServers: {} })
const SAFE_MODE_FLAGS = [
  '--safe-mode', '--setting-sources', 'user', '--disable-slash-commands',
  '--tools', '', '--strict-mcp-config', '--mcp-config', EMPTY_MCP_CONFIG,
  '--permission-mode', 'plan',
]

function numeric(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
}

function nativeUsage(value: unknown): Usage {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return unknownUsage()
  const usage = value as ClaudeEvent
  const ordinary = numeric(usage.input_tokens), created = numeric(usage.cache_creation_input_tokens), cached = numeric(usage.cache_read_input_tokens)
  const parts = [ordinary, created, cached]
  const inputTokens = parts.some(part => part !== null) ? parts.reduce<number>((total, part) => total + (part ?? 0), 0) : null
  return {
    inputTokens, cachedTokens: cached, outputTokens: numeric(usage.output_tokens), costUsd: null,
  }
}

function parseEvent(line: string): ClaudeEvent {
  try {
    const value: unknown = JSON.parse(line)
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('expected an object')
    return value as ClaudeEvent
  } catch { throw new Error('Claude produced invalid JSON output') }
}

function protocolResult(stdout: string, onNativeEvidence?: ExecutionRequest['onNativeEvidence']): { content: string; usage: Usage; sessionId?: string; error?: string } {
  const raw = stdout.trim()
  if (!raw) throw new Error('Claude exited without a completed result')

  let events: ClaudeEvent[]
  try {
    const value: unknown = JSON.parse(raw)
    if (value && typeof value === 'object' && !Array.isArray(value)) events = [value as ClaudeEvent]
    else throw new Error('expected an object')
  } catch {
    events = raw.split(/\r?\n/).filter(line => line.trim()).map(line => parseEvent(line))
  }

  let sessionId: string | undefined
  let result: ClaudeEvent | undefined
  let text = ''
  const pendingFileTools = new Map<string, 'read' | 'write'>()
  for (const event of events) {
    if (typeof event.session_id === 'string' && event.session_id.length > 0) sessionId = event.session_id
    const message = event.message && typeof event.message === 'object' && !Array.isArray(event.message) ? event.message as ClaudeEvent : undefined
    const blocks = Array.isArray(message?.content) ? message.content : Array.isArray(event.message) ? event.message : []
    if (event.type === 'assistant') for (const raw of blocks) {
      const block = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as ClaudeEvent : undefined
      if (block?.type !== 'tool_use' || typeof block.id !== 'string') continue
      const name = typeof block.name === 'string' ? block.name : ''
      if (name === 'Read') pendingFileTools.set(block.id, 'read')
      else if (['Write', 'Edit', 'MultiEdit', 'NotebookEdit'].includes(name)) pendingFileTools.set(block.id, 'write')
    }
    if (event.type === 'user') for (const raw of blocks) {
      const block = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as ClaudeEvent : undefined
      if (block?.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue
      const kind = pendingFileTools.get(block.tool_use_id)
      pendingFileTools.delete(block.tool_use_id)
      if (kind && block.is_error !== true) onNativeEvidence?.(kind)
    }
    if (event.type === 'result') {
      result = event
      if (typeof event.result === 'string') text = event.result
    } else if (event.type === 'assistant' && !text && Array.isArray(event.message)) {
      const parts = event.message as ClaudeEvent[]
      text = parts.filter(part => part.type === 'text' && typeof part.text === 'string').map(part => part.text as string).join('')
    }
  }
  if (!result) throw new Error('Claude exited without a completed result')
  const subtype = typeof result.subtype === 'string' ? result.subtype : ''
  if (result.is_error === true || subtype.startsWith('error')) {
    const message = typeof result.result === 'string' ? result.result : 'Claude reported execution failure'
    return { content: '', usage: unknownUsage(), ...(sessionId ? { sessionId } : {}), error: message }
  }
  if (text.length > MAX_RESPONSE_CHARS) throw new Error('Claude response output limit exceeded')
  const usage = nativeUsage(result.usage)
  const costUsd = numeric(result.total_cost_usd)
  return {
    content: text, usage: { ...usage, costUsd },
    ...(typeof result.session_id === 'string' && result.session_id ? { sessionId: result.session_id } : sessionId ? { sessionId } : {}),
  }
}

function assertRequest(request: ClaudeRequest): void {
  if (request.isolatedCoding || request.managedMcp || request.tools || request.project || request.capabilities || request.images?.length) {
    throw new Error('Claude CLI does not support isolated coding, managed tools, project context, capabilities, or images')
  }
  const prompt = request.nativePrompt ?? request.prompt
  if (typeof prompt !== 'string' || prompt.length > MAX_PROMPT_CHARS) throw new Error('Claude prompt exceeds the supported text limit')
  if (request.nativeModel !== undefined && (!request.nativeModel.trim() || request.nativeModel.length > 200 || request.nativeModel.startsWith('-') || /[\s\x00-\x1f]/.test(request.nativeModel))) throw new Error('Claude model name is invalid')
  const persistent = request.delegated !== true && request.persistNativeSession !== false && (request.readOnly !== true || request.persistNativeSession === true)
  if (persistent && request.nativeSessionId !== undefined && !UUID.test(request.nativeSessionId)) throw new Error('Claude session ID is invalid')
}

function descriptor(command: ClaudeCommand | null): Engine {
  const capabilities: EngineCapabilities = {
    steer: false, tools: true, write: true, fileWrite: true, shellExec: true, streamOutput: false, toolCalling: true, projectRead: false, maxContextChars: MAX_PROMPT_CHARS,
    nativeSession: true, nativeChat: true, textDelegation: true,
  }
  return {
    id: 'claude', name: 'Claude Code CLI', ready: command !== null,
    description: 'Runs Claude Code directly for coding, with fail-closed no-tool plain conversation and isolated text delegation.',
    capabilities,
    ...(!command ? { reason: 'Claude Code executable not found. Install Claude Code and sign in locally.' } : {}),
  } as Engine
}

/** Builds a Claude Code CLI adapter using only an explicitly discovered executable. */
export function claudeEngine(command: ClaudeCommand | null): EngineAdapter {
  const engine: EngineAdapter = {
    descriptor: descriptor(command),
    async execute(rawRequest) {
      if (!command) throw new Error('Claude Code executable not found')
      const request = rawRequest as ClaudeRequest
      assertRequest(request)
      const readOnly = request.readOnly === true || request.delegated === true
      const persistent = request.delegated !== true && request.persistNativeSession !== false && (!readOnly || request.persistNativeSession === true)
      const prompt = request.nativePrompt ?? request.prompt
      const isolatedRoot = request.delegated ? await mkdtemp(join(tmpdir(), 'omnis-claude-delegated-')) : undefined
      try {
        const args = [...command.prefix, '--print', '--output-format', 'stream-json', '--verbose']
        if (request.nativeModel) args.push('--model', request.nativeModel)
        if (request.nativeSessionId && persistent) args.push('--resume', request.nativeSessionId)
        if (readOnly) args.push(...SAFE_MODE_FLAGS)
        else args.push('--permission-mode', 'default')
        if (request.suppressNativeDelegation) args.push('--disallowedTools', 'Agent')
        if (!persistent) args.push('--no-session-persistence')
        const result = await runProcess(command.command, args, {
          cwd: isolatedRoot ?? request.workspace.path, input: prompt, signal: request.signal, timeoutMs: request.timeoutMs,
          env: engineEnvironment(), maxOutputBytes: 2097152,
        })
        if (result.code !== 0 && !result.stdout.trim()) throw new Error(`Claude exited with code ${result.code}${result.stderr.trim() ? `: ${result.stderr.trim().slice(0, 1000)}` : ''}`)
        const completed = protocolResult(result.stdout, request.onNativeEvidence)
        if (completed.error) throw new Error(completed.error)
        if (result.code !== 0) throw new Error(`Claude exited with code ${result.code}${result.stderr.trim() ? `: ${result.stderr.trim().slice(0, 1000)}` : ''}`)
        if (persistent && (!completed.sessionId || !UUID.test(completed.sessionId))) throw new Error('Claude returned an invalid or missing session ID')
        if (persistent && request.nativeSessionId && completed.sessionId !== request.nativeSessionId) throw new Error('Claude resumed session ID did not match the requested session')
        const nativeSessionId = persistent ? completed.sessionId : undefined
        const response: ClaudeResult = { content: completed.content, usage: completed.usage, ...(nativeSessionId ? { nativeSessionId } : {}) }
        return response
      } finally {
        if (isolatedRoot) await rm(isolatedRoot, { recursive: true, force: true })
      }
    },
  }
  return engine
}
