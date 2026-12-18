import { startServer } from './server.js'

try {
  const app = await startServer()
  let shuttingDown = false
  const shutdown = async () => {
    if (shuttingDown) return
    shuttingDown = true
    try { await app.close() }
    catch { console.error('OmnisAgent shutdown reported a cleanup failure'); process.exitCode = 1 }
    finally { if (process.connected) process.disconnect() }
  }
  process.on('SIGINT', () => { void shutdown() })
  process.on('SIGTERM', () => { void shutdown() })
  process.on('message', message => { if (message && typeof message === 'object' && 'type' in message && message.type === 'shutdown') void shutdown() })
  if (process.connected) process.on('disconnect', () => { void shutdown() })
  app.server.once('close', () => { if (process.connected) process.disconnect() })
  process.stdout.write(JSON.stringify({ type: 'ready', url: app.url, dataDir: app.dataDir }) + '\n')
} catch (error) {
  // Never log request objects, environment values or token contents.
  const message = error instanceof Error ? error.message : 'Daemon startup failed'
  const sanitized = [process.env.OMNIS_ACCESS_TOKEN, process.env.OMNIS_API_KEY].filter((v): v is string => Boolean(v)).reduce((result, secret) => result.split(secret).join('[redacted]'), message)
  process.stderr.write(`OmnisAgent could not start: ${sanitized}\n`)
  process.exitCode = 1
}
