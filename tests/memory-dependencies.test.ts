import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Repository } from '../src/server/repository.js'
import { MemoryKnowledge, type MemoryKnowledgeOptions } from '../src/server/memory-knowledge.js'
import { EvolutionService } from '../src/server/evolution/service.js'

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-memory-dependencies-'))
  let repository = new Repository(join(dir, 'state.sqlite'))
  const workspace = repository.createWorkspace('Fixture', dir, false)
  const first = repository.createSession(workspace.id, 'First', 'openai')
  const second = repository.createSession(workspace.id, 'Second', 'openai')
  const fact = 'Use idempotent writes for local project documents.'
  const a = repository.createMemory(first.id, 'First fact', fact, null)
  const b = repository.createMemory(second.id, 'Second fact', fact, null)
  const evolutionOptions = { dataDir: join(dir, 'evolution'), workspaceExists: (id: string) => id === workspace.id, resolveTurn: () => { throw new Error('No engine execution in this fixture') } }
  let workshop = await EvolutionService.open(evolutionOptions)
  const options = (createRecipe?: MemoryKnowledgeOptions['createRecipe']) => ({ repository, createRecipe: createRecipe ?? (draft => workshop.create(draft)), invalidateSources: (id: string, ids: string[], reason: string) => workshop.invalidateSources(id, ids, reason) }) satisfies MemoryKnowledgeOptions
  let knowledge = new MemoryKnowledge(options())
  for (const memory of [a, b]) knowledge.curate(memory.id, { workspaceId: workspace.id, layer: 'decision' })
  const approve = async () => { const candidate = knowledge.discover(workspace.id).candidates.find(item => item.reviewState === 'pending' && !item.stale)!; assert.ok(candidate, 'fresh evidence must offer a new review'); return knowledge.review(candidate.id, { workspaceId: workspace.id, verdict: 'accepted', approved: true, sourceFingerprint: candidate.sourceFingerprint! }) }
  return { dir, workspace, a, b, first, fact, options, approve, get knowledge() { return knowledge }, get repository() { return repository }, get workshop() { return workshop },
    replaceKnowledge(createRecipe: MemoryKnowledgeOptions['createRecipe']) { knowledge = new MemoryKnowledge(options(createRecipe)); return knowledge },
    async restart() { await workshop.close(); repository.close(); repository = new Repository(join(dir, 'state.sqlite')); workshop = await EvolutionService.open(evolutionOptions); knowledge = new MemoryKnowledge(options()) },
    async close() { await workshop.close(); repository.close(); await rm(dir, { recursive: true, force: true }) } }
}

test('approved memory recipes retain source identities and forgetting disables them across a database reopen', async () => {
  const f = await fixture()
  try {
    const accepted = await f.approve(), recipe = f.workshop.get(accepted.capabilityId!)
    assert.equal(recipe.sourceIds?.length, 2)
    assert.equal(new Set(recipe.sourceIds).size, 2)
    assert.ok(f.workshop.search(f.workspace.id, 'idempotent').some(item => item.id === recipe.id))
    const artifact = await readFile(recipe.sourcePath, 'utf8')
    f.knowledge.forget(f.a.id, { workspaceId: f.workspace.id })
    assert.equal(f.workshop.get(recipe.id).status, 'melted')
    assert.equal(f.workshop.search(f.workspace.id, 'idempotent').some(item => item.id === recipe.id), false, 'withdrawn evidence must make the dependent recipe ineligible for search')
    await f.restart()
    assert.equal(f.workshop.get(recipe.id).status, 'melted')
    assert.equal(f.workshop.search(f.workspace.id, 'idempotent').some(item => item.id === recipe.id), false, 'source ineligibility must survive reopening Evolution storage')
    assert.equal(f.knowledge.memories(f.workspace.id).find(item => item.id === f.a.id)?.lifecycle?.status, 'forgotten')
    assert.equal(await readFile(recipe.sourcePath, 'utf8'), artifact)
  } finally { await f.close() }
})

test('restoring forgotten evidence permits a fresh explicit review without reviving the old recipe', async () => {
  const f = await fixture()
  try {
    const old = await f.approve(), oldIds = f.workshop.get(old.capabilityId!).sourceIds!
    f.knowledge.forget(f.a.id, { workspaceId: f.workspace.id })
    f.knowledge.restore(f.a.id, { workspaceId: f.workspace.id })
    const fresh = await f.approve(), freshIds = f.workshop.get(fresh.capabilityId!).sourceIds!
    assert.notEqual(fresh.capabilityId, old.capabilityId)
    assert.ok(freshIds.some(id => !oldIds.includes(id)))
    assert.equal(f.workshop.get(fresh.capabilityId!).status, 'active')
    assert.equal(f.workshop.get(old.capabilityId!).status, 'melted')
  } finally { await f.close() }
})

for (const action of ['correction', 'source withdrawal', 'personal scope', 'exclude recall', 'expiry'] as const) {
  test(`${action} invalidates a recipe that was approved from the previous memory evidence`, async () => {
    const f = await fixture()
    try {
      const approved = await f.approve()
      if (action === 'correction') f.knowledge.correct(f.a.id, { workspaceId: f.workspace.id, content: 'Use atomic writes for local project documents.' })
      else if (action === 'source withdrawal') f.knowledge.invalidateSource({ workspaceId: f.workspace.id, memoryIds: [f.a.id], reason: 'User withdrew this evidence.' })
      else f.knowledge.curate(f.a.id, { workspaceId: f.workspace.id, ...(action === 'personal scope' ? { scope: 'personal' } : action === 'exclude recall' ? { excludedFromRecall: true } : { expiresAt: '2000-01-01T00:00:00.000Z' }) })
      assert.equal(f.workshop.get(approved.capabilityId!).status, 'melted')
      assert.equal(f.workshop.search(f.workspace.id, 'idempotent').some(item => item.id === approved.capabilityId), false, 'ineligible memory evidence must be hidden from recipe search')
    } finally { await f.close() }
  })
}

test('removing a recall exclusion offers new review identities and preserves the prior invalidation', async () => {
  const f = await fixture()
  try {
    const old = await f.approve()
    f.knowledge.curate(f.a.id, { workspaceId: f.workspace.id, excludedFromRecall: true })
    f.knowledge.curate(f.a.id, { workspaceId: f.workspace.id, excludedFromRecall: false })
    const current = await f.approve()
    assert.notEqual(current.capabilityId, old.capabilityId)
    assert.equal(f.workshop.get(current.capabilityId!).status, 'active')
    assert.equal(f.workshop.get(old.capabilityId!).status, 'melted')
  } finally { await f.close() }
})

test('a source forgotten while recipe creation is awaiting cannot publish an active recipe', async () => {
  const f = await fixture()
  let resume!: () => void
  try {
    let created!: () => void
    const entered = new Promise<void>(resolve => { created = resolve }), gate = new Promise<void>(resolve => { resume = resolve })
    const knowledge = f.replaceKnowledge(async draft => { created(); await gate; return f.workshop.create(draft) })
    const candidate = knowledge.discover(f.workspace.id).candidates.find(item => !item.stale)!
    const pending = knowledge.review(candidate.id, { workspaceId: f.workspace.id, verdict: 'accepted', approved: true, sourceFingerprint: candidate.sourceFingerprint! })
    await entered
    knowledge.forget(f.a.id, { workspaceId: f.workspace.id })
    resume()
    await assert.rejects(pending, /withdrawn|changed|stale/i)
    assert.equal(f.workshop.search(f.workspace.id, 'idempotent').length, 0)
  } finally { resume?.(); await f.close() }
})

test('withdrawal after a recipe write but before its receipt cannot mark the old candidate current', async () => {
  const f = await fixture()
  let resume!: () => void
  try {
    let created!: () => void, capabilityId = ''
    const entered = new Promise<void>(resolve => { created = resolve }), gate = new Promise<void>(resolve => { resume = resolve })
    const knowledge = f.replaceKnowledge(async draft => { const recipe = await f.workshop.create(draft); capabilityId = recipe.id; created(); await gate; return recipe })
    const candidate = knowledge.discover(f.workspace.id).candidates.find(item => !item.stale)!
    const pending = knowledge.review(candidate.id, { workspaceId: f.workspace.id, verdict: 'accepted', approved: true, sourceFingerprint: candidate.sourceFingerprint! })
    await entered
    knowledge.forget(f.a.id, { workspaceId: f.workspace.id })
    resume()
    await assert.rejects(pending, /changed|stale|withdrawn/i)
    assert.equal(f.workshop.get(capabilityId).status, 'melted')
    const view = knowledge.overview(f.workspace.id).candidates.find(item => item.id === candidate.id)!
    assert.equal(view.stale, true)
    assert.equal(view.capabilityId, capabilityId)
  } finally { resume?.(); await f.close() }
})
