import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Repository } from '../src/server/repository.js'
import { MemoryKnowledge } from '../src/server/memory-knowledge.js'
import { Archivist } from '../src/server/archivist/index.js'
import { parseMemoryDirective } from '../src/shared/memory-directives.js'

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-memory-lifetime-'))
  const repository = new Repository(join(dir, 'state.sqlite'))
  const workspace = repository.createWorkspace('Project', dir, false)
  const session = repository.createSession(workspace.id, 'First', 'openai')
  const source = repository.enqueue(session.id, '周报先写进度。', 'openai', 'source')
  repository.claimNext(); repository.finish(source.id, 'completed', '周报先写进度。')
  const message = [...repository.exportMessages(session.id)].find(item => item.role === 'user')!
  const memory = repository.createMemory(session.id, '周报排序', '周报先写进度。', message.id)
  const open = () => new MemoryKnowledge({ repository, createRecipe: async () => ({ id: 'unused' }) })
  const service = open()
  return { dir, repository, workspace, session, memory, message, service, open, async close() { repository.close(); await rm(dir, { recursive: true, force: true }) } }
}

test('temporary corrections bind once to a task, survive retries and restart, and never reach the next task', async () => {
  const f = await fixture()
  try {
    f.service.setTaskRecall(f.workspace.id, f.session.id, f.memory.id, { correction: '这次周报先写风险。' })
    const first = f.repository.enqueue(f.session.id, '写周报', 'openai', 'first')
    f.service.claimTaskRecall(f.workspace.id, f.session.id, first.id)
    assert.match(f.service.context(f.workspace.id, '周报', f.session.id, first.id), /这次周报先写风险/)
    assert.deepEqual(f.service.taskRecall(f.workspace.id, f.session.id).entries, [])
    f.repository.claimNext(); f.repository.finish(first.id, 'failed', '')
    const retry = f.repository.retry(first.id, 'retry')
    const reopened = f.open()
    reopened.claimTaskRecall(f.workspace.id, f.session.id, retry.id)
    assert.match(reopened.context(f.workspace.id, '周报', f.session.id, retry.id), /这次周报先写风险/)
    const next = f.repository.enqueue(f.session.id, '再写周报', 'openai', 'next')
    reopened.claimTaskRecall(f.workspace.id, f.session.id, next.id)
    const nextContext = reopened.context(f.workspace.id, '周报', f.session.id, next.id)
    assert.match(nextContext, /周报先写进度/)
    assert.equal(nextContext.includes('这次周报先写风险'), false)
    assert.equal(reopened.context(f.workspace.id, '周报', f.session.id).includes('这次周报先写风险'), false)
  } finally { await f.close() }
})

test('claimed task selections cannot be consumed by another session or foreign workspace', async () => {
  const f = await fixture()
  try {
    const other = f.repository.createSession(f.workspace.id, 'Other', 'openai')
    const turn = f.repository.enqueue(other.id, '写周报', 'openai', 'other')
    f.service.setTaskRecall(f.workspace.id, f.session.id, f.memory.id, { correction: '只对本次生效。' })
    assert.throws(() => f.service.claimTaskRecall(f.workspace.id, f.session.id, turn.id), /session|任务|对话/i)
    assert.equal(f.service.taskRecall(f.workspace.id, f.session.id).entries.length, 1)
    assert.equal(f.service.context(f.workspace.id, '周报', other.id, turn.id).includes('只对本次生效'), false)
  } finally { await f.close() }
})

test('long term correction and forgetting have durable receipts and can be undone without altering source history', async () => {
  const f = await fixture()
  try {
    const corrected = f.service.correct(f.memory.id, { workspaceId: f.workspace.id, content: '周报先写风险。', requestId: 'correct-once' })
    assert.equal(corrected.content, '周报先写风险。')
    assert.match(f.open().context(f.workspace.id, '周报'), /周报先写风险/)
    assert.equal(f.open().context(f.workspace.id, '周报').includes('周报先写进度'), false)
    f.service.correct(f.memory.id, { workspaceId: f.workspace.id, content: '周报先写风险。', requestId: 'correct-once' })
    assert.equal(f.service.history(f.workspace.id, f.memory.id).length, 1)
    f.service.forget(f.memory.id, { workspaceId: f.workspace.id, requestId: 'forget-once' })
    assert.equal(f.open().context(f.workspace.id, '周报').includes('周报先写风险'), false)
    assert.equal(f.repository.memories(f.workspace.id)[0]?.sourceMessageId, f.message.id)
    const restored = f.service.restore(f.memory.id, { workspaceId: f.workspace.id, requestId: 'restore-once' })
    assert.equal(restored.content, '周报先写风险。')
    assert.equal(f.service.history(f.workspace.id, f.memory.id).length, 3)
    assert.equal([...f.repository.exportMessages(f.session.id)][0]?.content, '周报先写进度。')
  } finally { await f.close() }
})

test('task and durable corrections never recall a stale statement embedded in the old title', async () => {
  const f = await fixture()
  try {
    f.repository.updateMemory(f.memory.id, { title: '周报必须先写进度。' })
    f.service.setTaskRecall(f.workspace.id, f.session.id, f.memory.id, { correction: '这次周报先写风险。' })
    const turn = f.repository.enqueue(f.session.id, '写周报', 'openai', 'title-correction')
    f.service.claimTaskRecall(f.workspace.id, f.session.id, turn.id)
    assert.equal(f.service.context(f.workspace.id, '周报', f.session.id, turn.id).includes('必须先写进度'), false)
    f.service.correct(f.memory.id, { workspaceId: f.workspace.id, content: '周报应当先写风险。' })
    assert.equal(f.open().context(f.workspace.id, '周报').includes('必须先写进度'), false)
  } finally { await f.close() }
})

test('retrying the same undo receipt does not undo the undo or conflict', async () => {
  const f = await fixture()
  try {
    f.service.correct(f.memory.id, { workspaceId: f.workspace.id, content: '周报先写风险。' })
    const first = f.service.undo(f.memory.id, { workspaceId: f.workspace.id, requestId: 'undo-once' })
    const duplicate = f.open().undo(f.memory.id, { workspaceId: f.workspace.id, requestId: 'undo-once' })
    assert.equal(duplicate.lifecycle?.revisionId, first.lifecycle?.revisionId)
    assert.equal(duplicate.content, '周报先写进度。')
    assert.equal(f.service.history(f.workspace.id, f.memory.id).length, 2)
  } finally { await f.close() }
})

test('forgetting blocks old source regeneration and invalidation fences an already claimed task', async () => {
  const f = await fixture()
  let calls = 0
  const archivist = await Archivist.open({ repository: f.repository, intervalMs: 0, isIdle: () => true, generate: async () => { calls++; return { content: JSON.stringify({ summary: '周报先写进度。', decisions: ['周报先写进度。'], pitfalls: [], tools: [], changedFiles: [] }) } } })
  try {
    f.service.forget(f.memory.id, { workspaceId: f.workspace.id })
    assert.throws(() => archivist.remember(f.session.id), /忘记|撤回|停用|source|来源/i)
    await archivist.tick()
    assert.equal(calls, 0)
    f.service.restore(f.memory.id, { workspaceId: f.workspace.id })
    const task = f.repository.enqueue(f.session.id, '周报', 'openai', 'invalidate')
    f.service.setTaskRecall(f.workspace.id, f.session.id, f.memory.id, { correction: '这次先写风险。' })
    f.service.claimTaskRecall(f.workspace.id, f.session.id, task.id)
    f.service.invalidateSource({ workspaceId: f.workspace.id, sourceMessageId: f.message.id, reason: '来源授权已撤回' })
    assert.equal(f.service.context(f.workspace.id, '周报', f.session.id, task.id).includes('这次先写风险'), false)
    assert.equal(f.service.discover(f.workspace.id).candidates.length, 0)
  } finally { await archivist.close(); await f.close() }
})

test('explicit chat memory directives execute locally with scope and duplicate request protection', async () => {
  const f = await fixture()
  try {
    const input = { workspaceId: f.workspace.id, sessionId: f.session.id, messageId: f.message.id, text: '记住：这个项目以后的周报先写风险。', requestId: 'directive-one' }
    const saved = f.service.executeDirective(input)
    assert.equal(saved.handled, true)
    assert.equal(saved.action, 'remember')
    assert.equal(f.service.executeDirective(input).memoryId, saved.memoryId)
    assert.match(f.service.context(f.workspace.id, '周报'), /这个项目以后的周报先写风险/)
    const count = f.repository.memories().length
    assert.equal(f.service.executeDirective({ ...input, text: '解释一下记忆是什么？', requestId: 'ordinary' }).handled, false)
    assert.equal(f.repository.memories().length, count)
    const foreign = f.repository.createWorkspace('Foreign', join(f.dir, 'other'), false)
    assert.equal(f.service.context(foreign.id, '周报').includes('周报先写风险'), false)
  } finally { await f.close() }
})

test('ordinary requests and quoted memory examples never mutate memory', () => {
  for (const text of ['这个项目以后怎么部署？', '这个项目以后该怎么部署', '忘记密码怎么办', '忘记密码', '停用定时任务', '停止使用这个模型', '停用自动整理', '更正报告里的金额改为 300 元', '记住：比如周报先写风险', '“记住：周报先写风险。”', '记住：这次周报先写风险', '以后周报怎么写', '以后周报按什么格式来写', '以后每天九点提醒我', '以后周报按进度、风险、下周计划来写吗']) {
    const parsed = parseMemoryDirective(text)
    assert.ok(parsed === null || parsed.action === 'temporary', `Unexpected durable directive: ${text}`)
  }
  assert.equal(parseMemoryDirective('记住：我的个人偏好是使用简短句子。')?.scope, 'personal')
  assert.equal(parseMemoryDirective('这个项目以后的周报先写风险。')?.action, 'remember')
})

test('a natural durable report preference is recorded locally for the current project', async () => {
  const f = await fixture()
  try {
    const text = '以后周报按进度、风险、下周计划来写'
    assert.deepEqual(parseMemoryDirective(text), { action: 'remember', scope: 'workspace', text })
    const saved = f.service.executeDirective({ workspaceId: f.workspace.id, sessionId: f.session.id, text, requestId: 'natural-preference' })
    assert.equal(saved.handled, true)
    assert.equal(saved.action, 'remember')
    const stored = f.open().memories(f.workspace.id).find(memory => memory.id === saved.memoryId)!
    assert.equal(stored.content, text)
    assert.equal(stored.curation?.layer, 'preference')
    const nextSession = f.repository.createSession(f.workspace.id, 'New report', 'openai')
    assert.match(f.open().context(f.workspace.id, '周报', nextSession.id), /按进度、风险、下周计划来写/)
    const foreign = f.repository.createWorkspace('Foreign', join(f.dir, 'foreign'), false)
    assert.equal(f.open().context(foreign.id, '周报').includes(text), false)
  } finally { await f.close() }
})

test('ordinary forgetfulness, service controls and mixed work requests remain ordinary chat', () => {
  for (const text of ['忘记保存文件了', '停用记忆整理员', '以后周报按进度、风险、下周计划来写，今天先帮我写一份']) assert.equal(parseMemoryDirective(text), null, text)
})

test('explicit memory selectors identify a record without treating the memory marker as its title', async () => {
  const f = await fixture()
  try {
    const stopped = f.service.executeDirective({ workspaceId: f.workspace.id, sessionId: f.session.id, text: '停用记忆：周报排序', requestId: 'stop-explicit' })
    assert.equal(stopped.memoryId, f.memory.id)
    assert.equal(f.open().memories(f.workspace.id)[0]?.lifecycle?.status, 'forgotten')
    const restored = f.service.executeDirective({ workspaceId: f.workspace.id, sessionId: f.session.id, text: '恢复记忆：周报排序', requestId: 'restore-explicit' })
    assert.equal(restored.memoryId, f.memory.id)
    const corrected = f.service.executeDirective({ workspaceId: f.workspace.id, sessionId: f.session.id, text: '更正记忆：周报排序改为周报先写风险。', requestId: 'correct-explicit' })
    assert.equal(corrected.memoryId, f.memory.id)
    assert.match(f.open().context(f.workspace.id, '周报'), /周报先写风险/)
  } finally { await f.close() }
})

test('empty recall still fences old native context and marks one-task instructions expired', async () => {
  const f = await fixture()
  try {
    f.service.setTaskRecall(f.workspace.id, f.session.id, f.memory.id, { excluded: true })
    const turn = f.repository.enqueue(f.session.id, '写周报', 'openai', 'exclude-all')
    f.service.claimTaskRecall(f.workspace.id, f.session.id, turn.id)
    const context = f.open().context(f.workspace.id, '周报', f.session.id, turn.id)
    assert.match(context, /本任务.*召回/)
    assert.match(context, /仅这次|仅本次/)
    assert.match(context, /不.*沿用|不得沿用/)
    assert.equal(context.includes('周报先写进度'), false)
  } finally { await f.close() }
})

test('forgotten personal preferences remain findable for restoration without entering task recall', async () => {
  const f = await fixture()
  try {
    f.service.curate(f.memory.id, { workspaceId: f.workspace.id, scope: 'personal', layer: 'preference' })
    f.service.forget(f.memory.id, { workspaceId: f.workspace.id })
    const foreign = f.repository.createWorkspace('Foreign', join(f.dir, 'foreign'), false)
    assert.equal(f.open().search(foreign.id, '', 10, 'personal')[0]?.id, f.memory.id)
    assert.equal(f.open().search(foreign.id, '周报', 10, 'personal')[0]?.lifecycle?.status, 'forgotten')
    assert.equal(f.open().context(foreign.id, '周报').includes('周报先写进度'), false)
    f.open().restore(f.memory.id, { workspaceId: foreign.id, scope: 'personal' })
    assert.equal(f.open().search(foreign.id, '周报', 10, 'personal')[0]?.lifecycle?.status, 'active')
  } finally { await f.close() }
})

test('withdrawal marks existing candidates stale and blocks late background publication', async () => {
  const f = await fixture()
  let unblock!: (value: { content: string }) => void
  const pending = new Promise<{ content: string }>(resolve => { unblock = resolve })
  let started!: () => void
  const entered = new Promise<void>(resolve => { started = resolve })
  const service = await Archivist.open({ repository: f.repository, intervalMs: 0, isIdle: () => true, generate: async () => { started(); return pending } })
  try {
    f.service.correct(f.memory.id, { workspaceId: f.workspace.id, content: 'Use idempotent local writes before enabling project automation.' })
    f.service.curate(f.memory.id, { workspaceId: f.workspace.id, layer: 'decision' })
    const second = f.repository.createSession(f.workspace.id, 'Second evidence', 'openai')
    const other = f.repository.createMemory(second.id, 'Local writes', 'Use idempotent local writes before enabling project automation.', null)
    f.service.curate(other.id, { workspaceId: f.workspace.id, layer: 'decision' })
    const candidate = f.service.discover(f.workspace.id).candidates[0]!
    assert.ok(candidate)
    f.service.forget(f.memory.id, { workspaceId: f.workspace.id })
    assert.equal(f.service.overview(f.workspace.id).candidates.find(item => item.id === candidate.id)?.stale, true)
    const third = f.repository.createSession(f.workspace.id, 'Late background', 'openai')
    const task = f.repository.enqueue(third.id, 'Summarize local configuration.', 'openai', 'late-source')
    f.repository.claimNext(); f.repository.finish(task.id, 'completed', 'A completed summary.')
    const local = f.repository.createMemory(third.id, 'Late source', 'Local configuration.', null)
    const job = service.remember(third.id), running = service.tick()
    await entered
    f.service.forget(local.id, { workspaceId: f.workspace.id })
    unblock({ content: JSON.stringify({ summary: 'Local configuration.', decisions: [], pitfalls: [], tools: [], changedFiles: [] }) })
    await running
    assert.equal(f.repository.archivistJob(job.id).status, 'interrupted')
    assert.equal(f.repository.memories(f.workspace.id).filter(item => item.autoGenerated).length, 0)
  } finally { unblock?.({ content: '{}' }); await service.close(); await f.close() }
})
