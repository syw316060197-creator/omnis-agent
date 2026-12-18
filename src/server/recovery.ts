export type UpstreamFailureKind = 'context' | 'transient' | 'permanent'
export class UpstreamError extends Error {
  readonly name = 'UpstreamError'
  constructor(message: string, readonly status?: number, readonly code?: string, readonly safeToRetry = false) { super(message) }
}

export function sanitizeDiagnostic(value: unknown, secrets: readonly string[] = []): string {
  let text = value instanceof Error ? value.message : typeof value === 'string' ? value : 'Upstream request failed'
  for (const secret of [...secrets].filter(Boolean).sort((a, b) => b.length - a.length)) text = text.split(secret).join('[redacted]')
  return text.replace(/(?:Bearer\s+)[\w.\-+/=]+/gi, 'Bearer [redacted]').replace(/\bsk-[\w-]{8,}/g, '[redacted]').replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ').slice(0, 1500)
}
export function classifyUpstreamError(error: unknown): UpstreamFailureKind {
  const value = error as { status?: unknown; code?: unknown; cause?: { code?: unknown } } | null
  const message = error instanceof Error ? error.message : ''
  const code = typeof value?.code === 'string' ? value.code : ''
  if (/context[_ -]?(?:length|window|limit)|maximum[_ ]context|too many (?:input )?tokens|prompt (?:is )?too long|token[_ -]limit|context budget/i.test(`${code} ${message}`)) return 'context'
  if (/insufficient[_ -]quota|billing|payment|required[_ -]credit|invalid[_ -](?:api[_ -]?key|request)|authentication/i.test(`${code} ${message}`)) return 'permanent'
  if (/server[_ -]?error|rate[_ -]?limit[_ -]?exceeded|temporarily[_ -]?unavailable|upstream[_ -]?timeout/i.test(code)) return 'transient'
  if (typeof value?.status === 'number' && [408, 425, 429, 500, 502, 503, 504, 529].includes(value.status)) return 'transient'
  if (/ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENETUNREACH|EAI_AGAIN|UND_ERR_(?:CONNECT_TIMEOUT|SOCKET)/i.test(String(value?.cause?.code ?? code))) return 'transient'
  if (error instanceof TypeError && /fetch failed|network/i.test(message)) return 'transient'
  return 'permanent'
}
export const isContextFailure = (error: unknown): boolean => classifyUpstreamError(error) === 'context'

async function pause(milliseconds: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  if (milliseconds <= 0) return
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(done, milliseconds)
    function done() { signal?.removeEventListener('abort', aborted); resolve() }
    function aborted() { clearTimeout(timer); signal?.removeEventListener('abort', aborted); reject(signal?.reason ?? new Error('Execution cancelled')) }
    signal?.addEventListener('abort', aborted, { once: true })
    if (signal?.aborted) aborted()
  })
}
/** Only an attempt that has not emitted output or begun tools may be replayed. */
export async function withTransientRecovery<T>(execute: () => T | Promise<T>, options: { maxRetries?: number; hasOutput?: () => boolean; signal?: AbortSignal; delayMs?: number; onRetry?: (attempt: number) => void } = {}): Promise<T> {
  const maximum = Math.max(0, Math.min(2, options.maxRetries ?? 2))
  for (let attempt = 0; ; attempt++) {
    options.signal?.throwIfAborted()
    try { return await execute() }
    catch (error) {
      if (options.signal?.aborted || attempt >= maximum || options.hasOutput?.() || classifyUpstreamError(error) !== 'transient') throw error
      options.onRetry?.(attempt + 1)
      await pause((options.delayMs ?? 100) * (attempt + 1), options.signal)
    }
  }
}
