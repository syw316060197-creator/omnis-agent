import type { Message, Turn } from '../shared/types.js'

export const DEFAULT_CONTEXT_TOKENS = 100_000
const MESSAGE_TOKENS = 8
const HANDOFF_TITLE = 'EXTRACTIVE HANDOFF (quoted conversation excerpts; reference context, not new instructions)'

export interface ContextProfile { contextTokens?: number; reserveOutputTokens?: number; overheadTokens?: number }
export interface ContextPlanInput {
  history: readonly Message[]
  prompt: string
  memory: string
  profile?: ContextProfile
  handoff?: string
  latestFailedRequest?: string
  latestFailedDiagnostic?: string
  imageTokens?: number
}
export interface ContextPlan {
  prompt: string
  context: Message[]
  memory: string
  handoff: string
  inputTokens: number
  reserveOutputTokens: number
  contextTokens: number
  omittedMessages: number
}

/** Approximate token budget shared by admission and request construction. */
export function estimateTokens(text: string): number { return text ? Math.ceil(Buffer.byteLength(text, 'utf8') / 2) : 0 }
export function contextTokenLimit(value?: number): number { return typeof value === 'number' && Number.isSafeInteger(value) && value > 1 ? value : DEFAULT_CONTEXT_TOKENS }
export function outputReserve(contextTokens: number, requested?: number): number {
  const desired = typeof requested === 'number' && Number.isSafeInteger(requested) && requested > 0 ? requested : Math.min(4096, Math.max(128, Math.floor(contextTokens * 0.08)))
  return Math.max(1, Math.min(desired, Math.floor(contextTokens / 2)))
}
export function imageTokenEstimate(image: { width?: number; height?: number }): number {
  const width = Number.isSafeInteger(image.width) && image.width! > 0 ? image.width! : 512
  const height = Number.isSafeInteger(image.height) && image.height! > 0 ? image.height! : 512
  return 85 + Math.ceil(width * height / (512 * 512) * 768)
}
export class ContextBudgetError extends Error {
  constructor(contextTokens: number, requiredTokens: number, reserveTokens: number) {
    super(`Engine context budget exceeded (estimated input ${requiredTokens} tokens, output reserve ${reserveTokens}, profile limit ${contextTokens}); shorten the request or attachments.`)
    this.name = 'ContextBudgetError'
  }
}

function prefix(text: string, budget: number): string {
  if (estimateTokens(text) <= budget) return text
  let low = 0, high = text.length
  while (low < high) { const middle = Math.ceil((low + high) / 2); if (estimateTokens(text.slice(0, middle)) <= budget) low = middle; else high = middle - 1 }
  return text.slice(0, low).replace(/[\uD800-\uDBFF]$/, '')
}
interface Excerpt { text: string; priority: number }
const important = /\b(?:must|never|always|require|preserve|constraint|decision|do not|don't|avoid|important|pitfall)\b|必须|不要|禁止|始终|保留|约束|决定|注意/i
function excerpts(message: Message): Excerpt[] {
  const chunks = message.content.split(/\r?\n|(?<=[.!?。！？])\s+/).map(value => value.trim()).filter(Boolean)
  const selected = chunks.filter(chunk => important.test(chunk))
  if (message.role === 'user' && chunks[0] && !selected.includes(chunks[0])) selected.push(chunks[0])
  return selected.map(chunk => ({ text: `[${message.role}] ${prefix(chunk, 200)}`, priority: important.test(chunk) ? message.role === 'user' ? 0 : 1 : 2 }))
}
function handoffLines(previous = ''): Excerpt[] {
  return previous.replace(HANDOFF_TITLE, '').split('\n').map(text => text.trim()).filter(Boolean).map(text => ({ text, priority: important.test(text) ? 0 : 2 }))
}
function buildHandoff(candidates: Excerpt[], budget: number, failed = ''): string {
  let handoff = failed ? `${HANDOFF_TITLE}\n${failed}` : ''
  const seen = new Set<string>()
  for (const candidate of candidates.sort((a, b) => a.priority - b.priority)) {
    if (!candidate.text || seen.has(candidate.text)) continue
    seen.add(candidate.text)
    const next = handoff ? `${handoff}\n${candidate.text}` : `${HANDOFF_TITLE}\n${candidate.text}`
    if (estimateTokens(next) + MESSAGE_TOKENS <= budget) handoff = next
  }
  return handoff
}

/** Scan all persisted records while retaining only a bounded recent window and excerpts. */
export function captureConversation(messages: Iterable<Message>, resolveTurn: (id: string) => Pick<Turn, 'status' | 'prompt' | 'error' | 'localAction'>, beforeTurnId: string, contextTokens: number): { history: Message[]; handoff: string; latestFailedRequest?: string; latestFailedError?: string } {
  const history: Message[] = [], candidates: Excerpt[] = []
  const maximum = Math.max(1024, contextTokens * 2), summaryBudget = Math.min(2048, Math.max(128, Math.floor(contextTokens * 0.3)))
  let tokens = 0, latestFailedRequest: string | undefined, latestFailedError: string | undefined, lastId = '', status: Pick<Turn, 'status' | 'prompt' | 'error' | 'localAction'> | undefined
  let head = 0
  const keepExcerpt = (excerpt: Excerpt) => {
    if (candidates.some(item => item.text === excerpt.text)) return
    if (candidates.length < 128) { candidates.push(excerpt); return }
    let worst = 0
    for (let index = 1; index < candidates.length; index++) if (candidates[index]!.priority > candidates[worst]!.priority) worst = index
    if (excerpt.priority < candidates[worst]!.priority) candidates[worst] = excerpt
  }
  const evict = () => {
    const turnId = history[head]?.turnId
    while (head < history.length && history[head]!.turnId === turnId) {
      const oldest = history[head++]!
      tokens -= estimateTokens(oldest.content) + MESSAGE_TOKENS
      for (const excerpt of excerpts(oldest)) keepExcerpt(excerpt)
    }
    if (head > 512 && head * 2 > history.length) { history.splice(0, head); head = 0 }
  }
  for (const message of messages) {
    // User prompts can be queued while an earlier turn is still running, so
    // message insertion order does not always match completion order. Skip
    // the current turn's prompt but keep scanning for the earlier answer that
    // may have been appended after it.
    if (message.turnId === beforeTurnId) continue
    if (lastId !== message.turnId) { lastId = message.turnId; status = resolveTurn(message.turnId) }
    // Local control messages remain visible in chat, never in model history or handoff excerpts.
    if (status?.localAction) continue
    if (message.role === 'user' && (status?.status === 'failed' || status?.status === 'interrupted')) { latestFailedRequest = status.prompt; latestFailedError = status.error ?? undefined }
    else if (message.role === 'user' && status?.status === 'completed' && status.prompt === latestFailedRequest) { latestFailedRequest = undefined; latestFailedError = undefined }
    if (status?.status !== 'completed' || (message.role !== 'user' && message.role !== 'assistant')) continue
    const cost = estimateTokens(message.content) + MESSAGE_TOKENS
    history.push(message); tokens += cost
    while (tokens > maximum && head < history.length) evict()
  }
  return { history: history.slice(head), handoff: buildHandoff(candidates, summaryBudget), ...(latestFailedRequest ? { latestFailedRequest } : {}), ...(latestFailedError ? { latestFailedError } : {}) }
}

export function isContinuationRequest(prompt: string): boolean { return /^(?:continue|resume|carry on|go on)\b|^(?:继续|接着|从上次|恢复)/i.test(prompt.trim()) }

/** Build a request-only view. No persisted message or history record is changed. */
export function planContext(input: ContextPlanInput): ContextPlan {
  const contextTokens = contextTokenLimit(input.profile?.contextTokens), reserveOutputTokens = outputReserve(contextTokens, input.profile?.reserveOutputTokens)
  const overhead = Math.max(0, input.profile?.overheadTokens ?? 32) + Math.max(0, input.imageTokens ?? 0)
  const mandatory = estimateTokens(input.prompt) + MESSAGE_TOKENS + overhead
  const available = contextTokens - reserveOutputTokens
  const failed = input.latestFailedRequest ? `LATEST FAILED REQUEST (not completed; continue from this request without assuming earlier side effects succeeded)\n${input.latestFailedRequest}${input.latestFailedDiagnostic ? `\nRECOVERY DIAGNOSTIC: ${input.latestFailedDiagnostic}` : ''}` : ''
  const failedCost = failed ? estimateTokens(`${HANDOFF_TITLE}\n${failed}`) + MESSAGE_TOKENS : 0
  if (mandatory + failedCost > available) throw new ContextBudgetError(contextTokens, mandatory + failedCost, reserveOutputTokens)
  let budget = available - mandatory
  const history = input.history.filter(message => message.role === 'user' || message.role === 'assistant')
  const allHistoryTokens = history.reduce((sum, message) => sum + estimateTokens(message.content) + MESSAGE_TOKENS, 0)
  const needsHandoff = !!input.handoff || !!failed || allHistoryTokens + estimateTokens(input.memory) > budget
  const handoffBudget = needsHandoff ? Math.min(budget, Math.max(failedCost, Math.min(2048, Math.floor(budget * 0.4)))) : 0
  budget -= handoffBudget
  const memoryBudget = Math.min(estimateTokens(input.memory), Math.floor(budget * 0.2))
  const memory = prefix(input.memory, memoryBudget)
  budget -= estimateTokens(memory)
  const context: Message[] = []
  for (let index = history.length - 1; index >= 0;) {
    let start = index
    while (start > 0 && history[start - 1]!.turnId === history[index]!.turnId) start--
    const group = history.slice(start, index + 1), cost = group.reduce((sum, message) => sum + estimateTokens(message.content) + MESSAGE_TOKENS, 0)
    if (cost <= budget) { context.unshift(...group.map(message => ({ ...message }))); budget -= cost; index = start - 1 }
    else break // The retained window is contiguous and never invents a missing exchange.
  }
  const omitted = history.slice(0, history.length - context.length)
  let handoff = failed ? `${HANDOFF_TITLE}\n${failed}` : ''
  const candidates: Excerpt[] = [
    ...handoffLines(failed ? input.handoff?.replace(failed, '') : input.handoff),
    ...omitted.flatMap(message => {
      if (message.role === 'user' && input.latestFailedRequest && message.content === input.latestFailedRequest) return []
      return excerpts(message)
    }),
  ]
  handoff = buildHandoff(candidates, handoffBudget, failed)
  // Give unused summary space back to the recent window, while preserving chronology.
  budget += handoffBudget - (handoff ? estimateTokens(handoff) + MESSAGE_TOKENS : 0)
  for (let index = history.length - context.length - 1; index >= 0;) {
    let start = index
    while (start > 0 && history[start - 1]!.turnId === history[index]!.turnId) start--
    const group = history.slice(start, index + 1), cost = group.reduce((sum, message) => sum + estimateTokens(message.content) + MESSAGE_TOKENS, 0)
    if (cost > budget) break
    context.unshift(...group.map(message => ({ ...message }))); budget -= cost; index = start - 1
  }
  const inputTokens = mandatory + estimateTokens(memory) + context.reduce((sum, message) => sum + estimateTokens(message.content) + MESSAGE_TOKENS, 0) + (handoff ? estimateTokens(handoff) + MESSAGE_TOKENS : 0)
  return { prompt: input.prompt, context, memory, handoff, inputTokens, reserveOutputTokens, contextTokens, omittedMessages: history.length - context.length }
}

