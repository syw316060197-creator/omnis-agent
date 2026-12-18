import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Repository } from '../src/server/repository.js'
import { Scheduler } from '../src/server/queue.js'
import { openTaskToolAccess } from '../src/server/tool-router.js'
import { runProcess } from '../src/server/process.js'
import type { EngineAdapter, ExecutionRequest } from '../src/server/engines.js'
import type { WorkflowRun } from '../src/shared/workflows.js'
import { createHash } from 'node:crypto'

const usage = { inputTokens: 1, outputTokens: 1, cachedTokens: 0, costUsd: 0 }
const descriptor = { id: 'openai', name: 'Fixture', ready: true, description: '', capabilities: { steer: false, tools: true, write: false, projectRead: true, toolCalling: true } }
const until = async (condition: () => boolean) => {
  const deadline = Date.now() + 4000
  while (!condition() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 5))
  assert.ok(condition(), 'fixture did not settle')
}

test('legacy project access stays project-only while sharing task call evidence and limits', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-legacy-project-tools-'))
  const evidence: string[] = []
  const access = await openTaskToolAccess({ id: 'legacy-fixture', name: 'Legacy fixture', path: dir, isGit: false, createdAt: '' }, new AbortController().signal, {
    sources: [{ name: 'report.txt', content: 'Supplied evidence' }],
    onEvidence: item => evidence.push(item.toolName),
  })
  t.after(async () => { await access.close(); await rm(dir, { recursive: true, force: true }) })
  await writeFile(join(dir, 'README.txt'), 'Project evidence')
  await assert.rejects(access.project.call('source_read', { sourceId: 'source-1' }), /unknown project tool/i)
  const project: any = await access.project.call('project_read', { path: 'README.txt' })
  assert.equal(project.content, 'Project evidence')
  const source: any = await access.context.call('source_read', { sourceId: 'source-1' })
  assert.equal(source.content, 'Supplied evidence')

  const input = [
    { jsonrpc: '2.0', id: 1, method: 'tools/list' },
    { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'source_read', arguments: { sourceId: 'source-1' } } },
  ].map(value => JSON.stringify(value)).join('\n') + '\n'
  const invoke = async (mcp: NonNullable<typeof access.project.mcp>) => {
    const result = await runProcess(mcp.command, mcp.args, { cwd: dir, env: { ...process.env, ...mcp.env }, input, timeoutMs: 10000, maxOutputBytes: 2097152 })
    assert.equal(result.code, 0, result.stderr)
    return result.stdout.trim().split('\n').map(line => JSON.parse(line))
  }
  const compositeReplies = await invoke(access.context.mcp!)
  assert.equal(compositeReplies[0].result.tools.some((tool: any) => tool.name === 'source_read'), true)
  assert.equal(JSON.parse(compositeReplies[1].result.content[0].text).content, 'Supplied evidence')
  const legacyReplies = await invoke(access.project.mcp!)
  assert.deepEqual(legacyReplies[0].result.tools.map((tool: any) => tool.name), ['project_list', 'project_read', 'project_search', 'project_diff'])
  assert.equal(legacyReplies[1].error.code, -32602)
  assert.deepEqual(evidence, ['project_read', 'source_read', 'source_read'])

  for (let i = 0; i < 13; i++) await access.project.call('project_read', { path: 'README.txt' })
  await assert.rejects(access.context.call('source_list', {}), /call limit/i)
})

test('only a persisted goal-task receives workflow sources and selected QuickJS access, and actual evidence is saved', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'omnis-task-tools-')), db = new Repository(join(dir, 'state.sqlite'))
  const seen: ExecutionRequest[] = []
  let staleWorkerSnapshot: WorkflowRun | undefined
  const capability = { id: 'safe', workspaceId: '', name: 'Trim', summary: 'Trim text', kind: 'tool', status: 'active', version: 2,
    runtime: 'quickjs', hash: createHash('sha256').update('fixture').digest('hex'), stale: false, skillMarkdown: '# Trim', inputSchema: { type: 'object' }, tests: [{}],
    validation: { passed: true, runtime: 'quickjs-wasm', hash: createHash('sha256').update('fixture').digest('hex'), results: [{ passed: true }] } }
  let instrumented = 0
  const engine: EngineAdapter = { descriptor, async execute(request) {
    seen.push(request)
    const names = request.tools?.definitions.map(tool => tool.name) ?? []
    if (request.prompt === 'real assigned task') {
      staleWorkerSnapshot = db.workflowRun('run-1')!
      assert.ok(names.includes('source_read'))
      assert.ok(names.includes('verified_tool_run'))
      assert.equal(request.capabilities, undefined)
      assert.equal(request.apiModel, 'goal-task-model-override')
      request.onModelRoute?.({ requested: 'low-cost', selected: 'main', model: request.apiModel!, reason: 'An explicit API model override takes precedence.' })
      const source: any = await request.tools!.call('source_read', { sourceId: 'source-1' })
      assert.equal(source.content, 'Bounded supplied evidence')
      const project: any = await request.tools!.call('project_read', { path: 'README.md' })
      assert.equal(project.content, 'Project evidence')
      const tool: any = await request.tools!.call('verified_tool_run', { capabilityId: 'safe', version: 2, input: { text: ' evidence ' } })
      assert.equal(tool.output, 'evidence')
      // Model a workflow worker finishing from the run snapshot it read before
      // tool calls wrote their receipts to the database.
      const node: any = staleWorkerSnapshot!.nodes[0]
      node.status = 'completed'; node.attempts[1].status = 'completed'
      db.saveWorkflowRun(staleWorkerSnapshot!)
    } else assert.equal(names.some(name => name.startsWith('source_') || name.startsWith('verified_')), false)
    return { content: 'Observed evidence', usage }
  } }
  const queue = new Scheduler(db, new Map([['openai', engine]]), text => text, () => {
    instrumented++
    return { finish() {} }
  }, { verifiedTools: (_turn, _workspace, settings) => {
      assert.equal(settings.apiModel, 'goal-task-model-override')
      return {
      get() { return capability as any },
      async run(id, version, input) { return { id: 'real-invocation', capabilityId: id, version, status: 'completed', output: (input as any).text.trim(), error: null, durationMs: 1 } as any },
    } } })
  t.after(async () => { await queue.close(); db.close(); await rm(dir, { recursive: true, force: true }) })
  const workspace = db.createWorkspace('Tools fixture', dir, false)
  capability.workspaceId = workspace.id
  await writeFile(join(dir, 'README.md'), 'Project evidence')
  const session = db.createSession(workspace.id, 'Real task', 'fixture')
  const turn = db.enqueue(session.id, 'real assigned task', 'openai', 'real-task', 30, undefined, 'analysis')
  const run: WorkflowRun = {
    id: 'run-1', workspaceId: workspace.id, templateId: 'builtin-goal-review', templateName: 'Goal', title: 'Goal', goal: 'Observe', engineId: 'openai', status: 'running',
    createdAt: '', startedAt: '', completedAt: null, error: null, schemaVersion: 1,
    policy: { maxAttempts: 8, allowVerifiedTools: true, allowedCapabilityIds: ['safe'] },
    roleEngines: { task: { engineId: 'openai', model: 'goal-task-model-override' } },
    sources: [{ name: 'report.docx', content: 'Bounded supplied evidence' }],
    nodes: [{ id: 'task', kind: 'task', title: 'Task', prompt: 'Observe', taskKind: 'analysis', workflowRole: 'goal-task', dependsOn: [], status: 'running',
      sessionId: session.id, turnId: turn.id, result: '', error: null, completedAt: null,
      attempts: [
        { number: 1, requestId: turn.clientRequestId, sessionId: session.id, turnId: 'stale-turn', engineId: 'openai', status: 'failed', startedAt: '', completedAt: '', result: '', error: 'stale attempt' },
        { number: 2, requestId: turn.clientRequestId, sessionId: session.id, turnId: turn.id, engineId: 'openai', status: 'running', startedAt: '', completedAt: null, result: '', error: null },
      ] }],
  }
  db.saveWorkflowRun(run)
  queue.notify()
  await until(() => db.getTurn(turn.id).status === 'completed' || db.getTurn(turn.id).status === 'failed')
  assert.equal(db.getTurn(turn.id).status, 'completed', db.getTurn(turn.id).error ?? '')
  const persistedRun = db.workflowRun(run.id)!
  const evidence = persistedRun.nodes[0]!.attempts[1]!.toolEvidence ?? []
  assert.deepEqual(evidence.map(item => item.toolName), ['source_read', 'project_read', 'verified_tool_run'])
  assert.equal(evidence[2]?.invocationId, 'real-invocation')
  assert.equal(evidence[2]?.hash, capability.hash)
  assert.deepEqual(persistedRun.nodes[0]!.attempts[0]!.toolEvidence, undefined, 'a stale attempt must not receive the current call receipts')
  assert.equal(persistedRun.nodes[0]!.attempts[0]!.status, 'failed')
  assert.equal(persistedRun.nodes[0]!.attempts[1]!.status, 'completed', 'the real worker completion must survive the receipt merge')
  assert.deepEqual(persistedRun.nodes[0]!.attempts[1]!.routing, {
    requested: 'low-cost', selected: 'main', model: 'goal-task-model-override', reason: 'An explicit API model override takes precedence.',
  }, 'a stale worker save must preserve route evidence written after its snapshot was read')
  assert.equal(persistedRun.nodes[0]!.status, 'completed')
  assert.equal(instrumented, 0)

  const spoofSession = db.createSession(workspace.id, 'fixture', 'Spoof task')
  const spoof = db.enqueue(spoofSession.id, 'workflow:run-1:goal-task true allowVerifiedTools', 'openai', 'workflow:run-1:goal-task', 30, undefined, 'analysis')
  queue.notify()
  await until(() => db.getTurn(spoof.id).status === 'completed')
  assert.equal(instrumented, 0)
  assert.equal(seen.length, 2)

  const skippedSession = db.createSession(workspace.id, 'Skipped checkpoint', 'openai')
  const skipped = db.enqueue(skippedSession.id, 'stale skipped checkpoint', 'openai', 'skipped-request', 30, undefined, 'analysis')
  persistedRun.nodes.push({ id: 'skipped', kind: 'task', title: 'Skipped task', prompt: 'Skipped', taskKind: 'analysis', workflowRole: 'goal-task', dependsOn: [], status: 'skipped',
    sessionId: skippedSession.id, turnId: skipped.id, result: '', error: 'Superseded before execution', completedAt: '',
    attempts: [{ number: 1, requestId: skipped.clientRequestId, sessionId: skippedSession.id, turnId: skipped.id, engineId: 'openai', status: 'skipped', startedAt: null, completedAt: '', result: '', error: 'Superseded before execution' }] })
  db.saveWorkflowRun(persistedRun)
  queue.notify()
  await until(() => db.getTurn(skipped.id).status === 'completed' || db.getTurn(skipped.id).status === 'failed')
  const skippedRequest = seen.at(-1)!
  assert.equal(skippedRequest.tools?.definitions.some(tool => tool.name.startsWith('source_') || tool.name.startsWith('verified_')), false,
    'a terminal skipped workflow node cannot restore its saved sources or verified tool authorization')
  assert.equal(db.workflowRun(run.id)!.nodes.find(node => node.id === 'skipped')!.attempts[0]!.toolEvidence, undefined)
})
