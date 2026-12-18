import type { ForgeDocument, ForgeRequest, ForgeResult, JsonValue } from '../../shared/evolution.js'
import { HttpError } from '../errors.js'
import { assertJsonValue, MAX_JSON_BYTES, MAX_NATIVE_JSON_BYTES } from './schema.js'

export function object(value: unknown, name: string): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)) throw new HttpError(400, `${name} must be an object`)
}
export function keys(value: Record<string, unknown>, allowed: string[], name: string) {
  const unknown = Object.keys(value).find(key => !allowed.includes(key))
  if (unknown) throw new HttpError(400, `${name}: unknown field ${unknown}`)
}
export function textValue(value: unknown, name: string, limit: number, empty = false): string {
  if (typeof value !== 'string' || (!empty && !value.trim()) || Buffer.byteLength(value, 'utf8') > limit) throw new HttpError(400, `${name} must be ${empty ? '0' : '1'}–${limit} UTF-8 bytes`)
  return value
}
export function jsonValue(value: unknown, name = 'JSON', maxBytes = MAX_JSON_BYTES): asserts value is JsonValue {
  try { assertJsonValue(value, name, maxBytes) }
  catch (error) { if (error instanceof Error && /byte limit exceeded/.test(error.message)) throw new HttpError(400, `${name} exceeds ${maxBytes / 1024} KiB`); throw error }
  const seen = new Set<object>()
  function visit(item: unknown, depth: number) {
    if (depth > 16) throw new HttpError(400, `${name} exceeds depth 16`)
    if (item === null || typeof item === 'boolean' || typeof item === 'string' || (typeof item === 'number' && Number.isFinite(item))) return
    if (!item || typeof item !== 'object' || seen.has(item)) throw new HttpError(400, `${name} must contain finite, acyclic JSON values`)
    seen.add(item)
    if (Array.isArray(item)) for (const child of item) visit(child, depth + 1)
    else { object(item, name); for (const [key, child] of Object.entries(item)) { if (['__proto__', 'constructor', 'prototype'].includes(key)) throw new HttpError(400, `${name} contains an unsafe key`); visit(child, depth + 1) } }
    seen.delete(item)
  }
  visit(value, 0)
  if (Buffer.byteLength(JSON.stringify(value)) > maxBytes) throw new HttpError(400, `${name} exceeds ${maxBytes / 1024} KiB`)
}
export function forgeDocument(value: unknown, kind: 'skill' | 'tool'): ForgeDocument {
  object(value, 'Generator document'); keys(value, ['name', 'summary', 'skillMarkdown', 'source', 'inputSchema', 'runtime'], 'Generator document')
  if (value.runtime !== undefined && value.runtime !== 'quickjs' && value.runtime !== 'uv-python') throw new HttpError(400, 'runtime must be quickjs or uv-python')
  if (kind === 'skill' && value.runtime !== undefined) throw new HttpError(400, 'Liquid recipes cannot select an execution runtime')
  textValue(value.name, 'name', 100); textValue(value.summary, 'summary', 500, true); textValue(value.skillMarkdown, 'skillMarkdown', 16384)
  if (value.source !== undefined) textValue(value.source, 'source', value.runtime === 'uv-python' ? MAX_NATIVE_JSON_BYTES : MAX_JSON_BYTES, kind === 'skill')
  if (kind === 'tool' && !value.source) throw new HttpError(400, 'Generated tool requires source')
  if (kind === 'skill' && value.source) throw new HttpError(400, 'Liquid recipes cannot contain executable source')
  if (value.inputSchema !== undefined) jsonValue(value.inputSchema, 'inputSchema')
  return structuredClone(value) as unknown as ForgeDocument
}

/** Generation may only return a document. It never executes code or asserts its own test oracle. */
export class Toolsmith {
  active: { id: string; controller: AbortController; settled: Promise<void> } | null = null
  async generateDraft(id: string, request: Omit<ForgeRequest, 'signal'>, generate?: (request: ForgeRequest) => Promise<ForgeResult>): Promise<ForgeResult> {
    if (this.active) throw new HttpError(409, 'A Toolsmith job is already running')
    if (!generate) throw new HttpError(503, 'Toolsmith generation is unavailable. Configure the selected engine and retry explicitly.')
    const controller = new AbortController()
    const active = { id, controller, settled: Promise.resolve() }
    this.active = active
    const deadline = setTimeout(() => controller.abort(new Error('Toolsmith exceeded its 120 second deadline')), 120000)
    deadline.unref()
    let onAbort: () => void = () => {}
    const cancelled = new Promise<never>((_, reject) => { onAbort = () => reject(controller.signal.reason ?? new Error('Toolsmith interrupted')); controller.signal.addEventListener('abort', onAbort, { once: true }) })
    const generated = Promise.resolve().then(() => {
      if (controller.signal.aborted) throw controller.signal.reason
      return generate({ ...request, signal: controller.signal })
    })
    // Aborting fences publication immediately, but the generator still owns its process and
    // cleanup until this promise settles. Keep the slot even when cancellation is ignored.
    active.settled = generated.then(() => {}, () => {}).then(() => { if (this.active === active) this.active = null })
    try { return await Promise.race([generated, cancelled]) }
    finally { clearTimeout(deadline); controller.signal.removeEventListener('abort', onAbort) }
  }
  abort(reason: string) { this.active?.controller.abort(new Error(reason)) }
  async drain(): Promise<void> {
    const active = this.active; if (!active) return
    let timer: NodeJS.Timeout | undefined
    try {
      await Promise.race([active.settled, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new HttpError(503, 'Toolsmith cleanup did not settle within 5 seconds; the generator remains blocked until its callback finishes.')), 5000)
      })])
    } finally { if (timer) clearTimeout(timer) }
  }
}
