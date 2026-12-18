<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { Bootstrap } from '../../shared/types'
import type { CreateSchedule, Schedule, ScheduleCalendar, ScheduleRun } from '../../shared/schedules'
import type { TaskIntentDraft, TaskIntentMaterial } from '../../shared/task-intent'
import { localScheduleDateTime, nextCalendarOccurrence, scheduleDateTimeToIso } from '../../shared/schedule-calendar'
import { formatScheduleTime, formatScheduleZone, parseScheduleIntent, scheduleTaskKind } from '../schedule-intent'
import { ApiError, api, errorText } from '../api'

const props = withDefaults(defineProps<{ data: Bootstrap; online?: boolean; active?: boolean; currentSessionId?: string | null; currentWorkspaceId?: string | null; intentDraft?: TaskIntentDraft | null; draftRevision?: number }>(), { active: true })
const emit = defineEmits<{ openSession: [sessionId: string]; createSession: [workspaceId: string]; returnToComposer: [] }>()
const online = computed(() => props.online !== false)
const active = computed(() => props.active !== false)
const schedules = ref<Schedule[]>([]), loading = ref(false), saving = ref(false), busy = ref(''), error = ref(''), notice = ref('')
const editing = ref(false), title = ref(''), prompt = ref(''), request = ref(''), sessionId = ref(''), engineId = ref('')
const taskKind = ref<'reminder' | 'analysis'>('reminder'), mode = ref<'once' | 'repeat'>('once')
const timeZone = ref(Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC')
const startLocal = ref(''), frequency = ref<'daily' | 'weekly' | 'interval'>('daily'), weekday = ref(5), localTime = ref('09:00'), intervalMinutes = ref(60)
const untilPaused = ref(true), maxRuns = ref(7), delivery = ref<'answer' | 'document'>('answer')
const materials = ref<TaskIntentMaterial[]>([]), materialAuthorized = ref(false), costAcknowledged = ref(false)
type VerifiedToolOption = { id: string; name: string; version: number; kind: 'tool' | 'skill'; status: string; runtime?: string; stale: boolean; hash: string; validation: { passed: boolean; hash: string } | null }
const capabilities = ref<VerifiedToolOption[]>([]), capabilityLoading = ref(false), capabilityError = ref(''), selectedCapabilityKeys = ref<string[]>([])
const reviewed = ref<CreateSchedule | null>(null), removeId = ref(''), makeUpKey = ref('')
const makeUpReview = ref<{ plan: Schedule; run: ScheduleRun } | null>(null), makeUpCostAcknowledged = ref(false)
const resumeId = ref(''), resumeCostAcknowledged = ref(false)
let resumeSnapshot = ''
let epoch = 0, poll: ReturnType<typeof setInterval> | undefined, waitingForSession = false, parsedRequest = ''
const sessions = computed(() => props.data.sessions.filter(item => !item.archived))
const engines = computed(() => props.data.engines.filter(item => item.id !== 'local' && item.ready && item.capabilities.projectRead))
const verifiedToolOptions = computed(() => capabilities.value.filter(item => item.kind === 'tool' && item.status === 'active' && item.runtime === 'quickjs' && !item.stale && item.validation?.passed === true && item.validation.hash === item.hash))
const selectedCapabilityOptions = computed(() => selectedCapabilityKeys.value.map(key => { const [id, version] = key.split('@'); return verifiedToolOptions.value.find(item => item.id === id && String(item.version) === version) }).filter((item): item is VerifiedToolOption => Boolean(item)))
const targetSession = computed(() => sessions.value.find(item => item.id === sessionId.value))
const targetWorkspace = computed(() => props.data.workspaces.find(item => item.id === targetSession.value?.workspaceId))
const workspaceId = computed(() => props.currentWorkspaceId || props.intentDraft?.scope.workspaceId || '')
const capabilityWorkspaceId = computed(() => targetSession.value?.workspaceId || workspaceId.value)
const labels: Record<string, string> = { queued: '排队中', running: '执行中', completed: '已完成', failed: '失败', cancelled: '已取消', interrupted: '已中断', skipped: '已跳过' }
const weekdays = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']
const date = (value: string | null, zone = timeZone.value) => value ? formatScheduleTime(value, zone) : '无后续执行'
const nameOfEngine = (id: string) => props.data.engines.find(item => item.id === id)?.name || id
const runHistory = (item: Schedule) => item.history?.length ? item.history : item.lastRun ? [item.lastRun] : []
const canMakeUp = (item: Schedule, run: ScheduleRun) => item.taskKind !== 'diagnostic' && ['skipped', 'failed', 'cancelled', 'interrupted'].includes(run.status)
function targetOfPlan(item: Schedule) {
  if (item.taskKind === 'reminder') return '本机提醒'
  const session = props.data.sessions.find(value => value.id === item.sessionId)
  const workspace = props.data.workspaces.find(value => value.id === session?.workspaceId)
  return (workspace?.name || '目标项目不可用') + ' · ' + (session?.title || item.sessionId)
}
const draftFingerprint = computed(() => JSON.stringify([title.value, prompt.value, request.value, sessionId.value, engineId.value, taskKind.value, mode.value, timeZone.value, startLocal.value, frequency.value, weekday.value, localTime.value, intervalMinutes.value, untilPaused.value, maxRuns.value, delivery.value, materials.value, selectedCapabilityKeys.value]))
watch(draftFingerprint, () => { reviewed.value = null; costAcknowledged.value = false; materialAuthorized.value = false }, { flush: 'sync' })

watch(prompt, (next, previous) => {
  if (previous && title.value === previous.trim().slice(0, 120)) title.value = next.trim().slice(0, 120)
}, { flush: 'sync' })

async function load() {
  if (!online.value || !active.value) return
  const current = ++epoch; loading.value = true
  try { const value = await api<Schedule[]>('/schedules'); if (current === epoch) schedules.value = value }
  catch (cause) { if (current === epoch) error.value = errorText(cause) }
  finally { if (current === epoch) loading.value = false }
}
function chooseEngine(preferred?: string) { return engines.value.find(item => item.id === preferred)?.id || engines.value[0]?.id || '' }
function reset() {
  title.value = ''; prompt.value = ''; request.value = ''; delivery.value = 'answer'; materials.value = []; selectedCapabilityKeys.value = []
  taskKind.value = 'reminder'; mode.value = 'once'; frequency.value = 'daily'; untilPaused.value = true; maxRuns.value = 7
  const current = sessions.value.find(item => item.id === props.currentSessionId)
  sessionId.value = current?.id || ''; engineId.value = chooseEngine(current?.engineId)
  timeZone.value = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'
  startLocal.value = localScheduleDateTime(new Date(Date.now() + 5 * 60000).toISOString(), timeZone.value)
  reviewed.value = null; costAcknowledged.value = false; materialAuthorized.value = false; notice.value = ''; error.value = ''; waitingForSession = false; parsedRequest = ''
}
async function loadCapabilities() {
  const scope = capabilityWorkspaceId.value
  if (!scope) { capabilities.value = []; capabilityError.value = ''; return }
  capabilityLoading.value = true; capabilityError.value = ''
  try {
    const data = await api<{ capabilities?: VerifiedToolOption[] }>(`/evolution?workspaceId=${encodeURIComponent(scope)}`)
    if (scope === capabilityWorkspaceId.value) {
      capabilities.value = Array.isArray(data?.capabilities) ? data.capabilities : []
      selectedCapabilityKeys.value = selectedCapabilityKeys.value.filter(key => { const [id, version] = key.split('@'); return verifiedToolOptions.value.some(item => item.id === id && String(item.version) === version) })
    }
  } catch (cause) { if (scope === capabilityWorkspaceId.value) capabilityError.value = errorText(cause) }
  finally { if (scope === capabilityWorkspaceId.value) capabilityLoading.value = false }
}
function toggleCapability(tool: VerifiedToolOption, checked: boolean) {
  const key = tool.id + '@' + tool.version, current = new Set(selectedCapabilityKeys.value)
  if (checked && current.size >= 8 && !current.has(key)) { error.value = '每项计划最多授权 8 个已验证工具。'; return }
  if (checked) current.add(key); else current.delete(key)
  selectedCapabilityKeys.value = [...current]; error.value = ''
}
function create() { if (!online.value) return; reset(); editing.value = true }
function applyTiming(timing: { startAt?: string; mode?: 'once' | 'repeat'; intervalMinutes?: number; maxRuns?: number | null; calendar?: ScheduleCalendar | null; timeZone?: string }) {
  if (timing.timeZone) timeZone.value = timing.timeZone
  if (timing.startAt) startLocal.value = localScheduleDateTime(timing.startAt, timeZone.value)
  if (timing.mode) mode.value = timing.mode
  if (timing.calendar) {
    frequency.value = timing.calendar.frequency; localTime.value = timing.calendar.localTime
    weekday.value = timing.calendar.weekday ?? 5
  } else if (timing.intervalMinutes) { frequency.value = 'interval'; intervalMinutes.value = timing.intervalMinutes }
  if (timing.maxRuns !== undefined) { untilPaused.value = timing.maxRuns === null; maxRuns.value = timing.maxRuns ?? 7 }
}
const reviewHeading = ref<HTMLElement | null>(null), errorMessage = ref<HTMLElement | null>(null)
async function previewEdits() {
  preview()
  await nextTick()
  const target = error.value ? errorMessage.value : reviewHeading.value
  target?.focus({ preventScroll: true })
  target?.scrollIntoView?.({ block: 'nearest' })
}
function preview(parseText = true) {
  if (!online.value || saving.value || reviewed.value) return
  error.value = ''
  if (parseText && request.value.trim() && request.value !== parsedRequest) {
    const parsed = parseScheduleIntent(request.value, new Date(), timeZone.value)
    if (!parsed.ok) { error.value = parsed.message; return }
    applyTiming(parsed.timing); prompt.value = parsed.taskText; taskKind.value = scheduleTaskKind(request.value)
    parsedRequest = request.value
    if (!title.value.trim()) title.value = parsed.taskText.slice(0, 120)
  }
  const startAt = scheduleDateTimeToIso(startLocal.value, timeZone.value)
  if (!startAt || Date.parse(startAt) <= Date.now()) { error.value = '请选择有效且尚未过去的首次时间；夏令时中不存在的钟点不能启用。'; return }
  if (!prompt.value.trim()) { error.value = '请填写提醒内容或模型要完成的工作。'; return }
  if (taskKind.value === 'analysis' && (!targetSession.value || !engines.value.some(item => item.id === engineId.value))) { error.value = '模型计划需要当前项目的可用对话和已连接的分析引擎。'; return }
  if (taskKind.value === 'analysis' && selectedCapabilityOptions.value.length !== selectedCapabilityKeys.value.length) { error.value = '所选验证工具版本已变化，请核对后重新选择。'; return }
  let calendar: ScheduleCalendar | undefined
  if (mode.value === 'repeat' && frequency.value !== 'interval') {
    calendar = { frequency: frequency.value, timeZone: timeZone.value, localTime: localTime.value, ...(frequency.value === 'weekly' ? { weekday: Number(weekday.value) } : {}) }
    // The first time is explicit too, so mismatched dates are corrected by the user before enabling.
    const actual = localScheduleDateTime(startAt, timeZone.value)
    if (!actual.endsWith('T' + calendar.localTime) || calendar.frequency === 'weekly' && new Date(actual.slice(0, 10) + 'T12:00:00Z').getUTCDay() !== calendar.weekday) { error.value = '首次时间必须与重复的当地钟点和星期一致。'; return }
  }
  if (mode.value === 'repeat' && frequency.value === 'interval' && (!Number.isInteger(Number(intervalMinutes.value)) || Number(intervalMinutes.value) < 1 || Number(intervalMinutes.value) > 525600)) { error.value = '固定间隔应为 1–525600 分钟。'; return }
  if (mode.value === 'repeat' && !untilPaused.value && (!Number.isInteger(Number(maxRuns.value)) || Number(maxRuns.value) < 1 || Number(maxRuns.value) > 100)) { error.value = '请设置 1–100 次，或选择直到暂停。'; return }
  const content = prompt.value.trim() + (taskKind.value === 'analysis' && materials.value.length ? '\n\n固定资料快照（每次使用此内容，不会自动更新）：\n' + materials.value.map(item => '--- ' + item.name + ' ---\n' + item.content).join('\n\n') : '') + (taskKind.value === 'analysis' && selectedCapabilityOptions.value.length ? '\n\n获准调用的已验证 QuickJS 工具：\n' + selectedCapabilityOptions.value.map(item => `${item.name} · ${item.id} v${item.version}`).join('\n') : '')
  if (content.length > 16000) { error.value = '任务与资料快照合计不能超过 16000 字，请保留必要摘录。'; return }
  const dependencyMap = new Map<string, { kind: 'asset' | 'capability'; id: string; version: string }>()
  for (const item of materials.value) if (item.assetId && item.assetVersion !== undefined) dependencyMap.set('asset:' + item.assetId + ':' + item.assetVersion, { kind: 'asset', id: item.assetId, version: String(item.assetVersion) })
  for (const item of selectedCapabilityOptions.value) dependencyMap.set('capability:' + item.id + ':' + item.version, { kind: 'capability', id: item.id, version: String(item.version) })
  reviewed.value = {
    title: title.value.trim() || prompt.value.trim().slice(0, 120), sessionId: sessionId.value, engineId: taskKind.value === 'reminder' ? '' : engineId.value,
    taskKind: taskKind.value, prompt: content, startAt, mode: mode.value, maxRuns: mode.value === 'once' ? 1 : untilPaused.value ? null : Number(maxRuns.value),
    ...(calendar ? { calendar } : mode.value === 'repeat' ? { intervalMinutes: Number(intervalMinutes.value) } : {}),
    timeZone: timeZone.value, materialPolicy: 'snapshot', modelPolicy: 'follow-engine', delivery: taskKind.value === 'analysis' ? delivery.value : 'answer',
    ...(taskKind.value === 'analysis' ? { dependencies: [...dependencyMap.values()] } : {}),
    clientRequestId: globalThis.crypto?.randomUUID?.() ?? 'schedule-draft-' + Date.now() + '-' + Math.random().toString(36).slice(2), enabled: true,
  }
}
function applyDraft(draft: TaskIntentDraft | null | undefined) {
  if (!draft || draft.target !== 'schedule') return
  reset(); editing.value = true; request.value = draft.goal; taskKind.value = scheduleTaskKind(draft.goal)
  sessionId.value = sessions.value.some(item => item.id === draft.scope.sessionId) ? draft.scope.sessionId! : ''
  engineId.value = chooseEngine(draft.scope.engineId); materials.value = draft.sources.map(item => ({ ...item }))
  if (draft.schedule?.startAt) { prompt.value = draft.goal; parsedRequest = request.value; applyTiming(draft.schedule); preview(false) } else preview()
  if (/周报|报告|文稿|写作/u.test(draft.goal)) delivery.value = 'document'
  if (!reviewed.value && !error.value) preview(false)
}
watch(() => props.draftRevision, () => applyDraft(props.intentDraft), { immediate: true })
watch(() => props.currentSessionId, id => {
  if (!waitingForSession || !id) return
  const current = sessions.value.find(item => item.id === id && item.workspaceId === workspaceId.value)
  if (current) { sessionId.value = current.id; engineId.value = chooseEngine(current.engineId); waitingForSession = false; notice.value = '新对话已选为目标，请重新核对计划。' }
})
watch(capabilityWorkspaceId, () => { void loadCapabilities() }, { immediate: true })
function createTarget() { if (workspaceId.value) { waitingForSession = true; emit('createSession', workspaceId.value) } }
async function save() {
  if (!online.value || saving.value || !reviewed.value) return
  if (taskKind.value === 'analysis' && !costAcknowledged.value) { error.value = '请先确认持续执行的模型费用。'; return }
  if (taskKind.value === 'analysis' && materials.value.length && !materialAuthorized.value) { error.value = '请先确认所选资料可用于这项持续计划。'; return }
  saving.value = true; error.value = ''
  try {
    const item = await api<Schedule>('/schedules', { method: 'POST', body: { ...reviewed.value, costAcknowledged: taskKind.value === 'analysis' && costAcknowledged.value } })
    schedules.value = [...schedules.value.filter(value => value.id !== item.id), item]; editing.value = false; reviewed.value = null; notice.value = '计划已启用。'
  } catch (cause) { error.value = errorText(cause) }
  finally { saving.value = false }
}
async function toggle(item: Schedule, renewedConsent = false) {
  if (!online.value || busy.value) return
  if (!item.enabled && item.taskKind === 'analysis' && item.costAcknowledged !== true) {
    if (!renewedConsent) { resumeId.value = item.id; resumeCostAcknowledged.value = false; resumeSnapshot = JSON.stringify(item); return }
    if (resumeSnapshot !== JSON.stringify(item)) { resumeCostAcknowledged.value = false; resumeSnapshot = JSON.stringify(item); error.value = '计划状态已变化，请重新核对当前内容并确认费用。'; return }
    if (resumeId.value !== item.id || !resumeCostAcknowledged.value) { error.value = '请先核对原计划并确认模型费用。'; return }
  }
  busy.value = item.id; error.value = ''
  try { const updated = await api<Schedule>('/schedules/' + encodeURIComponent(item.id), { method: 'PATCH', body: { enabled: !item.enabled, ...(renewedConsent ? { costAcknowledged: true } : {}) } }); schedules.value = schedules.value.map(value => value.id === item.id ? updated : value); resumeId.value = ''; resumeCostAcknowledged.value = false }
  catch (cause) { error.value = errorText(cause) } finally { busy.value = '' }
}
async function remove(item: Schedule) {
  if (!online.value || busy.value) return
  busy.value = item.id; error.value = ''
  try { await api('/schedules/' + encodeURIComponent(item.id), { method: 'DELETE' }); schedules.value = schedules.value.filter(value => value.id !== item.id); removeId.value = ''; notice.value = '计划已移除。已经提交的工作仍可在原对话中查看或取消。' }
  catch (cause) { error.value = errorText(cause) } finally { busy.value = '' }
}
const occurrenceKey = (item: Schedule, run: ScheduleRun) => item.id + ':' + run.scheduledFor
function reviewMakeUp(item: Schedule, run: ScheduleRun) {
  if (!online.value || busy.value || !canMakeUp(item, run) || run.makeUp) return
  if (!item.reviewToken) { error.value = '请先刷新计划，再核对本次执行内容。'; return }
  makeUpReview.value = JSON.parse(JSON.stringify({ plan: item, run }))
  makeUpCostAcknowledged.value = false; makeUpKey.value = occurrenceKey(item, run); error.value = ''
}
async function makeUp() {
  const review = makeUpReview.value
  if (!online.value || busy.value || !review) return
  const { plan: item, run } = review
  if (item.taskKind === 'analysis' && !makeUpCostAcknowledged.value) { error.value = '请确认本次模型执行可能产生费用。'; return }
  busy.value = item.id; error.value = ''
  try { const updated = await api<Schedule>('/schedules/' + encodeURIComponent(item.id) + '/make-up', { method: 'POST', body: { scheduledFor: run.scheduledFor, reviewToken: item.reviewToken, ...(item.taskKind === 'analysis' ? { costAcknowledged: true } : {}) } }); schedules.value = schedules.value.map(value => value.id === item.id ? updated : value); makeUpKey.value = ''; makeUpReview.value = null; notice.value = '已提交单次执行；原运行记录和后续计划保持可查。' }
  catch (cause) {
    error.value = errorText(cause)
    if (cause instanceof ApiError && cause.status === 409 && cause.message.includes('范围或授权已变化')) { makeUpKey.value = ''; makeUpReview.value = null; makeUpCostAcknowledged.value = false; await load() }
  } finally { busy.value = '' }
}
const nextPreview = computed(() => !reviewed.value ? null : reviewed.value.calendar ? nextCalendarOccurrence(reviewed.value.calendar, reviewed.value.startAt) : reviewed.value.mode === 'repeat' ? new Date(Date.parse(reviewed.value.startAt) + reviewed.value.intervalMinutes! * 60000).toISOString() : null)
watch(online, connected => { if (connected && active.value) void load() })
watch(active, visible => {
  if (visible && online.value) void load()
  else if (!visible) { epoch++; loading.value = false }
})
onMounted(() => { if (active.value) void load(); poll = setInterval(() => { if (active.value && !busy.value && !saving.value) void load() }, 10000) })
onBeforeUnmount(() => { epoch++; if (poll) clearInterval(poll) })
</script>

<template>
  <section class="schedules-panel" aria-label="定时任务">
    <header v-if="!editing" class="schedule-heading"><div><h3>定时任务</h3><p>普通提醒在本机显示结果，无需模型。模型计划可能产生费用，启用前需核对。</p><p>关机或休眠时不执行，错过不会补跑；可核对后单独补一次。</p></div><div class="schedule-actions"><button class="button compact" :disabled="!online || loading" @click="load">刷新状态</button><button class="button primary compact" :disabled="!online || saving" @click="create">新建</button></div></header>
    <p v-if="!online" role="status" class="schedule-warning">主机离线，显示上次读取的记录。关机时不执行，错过的计划不会补跑；恢复后可核对并单独补一次。</p>
    <p v-if="error" ref="errorMessage" tabindex="-1" role="alert" class="inline-error">{{ error }}</p><p v-if="notice" role="status">{{ notice }}</p>
    <form v-if="editing" class="schedule-form" @submit.prevent="previewEdits">
      <header><h4>计划草稿 · 尚未启用</h4><button v-if="intentDraft" type="button" class="text-button" @click="emit('returnToComposer')">回到原文</button><button v-else type="button" class="text-button" :disabled="saving" @click="editing = false; error = ''">取消新建</button></header>
      <details class="schedule-editor" :open="!reviewed">
        <summary>{{ reviewed ? '修改计划' : '计划设置' }}</summary>
        <fieldset :disabled="saving">
      <label>用一句话设置<textarea v-model="request" placeholder="例如：每周一上午九点检查项目风险；每天九点提醒喝水" rows="2" /></label>
      <label>名称<input v-model="title" aria-label="计划名称" placeholder="例如：每周整理项目风险" maxlength="120" /></label>
      <div class="schedule-grid"><label>执行内容<select v-model="taskKind" aria-label="计划类型"><option value="reminder">普通提醒 · 不调用模型</option><option value="analysis">模型计划 · 只读分析或写作</option></select></label><label>目标对话<select v-model="sessionId" aria-label="目标对话"><option value="">{{ taskKind === 'reminder' ? '无需对话' : '请选择对话' }}</option><option v-for="session in sessions" :key="session.id" :value="session.id">{{ session.title }}</option></select></label></div>
      <template v-if="taskKind === 'analysis'"><p v-if="!targetSession" class="schedule-warning">模型计划需要目标对话。<button type="button" class="text-button" :disabled="!online || !workspaceId" @click="createTarget">在当前项目新建对话</button></p><label>固定引擎<select v-model="engineId" aria-label="计划模型引擎"><option value="">请选择已连接的模型</option><option v-for="engine in engines" :key="engine.id" :value="engine.id">{{ engine.name }}</option></select></label><label>交付位置<select v-model="delivery" aria-label="计划交付位置"><option value="answer">原对话中的回复</option><option value="document">文稿与成果</option></select></label></template>
      <label>{{ taskKind === 'reminder' ? '提醒内容' : '模型要完成的工作' }}<textarea v-model="prompt" placeholder="写明要检查或提醒的内容" rows="3" maxlength="16000" /></label>
      <div class="schedule-grid"><label>时区<input v-model="timeZone" aria-label="计划时区" placeholder="Asia/Shanghai" /></label><label>首次时间<input v-model="startLocal" aria-label="首次时间" type="datetime-local" /></label><label>执行方式<select v-model="mode"><option value="once">单次</option><option value="repeat">持续重复</option></select></label></div>
      <template v-if="mode === 'repeat'"><div class="schedule-grid"><label>重复频率<select v-model="frequency" aria-label="重复频率"><option value="daily">每天 · 当地日历</option><option value="weekly">每周 · 当地日历</option><option value="interval">固定分钟间隔</option></select></label><label v-if="frequency !== 'interval'">当地钟点<input v-model="localTime" aria-label="当地钟点" type="time" /></label><label v-if="frequency === 'weekly'">星期<select v-model="weekday"><option v-for="(day, index) in weekdays" :key="index" :value="index">{{ day }}</option></select></label><label v-if="frequency === 'interval'">间隔分钟<input v-model.number="intervalMinutes" type="number" min="1" max="525600" /></label></div><label class="schedule-check"><input v-model="untilPaused" type="checkbox" />直到暂停</label><label v-if="!untilPaused">最多执行次数（含错过）<input v-model.number="maxRuns" type="number" min="1" max="100" /></label></template>
      <details v-if="materials.length" open><summary>固定资料快照 · {{ materials.length }} 份</summary><p>每次使用下面的原文快照。资料不会按本周期自动更新，请勿把旧资料当作本周新记录。</p><section v-for="(material, index) in materials" :key="index"><header><strong>{{ material.name }}</strong><button type="button" class="text-button" @click="materials.splice(index, 1)">移除资料</button></header><pre>{{ material.content }}</pre></section></details>
      <details v-if="taskKind === 'analysis' && (capabilityLoading || capabilityError || verifiedToolOptions.length)" open><summary>已验证工具授权 · {{ selectedCapabilityOptions.length }} / 8</summary><p v-if="capabilityLoading" role="status">正在读取当前工作区已验证工具…</p><p v-else-if="capabilityError" class="schedule-warning">{{ capabilityError }}</p><p v-else-if="!verifiedToolOptions.length">当前工作区没有可选的已验证 QuickJS 工具。</p><template v-else><p>只显示当前工作区中 active、验证通过且仍是 QuickJS 的工具；每个版本会固定到这项计划。</p><label v-for="tool in verifiedToolOptions" :key="tool.id + '@' + tool.version" class="schedule-check"><input type="checkbox" :checked="selectedCapabilityKeys.includes(tool.id + '@' + tool.version)" :aria-label="'授权工具 ' + tool.name + ' 版本 ' + tool.version" @change="toggleCapability(tool, ($event.target as HTMLInputElement).checked)" />授权 {{ tool.name }} · v{{ tool.version }}</label></template></details>
        <button v-if="!reviewed" type="button" class="button primary" :disabled="!online || saving" @click="previewEdits">预览计划</button>
        </fieldset>
      </details>
      <section v-if="reviewed" class="schedule-review" aria-label="计划预览"><h4 ref="reviewHeading" tabindex="-1">计划预览</h4><p><strong>{{ reviewed.title }}</strong> · {{ reviewed.taskKind === 'reminder' ? '本机提醒，不调用模型' : '模型计划，可能产生费用' }}</p><p>时区：{{ formatScheduleZone(timeZone, new Date(reviewed.startAt)) }}</p><p>首次执行：{{ date(reviewed.startAt) }}</p><p>下次执行：{{ date(nextPreview) }}</p><p v-if="reviewed.calendar">日历重复：{{ reviewed.calendar.frequency === 'daily' ? '每天' : weekdays[reviewed.calendar.weekday!] }} {{ reviewed.calendar.localTime }}，保持当地钟点。</p><p v-else-if="reviewed.mode === 'repeat'">每 {{ reviewed.intervalMinutes }} 分钟执行，夏令时变化可能改变当地钟点。</p><p>停止条件：{{ reviewed.maxRuns === null ? '直到暂停' : reviewed.maxRuns + ' 次（含错过）' }}</p><p>目标：{{ targetWorkspace?.name || '无需项目' }} · {{ targetSession?.title || '无需对话' }}</p><pre v-if="reviewed.prompt !== reviewed.title">{{ reviewed.prompt }}</pre><template v-if="reviewed.taskKind === 'analysis'"><p>固定引擎：{{ nameOfEngine(reviewed.engineId) }}。跟随该引擎的模型配置；不会自动切换引擎。交付：{{ reviewed.delivery === 'document' ? '文稿与成果' : '原对话中的回复' }}。</p><label v-if="materials.length" class="schedule-check"><input v-model="materialAuthorized" type="checkbox" aria-label="确认资料授权" />我确认这些固定资料可发送给所选模型，并用于这项持续计划。</label><label class="schedule-check"><input v-model="costAcknowledged" type="checkbox" aria-label="确认模型费用" />我确认每次执行可能产生模型费用；持续重复会一直执行到暂停或达到次数。</label></template><p class="schedule-note">主机关机或休眠时不执行，错过可单独补一次。<template v-if="reviewed.taskKind === 'analysis'">目标忙碌时跳过，依赖失效时暂停。</template></p><button type="button" class="button primary" :disabled="!online || saving" @click="save">{{ saving ? '保存中…' : '确认并启用' }}</button></section>
    </form>
    <p v-if="!loading && !schedules.length && !editing" class="panel-intro">还没有计划。普通提醒无需连接模型。</p>
    <article v-for="item in schedules" :key="item.id" class="schedule-card"><header><div><strong>{{ item.title }}</strong><p>{{ item.taskKind === 'diagnostic' ? '旧诊断计划 · 已停用' : item.taskKind === 'reminder' ? '普通提醒 · 零模型请求' : '模型计划 · ' + nameOfEngine(item.engineId) }} · {{ item.enabled ? '已启用' : '已暂停' }}</p></div><div class="schedule-actions"><button class="button compact" :disabled="!online || !!busy || item.taskKind === 'diagnostic' || !item.enabled && item.maxRuns !== null && item.runCount >= item.maxRuns" @click="toggle(item)">{{ item.enabled ? '暂停' : '启用' }}</button><button v-if="removeId !== item.id" class="button compact" :disabled="!online || !!busy" @click="removeId = item.id">移除</button><template v-else><span>确定移除？已提交工作仍保留。</span><button class="button compact" :disabled="!online || !!busy" @click="remove(item)">确定移除</button><button class="text-button" @click="removeId = ''">取消</button></template></div></header><section v-if="resumeId === item.id" class="schedule-review" aria-label="重新核对模型计划"><h4>核对原计划与模型费用</h4><p>目标：{{ data.workspaces.find(workspace => workspace.id === data.sessions.find(session => session.id === item.sessionId)?.workspaceId)?.name || '目标项目不可用' }} · {{ data.sessions.find(session => session.id === item.sessionId)?.title || '目标对话不可用' }}</p><p>固定引擎：{{ nameOfEngine(item.engineId) }}，跟随该引擎的模型配置。交付：{{ item.delivery === 'document' ? '文稿与成果' : '原对话中的回复' }}。</p><pre>{{ item.prompt }}</pre><p>开始：{{ date(item.startAt, item.calendar?.timeZone || item.timeZone || 'UTC') }} · {{ item.mode === 'once' ? '单次' : item.calendar ? (item.calendar.frequency === 'weekly' ? weekdays[item.calendar.weekday!] : '每天') + ' ' + item.calendar.localTime : '每 ' + item.intervalMinutes + ' 分钟' }} · {{ item.maxRuns === null ? '直到暂停' : '最多 ' + item.maxRuns + ' 次（含错过）' }}</p><p v-if="item.dependencies?.length">固定依赖：{{ item.dependencies.map(dependency => dependency.id + ' @ ' + dependency.version).join('、') }}</p><label class="schedule-check"><input v-model="resumeCostAcknowledged" type="checkbox" aria-label="重新确认模型费用" />我确认以上任务与固定资料可用于这项计划，每次执行可能产生模型费用。</label><div class="schedule-actions"><button type="button" class="button primary compact" :disabled="!online || !!busy || !resumeCostAcknowledged" @click="toggle(item, true)">确认费用并启用</button><button type="button" class="text-button" @click="resumeId = ''; resumeCostAcknowledged = false">取消</button></div></section><p v-if="item.pausedReason" class="schedule-warning">{{ item.pausedReason }}</p><p>下次执行：{{ date(item.nextRunAt, item.calendar?.timeZone || item.timeZone || 'UTC') }} · 时区 {{ item.calendar?.timeZone || item.timeZone || 'UTC' }} · {{ item.runCount }} / {{ item.maxRuns === null ? '直到暂停' : item.maxRuns + ' 次' }}</p><p v-if="item.lastRun">最近结果：{{ labels[item.lastRun.status] }}<template v-if="item.lastRun.result"> · {{ item.lastRun.result }}</template><template v-if="item.lastRun.error"> · {{ item.lastRun.error }}</template></p><details><summary>运行历史（最近 {{ runHistory(item).length }} 次）</summary><p v-if="!runHistory(item).length">尚未执行。</p><section v-for="run in runHistory(item).slice().reverse()" :key="run.scheduledFor" class="schedule-run"><p>{{ date(run.scheduledFor, item.timeZone || 'UTC') }} · {{ labels[run.status] }}</p><p v-if="run.result">{{ run.result }}</p><p v-if="run.error">{{ run.error }}</p><p v-if="run.turnId">{{ run.turnId }} <button type="button" class="text-button" @click="emit('openSession', item.sessionId)">打开对话</button></p><template v-if="run.makeUp"><p>单次补跑：{{ labels[run.makeUp.status] }} {{ run.makeUp.result || run.makeUp.error || '' }}</p><button v-if="run.makeUp.turnId" class="text-button" @click="emit('openSession', item.sessionId)">打开补跑对话</button></template><template v-else-if="canMakeUp(item, run)"><button v-if="makeUpKey !== occurrenceKey(item, run)" type="button" class="button compact" :disabled="!online || !!busy" @click="reviewMakeUp(item, run)">{{ run.status === 'skipped' ? '单独补一次' : '重新执行一次' }}</button><section v-else-if="makeUpReview" class="schedule-review" aria-label="单次执行核对"><h4>{{ makeUpReview.run.status === 'skipped' ? '核对这一次补跑' : '核对这一次重新执行' }}</h4><p>{{ makeUpReview.run.status === 'skipped' ? '只补这一次，保留原错过记录。' : '只重新执行这一次，保留原记录。' }}</p><p>原执行时间：{{ date(makeUpReview.run.scheduledFor, makeUpReview.plan.timeZone || 'UTC') }} · {{ labels[makeUpReview.run.status] }}</p><p>目标：{{ targetOfPlan(makeUpReview.plan) }}</p><pre>{{ makeUpReview.plan.prompt }}</pre><template v-if="makeUpReview.plan.taskKind === 'analysis'"><p>固定引擎：{{ nameOfEngine(makeUpReview.plan.engineId) }}，跟随该引擎的模型配置。交付：{{ makeUpReview.plan.delivery === 'document' ? '文稿与成果' : '原对话中的回复' }}。</p><p v-if="makeUpReview.plan.dependencies?.length">固定依赖：{{ makeUpReview.plan.dependencies.map(dependency => dependency.id + ' @ ' + dependency.version).join('、') }}</p><label class="schedule-check"><input v-model="makeUpCostAcknowledged" type="checkbox" aria-label="确认本次模型费用" />我确认以上任务及固定资料用于这一次执行，可能产生模型费用。</label></template><p v-else>将立即显示以上提醒结果，无需模型。</p><button type="button" class="button compact" :disabled="!online || !!busy || makeUpReview.plan.taskKind === 'analysis' && !makeUpCostAcknowledged" @click="makeUp()">{{ makeUpReview.run.status === 'skipped' ? '确认补一次' : '确认重新执行' }}</button><button type="button" class="text-button" @click="makeUpKey = ''; makeUpReview = null">取消</button></section></template></section></details></article>
  </section>
</template>

<style scoped>
.schedules-panel{display:flex;flex-direction:column;gap:14px;min-width:0}.schedule-heading,.schedule-card>header,.schedule-form>header,.schedule-form details header{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap}.schedule-heading h3,.schedule-form h4{margin:0}.schedule-heading p,.schedule-card p{margin:6px 0;color:var(--muted)}.schedule-actions{display:flex;gap:8px;flex-wrap:wrap}.schedule-form,.schedule-card{padding:16px;border:1px solid var(--line);border-radius:12px;background:var(--surface)}.schedule-form{display:flex;flex-direction:column;gap:12px}.schedule-form label{display:flex;flex-direction:column;gap:6px;min-width:0}.schedule-form input,.schedule-form select,.schedule-form textarea{width:100%;box-sizing:border-box}.schedule-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:12px}.schedules-panel .schedule-check{display:grid;grid-template-columns:16px minmax(0,1fr);align-items:start;gap:8px;line-height:1.5}.schedule-check input{width:16px;height:16px;margin:3px 0 0}.schedule-review{padding:14px;border:1px solid var(--line);border-radius:10px;background:var(--subtle);display:flex;flex-direction:column;gap:8px}.schedule-review p{margin:0}.schedule-form pre,.schedule-review pre{white-space:pre-wrap;overflow-wrap:anywhere;max-height:240px;overflow:auto}.schedule-warning{color:var(--warning);line-height:1.6}.schedule-run{padding:10px 0;border-bottom:1px solid var(--line);overflow-wrap:anywhere}.schedule-card{overflow-wrap:anywhere}summary{cursor:pointer}.schedule-card details{margin-top:10px}@media(max-width:620px){.schedule-form,.schedule-card{padding:12px}.schedule-grid{grid-template-columns:1fr}.schedule-heading .schedule-actions{width:100%}}
.schedule-editor > summary { color: var(--blue); font-weight: 500; padding-block: 5px; }
.schedule-editor fieldset { display: grid; grid-template-columns: minmax(0, 1fr); gap: 14px; min-width: 0; margin: 10px 0 0; padding: 0; border: 0; }
.schedules-panel label { margin: 0; }
.schedule-form select { min-height: 39px; padding: 7px 9px; color: var(--ink); font: inherit; font-size: 13px; background: var(--surface); border: 1px solid var(--line-strong); border-radius: 8px; }
.schedule-form textarea { min-height: 60px; }
.schedule-review h4:focus { outline: none; }
.schedule-review { overflow-wrap: anywhere; line-height: 1.55; }
.schedule-note { color: var(--muted); font-size: 12px; }
.schedule-actions .button { min-height: 34px; }
@media (max-width: 620px) {
  .schedule-form { padding: 0; border: 0; gap: 6px; }
  .schedule-review { padding: 12px; }
  .schedule-heading { gap: 6px; }
}
</style>
