import test from 'node:test'
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { runSolid, assertSchema, assertInput } from '../src/server/evolution/runtime.js'
import type { InputSchema, JsonValue } from '../src/shared/evolution.js'

const objectSchema: InputSchema = { type: 'object', additionalProperties: true }

test('solid executes synchronous JSON transformation without mutating its host input', async () => {
  const input = { values: [2, 4, 6], label: '中文💻' }
  const result = await runSolid('function run(input) { input.values.push(8); return { sum: input.values.reduce((a,b) => a+b, 0), label: input.label }; }', input, objectSchema)
  assert.deepEqual(result.output, { sum: 20, label: '中文💻' })
  assert.deepEqual(input.values, [2, 4, 6])
  assert.ok(result.durationMs >= 0)
})

test('solid has no Node, filesystem, network, timers or module host bindings', async () => {
  const result = await runSolid(`function run() {
    return ['process', 'require', 'Buffer', 'fetch', 'WebSocket', 'setTimeout', 'console', 'std', 'os'].map(key => typeof globalThis[key]);
  }`, {}, objectSchema)
  assert.deepEqual(result.output, Array(9).fill('undefined'))
  await assert.rejects(runSolid('function run() { return Function("return process")().env; }', {}, objectSchema), /sandbox|execution/i)
  await assert.rejects(runSolid('import x from "node:fs"; function run() { return x; }', {}, objectSchema), /sandbox|execution/i)
  assert.deepEqual((await runSolid('function run() { return typeof globalThis.polluted; }', {}, objectSchema)).output, 'undefined')
})

test('guest global mutations and forged JSON.stringify cannot bypass result validation or reach host state', async () => {
  await assert.rejects(runSolid('JSON.stringify = () => "null"; Number.isFinite = () => true; Object.getPrototypeOf = () => null; function run() { return Infinity; }', {}, objectSchema), /output|JSON/i)
  const result = await runSolid('Object.prototype.toJSON = () => "forged"; globalThis.polluted = true; function run() { return { actual: 3 }; }', {}, objectSchema)
  assert.deepEqual(result.output, { actual: 3 })
  assert.equal((await runSolid('function run() { return typeof globalThis.polluted; }', {}, objectSchema)).output, 'undefined')
})

test('solid rejects every non-JSON result instead of silently coercing it', async () => {
  for (const expression of ['undefined', 'NaN', 'Infinity', '-Infinity', '1n', '() => 3', 'Symbol("x")', 'Promise.resolve(3)', '{nested: Promise.resolve(3)}', '{x: undefined}', '[, 2]', 'new Date()', '({get x() { return 3 }})', 'Object.assign([], { x: 2 })']) {
    await assert.rejects(runSolid(`function run() { return ${expression}; }`, {}, objectSchema), /output|JSON/i, expression)
  }
  await assert.rejects(runSolid('function run() { const result = {}; result.self = result; return result; }', {}, objectSchema), /output|JSON/i)
  await assert.rejects(runSolid('async function run() { return 3; }', {}, objectSchema), /output|JSON/i)
})

test('solid bounds UTF-8 output and rejects deep result graphs', async () => {
  await assert.rejects(runSolid('function run() { return "界".repeat(22000); }', {}, objectSchema), /output|limit/i)
  await assert.rejects(runSolid('function run() { let x = null; for (let i=0; i<18; i++) x={x}; return x; }', {}, objectSchema), /output|depth/i)
  assert.equal((await runSolid('function run() { return "x".repeat(65534); }', {}, objectSchema)).output, 'x'.repeat(65534))
})

test('solid rejects promises even when source hides their prototypes at any output depth', async () => {
  for (const expression of [
    'Object.setPrototypeOf(Promise.resolve(3), null)',
    '({ nested: Object.setPrototypeOf(Promise.resolve(3), Object.prototype) })',
    '[Object.setPrototypeOf(new Promise(() => {}), null)]',
  ]) await assert.rejects(runSolid(`function run() { return ${expression}; }`, {}, objectSchema), /output|promise|JSON/i)
})

test('solid interrupts an infinite loop and enforces a finite guest heap', { timeout: 10000 }, async () => {
  const start = performance.now()
  await assert.rejects(runSolid('function run() { while (true) {} }', {}, objectSchema), /deadline|time|interrupt/i)
  assert.ok(performance.now() - start < 6000)
  await assert.rejects(runSolid('function run() { return new Array(8 * 1024 * 1024).fill("allocated"); }', {}, objectSchema), /memory|limit|execution/i)
  assert.equal((await runSolid('function run() { return 7; }', {}, objectSchema)).output, 7)
})

test('only two disposable workers run at once and cancellation releases both slots', { timeout: 10000 }, async () => {
  const first = new AbortController(), second = new AbortController()
  const p1 = runSolid('function run() { while (true) {} }', {}, objectSchema, first.signal)
  const p2 = runSolid('function run() { while (true) {} }', {}, objectSchema, second.signal)
  const firstRejected = assert.rejects(p1, /cancel|abort/i)
  const secondRejected = assert.rejects(p2, /cancel|abort/i)
  try {
    await new Promise(resolve => setTimeout(resolve, 200))
    await assert.rejects(runSolid('function run() { return 1; }', {}, objectSchema), (error: unknown) => !!error && typeof error === 'object' && 'status' in error && error.status === 429)
  } finally { first.abort(); second.abort() }
  await Promise.all([firstRejected, secondRejected])
  assert.equal((await runSolid('function run() { return 9; }', {}, objectSchema)).output, 9)
  await assert.rejects(runSolid('function run() { return 1; }', {}, objectSchema, AbortSignal.abort()), /cancel|abort/i)
})

test('invalid host input is rejected before getters or toJSON can run', async () => {
  let invoked = false
  const getter = Object.defineProperty({}, 'value', { enumerable: true, get() { invoked = true; return 3 } })
  const toJSON = { toJSON() { invoked = true; return {} } }
  const cycle: Record<string, unknown> = {}; cycle.self = cycle
  const proxy = new Proxy({}, { ownKeys() { invoked = true; return [] } })
  for (const input of [getter, toJSON, cycle, proxy, { x: NaN }, { x: undefined }, Promise.resolve(3), new Date(), [, 3]]) {
    await assert.rejects(runSolid('function run(input) { return input; }', input as JsonValue, objectSchema), /JSON|input|plain|serializ/i)
  }
  assert.equal(invoked, false)
})

test('source and input limits count UTF-8 bytes before worker allocation', async () => {
  await assert.rejects(runSolid('/*' + '界'.repeat(22000) + '*/ function run(){return 1}', {}, objectSchema), /source|limit/i)
  await assert.rejects(runSolid('function run(x){return x}', { x: '界'.repeat(22000) }, objectSchema), /input|limit/i)
})

test('schema validator rejects unsupported keys, invalid bounds and unsafe schema objects', () => {
  const invalid = [
    { type: 'string', pattern: '.*' }, { type: 'object', $ref: 'file:///secret' }, { type: 'banana' },
    { type: 'string', minimum: 0 }, { type: 'number', minimum: NaN }, { type: 'number', minimum: 5, maximum: 3 },
    { type: 'array', minItems: -1 }, { type: 'string', maxLength: 1.5 }, { type: 'object', required: ['missing'] },
    { type: 'object', properties: { x: { type: 'string', unknown: true } } }, { type: 'boolean', enum: [undefined] },
  ]
  for (const schema of invalid) assert.throws(() => assertSchema(schema), /schema|JSON|unsupported/i)
  let called = false
  const accessor = Object.defineProperty({}, 'type', { enumerable: true, get() { called = true; return 'object' } })
  assert.throws(() => assertSchema(accessor), /schema|JSON|plain/i)
  assert.equal(called, false)
})

test('schema subset enforces nested types, required keys, enum and numeric/string/array bounds', () => {
  const schema: InputSchema = {
    type: 'object', required: ['count', 'tags'], additionalProperties: false,
    properties: {
      count: { type: 'integer', minimum: 1, maximum: 3 },
      tags: { type: 'array', minItems: 1, maxItems: 2, items: { type: 'string', minLength: 1, maxLength: 3, enum: ['a', '汉字'] } },
      enabled: { type: 'boolean' }, nothing: { type: 'null' },
    },
  }
  assert.doesNotThrow(() => assertInput(schema, { count: 2, tags: ['汉字'], enabled: false, nothing: null }))
  for (const input of [{ count: 0, tags: ['a'] }, { count: 1.5, tags: ['a'] }, { count: 4, tags: ['a'] }, { count: 1 }, { count: 1, tags: [] }, { count: 1, tags: ['bad'] }, { count: 1, tags: ['a'], extra: true }]) {
    assert.throws(() => assertInput(schema, input), /input|schema/i)
  }
  assert.throws(() => assertInput({ type: 'object', properties: {} }, { extra: 1 }), /input|undeclared|additional/i)
  assert.doesNotThrow(() => assertInput({ type: 'object', additionalProperties: true }, { arbitrary: ['json'] }))
  assert.doesNotThrow(() => assertInput({ type: 'object', enum: [{ a: 1, b: 2 }], additionalProperties: true }, { b: 2, a: 1 }))
})

test('enum mismatch does not repeatedly enumerate a large permitted input', (t) => {
  const schema: InputSchema = { type: 'array', enum: Array.from({ length: 6000 }, () => []) }
  const input = Array(32700).fill(0)
  assert.ok(Buffer.byteLength(JSON.stringify(schema)) < 65536)
  assert.ok(Buffer.byteLength(JSON.stringify(input)) < 65536)
  const started = performance.now()
  assert.throws(() => assertInput(schema, input), /input.*enum/i)
  const duration = performance.now() - started
  t.diagnostic(`enum array mismatch validation: ${duration.toFixed(1)} ms`)
  assert.ok(duration < 1000, `bounded enum mismatch blocked the host for ${duration.toFixed(1)} ms`)
})

test('repeated input items do not rescan a large scalar enum', (t) => {
  const schema: InputSchema = { type: 'array', items: { type: 'number', enum: [...Array(32700).fill(0), 1] } }
  const input = Array(32700).fill(1)
  assert.ok(Buffer.byteLength(JSON.stringify(schema)) < 65536)
  assert.ok(Buffer.byteLength(JSON.stringify(input)) < 65536)
  const started = performance.now()
  assert.doesNotThrow(() => assertInput(schema, input))
  const duration = performance.now() - started
  t.diagnostic(`repeated scalar enum validation: ${duration.toFixed(1)} ms`)
  assert.ok(duration < 1000, `bounded enum lookup blocked the host for ${duration.toFixed(1)} ms`)
})

test('enum lookup keeps structural semantics and observes schema edits between calls', () => {
  const first = { name: 'one', nested: { a: 1, b: [true, null] } }
  const schema: InputSchema = { type: 'array', items: { type: 'object', enum: [first], additionalProperties: true } }
  assert.doesNotThrow(() => assertInput(schema, [{ nested: { b: [true, null], a: 1 }, name: 'one' }, first]))
  assert.throws(() => assertInput(schema, [{ nested: { b: [null, true], a: 1 }, name: 'one' }]), /enum/i)
  schema.items!.enum = [{ name: 'two' }]
  assert.throws(() => assertInput(schema, [first]), /enum/i)
  assert.doesNotThrow(() => assertInput(schema, [{ name: 'two' }]))
  assert.throws(() => assertInput({ type: 'array', enum: [[1, '2']] }, ['1', 2]), /enum/i)
  assert.doesNotThrow(() => assertInput({ type: 'number', enum: [0] }, -0))
})
