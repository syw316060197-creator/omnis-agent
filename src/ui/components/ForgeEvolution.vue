<script setup lang="ts">
import { computed, reactive, ref, watch } from 'vue'
import type { CapabilityDetail, CapabilitySwitch, CapabilityUsage, ComparisonResult, ExecutionTrace } from '../../shared/evolution'
import { comparisonLabels, formatDuration, formatMetric, provenanceLabels, replacementBlocker, type ComparisonModelTarget, type ReplacementActivation } from '../evolution'
import { formatCost } from '../state'
const props = defineProps<{ item: CapabilityDetail; busy: boolean; comparisonTarget?: ComparisonModelTarget | null; traces?: ExecutionTrace[] }>()
const emit = defineEmits<{ replacement: []; rebuild: [ids: string[]]; prepareComparison: []; modelCompare: [target: ComparisonModelTarget]; localCompare: []; activate: [body: ReplacementActivation]; rollback: [body: { comparisonId: string; reason: string; taskKind?: string }]; usageFeedback: [id: string, verdict: 'accepted' | 'corrected' | 'unrated']; select: [id: string]; trace: [id: string] }>()
const rebuildOpen = ref(false), rebuildTraces = ref<string[]>([])
const scopes = reactive<Record<string, string>>({}), rollbackReasons = reactive<Record<string, string>>({})
const taskNames: Record<string, string> = { conversation: '对话与写作', analysis: '项目分析', coding: '编程' }
const taskScope = (kind?: string) => kind ? taskNames[kind] ?? kind : '全部任务类别'
const assessed = computed(() => (props.traces ?? []).filter(row => row.workspaceId === props.item.workspaceId && row.status === 'completed' && row.outcome !== 'partial' && row.feedback !== 'unrated' && row.sample))
watch(() => props.item.id, () => { rebuildOpen.value = false; rebuildTraces.value = []; Object.keys(scopes).forEach(key => delete scopes[key]); Object.keys(rollbackReasons).forEach(key => delete rollbackReasons[key]) })
const policies = computed(() => {
  const seen = new Set<string>()
  return [...(props.item.modelPolicies ?? [])].reverse().filter(row => {
    if (row.version !== props.item.version || row.hash !== props.item.hash) return false
    const key = JSON.stringify([row.engineId, row.model, row.taskKind])
    if (seen.has(key)) return false
    seen.add(key); return true
  })
})
const activations = computed(() => {
  const seen = new Set<string>(), result: CapabilitySwitch[] = []
  for (const row of [...(props.item.switches ?? [])].sort((a, b) => b.at.localeCompare(a.at))) {
    const key = JSON.stringify([row.comparisonId, row.engineId ?? null, row.model ?? null, row.taskKind ?? null])
    if (seen.has(key)) continue
    seen.add(key)
    if (row.kind === 'activate' && row.toId === props.item.id) result.push(row)
  }
  return result
})
const validTarget = computed(() => { const target = props.comparisonTarget; return target?.capabilityId === props.item.id && target.version === props.item.version && target.hash === props.item.hash ? target : null })
const resultLabel = (result: ComparisonResult) => result.passed === null ? '未知' : result.passed ? '通过' : '失败'
const resultSource = (result: ComparisonResult) => ({ execution: '本轮执行', historical: '历史结果', unavailable: '无可用结果' })[result.source]
const date = (value: string) => new Date(value).toLocaleString('zh-CN')
const usageLabels = { recommended: '已推荐', read: '已读取', adopted: '实际采用', bypass: '明确跳过' }
const feedbackLabels = { accepted: '确认可用', corrected: '需要纠正', unrated: '尚未评价' }
const sourceTrace = (turnId: string | null) => turnId ? props.traces?.find(row => row.turnId === turnId && row.workspaceId === props.item.workspaceId)?.id : undefined
function openRebuild() { rebuildTraces.value = assessed.value.filter(row => props.item.traceIds.includes(row.id)).slice(0, 20).map(row => row.id); rebuildOpen.value = !rebuildOpen.value }
function rollback(activation: CapabilitySwitch) {
  const reason = rollbackReasons[activation.id]?.trim()
  if (!props.busy && reason) emit('rollback', { comparisonId: activation.comparisonId, reason, ...(activation.taskKind ? { taskKind: activation.taskKind } : {}) })
}
function feedbackUsage(row: CapabilityUsage, verdict: 'accepted' | 'corrected' | 'unrated') {
  if (!props.busy && row.kind === 'adopted') emit('usageFeedback', row.id, verdict)
}
function activate(comparison: NonNullable<CapabilityDetail['comparisons']>[number]) {
  if (props.busy || replacementBlocker(props.item, comparison, scopes[comparison.id]) || !comparison.engineId || !comparison.model) return
  const taskKind = scopes[comparison.id]?.trim()
  emit('activate', { comparisonId: comparison.id, engineId: comparison.engineId, model: comparison.model, ...(taskKind ? { taskKind } : {}) })
}
</script>
<template>
  <section class="forge-stack forge-evolution" aria-label="复用与演进">
    <section class="forge-inset forge-stack" aria-label="实际复用统计">
      <h3>实际复用</h3>
      <template v-if="item.reuse">
        <p class="forge-note">统计窗口 {{ date(item.reuse.since) }} — {{ date(item.reuse.until) }} · 当前版本 v{{ item.version }}</p>
        <dl class="forge-facts"><dt>独立任务复用</dt><dd>{{ item.reuse.independentTasks }}</dd><dt>推荐</dt><dd>{{ item.reuse.recommendedTasks }}</dd><dt>读取</dt><dd>{{ item.reuse.readTasks }}</dd><dt>采用</dt><dd>{{ item.reuse.adoptedTasks }}</dd><dt>明确跳过</dt><dd>{{ item.reuse.skippedTasks }}</dd><dt>重试</dt><dd>{{ item.reuse.retryAttempts }}</dd><dt>手动试跑</dt><dd>{{ item.reuse.manualRuns }}</dd><dt>验证运行</dt><dd>{{ item.reuse.validationRuns }}</dd><dt>对照运行</dt><dd>{{ item.reuse.comparisonRuns }}</dd><dt>无反馈任务</dt><dd>{{ item.reuse.noFeedbackTasks }}</dd><dt>执行失败率</dt><dd>{{ formatMetric(item.reuse.failures) }}</dd><dt>用户纠正率</dt><dd>{{ formatMetric(item.reuse.corrections) }}</dd><dt>独立检查通过率</dt><dd>{{ formatMetric(item.reuse.checks) }}</dd><dt>节省</dt><dd>未知 · 缺少同等质量与完整成本的可比基线</dd></dl>
      </template>
      <p v-else class="forge-note">主机尚未返回复用统计，各项保持未知。</p>
      <p class="forge-note">推荐和读取不计采用。复用只计来源任务以外的独立任务；重试与子任务不重复增加。试跑、验证和对照单列。</p>
      <details class="forge-disclosure" aria-label="复用证据"><summary>查看推荐、读取、采用和执行证据</summary><p class="forge-note">只评价具体方法在这一次的作用；整份任务被修改，不代表其中每项能力都需要纠正。</p><p v-if="!item.usage?.length && !item.invocations.length" class="forge-note">暂无保留的证据事件。</p><article v-for="row in item.usage ?? []" :key="row.id" class="forge-stack forge-inset"><div class="forge-badges"><strong>{{ usageLabels[row.kind] }}</strong><span class="forge-tag">v{{ row.version }}</span><span v-if="row.kind === 'adopted'" class="forge-tag">{{ feedbackLabels[row.feedback ?? 'unrated'] }}</span></div><p class="forge-note">{{ date(row.at) }} · {{ row.engineId }} / {{ row.model || '未知模型' }} · 身份{{ provenanceLabels[row.modelProvenance ?? 'unknown'] }}</p><p class="forge-note forge-break">原任务 {{ row.rootTaskId || row.turnId || '未知' }} · 本次 {{ row.turnId || '未知' }} · 尝试 {{ row.attemptId || '未知' }}</p><p v-if="row.evidence" class="forge-note forge-break">{{ row.evidence.kind === 'step' ? '步骤' : '成果' }}证据 {{ row.evidence.id }}</p><button v-if="sourceTrace(row.turnId)" class="text-button forge-fit" @click="emit('trace', sourceTrace(row.turnId)!)">查看原执行记录</button><div v-if="row.kind === 'adopted'" class="forge-actions"><button class="button compact" :disabled="busy || row.feedback === 'accepted'" @click="feedbackUsage(row, 'accepted')">这次采用确认可用</button><button class="button compact" :disabled="busy || row.feedback === 'corrected'" @click="feedbackUsage(row, 'corrected')">这次采用需要纠正</button><button v-if="row.feedback && row.feedback !== 'unrated'" class="text-button" :disabled="busy" @click="feedbackUsage(row, 'unrated')">撤回这次评价</button></div></article><details v-for="call in item.invocations" :key="call.id" class="forge-disclosure"><summary>{{ call.status === 'completed' ? '执行成功' : '执行失败' }} · v{{ call.version }} · {{ call.turnId ? '任务调用' : '独立运行' }}</summary><p class="forge-note">{{ date(call.createdAt) }} · {{ call.engineId }} / {{ call.model || '未知模型' }} · 身份{{ provenanceLabels[call.modelProvenance ?? 'unknown'] }}</p><p class="forge-note forge-break">任务 {{ call.turnId || '无任务（独立运行）' }} · 回执 {{ call.id }}</p><p v-if="call.error" class="inline-error">{{ call.error }}</p><button v-if="sourceTrace(call.turnId)" class="text-button forge-fit" @click="emit('trace', sourceTrace(call.turnId)!)">查看原执行记录</button></details></details>
    </section>
    <section class="forge-stack"><h3>当前版本的模型范围</h3><p v-if="!policies.length" class="forge-note">暂无单独范围策略。是否可执行仍由版本状态、验证和权限决定。</p><article v-for="(policy, index) in policies" :key="index" class="forge-inset forge-stack"><div class="forge-section-heading"><strong>{{ policy.engineId || '全部引擎' }} / {{ policy.model || '全部模型' }}</strong><span class="forge-tag" :class="policy.state === 'allowed' ? 'active' : 'melted'">{{ { allowed: '允许', paused: '暂停', replaced: '已替代' }[policy.state] }}</span></div><p class="forge-note">{{ taskScope(policy.taskKind) }} · v{{ policy.version }} · {{ date(policy.at) }}</p><p>{{ policy.reason }}</p><button v-if="policy.replacementId" class="text-button forge-fit" @click="emit('select', policy.replacementId)">查看此范围的替代能力</button></article><p class="forge-note">一个模型范围暂停不会据此停用其他模型。配置值和未知模型只作观察，不能证明替代有效。</p></section>
    <section v-if="item.kind === 'tool' && item.status !== 'archived'" class="forge-inset forge-stack"><h3>提出替代方法</h3><p class="forge-note">候选与旧版分开保存。旧版已熔化或部分模型暂停时，仍可编写候选；启用前需要对照。</p><div class="forge-actions"><button class="button compact" :disabled="busy" @click="emit('replacement')">手动编写替代候选</button><button class="button compact" :disabled="busy || !item.parentId" :title="!item.parentId ? '缺少保留的父配方，可先手动编写候选。' : ''" @click="openRebuild">从已评价记录重建…</button></div><form v-if="rebuildOpen" class="forge-form" @submit.prevent="emit('rebuild', [...rebuildTraces])"><p class="forge-warning">确认后提交给已配置的锻造引擎，可能产生费用。相同版本与证据沿用同一任务；新评价或样本可触发新一轮重建。</p><fieldset class="forge-checklist"><legend>完整且已评价的样本（最多 20 条）</legend><label v-for="row in assessed" :key="row.id"><input v-model="rebuildTraces" type="checkbox" :value="row.id" :disabled="busy || (rebuildTraces.length >= 20 && !rebuildTraces.includes(row.id))" /><span>{{ row.prompt }}<small>{{ row.feedback === 'corrected' ? '需要修正' : '确认可用' }} · {{ row.engineId }} / {{ row.model || '未知模型' }}</small></span></label><p v-if="!assessed.length">暂无可用记录。先在执行记录中明确评价并保存 JSON 样本。</p></fieldset><button class="button primary forge-fit" type="submit" :disabled="busy || !rebuildTraces.length">确认提交重建</button></form></section>
    <section v-if="item.replacesId" class="forge-stack"><div class="forge-section-heading"><div><h3>候选对照</h3><p class="forge-note">当前候选 v{{ item.version }} · 原方法 v{{ item.replacesVersion }}</p></div><button class="text-button" @click="emit('select', item.replacesId)">查看原方法</button></div><p class="forge-note">启用前须通过旧版的全部可信样例。其中最多 3 个输入会用于三方对照。停用或原生方法只读取已有结果，缺少证据时保留原方法。</p><div class="forge-actions"><button class="button compact" :disabled="busy || item.status === 'archived'" @click="emit('localCompare')">仅本地对照</button><button v-if="item.status === 'draft'" class="button compact" :disabled="busy" @click="emit('prepareComparison')">使用当前模型对照…</button></div><p class="forge-note">仅本地对照不向模型发送样本，缺少模型直接完成的证据时不能启用替代。</p>
      <div v-if="validTarget && item.status === 'draft'" class="forge-inset forge-stack forge-compare-consent" role="region" aria-label="模型对照确认"><h3>确认本轮模型对照</h3><dl class="forge-facts"><dt>当前模型</dt><dd>{{ validTarget.model }}</dd><dt>API 地址</dt><dd>{{ validTarget.baseUrl }}</dd><dt>候选版本</dt><dd>v{{ validTarget.version }}</dd></dl><p>将向上述当前 API 发送可信样本的输入和任务说明，最多 3 次直接生成请求，可能产生费用。本次授权只用于这一轮对照；失败后重试需要再次确认。</p><button class="button primary forge-fit" :disabled="busy" @click="emit('modelCompare', validTarget)">确认发送样本并对照</button></div>
      <p v-if="!item.comparisons?.length" class="forge-note">尚无对照记录。缺少结果不会自动视为候选更好。</p>
      <article v-for="comparison in item.comparisons ?? []" :key="comparison.id" class="forge-inset forge-stack" aria-label="候选对照结果"><div class="forge-badges"><strong>{{ comparisonLabels[comparison.verdict] }}</strong><span class="forge-tag">候选 v{{ comparison.candidateVersion }} / 原方法 v{{ comparison.baselineVersion }}</span></div><p class="forge-note">{{ date(comparison.at) }} · {{ comparison.engineId || '未运行直接模型' }} / {{ comparison.model || '未知模型' }} · 身份{{ provenanceLabels[comparison.modelProvenance] }}</p><p>{{ comparison.reason }}</p><p v-if="!comparison.samples.length" class="forge-note">没有可比样本结果。</p>
        <details v-for="(sample, position) in comparison.samples" :key="sample.testId" class="forge-disclosure"><summary>{{ item.tests.find(row => row.id === sample.testId)?.name || '样例 ' + (position + 1) }} · 候选{{ resultLabel(sample.candidate) }} / 原方法{{ resultLabel(sample.baseline) }} / 模型直接{{ resultLabel(sample.direct) }}</summary><div class="forge-comparison-results"><section v-for="entry in [{ label: '候选方法', result: sample.candidate }, { label: '原方法', result: sample.baseline }, { label: '模型直接完成', result: sample.direct }]" :key="entry.label" class="forge-stack"><h4>{{ entry.label }} · {{ resultLabel(entry.result) }}</h4><p class="forge-note">{{ resultSource(entry.result) }} · {{ formatDuration(entry.result.durationMs) }}</p><p class="forge-note">费用 {{ formatCost(entry.result.usage?.costUsd ?? null) }} · 输入 {{ entry.result.usage?.inputTokens ?? '未知' }} / 输出 {{ entry.result.usage?.outputTokens ?? '未知' }} tokens</p><p v-if="entry.result.error" class="inline-error">{{ entry.result.error }}</p><pre v-if="entry.result.output !== undefined" class="forge-code">{{ JSON.stringify(entry.result.output, null, 2) }}</pre></section></div></details>
        <form class="forge-form" @submit.prevent="activate(comparison)"><p class="forge-note">启用范围固定为 {{ comparison.engineId || '未知引擎' }} / {{ comparison.model || '未知模型' }}，仅限本工作区。旧版与切换依据保留。</p><label>适用任务<select :value="scopes[comparison.id] || ''" :disabled="busy" @change="scopes[comparison.id] = ($event.target as HTMLSelectElement).value"><option value="">全部任务类别</option><option v-for="(name, kind) in taskNames" :key="kind" :value="kind">{{ name }}</option></select></label><p v-if="replacementBlocker(item, comparison, scopes[comparison.id])" class="forge-warning">{{ replacementBlocker(item, comparison, scopes[comparison.id]) }}</p><button class="button primary forge-fit" type="submit" :disabled="busy || !!replacementBlocker(item, comparison, scopes[comparison.id])">确认在此范围启用候选</button></form>
      </article>
    </section>
    <section v-if="item.switches?.length" class="forge-stack"><h3>切换与回退</h3><form v-for="activation in activations" :key="activation.id" class="forge-form forge-inset" @submit.prevent="rollback(activation)"><p>回退范围：{{ activation.engineId || '未知引擎' }} / {{ activation.model || '未知模型' }} · {{ taskScope(activation.taskKind) }}</p><p class="forge-note">主机将重新核对原版本、可信来源和权限。旧版已失效时拒绝回退，并显示原因。</p><label>回退原因<textarea v-model="rollbackReasons[activation.id]" required maxlength="500" rows="2" :disabled="busy" placeholder="说明新方法的关键问题与回退依据" /></label><button class="button compact forge-fit" type="submit" :disabled="busy || !rollbackReasons[activation.id]?.trim()">核对旧版本并回退此范围</button></form><details v-for="row in item.switches" :key="row.id" class="forge-disclosure"><summary>{{ row.kind === 'activate' ? '启用候选' : '已回退' }} · {{ date(row.at) }}</summary><p>{{ row.engineId || '全部引擎' }} / {{ row.model || '全部模型' }} · {{ taskScope(row.taskKind) }}</p><p>{{ row.reason }}</p><p class="forge-break">{{ row.fromId }} → {{ row.toId }} · 对照 {{ row.comparisonId }}</p></details></section>
  </section>
</template>
