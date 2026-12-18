import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Repository } from '../src/server/repository.js'
import { Schedules } from '../src/server/schedules.js'
import { Scheduler } from '../src/server/queue.js'
import type { EngineAdapter } from '../src/server/engines.js'

test('a queued schedule rechecks authorization and may use only its original verified version', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-scheduled-tools-')), db = new Repository(join(dir, 'state.sqlite'))
  const workspace = db.createWorkspace('Fixture', dir, false), session = db.createSession(workspace.id, 'Test', 'openai')
  let calls = 0, runs = 0, version = 2, valid = true
  const hash = '1'.repeat(64)
  const adapter: EngineAdapter = { descriptor: { id: 'openai', name: 'Fixture', ready: true, description: '', capabilities: { steer: false, tools: true, write: false, projectRead: true, toolCalling: true } }, async execute(request) {
    calls++
    const run = (id: string) => request.tools!.call('verified_tool_run', { capabilityId: id, version, input: {} })
    await assert.rejects(run('other'), /not authorized/)
    assert.equal((await run('bound') as any).output, 'ok')
    version++
    await assert.rejects(run('bound'), /版本|version/)
    return { content: 'Executed approved test version', usage: { inputTokens: 1, outputTokens: 1, cachedTokens: 0, costUsd: 0 } }
  } }
  const engines = new Map([['openai', adapter]])
  const schedules = new Schedules(db, engines, () => {}, { validateDependencies: () => valid ? null : '授权已撤回' })
  const queue = new Scheduler(db, engines, undefined, undefined, {
    authorizeSchedule: turn => { schedules.authorizeTurn(turn) },
    verifiedTools: () => ({
      get: id => ({ id, workspaceId: workspace.id, status: 'active', stale: false, version, kind: 'tool', runtime: 'quickjs', hash, tests: [{}], validation: { passed: true, hash, runtime: 'quickjs-wasm', results: [{ passed: true }] } } as any),
      async run(id, version) { runs++; return { id: 'receipt', capabilityId: id, version, status: 'completed', output: 'ok', error: null, durationMs: 1 } as any },
    }),
  })
  t.after(async () => { schedules.close(); await queue.close(); db.close(); await rm(dir, { recursive: true, force: true }) })
  for (const revoked of [true, false]) {
    valid = true
    const plan = schedules.create({ title: 'Test', sessionId: session.id, engineId: 'openai', taskKind: 'analysis', prompt: 'Analyze', costAcknowledged: true, startAt: new Date(Date.now()+60000).toISOString(), mode: 'once', maxRuns: 1, enabled: true, dependencies: [{ kind: 'capability', id: 'bound', version: '2' }] })
    await schedules.runDue(Date.parse(plan.startAt))
    const turn = db.detail(session.id).turns.at(-1)!
    assert.equal(turn.schedule?.id, plan.id)
    valid = !revoked
    queue.notify()
    for (let wait = 0; wait < 300 && ['queued','running'].includes(db.getTurn(turn.id).status); wait++) await new Promise(resolve => setTimeout(resolve, 10))
    const result = db.getTurn(turn.id)
    assert.equal(result.status, revoked ? 'failed' : 'completed', result.error ?? '')
    if (revoked) { assert.equal(calls, 0); assert.match(result.error!, /撤回/) }
  }
  assert.deepEqual([calls, runs], [1, 1])
})
