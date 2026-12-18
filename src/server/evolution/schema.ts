import { types } from 'node:util'
import type { InputSchema, JsonValue } from '../../shared/evolution.js'
import { HttpError } from '../errors.js'

export const MAX_JSON_BYTES = 64 * 1024
export const MAX_NATIVE_JSON_BYTES = 256 * 1024
const MAX_DEPTH = 16
const schemaTypes = new Set(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null'])
const typeKeys: Record<InputSchema['type'], string[]> = {
  object: ['properties', 'required', 'additionalProperties'], array: ['items', 'minItems', 'maxItems'],
  string: ['minLength', 'maxLength'], number: ['minimum', 'maximum'], integer: ['minimum', 'maximum'], boolean: [], null: [],
}

function invalid(label: string, message: string): never { throw new HttpError(400, `${label}: ${message}`) }

/** Validate descriptors before serialization, so getters/toJSON/proxies never run on the host. */
export function assertJsonValue(value: unknown, label = 'JSON', maxBytes = MAX_JSON_BYTES, maxDepth = MAX_DEPTH): asserts value is JsonValue {
  const ancestors = new Set<object>()
  let nodes = 0
  const visit = (item: unknown, depth: number): void => {
    if (depth > maxDepth) invalid(label, `JSON depth limit is ${maxDepth}`)
    // Every JSON node consumes at least one serialized byte. Deriving this
    // early traversal budget from the caller's byte limit also permits bounded
    // MCP receipts containing multiple individually valid 64 KiB values.
    if (++nodes > maxBytes) invalid(label, 'JSON node limit exceeded')
    if (item === null || typeof item === 'boolean') return
    if (typeof item === 'string') {
      if (Buffer.byteLength(item, 'utf8') > maxBytes) invalid(label, 'JSON byte limit exceeded')
      return
    }
    if (typeof item === 'number') { if (!Number.isFinite(item)) invalid(label, 'JSON numbers must be finite'); return }
    if (typeof item !== 'object' || types.isProxy(item)) invalid(label, 'only plain JSON values are supported')
    const array = Array.isArray(item)
    const prototype = Object.getPrototypeOf(item)
    if (array ? prototype !== Array.prototype : prototype !== Object.prototype && prototype !== null) invalid(label, 'only plain JSON objects and arrays are supported')
    if (ancestors.has(item)) invalid(label, 'cyclic JSON is not supported')
    ancestors.add(item)
    const descriptors = Object.getOwnPropertyDescriptors(item)
    const keys = Reflect.ownKeys(descriptors)
    if (array && keys.length !== (item as unknown[]).length + 1) invalid(label, 'JSON arrays must be dense with no extra properties')
    for (const key of keys) {
      if (typeof key !== 'string') invalid(label, 'JSON symbol properties are not supported')
      if (array && key === 'length') continue
      if (array && (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= (item as unknown[]).length)) invalid(label, 'JSON arrays cannot contain named properties')
      const descriptor = descriptors[key]
      if (!descriptor.enumerable || !Object.hasOwn(descriptor, 'value')) invalid(label, 'JSON properties must be enumerable data, not accessors')
      visit(descriptor.value, depth + 1)
    }
    ancestors.delete(item)
  }
  visit(value, 0)
  if (Buffer.byteLength(JSON.stringify(value), 'utf8') > maxBytes) invalid(label, 'JSON byte limit exceeded')
}

function record(value: unknown): value is Record<string, unknown> { return value !== null && typeof value === 'object' && !Array.isArray(value) }

export function assertSchema(schema: unknown): asserts schema is InputSchema {
  assertJsonValue(schema, 'schema')
  const visit = (item: unknown): void => {
    if (!record(item) || typeof item.type !== 'string' || !schemaTypes.has(item.type)) invalid('schema', 'a supported type is required')
    const kind = item.type as InputSchema['type']
    const allowed = new Set(['type', 'enum', 'description', ...typeKeys[kind]])
    for (const key of Object.keys(item)) if (!allowed.has(key)) invalid('schema', `unsupported key ${key}`)
    if (item.description !== undefined && typeof item.description !== 'string') invalid('schema', 'description must be a string')
    if (item.enum !== undefined && (!Array.isArray(item.enum) || item.enum.length === 0)) invalid('schema', 'enum must be a nonempty JSON array')
    if (kind === 'object') {
      if (item.properties !== undefined && !record(item.properties)) invalid('schema', 'properties must be an object')
      if (item.additionalProperties !== undefined && typeof item.additionalProperties !== 'boolean') invalid('schema', 'additionalProperties must be boolean')
      const properties = item.properties as Record<string, unknown> | undefined
      if (properties) for (const child of Object.values(properties)) visit(child)
      if (item.required !== undefined) {
        if (!Array.isArray(item.required) || item.required.some(key => typeof key !== 'string') || new Set(item.required).size !== item.required.length) invalid('schema', 'required must contain unique property names')
        for (const key of item.required as string[]) if (!properties || !Object.hasOwn(properties, key)) invalid('schema', 'required keys must be declared in properties')
      }
    }
    if (kind === 'array' && item.items !== undefined) visit(item.items)
    for (const [minKey, maxKey] of [['minimum', 'maximum'], ['minLength', 'maxLength'], ['minItems', 'maxItems']]) {
      for (const key of [minKey, maxKey]) {
        const bound = item[key]
        if (bound !== undefined && (typeof bound !== 'number' || !Number.isFinite(bound) || (key !== 'minimum' && key !== 'maximum' && (!Number.isSafeInteger(bound) || bound < 0)))) invalid('schema', `${key} must be a valid finite bound`)
      }
      if (typeof item[minKey] === 'number' && typeof item[maxKey] === 'number' && item[minKey] > item[maxKey]) invalid('schema', `${minKey} exceeds ${maxKey}`)
    }
  }
  visit(schema)
}

function canonicalJson(value: JsonValue, cache: WeakMap<object, string>): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  const cached = cache.get(value)
  if (cached !== undefined) return cached
  const canonical = Array.isArray(value)
    ? `[${value.map(item => canonicalJson(item, cache)).join(',')}]`
    : `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key], cache)}`).join(',')}}`
  cache.set(value, canonical)
  return canonical
}

export function assertInput(schema: InputSchema, input: unknown, maxBytes = MAX_JSON_BYTES): asserts input is JsonValue {
  assertSchema(schema)
  assertJsonValue(input, 'input', maxBytes)
  // Compile each enum once per validation, including a shared array-items
  // rule. A per-call cache avoids stale results after callers edit schemas.
  // Both source graphs are already bounded JSON with depth at most 16.
  const canonicalValues = new WeakMap<object, string>()
  const enumSets = new Map<InputSchema, Set<string>>()
  const visit = (rule: InputSchema, value: JsonValue, path: string): void => {
    if (rule.enum) {
      let options = enumSets.get(rule)
      if (!options) {
        options = new Set(rule.enum.map(option => canonicalJson(option, canonicalValues)))
        enumSets.set(rule, options)
      }
      if (!options.has(canonicalJson(value, canonicalValues))) invalid('input', `${path} is not in schema enum`)
    }
    switch (rule.type) {
      case 'null': if (value !== null) invalid('input', `${path} must be null`); break
      case 'boolean': if (typeof value !== 'boolean') invalid('input', `${path} must be boolean`); break
      case 'number':
      case 'integer':
        if (typeof value !== 'number' || (rule.type === 'integer' && !Number.isInteger(value))) invalid('input', `${path} must be ${rule.type}`)
        if (rule.minimum !== undefined && value < rule.minimum || rule.maximum !== undefined && value > rule.maximum) invalid('input', `${path} exceeds numeric schema bounds`)
        break
      case 'string': {
        if (typeof value !== 'string') invalid('input', `${path} must be string`)
        const length = [...value].length
        if (rule.minLength !== undefined && length < rule.minLength || rule.maxLength !== undefined && length > rule.maxLength) invalid('input', `${path} exceeds string schema bounds`)
        break
      }
      case 'array':
        if (!Array.isArray(value)) invalid('input', `${path} must be array`)
        if (rule.minItems !== undefined && value.length < rule.minItems || rule.maxItems !== undefined && value.length > rule.maxItems) invalid('input', `${path} exceeds array schema bounds`)
        if (rule.items) value.forEach((child, index) => visit(rule.items!, child, `${path}[${index}]`))
        break
      case 'object':
        if (!record(value)) invalid('input', `${path} must be object`)
        for (const key of rule.required ?? []) if (!Object.hasOwn(value, key)) invalid('input', `${path}.${key} is required`)
        for (const key of Object.keys(value)) {
          if (rule.properties && Object.hasOwn(rule.properties, key)) visit(rule.properties[key], value[key] as JsonValue, `${path}.${key}`)
          else if (rule.additionalProperties !== true) invalid('input', `${path}.${key} is an undeclared property`)
        }
        break
    }
  }
  visit(schema, input, '$')
}
