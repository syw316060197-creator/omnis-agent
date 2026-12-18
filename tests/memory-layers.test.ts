import test from 'node:test'
import assert from 'node:assert/strict'
import { deriveSkillCandidates, memoryLayerEntries, type LayeredMemory } from '../src/shared/memory-layers.js'

function memory(id: string, workspaceId = 'workspace-a'): LayeredMemory {
  return {
    id,
    workspaceId,
    sessionId: `session-${id}`,
    title: `Memory ${id}`,
    content: `Summary for ${id}`,
    sourceMessageId: null,
    createdAt: '2026-12-01T00:00:00.000Z',
  }
}

test('layer extraction preserves source sessions and separates decision, constraint, failure and task facts', () => {
  const row = memory('one')
  row.structured = {
    summary: 'A durable project summary.',
    decisions: ['Use SQLite for local state.'],
    constraints: ['Never send project files to a remote provider.'],
    failures: ['The old importer dropped UTF-8 filenames.'],
    tasks: ['Add a regression test for the importer.'],
    pitfalls: [],
    tools: [],
    changedFiles: [],
  }
  const entries = memoryLayerEntries([row], 'workspace-a')
  assert.deepEqual(entries.map(item => item.layer), ['decision', 'constraint', 'failure', 'task'])
  assert.ok(entries.every(item => item.memoryId === 'one' && item.sessionId === 'session-one'))
  assert.equal(memoryLayerEntries([row], 'workspace-b').length, 0)
})

test('candidate derivation groups repeated facts within a workspace and requires explicit review', () => {
  const first = memory('one')
  const second = memory('two')
  for (const item of [first, second]) {
    item.structured = {
      summary: 'Keep the importer deterministic.',
      decisions: ['Use a deterministic importer before enabling automation.'],
      constraints: [], failures: [], tasks: [], pitfalls: [], tools: [], changedFiles: [],
    }
  }
  const foreign = memory('foreign', 'workspace-b')
  foreign.structured = { summary: '', decisions: ['Use a deterministic importer before enabling automation.'], constraints: [], failures: [], tasks: [], pitfalls: [], tools: [], changedFiles: [] }
  const candidates = deriveSkillCandidates([first, second, foreign], { workspaceId: 'workspace-a', minEvidence: 2 })
  assert.equal(candidates.length, 1)
  assert.equal(candidates[0]!.reviewState, 'pending')
  assert.deepEqual(candidates[0]!.memoryIds, ['one', 'two'])
  assert.equal(candidates[0]!.sourceSessions.length, 2)
  assert.equal(candidates[0]!.requiresReview, true)
})

test('candidate derivation ignores short or one-off failure notes and bounds output', () => {
  const row = memory('one')
  row.structured = { summary: '', decisions: [], constraints: [], failures: ['x'], tasks: [], pitfalls: [], tools: [], changedFiles: [] }
  assert.deepEqual(deriveSkillCandidates([row], { workspaceId: 'workspace-a', minEvidence: 1 }), [])
})

test('candidate derivation keeps complete long source facts within the recipe size limit', () => {
  const source = 'Use idempotent writes for local project documents. ' + 'Long source detail must remain available during review. '.repeat(100)
  const first = memory('one'), second = memory('two')
  for (const row of [first, second]) {
    row.content = source
    row.curation = { layer: 'decision', priority: 0, pinned: false }
  }
  const candidates = deriveSkillCandidates([first, second], { workspaceId: 'workspace-a', minEvidence: 2 })
  assert.equal(candidates.length, 1)
  assert.equal(candidates[0]!.sources.length, 2)
  assert.ok(candidates[0]!.sources.every(item => item.text === source))
  assert.ok(candidates[0]!.skillMarkdown.includes(source))
  assert.ok(candidates[0]!.skillMarkdown.length <= 16_384)
})
