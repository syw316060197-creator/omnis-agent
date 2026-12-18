import test from 'node:test'
import assert from 'node:assert/strict'
import type { CapabilityDetail, EvolutionOverview, EvolutionSettings, ExecutionTrace, ToolInvocation } from '../src/shared/evolution.ts'
import { ApiError, type api } from '../src/ui/api.ts'
import { useEvolution } from '../src/ui/useEvolution.ts'
import { formatMetric, parseDraftFields, promotionBlocker, nativeApprovalBlocker, capabilityGroups } from '../src/ui/evolution.ts'

const at = '2026-12-08T00:00:00Z'
const settings: EvolutionSettings = { autoForge: false, autoPromote: false, toolsmithEngine: 'codex', minAcceptedTraces: 3, minKnownTokens: 2000, maxJobsPerDay: 2, staleDays: 30 }
function capability(id: string, workspaceId = 'a', version = 1): CapabilityDetail {
  return { id, workspaceId, name: id, summary: '', kind: 'tool', status: 'draft', version, parentId: null, traceIds: [], family: '', skillMarkdown: '# Recipe', source: 'function run(input) { return input }', inputSchema: { type: 'object' }, tests: [], hash: `hash-${version}`, validation: null, createdAt: at, updatedAt: at, lastUsedAt: null, reason: null, sourcePath: 'owned/source.js', stale: false, health: [], history: [], invocations: [] }
}
function overview(id: string): EvolutionOverview { return { traces: [], capabilities: [capability(id, id)], jobs: [], settings, runtime: 'quickjs-wasm' } }
function trace(id: string): ExecutionTrace { return { id, turnId: id, sessionId: 's', workspaceId: 'a', prompt: '用户任务', engineId: 'local', model: 'none', status: 'completed', startedAt: at, completedAt: at, durationMs: 0, usage: { inputTokens: null, outputTokens: null, cachedTokens: null, costUsd: null }, capture: 'unavailable', steps: [], feedback: 'unrated', family: '', sample: null, offeredCapabilityIds: [], error: null } }
function storage() { const data = new Map<string, string>(); return { getItem: (key: string) => data.get(key) ?? null, setItem: (key: string, value: string) => { data.set(key, value) }, removeItem: (key: string) => { data.delete(key) } } }
function harness(persisted = storage()) {
  const requests: { path: string; options: { method?: string; body?: unknown }; resolve: (value: unknown) => void; reject: (cause: unknown) => void }[] = []
  const request = ((path: string, options = {}) => new Promise((resolve, reject) => requests.push({ path, options, resolve, reject }))) as typeof api
  const state = useEvolution({ request, storage: persisted })
  state.setWorkspace('a')
  return { state, requests, persisted }
}
async function select(h: ReturnType<typeof harness>, id = 'one', value = capability(id)) { const task = h.state.selectCapability(id); h.requests.at(-1)!.resolve(value); await task }

test('a late overview and its failure cannot replace a different workspace', async () => {
  const h = harness(); const old = h.state.refresh(); h.state.setWorkspace('b'); const current = h.state.refresh()
  h.requests[0].resolve(overview('a')); await old
  assert.equal(h.state.overview.value, null); assert.equal(h.state.loading.value, true)
  h.requests[1].resolve(overview('b')); await current
  assert.equal(h.state.overview.value?.capabilities[0].workspaceId, 'b')
  const late = h.state.refresh(); h.state.setWorkspace('c'); h.requests[2].reject(new ApiError('old auth failure', 401)); await late
  assert.equal(h.state.error.value, ''); assert.equal(h.state.loading.value, false)
})

test('same capability reselection ignores an older load and does not clear the current loader', async () => {
  const h = harness(); const old = h.state.selectCapability('one'); const current = h.state.selectCapability('one')
  h.requests[0].resolve(capability('one', 'a', 1)); await old
  assert.equal(h.state.capability.value, null); assert.equal(h.state.detailLoading.value, true)
  h.requests[1].resolve(capability('one', 'a', 2)); await current
  assert.equal(h.state.capability.value?.version, 2); assert.equal(h.state.detailLoading.value, false)
})

test('a late validation cannot replace another capability or its action status', async () => {
  const h = harness(); await select(h)
  const validating = h.state.capabilityAction('validate'); const other = h.state.selectCapability('two')
  h.requests[1].resolve({ ...capability('one'), status: 'active' }); await validating
  assert.equal(h.state.capability.value, null); assert.equal(h.state.detailLoading.value, true); assert.equal(h.state.action.value, '')
  h.requests[2].resolve(capability('two')); await other
  assert.equal(h.state.capability.value?.id, 'two'); assert.equal(h.state.error.value, '')
})

test('late trace feedback cannot populate a newer trace selection', async () => {
  const h = harness(); const initial = h.state.selectTrace('first'); h.requests[0].resolve(trace('first')); await initial
  const feedback = h.state.feedbackTrace({ verdict: 'accepted', family: 'export', sample: { input: 1, expected: 2 } })
  const other = h.state.selectTrace('second'); h.requests[1].resolve({ ...trace('first'), feedback: 'accepted' }); await feedback
  assert.equal(h.state.trace.value, null); assert.equal(h.state.detailLoading.value, true)
  h.requests[2].resolve(trace('second')); await other
  assert.equal(h.state.trace.value?.feedback, 'unrated')
})

test('an uncertain run retains UUID and exact input through reload and rejection, then reconciles a receipt', async () => {
  const h = harness(); await select(h, 'one', { ...capability('one'), status: 'active' })
  const running = h.state.run('{"value":1}'); const submitted = h.requests[1].options.body as { input: unknown; clientRequestId: string }
  assert.deepEqual(submitted.input, { value: 1 }); assert.ok(submitted.clientRequestId)
  h.requests[1].reject(new TypeError('connection lost')); await running
  assert.equal(h.state.pendingRun.value?.clientRequestId, submitted.clientRequestId)
  const reloaded = harness(h.persisted); await select(reloaded, 'one', { ...capability('one'), status: 'active' })
  const retry = reloaded.state.run('{"value":1}'); assert.deepEqual(reloaded.requests[1].options.body, submitted)
  reloaded.requests[1].reject(new ApiError('rate limited', 429)); await retry
  assert.equal(reloaded.state.pendingRun.value?.clientRequestId, submitted.clientRequestId)
  const receipt: ToolInvocation = { id: 'receipt', capabilityId: 'one', workspaceId: 'a', version: 1, turnId: null, clientRequestId: submitted.clientRequestId, engineId: 'manual', model: 'none', input: { value: 1 }, output: 1, status: 'completed', error: null, durationMs: 1, createdAt: at, feedback: 'unrated' }
  await select(reloaded, 'one', { ...capability('one'), status: 'active', invocations: [receipt] })
  assert.equal(reloaded.state.pendingRun.value, null)
})

test('uncertain execution blocks edited input or a new source version without sending', async () => {
  const h = harness(); await select(h, 'one', { ...capability('one'), status: 'active' })
  const first = h.state.run('1'); h.requests[1].reject(new TypeError('offline')); await first
  await h.state.run('2'); assert.equal(h.requests.length, 2); assert.match(h.state.error.value, /尚未确认/)
  await select(h, 'one', { ...capability('one', 'a', 2), status: 'active' })
  await h.state.run('1'); assert.equal(h.requests.length, 3); assert.match(h.state.error.value, /版本/)
})

test('a late run settles its own receipt without overwriting a different selected capability', async () => {
  const h = harness(); await select(h, 'one', { ...capability('one'), status: 'active' })
  const first = h.state.run('1'); const selected = h.state.selectCapability('two')
  h.requests[1].resolve({ id: 'receipt', capabilityId: 'one', clientRequestId: 'receipt-id', output: 1 }); await first
  assert.equal(h.state.lastRun.value, null); assert.equal(h.state.detailLoading.value, true)
  h.requests[2].resolve(capability('two')); await selected
  assert.equal(h.state.capability.value?.id, 'two')
})

test('a disposed panel response preserves another uncertain run through remount and reload', async () => {
  const first = harness(); await select(first, 'one', { ...capability('one'), status: 'active' })
  const oldRun = first.state.run('1'), oldBody = first.requests[1].options.body as { clientRequestId: string }
  first.state.dispose()
  const second = harness(first.persisted); await select(second, 'two', { ...capability('two'), status: 'active' })
  const newRun = second.state.run('2'), newBody = second.requests[1].options.body as { clientRequestId: string }
  second.requests[1].reject(new TypeError('response lost')); await newRun
  first.requests[1].resolve({ id: 'old-receipt', capabilityId: 'one', clientRequestId: oldBody.clientRequestId, output: 1 }); await oldRun
  const reloaded = harness({ ...first.persisted }); await select(reloaded, 'two', { ...capability('two'), status: 'active' })
  assert.equal(reloaded.state.pendingRun.value?.clientRequestId, newBody.clientRequestId)
  assert.equal(reloaded.state.pendingRun.value?.prompt, '2')
  const persisted = JSON.parse(first.persisted.getItem('omnis.evolution.pending.v1')!) as [string, { clientRequestId: string }][]
  assert.deepEqual(persisted.map(([key, value]) => [key, value.clientRequestId]), [['run:a:two', newBody.clientRequestId]])
})

test('an old response cannot settle a newer run for the same capability after its prior receipt reconciles', async () => {
  const first = harness(); await select(first, 'one', { ...capability('one'), status: 'active' })
  const oldRun = first.state.run('1'), oldBody = first.requests[1].options.body as { clientRequestId: string }
  first.state.dispose()
  const receipt: ToolInvocation = { id: 'old-receipt', capabilityId: 'one', workspaceId: 'a', version: 1, turnId: null, clientRequestId: oldBody.clientRequestId, engineId: 'manual', model: 'none', input: 1, output: 1, status: 'completed', error: null, durationMs: 1, createdAt: at, feedback: 'unrated' }
  const second = harness(first.persisted); await select(second, 'one', { ...capability('one'), status: 'active', invocations: [receipt] })
  assert.equal(second.state.pendingRun.value, null)
  const newRun = second.state.run('2'), newBody = second.requests[1].options.body as { clientRequestId: string }
  assert.notEqual(newBody.clientRequestId, oldBody.clientRequestId)
  second.requests[1].reject(new TypeError('new response lost')); await newRun
  first.requests[1].resolve(receipt); await oldRun
  const reloaded = harness({ ...first.persisted }); await select(reloaded, 'one', { ...capability('one'), status: 'active', invocations: [receipt] })
  assert.equal(reloaded.state.pendingRun.value?.clientRequestId, newBody.clientRequestId)
  assert.equal(reloaded.state.pendingRun.value?.prompt, '2')
})

test('settings and job mutations cannot leak errors across a workspace change', async () => {
  const h = harness(); const saving = h.state.saveSettings({ ...settings, autoForge: true }); h.state.setWorkspace('b')
  h.requests[0].reject(new Error('old settings')); await saving
  assert.equal(h.state.error.value, ''); assert.equal(h.state.settings.value, null)
  const job = h.state.createJob({ kind: 'skill', traceIds: ['one'] }); h.state.setWorkspace('c'); h.requests[1].reject(new Error('old job')); await job
  assert.equal(h.state.error.value, ''); assert.equal(h.state.action.value, '')
})

test('an overview refresh can keep an open revision editor on its selected source version', async () => {
  const h = harness(); await select(h)
  const refreshing = h.state.refreshCurrent({ details: false })
  assert.equal(h.requests.length, 2, 'editing must not request replacement source details')
  h.requests[1].resolve({ ...overview('a'), capabilities: [capability('one', 'a', 2)] }); await refreshing
  assert.equal(h.state.capability.value?.version, 1)
  assert.equal(h.state.overview.value?.capabilities[0].version, 2)
})

test('a completed run reloads authoritative health and automatic melt without losing its receipt', async () => {
  const h = harness(); await select(h, 'one', { ...capability('one'), status: 'active' })
  const running = h.state.run('1'), body = h.requests[1].options.body as { clientRequestId: string }
  const receipt: ToolInvocation = { id: 'receipt', capabilityId: 'one', workspaceId: 'a', version: 1, turnId: null, clientRequestId: body.clientRequestId, engineId: 'manual', model: 'none', input: 1, output: null, status: 'failed', error: 'bad output', durationMs: 1, createdAt: at, feedback: 'unrated' }
  h.requests[1].resolve(receipt)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(h.requests.length, 3, 'run receipt must be followed by authoritative capability detail')
  assert.equal(h.requests[2].path, '/evolution/capabilities/one')
  h.requests[2].resolve({ ...capability('one'), status: 'melted', reason: 'failure threshold', invocations: [receipt] }); await running
  assert.equal(h.state.capability.value?.status, 'melted')
  assert.equal(h.state.lastRun.value?.id, 'receipt')
  assert.equal(h.state.pendingRun.value, null)
})

test('unknown metric rates retain numerator and denominator while exact zero stays zero', () => {
  assert.equal(formatMetric({ count: 0, total: 0, rate: null }), '未知（0 / 0）')
  assert.equal(formatMetric({ count: 0, total: 5, rate: 0 }), '0%（0 / 5）')
  assert.equal(formatMetric({ count: 2, total: 5, rate: 0.4 }), '40%（2 / 5）')
})

test('promotion requires passing evidence bound to the current hash and at least one trusted test', () => {
  const item = capability('one'); assert.match(promotionBlocker(item), /验证/)
  item.validation = { hash: 'old', at, passed: true, results: [{ testId: 'x', passed: true, durationMs: 1 }], historicalSamples: 1, runtime: 'quickjs-wasm' }
  assert.match(promotionBlocker(item), /更改|当前/)
  item.validation.hash = item.hash; item.validation.results = []; assert.match(promotionBlocker(item), /样本|用例/)
  item.validation.results = [{ testId: 'x', passed: true, durationMs: 1 }]; assert.equal(promotionBlocker(item), '')
})

test('manual drafts parse explicit JSON expectations without accepting forged provenance', () => {
  const parsed = parseDraftFields({ name: '格式化', summary: '', kind: 'tool', skillMarkdown: '# 使用', source: 'function run(input){return input}', schema: '{"type":"object"}', tests: '[{"name":"用户样本","input":{"a":1},"expected":{"a":1}}]' })
  assert.deepEqual(parsed.tests, [{ name: '用户样本', input: { a: 1 }, expected: { a: 1 } }])
  assert.throws(() => parseDraftFields({ name: 'x', summary: '', kind: 'tool', skillMarkdown: '', source: '', schema: '{}', tests: '[{"name":"fake","input":1,"expected":1,"provenance":"trace"}]' }), /测试|用例|字段|来源/)
})

test('native execution requires approval for the displayed version and hash', async () => {
  const item = { ...capability('one'), runtime: 'uv-python' as const }
  assert.match(nativeApprovalBlocker(item), /批准/)
  assert.match(promotionBlocker(item), /批准/)
  const approved = { ...item, nativeApproval: { version: 1, hash: 'hash-1', approvedAt: at, uvVersion: '0.4.0', pythonVersion: '3.11' } }
  assert.equal(nativeApprovalBlocker(approved), '')
  assert.match(nativeApprovalBlocker({ ...approved, hash: 'modified' }), /批准/)
  const h = harness(); await select(h, 'one', item)
  const pending = h.state.approveNative({ version: 1, hash: 'hash-1' })
  assert.equal(h.requests[1]!.path, '/evolution/capabilities/one/approve-native')
  assert.deepEqual(h.requests[1]!.options.body, { version: 1, hash: 'hash-1' })
  h.requests[1]!.resolve(approved); await pending
  assert.equal(h.state.capability.value?.nativeApproval?.hash, 'hash-1')
})

test('native approval refuses a stale displayed version without sending', async () => {
  const h = harness(); await select(h, 'one', { ...capability('one', 'a', 2), runtime: 'uv-python' })
  await h.state.approveNative({ version: 1, hash: 'hash-1' })
  assert.equal(h.requests.length, 1)
  assert.match(h.state.error.value, /版本|刷新/)
})

test('capability groups keep drafts distinct from active solid and liquid records', () => {
  const rows = [capability('draft'), { ...capability('solid'), status: 'active' as const }, { ...capability('liquid'), kind: 'skill' as const, status: 'active' as const }, { ...capability('archive'), status: 'archived' as const }]
  assert.deepEqual(capabilityGroups(rows).map(group => [group.label, group.items.map(item => item.id)]), [['液态配方', ['liquid']], ['固态工具', ['solid']], ['待审草稿', ['draft']], ['已归档', ['archive']]])
})

test('native draft parser preserves runtime without claiming JavaScript entrypoint', () => {
  const native = parseDraftFields({ name: 'Python tool', summary: '', kind: 'tool', runtime: 'uv-python', skillMarkdown: '# recipe', source: '# /// script\n# requires-python = ">=3.11"\n# ///\nimport sys', schema: '{"type":"object"}', tests: '[]' })
  assert.equal(native.runtime, 'uv-python')
  assert.throws(() => parseDraftFields({ name: 'x', summary: '', kind: 'tool', runtime: 'unsafe' as never, skillMarkdown: '', source: 'x', schema: '{"type":"object"}', tests: '[]' }), /运行时/)
})
test('native draft tests and source accept their larger runtime budget but QuickJS remains bounded', () => {
  const fields = { name: 'Budget', summary: '', kind: 'tool' as const, runtime: 'uv-python' as const, skillMarkdown: '# recipe', source: '#'.repeat(70000), schema: '{"type":"string"}', tests: JSON.stringify([{ name: 'large', input: 'a'.repeat(70000), expected: 'b'.repeat(70000) }]) }
  assert.equal(parseDraftFields(fields).tests?.[0]?.input, 'a'.repeat(70000))
  assert.throws(() => parseDraftFields({ ...fields, runtime: 'quickjs' }), /64 KiB/)
  assert.throws(() => parseDraftFields({ ...fields, source: '#'.repeat(262145) }), /256 KiB/)
  assert.throws(() => parseDraftFields({ ...fields, tests: JSON.stringify([{ name: 'too big', input: 'a'.repeat(262144), expected: '' }]) }), /256 KiB/)
})
