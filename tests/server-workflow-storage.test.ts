import assert from 'node:assert/strict'
import test from 'node:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { performance } from 'node:perf_hooks'
import { GoalDesk } from '../src/server/goal-desk.js'
import { Repository } from '../src/server/repository.js'
import { WorkflowService, handleWorkflowRoute } from '../src/server/workflows.js'
import { WorkflowLearningService } from '../src/server/workflow-learning.js'
import type { EngineAdapter } from '../src/server/engines.js'
import type { WorkflowRun } from '../src/shared/workflows.js'

const RUNS_KEY = 'workflows.runs.v1'
const at = (index: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, index)).toISOString()

function run(id: string, workspaceId: string, status: WorkflowRun['status'] = 'completed', createdAt = at(0), templateId = 'fixture'): WorkflowRun {
  return {
    id, workspaceId, templateId, templateName: 'Fixture', title: id, goal: 'Inspect the workspace', engineId: 'fixture',
    status, nodes: [], createdAt, startedAt: null, completedAt: status === 'completed' ? createdAt : null,
    error: null, schemaVersion: 1,
  }
}

function serviceFor(repository: Repository) {
  const adapter: EngineAdapter = {
    descriptor: { id: 'fixture', name: 'Fixture', ready: true, description: '', capabilities: { steer: false, tools: false, write: false, projectRead: true, streamOutput: false, maxContextChars: 200000 } },
    async execute() { return { content: 'done', usage: { inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: null } } },
  }
  return new WorkflowService(repository, { notify() {}, async cancel(id) { return repository.cancel(id) } }, new Map([['fixture', adapter]]))
}

test('v1 workflow setting migrates atomically into indexed per-run SQLite rows and keeps compatibility access', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-workflow-storage-migrate-'))
  const filename = join(dir, 'state.sqlite')
  t.after(() => rm(dir, { recursive: true, force: true }))
  const legacy = [run('old-one', 'workspace-one'), run('old-two', 'workspace-two', 'failed', at(1))]
  const seed = new DatabaseSync(filename)
  seed.exec('CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  seed.prepare('INSERT INTO settings(key,value) VALUES(?,?)').run(RUNS_KEY, JSON.stringify(legacy))
  seed.close()

  const repository = new Repository(filename)
  assert.deepEqual(repository.setting<WorkflowRun[]>(RUNS_KEY, []), legacy)
  repository.close()

  const verify = new DatabaseSync(filename)
  const table = verify.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='workflow_runs'").get()
  assert.ok(table, 'the legacy array is copied into the v2 workflow_runs table')
  assert.equal(Number((verify.prepare('SELECT count(*) AS n FROM workflow_runs').get() as { n: number }).n), legacy.length)
  const indexNames = (verify.prepare("PRAGMA index_list('workflow_runs')").all() as { name: string }[]).map(row => row.name)
  assert.ok(indexNames.includes('workflow_runs_workspace_history'))
  assert.ok(indexNames.includes('workflow_runs_client_request'))
  const historyPlan = verify.prepare('EXPLAIN QUERY PLAN SELECT data FROM workflow_runs WHERE workspace_id=? ORDER BY is_open DESC,created_at DESC,id DESC LIMIT ?').all('workspace-one', 50) as { detail: string }[]
  assert.ok(historyPlan.some(row => row.detail.includes('workflow_runs_workspace_history')), 'workspace history uses the composite index')
  const requestPlan = verify.prepare('EXPLAIN QUERY PLAN SELECT data FROM workflow_runs WHERE client_request_id=?').all('request-one') as { detail: string }[]
  assert.ok(requestPlan.some(row => row.detail.includes('workflow_runs_client_request')), 'request lookup uses its index')
  const attemptIndexes = (verify.prepare("PRAGMA index_list('workflow_attempt_links')").all() as { name: string }[]).map(row => row.name)
  assert.ok(attemptIndexes.includes('workflow_attempts_request'))
  verify.close()
})

test('failed v1 migration rolls back inserted workflow rows and preserves the source setting', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-workflow-storage-rollback-'))
  const filename = join(dir, 'state.sqlite')
  t.after(() => rm(dir, { recursive: true, force: true }))
  const legacy = [run('duplicate', 'workspace-one'), run('duplicate', 'workspace-two', 'failed', at(1))]
  const seed = new DatabaseSync(filename)
  seed.exec('CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT NOT NULL)')
  seed.prepare('INSERT INTO settings(key,value) VALUES(?,?)').run(RUNS_KEY, JSON.stringify(legacy))
  seed.close()

  assert.throws(() => new Repository(filename))
  const verify = new DatabaseSync(filename)
  const saved = JSON.parse(String((verify.prepare('SELECT value FROM settings WHERE key=?').get(RUNS_KEY) as { value: string }).value))
  assert.deepEqual(saved, legacy)
  const rows = verify.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='workflow_runs'").get()
  if (rows) assert.equal(Number((verify.prepare('SELECT count(*) AS n FROM workflow_runs').get() as { n: number }).n), 0)
  verify.close()
})

test('saving one run does not rewrite the v1 setting or disturb other workflow history', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-workflow-storage-incremental-'))
  const repository = new Repository(join(dir, 'state.sqlite'))
  const workflows = serviceFor(repository)
  t.after(async () => { await workflows.close(); repository.close(); await rm(dir, { recursive: true, force: true }) })
  const workspace = repository.createWorkspace('Fixture', dir, false)
  const target = run('target', workspace.id, 'queued')
  const other = run('other', workspace.id, 'completed', at(1))
  repository.setSetting(RUNS_KEY, [target, other])

  let legacyWrites = 0
  const original = repository.setSetting.bind(repository)
  repository.setSetting = ((key: string, value: unknown) => {
    if (key === RUNS_KEY) legacyWrites++
    original(key, value)
  }) as typeof repository.setSetting

  const paused = workflows.pause(target.id)
  assert.equal(paused.status, 'paused')
  assert.equal(legacyWrites, 0, 'runtime status changes use a per-run SQLite upsert')
  assert.equal(workflows.getRun(other.id).status, 'completed')
})

test('paged workspace history isolates 1,050 old runs, retains old active runs, and rejects cross-workspace cursors', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-workflow-storage-pages-'))
  const repository = new Repository(join(dir, 'state.sqlite'))
  const workflows = serviceFor(repository)
  t.after(async () => { await workflows.close(); repository.close(); await rm(dir, { recursive: true, force: true }) })
  const one = repository.createWorkspace('One', join(dir, 'one'), false)
  const two = repository.createWorkspace('Two', join(dir, 'two'), false)
  const records: WorkflowRun[] = []
  for (let index = 0; index < 1050; index++) {
    records.push(run(`one-${index}`, one.id, index === 0 ? 'running' : 'completed', at(index)))
    records.push(run(`two-${index}`, two.id, 'completed', at(index)))
  }
  repository.setSetting(RUNS_KEY, records)

  const first = await handleWorkflowRoute(workflows, {
    method: 'GET', path: '/api/workflows', query: new URLSearchParams({ workspaceId: one.id, limit: '50' }),
  }) as { body: { workflows: WorkflowRun[]; nextCursor: string | null } }
  assert.equal(first.body.workflows.length, 50)
  assert.equal(first.body.workflows[0]?.id, 'one-0', 'an old active workflow stays visible ahead of terminal history')
  assert.ok(first.body.nextCursor)

  const seen = new Set(first.body.workflows.map(value => value.id))
  let cursor = first.body.nextCursor
  while (cursor) {
    const page = await handleWorkflowRoute(workflows, {
      method: 'GET', path: '/api/workflows', query: new URLSearchParams({ workspaceId: one.id, limit: '50', cursor }),
    }) as { body: { workflows: WorkflowRun[]; nextCursor: string | null } }
    for (const value of page.body.workflows) {
      assert.equal(value.workspaceId, one.id)
      assert.equal(seen.has(value.id), false, 'keyset paging must not repeat a run')
      seen.add(value.id)
    }
    cursor = page.body.nextCursor
  }
  assert.equal(seen.size, 1050)
  await assert.rejects(() => handleWorkflowRoute(workflows, {
    method: 'GET', path: '/api/workflows', query: new URLSearchParams({ workspaceId: two.id, cursor: first.body.nextCursor! }),
  }), /cursor|workspace/i)
})

test('1,001 saved runs no longer block creating a new workflow', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-workflow-storage-unbounded-'))
  const repository = new Repository(join(dir, 'state.sqlite'))
  const workflows = serviceFor(repository)
  t.after(async () => { await workflows.close(); repository.close(); await rm(dir, { recursive: true, force: true }) })
  const workspace = repository.createWorkspace('Fixture', dir, false)
  repository.setSetting(RUNS_KEY, Array.from({ length: 1001 }, (_, index) => run(`history-${index}`, workspace.id, 'completed', at(index % 59))))
  const created = workflows.createRun({
    workspaceId: workspace.id, template: { name: 'Single', description: '', nodes: [{ id: 'one', kind: 'task', title: 'One', prompt: 'Inspect', dependsOn: [], taskKind: 'analysis' }] },
    title: 'New run', goal: 'Check this workspace', engineId: 'fixture',
  })
  assert.equal(created.status, 'queued')
  assert.equal(workflows.getRun(created.id).id, created.id)
})

test('active workflow admission remains capped at twenty while saved history is unbounded', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-workflow-storage-active-cap-'))
  const repository = new Repository(join(dir, 'state.sqlite'))
  const workflows = serviceFor(repository)
  t.after(async () => { await workflows.close(); repository.close(); await rm(dir, { recursive: true, force: true }) })
  const workspace = repository.createWorkspace('Fixture', dir, false)
  repository.setSetting(RUNS_KEY, Array.from({ length: 20 }, (_, index) => run(`open-${index}`, workspace.id, 'queued', at(index))))
  assert.throws(() => workflows.createRun({
    workspaceId: workspace.id, template: { name: 'Single', description: '', nodes: [{ id: 'one', kind: 'task', title: 'One', prompt: 'Inspect', dependsOn: [], taskKind: 'analysis' }] },
    title: 'Twenty first run', goal: 'Check this workspace', engineId: 'fixture',
  }), /active workflow limit/i)
})

test('shutdown still drains active child cleanup for a run already marked cancelled', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-workflow-storage-cancel-drain-'))
  const repository = new Repository(join(dir, 'state.sqlite'))
  const workspace = repository.createWorkspace('Fixture', dir, false)
  const session = repository.createSession(workspace.id, 'Pending cancelled child', 'fixture')
  const turn = repository.enqueue(session.id, 'Inspect', 'fixture', 'pending-cancel', 600, undefined, 'analysis')
  const value = run('cancelled', workspace.id, 'cancelled')
  value.nodes.push({
    id: 'one', kind: 'task', taskKind: 'analysis', title: 'One', prompt: 'Inspect', dependsOn: [], status: 'cancelled',
    attempts: [{ number: 1, requestId: turn.clientRequestId, sessionId: session.id, turnId: turn.id, engineId: 'fixture', status: 'queued', startedAt: null, completedAt: null, result: '', error: null }],
    sessionId: session.id, turnId: turn.id, result: '', error: null, completedAt: null,
  })
  repository.setSetting(RUNS_KEY, [value])
  const workflows = serviceFor(repository)
  t.after(async () => { await workflows.close(); repository.close(); await rm(dir, { recursive: true, force: true }) })
  await workflows.close()
  assert.equal(repository.getTurn(turn.id).status, 'cancelled')
  assert.equal(workflows.getRun(value.id).nodes[0]?.attempts[0]?.status, 'cancelled')
})

test('restart completes an interrupted workflow whose settled nodes include skipped checkpoints', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-workflow-storage-skipped-recovery-'))
  const repository = new Repository(join(dir, 'state.sqlite'))
  const workspace = repository.createWorkspace('Fixture', dir, false)
  const settled = run('settled-interrupted', workspace.id, 'interrupted')
  for (const [id, status] of [['done', 'completed'], ['unused', 'skipped']] as const) settled.nodes.push({
    id, kind: 'task', taskKind: 'analysis', title: id, prompt: 'Inspect', dependsOn: [], status,
    attempts: [], sessionId: null, turnId: null, result: '', error: null, completedAt: at(1),
  })
  repository.setSetting(RUNS_KEY, [settled])
  const workflows = serviceFor(repository)
  t.after(async () => { await workflows.close(); repository.close(); await rm(dir, { recursive: true, force: true }) })
  workflows.start()
  assert.equal(workflows.getRun(settled.id).status, 'completed')
})

test('workflow polling and goal analysis use scoped SQLite queries instead of loading the v1 run list', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-workflow-storage-hot-paths-'))
  const repository = new Repository(join(dir, 'state.sqlite'))
  const workflows = serviceFor(repository)
  t.after(async () => { await workflows.close(); repository.close(); await rm(dir, { recursive: true, force: true }) })
  const workspace = repository.createWorkspace('Fixture', dir, false)
  repository.setSetting(RUNS_KEY, [
    run('queued', workspace.id, 'queued', at(0)),
    run('goal', workspace.id, 'completed', at(1), 'builtin-goal-review'),
    ...Array.from({ length: 250 }, (_, index) => run(`history-${index}`, workspace.id, 'completed', at(index % 59))),
  ])

  let fullRunListReads = 0
  const original = repository.setting.bind(repository)
  repository.setting = ((key: string, fallback: unknown) => {
    if (key === RUNS_KEY) fullRunListReads++
    return original(key, fallback)
  }) as typeof repository.setting

  workflows.start()
  await workflows.close()
  const learning = new WorkflowLearningService(repository, { async create() { throw new Error('not used') } })
  learning.overview(workspace.id)
  const goals = new GoalDesk(repository, () => {})
  goals.notices()
  assert.equal(fullRunListReads, 0, 'polling, workspace learning and goal notices use selective indexed reads')
})

test('workflow history rejects malformed paging inputs before reading a page', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-workflow-storage-query-'))
  const repository = new Repository(join(dir, 'state.sqlite'))
  const workflows = serviceFor(repository)
  t.after(async () => { await workflows.close(); repository.close(); await rm(dir, { recursive: true, force: true }) })
  const workspace = repository.createWorkspace('Fixture', dir, false)
  for (const limit of ['', '0', '101', '1.5', '-1', '1e2', 'cat']) await assert.rejects(() => handleWorkflowRoute(workflows, {
    method: 'GET', path: '/api/workflows', query: new URLSearchParams({ workspaceId: workspace.id, limit }),
  }), /limit/i)
  for (const cursor of ['', 'malformed', '%bad', Buffer.from('{}').toString('base64url')]) await assert.rejects(() => handleWorkflowRoute(workflows, {
    method: 'GET', path: '/api/workflows', query: new URLSearchParams({ workspaceId: workspace.id, cursor }),
  }), /cursor/i)
})

test('workflow history paging remains practical above 1,000 isolated records', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-workflow-storage-benchmark-'))
  const filename = join(dir, 'state.sqlite')
  const repository = new Repository(filename)
  const workflows = serviceFor(repository)
  t.after(async () => { await workflows.close(); repository.close(); await rm(dir, { recursive: true, force: true }) })
  const workspace = repository.createWorkspace('Benchmark', dir, false)
  const unrelated = repository.createWorkspace('Unrelated', join(dir, 'unrelated'), false)
  const records: WorkflowRun[] = []
  for (let index = 0; index < 1200; index++) {
    records.push(run(`benchmark-${index}`, workspace.id, 'completed', at(index % 59)))
    records.push(run(`unrelated-${index}`, unrelated.id, 'completed', at(index % 59)))
  }
  repository.setSetting(RUNS_KEY, records)

  const started = performance.now()
  const first = await handleWorkflowRoute(workflows, {
    method: 'GET', path: '/api/workflows', query: new URLSearchParams({ workspaceId: workspace.id, limit: '100' }),
  }) as { body: { workflows: WorkflowRun[]; nextCursor: string | null } }
  assert.equal(first.body.workflows.length, 100)
  assert.ok(first.body.workflows.every(value => value.workspaceId === workspace.id))
  let cursor = first.body.nextCursor
  let pages = 1
  while (cursor) {
    const page = await handleWorkflowRoute(workflows, {
      method: 'GET', path: '/api/workflows', query: new URLSearchParams({ workspaceId: workspace.id, limit: '100', cursor }),
    }) as { body: { workflows: WorkflowRun[]; nextCursor: string | null } }
    assert.ok(page.body.workflows.every(value => value.workspaceId === workspace.id))
    cursor = page.body.nextCursor
    pages++
  }
  const elapsedMs = performance.now() - started
  assert.equal(pages, 12)
  t.diagnostic(`paged 1,200 records from one of two isolated workspaces in ${elapsedMs.toFixed(1)} ms across ${pages} pages`)
  assert.ok(elapsedMs < 10000, `1,200 isolated workspace histories should page within 10 seconds (measured ${elapsedMs.toFixed(1)} ms)`)
})
