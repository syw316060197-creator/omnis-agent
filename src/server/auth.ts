import { randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdir, readFile, writeFile, chmod } from 'node:fs/promises'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { HttpError } from './errors.js'

export const COOKIE_NAME = 'omnis_session'
export async function loadToken(dataDir: string): Promise<string> {
  if (process.env.OMNIS_ACCESS_TOKEN) {
    if (process.env.OMNIS_ACCESS_TOKEN.length < 24) throw new Error('OMNIS_ACCESS_TOKEN must contain at least 24 characters')
    return process.env.OMNIS_ACCESS_TOKEN
  }
  await mkdir(dataDir, { recursive: true, mode: 0o700 })
  const path = join(dataDir, 'access-token')
  try {
    const existing = (await readFile(path, 'utf8')).trim()
    if (existing.length < 24) throw new Error('Stored access-token is invalid')
    return existing
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error }
  const token = randomBytes(32).toString('base64url')
  await writeFile(path, token + '\n', { mode: 0o600, flag: 'wx' })
  await chmod(path, 0o600)
  return token
}

export class Auth {
  private sessions = new Map<string, number>()
  private attempts = new Map<string, { count: number; start: number }>()
  private origins = new Set<string>()
  private hosts = new Set<string>()
  constructor(private token: string, host: string, port: number) {
    const names = new Set([host])
    if (['127.0.0.1', 'localhost', '::1', '0.0.0.0', '::'].includes(host)) { names.add('127.0.0.1'); names.add('localhost'); names.add('::1') }
    if (host === '0.0.0.0' || host === '::') for (const values of Object.values(networkInterfaces())) for (const address of values ?? []) names.add(address.address)
    for (const name of names) {
      if (name === '0.0.0.0' || name === '::') continue
      const authority = `${name.includes(':') ? `[${name}]` : name}:${port}`
      this.hosts.add(authority); this.origins.add(`http://${authority}`)
    }
    for (const origin of (process.env.OMNIS_ALLOWED_ORIGINS ?? '').split(',').map(s => s.trim()).filter(Boolean)) {
      const url = new URL(origin)
      if (url.origin !== origin || !['http:', 'https:'].includes(url.protocol)) throw new Error('OMNIS_ALLOWED_ORIGINS must contain exact HTTP origins')
      this.origins.add(origin)
    }
  }
  checkHost(request: IncomingMessage) {
    if (!request.headers.host || !this.hosts.has(request.headers.host.toLowerCase())) throw new HttpError(403, 'Unrecognized HTTP host')
  }
  checkOrigin(request: IncomingMessage) {
    const origin = request.headers.origin
    if (origin && !this.origins.has(origin)) throw new HttpError(403, 'Foreign origin rejected')
    if (!origin && request.headers['sec-fetch-site'] === 'cross-site') throw new HttpError(403, 'Cross-site request rejected')
  }
  authenticated(request: IncomingMessage) {
    const cookie = request.headers.cookie?.split(';').map(v => v.trim()).find(v => v.startsWith(`${COOKIE_NAME}=`))?.slice(COOKIE_NAME.length + 1)
    if (!cookie) return false
    const expires = this.sessions.get(cookie)
    if (!expires || expires <= Date.now()) { this.sessions.delete(cookie); return false }
    return true
  }
  login(request: IncomingMessage, response: ServerResponse, submitted: unknown) {
    const ip = request.socket.remoteAddress ?? 'unknown', time = Date.now()
    const previous = this.attempts.get(ip)
    const entry = previous && time - previous.start < 900000 ? previous : { count: 0, start: time }
    if (entry.count >= 20) throw new HttpError(429, 'Too many authentication attempts; try later')
    if (this.attempts.size >= 1024 && !this.attempts.has(ip)) this.attempts.delete(this.attempts.keys().next().value!)
    entry.count++; this.attempts.set(ip, entry)
    const supplied = Buffer.from(typeof submitted === 'string' ? submitted : ''), expected = Buffer.from(this.token)
    if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) throw new HttpError(401, 'Invalid access token')
    this.attempts.delete(ip)
    for (const [session, expiry] of this.sessions) if (expiry <= time) this.sessions.delete(session)
    if (this.sessions.size >= 256) this.sessions.delete(this.sessions.keys().next().value!)
    const session = randomBytes(32).toString('base64url')
    this.sessions.set(session, time + 2592000000)
    response.setHeader('Set-Cookie', `${COOKIE_NAME}=${session}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000`)
  }
  logout(request: IncomingMessage, response: ServerResponse) {
    const cookie = request.headers.cookie?.split(';').map(v => v.trim()).find(v => v.startsWith(`${COOKIE_NAME}=`))?.slice(COOKIE_NAME.length + 1)
    if (cookie) this.sessions.delete(cookie)
    response.setHeader('Set-Cookie', `${COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`)
  }
}
