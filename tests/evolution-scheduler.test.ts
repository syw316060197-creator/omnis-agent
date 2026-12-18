import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Repository } from '../src/server/repository.js'
import { Scheduler } from '../src/server/queue.js'
import { unknownUsage } from '../src/server/errors.js'
import type { EngineAdapter } from '../src/server/engines.js'

test('scheduler instruments the actual turn, forwards capability context and finalizes cancellation once', async () => {
  const root = await mkdtemp(join(tmpdir(), 'omnis-evolution-scheduler-'))
  const repository = new Repository(join(root, 'state.sqlite'))
  const workspace = repository.createWorkspace('Fixture', root, false)
  const session = repository.createSession(workspace.id, 'Fixture', 'fixture')
  const sequence: string[] = []
  let started!: () => void
  const ready = new Promise<void>(resolve => { started = resolve })
  const adapter: EngineAdapter = { descriptor: { id: 'fixture', name: 'Fixture', description: '', ready: true, capabilities: { tools: true, write: false, steer: false } }, async execute(request) {
    sequence.push('engine')
    assert.equal(request.capabilities?.catalog, 'available recipe')
    started()
    await new Promise<void>(resolve => request.signal.addEventListener('abort', () => resolve(), { once: true }))
    return { content: 'Late result after cancellation', usage: unknownUsage() }
  } }
  const scheduler = new Scheduler(repository, new Map([['fixture', adapter]]), value => value, (turn, selectedWorkspace, signal) => {
    assert.equal(selectedWorkspace.id, workspace.id)
    assert.equal(signal.aborted, false)
    sequence.push(`begin:${turn.id}`)
    return { capabilities: { catalog: 'available recipe', async call() { return [] } }, finish(final) { sequence.push(`finish:${final.status}`) } }
  })
  try {
    const turn = repository.enqueue(session.id, 'Run', 'fixture', 'request-1')
    scheduler.notify()
    await Promise.race([ready, new Promise((_, reject) => setTimeout(() => reject(new Error(`No instrumentation: ${sequence.join(',')}`)), 1000))])
    await scheduler.cancel(turn.id)
    assert.equal(repository.getTurn(turn.id).status, 'cancelled')
    assert.deepEqual(sequence, [`begin:${turn.id}`, 'engine', 'finish:cancelled'])
    assert.equal(scheduler.isIdle(), true)
  } finally { await scheduler.close(); repository.close(); await rm(root, { recursive: true, force: true }) }
})
