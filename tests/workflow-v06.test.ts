import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import test from 'node:test'
import { Repository } from '../src/server/repository.js'
import { Scheduler } from '../src/server/queue.js'
import type { EngineAdapter, ExecutionRequest } from '../src/server/engines.js'
import { runProcess } from '../src/server/process.js'

const until = async (condition: () => boolean, ms = 3000) => {
  const deadline = Date.now() + ms
  while (!condition() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5))
  assert.ok(condition(), 'workflow fixture did not settle')
}
const usage = { inputTokens: 1, outputTokens: 1, cachedTokens: 0, costUsd: null }
const engine = (id: string): EngineAdapter['descriptor'] => ({ id, name: id, ready: true, description: '', capabilities: { steer: false, tools: true, write: id === 'codex', fileWrite: id === 'codex', shellExec: id === 'codex', toolCalling: true, projectRead: true, streamOutput: id === 'openai', maxContextChars: 400000 } })

async function git(root: string, args: string[]) {
  const result = await runProcess('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', '-c', 'core.hooksPath=', '-c', 'core.fsmonitor=false', ...args], { cwd: root, timeoutMs: 15000, maxOutputBytes: 65536 })
  assert.equal(result.code, 0, `git ${args.join(' ')} failed: ${result.stderr}`)
  return result.stdout.trim()
}

async function codingFixture() {
  const root = await mkdtemp(join(tmpdir(), 'omnis-workflow-v06-git-'))
  await git(tmpdir(), ['init', root])
  await writeFile(join(root, 'README.md'), 'base\n')
  await git(root, ['add', '--', 'README.md'])
  await git(root, ['commit', '--no-gpg-sign', '-m', 'fixture base'])
  return {
    root,
    cleanup: async () => {
      const listing = await git(root, ['worktree', 'list', '--porcelain'])
      const linked = listing.split(/\r?\n/).filter(line => line.startsWith('worktree ')).map(line => line.slice(9)).filter(path => resolve(path).toLowerCase() !== resolve(root).toLowerCase())
      const managedRoot = join(await realpath(tmpdir()), 'omnis-agent-coding')
      for (const path of linked) {
        const within = relative(managedRoot, resolve(path))
        assert.ok(within && !isAbsolute(within) && within.split(sep).length === 3 && within.split(sep)[0] !== '..', `Refusing to clean a worktree outside this fixture's managed temporary area: ${path}`)
        // An aborted worktree add can leave a registration before its .git file is valid.
        // These disposable directories are owned by this fixture and all callbacks have drained.
        await rm(path, { recursive: true, force: true })
      }
      await git(root, ['worktree', 'prune', '--expire', 'now'])
      const branches = await git(root, ['branch', '--format=%(refname:short)'])
      for (const branch of branches.split(/\r?\n/).filter(name => name.startsWith('omnis-coding-'))) await git(root, ['branch', '-D', branch])
      await rm(root, { recursive: true, force: true })
      for (const parent of new Set(linked.map(path => dirname(path)))) await rm(parent, { recursive: true, force: true })
    },
  }
}

test('analysis child routing pins the selected adapter and model at admission', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-workflow-v06-routing-'))
  const db = new Repository(join(dir, 'state.sqlite'))
  db.setSetting('codexModel', 'root-codex-before')
  let release!: () => void, waiting = false, apiProfile = 'openai-before', snapshots = 0
  const gate = new Promise<void>(resolve => { release = resolve })
  const seen: { engine: string; model: string; profile: string; stage: string }[] = []
  const codex: EngineAdapter = { descriptor: engine('codex'), async execute(request) {
    const stage = request.prompt.startsWith('OMNIS_COLLABORATION_PLAN') ? 'plan' : request.prompt.startsWith('OMNIS_COLLABORATION_SYNTHESIS') ? 'synthesis' : 'unexpected'
    seen.push({ engine: 'codex', model: request.codexModel, profile: 'codex', stage })
    if (stage === 'plan') return { content: '{"tasks":[{"title":"A","prompt":"a"},{"title":"B","prompt":"b"}]}', usage }
    return { content: 'Integrated', usage }
  } }
  const openai: EngineAdapter = { descriptor: engine('openai'), snapshot() {
    const profile = apiProfile; snapshots++
    return { descriptor: engine('openai'), async execute(request) {
      assert.ok(request.project)
      seen.push({ engine: 'openai', model: request.apiModel ?? '', profile, stage: 'child' })
      return { content: 'Child review', usage }
    } }
  }, async execute() { throw new Error('live API adapter should not execute a captured turn') } }
  const queue = new Scheduler(db, new Map([['codex', codex], ['openai', openai]]), undefined, undefined, { beforeTurn: async () => { if (!waiting) { waiting = true; await gate } } })
  try {
    const workspace = db.createWorkspace('Fixture', dir, false), session = db.createSession(workspace.id, 'Fixture', 'codex')
    const turn = db.enqueue(session.id, 'Review', 'codex', 'routing', 30, undefined, 'analysis', true, 'openai', 'child-api-model')
    queue.notify(); await until(() => waiting)
    apiProfile = 'openai-after'; db.setSetting('codexModel', 'root-codex-after')
    release(); await until(() => queue.isIdle())
    assert.equal(db.getTurn(turn.id).status, 'completed')
    assert.equal(snapshots, 1)
    assert.deepEqual(seen, [
      { engine: 'codex', model: 'root-codex-before', profile: 'codex', stage: 'plan' },
      { engine: 'openai', model: 'child-api-model', profile: 'openai-before', stage: 'child' },
      { engine: 'openai', model: 'child-api-model', profile: 'openai-before', stage: 'child' },
      { engine: 'codex', model: 'root-codex-before', profile: 'codex', stage: 'synthesis' },
    ])
  } finally { release(); await queue.close(); db.close(); await rm(dir, { recursive: true, force: true }) }
})

test('analysis routing options participate in idempotency and survive explicit retry', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-workflow-v06-idempotency-')), db = new Repository(join(dir, 'state.sqlite'))
  try {
    const workspace = db.createWorkspace('Fixture', dir, false), session = db.createSession(workspace.id, 'Fixture', 'openai')
    const turn = db.enqueue(session.id, 'Review', 'openai', 'same-request', 30, undefined, 'analysis', true, 'codex', 'child-codex-model')
    assert.equal(db.enqueue(session.id, 'Review', 'openai', 'same-request', 30, undefined, 'analysis', true, 'codex', 'child-codex-model').id, turn.id)
    assert.throws(() => db.enqueue(session.id, 'Review', 'openai', 'same-request', 30, undefined, 'analysis', true, 'openai', 'other-model'), /different request/i)
    assert.throws(() => db.enqueue(session.id, 'Review', 'openai', 'invalid-model', 30, undefined, 'analysis', true, 'codex', 'model with spaces'), /childModel/i)
    assert.throws(() => db.enqueue(session.id, 'Review', 'openai', 'invalid-routing', 30, undefined, 'analysis', false, 'codex'), /analysis collaboration/i)
    db.claimNext(); db.failCollaboration(turn.id, 'fixture failure')
    const retry = db.retry(turn.id, 'retry-request')
    assert.equal(retry.childEngineId, 'codex')
    assert.equal(retry.childModel, 'child-codex-model')
  } finally { db.close(); await rm(dir, { recursive: true, force: true }) }
})

test('coding planner cannot skip child work and complete a no-op coding workflow', { timeout: 30000 }, async () => {
  const fixture = await codingFixture(), state = await mkdtemp(join(tmpdir(), 'omnis-workflow-v06-empty-plan-')), db = new Repository(join(state, 'state.sqlite'))
  let calls = 0
  const codex: EngineAdapter = { descriptor: engine('codex'), async execute(request) { calls++; assert.match(request.prompt, /^OMNIS_CODING_PLAN/); return { content: '{"tasks":[]}', usage } } }
  const queue = new Scheduler(db, new Map([['codex', codex]]))
  try {
    const workspace = db.createWorkspace('Fixture', fixture.root, true), session = db.createSession(workspace.id, 'Fixture', 'codex')
    const turn = db.enqueue(session.id, 'Implement something', 'codex', 'coding-v06-empty-plan', 30, undefined, 'coding', true)
    queue.notify(); await until(() => queue.isIdle())
    assert.equal(db.getTurn(turn.id).status, 'failed')
    assert.match(db.getTurn(turn.id).error ?? '', /at least one/i)
    assert.equal(calls, 1)
    assert.deepEqual(db.collaboration(turn.id).stages.map(stage => stage.kind), ['plan'])
  } finally { await queue.close(); db.close(); await rm(state, { recursive: true, force: true }); await fixture.cleanup() }
})

test('an unavailable routed child engine fails before planning spends a model call', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-workflow-v06-unready-')), db = new Repository(join(dir, 'state.sqlite'))
  let parentCalls = 0, cleanupCalls = 0
  const parent: EngineAdapter = { descriptor: engine('openai'), async execute() { parentCalls++; return { content: '{"tasks":[]}', usage } } }
  const child: EngineAdapter = { descriptor: { ...engine('codex'), ready: false, reason: 'Codex is not installed' }, async execute() { throw new Error('unavailable adapter was called') } }
  const queue = new Scheduler(db, new Map([['openai', parent], ['codex', child]]), undefined, undefined, { beforeTurn: async () => { cleanupCalls++ } })
  try {
    const workspace = db.createWorkspace('Fixture', dir, false), session = db.createSession(workspace.id, 'Fixture', 'openai')
    const turn = db.enqueue(session.id, 'Review', 'openai', 'unready-child', 30, undefined, 'analysis', true, 'codex')
    queue.notify(); await until(() => queue.isIdle())
    assert.equal(db.getTurn(turn.id).status, 'failed')
    assert.match(db.getTurn(turn.id).error ?? '', /Codex is not installed/)
    assert.equal(parentCalls, 0)
    assert.equal(cleanupCalls, 0)
  } finally { await queue.close(); db.close(); await rm(dir, { recursive: true, force: true }) }
})

test('coding collaboration runs bounded writable Codex children in detached worktrees and returns deterministic integration evidence', { timeout: 60000 }, async () => {
  const fixture = await codingFixture(), state = await mkdtemp(join(tmpdir(), 'omnis-workflow-v06-state-')), db = new Repository(join(state, 'state.sqlite'))
  const calls: ExecutionRequest[] = []
  const codex: EngineAdapter = { descriptor: engine('codex'), async execute(request) {
    calls.push(request)
    if (request.prompt.startsWith('OMNIS_CODING_PLAN')) {
      assert.ok(request.project)
      assert.match(request.prompt, /read-only/i)
      return { content: '{"tasks":[{"title":"First change","prompt":"Create first.txt"},{"title":"Second change","prompt":"Create second.txt"}]}', usage }
    }
    assert.match(request.prompt, /^OMNIS_CODING_CHILD/)
    assert.equal(request.project, undefined)
    assert.equal(request.capabilities, undefined)
    assert.equal(request.onTrace, undefined)
    assert.equal(request.isolatedCoding, true)
    assert.equal(request.managedMcp, undefined)
    await writeFile(join(request.workspace.path, request.prompt.includes('first.txt') ? 'first.txt' : 'second.txt'), 'child work\n')
    return { content: `Implemented ${request.prompt.includes('first.txt') ? 'first' : 'second'} file. Verification: no tests run.`, usage }
  } }
  const queue = new Scheduler(db, new Map([['codex', codex]]))
  try {
    const workspace = db.createWorkspace('Fixture', fixture.root, true), session = db.createSession(workspace.id, 'Fixture', 'codex')
    const turn = db.enqueue(session.id, 'Implement two independent changes', 'codex', 'coding-v06', 45, undefined, 'coding', true)
    queue.notify(); await until(() => queue.isIdle(), 20000)
    assert.equal(db.getTurn(turn.id).status, 'completed')
    assert.equal(calls.length, 3, 'the deterministic synthesis must not call a model')
    const workflow = db.collaboration(turn.id)
    const plan = workflow.stages.find(stage => stage.kind === 'plan')!
    const children = workflow.stages.filter(stage => stage.kind === 'child')
    const synthesis = workflow.stages.find(stage => stage.kind === 'synthesis')!
    assert.equal(plan.baseCommit, await git(fixture.root, ['rev-parse', 'HEAD']))
    assert.equal(children.length, 2)
    for (const child of children) {
      assert.equal(child.status, 'completed')
      assert.ok(child.worktree && child.worktree !== fixture.root)
      assert.equal(child.baseCommit, plan.baseCommit)
      assert.ok(child.commit)
    }
    assert.ok(synthesis.branch?.startsWith('omnis-coding-'))
    assert.ok(synthesis.commit)
    assert.equal(synthesis.baseCommit, plan.baseCommit)
    assert.match(synthesis.result, /分支：/)
    assert.match(synthesis.result, /基准提交：/)
    assert.match(synthesis.result, /差异统计：/)
    assert.match(synthesis.result, /验证范围：/)
    assert.match(synthesis.result, /子任务结果：/)
    assert.equal(await git(fixture.root, ['status', '--porcelain', '--untracked-files=all']), '')
    assert.deepEqual((await git(fixture.root, ['branch', '--format=%(refname:short)'])).split(/\r?\n/).filter(name => name.startsWith('omnis-coding-')), [synthesis.branch])
    assert.deepEqual(db.detail(session.id).messages.filter(message => message.turnId === turn.id && message.role === 'assistant').map(message => message.content), [synthesis.result])
  } finally { await queue.close(); db.close(); await rm(state, { recursive: true, force: true }); await fixture.cleanup() }
})

test('coding child failure preserves its worktree evidence and skips integration and synthesis', { timeout: 60000 }, async () => {
  const fixture = await codingFixture(), state = await mkdtemp(join(tmpdir(), 'omnis-workflow-v06-failure-')), db = new Repository(join(state, 'state.sqlite'))
  const codex: EngineAdapter = { descriptor: engine('codex'), async execute(request) {
    if (request.prompt.startsWith('OMNIS_CODING_PLAN')) return { content: '{"tasks":[{"title":"Good","prompt":"make good.txt"},{"title":"Failing","prompt":"make fail.txt"}]}', usage }
    assert.equal(request.isolatedCoding, true)
    if (request.prompt.includes('fail.txt')) {
      await writeFile(join(request.workspace.path, 'failed-worktree-edit.txt'), 'retained failure evidence\n')
      throw Object.assign(new Error('fixture coding child failed'), { usage })
    }
    await writeFile(join(request.workspace.path, 'good.txt'), 'good\n')
    return { content: 'Good child completed.', usage }
  } }
  const queue = new Scheduler(db, new Map([['codex', codex]]))
  try {
    const workspace = db.createWorkspace('Fixture', fixture.root, true), session = db.createSession(workspace.id, 'Fixture', 'codex')
    const turn = db.enqueue(session.id, 'Implement independently', 'codex', 'coding-failure-v06', 45, undefined, 'coding', true)
    queue.notify(); await until(() => queue.isIdle(), 20000)
    assert.equal(db.getTurn(turn.id).status, 'failed')
    const workflow = db.collaboration(turn.id)
    assert.deepEqual(workflow.stages.map(stage => stage.kind), ['plan', 'child', 'child'])
    const failed = workflow.stages.find(stage => stage.kind === 'child' && stage.prompt.includes('fail.txt'))!
    assert.equal(failed.status, 'failed')
    assert.ok(failed.worktree, `the worktree path is persisted before execution can fail: ${JSON.stringify(failed)}`)
    assert.equal(failed.baseCommit, await git(fixture.root, ['rev-parse', 'HEAD']))
    assert.match(failed.error ?? '', /fixture coding child failed/)
    assert.equal(await readFile(join(failed.worktree!, 'failed-worktree-edit.txt'), 'utf8'), 'retained failure evidence\n')
    assert.ok(workflow.stages.every(stage => !['queued', 'running'].includes(stage.status)))
    assert.equal(await git(fixture.root, ['branch', '--format=%(refname:short)']).then(text => text.split(/\r?\n/).filter(name => name.startsWith('omnis-coding-')).length), 0)
    assert.equal(db.detail(session.id).messages.filter(message => message.turnId === turn.id && message.role === 'assistant').length, 0)
  } finally { await queue.close(); db.close(); await rm(state, { recursive: true, force: true }); await fixture.cleanup() }
})

test('coding child Git finalization failure still settles the observed model usage', { timeout: 60000 }, async () => {
  const fixture = await codingFixture(), state = await mkdtemp(join(tmpdir(), 'omnis-workflow-v06-finalize-failure-')), db = new Repository(join(state, 'state.sqlite'))
  const codex: EngineAdapter = { descriptor: engine('codex'), async execute(request) {
    if (request.prompt.startsWith('OMNIS_CODING_PLAN')) return { content: '{"tasks":[{"title":"Invalid snapshot","prompt":"break the commit ancestry"}]}', usage }
    await writeFile(join(request.workspace.path, 'unrelated.txt'), 'unrelated root\n')
    await git(request.workspace.path, ['checkout', '--orphan', 'unrelated-snapshot'])
    await git(request.workspace.path, ['add', '--all'])
    await git(request.workspace.path, ['commit', '--no-gpg-sign', '-m', 'unrelated snapshot'])
    return { content: 'Model work completed before snapshot validation.', usage }
  } }
  const queue = new Scheduler(db, new Map([['codex', codex]]))
  try {
    const workspace = db.createWorkspace('Fixture', fixture.root, true), session = db.createSession(workspace.id, 'Fixture', 'codex')
    const turn = db.enqueue(session.id, 'Make child snapshot invalid', 'codex', 'coding-finalize-failure-v06', 45, undefined, 'coding', true)
    queue.notify(); await until(() => queue.isIdle(), 20000)
    assert.equal(db.getTurn(turn.id).status, 'failed')
    const child = db.collaboration(turn.id).stages.find(stage => stage.kind === 'child')!
    assert.equal(child.status, 'failed')
    assert.match(child.error ?? '', /descended/i)
    assert.equal(child.usage.inputTokens, 1)
    assert.equal(db.getTurn(turn.id).usage.inputTokens, 2)
    assert.equal(db.collaboration(turn.id).stages.some(stage => stage.kind === 'synthesis'), false)
  } finally { await queue.close(); db.close(); await rm(state, { recursive: true, force: true }); await fixture.cleanup() }
})

