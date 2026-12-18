<script setup lang="ts">
import { requestSummary } from '../attachments'
import { computed, ref, watch } from 'vue'
import { api, errorText } from '../api'
import type { CollaborationDetail, CollaborationPhase, CollaborationStageKind } from '../../shared/collaboration'
import type { Turn } from '../../shared/types'
import { formatCost, statusLabels } from '../state'
import { engineNames } from '../workbench'

const props = defineProps<{ turn: Turn; detail?: CollaborationDetail; loading?: boolean; error?: string; busy?: boolean; docked?: boolean }>()
const emit = defineEmits<{ cancel: []; retry: []; refresh: []; dock: [] }>()
const phaseLabels: Record<CollaborationPhase, string> = { planning: '正在规划', waiting: '子分析进行中', synthesizing: '正在汇总', completed: '已完成', failed: '失败', cancelled: '已取消', interrupted: '已中断' }
const stageLabels: Record<CollaborationStageKind, string> = { plan: '规划', child: '子分析', synthesis: '汇总' }
const codingStageLabels: Record<CollaborationStageKind, string> = { plan: '规划', child: '编码子任务', synthesis: '集成' }
const coding = computed(() => props.turn.taskKind === 'coding')
const automatic = computed(() => props.turn.autoDelegate === true)
const comparison = ref<string | null>(null), comparing = ref(false), comparisonError = ref('')
watch(() => props.turn.id, () => { comparison.value = null; comparisonError.value = ''; comparing.value = false })
async function toggleDiff() {
  if (comparison.value !== null) { comparison.value = null; return }
  const id = props.turn.id
  comparing.value = true; comparisonError.value = ''
  try {
    const result = await api<{ diff: string }>('/turns/' + encodeURIComponent(id) + '/integration-diff')
    if (props.turn.id === id) comparison.value = result.diff
  } catch (error) { if (props.turn.id === id) comparisonError.value = errorText(error) }
  finally { if (props.turn.id === id) comparing.value = false }
}
const phase = computed(() => {
  if (props.turn.status === 'completed' && (props.turn.collaborationOutcome === 'partial' || props.detail?.outcome === 'partial')) return '部分完成'
  if (!props.detail) return statusLabels[props.turn.status]
  if (coding.value && !automatic.value) return ({ planning: '正在规划', waiting: '编码子任务进行中', synthesizing: '正在集成', completed: '已完成', failed: '失败', cancelled: '已取消', interrupted: '已中断' } as const)[props.detail.phase]
  return phaseLabels[props.detail.phase]
})
const title = computed(() => automatic.value ? '自动协作' : coding.value ? '协作编码' : '协作分析')
const labels = computed(() => coding.value && !automatic.value ? codingStageLabels : stageLabels)
const taskLimit = computed(() => props.turn.maxTasks === 0 ? '每批不限条数' : props.turn.maxTasks ? '每批最多 ' + props.turn.maxTasks + ' 项' : '按已保存的批次预算执行')
const workflow = computed(() => automatic.value ? '主工具规划 → 独立文本子任务 → 主工具综合。' + taskLimit.value + '；子任务不修改项目。简单对话可直接回答。' : coding.value ? '规划 → 独立工作树中的编码子任务 → 集成。' + taskLimit.value + '；Git 路径信息来自实际执行记录。' : '规划 → 子分析 → 汇总。' + taskLimit.value + '。展开可查看各阶段的实际结果。')
const routing = computed(() => {
  if (automatic.value) return '主工具：' + (engineNames[props.turn.engineId] || props.turn.engineId) + (props.turn.delegationEngines?.length ? ' · 允许委派：' + props.turn.delegationEngines.map(id => engineNames[id] || id).join('、') : '')
  if (coding.value) return '主任务：Codex'
  const engine = props.turn.childEngineId === 'openai' ? 'OpenAI' : props.turn.childEngineId === 'codex' ? 'Codex' : '继承主任务引擎'
  return `子分析：${engine} · ${props.turn.childModel || '使用默认配置'}${props.turn.nestedAnalysis ? ' · 可继续追问 1 次' : ''}`
})
const stages = computed(() => [...(props.detail?.stages ?? [])].sort((a, b) => ({ plan: 0, child: 1, synthesis: 2 })[a.kind] - ({ plan: 0, child: 1, synthesis: 2 })[b.kind] || a.ordinal - b.ordinal))
const dependencyNames = (ids: string[]) => ids.map(id => stages.value.find(stage => stage.taskId === id)?.title || id).join('、')
const bounded = (value: string) => value.length > 32768 ? `${value.slice(0, 32768)}\n[已截断；仅显示前 32,768 字符]` : value
const date = (value: string | null) => value ? new Date(value).toLocaleString('zh-CN') : '尚未开始'
</script>

<template>
  <section class="collaboration-panel" :class="{ 'coding-collaboration-panel': coding }" :data-turn-id="turn.id" :aria-label="`${title}：${requestSummary(turn)}`">
    <header class="collaboration-head">
      <div><strong>{{ title }}</strong><span class="status-pill" :class="turn.status" role="status">{{ phase }}</span></div>
      <div class="collaboration-actions">
        <button v-if="!docked" :id="'agent-trigger-' + turn.id" type="button" class="button compact" aria-label="查看子智能体" @click="emit('dock')">查看子智能体</button>
        <button v-if="['queued', 'running'].includes(turn.status)" class="button compact" type="button" :disabled="busy" @click="emit('cancel')">取消协作</button>
        <button v-else-if="['failed', 'cancelled', 'interrupted'].includes(turn.status)" class="button compact" type="button" :disabled="busy" @click="emit('retry')">重试协作</button>
        <button class="text-button" type="button" :disabled="loading" @click="emit('refresh')">刷新详情</button>
      </div>
    </header>
    <p class="collaboration-note">{{ workflow }}</p>
    <p class="collaboration-routing-summary">{{ routing }}</p>
    <p v-if="turn.collaborationOutcome === 'partial' || detail?.outcome === 'partial'" role="status" class="collaboration-note">部分结果：必要步骤尚未完成，请核对标出的缺口。</p>
    <p v-if="detail?.totalUsage" class="collaboration-note">本项工作累计（含规划、重试和复核）：输入 {{ detail.totalUsage.inputTokens ?? '未知' }} · 输出 {{ detail.totalUsage.outputTokens ?? '未知' }} · 缓存 {{ detail.totalUsage.cachedTokens ?? '未知' }} tokens · 费用 {{ formatCost(detail.totalUsage.costUsd) }}</p>
    <template v-if="coding && !automatic && turn.status === 'completed'">
      <p class="collaboration-note">已集成到独立分支。是否通过测试须查看实际验证记录；Git 集成不表示测试已通过。</p>
      <button type="button" class="button compact" :aria-expanded="comparison !== null" :disabled="comparing" @click="toggleDiff">{{ comparing ? '正在比较…' : comparison === null ? '查看集成提交差异' : '收起集成差异' }}</button>
      <p v-if="comparisonError" role="alert" class="inline-error">{{ comparisonError }}</p>
      <pre v-if="comparison !== null" class="collaboration-result">{{ comparison || '集成提交与基准内容一致。' }}</pre>
    </template>
    <p v-if="loading && !detail" class="collaboration-note" role="status">正在读取协作详情…</p>
    <p v-if="error" class="inline-error" role="alert">{{ error }}</p>
    <p v-if="turn.error" class="inline-error">{{ bounded(turn.error) }}</p>
    <div v-if="detail" class="collaboration-stages">
      <details v-for="stage in stages" :key="stage.id" class="collaboration-stage" :data-stage-id="stage.id" :data-stage-kind="stage.kind">
        <summary><span class="collaboration-stage-kind">{{ labels[stage.kind] }}<template v-if="stage.kind === 'child'"> {{ stage.ordinal + 1 }}</template></span><strong>{{ bounded(stage.title) }}</strong><span v-if="stage.engineId" class="collaboration-stage-engine">{{ engineNames[stage.engineId] || stage.engineId }}</span><span class="status-pill" :class="stage.status">{{ statusLabels[stage.status] }}</span></summary>
        <div class="collaboration-evidence">
          <p v-if="stage.kind === 'child' && stage.required !== undefined" class="collaboration-note">{{ stage.required ? '必要步骤' : '可选咨询：失败会保留缺口并继续其他工作' }}</p>
          <p v-if="stage.dependsOn?.length" class="collaboration-note">依赖：{{ dependencyNames(stage.dependsOn) }}</p>
          <p v-if="stage.blockedBy?.length" class="collaboration-note">依赖未完成，本步骤未执行：{{ dependencyNames(stage.blockedBy) }}</p>
          <p v-if="stage.materialScope" class="collaboration-note">允许材料：{{ bounded(stage.materialScope) }}</p>
          <p v-if="stage.deliverable" class="collaboration-note">交付要求：{{ bounded(stage.deliverable) }}</p>
          <p v-if="stage.reusedFrom" class="collaboration-note">沿用上次已完成的步骤回执，本次未重复调用；用量计在原尝试中。</p>
          <p v-if="stage.error" class="inline-error">{{ bounded(stage.error) }}</p>
          <section v-if="stage.kind === 'child' && stage.delegation" class="collaboration-delegation" :data-delegation-status="stage.delegation.status">
            <div class="collaboration-delegation-head"><strong>只读追问</strong><span class="status-pill" :class="stage.delegation.status">{{ ({ running: '进行中', completed: '已完成', failed: '失败' } as const)[stage.delegation.status] }}</span></div>
            <p>{{ bounded(stage.delegation.question) }}</p>
            <p v-if="stage.delegation.error" class="inline-error">{{ bounded(stage.delegation.error) }}</p>
            <pre v-if="stage.delegation.result" class="collaboration-result">{{ bounded(stage.delegation.result) }}</pre>
          </section>
          <dl v-if="coding && !automatic && (stage.worktree || stage.branch || stage.baseCommit || stage.commit)" class="collaboration-git-evidence">
            <template v-if="stage.worktree"><dt>独立工作树</dt><dd><code>{{ bounded(stage.worktree) }}</code></dd></template>
            <template v-if="stage.branch"><dt>分支</dt><dd><code>{{ bounded(stage.branch) }}</code></dd></template>
            <template v-if="stage.baseCommit"><dt>基准提交</dt><dd><code>{{ bounded(stage.baseCommit) }}</code></dd></template>
            <template v-if="stage.commit"><dt>结果提交</dt><dd><code>{{ bounded(stage.commit) }}</code></dd></template>
          </dl>
          <pre v-if="stage.result" class="collaboration-result">{{ bounded(stage.result) }}</pre>
          <p v-else class="collaboration-note">{{ ['queued', 'running'].includes(stage.status) ? '等待阶段结果。' : '此阶段没有返回结果。' }}</p>
          <p class="collaboration-note">开始：{{ date(stage.startedAt) }}<br />完成：{{ stage.completedAt ? date(stage.completedAt) : '尚未完成' }}</p>
          <p class="collaboration-note">输入 {{ stage.usage.inputTokens ?? '未知' }} · 输出 {{ stage.usage.outputTokens ?? '未知' }} · 缓存 {{ stage.usage.cachedTokens ?? '未知' }} tokens · 费用 {{ formatCost(stage.usage.costUsd) }}</p>
        </div>
      </details>
      <p v-if="!stages.length" class="collaboration-note">任务已保存，等待规划阶段。</p>
    </div>
  </section>
</template>
