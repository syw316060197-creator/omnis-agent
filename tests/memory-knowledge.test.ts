import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Repository } from '../src/server/repository.js'
import { MemoryKnowledge } from '../src/server/memory-knowledge.js'

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-memory-knowledge-'))
  const repository = new Repository(join(dir, 'state.sqlite'))
  const workspace = repository.createWorkspace('Fixture', dir, false)
  const first = repository.createSession(workspace.id, 'First', 'openai')
  const second = repository.createSession(workspace.id, 'Second', 'openai')
  const foreignWorkspace = repository.createWorkspace('Other', join(dir, 'other'), false)
  const foreign = repository.createSession(foreignWorkspace.id, 'Foreign', 'openai')
  const fact = 'Use idempotent writes for local project documents.'
  const a = repository.createMemory(first.id, 'First fact', fact, null)
  const b = repository.createMemory(second.id, 'Second fact', fact, null)
  const c = repository.createMemory(foreign.id, 'Foreign fact', fact, null)
  const created: unknown[] = []
  const service = new MemoryKnowledge({ repository, createRecipe: async draft => { created.push(draft); return { id: `cap-${created.length}` } } })
  for (const item of [a, b, c]) service.curate(item.id, { workspaceId: item.workspaceId, layer: 'decision' })
  return { dir, repository, workspace, first, second, foreignWorkspace, a, b, c, service, created, async close() { repository.close(); await rm(dir, { recursive: true, force: true }) } }
}

test('curation persists priority and pinning without changing source metadata and remains workspace-scoped', async () => {
  const f = await fixture()
  try {
    const saved = f.service.curate(f.a.id, { workspaceId: f.workspace.id, priority: 3, pinned: true, layer: 'constraint' })
    assert.equal(saved.curation?.priority, 3)
    assert.equal(saved.curation?.pinned, true)
    assert.equal(saved.sourceMessageId, f.a.sourceMessageId)
    const reopenedRepository = new Repository(join(f.dir, 'state.sqlite'))
    try {
      const reopened = new MemoryKnowledge({ repository: reopenedRepository, createRecipe: async () => ({ id: 'unused' }) })
      assert.equal(reopened.memories(f.workspace.id).find(row => row.id === f.a.id)?.curation?.pinned, true)
    } finally { reopenedRepository.close() }
    assert.throws(() => f.service.curate(f.c.id, { workspaceId: f.workspace.id, priority: 1 }), /workspace/i)
    assert.throws(() => f.service.curate(f.a.id, { workspaceId: f.workspace.id, priority: 99 }), /priority/i)
  } finally { await f.close() }
})

test('only repeated same-project evidence creates a candidate; creation requires explicit review and is idempotent', async () => {
  const f = await fixture()
  try {
    const candidates = f.service.discover(f.workspace.id).candidates
    assert.equal(candidates.length, 1)
    const candidate = candidates[0]!
    assert.equal(candidate.reviewState, 'pending')
    assert.deepEqual(candidate.sourceSessions.sort(), [f.first.id, f.second.id].sort())
    assert.equal(f.service.overview(f.foreignWorkspace.id).candidates.length, 0)
    await assert.rejects(f.service.review(candidate.id, { workspaceId: f.workspace.id, verdict: 'accepted', approved: false, sourceFingerprint: candidate.sourceFingerprint! }), /approval/i)
    assert.equal(f.created.length, 0)
    const reviewed = await f.service.review(candidate.id, { workspaceId: f.workspace.id, verdict: 'accepted', approved: true, sourceFingerprint: candidate.sourceFingerprint! })
    assert.equal(reviewed.reviewState, 'accepted')
    assert.equal(reviewed.capabilityId, 'cap-1')
    assert.equal(f.created.length, 1)
    const savedDraft = f.created[0] as { name: string; summary: string; skillMarkdown: string }
    assert.equal(savedDraft.name, candidate.name)
    assert.equal(savedDraft.summary, candidate.summary)
    assert.equal(savedDraft.skillMarkdown, candidate.skillMarkdown)
    const duplicate = await f.service.review(candidate.id, { workspaceId: f.workspace.id, verdict: 'accepted', approved: true, sourceFingerprint: candidate.sourceFingerprint! })
    assert.equal(duplicate.capabilityId, 'cap-1')
    assert.equal(f.created.length, 1)
  } finally { await f.close() }
})

test('long source facts remain complete in a persisted candidate and in the exact recipe sent for review', async () => {
  const f = await fixture()
  const persistedDrafts: { name: string; summary: string; skillMarkdown: string }[] = []
  try {
    const source = 'Use idempotent writes for local project documents. ' + 'Long source detail must remain available during review. '.repeat(100)
    f.repository.updateMemory(f.a.id, { content: source })
    f.repository.updateMemory(f.b.id, { content: source })
    const discovered = f.service.discover(f.workspace.id).candidates
    assert.equal(discovered.length, 1)
    const original = discovered[0]!
    assert.match(original.skillMarkdown, /## 来源记忆/)
    assert.ok(original.skillMarkdown.includes(`memory ${f.a.id}`))
    assert.ok(original.skillMarkdown.includes(`memory ${f.b.id}`))
    const reopenedRepository = new Repository(join(f.dir, 'state.sqlite'))
    try {
      const reopened = new MemoryKnowledge({ repository: reopenedRepository, createRecipe: async draft => { persistedDrafts.push(draft); return { id: 'cap-long' } } })
      const candidate = reopened.overview(f.workspace.id).candidates[0]!
      assert.ok(candidate.sources.every(item => item.text === source))
      assert.ok(candidate.skillMarkdown.includes(source))
      await reopened.review(candidate.id, { workspaceId: f.workspace.id, verdict: 'accepted', approved: true, sourceFingerprint: candidate.sourceFingerprint! })
      assert.equal(persistedDrafts[0]!.name, candidate.name)
      assert.equal(persistedDrafts[0]!.summary, candidate.summary)
      assert.equal(persistedDrafts[0]!.skillMarkdown, candidate.skillMarkdown)
    } finally { reopenedRepository.close() }
  } finally { await f.close() }
})

test('a legacy candidate at the 16384-byte recipe boundary is saved exactly, without clipping or extra text', async () => {
  const f = await fixture()
  try {
    const initial = f.service.discover(f.workspace.id).candidates[0]!
    const exactMarkdown = '中'.repeat(5_461) + 'a'
    assert.equal(Buffer.byteLength(exactMarkdown, 'utf8'), 16_384)
    const legacy = { ...initial, name: 'n'.repeat(100), summary: 's'.repeat(500), skillMarkdown: exactMarkdown }
    f.repository.setSetting('memoryKnowledge.v1', { workspaces: [{
      workspaceId: f.workspace.id,
      curation: [f.a, f.b].map(memory => ({ memoryId: memory.id, value: { layer: 'decision', priority: 0, pinned: false } })),
      candidates: [legacy],
    }] })
    const service = new MemoryKnowledge({ repository: f.repository, createRecipe: async draft => { f.created.push(draft); return { id: 'cap-boundary' } } })
    const candidate = service.overview(f.workspace.id).candidates[0]!
    assert.equal(Buffer.byteLength(candidate.skillMarkdown, 'utf8'), 16_384)
    await service.review(candidate.id, { workspaceId: f.workspace.id, verdict: 'accepted', approved: true, sourceFingerprint: candidate.sourceFingerprint! })
    const saved = f.created[0] as { name: string; summary: string; skillMarkdown: string }
    assert.equal(saved.name, candidate.name)
    assert.equal(saved.summary, candidate.summary)
    assert.equal(saved.skillMarkdown, candidate.skillMarkdown)
  } finally { await f.close() }
})

test('an oversized persisted recipe is rejected before creation and remains pending', async () => {
  const f = await fixture()
  try {
    const initial = f.service.discover(f.workspace.id).candidates[0]!
    const invalidCandidates = [
      { ...initial, name: 'n'.repeat(101) },
      { ...initial, summary: 's'.repeat(501) },
      { ...initial, skillMarkdown: '中'.repeat(5_462) },
    ]
    for (const invalidCandidate of invalidCandidates) {
      f.repository.setSetting('memoryKnowledge.v1', { workspaces: [{
        workspaceId: f.workspace.id,
        curation: [f.a, f.b].map(memory => ({ memoryId: memory.id, value: { layer: 'decision', priority: 0, pinned: false } })),
        candidates: [invalidCandidate],
      }] })
      const service = new MemoryKnowledge({ repository: f.repository, createRecipe: async draft => { f.created.push(draft); return { id: 'should-not-exist' } } })
      const candidate = service.overview(f.workspace.id).candidates[0]!
      await assert.rejects(service.review(candidate.id, { workspaceId: f.workspace.id, verdict: 'accepted', approved: true, sourceFingerprint: candidate.sourceFingerprint! }), /bytes|limit/i)
      assert.equal(service.overview(f.workspace.id).candidates[0]?.reviewState, 'pending')
      assert.equal(service.overview(f.workspace.id).candidates[0]?.creationStatus, undefined)
    }
    assert.equal(f.created.length, 0)
  } finally { await f.close() }
})

test('review rejects stale source snapshots and never creates a recipe after evidence changes', async () => {
  const f = await fixture()
  try {
    const candidate = f.service.discover(f.workspace.id).candidates[0]!
    f.repository.updateMemory(f.a.id, { content: 'A corrected statement about local document writes.' })
    await assert.rejects(f.service.review(candidate.id, { workspaceId: f.workspace.id, verdict: 'accepted', approved: true, sourceFingerprint: candidate.sourceFingerprint! }), /changed|stale/i)
    assert.equal(f.created.length, 0)
  } finally { await f.close() }
})

test('a failed or interrupted creation is never silently replayed', async () => {
  const f = await fixture()
  try {
    const broken = new MemoryKnowledge({ repository: f.repository, createRecipe: async () => { throw new Error('ambiguous write failure') } })
    const candidate = broken.discover(f.workspace.id).candidates[0]!
    await assert.rejects(broken.review(candidate.id, { workspaceId: f.workspace.id, verdict: 'accepted', approved: true, sourceFingerprint: candidate.sourceFingerprint! }), /creation/i)
    await assert.rejects(broken.review(candidate.id, { workspaceId: f.workspace.id, verdict: 'accepted', approved: true, sourceFingerprint: candidate.sourceFingerprint! }), /interrupted|reconcile/i)
  } finally { await f.close() }
})

test('a concurrent review with a different source fingerprint cannot join an accepted creation', async () => {
  const f = await fixture()
  try {
    const candidate = f.service.discover(f.workspace.id).candidates[0]!
    let finish: ((value: { id: string }) => void) | undefined
    let calls = 0
    const service = new MemoryKnowledge({ repository: f.repository, createRecipe: async () => {
      calls++
      return new Promise(resolve => { finish = resolve })
    } })
    const current = service.overview(f.workspace.id).candidates[0]!
    const accepting = service.review(current.id, { workspaceId: f.workspace.id, verdict: 'accepted', approved: true, sourceFingerprint: current.sourceFingerprint! })
    assert.equal(calls, 1)
    const duplicate = service.review(current.id, { workspaceId: f.workspace.id, verdict: 'accepted', approved: true, sourceFingerprint: current.sourceFingerprint! })
    const changedEvidence = service.review(candidate.id, { workspaceId: f.workspace.id, verdict: 'accepted', approved: true, sourceFingerprint: 'b'.repeat(64) })
    finish!({ id: 'cap-concurrent' })
    const [firstReview, duplicateReview] = await Promise.all([accepting, duplicate])
    assert.equal(firstReview.capabilityId, 'cap-concurrent')
    assert.equal(duplicateReview.capabilityId, 'cap-concurrent')
    await assert.rejects(changedEvidence, /source|fingerprint|changed/i)
    assert.equal(calls, 1)
  } finally { await f.close() }
})

test('malformed persisted curation and candidate records are ignored safely', async () => {
  const f = await fixture()
  try {
    f.repository.setSetting('memoryKnowledge.v1', { workspaces: [{
      workspaceId: f.workspace.id,
      curation: [{ memoryId: f.a.id, value: { layer: 'decision', priority: 9, pinned: true } }],
      candidates: [{ id: 'broken-candidate', reviewState: 'pending' }],
    }] })
    const reopened = new MemoryKnowledge({ repository: f.repository, createRecipe: async () => ({ id: 'unused' }) })
    const overview = reopened.overview(f.workspace.id)
    assert.equal(overview.memories.find(memory => memory.id === f.a.id)?.curation, undefined)
    assert.deepEqual(overview.candidates, [])
  } finally { await f.close() }
})

test('pending recall choices bind to the next task and stay scoped to its source session', async () => {
  const f = await fixture()
  try {
    f.repository.updateMemory(f.a.id, { content: 'This project used the wrong dark theme preference.' })
    f.repository.updateMemory(f.b.id, { content: 'The old preference says use a dark theme.' })
    f.repository.updateMemory(f.c.id, { content: 'Always use accessible contrast and cite the source.' })
    f.service.curate(f.c.id, { workspaceId: f.foreignWorkspace.id, layer: 'preference', scope: 'personal' })
    f.service.setTaskRecall(f.workspace.id, f.first.id, f.a.id, { excluded: true })
    f.service.setTaskRecall(f.workspace.id, f.first.id, f.b.id, { correction: 'For this task, use a light theme.' })
    f.service.setTaskRecall(f.workspace.id, f.first.id, f.c.id, { includePersonal: true })

    const task = f.repository.enqueue(f.first.id, 'theme preference', 'openai', 'recall-task')
    f.service.claimTaskRecall(f.workspace.id, f.first.id, task.id)
    const context = f.service.context(f.workspace.id, 'theme preference', f.first.id, task.id)
    assert.equal(context.includes('wrong dark theme preference'), false)
    assert.equal(context.includes('old preference says use a dark theme'), false)
    assert.match(context, /For this task, use a light theme/)
    assert.match(context, /accessible contrast and cite the source/)
    assert.match(context, /scope personal/)
    assert.match(context, new RegExp(f.c.id))

    const otherSession = f.service.context(f.workspace.id, 'theme preference', f.second.id)
    assert.match(otherSession, /wrong dark theme preference/)
    assert.equal(otherSession.includes('accessible contrast and cite the source'), false)
  } finally { await f.close() }
})

test('personal search can browse recent preferences before a query is entered', async () => {
  const f = await fixture()
  try {
    f.repository.updateMemory(f.c.id, { title: 'Personal citation preference', content: 'Keep source links visible.' })
    f.service.curate(f.c.id, { workspaceId: f.foreignWorkspace.id, layer: 'preference', scope: 'personal' })
    assert.deepEqual(f.service.search(f.workspace.id, '', 10, 'personal').map(item => item.id), [f.c.id])
  } finally { await f.close() }
})
