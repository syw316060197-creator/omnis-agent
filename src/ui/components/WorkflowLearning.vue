<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import type { WorkflowLearningOverview, WorkflowLearningSource, WorkflowSkillDraft } from '../../shared/workflow-learning'
import { api, errorText } from '../api'

const props = withDefaults(defineProps<{ workspaceId: string | null; online: boolean; revision: number; active?: boolean }>(), { active: true })
const emit = defineEmits<{ openSession: [sessionId: string] }>()
const overview = ref<WorkflowLearningOverview | null>(null), loading = ref(false), busy = ref(''), error = ref(''), notice = ref('')
const confirmed = ref<Record<string, boolean>>({})
const pendingWithdrawal = ref<{ draftId: string; sourceId: string; fingerprint: string } | null>(null)
function sourceLabel(source: WorkflowLearningSource) {
  if (source.withdrawnAt) return '来源已撤回'
  if (source.sourceInvalidated) return '来源已变化'
  const from = source.origin === 'session' ? '来自对话' : source.origin === 'memory' ? '来自记忆' : '来自工作流'
  if (source.counterexample || source.kind === 'failure') return from + ' · 反例'
  return source.origin === 'memory' ? from : from + ' · 执行完成'
}
function sourceDetails(source: WorkflowLearningSource) {
  const attempt = !source.origin || source.origin === 'workflow' ? '第 ' + source.attempt + ' 次尝试' : ''
  const time = Date.parse(source.at)
  return [attempt, Number.isFinite(time) ? new Date(time).toLocaleString('zh-CN') : ''].filter(Boolean).join(' · ')
}
let epoch = 0, disposed = false
const draftState = (draft: WorkflowSkillDraft) => draft.creationStatus === 'interrupted' ? '待核查' : draft.reviewState === 'saved' ? '已保存' : draft.reviewState === 'dismissed' ? '已略过' : draft.stale ? '来源已变化' : draft.validation?.passed ? '已校验，待审核' : '待校验'
const sources = computed(() => new Map((overview.value?.sources ?? []).map(source => [source.id, source])))
function sourceList(draft: WorkflowSkillDraft): (WorkflowLearningSource | null)[] { return draft.sourceIds.map(id => sources.value.get(id) ?? null) }
function observedTokens(source: WorkflowLearningSource) {
  const usage = source.usage
  if (!usage) return ''
  const values = [`输入 ${usage.inputTokens ?? '未知'}`, `输出 ${usage.outputTokens ?? '未知'}`]
  if (usage.cachedTokens !== null) values.push(`缓存 ${usage.cachedTokens}`)
  return `记录用量：${values.join(' · ')} tokens`
}
function observedInterventions(source: WorkflowLearningSource) {
  if (!source.intervention) return ''
  const values: string[] = []
  if (source.intervention.retries > 0) values.push(`重试 ${source.intervention.retries} 次`)
  if (source.intervention.supplementaryInstructions > 0) values.push(`补充说明 ${source.intervention.supplementaryInstructions} 次`)
  return values.length ? `已记录介入：${values.join(' · ')}` : ''
}
function canReview(draft: WorkflowSkillDraft): boolean {
  return props.online && draft.workspaceId === props.workspaceId && draft.reviewState === 'pending' && !draft.creationStatus && !draft.stale
    && !!draft.validation?.passed && draft.validation.sourceFingerprint === draft.sourceFingerprint
    && sourceList(draft).every(source => !!source && !source.withdrawnAt && !source.sourceInvalidated && source.workspaceId === props.workspaceId)
}
function apply(data: WorkflowLearningOverview) {
  if (data.workspaceId !== props.workspaceId) return
  const previous = overview.value
  for (const draft of data.drafts) {
    const old = previous?.drafts.find(item => item.id === draft.id)
    if (!old || old.sourceFingerprint !== draft.sourceFingerprint || draft.stale || draft.reviewState !== 'pending') delete confirmed.value[draft.id]
  }
  overview.value = data
  const pending = pendingWithdrawal.value
  if (pending && !data.drafts.some(draft => draft.id === pending.draftId && draft.sourceFingerprint === pending.fingerprint && draft.sourceIds.includes(pending.sourceId))) pendingWithdrawal.value = null
}
async function withdraw(draft: WorkflowSkillDraft, source: WorkflowLearningSource) {
  const scope = props.workspaceId, pending = pendingWithdrawal.value
  if (!scope || !props.online || busy.value || loading.value || pending?.draftId !== draft.id || pending.sourceId !== source.id || pending.fingerprint !== draft.sourceFingerprint ||
      draft.workspaceId !== scope || source.workspaceId !== scope || sources.value.get(source.id) !== source || !draft.sourceIds.includes(source.id) || source.withdrawnAt || source.sourceInvalidated) return
  const request = ++epoch
  busy.value = 'withdraw'; error.value = ''; notice.value = ''; confirmed.value = {}
  try {
    const data = await api<WorkflowLearningOverview>(`/workflow-learning/sources/${encodeURIComponent(source.id)}/withdraw`, {
      method: 'POST', body: { workspaceId: scope, reason: '用户在任务中心撤回了这项任务的学习来源。' },
    })
    if (disposed || request !== epoch || scope !== props.workspaceId || data.workspaceId !== scope) return
    apply(data); pendingWithdrawal.value = null
    notice.value = '来源已撤回。原始记录保留，相关方法需要重新核对。'
  } catch (cause) { if (!disposed && request === epoch) error.value = errorText(cause) }
  finally { if (!disposed && request === epoch) busy.value = '' }
}
async function refresh() {
  if (props.active === false || busy.value) return
  const scope = props.workspaceId, request = ++epoch
  if (!scope || !props.online) { loading.value = false; return }
  loading.value = true; error.value = ''
  try {
    const data = await api<WorkflowLearningOverview>(`/workflow-learning?workspaceId=${encodeURIComponent(scope)}`)
    if (!disposed && request === epoch && scope === props.workspaceId) apply(data)
  } catch (cause) { if (!disposed && request === epoch && scope === props.workspaceId) error.value = errorText(cause) }
  finally { if (!disposed && request === epoch) loading.value = false }
}
async function discover() {
  const scope = props.workspaceId
  if (!scope || !props.online || busy.value || loading.value) return
  const request = ++epoch
  pendingWithdrawal.value = null
  busy.value = 'discover'; error.value = ''; notice.value = ''; confirmed.value = {}
  try {
    const data = await api<WorkflowLearningOverview>('/workflow-learning/discover', { method: 'POST', body: { workspaceId: scope } })
    if (disposed || request !== epoch || scope !== props.workspaceId) return
    apply(data); notice.value = '已根据当前工作区记录整理草案；保存前请校验并核对全部来源。'
  } catch (cause) { if (!disposed && request === epoch && scope === props.workspaceId) error.value = errorText(cause) }
  finally { if (!disposed && request === epoch && scope === props.workspaceId) busy.value = '' }
}
async function action(draft: WorkflowSkillDraft, operation: 'validate' | 'accepted' | 'dismissed') {
  const scope = props.workspaceId
  if (!scope || draft.workspaceId !== scope || !props.online || busy.value || loading.value || draft.reviewState !== 'pending' || draft.creationStatus || draft.stale) return
  if (operation === 'accepted' && (!confirmed.value[draft.id] || !canReview(draft))) return
  pendingWithdrawal.value = null
  const request = ++epoch, fingerprint = draft.sourceFingerprint
  busy.value = `${operation}:${draft.id}`; error.value = ''; notice.value = ''
  const path = `/workflow-learning/drafts/${encodeURIComponent(draft.id)}/${operation === 'validate' ? 'validate' : 'review'}`
  const body = operation === 'validate' ? { workspaceId: scope } : { workspaceId: scope, verdict: operation, sourceFingerprint: fingerprint, ...(operation === 'accepted' ? { approved: true } : {}) }
  try {
    const result = await api<WorkflowSkillDraft>(path, { method: 'POST', body })
    if (disposed || request !== epoch || scope !== props.workspaceId || result.workspaceId !== scope) return
    const current = overview.value?.drafts.find(item => item.id === result.id)
    if (!current || current.sourceFingerprint !== fingerprint) return
    overview.value!.drafts = overview.value!.drafts.map(item => item.id === result.id ? result : item)
    delete confirmed.value[draft.id]
    notice.value = operation === 'validate' ? '来源与配方结构校验通过。请核对完整草案和来源后明确确认保存。' : operation === 'accepted' ? '已保存为非执行型 Skill 配方，可在能力工坊查看。' : '已略过这份草案。'
  } catch (cause) { if (!disposed && request === epoch && scope === props.workspaceId) { error.value = errorText(cause); delete confirmed.value[draft.id] } }
  finally { if (!disposed && request === epoch && scope === props.workspaceId) busy.value = '' }
}
watch(() => props.workspaceId, () => { epoch++; loading.value = false; pendingWithdrawal.value = null; overview.value = null; confirmed.value = {}; error.value = ''; notice.value = ''; busy.value = ''; void refresh() }, { immediate: true })
watch(() => props.online, () => { epoch++; pendingWithdrawal.value = null; busy.value = ''; loading.value = false; confirmed.value = {}; if (props.online) void refresh() })
watch(() => props.revision, () => { if (!busy.value) void refresh() })
watch(() => props.active, value => { if (value !== false && !busy.value) void refresh() })
onBeforeUnmount(() => { disposed = true; epoch++ })
</script>

<template>
  <section class="workflow-learning" aria-labelledby="workflow-learning-heading">
    <header class="learning-head"><div><h2 id="workflow-learning-heading">工作流经验与能力缺口</h2><p>从对话、记忆和工作流中整理可复用的做法。先核对来源，再决定是否保存为文字配方。</p></div><button type="button" class="learning-button primary" :disabled="!workspaceId || !online || !!busy || loading" @click="discover">{{ busy === 'discover' ? '分析中…' : '分析本项目记录' }}</button></header>
    <p v-if="!workspaceId" class="learning-note">请先选择一个工作区。</p>
    <p v-else-if="!online" class="learning-offline" role="status">主机离线，连接恢复后才能分析、校验与审核保存。</p>
    <p v-if="loading" class="learning-note">正在读取项目经验…</p>
    <p v-if="error" class="learning-error" role="alert">{{ error }}<button type="button" class="learning-link" :disabled="!online || !!busy" @click="refresh">重新读取</button></p>
    <p v-if="notice" class="learning-notice" role="status">{{ notice }}</p>
    <template v-if="overview">
      <div class="learning-metrics"><span>有效来源 <strong>{{ overview.activeSourceCount ?? overview.sourceCount }}</strong></span><span v-if="overview.independentTaskCount !== undefined">独立任务 <strong>{{ overview.independentTaskCount }}</strong></span><span>参考做法 <strong>{{ overview.successCount }}</strong></span><span>反例 <strong>{{ overview.failureCount }}</strong></span></div>
      <p class="learning-note">参考做法来自已完成的任务或项目记忆。能否复用，要看后续任务的实际结果。</p>
      <section class="learning-confirmed"><h3>已确认读取的 Skill</h3><p class="learning-note">仅列出当前版本的实际读取时间。采用和复用次数在能力工坊查看。</p><ul v-if="overview.confirmedSkillUses.length"><li v-for="item in overview.confirmedSkillUses" :key="item.capabilityId">{{ item.name }} · 最后读取 {{ new Date(item.lastUsedAt).toLocaleString('zh-CN') }}</li></ul><p v-else class="learning-note">暂时没有确认读取记录。</p></section>
      <article v-for="gap in overview.gaps" :key="gap.id" class="learning-gap"><h3>{{ gap.title }}</h3><p>{{ gap.summary }}</p><div class="learning-counts"><span>参考做法 {{ gap.successSourceIds.length }}</span><span>反例 {{ gap.failureSourceIds.length }}</span></div><p v-for="item in gap.effectivenessEvidence ?? []" :key="item.kind" class="learning-evidence"><strong>有效性证据：</strong>{{ item.detail }}</p><p v-if="!gap.effectivenessEvidence?.length" class="learning-note">有效性：尚无独立复核或恢复证据。</p><p v-for="item in gap.reuseEvidence" :key="item.kind" class="learning-evidence"><strong>复用证据：</strong>{{ item.detail }}</p><p v-if="!gap.reuseEvidence.length" class="learning-note">复用效果：尚无重复或恢复证据，需后续任务验证。</p></article>
      <p v-if="!overview.gaps.length" class="learning-note">暂无可用来源。完成一项任务后，可以在原对话里说「把这次做法记下来」。</p>
      <section v-for="draft in overview.drafts" :key="draft.id" class="learning-draft"><header><h3>{{ draft.name }}</h3><span class="learning-state">{{ draftState(draft) }}</span></header><p>{{ draft.summary }}</p><p v-if="draft.capabilityId" class="learning-note">能力编号：{{ draft.capabilityId }}</p><p v-if="draft.stale" class="learning-error">来源已变化，请重新分析。旧审核不能用于新来源。</p><p v-if="draft.error" class="learning-error">{{ draft.error }}</p><details class="learning-preview"><summary>查看完整文字配方</summary><dl><dt>名称</dt><dd>{{ draft.name }}</dd><dt>摘要</dt><dd>{{ draft.summary }}</dd></dl><pre>{{ draft.skillMarkdown }}</pre></details><details v-for="(source, index) in sourceList(draft)" :key="draft.sourceIds[index]" class="learning-source"><summary>来源 {{ index + 1 }} · {{ source ? sourceLabel(source) : '不可用' }} · {{ source?.title || draft.sourceIds[index] }}</summary><template v-if="source"><p v-if="sourceDetails(source)" class="learning-note">{{ sourceDetails(source) }}</p><p v-if="source.usage" class="learning-note">{{ observedTokens(source) }}</p><p v-if="source.durationMs !== undefined" class="learning-note">记录耗时：{{ source.durationMs }} ms</p><p v-if="observedInterventions(source)" class="learning-note">{{ observedInterventions(source) }}</p><p v-if="source.textTruncated" class="learning-note">来源较长，此处显示节选；请打开来源会话核对完整内容。</p><pre>{{ source.text }}</pre><div class="learning-actions">
        <button v-if="source.sessionId" type="button" class="learning-link" @click="emit('openSession', source.sessionId)">打开来源会话</button>
        <template v-if="!source.withdrawnAt && !source.sourceInvalidated">
          <div v-if="pendingWithdrawal?.draftId === draft.id && pendingWithdrawal.sourceId === source.id" class="learning-review">
            <p><template v-if="source.independence !== 'unknown'">同一原任务的其他来源也会一并撤回，</template>相关配方将停用。原对话和记忆会保留。</p>
            <div class="learning-actions">
              <button type="button" class="learning-button secondary" :disabled="!!busy" @click="pendingWithdrawal = null">取消撤回</button>
              <button type="button" class="learning-button secondary learning-error" :disabled="!!busy || loading || !online" @click="withdraw(draft, source)">确认撤回</button>
            </div>
          </div>
          <button v-else type="button" class="learning-link" :disabled="!!busy || loading || !online" @click="pendingWithdrawal = { draftId: draft.id, sourceId: source.id, fingerprint: draft.sourceFingerprint }">撤回来源</button>
        </template>
      </div></template><p v-else class="learning-error">来源已不存在，请重新分析。</p></details><p v-if="!draft.stale && draft.validation?.passed" class="learning-note">校验通过：{{ draft.validation.sourceCount }} 条来源；仅校验来源与配方结构，未执行配方。</p><div v-if="draft.reviewState === 'pending' && !draft.creationStatus && !draft.stale" class="learning-review"><label><input v-model="confirmed[draft.id]" type="checkbox" :disabled="!canReview(draft) || !!busy" />我已核对配方和来源，确认保存为文字配方。</label><div class="learning-actions"><button type="button" class="learning-button secondary" :disabled="!online || !!busy || loading || draft.stale" @click="action(draft, 'validate')">校验草案</button><button type="button" class="learning-button primary" :disabled="!canReview(draft) || !confirmed[draft.id] || !!busy || loading" @click="action(draft, 'accepted')">确认审核并保存</button><button type="button" class="learning-link" :disabled="!online || !!busy || loading || draft.stale" @click="action(draft, 'dismissed')">略过</button></div></div></section>
      <p v-if="overview.gaps.length && !overview.drafts.length" class="learning-note">点击“分析本项目记录”生成草案。草案不会自动保存或执行。</p>
    </template>
  </section>
</template>

<style scoped>
.workflow-learning{display:grid;gap:13px;min-width:0;color:var(--ink,#20252b);font-size:13px}.learning-head,.learning-draft>header{display:flex;align-items:flex-start;justify-content:space-between;gap:12px}.workflow-learning h2,.workflow-learning h3,.workflow-learning p{margin:0}.workflow-learning h2{font-size:16px}.workflow-learning h3{font-size:14px;overflow-wrap:anywhere}.learning-head p,.learning-note{margin-top:4px;color:var(--muted,#68707a);line-height:1.6;overflow-wrap:anywhere}.learning-metrics,.learning-counts,.learning-actions{display:flex;flex-wrap:wrap;gap:12px}.learning-metrics{padding:12px;border:1px solid var(--line,#e6e8eb);border-radius:8px}.learning-metrics span{display:flex;gap:6px}.learning-gap,.learning-draft{display:grid;gap:10px;min-width:0;padding:14px;border:1px solid var(--line,#e6e8eb);border-radius:10px;background:var(--surface,#fff)}.learning-gap>p,.learning-draft>p,.learning-evidence{line-height:1.6;overflow-wrap:anywhere}.learning-counts{font-size:12px;color:var(--muted,#68707a)}.learning-button{border:1px solid transparent;border-radius:7px;padding:7px 11px;font:inherit;cursor:pointer;white-space:nowrap}.learning-button.primary{background:var(--accent,#2369d8);color:#fff}.learning-button.secondary{background:#fff;border-color:var(--line-strong,#d9dde2);color:inherit}.learning-button:disabled,.learning-link:disabled{opacity:.5;cursor:default}.learning-link{border:0;background:transparent;color:var(--accent,#2369d8);font:inherit;cursor:pointer}.learning-state{flex:none;padding:3px 8px;border-radius:99px;background:#f0f3f8;color:#526078;font-size:11px}.learning-preview,.learning-source{min-width:0;padding-top:9px;border-top:1px solid var(--line,#e6e8eb)}.learning-preview summary,.learning-source summary{cursor:pointer;overflow-wrap:anywhere}.learning-preview dl{display:grid;grid-template-columns:40px minmax(0,1fr);gap:5px;margin:10px 0 0}.learning-preview dt{color:var(--muted,#68707a)}.learning-preview dd{margin:0;white-space:pre-wrap;overflow-wrap:anywhere}.workflow-learning pre{max-height:420px;overflow:auto;white-space:pre-wrap;overflow-wrap:anywhere;padding:10px;border-radius:7px;background:#f6f7f9;font:12px/1.6 ui-monospace,SFMono-Regular,Consolas,monospace}.learning-review{display:grid;gap:10px;padding-top:10px;border-top:1px solid var(--line,#e6e8eb)}.learning-review label{display:flex;align-items:flex-start;gap:7px;line-height:1.6}.learning-review input{flex:none;margin-top:4px}.learning-actions{align-items:center}.learning-notice{color:#256341;line-height:1.6}.learning-error{color:var(--danger,#a62727);line-height:1.6;overflow-wrap:anywhere}.learning-offline{padding:10px;border:1px solid #ead8b2;border-radius:8px;background:#fffaf0;color:#76531d}@media(max-width:620px){.learning-head{flex-direction:column}.learning-head>.learning-button{width:100%}.learning-draft>header{flex-wrap:wrap}.learning-metrics{gap:8px}.learning-actions>.learning-button{flex:1}}
 .learning-confirmed{display:grid;gap:7px;padding:12px;border:1px solid var(--line,#e6e8eb);border-radius:8px;background:var(--surface,#fff)}.learning-confirmed ul{display:grid;gap:5px;margin:0;padding-left:18px;color:var(--ink,#20252b);font-size:12px;overflow-wrap:anywhere}
.learning-review label { display: grid; grid-template-columns: 16px minmax(0, 1fr); align-items: start; margin: 0; }
.learning-review input[type=checkbox] { width: 16px; height: 16px; padding: 0; margin: 4px 0 0; }
</style>
