export interface ScheduleEventFeedOptions {
  url: string
  cookie: string
  signal: AbortSignal
  onEvent(event: unknown): void
  fetcher?: typeof fetch
  reconnectDelayMs?: number
}

function waitForReconnect(delayMs: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal.aborted) { resolve(); return }
    const finish = () => { clearTimeout(timer); signal.removeEventListener('abort', finish); resolve() }
    const timer = setTimeout(finish, delayMs)
    signal.addEventListener('abort', finish, { once: true })
  })
}

function eventFromData(lines: string[]): unknown {
  if (!lines.length) return null
  try { return JSON.parse(lines.join('\n')) as unknown } catch { return null }
}

/** Watch live local daemon events. Reconnects deliberately omit Last-Event-ID, so old turns are never replayed. */
export async function watchScheduleEvents(options: ScheduleEventFeedOptions): Promise<void> {
  const fetcher = options.fetcher ?? fetch
  const delay = Math.min(Math.max(options.reconnectDelayMs ?? 1500, 100), 30000)
  while (!options.signal.aborted) {
    try {
      const response = await fetcher(`${options.url}/api/events`, {
        method: 'GET',
        headers: { Cookie: options.cookie, Origin: options.url },
        cache: 'no-store', redirect: 'error', signal: options.signal,
      })
      if (!response.ok || !response.body) throw new Error('Local event stream is unavailable')
      const reader = response.body.getReader()
      const decoder = new TextDecoder()
      let buffer = '', data: string[] = []
      const dispatch = () => {
        const event = eventFromData(data)
        data = []
        if (event !== null && !options.signal.aborted) options.onEvent(event)
      }
      const line = (value: string) => {
        if (!value) dispatch()
        else if (!value.startsWith(':') && value.startsWith('data:')) data.push(value.slice(5).replace(/^ /, ''))
      }
      while (!options.signal.aborted) {
        const chunk = await reader.read()
        if (chunk.done) {
          buffer += decoder.decode()
          if (buffer) line(buffer.replace(/\r$/, ''))
          dispatch()
          break
        }
        buffer += decoder.decode(chunk.value, { stream: true })
        if (buffer.length > 1_000_000) { await reader.cancel(); throw new Error('Local event exceeded the desktop limit') }
        for (;;) {
          const end = buffer.indexOf('\n')
          if (end < 0) break
          line(buffer.slice(0, end).replace(/\r$/, ''))
          buffer = buffer.slice(end + 1)
        }
      }
      try { await reader.cancel() } catch { /* Stream may already be closed. */ }
    } catch {
      if (options.signal.aborted) return
    }
    await waitForReconnect(delay, options.signal)
  }
}
