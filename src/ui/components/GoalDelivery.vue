<script setup lang="ts">
import { computed, ref } from 'vue'
import type { WorkflowRun } from '../../shared/workflows'
import type { TaskIntentDraft, TaskIntentHandoff } from '../../shared/task-intent'
import type { LibraryItemDetail } from '../../shared/library'
import { goalEvidence, reviewedDelivery } from '../../shared/goal-desk'
import { api, errorText } from '../api'
import DesktopHandoff from './DesktopHandoff.vue'

const props = defineProps<{ run: WorkflowRun; online: boolean }>()
const emit = defineEmits<{ handoff: [value: TaskIntentHandoff]; openSession: [sessionId: string] }>()
const delivery = computed(() => reviewedDelivery(props.run))
const evidence = computed(() => delivery.value?.evidence ?? goalEvidence(props.run))
const saving = ref(false), error = ref(''), notice = ref(''), codingDraftAuthorized = ref(false)
function draftFor(target: 'document' | 'coding' | 'schedule'): TaskIntentDraft | null {
  const value = delivery.value
  if (!value) return null
  const taskKind = target === 'coding' ? 'coding' : 'analysis'
  const goal = target === 'document' ? value.title : target === 'coding'
    ? `根据已复核成果处理后续实现：${props.run.goal}`
    : `按计划重新检查：${props.run.goal}`
  return {
    mode: 'smart', target, goal,
    sources: [{ name: `${value.title.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 180)}.md`, content: value.documentText }],
    scope: { workspaceId: props.run.workspaceId, sessionId: value.sessionId, taskKind, engineId: target === 'coding' ? 'codex' : props.run.engineId },
    budget: { ...(props.run.policy ? { maxAttempts: props.run.policy.maxAttempts, ...(props.run.policy.maxTokens == null ? {} : { maxTokens: props.run.policy.maxTokens }), ...(props.run.policy.maxCostUsd == null ? {} : { maxCostUsd: props.run.policy.maxCostUsd }) } : {}) },
    delivery: target === 'document' ? 'document' : target === 'schedule' ? 'schedule' : 'answer',
    ...(target === 'document' ? { document: { title: value.title, content: value.documentText } } : {}),
    ...(target === 'schedule' ? { schedule: { mode: 'once' as const, maxRuns: 1 } } : {}),
  }
}
function handoff(target: 'document' | 'coding' | 'schedule') {
  const draft = draftFor(target)
  if (!draft) return
  if (target === 'coding') emit('handoff', { target, draft, authorization: { isolatedWorktree: true } })
  else emit('handoff', { target, draft })
}
async function archive() {
  if (!props.online || saving.value || !delivery.value) return
  saving.value = true
  error.value = notice.value = ''
  try {
    const result = await api<LibraryItemDetail>('/workflows/' + encodeURIComponent(props.run.id) + '/archive', { method: 'POST', body: {} })
    notice.value = '已归档成果与执行记录到个人资料库 · ' + result.title + ' · v' + result.version + (result.version > 1 ? '（保留已有编辑）' : '')
  } catch (cause) { error.value = errorText(cause) }
  finally { saving.value = false }
}
function download() {
  if (!delivery.value) return
  const a = document.createElement('a')
  a.href = URL.createObjectURL(new Blob([delivery.value.documentText], { type: 'text/markdown;charset=utf-8' }))
  a.download = delivery.value.title.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 100) + '.md'
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 30000)
}
</script>

<template>
  <div v-if="delivery" class="goal-delivery">
    <section aria-label="经复核成果" class="goal-report">
      <header><strong>{{ delivery.title }}</strong><span class="goal-review-stamp">独立复核通过</span></header>
      <p>{{ run.nodes.find(n => n.workflowRole === 'goal-reviewer')?.review?.summary }}</p>
      <pre>{{ delivery.documentText }}</pre>
    </section>
    <div class="row goal-actions">
      <button class="button compact" type="button" @click="download">下载经复核成果</button>
      <button class="button compact" type="button" :disabled="saving || !online" @click="archive">归档成果与记录</button>
      <button class="button compact" type="button" @click="handoff('document')">送到文稿编辑与导出</button>
      <button class="button compact" type="button" @click="handoff('schedule')">创建定时检查草稿</button>
      <label class="goal-code-consent"><input v-model="codingDraftAuthorized" type="checkbox" aria-label="确认转换为隔离编程草稿" />我确认把经复核成果转换成隔离编程任务草稿</label>
      <button class="button compact secondary" type="button" :disabled="!codingDraftAuthorized" @click="handoff('coding')">另开隔离编程草稿</button>
    </div>
    <p v-if="error" role="alert" class="inline-error">{{ error }}</p>
    <p v-if="notice" role="status">{{ notice }}</p>
    <details class="goal-technical">
      <summary>技术执行记录 · {{ evidence.length }} 条尝试</summary>
      <pre aria-label="技术执行记录">{{ delivery.technicalRecord }}</pre>
      <article v-for="item in evidence" :key="`${item.nodeId}:${item.number}:${item.sessionId}`" class="goal-evidence-row">
        <div><strong>{{ item.title }} · #{{ item.number }}</strong><span>{{ item.engineId }} · {{ item.status }}</span></div>
        <pre>{{ item.result || '此尝试没有保存结果正文。' }}{{ item.resultTruncated ? '\n结果已截断；完整记录请打开证据会话。' : '' }}</pre>
        <p v-if="item.error" class="inline-error">{{ item.error }}</p>
        <p v-if="item.review" class="goal-review-evidence">第 {{ item.review.round }} 轮复核 · {{ item.review.verdict }}：{{ item.review.summary }}</p>
        <div v-for="tool in item.toolEvidence ?? []" :key="tool.invocationId" class="goal-tool-evidence"><strong>{{ tool.name }} · v{{ tool.version }} · {{ tool.status }}</strong><small>{{ tool.source }} · SHA-256 {{ tool.hash }} · {{ tool.durationMs }} ms · {{ tool.resultBytes }} 字节</small><small>{{ tool.inputSummary }}</small></div>
        <button class="text-button" type="button" :disabled="!item.sessionId" @click="item.sessionId && emit('openSession', item.sessionId)">打开证据会话</button>
      </article>
    </details>
    <DesktopHandoff :title="delivery.title" :text="delivery.documentText" />
  </div>
</template>

<style scoped>
.goal-delivery{display:grid;gap:10px;min-width:0;font-size:13px;line-height:1.6}
.goal-delivery p{margin:0;overflow-wrap:anywhere;white-space:pre-wrap}
.goal-report,.goal-technical{display:grid;gap:8px;min-width:0;padding:10px;border:1px solid var(--line);border-radius:8px;background:#fff}
.goal-report header,.goal-evidence-row>div:first-child{display:flex;align-items:center;justify-content:space-between;gap:8px}
.goal-report pre,.goal-technical>pre,.goal-evidence-row>pre{margin:0;max-height:320px;overflow:auto;padding:10px;background:var(--subtle,#f6f7f9);white-space:pre-wrap;overflow-wrap:anywhere;font:inherit}
.goal-review-stamp{padding:2px 7px;border-radius:999px;background:#eaf6ee;color:#256341;font-size:11px;white-space:nowrap}
.goal-delivery summary{color:#514dc0;cursor:pointer}
.goal-actions{flex-wrap:wrap}
.goal-code-consent{display:flex;align-items:center;gap:6px;color:var(--muted);font-size:11px}
.goal-evidence-row{display:grid;gap:6px;padding:9px 0;border-top:1px solid var(--line)}
.goal-evidence-row>div:first-child span,.goal-tool-evidence small{color:var(--muted);font-size:11px}
.goal-review-evidence{padding:6px 8px;border-left:3px solid #d2a23f;background:#fffaf0}
.goal-tool-evidence{display:grid;gap:3px;padding:7px;border:1px solid var(--line);border-radius:6px;background:var(--subtle,#f6f7f9)}
</style>
