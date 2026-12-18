import test from 'node:test'
import assert from 'node:assert/strict'
import { nextTick, ref } from 'vue'
import type { CapabilityComparison, CapabilityDetail, CapabilityUsage, ForgeJob } from '../src/shared/evolution.ts'
import type { ModelConfiguration } from '../src/shared/model-config.ts'
import type { api } from '../src/ui/api.ts'
import { useEvolution } from '../src/ui/useEvolution.ts'
import { all, button, find, labeled, mountComponent, text, until } from './ui-panels-renderer.ts'

const at = '2026-12-17T12:00:00Z'
const usage = { inputTokens: null, outputTokens: null, cachedTokens: null, costUsd: null }
function capability(id = 'candidate'): CapabilityDetail {
  return { id, workspaceId: 'w', name: '统计方法', summary: '按相同输入计算', kind: 'tool', status: 'draft', version: 2, parentId: 'recipe', replacesId: 'baseline', replacesVersion: 1, traceIds: [], family: 'report', skillMarkdown: '# 方法', source: 'function run(input) { return input }', inputSchema: { type: 'object' }, tests: [], hash: 'hash-2', validation: null, createdAt: at, updatedAt: at, lastUsedAt: null, reason: null, sourcePath: 'owned/source.js', stale: false, health: [], history: [], invocations: [], comparisons: [], switches: [] }
}
function comparison(): CapabilityComparison {
  return { id: 'comparison', workspaceId: 'w', candidateId: 'candidate', candidateVersion: 2, candidateHash: 'hash-2', baselineId: 'baseline', baselineVersion: 1, baselineHash: 'hash-1', at, engineId: 'openai', model: 'model-A', modelProvenance: 'observed', verdict: 'equivalent', reason: 'Three methods passed the trusted samples', evidenceDigest: 'digest', samples: [{ testId: 'sample', inputHash: 'input-hash', candidate: { passed: true, output: 2, durationMs: 1, source: 'execution' }, baseline: { passed: true, output: 2, durationMs: 2, source: 'historical' }, direct: { passed: true, output: 2, durationMs: 20, source: 'execution', usage: { ...usage, inputTokens: 10, outputTokens: 2, costUsd: 0 } } }] }
}
const modelConfig: ModelConfiguration = { activeProfileId: 'api', profiles: [{ id: 'api', name: '当前连接', baseUrl: 'https://api.example.test/v1', model: 'model-A', protocol: 'responses', apiKeyConfigured: true, source: 'saved', contextTokens: 32000, pricing: { inputUsdPerMillionTokens: null, outputUsdPerMillionTokens: null }, lowCostModel: null, lowCostContextTokens: null, lowCostPricing: null, useLowCostModelForReadOnly: false }], archivistModel: '', toolsmithModel: '', backupProfileId: null, allowReadOnlyBackup: false }
function harness() {
  const calls: { path: string; options: { method?: string; body?: unknown }; resolve(value: unknown): void; reject(cause: unknown): void }[] = []
  const request = ((path: string, options = {}) => new Promise((resolve, reject) => calls.push({ path, options, resolve, reject }))) as typeof api
  const state = useEvolution({ request, storage: { getItem: () => null, setItem() {}, removeItem() {} } })
  state.setWorkspace('w')
  return { state, calls }
}
async function select(h: ReturnType<typeof harness>, item = capability()) { const work = h.state.selectCapability(item.id); h.calls.at(-1)!.resolve(item); await work }
async function tick() { await new Promise(resolve => setImmediate(resolve)); await nextTick() }

test('local comparison sends no generation authorization and refreshes authoritative detail', async () => {
  const h = harness(); await select(h)
  assert.equal(typeof (h.state as any).compareLocal, 'function', 'the local comparison action must exist')
  const work = (h.state as any).compareLocal()
  assert.equal(h.calls[1].path, '/evolution/capabilities/candidate/compare')
  assert.deepEqual(h.calls[1].options.body, {})
  const result = { ...comparison(), engineId: null, model: null, modelProvenance: 'unknown', verdict: 'insufficient' }
  h.calls[1].resolve(result); await tick()
  assert.equal(h.calls[2].path, '/evolution/capabilities/candidate')
  h.calls[2].resolve({ ...capability(), comparisons: [result] }); await work
  assert.equal(h.state.capability.value?.comparisons?.[0].verdict, 'insufficient')
  assert.equal(h.calls.some(call => call.path.includes('compare-authorizations')), false)
})

test('model comparison discloses the active API before a single-use authorization and direct comparison', async () => {
  const h = harness(); await select(h)
  assert.equal(typeof (h.state as any).prepareModelComparison, 'function')
  const preparing = (h.state as any).prepareModelComparison()
  assert.equal(h.calls[1].path, '/model-config'); h.calls[1].resolve(modelConfig); await preparing
  const displayed = (h.state as any).comparisonTarget.value
  assert.equal(displayed.model, 'model-A'); assert.equal(displayed.baseUrl, 'https://api.example.test/v1')
  assert.equal(h.calls.filter(call => call.options.method === 'POST').length, 0, 'reading model settings is not consent to send a sample')
  const work = (h.state as any).compareWithModel(displayed)
  await tick()
  if (h.calls.at(-1)!.path === '/model-config') { h.calls.at(-1)!.resolve(modelConfig); await tick() }
  const authorization = h.calls.at(-1)!
  assert.equal(authorization.path, '/evolution/compare-authorizations')
  assert.deepEqual(authorization.options.body, { capabilityId: 'candidate', version: 2, maxSamples: 3, confirmed: true, model: 'model-A', profileId: displayed.profileId, baseUrl: displayed.baseUrl, hash: displayed.hash })
  authorization.resolve({ authorizationId: 'one-use' }); await tick()
  assert.equal(h.calls.at(-1)!.path, '/evolution/capabilities/candidate/compare')
  assert.deepEqual(h.calls.at(-1)!.options.body, { authorizationId: 'one-use' })
  h.calls.at(-1)!.resolve(comparison()); await tick()
  h.calls.at(-1)!.resolve({ ...capability(), comparisons: [comparison()] }); await work
  assert.equal((h.state as any).comparisonTarget.value, null, 'another paid comparison requires a fresh disclosure')
  assert.equal(h.state.capability.value?.comparisons?.[0].id, 'comparison')
})

test('late authorization never starts a comparison for a capability the user has left', async () => {
  const h = harness(); await select(h)
  assert.equal(typeof (h.state as any).prepareModelComparison, 'function')
  const preparing = (h.state as any).prepareModelComparison(); h.calls.at(-1)!.resolve(modelConfig); await preparing
  const work = (h.state as any).compareWithModel((h.state as any).comparisonTarget.value); await tick()
  if (h.calls.at(-1)!.path === '/model-config') { h.calls.at(-1)!.resolve(modelConfig); await tick() }
  const authorization = h.calls.at(-1)!
  const other = h.state.selectCapability('other'); h.calls.at(-1)!.resolve(capability('other')); await other
  authorization.resolve({ authorizationId: 'late' }); await work
  assert.equal(h.calls.some(call => call.path.endsWith('/compare')), false)
  assert.equal(h.state.capability.value?.id, 'other'); assert.equal(h.state.error.value, '')
  assert.equal((h.state as any).comparisonTarget.value, null)
})

test('stale version and changed API disclosures cannot authorize samples', async () => {
  const h = harness(); await select(h)
  assert.equal(typeof (h.state as any).prepareModelComparison, 'function')
  const preparing = (h.state as any).prepareModelComparison(); h.calls.at(-1)!.resolve(modelConfig); await preparing
  const displayed = (h.state as any).comparisonTarget.value
  await (h.state as any).compareWithModel({ ...displayed, version: 1 })
  assert.equal(h.calls.length, 2); assert.match(h.state.error.value, /版本|核对/)
  const work = (h.state as any).compareWithModel(displayed); await tick()
  assert.equal(h.calls.at(-1)!.path, '/model-config')
  h.calls.at(-1)!.resolve({ ...modelConfig, profiles: [{ ...modelConfig.profiles[0], baseUrl: 'https://another.example.test/v1' }] }); await work
  assert.equal(h.calls.some(call => call.path.includes('compare-authorizations')), false)
  assert.match(h.state.error.value, /连接|API|变化/)
})

test('manual replacement preserves the baseline and rebuild reuses the returned evidence job', async () => {
  const h = harness(); await select(h, { ...capability('baseline'), replacesId: undefined, replacesVersion: undefined, status: 'melted' })
  assert.equal(typeof (h.state as any).createReplacement, 'function')
  const draft = (h.state as any).createReplacement({ name: '新候选', skillMarkdown: '# 改进', source: 'function run(x){return x}', kind: 'tool', workspaceId: 'w' })
  assert.equal(h.calls.at(-1)!.path, '/evolution/capabilities/baseline/replacement')
  assert.deepEqual(h.calls.at(-1)!.options.body, { name: '新候选', skillMarkdown: '# 改进', source: 'function run(x){return x}' })
  h.calls.at(-1)!.resolve(capability()); await draft
  assert.equal(h.state.capabilityId.value, 'candidate'); assert.match(h.state.notice.value, /候选|旧版/)
  const job: ForgeJob = { id: 'same-job', workspaceId: 'w', kind: 'tool', traceIds: ['assessed'], parentId: 'recipe', status: 'queued', engineId: 'openai', createdAt: at, startedAt: null, completedAt: null, capabilityId: null, error: null, usage, replacesId: 'candidate', evidenceDigest: 'same-evidence' }
  const rebuilding = (h.state as any).rebuild(['assessed'])
  assert.deepEqual(h.calls.at(-1)!.options.body, { traceIds: ['assessed'] }); h.calls.at(-1)!.resolve(job); await rebuilding
  assert.match(h.state.notice.value, /证据|任务/)
})

test('scoped activation and rollback send the reviewed comparison and reject incomplete rollback reasons', async () => {
  const h = harness(); await select(h, { ...capability(), comparisons: [comparison()] })
  assert.equal(typeof (h.state as any).activateReplacement, 'function')
  const activating = (h.state as any).activateReplacement({ comparisonId: 'comparison', engineId: 'openai', model: 'model-A', taskKind: 'analysis' })
  assert.equal(h.calls.at(-1)!.path, '/evolution/capabilities/candidate/activate-replacement')
  assert.deepEqual(h.calls.at(-1)!.options.body, { comparisonId: 'comparison', engineId: 'openai', model: 'model-A', taskKind: 'analysis' })
  h.calls.at(-1)!.resolve({ ...capability(), status: 'active', comparisons: [comparison()] }); await activating
  const count = h.calls.length; await (h.state as any).rollback({ comparisonId: 'comparison', reason: '   ' })
  assert.equal(h.calls.length, count); assert.match(h.state.error.value, /原因/)
  const rolling = (h.state as any).rollback({ comparisonId: 'comparison', taskKind: 'analysis', reason: '  新输入出现关键错误  ' })
  assert.equal(h.calls.at(-1)!.path, '/evolution/capabilities/candidate/rollback')
  assert.deepEqual(h.calls.at(-1)!.options.body, { comparisonId: 'comparison', reason: '新输入出现关键错误', taskKind: 'analysis' })
  h.calls.at(-1)!.resolve({ ...capability(), status: 'active', switches: [{ id: 'back', at, kind: 'rollback', fromId: 'candidate', toId: 'baseline', reason: '新输入出现关键错误', comparisonId: 'comparison' }] }); await rolling
  assert.equal(h.state.capability.value?.switches?.[0].kind, 'rollback')
})

test('evolution UI separates independent reuse from reads and scopes a model pause', async t => {
  const item = { ...capability(), status: 'melted' as const, reuse: { since: at, until: at, recommendedTasks: 10, readTasks: 6, adoptedTasks: 4, independentTasks: 3, skippedTasks: 2, retryAttempts: 2, manualRuns: 7, validationRuns: 8, comparisonRuns: 1, noFeedbackTasks: 1, failures: { count: 0, total: 3, rate: 0 }, corrections: { count: 1, total: 2, rate: 0.5 }, checks: { count: 0, total: 0, rate: null }, savings: null }, modelPolicies: [{ version: 2, hash: 'hash-2', engineId: 'codex', model: '甲', state: 'allowed' as const, reason: '保留', at }, { version: 2, hash: 'hash-2', engineId: 'openai', model: '乙', state: 'paused' as const, reason: '当前组不适配', at }] }
  const { root } = await mountComponent(t, 'src/ui/components/ForgeCapability.vue', () => ({ item, busy: false, pending: null, lastRun: null }))
  button(root, '复用与演进').props.onClick(); await nextTick()
  const stats = find(root, el => el.props['aria-label'] === '实际复用统计')!
  assert.ok(stats); assert.match(text(stats), /独立任务复用3/); assert.match(text(stats), /读取6/); assert.match(text(stats), /重试2/); assert.ok(text(stats).includes('纠正率50%（1 / 2）'))
  assert.match(text(stats), /节省.*未知/); assert.match(text(root), /甲.*允许/); assert.match(text(root), /乙.*暂停/)
  assert.equal(button(root, '手动编写替代候选').props.disabled, false, 'a paused or melted method can still have a candidate')
})

test('paid comparison requires a separate confirmation showing model, API destination and bounded sample cost', async t => {
  const target = ref<any>(null), prepared: unknown[] = [], compared: unknown[] = []
  const displayed = { capabilityId: 'candidate', version: 2, hash: 'hash-2', profileId: 'api', model: 'model-A', baseUrl: 'https://api.example.test/v1' }
  const { root } = await mountComponent(t, 'src/ui/components/ForgeCapability.vue', () => ({ item: capability(), busy: false, pending: null, lastRun: null, comparisonTarget: target.value, onPrepareComparison: () => { prepared.push(true); target.value = displayed }, onModelCompare: (value: unknown) => compared.push(value) }))
  button(root, '复用与演进').props.onClick(); await nextTick()
  button(root, '使用当前模型对照…').props.onClick(); await nextTick()
  assert.deepEqual(prepared, [true]); assert.deepEqual(compared, [])
  assert.match(text(root), /model-A/); assert.ok(text(root).includes('https://api.example.test/v1')); assert.match(text(root), /发送.*样本|样本.*发送/); assert.match(text(root), /最多 3 次/); assert.match(text(root), /可能.*费用|可能付费/)
  button(root, '确认发送样本并对照').props.onClick(); await nextTick()
  assert.deepEqual(compared, [displayed])
})

test('reviewing a generated recipe sends the exact displayed version before enabling it', async t => {
  const actions: unknown[] = []
  const item = { ...capability('recipe'), replacesId: undefined, kind: 'skill' as const, status:'draft' as const }
  const { root } = await mountComponent(t, 'src/ui/components/ForgeCapability.vue', () => ({ item, busy:false, pending:null, lastRun:null, onAction: (...args:unknown[])=>actions.push(args) }))
  assert.equal(text(root).includes('从配方锻造工具'), false)
  button(root, '已审阅，启用这份配方').props.onClick(); await nextTick()
  assert.deepEqual(actions, [['review-recipe', {version:item.version, hash:item.hash}]])
})

test('comparison UI keeps unknown costs and unsafe native activation blocked', async t => {
  const item = { ...capability(), runtime: 'uv-python' as const, comparisons: [comparison()] }
  const { root } = await mountComponent(t, 'src/ui/components/ForgeCapability.vue', () => ({ item, busy: false, pending: null, lastRun: null }))
  button(root, '复用与演进').props.onClick(); await nextTick()
  assert.match(text(root), /相当|同等|持平/); assert.match(text(root), /历史结果/); assert.match(text(root), /费用.*未知/); assert.ok(text(root).includes('$0.0000'))
  assert.equal(button(root, '确认在此范围启用候选').props.disabled, true)
  assert.match(text(root), /批准/)
})

test('a local comparison arriving after a workspace switch cannot replace the new detail', async () => {
  const h = harness(); await select(h)
  const comparing = h.state.compareLocal(), oldRequest = h.calls.at(-1)!
  h.state.setWorkspace('w2')
  const selecting = h.state.selectCapability('second'); h.calls.at(-1)!.resolve({ ...capability('second'), workspaceId: 'w2' }); await selecting
  const count = h.calls.length
  oldRequest.resolve(comparison()); await comparing
  assert.equal(h.calls.length, count, 'late completion must not start a detail refresh in a different workspace')
  assert.equal(h.state.capability.value?.id, 'second'); assert.equal(h.state.notice.value, '')
})

test('refreshing the same capability with a changed hash invalidates displayed model consent', async () => {
  const h = harness(); await select(h)
  const preparing = h.state.prepareModelComparison(); h.calls.at(-1)!.resolve(modelConfig); await preparing
  const oldDisclosure = h.state.comparisonTarget.value!
  const refresh = h.state.refreshCurrent()
  h.calls.at(-2)!.resolve({ workspaceId: 'w', capabilities: [], traces: [], jobs: [], settings: {} })
  h.calls.at(-1)!.resolve({ ...capability(), hash: 'changed-hash' }); await refresh
  assert.equal(h.state.comparisonTarget.value, null)
  const count = h.calls.length; await h.state.compareWithModel(oldDisclosure)
  assert.equal(h.calls.length, count, 'old consent must not authorize a changed candidate')
})

test('rollback controls are tracked per activation scope and send taskKind to disambiguate a comparison', async t => {
  const old = { id: 'first', at, kind: 'activate' as const, fromId: 'baseline', toId: 'candidate', comparisonId: 'comparison', reason: '试用一组', engineId: 'openai', model: 'model-A', taskKind: 'analysis' }
  const latest = { ...old, id: 'latest', at: '2026-12-17T13:00:00Z', taskKind: 'coding' }
  const item = ref({ ...capability(), switches: [latest, old] }), rollbacks: unknown[] = []
  const { root } = await mountComponent(t, 'src/ui/components/ForgeEvolution.vue', () => ({ item: item.value, busy: false, onRollback: (body: unknown) => rollbacks.push(body) }))
  const controls = all(root).filter(node => node.tag === 'button' && text(node) === '核对旧版本并回退此范围')
  assert.equal(controls.length, 2, 'the same comparison can authorize separate task scopes')
  const codingForm = controls.find(node => text(node.parent!).includes('编程'))!.parent!
  assert.equal(controls.find(node => node.parent === codingForm)!.props.disabled, true)
  const reason = find(codingForm, node => node.tag === 'textarea')!
  reason.props['onUpdate:modelValue']('  新输入出现关键错误  '); await nextTick()
  codingForm.props.onSubmit({ preventDefault() {} }); await nextTick()
  assert.deepEqual(rollbacks, [{ comparisonId: 'comparison', reason: '新输入出现关键错误', taskKind: 'coding' }])
  item.value = { ...item.value, switches: [{ ...latest, id: 'rolled-coding', kind: 'rollback', fromId: 'candidate', toId: 'baseline' }, latest, old] }
  await nextTick()
  const remaining = all(root).filter(node => node.tag === 'button' && text(node) === '核对旧版本并回退此范围')
  assert.equal(remaining.length, 1, 'rolling back one task scope leaves the other scope available')
  const analysisForm = remaining[0].parent!
  assert.match(text(analysisForm), /项目分析/)
  const analysisReason = find(analysisForm, node => node.tag === 'textarea')!
  analysisReason.props['onUpdate:modelValue']('这组任务也需要回退'); await nextTick()
  analysisForm.props.onSubmit({ preventDefault() {} }); await nextTick()
  assert.deepEqual(rollbacks[1], { comparisonId: 'comparison', reason: '这组任务也需要回退', taskKind: 'analysis' })
  item.value = { ...item.value, switches: [{ ...old, id: 'rolled-analysis', kind: 'rollback', fromId: 'candidate', toId: 'baseline' }, { ...latest, id: 'rolled-coding', kind: 'rollback', fromId: 'candidate', toId: 'baseline' }, latest, old] }
  await nextTick()
  assert.equal(all(root).some(node => node.tag === 'button' && text(node) === '核对旧版本并回退此范围'), false)
})

function adoption(kind: CapabilityUsage['kind'] = 'adopted'): CapabilityUsage {
  return { id: 'usage-' + kind, capabilityId: 'recipe', version: 2, workspaceId: 'w', turnId: 'task', rootTaskId: 'root-task', attemptId: 'attempt', engineId: 'openai', model: 'configured-model', modelProvenance: 'configured', kind, at, evidence: { kind: 'artifact', id: 'saved-report' }, feedback: 'unrated' }
}

test('adoption feedback is attached to the exact recipe use instead of overall task feedback', async () => {
  const h = harness(), recipe = { ...capability('recipe'), kind: 'skill' as const, replacesId: undefined, replacesVersion: undefined, usage: [adoption()] }
  await select(h, recipe)
  assert.equal(typeof (h.state as any).feedbackUsage, 'function')
  const work = (h.state as any).feedbackUsage('usage-adopted', 'corrected')
  assert.equal(h.calls.at(-1)!.path, '/evolution/usage/usage-adopted/feedback')
  assert.deepEqual(h.calls.at(-1)!.options.body, { verdict: 'corrected' })
  h.calls.at(-1)!.resolve({ ...recipe, usage: [{ ...adoption(), feedback: 'corrected' }] }); await work
  assert.equal((h.state.capability.value as any).usage[0].feedback, 'corrected')
  assert.equal(h.calls.some(call => call.path.includes('/traces/')), false, 'a recipe correction must not rewrite feedback for the whole task')
})

test('reuse evidence UI shows versions, task evidence and configured identity with per-adoption feedback', async t => {
  const events: unknown[] = []
  const item = { ...capability('recipe'), kind: 'skill' as const, usage: [adoption('read'), adoption()] }
  const { root } = await mountComponent(t, 'src/ui/components/ForgeCapability.vue', () => ({ item, busy: false, pending: null, lastRun: null, onUsageFeedback: (...args: unknown[]) => events.push(args) }))
  button(root, '复用与演进').props.onClick(); await nextTick()
  const evidence = labeled(root, '复用证据')
  assert.match(text(evidence), /v2/); assert.match(text(evidence), /root-task/); assert.match(text(evidence), /saved-report/); assert.match(text(evidence), /配置值/)
  assert.equal(all(evidence).filter(node => node.tag === 'button' && text(node) === '这次采用需要纠正').length, 1, 'reading is not a recipe adoption')
  button(evidence, '这次采用需要纠正').props.onClick(); await nextTick()
  assert.deepEqual(events, [['usage-adopted', 'corrected']])
})

test('ForgePanel saves an independent replacement from the real editor and keeps the old method', async t => {
  const baseline = { ...capability('baseline'), replacesId: undefined, replacesVersion: undefined, status: 'melted' as const }
  const selections: unknown[] = []
  const { root, calls } = await mountComponent(t, 'src/ui/components/ForgePanel.vue', () => ({ workspace: { id: 'w', name: 'Fixture', path: '/fixture', isGit: false, createdAt: at }, revision: 0, engines: [], initialCapabilityId: 'baseline', onSelect: (id: string) => selections.push(id) }), (path, init) => {
    if (path === '/evolution?workspaceId=w') return { capabilities: [baseline], traces: [], jobs: [], settings: {} }
    if (path === '/evolution/capabilities/baseline') return baseline
    if (path === '/evolution/capabilities/baseline/replacement' && init?.method === 'POST') return capability()
    throw new Error('unexpected fixture request ' + path)
  })
  button(root, '复用与演进').props.onClick(); await nextTick()
  button(root, '手动编写替代候选').props.onClick(); await nextTick()
  assert.match(text(root), /独立候选草稿/); assert.match(text(root), /原方法 v2/)
  const form = find(root, node => node.tag === 'form' && String(node.props.class).includes('forge-editor'))!
  form.props.onSubmit({ preventDefault() {} })
  await until(() => calls.some(call => call.path.endsWith('/replacement')) && text(root).includes('替代候选已保存'))
  const saved = calls.find(call => call.path.endsWith('/replacement'))!
  assert.equal(saved.body.kind, undefined); assert.equal(saved.body.source, baseline.source)
  assert.equal(calls.some(call => call.path.endsWith('/revise') || call.path.includes('compare-authorizations')), false)
  assert.deepEqual(selections, ['candidate'])
  assert.match(text(root), /复用与演进/)
  button(root, '添加能力').props.onClick(); await nextTick()
  assert.ok(button(root, '创建能力'))
  assert.equal(text(root).includes('编写 undefined 的替代候选'), false, 'starting a new capability resets replacement mode')
})
