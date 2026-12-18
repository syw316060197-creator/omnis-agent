<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { TaskIntentDraft, TaskIntentHandoff, TaskIntentMode, TaskIntentTarget } from '../../shared/task-intent.js'
import type { TaskKind } from '../../shared/types.js'
import { createTaskIntentDraft, inferTaskIntent, isProjectAnalysisRequest } from '../task-intent.js'

const props = withDefaults(defineProps<{
  goal: string
  mode: TaskIntentMode
  workspaceId: string | null
  workspaceName: string
  sessionId: string | null
  taskKind: TaskKind
  engineId: string
  engineName: string
  sources: { name: string; content: string }[]
  canAnalyze?: boolean
  codingAvailable?: boolean
  disabled?: boolean
}>(), { codingAvailable: false, disabled: false })
const emit = defineEmits<{
  'update:mode': [value: TaskIntentMode]
  handoff: [value: TaskIntentHandoff]
  overrides: []
}>()

const routeOverride = ref<TaskIntentTarget | 'auto'>('auto')
const proposal = computed(() => inferTaskIntent(props.goal, props.mode))
const target = computed(() => routeOverride.value === 'auto' ? props.taskKind === 'conversation' ? proposal.value.target : 'chat' : routeOverride.value)
const targetLabels: Record<TaskIntentTarget, string> = { chat: '直接回答', document: '撰写文稿', workflow: '分步执行', schedule: '定时任务', coding: '隔离编程' }
const readRequest = computed(() => props.mode === 'smart' && props.taskKind === 'conversation' && proposal.value.target === 'chat' && props.canAnalyze && !!props.workspaceId && isProjectAnalysisRequest(props.goal))
const analysis = computed(() => routeOverride.value === 'auto' && !!readRequest.value)
const review = computed(() => ['workflow','schedule','coding'].includes(target.value))
watch(() => props.goal, value => { if (!value.trim()) routeOverride.value = 'auto' })
watch(() => [props.sessionId, props.workspaceId, props.taskKind], () => { routeOverride.value = 'auto' })
function openHandoff() {
  const destination = target.value
  if (props.disabled || !props.goal.trim() || destination === 'chat' || destination === 'document') return
  const draft = createTaskIntentDraft({ mode: props.mode, target: destination, goal: props.goal, sources: props.sources,
    scope: { workspaceId: props.workspaceId, sessionId: props.sessionId, taskKind: destination === 'coding' ? 'coding' : 'analysis', engineId: props.engineId },
    delivery: destination === 'coding' ? 'answer' : destination })
  emit('handoff', { target: destination, draft })
}
function prepareCoding() { routeOverride.value = 'coding' }
defineExpose({ target, analysis, review, openHandoff, prepareCoding })
</script>

<template>
  <section class="task-intent" aria-label="自然语言任务入口">
    <slot name="goal" />
    <div v-if="goal.trim()" class="intent-review-row">
      <select v-if="taskKind === 'conversation'" v-model="routeOverride" :disabled="disabled" aria-label="任务路线">
        <option value="auto">自动 · {{ readRequest ? '只读分析' : targetLabels[proposal.target] }}</option>
        <option v-for="(label, key) in targetLabels" :key="key" :value="key">{{ label }}</option>
      </select>
      <span v-if="review" class="intent-hint">{{ target === 'coding' ? '需确认写入权限' : '核对后启用' }}</span>
      <span v-else-if="analysis" class="intent-hint">只读查看当前项目</span>
      <span v-else-if="target === 'document'" class="intent-hint">正文自动存入成果</span>
      <slot name="mode-actions" />
    </div>
    <slot name="preflight" />
  </section>
</template>
<style scoped>
.task-intent { display: flex; align-items: center; flex-wrap: wrap; gap: 2px 6px; min-width: 0; padding: 2px 12px; }
.intent-review-row { display: contents; font-size: 12px; color: var(--muted); }
.intent-review-row select { max-width: 100%; background: transparent; color: var(--ink-secondary); padding: 4px; border: 0; border-radius: 6px; font: inherit; min-height: 30px; }
.intent-review-row select:hover { background: var(--hover); }
.intent-review-row :slotted(button) { order: 1; margin-left: auto; }
</style>
