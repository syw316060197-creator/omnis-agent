import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Repository } from '../src/server/repository.js'
import { Archivist } from '../src/server/archivist/index.js'
import { memoryContent, redactDocument, validateDocument } from '../src/server/archivist/document.js'

test('Archivist persists source-linked constraints, failures and follow-up tasks and redacts every layer', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'omnis-memory-layers-'))
  const repository = new Repository(join(directory, 'test.sqlite'))
  const workspace = repository.createWorkspace('Layer fixture', directory, false)
  const session = repository.createSession(workspace.id, 'Layer fixture', 'openai')
  const turn = repository.enqueue(session.id, 'Keep data local. Importer failed; add a test.', 'openai', 'fixture')
  repository.claimNext(); repository.finish(turn.id, 'completed', 'Keep data local; the importer needs a regression test.')
  const document = { summary: 'Importer review.', decisions: [], constraints: ['Keep fixture-secret local.'], failures: ['Importer dropped filenames.'], tasks: ['Add importer regression coverage.'], pitfalls: [], tools: [], changedFiles: [] }
  const service = await Archivist.open({ repository, intervalMs: 0, isIdle: () => true, redact: text => text.replaceAll('fixture-secret', '[redacted]'), generate: async () => ({ content: JSON.stringify(document) }) })
  try {
    service.remember(session.id); await service.tick()
    const memory = repository.memories(workspace.id)[0]!
    assert.ok(memory, service.overview(workspace.id).jobs[0]?.error ?? 'No memory was published')
    assert.match(memory.content, /constraints:\n- Keep \[redacted\] local/)
    assert.match(memory.content, /failures:\n- Importer dropped filenames/)
    assert.match(memory.content, /tasks:\n- Add importer regression coverage/)
    assert.equal(memory.sourceSessionId, session.id)
    assert.equal(JSON.stringify(memory).includes('fixture-secret'), false)
    assert.throws(() => validateDocument(JSON.stringify({ ...document, constraints: ['x', 'x'] }), repository.archivistSource(session.id), 10000), /duplicate/i)
    assert.match(memoryContent(redactDocument(document, text => text.replaceAll('fixture-secret', '[redacted]'))), /\[redacted\]/)
  } finally { await service.close(); repository.close(); await rm(directory, { recursive: true, force: true }) }
})

test('Archivist accepts and redacts stable preferences as a first-class source-linked layer', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'omnis-memory-preferences-'))
  const repository = new Repository(join(directory, 'test.sqlite'))
  const workspace = repository.createWorkspace('Preferences', directory, false)
  const session = repository.createSession(workspace.id, 'Reports', 'openai')
  const turn = repository.enqueue(session.id, '以后周报按进度、风险、下周计划来写。', 'openai', 'report-preference')
  repository.claimNext(); repository.finish(turn.id, 'completed', '以后将采用这个周报结构。')
  const service = await Archivist.open({ repository, intervalMs: 0, isIdle: () => true, redact: text => text.replaceAll('fixture-secret', '[redacted]'), generate: async () => ({ content: JSON.stringify({ summary: '周报写作偏好。', decisions: [], preferences: ['周报按进度、风险、下周计划来写；fixture-secret。'], pitfalls: [], tools: [], changedFiles: [] }) }) })
  try {
    const job = service.remember(session.id)
    await service.tick()
    const memory = repository.memories(workspace.id)[0]
    assert.ok(memory, repository.archivistJob(job.id).error ?? 'No preference was saved')
    assert.match(memory.content, /preferences:\n- 周报按进度、风险、下周计划来写；\[redacted\]/)
    assert.deepEqual(memory.structured?.preferences, ['周报按进度、风险、下周计划来写；[redacted]。'])
    assert.equal(memory.sourceSessionId, session.id)
    assert.equal(JSON.stringify(memory).includes('fixture-secret'), false)
  } finally { await service.close(); repository.close(); await rm(directory, { recursive: true, force: true }) }
})
