import { randomUUID } from 'node:crypto'
import { isAbsolute } from 'node:path'
import type { ManagedMcpEntry } from '../shared/managed-mcp.js'
import { HttpError } from './errors.js'
import type { Repository } from './repository.js'

const SETTING = 'managedMcpEntries'
const RESERVED_NAMES = new Set(['omnis', 'omnis_project'])
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)

function safeName(value: unknown): string {
  if (typeof value !== 'string' || value.length > 120) throw new HttpError(400, 'name must contain 1–120 characters')
  const name = value.trim().toLowerCase().replace(/[\s-]+/g, '_').replace(/[^a-z0-9_]/g, '_').replace(/_+/g, '_').replace(/^_+|_+$/g, '')
  if (!name) throw new HttpError(400, 'name must produce a safe MCP name')
  const result = /^[a-z]/.test(name) ? name : `mcp_${name}`
  if (result.length > 48 || !/^[a-z][a-z0-9_]*$/.test(result)) throw new HttpError(400, 'name must produce a safe MCP name of at most 48 characters')
  if (RESERVED_NAMES.has(result)) throw new HttpError(409, 'name conflicts with an OmnisAgent MCP server')
  return result
}

function executable(value: unknown): string {
  if (typeof value !== 'string' || value.length > 2048 || value.includes('\0') || !value.trim()) throw new HttpError(400, 'command must be an absolute local executable path')
  const command = value.trim()
  if (!isAbsolute(command)) throw new HttpError(400, 'command must be an absolute local executable path')
  return command
}

function argumentsList(value: unknown): string[] {
  if (!Array.isArray(value) || value.length > 128 || value.some(item => typeof item !== 'string' || item.length > 8192 || item.includes('\0'))) throw new HttpError(400, 'args must be an array of at most 128 strings without NUL characters')
  return value.slice() as string[]
}

function allowed(body: Record<string, unknown>, fields: string[]) {
  const extra = Object.keys(body).find(key => !fields.includes(key))
  if (extra) throw new HttpError(400, `${extra} is not a supported field; inline environment values are not allowed`)
}

function toml(value: string): string { return JSON.stringify(value) }

/** Stores local executable registrations without running or probing them. */
export class ManagedMcp {
  constructor(private readonly db: Repository) {}

  private entries(): ManagedMcpEntry[] {
    const stored = this.db.setting<unknown>(SETTING, [])
    if (!Array.isArray(stored)) throw new HttpError(500, 'Managed MCP settings are invalid')
    const names = new Set<string>(), ids = new Set<string>()
    const entries = stored.map((value): ManagedMcpEntry => {
      if (!object(value)) throw new HttpError(500, 'Managed MCP settings are invalid')
      try {
        const name = safeName(value.name), command = executable(value.command), args = argumentsList(value.args)
        if (name !== value.name || command !== value.command || !Array.isArray(value.args) || typeof value.id !== 'string' || !value.id || value.id.length > 100 || !Number.isSafeInteger(value.version) || Number(value.version) < 1 || typeof value.enabled !== 'boolean' || !(value.approvedVersion === null || Number.isSafeInteger(value.approvedVersion)) || !(typeof value.createdAt === 'string') || !(typeof value.updatedAt === 'string') || (value.enabled && value.approvedVersion !== value.version) || (value.approvedVersion !== null && value.approvedVersion !== value.version)) throw new Error()
        if (names.has(name) || ids.has(value.id)) throw new Error()
        names.add(name); ids.add(value.id)
        return { id: value.id, name, command, args, version: Number(value.version), enabled: value.enabled, approvedVersion: value.approvedVersion as number | null, createdAt: value.createdAt, updatedAt: value.updatedAt }
      } catch { throw new HttpError(500, 'Managed MCP settings are invalid') }
    })
    return structuredClone(entries)
  }

  private save(entries: ManagedMcpEntry[]) { this.db.setSetting(SETTING, entries) }

  list(): ManagedMcpEntry[] { return this.entries() }

  create(body: Record<string, unknown>): ManagedMcpEntry {
    if (!object(body)) throw new HttpError(400, 'Expected a JSON object')
    allowed(body, ['name', 'command', 'args'])
    const name = safeName(body.name), command = executable(body.command), args = argumentsList(body.args)
    const entries = this.entries()
    if (entries.some(entry => entry.name.toLowerCase() === name.toLowerCase())) throw new HttpError(409, 'An MCP server with this name already exists')
    const now = new Date().toISOString()
    const entry: ManagedMcpEntry = { id: randomUUID(), name, command, args, version: 1, enabled: false, approvedVersion: null, createdAt: now, updatedAt: now }
    entries.push(entry); this.save(entries)
    return structuredClone(entry)
  }

  update(id: string, body: Record<string, unknown>): ManagedMcpEntry {
    if (!object(body)) throw new HttpError(400, 'Expected a JSON object')
    allowed(body, ['name', 'command', 'args', 'enabled', 'confirmVersion'])
    const entries = this.entries(), index = entries.findIndex(entry => entry.id === id)
    if (index < 0) throw new HttpError(404, 'Managed MCP server not found')
    const current = entries[index]!
    const edits = ['name', 'command', 'args'].some(key => Object.hasOwn(body, key))
    if (edits && Object.hasOwn(body, 'enabled')) throw new HttpError(400, 'Save edits before changing enabled state')
    let updated: ManagedMcpEntry
    if (edits) {
      const name = body.name === undefined ? current.name : safeName(body.name)
      if (entries.some(entry => entry.id !== id && entry.name.toLowerCase() === name.toLowerCase())) throw new HttpError(409, 'An MCP server with this name already exists')
      const command = body.command === undefined ? current.command : executable(body.command)
      const args = body.args === undefined ? current.args : argumentsList(body.args)
      updated = { ...current, name, command, args, version: current.version + 1, enabled: false, approvedVersion: null, updatedAt: new Date().toISOString() }
    } else if (body.enabled === true) {
      if (body.confirmVersion !== current.version || !Number.isSafeInteger(body.confirmVersion)) throw new HttpError(409, 'Confirm the current MCP configuration version before enabling')
      updated = { ...current, enabled: true, approvedVersion: current.version, updatedAt: new Date().toISOString() }
    } else if (body.enabled === false) {
      updated = { ...current, enabled: false, updatedAt: new Date().toISOString() }
    } else {
      throw new HttpError(400, 'Update must edit configuration or explicitly enable or disable the server')
    }
    entries[index] = updated; this.save(entries)
    return structuredClone(updated)
  }

  remove(id: string): { ok: true } {
    const entries = this.entries(), next = entries.filter(entry => entry.id !== id)
    if (next.length === entries.length) throw new HttpError(404, 'Managed MCP server not found')
    this.save(next)
    return { ok: true }
  }

  codexArgs(): string[] {
    return this.entries().filter(entry => entry.enabled && entry.approvedVersion === entry.version).flatMap(entry => [
      '-c', `mcp_servers.${entry.name}.command=${toml(entry.command)}`,
      '-c', `mcp_servers.${entry.name}.args=[${entry.args.map(toml).join(', ')}]`,
    ])
  }
}
