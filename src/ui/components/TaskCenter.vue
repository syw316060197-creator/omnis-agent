<script setup lang="ts">
import { requestSummary } from '../attachments'
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import {
  ArrowUpRight, BookOpenCheck, CheckCheck, CircleAlert, Clock3, LayoutDashboard, ListTodo, LoaderCircle, RotateCcw, Square, Workflow, X,
} from 'lucide-vue-next'
import type { Bootstrap, Engine, Session, SessionActivityState, SessionDetail, Turn, Workspace } from '../../shared/types'
import type { TaskIntentDraft, TaskIntentHandoff } from '../../shared/task-intent'
import { api, errorText } from '../api'
import { formatTime, statusLabels } from '../state'
import { taskCenterEntries } from '../shell'
import { taskOverviewRows } from '../taskOverview'
import TurnError from './TurnError.vue'
import SchedulesPanel from './SchedulesPanel.vue'
import WorkflowLearning from './WorkflowLearning.vue'
import GoalDelivery from './GoalDelivery.vue'
import type { GoalNotice } from '../../shared/goal-desk'
import WorkflowsPanel from './WorkflowsPanel.vue'

const props = defineProps<{ goalEntry?: boolean; initialSchedules?: boolean; intentDraft?: TaskIntentDraft | null; data: Bootstrap; sessions: Session[]; workspaces: Workspace[]; workspaceId: string | null; currentSessionId?: string | null; currentWorkspaceId?: string | null; engines: Engine[]; states: Record<string, SessionActivityState>; running: number; queued: number; revision: number; online: boolean; performAction: (turn: Turn, operation: 'cancel' | 'retry') => Promise<unknown> }>()
const emit = defineEmits<{ close: []; select: [id: string]; changed: []; handoff: [value: TaskIntentHandoff]; createSession: [workspaceId: string]; returnToComposer: [] }>()
const entries = computed(() => taskCenterEntries(props.sessions, props.states))
const sessionQuery = ref('')
const sessionStateFilter = ref<SessionActivityState | 'all'>('all')
const workspaceNames = computed(() => new Map(props.workspaces.map(item => [item.id, item.name])))
const filteredEntries = computed(() => {
  const query = sessionQuery.value.trim().toLocaleLowerCase()
  return entries.value.filter(entry => {
    if (sessionStateFilter.value !== 'all' && entry.state !== sessionStateFilter.value) return false
    if (!query) return true
    const title = entry.session.title.toLocaleLowerCase()
    const workspace = (workspaceNames.value.get(entry.session.workspaceId) ?? '').toLocaleLowerCase()
    return title.includes(query) || workspace.includes(query)
  })
})
const attention = computed(() => entries.value.filter(entry => entry.state === 'attention').length)
const selected = ref<string | null>(entries.value[0]?.session.id ?? null)
const activeView = ref<'overview' | 'tasks' | 'workflows' | 'schedules' | 'learning'>(props.initialSchedules ? 'schedules' : props.goalEntry ? 'workflows' : 'overview')
const mountedViews = ref(new Set([activeView.value]))
watch(activeView, view => { mountedViews.value.add(view) }, { flush: 'sync' })
const workflowSessionId = computed(() => props.sessions.find(item => item.id === props.currentSessionId && item.workspaceId === props.workspaceId)?.id ?? null)
const notices = computed(() => props.data.goalNotices?.filter(item => item.workspaceId === props.workspaceId) ?? [])
const overviewRows = computed(() => taskOverviewRows(entries.value, notices.value, new Map(props.workspaces.map(item => [item.id, item.name]))))
const focusRun = ref('')
const panel = ref<InstanceType<typeof WorkflowsPanel>>()
const workflowIntentDraft = ref<TaskIntentDraft | null>(props.intentDraft?.target === 'workflow' ? props.intentDraft : null)
const scheduleIntentDraft = ref<TaskIntentDraft | null>(props.intentDraft?.target === 'schedule' ? props.intentDraft : null)
const scheduleDraftRevision = ref(0)
function applyIntentDraft(draft: TaskIntentDraft | null | undefined) {
  if (draft?.target === 'workflow') { workflowIntentDraft.value = draft; activeView.value = 'workflows' }
  else if (draft?.target === 'schedule') { scheduleIntentDraft.value = draft; scheduleDraftRevision.value++; activeView.value = 'schedules' }
}
function handleHandoff(value: TaskIntentHandoff) {
  if (value.target === 'schedule') { scheduleIntentDraft.value = value.draft; scheduleDraftRevision.value++; activeView.value = 'schedules'; return }
  if (value.target === 'workflow') { workflowIntentDraft.value = value.draft; activeView.value = 'workflows'; return }
  emit('handoff', value)
}
async function openNotice(id: string) {
  focusRun.value = id
  activeView.value = 'workflows'
  await nextTick()
  panel.value?.focusRecord(id)
}
function openOverviewRow(row: (typeof overviewRows.value)[number]) {
  if (row.kind === 'goal') { void openNotice(row.targetId); return }
  sessionQuery.value = ''
  sessionStateFilter.value = 'all'
  selected.value = row.targetId
  activeView.value = 'tasks'
}
const noticeLabels = { paused: '待确认', interrupted: '已中断', failed: '需处理', completed: '已完成' }
const reading = ref(''), noticeError = ref('')
async function dismiss(item: GoalNotice) {
  if (!props.online || reading.value) return
  reading.value = item.id
  noticeError.value = ''
  try {
    await api('/workflows/' + encodeURIComponent(item.id) + '/acknowledge', { method: 'POST', body: { stamp: item.stamp } })
    emit('changed')
  } catch (cause) { noticeError.value = errorText(cause) }
  finally { reading.value = '' }
}
const detail = ref<SessionDetail | null>(null), loading = ref(false), error = ref(''), busy = ref('')
let epoch = 0
const labels = { running: '执行中', queued: '排队中', attention: '需处理' }
async function load() {
  const current = ++epoch, id = selected.value
  if (detail.value?.session.id !== id) detail.value = null
  if (!props.online || activeView.value !== 'tasks') { loading.value = false; return }
  error.value = ''
  if (!id) { loading.value = false; return }
  loading.value = true
  try { const data = await api<SessionDetail>(`/sessions/${encodeURIComponent(id)}`); if (current === epoch && id === selected.value) detail.value = data }
  catch (cause) { if (current === epoch) error.value = errorText(cause) }
  finally { if (current === epoch) loading.value = false }
}
async function action(turn: Turn, operation: 'cancel' | 'retry') {
  const id = selected.value
  if (busy.value || !props.online) return
  busy.value = turn.id; error.value = ''
  try { await props.performAction(turn, operation); emit('changed'); if (id === selected.value) await load() }
  catch (cause) { if (id === selected.value) error.value = errorText(cause) }
  finally { busy.value = '' }
}
function retryOrReview(turn: Turn) {
  if (turn.schedule) { activeView.value = 'schedules'; return }
  void action(turn, 'retry')
}
watch([selected, activeView, () => props.online], () => { void load() }, { immediate: true })
watch(() => props.revision, () => { void load() })
watch(() => props.intentDraft, draft => applyIntentDraft(draft), { deep: true, immediate: true })
watch(filteredEntries, items => {
  if (items.some(item => item.session.id === selected.value)) return
  selected.value = items[0]?.session.id ?? null
})
onBeforeUnmount(() => { epoch++ })
</script>

<template>
  <div class="modal-scrim" @click.self="emit('close')">
    <section class="task-center modal" role="dialog" aria-modal="true" aria-labelledby="task-center-title">
      <header class="modal-header"><div class="title-with-icon"><ListTodo :size="18" aria-hidden="true" /><h2 id="task-center-title">任务中心</h2></div><button class="icon-button" aria-label="关闭任务中心" @click="emit('close')"><X :size="18" /></button></header>
      <nav class="task-center-tabs" aria-label="任务类型">
        <button :class="{ active: activeView === 'overview' }" :aria-pressed="activeView === 'overview'" @click="activeView = 'overview'"><LayoutDashboard :size="15" aria-hidden="true" /><span>工作概览</span></button>
        <button :class="{ active: activeView === 'tasks' }" :aria-pressed="activeView === 'tasks'" @click="activeView = 'tasks'"><ListTodo :size="15" aria-hidden="true" /><span>会话任务</span></button>
        <button :class="{ active: activeView === 'workflows' }" :aria-pressed="activeView === 'workflows'" @click="activeView = 'workflows'"><Workflow :size="15" aria-hidden="true" /><span>工作流</span></button>
        <button :class="{ active: activeView === 'schedules' }" :aria-pressed="activeView === 'schedules'" @click="activeView = 'schedules'"><Clock3 :size="15" aria-hidden="true" /><span>定时任务</span></button>
        <button :class="{ active: activeView === 'learning' }" :aria-pressed="activeView === 'learning'" @click="activeView = 'learning'"><BookOpenCheck :size="15" aria-hidden="true" /><span>经验与 Skill</span></button>
      </nav>
      <section v-if="activeView === 'overview'" class="task-overview" aria-label="可操作工作概览">
        <p v-if="!online" class="task-center-offline" role="status">主机离线；以下显示上次读取的状态，恢复连接后可处理。</p>
        <div class="task-overview-stats"><button type="button" @click="activeView = 'tasks'"><strong>{{ running }}</strong><span>执行中</span></button><button type="button" @click="activeView = 'tasks'"><strong>{{ queued }}</strong><span>排队中</span></button><button type="button" @click="activeView = 'tasks'"><strong>{{ attention }}</strong><span>需处理会话</span></button><button type="button" @click="activeView = 'workflows'"><strong>{{ notices.length }}</strong><span>目标提醒</span></button></div>
        <section v-if="overviewRows.length" class="task-overview-block"><h3>要处理的工作</h3><button v-for="row in overviewRows.slice(0, 12)" :key="`${row.kind}:${row.id}`" class="task-overview-item" :data-urgency="row.urgency" type="button" @click="openOverviewRow(row)"><span><strong>{{ row.title }}</strong><small>{{ row.detail }}</small></span><ArrowUpRight :size="14" /></button></section>
        <section v-if="!overviewRows.length && !entries.length && !notices.length" class="task-overview-empty"><span class="task-empty-icon"><CheckCheck :size="19" aria-hidden="true" /></span><div><h3>{{ online ? '目前没有待处理的工作' : '上次读取时没有待处理的工作' }}</h3><p>{{ online ? '新的运行任务或目标提醒会显示在这里。' : '主机恢复连接后会显示最新任务状态。' }}</p></div><div class="task-overview-empty-actions"><button class="button compact" type="button" @click="activeView = 'workflows'">查看工作流</button><button class="button compact secondary" type="button" @click="activeView = 'schedules'">管理定时任务</button></div></section>
      </section>
      <template v-if="activeView === 'tasks'">
      <div class="task-center-stats"><span><i class="session-dot running" /><strong>{{ running }}</strong> 执行中</span><span><Clock3 :size="13" /><strong>{{ queued }}</strong> 排队中</span><span><CircleAlert :size="13" /><strong>{{ attention }}</strong> 需处理会话</span></div>
      <p v-if="!online" class="task-center-offline" role="status">主机连接已断开，以下为上次读取的任务状态。</p>
      <div class="task-center-filters" role="search" aria-label="筛选会话任务">
        <input v-model="sessionQuery" type="search" aria-label="搜索会话任务" placeholder="搜索会话或工作区" />
        <nav class="task-center-state-filters" aria-label="按任务状态筛选">
          <button type="button" :aria-pressed="sessionStateFilter === 'all'" @click="sessionStateFilter = 'all'">全部</button>
          <button v-for="state in ['running', 'queued', 'attention'] as const" :key="state" type="button" :aria-pressed="sessionStateFilter === state" @click="sessionStateFilter = state">{{ labels[state] }}</button>
        </nav>
      </div>
      <div class="task-center-body">
        <template v-if="filteredEntries.length">
        <nav class="task-center-sessions" aria-label="活动或需处理的会话"><button v-for="entry in filteredEntries" :key="entry.session.id" :class="{ 'task-center-session-item': true, selected: selected === entry.session.id }" :data-session-id="entry.session.id" :aria-pressed="selected === entry.session.id" type="button" @click="selected = entry.session.id"><span class="session-dot" :class="entry.state" /><span><strong>{{ entry.session.title }}</strong><small>{{ workspaceNames.get(entry.session.workspaceId) ?? '工作区' }} · {{ labels[entry.state] }}</small></span></button></nav>
        <div class="task-center-detail">
          <div v-if="loading" class="panel-loading"><LoaderCircle :size="18" class="spin" />正在读取这段会话的任务…</div>
          <p v-if="error" class="panel-error" role="alert">{{ error }}<button class="text-button" @click="load">重试读取</button></p>
          <template v-if="detail"><div class="task-detail-heading"><div><h3>{{ detail.session.title }}</h3><p>{{ workspaces.find(workspace => workspace.id === detail!.session.workspaceId)?.name }}</p></div><button class="button compact" @click="emit('select', detail.session.id)">打开会话<ArrowUpRight :size="13" /></button></div><article v-for="turn in [...detail.turns].reverse()" :key="turn.id" class="task-center-turn"><header><span class="status-pill" :class="turn.status">{{ statusLabels[turn.status] }}</span><small>{{ formatTime(turn.createdAt) }}</small></header><p>{{ requestSummary(turn) }}</p><TurnError v-if="turn.error" :turn="turn" /><footer><small>{{ engines.find(engine => engine.id === turn.engineId)?.name || turn.engineId }}<template v-if="turn.nativeSession"> · 原生{{ turn.nativeSession.resumed ? '会话已续接' : '新会话' }} · {{ turn.nativeSession.model || '本机默认模型' }}</template></small><button v-if="['running', 'queued'].includes(turn.status)" class="button compact danger-ghost" :disabled="!!busy || !online" @click="action(turn, 'cancel')"><Square :size="11" />停止</button><button v-else-if="['failed', 'interrupted', 'cancelled'].includes(turn.status)" class="button compact" :disabled="!!busy || !online" @click="retryOrReview(turn)"><RotateCcw :size="12" />{{ turn.schedule ? '在定时任务中核对' : '重试' }}</button></footer></article><p v-if="!detail.turns.length" class="panel-intro">这段会话还没有任务。</p></template>
        </div>
        </template>
        <div v-else-if="entries.length" class="task-center-empty task-center-filter-empty" role="status"><span class="task-empty-icon"><CheckCheck :size="20" stroke-width="1.5" aria-hidden="true" /></span><h3>没有匹配的会话</h3><p>试试其他名称或任务状态。</p><button class="button compact" type="button" @click="sessionQuery = ''; sessionStateFilter = 'all'">清除筛选</button></div>
        <div v-else class="task-center-empty" role="status"><span class="task-empty-icon"><CheckCheck :size="20" stroke-width="1.5" aria-hidden="true" /></span><h3>{{ online ? '目前没有待处理会话' : '上次读取时没有待处理会话' }}</h3><p>正在执行、排队或需要处理的会话会显示在这里。</p></div>
      </div>
      </template>
      <div v-if="mountedViews.has('schedules')" v-show="activeView === 'schedules'" class="task-center-workflows"><SchedulesPanel :data="data" :online="online" :active="activeView === 'schedules'" :current-session-id="currentSessionId" :current-workspace-id="currentWorkspaceId ?? workspaceId" :intent-draft="scheduleIntentDraft" :draft-revision="scheduleDraftRevision" @open-session="emit('select', $event)" @create-session="emit('createSession', $event)" @return-to-composer="emit('returnToComposer')" /></div>
      <div v-if="mountedViews.has('learning')" v-show="activeView === 'learning'" class="task-center-workflows"><WorkflowLearning :workspace-id="workspaceId" :online="online" :active="activeView === 'learning'" :revision="revision" @open-session="emit('select', $event)" /></div>
      <div v-if="mountedViews.has('workflows')" v-show="activeView === 'workflows'" class="task-center-workflows">
        <section v-if="notices.length" class="goal-inbox" aria-label="目标提醒">
          <div v-for="item in notices" :key="item.stamp">
            <button @click="openNotice(item.id)"><b>{{ noticeLabels[item.status] }}</b> {{ item.title }}</button>
            <button class="text-button" :disabled="!!reading || !online" @click="dismiss(item)">标为已读</button>
          </div>
          <p v-if="noticeError" role="alert">{{ noticeError }}</p>
        </section>
        <WorkflowsPanel ref="panel" :initial-goal="goalEntry" :initial-run-id="focusRun" :preferred-engine-id="data.settings.defaultEngineId" :online="online" :active="activeView === 'workflows'" :workspace-id="workspaceId" :workspace="workspaces.find(item => item.id === workspaceId)" :session-id="workflowSessionId" :engines="engines" :revision="revision" :intent-draft="workflowIntentDraft" @handoff="handleHandoff" @open-session="id => { emit('close'); emit('select', id) }">
          <template #delivery="{ run }"><GoalDelivery v-if="run" :key="run.id" :run="run" :online="online" @handoff="handleHandoff" @open-session="id => { emit('close'); emit('select', id) }" /></template>
        </WorkflowsPanel>
      </div>
    </section>
  </div>
</template>

<style scoped>
.task-center { height: min(760px, calc(100dvh - 48px)); max-height: calc(100dvh - 48px); }
.task-center.modal { width: min(1040px, calc(100vw - 48px)); max-width: 1040px; }
.task-center-tabs { flex: none; flex-wrap: nowrap; justify-content: flex-start; overflow-x: auto; overflow-y: hidden; }
.task-center-tabs > button { flex: 0 0 auto; min-height: 36px; white-space: nowrap; font-size: 12px; color: var(--muted); }
.task-center-tabs > button svg { flex: none; }
.task-center-tabs > button:focus-visible { outline: 2px solid #615be8; outline-offset: 1px; }
.task-overview { display: grid; align-content: start; flex: 1; min-height: 0; gap: 15px; padding: 16px; overflow: auto; }
.task-center-workflows { flex: 1; min-height: 0; max-height: none; overflow: auto; }
.task-center-body { min-height: 0; overflow: hidden; }
.task-center-detail { min-height: 0; max-height: none; }
.task-center-filters { display: flex; align-items: center; justify-content: space-between; gap: 9px; padding: 8px 14px 0; }
.task-center-filters > input { flex: 1 1 180px; min-width: 0; height: 32px; padding: 5px 9px; border: 1px solid var(--line); border-radius: 7px; background: #fff; color: var(--ink); font: inherit; font-size: 12px; }
.task-center-state-filters { display: flex; flex: none; gap: 4px; overflow-x: auto; scrollbar-width: thin; }
.task-center-state-filters button { flex: none; min-height: 30px; padding: 5px 8px; border: 1px solid var(--line); border-radius: 7px; background: #fff; color: var(--muted); font-size: 11px; cursor: pointer; white-space: nowrap; }
.task-center-state-filters button[aria-pressed="true"] { border-color: #c7c4ff; background: #f1f0ff; color: #514dc2; }
.task-center-filter-empty { min-width: 0; }
.task-overview-stats { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 9px; }
.task-overview-stats button { display: grid; gap: 5px; padding: 13px 8px; border: 1px solid var(--line); border-radius: 9px; background: var(--subtle, #f8f9fb); color: var(--ink); cursor: pointer; text-align: left; }
.task-overview-stats button:hover { border-color: #c7c4ff; background: #f7f6ff; }
.task-overview-stats strong { font-size: 22px; font-weight: 600; }
.task-overview-stats span { font-size: 11px; color: var(--muted); }
.task-overview-actions { display: flex; flex-wrap: wrap; gap: 7px; }
.task-overview-block { display: grid; gap: 7px; }
.task-overview-block h3 { margin: 0; font-size: 13px; }
.task-overview-item { display: flex; align-items: center; justify-content: space-between; gap: 10px; min-width: 0; padding: 10px; border: 1px solid var(--line); border-radius: 8px; background: #fff; text-align: left; color: var(--ink); cursor: pointer; }
.task-overview-item:hover { border-color: #c7c4ff; background: #fafaff; }
.task-overview-item > span { display: grid; gap: 4px; min-width: 0; }
.task-overview-item strong { font-size: 12px; overflow-wrap: anywhere; }
.task-overview-item small { font-size: 11px; color: var(--muted); }
.task-overview-empty { display: flex; align-items: center; gap: 12px; padding: 15px; border: 1px solid var(--line); border-radius: 10px; background: linear-gradient(110deg, #f7f7ff, #fff 72%); }
.task-overview-empty > div:first-of-type { min-width: 0; }
.task-overview-empty h3 { margin: 0; color: var(--ink); font-size: 13px; }
.task-overview-empty p { margin-top: 4px; color: var(--muted); font-size: 11px; line-height: 1.55; }
.task-empty-icon { display: grid; place-items: center; width: 36px; height: 36px; flex: none; border: 1px solid #e3e1ff; border-radius: 10px; background: #f0efff; color: #5654c8; }
.task-overview-empty-actions { display: flex; gap: 6px; margin-left: auto; }
.task-center-empty { padding: 22px; }
.task-center-empty .task-empty-icon { width: 42px; height: 42px; }
.task-center-empty h3 { margin-top: 2px; }
@media (max-width: 620px) {
  .task-center.modal { width: 100%; height: calc(100dvh - 24px); max-height: calc(100dvh - 24px); }
  .task-center .modal-header { padding: 8px 12px; }
  .task-center-tabs { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)) minmax(0, 1.2fr); gap: 2px; padding: 5px 6px; }
  .task-center-tabs > button { min-width: 0; flex-direction: column; justify-content: center; gap: 3px; padding: 6px 0; line-height: 1.3; }
  .task-center-filters { flex-wrap: wrap; gap: 5px; padding: 7px 12px 0; }
  .task-center-filters > input { flex-basis: 100%; height: 30px; }
  .task-center-state-filters { width: 100%; }
  .task-center-state-filters button { min-height: 27px; padding: 4px 7px; }
  .task-overview { padding: 12px; }
  .task-overview-stats { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .task-overview-empty { align-items: flex-start; flex-wrap: wrap; }
  .task-overview-empty-actions { width: 100%; margin-left: 48px; }
}
@media (max-width: 360px) {
  .task-center-tabs { padding-inline: 3px; }
  .task-center-tabs > button { font-size: 11px; }
}
</style>
