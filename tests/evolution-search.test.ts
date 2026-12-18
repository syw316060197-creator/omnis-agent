import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { EvolutionService } from '../src/server/evolution/service.js'
import { unknownUsage } from '../src/server/errors.js'
import type { Capability, CapabilityCallContext, CapabilityDraft, CapabilitySummary, ToolInvocation } from '../src/shared/evolution.js'
import type { Session, Turn, Workspace } from '../src/shared/types.js'

const manual: CapabilityCallContext = { workspaceId: 'w', turnId: null, engineId: 'manual', model: 'none' }
const recipe = (name: string, summary = '', workspaceId = 'w'): CapabilityDraft => ({ workspaceId, name, summary, kind: 'skill', skillMarkdown: '# Implementation-only secretquasar' })
const solid = (): CapabilityDraft => ({ workspaceId: 'w', name: 'Numeric double', summary: 'Multiply a number by two', kind: 'tool', skillMarkdown: '# Double', source: 'function run(input) { return input.n * 2 }', inputSchema: { type: 'object', properties: { n: { type: 'number' } }, required: ['n'], additionalProperties: false }, tests: [{ name: 'Two', input: { n: 2 }, expected: 4 }] })

async function setup(seed?: (dir: string) => void) {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-search-'))
  seed?.(dir)
  const turns = new Map<string, Turn>()
  const workspace: Workspace = { id: 'w', name: 'Search test', path: dir, isGit: false, createdAt: new Date().toISOString() }
  const session: Session = { id: 's', workspaceId: 'w', title: 'Search test', engineId: 'codex', archived: false, createdAt: workspace.createdAt, updatedAt: workspace.createdAt }
  const options = { dataDir: dir, workspaceExists: (id: string) => ['w', 'other'].includes(id), resolveTurn: (id: string) => { const turn = turns.get(id); if (!turn) throw new Error('Unknown test turn'); return { turn, session, workspace } } }
  let service = await EvolutionService.open(options)
  return {
    dir, get service() { return service },
    start() {
      const at = new Date().toISOString()
      const turn: Turn = { id: randomUUID(), sessionId: session.id, prompt: 'Use local capabilities', engineId: 'codex', status: 'running', createdAt: at, startedAt: at, completedAt: null, error: null, usage: unknownUsage(), clientRequestId: randomUUID() }
      turns.set(turn.id, turn); service.startTrace(turn, 'w', 'test-model')
      return { workspaceId: 'w', turnId: turn.id, engineId: 'codex', model: 'test-model' } satisfies CapabilityCallContext
    },
    restart: async () => { await service.close(); service = await EvolutionService.open(options) },
    close: async () => { await service.close(); await rm(dir, { recursive: true, force: true }) },
  }
}

function seedLegacy(dir: string) {
  const db = new DatabaseSync(join(dir, 'evolution.sqlite'))
  const at = '2020-01-01T00:00:00.000Z'
  const capability: Capability = { id: 'legacy-recipe', workspaceId: 'w', name: 'Legacy 中文检索 ' + '😀'.repeat(60), summary: '持久化索引 '.repeat(25), kind: 'skill', status: 'active', version: 7, parentId: null, traceIds: [], family: '', skillMarkdown: 'unsearchableinstruction', source: '', inputSchema: { type: 'object' }, tests: [], hash: 'legacy', validation: null, createdAt: at, updatedAt: at, lastUsedAt: null, reason: null, sourcePath: 'not-opened-by-search', stale: false, health: [] }
  try {
    db.exec('CREATE TABLE capabilities(id TEXT PRIMARY KEY,workspace_id TEXT NOT NULL,created_at TEXT NOT NULL,data TEXT NOT NULL)')
    db.prepare('INSERT INTO capabilities VALUES(?,?,?,?)').run(capability.id, capability.workspaceId, at, JSON.stringify(capability))
  } finally { db.close() }
}

test('lexical search ranks an older Chinese and Latin match beyond the catalogue and overview limits', async () => {
  const f = await setup()
  try {
    const relevant = await f.service.create(recipe('CSV 数据去重 Deduplicate', '清理重复数据并导出 CSV'))
    for (let i = 0; i < 105; i++) await f.service.create(recipe(`Unrelated recipe ${i}`, 'Image composition'))
    const weak = await f.service.create(recipe('CSV upload', 'Transfer a file'))
    assert.equal(f.service.overview('w').capabilities.some(c => c.id === relevant.id), false)
    assert.equal(f.service.catalog('w').some(c => c.id === relevant.id), false)
    assert.equal(f.service.search('w', '请帮我 CSV 数据去重')[0].id, relevant.id)
    assert.deepEqual(f.service.search('w', 'dEdUpLiCaTe').map(c => c.id), [relevant.id])
    assert.deepEqual(f.service.search('w', '去重').map(c => c.id), [relevant.id])
    assert.equal(f.service.search('w', 'CSV').some(c => c.id === weak.id), true)
    assert.deepEqual(f.service.search('w', 'unmatchednebula'), [])
    assert.deepEqual(f.service.search('w', 'secretquasar'), [], 'instructions are not search metadata')
  } finally { await f.close() }
})

test('workspace and lifecycle eligibility are applied before relevance limits and remain current after restart', async () => {
  const f = await setup()
  try {
    const eligible = await f.service.create(recipe('Accessible recipe', 'specialquartz'))
    for (let i = 0; i < 12; i++) {
      await f.service.create(recipe(`specialquartz ${i}`, 'specialquartz', 'other'))
      await f.service.create({ ...solid(), name: `specialquartz ${i}`, summary: 'specialquartz' })
    }
    const archived = await f.service.create(recipe('specialquartz archived', 'specialquartz')); await f.service.archive(archived.id)
    assert.deepEqual(f.service.search('w', 'specialquartz', 1).map(c => c.id), [eligible.id])
    await f.service.melt(eligible.id, 'Needs review')
    assert.equal(f.service.search('w', 'specialquartz')[0].status, 'melted')
    await f.service.archive(eligible.id)
    assert.deepEqual(f.service.search('w', 'specialquartz'), [])
    await f.service.restore(eligible.id)
    assert.equal(f.service.search('w', 'specialquartz')[0].status, 'melted')
    await f.service.revise(eligible.id, { name: 'New zircon recipe', summary: 'zircon' })
    assert.deepEqual(f.service.search('w', 'specialquartz'), [])
    assert.deepEqual(f.service.search('w', 'zircon').map(c => [c.id, c.version, c.status]), [[eligible.id, 2, 'active']])
    await f.restart()
    assert.deepEqual(f.service.search('w', 'zircon').map(c => [c.id, c.version]), [[eligible.id, 2]])
    assert.deepEqual(f.service.search('w', 'specialquartz'), [])
    assert.equal(f.service.search('other', 'specialquartz').length, 5)
    assert.throws(() => f.service.search('missing', 'zircon'), /workspace/i)
  } finally { await f.close() }
})

test('existing database metadata is backfilled and summaries are UTF-8 bounded without loading artifacts', async () => {
  const f = await setup(seedLegacy)
  try {
    const result = f.service.search('w', '中文检索')[0]
    assert.equal(result.id, 'legacy-recipe'); assert.equal(result.version, 7)
    assert.deepEqual(Object.keys(result).sort(), ['id', 'kind', 'name', 'status', 'summary', 'version'])
    assert.ok(Buffer.byteLength(result.name) <= 120); assert.ok(Buffer.byteLength(result.summary) <= 320)
    assert.equal(result.name.includes('\uFFFD'), false)
    assert.equal(result.summary.includes('\uFFFD'), false)
    assert.deepEqual(f.service.search('w', 'unsearchableinstruction'), [])
    await f.restart()
    assert.deepEqual(f.service.search('w', '中文检索'), [result])
  } finally { await f.close() }
})

test('permanently withdrawn source dependencies are excluded before search and catalog limits', async () => {
  const f = await setup()
  try {
    const valid = await f.service.create(recipe('Eligible sourcequartz', 'sourcequartz'))
    await f.service.melt(valid.id, 'Ordinary review keeps the method discoverable')
    const parent = await f.service.create({ ...recipe('sourcequartz parent', 'sourcequartz'), sourceIds: ['withdrawn-source'] })
    const child = await f.service.create({ ...recipe('sourcequartz child', 'sourcequartz'), parentId: parent.id })
    for (let i = 0; i < 21; i++) await f.service.create({ ...recipe(`sourcequartz sourcequartz ${i}`, 'sourcequartz sourcequartz'), sourceIds: ['withdrawn-source'] })
    f.service.invalidateSources('w', ['withdrawn-source'], 'Source permission withdrawn')
    assert.deepEqual(f.service.search('w', 'sourcequartz', 1).map(item => item.id), [valid.id])
    assert.deepEqual(f.service.catalog('w').map(item => item.id), [valid.id])
    assert.equal(f.service.search('w', 'sourcequartz')[0].status, 'melted')
    await assert.rejects(f.service.call('capabilities_read', { id: child.id }, manual), /source|withdraw/i)
    await assert.rejects(f.service.create({ ...solid(), parentId: child.id }), /source|withdraw/i)
    await f.restart()
    assert.deepEqual(f.service.search('w', 'sourcequartz', 1).map(item => item.id), [valid.id])
  } finally { await f.close() }
})

test('search limits result count and serialized bytes even for metadata with escaped control characters', async () => {
  const f = await setup()
  try {
    for (let i = 0; i < 10; i++) await f.service.create(recipe(`Budget item ${i}`, 'ordinary summary'))
    assert.equal(f.service.search('w', 'budget').length, 5)
    assert.equal(f.service.search('w', 'budget', 8).length, 8)
    for (let i = 0; i < 10; i++) await f.service.create(recipe(`Escapebudget item ${i}`, '\u0001'.repeat(490)))
    const results = f.service.search('w', 'escapebudget', 8)
    assert.ok(results.length > 0 && results.length <= 8)
    assert.ok(Buffer.byteLength(JSON.stringify(results)) <= 8192)
    for (const c of results) { assert.ok(Buffer.byteLength(c.name) <= 120); assert.ok(Buffer.byteLength(c.summary) <= 320) }
  } finally { await f.close() }
})

test('search is read-only while public search and read record exactly the capabilities actually offered', async () => {
  const f = await setup()
  try {
    const first = await f.service.create(recipe('Offerneedle alpha', 'Offerneedle'))
    const second = await f.service.create(recipe('Offerneedle beta', 'Offerneedle'))
    const context = f.start(), before = f.service.trace(context.turnId)
    const found = f.service.search('w', 'offerneedle', 1)
    assert.deepEqual(f.service.trace(context.turnId), before)
    await assert.rejects(f.service.call('capability_invoke', { operation: 'bypass', id: found[0].id, version: 1, reason: 'Unneeded' }, context), /offered|read/i)
    const returned = await f.service.call('capability_search', { query: 'offerneedle', limit: 1 }, context) as unknown as CapabilitySummary[]
    assert.deepEqual(returned, found)
    const hidden = [first, second].find(c => c.id !== returned[0].id)!
    assert.deepEqual(f.service.trace(context.turnId).offeredCapabilityIds, [returned[0].id])
    await assert.rejects(f.service.call('capability_invoke', { operation: 'bypass', id: hidden.id, version: 1, reason: 'Not returned' }, context), /offered|read/i)
    assert.deepEqual(await f.service.call('capability_invoke', { operation: 'bypass', id: returned[0].id, version: 1, reason: 'Not needed' }, context), { recorded: true })
    await f.service.call('capability_invoke', { operation: 'read', id: hidden.id }, context)
    assert.deepEqual(f.service.trace(context.turnId).offeredCapabilityIds, [returned[0].id, hidden.id])
    await f.service.call('capability_search', { query: 'offerneedle', limit: 1 }, context)
    assert.deepEqual(await f.service.call('capability_search', { query: 'absentcosmos' }, context), [])
    assert.deepEqual(f.service.trace(context.turnId).offeredCapabilityIds, [returned[0].id, hidden.id])
    await f.service.call('capability_invoke', { operation: 'bypass', id: hidden.id, version: 1, reason: 'Read but unnecessary' }, context)
    assert.deepEqual(f.service.get(hidden.id).health[0].bypasses, { count: 1, total: 1, rate: 1 })
  } finally { await f.close() }
})

test('public search validates character and limit bounds and treats injection-like queries as text', async () => {
  const f = await setup()
  try {
    const c = await f.service.create(recipe('安全 CSV', 'A safe metadata entry'))
    const invalid = [{}, { query: '' }, { query: '   ' }, { query: 2 }, { query: '字'.repeat(513) }, { query: 'CSV', limit: 0 }, { query: 'CSV', limit: 9 }, { query: 'CSV', limit: 1.5 }, { query: 'CSV', limit: '1' }, { query: 'CSV', extra: true }]
    for (const args of invalid) await assert.rejects(f.service.call('capability_search', args, manual), /query|limit|unknown/i)
    assert.deepEqual(await f.service.call('capability_search', { query: '字'.repeat(512) }, manual), [])
    assert.deepEqual(await f.service.call('capability_search', { query: "unmatched'; DROP TABLE capabilities; --" }, manual), [])
    assert.deepEqual(f.service.search('w', '安全').map(result => result.id), [c.id])
  } finally { await f.close() }
})

test('meta invocation preserves reads, real sandbox execution, idempotency, trust, scope, and cancellation', async () => {
  const f = await setup()
  try {
    const c = await f.service.create(solid())
    const run = { operation: 'run', id: c.id, version: 1, input: { n: 3 }, requestId: 'meta-run' }
    await assert.rejects(f.service.call('capability_invoke', run, manual), /active|validated/i)
    await f.service.validate(c.id); await f.service.promote(c.id)
    const read = await f.service.call('capability_invoke', { operation: 'read', id: c.id }, manual) as Record<string, unknown>
    assert.equal(read.source, solid().source); assert.equal(read.version, 1)
    const receipt = await f.service.call('capability_invoke', run, manual) as unknown as ToolInvocation
    assert.equal(receipt.output, 6); assert.equal(receipt.status, 'completed')
    assert.deepEqual(await f.service.call('capability_invoke', run, manual), receipt)
    await assert.rejects(f.service.call('capability_invoke', { ...run, input: { n: 4 } }, manual), /bound|different/i)
    await assert.rejects(f.service.call('capability_invoke', { ...run, requestId: 'wrong-scope' }, { ...manual, workspaceId: 'other' }), /workspace/i)
    await assert.rejects(f.service.call('capability_invoke', { ...run, input: { n: 'wrong' }, requestId: 'bad-schema' }, manual), /number/i)
    const controller = new AbortController(); controller.abort()
    await assert.rejects(f.service.call('capability_invoke', { ...run, requestId: 'cancelled' }, manual, controller.signal), /cancel/i)
    const scratch = await f.service.call('capability_invoke', { operation: 'scratch', source: 'function run(input) { return input.n + 1 }', input: { n: 9 } }, manual) as Record<string, unknown>
    assert.equal(scratch.output, 10)
    assert.equal(f.service.get(c.id).invocations.length, 1)
    await f.service.melt(c.id, 'Review required')
    await assert.rejects(f.service.call('capability_invoke', { ...run, requestId: 'melted' }, manual), /active/i)
    assert.equal((await f.service.call('capabilities_read', { id: c.id }, manual) as Record<string, unknown>).version, 1)
  } finally { await f.close() }
})

test('meta invocation rejects unexpected fields and requires a positive integer version for run and bypass', async () => {
  const f = await setup()
  try {
    const c = await f.service.create(recipe('Strict recipe'))
    const invalid = [{}, { operation: 'unknown' }, { operation: 'read', id: c.id, version: 1 }, { operation: 'scratch', source: 'function run() { return 1 }', input: {}, id: c.id }, { operation: 'run', id: c.id, input: {}, requestId: 'missing' }, { operation: 'bypass', id: c.id, reason: 'Missing version' }, { operation: 'run', id: c.id, version: 1, input: {}, requestId: 'extra', reason: 'Unexpected' }, { operation: 'bypass', id: c.id, version: 1, reason: 'Unexpected', input: {} }]
    for (const args of invalid) await assert.rejects(f.service.call('capability_invoke', args, manual), /operation|unknown|version/i)
    for (const version of [0, -1, 1.5, '1', null, Number.MAX_SAFE_INTEGER + 1]) for (const operation of ['run', 'bypass']) {
      const args = operation === 'run' ? { operation, id: c.id, version, input: {}, requestId: 'invalid-version' } : { operation, id: c.id, version, reason: 'Invalid version' }
      await assert.rejects(f.service.call('capability_invoke', args, manual), /version/i)
    }
  } finally { await f.close() }
})

test('meta scratch rejects an explicit null schema while preserving the legacy optional-schema behavior', async () => {
  const f = await setup()
  try {
    const args = { source: 'function run(input) { return input }', input: {}, inputSchema: null }
    await assert.rejects(f.service.call('capability_invoke', { operation: 'scratch', ...args }, manual), /schema/i)
    assert.deepEqual((await f.service.call('capabilities_scratch', args, manual) as Record<string, unknown>).output, {})
  } finally { await f.close() }
})

test('a searched version cannot execute a newer validated implementation, including while revision is queued', async () => {
  const f = await setup()
  try {
    const c = await f.service.create(solid()); await f.service.validate(c.id); await f.service.promote(c.id)
    const offered = f.service.search('w', 'numeric')[0]
    const revision = f.service.revise(c.id, { source: 'function run(input) { return input.n * 3 }', tests: [{ name: 'Two', input: { n: 2 }, expected: 6 }] })
    const validation = f.service.validate(c.id), promotion = f.service.promote(c.id)
    const stale = assert.rejects(f.service.call('capability_invoke', { operation: 'run', id: c.id, version: offered.version, input: { n: 4 }, requestId: 'queued-stale' }, manual), /version/i)
    await Promise.all([revision, validation, promotion, stale])
    assert.equal(f.service.get(c.id).version, 2); assert.equal(f.service.get(c.id).status, 'active')
    assert.equal(f.service.get(c.id).invocations.length, 0)
    await assert.rejects(f.service.call('capability_invoke', { operation: 'run', id: c.id, version: 1, input: { n: 4 }, requestId: 'settled-stale' }, manual), /version/i)
    const current = await f.service.call('capability_invoke', { operation: 'run', id: c.id, version: 2, input: { n: 4 }, requestId: 'current' }, manual) as unknown as ToolInvocation
    assert.equal(current.output, 12); assert.equal(current.version, 2)
  } finally { await f.close() }
})

test('bypass version validation is serialized with revisions and an old offer cannot authorize a new version', async () => {
  const f = await setup()
  try {
    const c = await f.service.create(recipe('Bypassneedle'))
    const context = f.start()
    await f.service.call('capability_search', { query: 'bypassneedle' }, context)
    const revision = f.service.revise(c.id, { summary: 'A new version' })
    const stale = assert.rejects(f.service.call('capability_invoke', { operation: 'bypass', id: c.id, version: 1, reason: 'Saw old version' }, context), /version/i)
    await Promise.all([revision, stale])
    assert.deepEqual(f.service.get(c.id).health, [])
    await assert.rejects(f.service.call('capability_invoke', { operation: 'bypass', id: c.id, version: 2, reason: 'Not yet offered' }, context), /offered|read/i)
    await f.service.call('capability_invoke', { operation: 'read', id: c.id }, context)
    assert.deepEqual(await f.service.call('capability_invoke', { operation: 'bypass', id: c.id, version: 2, reason: 'Current version reviewed' }, context), { recorded: true })
    assert.deepEqual(f.service.get(c.id).health[0].bypasses, { count: 1, total: 1, rate: 1 })
  } finally { await f.close() }
})
