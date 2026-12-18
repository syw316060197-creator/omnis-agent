import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Repository } from '../src/server/repository.js'
import { Scheduler } from '../src/server/queue.js'
import { nativePermissionKey } from '../src/server/native-session.js'
import type { EngineAdapter, ExecutionRequest, ExecutionResult } from '../src/server/engines.js'
import type { CollaborationOptions } from '../src/shared/collaboration.js'

const usage = { inputTokens: 1, outputTokens: 2, cachedTokens: 0, costUsd: null }
const until = async (condition: () => boolean, ms = 3000) => {
  const deadline = Date.now() + ms
  while (!condition() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5))
  assert.ok(condition(), 'native queue fixture did not settle')
}
function adapter(id: string, execute: (request: ExecutionRequest) => Promise<ExecutionResult>): EngineAdapter {
  return { descriptor: { id, name: id, description: 'Fixture', ready: true, capabilities: {
    steer: false, tools: true, write: true, fileWrite: true, shellExec: true, projectRead: true,
    nativeSession: true, nativeChat: true, textDelegation: true, maxContextChars: 400000,
  } }, execute }
}
function autoTurn(db: Repository, sessionId: string, prompt: string, options: CollaborationOptions = {}) {
  return db.enqueue(sessionId, prompt, 'codex', crypto.randomUUID(), 30, undefined, 'conversation', true, undefined, undefined, false, undefined, { autoDelegate: true, delegationEngines: ['claude'], ...options })
}

test('native permission keys track stable MCP settings and suppression, not temporary lease values', () => {
  const base = {
    readOnly: false,
    managedMcp: true,
    managedMcpArgs: ['-c', 'mcp_servers.reader.command="/tools/reader"'],
    suppressNativeDelegation: true,
    capabilities: { catalog: 'first task hints', call: async () => null,
      mcp: { command: 'node', args: ['evolution-bridge.js'], env: { OMNIS_CAPABILITY_URL: 'http://127.0.0.1:1', OMNIS_CAPABILITY_LEASE: 'lease-one' } } },
  }
  const sameAuthority = { ...base, capabilities: { ...base.capabilities, catalog: 'different task hints', mcp: { ...base.capabilities.mcp, env: { OMNIS_CAPABILITY_URL: 'http://127.0.0.1:2', OMNIS_CAPABILITY_LEASE: 'lease-two' } } } }
  assert.equal(nativePermissionKey(base), nativePermissionKey(sameAuthority))
  assert.notEqual(nativePermissionKey(base), nativePermissionKey({ ...base, managedMcpArgs: ['-c', 'mcp_servers.reader.command="/tools/other"'] }))
  assert.notEqual(nativePermissionKey(base), nativePermissionKey({ ...base, suppressNativeDelegation: false }))
})

// Removing the expanded admission limit must leave some ready sessions queued.
for (const [configured, expected] of [[undefined, 8], [99, 16], [3, 3]] as const) test('scheduler admits ' + expected + ' global executions with maxParallel=' + (configured ?? 'default'), async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-native-parallel-')), db = new Repository(join(dir, 'state.sqlite'))
  if (configured !== undefined) db.setSetting('maxParallel', configured)
  let started = 0, release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  const local = adapter('local', async () => { started++; await gate; return { content: 'ok', usage } })
  const queue = new Scheduler(db, new Map([['local', local]]))
  try {
    const workspace = db.createWorkspace('Fixture', dir, false)
    for (let index = 0; index < 18; index++) {
      const session = db.createSession(workspace.id, 'Session ' + index, 'local')
      db.enqueue(session.id, 'diagnose', 'local', crypto.randomUUID(), 30, undefined, 'diagnostic')
    }
    queue.notify(); await until(() => started >= expected)
    await new Promise<void>(resolve => setImmediate(resolve))
    assert.equal(started, expected)
    assert.equal(db.stats().running, expected)
  } finally { release(); await queue.close(); db.close(); await rm(dir, { recursive: true, force: true }) }
})

// Losing the persisted identity must cold-start the second call after a daemon restart.
test('ordinary native conversations persist exact provider sessions across restart and refresh current project notes on resume', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-native-resume-')), filename = join(dir, 'state.sqlite')
  let db = new Repository(filename), calls: ExecutionRequest[] = []
  const codex = adapter('codex', async request => { calls.push(request); return { content: 'answer ' + calls.length, usage, nativeSessionId: 'provider-session' } })
  let queue = new Scheduler(db, new Map([['codex', codex]]))
  try {
    db.setSetting('codexModel', 'fixture-model')
    const workspace = db.createWorkspace('Fixture', dir, false), session = db.createSession(workspace.id, 'Fixture', 'codex')
    db.createMemory(session.id, 'Preference', 'private memory in first input', null)
    const first = db.enqueue(session.id, 'first request', 'codex', crypto.randomUUID(), 30, undefined, 'conversation')
    queue.notify(); await until(() => queue.isIdle())
    assert.equal(db.getTurn(first.id).status, 'completed')
    assert.equal(calls[0]!.persistNativeSession, true)
    assert.equal(calls[0]!.readOnly, true)
    assert.match(calls[0]!.nativePrompt ?? '', /first request/)
    assert.match(calls[0]!.nativePrompt ?? '', /private memory in first input/)
    assert.deepEqual(db.getTurn(first.id).nativeSession?.resumed, false)
    await queue.close(); db.close()
    db = new Repository(filename); queue = new Scheduler(db, new Map([['codex', codex]]))
    const second = db.enqueue(session.id, 'second request', 'codex', crypto.randomUUID(), 30, undefined, 'conversation')
    queue.notify(); await until(() => queue.isIdle())
    assert.equal(db.getTurn(second.id).status, 'completed')
    assert.equal(calls[1]!.nativeSessionId, 'provider-session')
    assert.equal(calls[1]!.nativeModel, 'fixture-model')
    assert.match(calls[1]!.nativePrompt!, /second request/); assert.match(calls[1]!.nativePrompt!, /private memory in first input/); assert.doesNotMatch(calls[1]!.nativePrompt!, /CURRENT USER REQUEST.*first request/s)
    assert.deepEqual(calls[1]!.context, [])
    assert.match(calls[1]!.memory, /private memory in first input/)
    assert.equal(calls[1]!.handoff ?? '', '')
    assert.equal(db.getTurn(second.id).nativeSession?.resumed, true)
  } finally { await queue.close(); db.close(); await rm(dir, { recursive: true, force: true }) }
})

test('a real project_read receipt records native analysis without capturing its path or result', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-project-read-')), db = new Repository(join(dir, 'state.sqlite'))
  const codex = adapter('codex', async request => {
    await assert.rejects(request.tools!.call('project_read', { path: 'missing.txt' }))
    assert.equal(db.setting<any>('engineEvidence', {}).codex?.read, undefined)
    await request.tools!.call('project_read', { path: 'private.md' })
    return { content: 'Read completed', usage }
  })
  const queue = new Scheduler(db, new Map([['codex', codex]]))
  try {
    await writeFile(join(dir, 'private.md'), 'fixture contents')
    const workspace = db.createWorkspace('Fixture', dir, false), session = db.createSession(workspace.id, 'Fixture', 'codex')
    const turn = db.enqueue(session.id, 'Read project', 'codex', crypto.randomUUID(), 30, undefined, 'analysis')
    queue.notify(); await until(() => queue.isIdle())
    assert.equal(db.getTurn(turn.id).status, 'completed', db.getTurn(turn.id).error ?? '')
    const observed = db.setting<any>('engineEvidence', {})
    assert.ok(observed.codex?.read)
    assert.doesNotMatch(JSON.stringify(observed), /private|fixture contents/)
  } finally { await queue.close(); db.close(); await rm(dir, { recursive: true, force: true }) }
})

test('the retry sends exactly one copy of the original criteria and no unconfirmed session evidence', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-criteria-retry-')), db = new Repository(join(dir, 'state.sqlite'))
  const requests: ExecutionRequest[] = []
  const codex = adapter('codex', async request => {
    requests.push(request)
    if (requests.length === 2) throw new Error('temporary failure')
    return { content: 'result', usage, ...(requests.length === 1 ? { nativeSessionId: 'first-session' } : {}) }
  })
  const queue = new Scheduler(db, new Map([['codex', codex]]))
  try {
    const workspace = db.createWorkspace('Fixture', dir, false), session = db.createSession(workspace.id, 'Fixture', 'codex')
    db.enqueue(session.id, 'Begin', 'codex', crypto.randomUUID(), 30, undefined, 'conversation')
    queue.notify(); await until(() => queue.isIdle())
    const criteria = { text: 'Explain any omissions', requiredFiles: ['report.md'] }
    const turn = db.enqueue(session.id, 'Continue', 'codex', crypto.randomUUID(), 30, undefined, 'conversation', false, undefined, undefined, false, undefined, undefined, criteria)
    queue.notify(); await until(() => queue.isIdle())
    const retry = db.retry(turn.id, crypto.randomUUID())
    queue.notify(); await until(() => queue.isIdle())
    assert.equal(requests.length, 3)
    for (const req of requests.slice(1)) {
      assert.equal(req.prompt.split(criteria.text).length, 2)
      assert.equal(req.nativePrompt?.split(criteria.text).length, 2)
      assert.ok(req.prompt.includes('report.md'))
    }
    assert.equal(db.getTurn(retry.id).prompt, 'Continue')
    assert.equal(db.setting<any>('engineEvidence', {}).codex?.resume, undefined)
    assert.notEqual(db.getTurn(retry.id).nativeSession?.resumed, true)
  } finally { await queue.close(); db.close(); await rm(dir, { recursive: true, force: true }) }
})

test('native execution evidence persists only bounded category timestamps across restart', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-engine-evidence-')), filename = join(dir, 'state.sqlite')
  let db = new Repository(filename), calls = 0
  const codex = adapter('codex', async request => {
    calls++
    const observe = (request as ExecutionRequest & { onNativeEvidence?: (kind: 'read' | 'write') => void }).onNativeEvidence
    observe?.('read')
    observe?.('write')
    return { content: 'PRIVATE_OUTPUT', nativeSessionId: 'provider-session', usage: { inputTokens: 12, outputTokens: 4, cachedTokens: 3, costUsd: null } }
  })
  let queue = new Scheduler(db, new Map([['codex', codex]]))
  try {
    db.setSetting('codexModel', 'fixture-model')
    const workspace = db.createWorkspace('Fixture', dir, false), session = db.createSession(workspace.id, 'Fixture', 'codex')
    const first = db.enqueue(session.id, 'PRIVATE_FIRST_PROMPT', 'codex', crypto.randomUUID(), 30, undefined, 'conversation')
    queue.notify(); await until(() => queue.isIdle())
    assert.equal(db.getTurn(first.id).status, 'completed')
    await queue.close(); db.close()

    db = new Repository(filename); queue = new Scheduler(db, new Map([['codex', codex]]))
    const second = db.enqueue(session.id, 'PRIVATE_SECOND_PROMPT', 'codex', crypto.randomUUID(), 30, undefined, 'conversation')
    queue.notify(); await until(() => queue.isIdle())
    assert.equal(db.getTurn(second.id).nativeSession?.resumed, true)

    const stored = db.setting<Record<string, Record<string, string>>>('engineEvidence', {})
    assert.deepEqual(Object.keys(stored), ['codex'])
    assert.deepEqual(Object.keys(stored.codex).sort(), ['read', 'resume', 'usage', 'write'])
    for (const timestamp of Object.values(stored.codex)) assert.ok(Number.isFinite(Date.parse(timestamp)))
    assert.doesNotMatch(JSON.stringify(stored), /PRIVATE|provider-session|fixture-model/)
    assert.equal(calls, 2)
  } finally { await queue.close(); db.close(); await rm(dir, { recursive: true, force: true }) }
})

test('native cancellation evidence appears only after the active execution promise drains', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-engine-cancel-evidence-')), db = new Repository(join(dir, 'state.sqlite'))
  let captured: ExecutionRequest | undefined, aborted!: () => void, finishDrain!: () => void
  const didAbort = new Promise<void>(resolve => { aborted = resolve }), drain = new Promise<void>(resolve => { finishDrain = resolve })
  const codex = adapter('codex', async request => {
    captured = request
    ;(request as ExecutionRequest & { onNativeEvidence?: (kind: 'read' | 'write') => void }).onNativeEvidence?.('read')
    await new Promise<never>((_, reject) => request.signal.addEventListener('abort', () => {
      aborted()
      void drain.then(() => reject(new Error('cancelled after drain')))
    }, { once: true }))
  })
  const queue = new Scheduler(db, new Map([['codex', codex]]))
  try {
    const workspace = db.createWorkspace('Fixture', dir, false), session = db.createSession(workspace.id, 'Fixture', 'codex')
    const turn = db.enqueue(session.id, 'wait for cancellation', 'codex', crypto.randomUUID(), 30, undefined, 'coding')
    queue.notify(); await until(() => captured !== undefined)
    const cancelling = queue.cancel(turn.id)
    await didAbort
    assert.equal(db.setting<Record<string, Record<string, string>>>('engineEvidence', {}).codex?.cancel, undefined)
    finishDrain()
    await cancelling
    assert.equal(db.getTurn(turn.id).status, 'cancelled')
    assert.ok(db.setting<Record<string, Record<string, string>>>('engineEvidence', {}).codex?.cancel)
  } finally { finishDrain(); await queue.close(); db.close(); await rm(dir, { recursive: true, force: true }) }
})

test('Codex resume settles only the incremental thread counters after restart and across later turns', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-codex-usage-')), filename = join(dir, 'state.sqlite')
  let db = new Repository(filename)
  const counters = [[15336, 12160, 103], [30764, 24576, 206], [46464, 37576, 317], [25, 10, 4], [55, 22, 9]]
  const codex = adapter('codex', async () => {
    const [inputTokens, cachedTokens, outputTokens] = counters.shift()!
    return { content: 'reply', nativeSessionId: 'stable', usage: { inputTokens, cachedTokens, outputTokens, costUsd: null } }
  })
  let queue = new Scheduler(db, new Map([['codex', codex]]))
  try {
    const workspace = db.createWorkspace('Fixture', dir, false), session = db.createSession(workspace.id, 'Fixture', 'codex')
    for (const [i, expected] of [[15336, 12160, 103], [15428, 12416, 103], [15700, 13000, 111], [null, null, null], [30, 12, 5]].entries()) {
      if (i === 1) {
        await queue.close(); db.close()
        db = new Repository(filename); queue = new Scheduler(db, new Map([['codex', codex]]))
      }
      const turn = db.enqueue(session.id, 'request ' + i, 'codex', crypto.randomUUID(), 30, undefined, 'conversation')
      queue.notify(); await until(() => queue.isIdle())
      const settled = db.getTurn(turn.id)
      assert.equal(settled.status, 'completed')
      const { inputTokens, cachedTokens, outputTokens } = settled.usage
      assert.deepEqual([inputTokens, cachedTokens, outputTokens], expected)
    }
  } finally { await queue.close(); db.close(); await rm(dir, { recursive: true, force: true }) }
})

test('upgrading a legacy Codex binding preserves the thread and collects a baseline before settling deltas', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-codex-upgrade-')), filename = join(dir, 'state.sqlite')
  const legacy = new Repository(filename)
  const workspace = legacy.createWorkspace('Fixture', dir, false), session = legacy.createSession(workspace.id, 'Fixture', 'codex')
  const first = legacy.enqueue(session.id, 'initial', 'codex', crypto.randomUUID(), 30, undefined, 'conversation')
  legacy.claimNext()
  legacy.recordNativeSession(first.id, { nativeSessionId: 'legacy-thread', model: '', permissionKey: nativePermissionKey({ readOnly: true }), resumed: false })
  legacy.finish(first.id, 'completed', 'first', usage)
  legacy.close()
  const old = new DatabaseSync(filename)
  old.exec('ALTER TABLE native_session_bindings DROP COLUMN codex_totals')
  old.close()
  const db = new Repository(filename)
  let counter = 0
  const codex = adapter('codex', async request => {
    assert.equal(request.nativeSessionId, 'legacy-thread')
    counter++
    return { content: 'reply', nativeSessionId: 'legacy-thread', usage: { ...usage, inputTokens: 500 + 10 * counter, cachedTokens: counter === 1 ? null : 11 } }
  })
  const queue = new Scheduler(db, new Map([['codex', codex]]))
  try {
    for (const expected of [null, 10]) {
      const turn = db.enqueue(session.id, 'next', 'codex', crypto.randomUUID(), 30, undefined, 'conversation')
      queue.notify(); await until(() => queue.isIdle())
      const settled = db.getTurn(turn.id)
      assert.equal(settled.status, 'completed', settled.error ?? '')
      assert.equal(settled.usage.inputTokens, expected)
      assert.equal(settled.usage.cachedTokens, null)
    }
  } finally { await queue.close(); db.close(); await rm(dir, { recursive: true, force: true }) }
})

// Reusing a session for another engine/model/permission must not leak the provider identity.
test('native session identity separates tools, models, permissions and application sessions', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-native-identities-')), db = new Repository(join(dir, 'state.sqlite'))
  const calls: { engine: string; request: ExecutionRequest }[] = []
  const engines = new Map(['codex', 'claude'].map(id => [id, adapter(id, async request => {
    calls.push({ engine: id, request }); return { content: 'ok', usage, nativeSessionId: id + '-' + request.nativeModel + '-' + (request.readOnly ? 'read' : 'write') }
  })]))
  const queue = new Scheduler(db, engines)
  try {
    db.setSetting('codexModel', 'model-a'); db.setSetting('claudeModel', 'claude-a')
    const workspace = db.createWorkspace('Fixture', dir, false), session = db.createSession(workspace.id, 'Fixture', 'codex')
    const run = async (engine: string, kind: 'conversation' | 'coding' = 'conversation', sessionId = session.id) => {
      const turn = db.enqueue(sessionId, 'request ' + calls.length, engine, crypto.randomUUID(), 30, undefined, kind)
      queue.notify(); await until(() => queue.isIdle()); assert.equal(db.getTurn(turn.id).status, 'completed')
    }
    await run('codex'); await run('claude')
    db.setSetting('codexModel', 'model-b'); await run('codex')
    db.setSetting('codexModel', 'model-a'); await run('codex'); await run('codex', 'coding')
    const other = db.createSession(workspace.id, 'Other', 'codex'); await run('codex', 'conversation', other.id)
    assert.deepEqual(calls.map(call => call.request.nativeSessionId), [undefined, undefined, undefined, 'codex-model-a-read', undefined, undefined])
    assert.equal(calls[1]!.request.readOnly, true)
    assert.equal(calls[1]!.request.managedMcp, undefined)
    assert.equal(calls[4]!.request.readOnly, undefined)
    assert.equal(calls[4]!.request.managedMcp, true)
  } finally { await queue.close(); db.close(); await rm(dir, { recursive: true, force: true }) }
})

test('resuming after another engine returns a long answer sends only the budgeted new material', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-native-budget-')), db = new Repository(join(dir, 'state.sqlite'))
  const calls: ExecutionRequest[] = []
  const codex = adapter('codex', async request => {
    calls.push(request)
    return { content: 'first engine reply', usage, nativeSessionId: 'original-codex' }
  })
  const claude = adapter('claude', async () => ({ content: 'long new answer ' + 'x'.repeat(30000), usage, nativeSessionId: 'other-claude' }))
  const queue = new Scheduler(db, new Map([['codex', { ...codex, contextTokens: 1024 }], ['claude', claude]]))
  try {
    const workspace = db.createWorkspace('Fixture', dir, false), session = db.createSession(workspace.id, 'Fixture', 'codex')
    for (const [engine, prompt] of [['codex', 'original message'], ['claude', 'new information'], ['codex', 'continue now']] as const) {
      const turn = db.enqueue(session.id, prompt, engine, crypto.randomUUID(), 30, undefined, 'conversation')
      queue.notify(); await until(() => queue.isIdle())
      assert.equal(db.getTurn(turn.id).status, 'completed')
    }
    const resumed = calls[1]!
    assert.equal(resumed.nativeSessionId, 'original-codex')
    assert.ok((resumed.nativePrompt ?? '').length < 4096, 'resume must not re-expand discarded history')
    assert.match(resumed.nativePrompt ?? '', /new information/)
    assert.match(resumed.nativePrompt ?? '', /continue now/)
    assert.doesNotMatch(resumed.nativePrompt ?? '', /original message|first engine reply/)
  } finally { await queue.close(); db.close(); await rm(dir, { recursive: true, force: true }) }
})

test('non-Codex coding keeps native writes and never receives managed Codex MCP', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-native-coding-')), db = new Repository(join(dir, 'state.sqlite'))
  let request!: ExecutionRequest
  const queue = new Scheduler(db, new Map([['claude', adapter('claude', async value => { request = value; return { content: 'ok', usage, nativeSessionId: 'coding-session' } })]]), undefined, () => ({
    capabilities: { catalog: 'fixture capability', call: async () => null }, finish() {},
  }))
  try {
    const workspace = db.createWorkspace('Fixture', dir, false), session = db.createSession(workspace.id, 'Fixture', 'claude')
    const turn = db.enqueue(session.id, 'implement', 'claude', crypto.randomUUID(), 30, undefined, 'coding')
    queue.notify(); await until(() => queue.isIdle())
    assert.equal(db.getTurn(turn.id).status, 'completed')
    assert.equal(request.readOnly, undefined)
    assert.equal(request.managedMcp, undefined)
    assert.equal(request.nativeModel, undefined)
    assert.equal(request.capabilities, undefined)
    assert.equal(request.persistNativeSession, true)
  } finally { await queue.close(); db.close(); await rm(dir, { recursive: true, force: true }) }
})

// Handing raw turn text/history/tools to children crosses the explicit delegation boundary.
test('automatic delegation gives independent text to the assigned engine and resumes the pinned main model for synthesis', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-native-delegate-')), db = new Repository(join(dir, 'state.sqlite'))
  const mainCalls: ExecutionRequest[] = [], childCalls: ExecutionRequest[] = []
  let snapshots = 0
  const codex = adapter('codex', async () => { throw new Error('live main adapter executed') })
  codex.snapshot = () => {
    snapshots++; return adapter('codex', async request => {
      mainCalls.push(request)
      if (request.prompt.startsWith('OMNIS_AUTO_PLAN')) {
        db.setSetting('codexModel', 'changed-mid-run')
        return { content: '{"tasks":[{"title":"Independent","prompt":"public task material","engineId":"claude"}]}', usage }
      }
      if (request.prompt.startsWith('OMNIS_AUTO_SYNTHESIS')) return { content: 'integrated answer', usage: { ...usage, inputTokens: 14, outputTokens: 7 }, nativeSessionId: 'main-provider' }
      if (request.prompt === 'after synthesis') return { content: 'continued', usage: { ...usage, inputTokens: 18, outputTokens: 12 }, nativeSessionId: 'main-provider' }
      return { content: 'private prior answer', usage, nativeSessionId: 'main-provider' }
    })
  }
  const claude = adapter('claude', async request => { childCalls.push(request); return { content: 'child finding', usage, nativeSessionId: 'must-not-persist' } })
  const queue = new Scheduler(db, new Map([['codex', codex], ['claude', claude]]))
  try {
    db.setSetting('codexModel', 'main-model'); db.setSetting('claudeModel', 'claude-child-model'); db.setSetting('delegationEngines', ['claude'])
    const workspace = db.createWorkspace('Fixture', dir, false), session = db.createSession(workspace.id, 'Fixture', 'codex')
    db.createMemory(session.id, 'Private', 'private memory should stay with controller', null)
    db.enqueue(session.id, 'private prior user text', 'codex', crypto.randomUUID(), 30, undefined, 'conversation')
    queue.notify(); await until(() => queue.isIdle())
    const turn = autoTurn(db, session.id, 'controller-only original request')
    queue.notify(); await until(() => queue.isIdle())
    assert.equal(db.getTurn(turn.id).status, 'completed')
    assert.equal(snapshots, 2, 'one main snapshot for each root turn')
    assert.equal(mainCalls.length, 3); assert.equal(childCalls.length, 1)
    const plan = mainCalls[1]!, synthesis = mainCalls[2]!, child = childCalls[0]!
    assert.equal(plan.nativeSessionId, undefined); assert.equal(plan.nativeModel, 'main-model'); assert.equal(plan.persistNativeSession, false); assert.equal(plan.delegated, true); assert.equal(plan.readOnly, true)
    assert.match(plan.nativePrompt ?? '', /private prior user text/); assert.match(plan.nativePrompt ?? '', /private memory should stay with controller/)
    assert.equal(synthesis.nativeSessionId, 'main-provider'); assert.equal(synthesis.nativeModel, 'main-model'); assert.equal(synthesis.codexModel, 'main-model')
    assert.match(synthesis.nativePrompt ?? '', /child finding/); assert.doesNotMatch(synthesis.nativePrompt ?? '', /private prior user text/)
    assert.equal(child.delegated, true); assert.equal(child.readOnly, true); assert.equal(child.persistNativeSession, false); assert.equal(child.nativeSessionId, undefined)
    assert.equal(child.nativeModel, 'claude-child-model')
    assert.deepEqual(child.context, []); assert.equal(child.memory, ''); assert.equal(child.handoff ?? '', '')
    for (const key of ['project', 'tools', 'capabilities', 'managedMcp', 'latestFailedRequest'] as const) assert.equal(child[key], undefined, key)
    assert.match(child.prompt, /public task material/); assert.doesNotMatch(child.prompt, /controller-only original request|private prior|private memory/)
    assert.equal(db.collaboration(turn.id).stages.find(stage => stage.kind === 'child')?.engineId, 'claude')
    assert.deepEqual(db.detail(session.id).messages.filter(message => message.turnId === turn.id && message.role === 'assistant').map(message => message.content), ['integrated answer'])
    assert.equal(db.getTurn(turn.id).usage.inputTokens, 15) // plan 1 + child 1 + synthesis (14 - 1)
    db.setSetting('codexModel', 'main-model')
    const next = db.enqueue(session.id, 'after synthesis', 'codex', crypto.randomUUID(), 30, undefined, 'conversation')
    queue.notify(); await until(() => queue.isIdle())
    assert.equal(db.getTurn(next.id).usage.inputTokens, 4) // subtract raw synthesis counters, not aggregated stage usage
  } finally { await queue.close(); db.close(); await rm(dir, { recursive: true, force: true }) }
})

test('delegation budget counts cached input as part of input usage and stops before dispatch', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-native-budget-cache-')), db = new Repository(join(dir, 'state.sqlite'))
  let children = 0
  const codex = adapter('codex', async request => ({
    content: request.prompt.startsWith('OMNIS_AUTO_PLAN') ? '{"tasks":[{"title":"One","prompt":"independent","engineId":"claude"}]}' : 'unexpected synthesis',
    usage: request.prompt.startsWith('OMNIS_AUTO_PLAN') ? { inputTokens: 3, cachedTokens: 2, outputTokens: 0, costUsd: null } : usage,
  }))
  const claude = adapter('claude', async () => { children++; return { content: 'finding', usage } })
  const queue = new Scheduler(db, new Map([['codex', codex], ['claude', claude]]))
  try {
    db.setSetting('delegationEngines', ['claude']); db.setSetting('delegationTokenBudget', 2)
    const workspace = db.createWorkspace('Fixture', dir, false), session = db.createSession(workspace.id, 'Fixture', 'codex')
    const turn = autoTurn(db, session.id, 'delegate only if budget remains')
    queue.notify(); await until(() => queue.isIdle())
    assert.equal(db.getTurn(turn.id).status, 'failed')
    assert.equal(children, 0)
    assert.match(db.getTurn(turn.id).error ?? '', /budget exhausted/i)
  } finally { await queue.close(); db.close(); await rm(dir, { recursive: true, force: true }) }
})

test('unknown plan usage blocks automatic child dispatch when a token budget is configured', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-native-budget-unknown-')), db = new Repository(join(dir, 'state.sqlite'))
  let children = 0
  const codex = adapter('codex', async request => ({
    content: request.prompt.startsWith('OMNIS_AUTO_PLAN') ? '{"tasks":[{"title":"One","prompt":"independent","engineId":"claude"}]}' : 'unexpected synthesis',
    usage: { inputTokens: null, cachedTokens: null, outputTokens: 0, costUsd: null },
  }))
  const claude = adapter('claude', async () => { children++; return { content: 'finding', usage } })
  const queue = new Scheduler(db, new Map([['codex', codex], ['claude', claude]]))
  try {
    db.setSetting('delegationEngines', ['claude']); db.setSetting('delegationTokenBudget', 20)
    const workspace = db.createWorkspace('Fixture', dir, false), session = db.createSession(workspace.id, 'Fixture', 'codex')
    const turn = autoTurn(db, session.id, 'delegate only with known usage')
    queue.notify(); await until(() => queue.isIdle())
    assert.equal(db.getTurn(turn.id).status, 'failed')
    assert.equal(children, 0)
    assert.match(db.getTurn(turn.id).error ?? '', /usage.*unknown|cannot be verified/i)
  } finally { await queue.close(); db.close(); await rm(dir, { recursive: true, force: true }) }
})

test('automatic delegation rechecks the current allowlist immediately before child dispatch', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-native-revoked-')), db = new Repository(join(dir, 'state.sqlite'))
  let children = 0
  const codex = adapter('codex', async request => {
    if (request.prompt.startsWith('OMNIS_AUTO_PLAN')) db.setSetting('delegationEngines', [])
    return { content: request.prompt.startsWith('OMNIS_AUTO_PLAN') ? '{"tasks":[{"title":"One","prompt":"independent","engineId":"claude"}]}' : 'unexpected synthesis', usage }
  })
  const claude = adapter('claude', async () => { children++; return { content: 'finding', usage } })
  const queue = new Scheduler(db, new Map([['codex', codex], ['claude', claude]]))
  try {
    db.setSetting('delegationEngines', ['claude'])
    const workspace = db.createWorkspace('Fixture', dir, false), session = db.createSession(workspace.id, 'Fixture', 'codex')
    const turn = autoTurn(db, session.id, 'delegate while authorized')
    queue.notify(); await until(() => queue.isIdle())
    assert.equal(db.getTurn(turn.id).status, 'failed')
    assert.equal(children, 0)
    assert.match(db.getTurn(turn.id).error ?? '', /no longer authorized|not authorized/i)
  } finally { await queue.close(); db.close(); await rm(dir, { recursive: true, force: true }) }
})

test('optional automatic child failure preserves running siblings and dispatches one synthesis', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-native-child-failure-')), db = new Repository(join(dir, 'state.sqlite'))
  const calls: string[] = []
  let bothStarted!: () => void
  const allChildrenStarted = new Promise<void>(resolve => { bothStarted = resolve })
  const codex = adapter('codex', async request => ({
    content: request.prompt.startsWith('OMNIS_AUTO_PLAN') ? '{"tasks":[{"title":"fail","prompt":"fail this child","engineId":"claude"},{"title":"wait","prompt":"wait for cancellation","engineId":"claude"}]}' : 'unexpected synthesis', usage,
  }))
  const claude = adapter('claude', async request => {
    calls.push(request.prompt)
    if (calls.length === 2) bothStarted()
    if (request.prompt.includes('fail this child')) { await allChildrenStarted; throw new Error('fixture child failed') }
    await allChildrenStarted
    assert.equal(request.signal.aborted, false)
    return { content: 'Independent checked finding', usage }
  })
  const queue = new Scheduler(db, new Map([['codex', codex], ['claude', claude]]))
  try {
    db.setSetting('delegationEngines', ['claude'])
    const workspace = db.createWorkspace('Fixture', dir, false), session = db.createSession(workspace.id, 'Fixture', 'codex')
    const turn = autoTurn(db, session.id, 'fail closed on child error')
    queue.notify(); await until(() => queue.isIdle())
    assert.equal(db.getTurn(turn.id).status, 'completed')
    assert.equal(calls.length, 2)
    const detail = db.collaboration(turn.id)
    assert.equal(detail.stages.filter(stage => stage.kind === 'synthesis').length, 1)
    assert.equal(detail.stages.filter(stage => stage.kind === 'child' && stage.status === 'completed').length, 1)
    assert.ok(detail.stages.every(stage => !['queued', 'running'].includes(stage.status)))
  } finally { await queue.close(); db.close(); await rm(dir, { recursive: true, force: true }) }
})

test('cancelling automatic delegation aborts children and settles its stage tree', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-native-child-cancel-')), db = new Repository(join(dir, 'state.sqlite'))
  let children = 0, aborted = 0
  const codex = adapter('codex', async request => ({
    content: request.prompt.startsWith('OMNIS_AUTO_PLAN') ? '{"tasks":[{"title":"One","prompt":"wait one","engineId":"claude"},{"title":"Two","prompt":"wait two","engineId":"claude"}]}' : 'unexpected synthesis', usage,
  }))
  const claude = adapter('claude', async request => {
    children++
    await new Promise<never>((_, reject) => request.signal.addEventListener('abort', () => { aborted++; reject(request.signal.reason) }, { once: true }))
    throw new Error('child was not cancelled')
  })
  const queue = new Scheduler(db, new Map([['codex', codex], ['claude', claude]]))
  try {
    db.setSetting('delegationEngines', ['claude'])
    const workspace = db.createWorkspace('Fixture', dir, false), session = db.createSession(workspace.id, 'Fixture', 'codex')
    const turn = autoTurn(db, session.id, 'cancel after children start')
    queue.notify(); await until(() => children === 2)
    await queue.cancel(turn.id)
    assert.equal(db.getTurn(turn.id).status, 'cancelled')
    assert.equal(aborted, 2)
    const detail = db.collaboration(turn.id)
    assert.equal(detail.stages.some(stage => stage.kind === 'synthesis'), false)
    assert.ok(detail.stages.every(stage => !['queued', 'running'].includes(stage.status)))
  } finally { await queue.close(); db.close(); await rm(dir, { recursive: true, force: true }) }
})
