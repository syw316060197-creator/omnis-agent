import test from 'node:test'
import assert from 'node:assert/strict'
import { rankMemories, recallMemoryContext } from '../src/server/memory-search.js'
import type { Memory } from '../src/shared/types.js'
import type { LayeredMemory } from '../src/shared/memory-layers.js'

function memory(id: string, title: string, content: string, createdAt = '2026-01-01T00:00:00.000Z', workspaceId = 'w'): Memory {
  return { id, workspaceId, sessionId: `session-${id}`, title, content, sourceMessageId: null, createdAt }
}

test('Chinese n-grams and Latin identifier words rank matching memories above unrelated notes', () => {
  const rows = [
    memory('recent', '浏览器预览', '修复 iframe 预览刷新。', '2026-06-01T00:00:00.000Z'),
    memory('weak', 'CSV 导出', '将表格数据写入 CSV 文件。', '2026-05-01T00:00:00.000Z'),
    memory('match', 'CSV 数据去重', '导出前先按业务主键去重，避免重复记录。', '2025-01-01T00:00:00.000Z'),
    memory('identifier', '导入流程', 'backfillWorkspaceToken 必须在恢复租约后调用。', '2024-01-01T00:00:00.000Z'),
  ]

  assert.deepEqual(rankMemories(rows, '请处理 CSV 数据去重', 8).map(row => row.id), ['match', 'weak'])
  assert.deepEqual(rankMemories(rows, 'workspace token', 10).map(row => row.id), ['identifier'])
})

test('ranked results omit non-matches, break equal scores deterministically, and honor the result bound', () => {
  const rows = [
    memory('newer', 'Quartz cache', 'Keep the quartz cache local.', '2026-02-01T00:00:00.000Z'),
    memory('alpha', 'Quartz cache', 'Keep the quartz cache local.', '2026-01-01T00:00:00.000Z'),
    memory('older-id', 'Quartz cache', 'Keep the quartz cache local.', '2026-01-01T00:00:00.000Z'),
    memory('unrelated', 'Image resize', 'Crop uploaded screenshots.'),
  ]

  assert.deepEqual(rankMemories(rows, 'quartz cache', 2).map(row => row.id), ['newer', 'alpha'])
  assert.deepEqual(rankMemories(rows, 'absentcomet', 5), [])
  assert.deepEqual(rankMemories(rows, 'quartz cache', 0), [])
})

test('whole mixed-case identifiers remain searchable alongside their component words', () => {
  const rows = [
    memory('sqlite', 'SQLite transactions', 'SQLite transactions'),
    memory('token', 'Lease repair', 'backfillWorkspaceToken completes the migration.'),
  ]
  assert.deepEqual(rankMemories(rows, 'sqlite', 50).map(row => row.id), ['sqlite'])
  assert.deepEqual(rankMemories(rows, 'backfillworkspacetoken', 50).map(row => row.id), ['token'])
  assert.deepEqual(rankMemories(rows, 'workspace token', 50).map(row => row.id), ['token'])
})

test('bounded indexing retains newest memories even when they arrive after a large older input', () => {
  const rows = Array.from({ length: 20001 }, (_, index) => memory(`old-${index}`, 'Old entry', 'Unrelated history.', '2020-01-01T00:00:00.000Z'))
  rows.splice(10000, 0, memory('newest', 'Recently recorded nova', 'Nova deployment uses one service.', '2026-12-01T00:00:00.000Z'))
  assert.deepEqual(rankMemories(rows, 'nova', 50).map(row => row.id), ['newest'])
})

test('memory context places relevance first then fills from recent order within 12000 characters', () => {
  const rows = [
    memory('recent', 'Recent note', 'Current project status.', '2026-06-01T00:00:00.000Z'),
    memory('match', 'SQLite migration', 'Use a transaction for the SQLite migration.', '2024-01-01T00:00:00.000Z'),
    memory('middle', 'Middle note', 'Earlier project detail.', '2025-06-01T00:00:00.000Z'),
    memory('match-2', 'SQLite rollback', 'Rollback the SQLite migration when schema validation fails.', '2023-01-01T00:00:00.000Z'),
  ]

  const context = recallMemoryContext(rows, 'SQLite migration')
  assert.ok(context.indexOf('SQLite migration:') < context.indexOf('Recent note:'))
  assert.ok(context.indexOf('SQLite rollback:') < context.indexOf('Recent note:'))
  assert.ok(context.indexOf('Recent note:') < context.indexOf('Middle note:'))

  const largeRows = Array.from({ length: 4 }, (_, index) => memory(`large-${index}`, `Note ${index}`, 'x'.repeat(5000)))
  const bounded = recallMemoryContext(largeRows, 'nohit', { now: '2026-01-01T00:00:00.000Z' })
  assert.ok(bounded.length <= 12000)
  assert.ok(bounded.startsWith('Note 0:'))
})

test('memory context keeps the recent order when a query has no match', () => {
  const rows = [memory('older', 'Older', 'Second.', '2025-01-01T00:00:00.000Z'), memory('newest', 'Newest', 'First.', '2026-01-01T00:00:00.000Z')]
  const expected = 'Newest: First.\n\n[stale memory: verify before use]\nOlder: Second.\n\n'
  assert.equal(recallMemoryContext(rows, 'missing phrase', { now: '2026-01-01T00:00:00.000Z' }), expected)
  assert.equal(recallMemoryContext(rows, '', { now: '2026-01-01T00:00:00.000Z' }), expected)
})

test('source-aware recall includes pinned constraints before relevance and excludes other projects', () => {
  const constraint: LayeredMemory = { ...memory('constraint', 'Data boundary', 'Keep all source files local.', '2020-01-01T00:00:00.000Z'), curation: { layer: 'constraint', priority: 3, pinned: true } }
  const relevant = memory('match', 'Importer repair', 'Repair the importer and add a regression test.')
  const foreign = memory('foreign', 'Importer credentials', 'Foreign project secret.', undefined, 'other-project')
  const context = recallMemoryContext([relevant, foreign, constraint], 'repair importer', { workspaceId: 'w', includeSources: true })
  assert.ok(context.indexOf('Keep all source files local') < context.indexOf('Repair the importer'))
  assert.match(context, /constraint/)
  assert.match(context, /session-constraint/)
  assert.equal(context.includes('Foreign project secret'), false)
  assert.deepEqual(rankMemories([relevant, foreign], 'importer', 10, { workspaceId: 'w' }).map(item => item.id), ['match'])
  assert.deepEqual(rankMemories([relevant, foreign], 'importer', 10), [], 'mixed project input must fail closed without a scope')
})

test('layered facts are searchable and edited generated facts cannot override the manual correction', () => {
  const row: LayeredMemory = { ...memory('layered', 'Session summary', 'A summary.'), structured: { summary: 'A summary.', decisions: [], constraints: ['Never upload isotope project files.'], failures: [], tasks: [], pitfalls: [], tools: [], changedFiles: [] } }
  assert.deepEqual(rankMemories([row], 'isotope', 10).map(item => item.id), ['layered'])
  row.autoGenerated = true; row.updatedAt = '2026-12-01T00:00:00.000Z'; row.content = 'Manual correction without old claims.'
  assert.deepEqual(rankMemories([row], 'isotope', 10), [])
})

test('English concepts recall Chinese preference memories without a remote model', () => {
  const rows: LayeredMemory[] = [
    { ...memory('preference', '个人偏好', '默认使用浅色界面，尽量保留来源链接。'), curation: { layer: 'note', priority: 0, pinned: false, scope: 'personal' } },
    memory('unrelated', '天气', '今天有雨。'),
  ]
  assert.deepEqual(rankMemories(rows, 'personal preferences and citations', 10, { workspaceId: 'w', includePersonalMemoryIds: ['preference'] }).map(row => row.id), ['preference'])
})

test('recall excludes expired or task-excluded memories and labels stale content', () => {
  const current: LayeredMemory = { ...memory('current', 'SQLite migration', 'Use a transaction for schema changes.', '2026-12-01T00:00:00.000Z'), curation: { layer: 'decision', priority: 0, pinned: false } }
  const stale: LayeredMemory = { ...memory('stale', 'SQLite rollback', 'Keep rollback files beside the database.', '2025-01-01T00:00:00.000Z'), curation: { layer: 'decision', priority: 0, pinned: false } }
  const expired: LayeredMemory = { ...memory('expired', 'SQLite backup', 'Keep a second backup.', '2026-01-01T00:00:00.000Z'), curation: { layer: 'decision', priority: 0, pinned: false, expiresAt: '2026-12-13T00:00:00.000Z' } }
  const excluded: LayeredMemory = { ...memory('excluded', 'SQLite credentials', 'Never reuse the old credentials.'), curation: { layer: 'constraint', priority: 0, pinned: false, excludedFromRecall: true } }

  const context = recallMemoryContext([current, stale, expired, excluded], 'SQLite', { workspaceId: 'w', includeSources: true, now: '2026-12-14T00:00:00.000Z' })
  assert.match(context, /stale.*verify|verify.*stale/i)
  assert.equal(context.includes('Keep a second backup'), false)
  assert.equal(context.includes('Never reuse the old credentials'), false)
  assert.match(recallMemoryContext([stale], 'SQLite', { workspaceId: 'w', now: '2026-12-14T00:00:00.000Z' }), /stale.*verify|verify.*stale/i)
  assert.match(recallMemoryContext([memory('plain-stale', 'SQLite old note', 'Use the older migration path.', '2025-01-01T00:00:00.000Z')], 'SQLite', { workspaceId: 'w', now: '2026-12-14T00:00:00.000Z' }), /stale.*verify|verify.*stale/i)
})

test('task recall applies selected personal memories, exclusions and corrected text with provenance', () => {
  const project: LayeredMemory = { ...memory('project', 'Light UI', 'Use a dark theme.'), curation: { layer: 'preference', priority: 0, pinned: false } }
  const personal: LayeredMemory = { ...memory('personal', 'Display preference', 'Use dark mode.', '2026-01-01T00:00:00.000Z', 'home'), curation: { layer: 'preference', priority: 0, pinned: false, scope: 'personal' } }
  const context = recallMemoryContext([project, personal], 'light theme', {
    workspaceId: 'w', includeSources: true, includePersonalMemoryIds: ['personal'], excludeMemoryIds: ['project'],
    corrections: { personal: 'For this task, use a light theme.' }, now: '2026-12-14T00:00:00.000Z',
  })
  assert.match(context, /For this task, use a light theme/)
  assert.doesNotMatch(context, /Use dark mode/)
  assert.match(context, /memory personal/)
  assert.match(context, /personal/)
  assert.equal(context.includes('Use a dark theme'), false)
})
