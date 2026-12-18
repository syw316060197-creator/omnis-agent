import type { IncomingMessage, ServerResponse } from 'node:http'
import type { AppEvent } from '../shared/types.js'

export class EventHub {
  private nextId = Date.now() * 1000
  private history: AppEvent[] = []
  private clients = new Map<ServerResponse, ReturnType<typeof setInterval>>()
  publish = (type: string, payload: unknown, sessionId?: string) => {
    const event: AppEvent = { id: this.nextId++, type, payload, ...(sessionId ? { sessionId } : {}), createdAt: new Date().toISOString() }
    this.history.push(event)
    if (this.history.length > 512) this.history.shift()
    for (const response of this.clients.keys()) this.send(response, event)
  }
  private send(response: ServerResponse, event: AppEvent) {
    // A stalled consumer cannot accumulate unlimited socket buffers.
    if (response.writableLength > 262144 || !response.write(`id: ${event.id}\ndata: ${JSON.stringify(event)}\n\n`)) this.remove(response)
  }
  private remove(response: ServerResponse) {
    const timer = this.clients.get(response)
    if (timer) clearInterval(timer)
    this.clients.delete(response)
    response.end()
  }
  attach(request: IncomingMessage, response: ServerResponse) {
    if (this.clients.size >= 64) { response.writeHead(429, { 'Content-Type': 'application/json' }); response.end(JSON.stringify({ error: 'Event connection limit reached' })); return }
    response.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-store', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' })
    response.write(': connected\n\n')
    const timer = setInterval(() => { if (response.writableLength > 262144 || !response.write(': heartbeat\n\n')) this.remove(response) }, 20000)
    timer.unref()
    this.clients.set(response, timer)
    response.once('close', () => { clearInterval(timer); this.clients.delete(response) })
    const last = Number(request.headers['last-event-id'] ?? new URL(request.url!, 'http://localhost').searchParams.get('lastEventId'))
    if (Number.isSafeInteger(last) && last > 0) {
      if (!this.history.length || last < this.history[0].id - 1 || last > this.nextId) {
        this.send(response, { id: this.nextId++, type: 'state.reset', payload: { reason: 'Replay window expired; reload authoritative state' }, createdAt: new Date().toISOString() })
      } else for (const event of this.history) if (event.id > last && !response.writableEnded) this.send(response, event)
    }
  }
  close() { for (const response of [...this.clients.keys()]) this.remove(response) }
}
