<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ChevronDown, CircleCheck, CircleX, Clock3 } from 'lucide-vue-next'
import { ApiError, api, errorText } from '../api'
import type { Turn } from '../../shared/types'

const props = defineProps<{ turn: Turn; online: boolean }>()
const emit = defineEmits<{ updated: [turn: Turn] }>()

type BusyAction = 'checking' | 'deciding' | null
const currentTurn = ref(props.turn)
const expanded = ref(false)
const note = ref(props.turn.acceptance?.note ?? '')
const busyAction = ref<BusyAction>(null)
const errorMessage = ref('')
const feedback = ref('')

const noteDirty = ref(false)
watch(() => props.turn, turn => {
  if (turn.id !== currentTurn.value.id) {
    expanded.value = false
    errorMessage.value = ''
    feedback.value = ''
    noteDirty.value = false
  }
  currentTurn.value = turn
  if (!noteDirty.value) note.value = turn.acceptance?.note ?? ''
}, { deep: true })

const criteria = computed(() => currentTurn.value.completionCriteria)
const detailsId = computed(() => `turn-acceptance-details-${currentTurn.value.id}`)
const requiredFiles = computed(() => criteria.value?.requiredFiles ?? [])
const acceptance = computed(() => currentTurn.value.acceptance ?? { status: 'pending' as const, note: null, fileChecks: [], updatedAt: null })
const fileChecks = computed(() => acceptance.value.fileChecks ?? [])
const checksByPath = computed(() => new Map(fileChecks.value.map(check => [check.path, check.status])))
const terminal = computed(() => ['completed', 'failed', 'cancelled', 'interrupted'].includes(currentTurn.value.status))
const canDecide = computed(() => props.online && !busyAction.value && terminal.value && Boolean(criteria.value))
const checksMatchCriteria = computed(() => requiredFiles.value.length === fileChecks.value.length && requiredFiles.value.every((path, index) => fileChecks.value[index]?.path === path))
const canAccept = computed(() => canDecide.value && checksMatchCriteria.value && fileChecks.value.every(check => check.status === 'present'))
const canCheck = computed(() => canDecide.value && requiredFiles.value.length > 0)
const uncheckedCount = computed(() => requiredFiles.value.filter(path => !checksByPath.value.has(path) || checksByPath.value.get(path) === 'unchecked').length)
const missingCount = computed(() => requiredFiles.value.filter(path => checksByPath.value.get(path) === 'missing').length)
const unsafeCount = computed(() => requiredFiles.value.filter(path => ['not-file', 'unsafe'].includes(checksByPath.value.get(path) ?? '')).length)
const fileSummary = computed(() => {
  if (!requiredFiles.value.length) return ''
  if (uncheckedCount.value) return `待检查 ${uncheckedCount.value} 项文件`
  const parts = [missingCount.value ? `缺少 ${missingCount.value} 项文件` : '', unsafeCount.value ? `${unsafeCount.value} 项路径未通过` : ''].filter(Boolean)
  return parts.join(' · ') || '路径检查已通过'
})
const checkButtonLabel = computed(() => fileChecks.value.some(check => check.status !== 'unchecked') ? '重新检查必需文件' : '检查必需文件')

function acceptanceLabel(status: string): string {
  return status === 'accepted' ? '已通过' : status === 'rejected' ? '未通过' : '核对结果'
}
function checkLabel(status: string | undefined): string {
  return ({ unchecked: '待检查', present: '已存在', missing: '缺失', 'not-file': '不是普通文件', unsafe: '路径不安全' } as Record<string, string>)[status ?? ''] ?? '待检查'
}
function updateFromServer(updated: Turn, decision = false) {
  if (updated.id !== currentTurn.value.id) return
  currentTurn.value = updated
  if (decision) noteDirty.value = false
  if (!noteDirty.value) note.value = updated.acceptance?.note ?? ''
  emit('updated', updated)
}
function handleNoteInput(event: Event) {
  const target = event.target as HTMLTextAreaElement | null
  note.value = (target?.value ?? '').slice(0, 4000)
  noteDirty.value = true
}

async function checkFiles() {
  if (!canCheck.value) return
  busyAction.value = 'checking'
  errorMessage.value = ''
  feedback.value = ''
  try {
    const updated = await api<Turn>(`/turns/${encodeURIComponent(currentTurn.value.id)}/acceptance/check`, { method: 'POST', body: {} })
    updateFromServer(updated)
    feedback.value = '文件检查结果已更新。'
  } catch (error) {
    errorMessage.value = errorText(error)
  } finally {
    busyAction.value = null
  }
}

async function submitDecision(status: 'accepted' | 'rejected') {
  if (!canDecide.value || (status === 'accepted' && !canAccept.value)) return
  busyAction.value = 'deciding'
  errorMessage.value = ''
  feedback.value = ''
  const trimmedNote = note.value.trim()
  const body = { status, ...(trimmedNote ? { note: trimmedNote } : {}) }
  try {
    const updated = await api<Turn>(`/turns/${encodeURIComponent(currentTurn.value.id)}/acceptance`, { method: 'POST', body })
    updateFromServer(updated, true)
    feedback.value = status === 'accepted' ? '已记录验收通过。' : '已记录验收未通过。'
  } catch (error) {
    if (status === 'accepted' && requiredFiles.value.length && error instanceof ApiError && error.status === 409) {
      try {
        const updated = await api<Turn>(`/turns/${encodeURIComponent(currentTurn.value.id)}/acceptance/check`, { method: 'POST', body: {} })
        updateFromServer(updated)
        errorMessage.value = '服务器发现必需文件状态有变化，已刷新检查结果。请核对后重试。'
      } catch (refreshError) {
        errorMessage.value = errorText(refreshError)
      }
    } else {
      errorMessage.value = errorText(error)
    }
  } finally {
    busyAction.value = null
  }
}
</script>

<template>
  <section class="turn-acceptance" aria-label="核对结果">
    <button
      class="acceptance-summary"
      type="button"
      :aria-expanded="expanded"
      :aria-controls="detailsId"
      @click="expanded = !expanded"
    >
      <span class="summary-item review" :class="acceptance.status">
        <component :is="acceptance.status === 'accepted' ? CircleCheck : acceptance.status === 'rejected' ? CircleX : Clock3" :size="14" aria-hidden="true" />
        <span>{{ acceptanceLabel(acceptance.status) }}</span>
      </span>
      <span v-if="fileSummary" class="summary-files" :class="{ blocked: missingCount || unsafeCount }">{{ fileSummary }}</span>
      <ChevronDown class="summary-chevron" :size="15" aria-hidden="true" />
    </button>

    <div :id="detailsId" :hidden="!expanded" class="acceptance-details">
      <section class="criteria-section" aria-label="完成标准">
        <h3>完成标准</h3>
        <p v-if="criteria?.text?.trim()" class="criteria-text">{{ criteria.text }}</p>
        <ul v-if="requiredFiles.length" class="file-checks" aria-label="必需文件检查结果">
          <li v-for="path in requiredFiles" :key="path">
            <code>{{ path }}</code>
            <span class="file-status" :class="`file-status-${checksByPath.get(path) ?? 'unchecked'}`">{{ checkLabel(checksByPath.get(path)) }}</span>
          </li>
        </ul>
        
        <p v-if="requiredFiles.length" class="file-caveat">主机只检查文件是否存在，请自行核对内容和完成标准。</p>
      </section>

      <label class="note-label" :for="detailsId + '-note'">验收备注（可选）</label>
      <textarea
        :id="detailsId + '-note'"
        :value="note"
        maxlength="4000"
        rows="3"
        aria-label="验收备注"
        placeholder="记录通过或未通过的原因"
        :disabled="Boolean(busyAction)"
        @input="handleNoteInput"
      ></textarea>
      <div class="note-count" aria-live="polite">{{ note.length }} / 4000</div>

      <p v-if="!canAccept && canDecide" class="accept-blocked" role="status">通过验收前，所有必需文件都必须通过最新检查。</p>
      <p v-if="!online" class="offline-note" role="status">主机离线，当前无法提交验收。</p>
      <p v-if="!terminal" class="offline-note" role="status">任务结束后才能验收。</p>
      <p v-if="!criteria" class="offline-note" role="status">此任务没有完成标准，无法提交验收。</p>

      <div class="acceptance-actions">
        <button v-if="requiredFiles.length" class="check-button" type="button" :disabled="!canCheck" @click="checkFiles">{{ busyAction === 'checking' ? '正在检查…' : checkButtonLabel }}</button>
        <span class="action-spacer"></span>
        <button class="reject-button" type="button" :disabled="!canDecide" @click="submitDecision('rejected')">{{ busyAction === 'deciding' ? '正在提交…' : '标记未通过' }}</button>
        <button class="accept-button" type="button" :disabled="!canAccept" @click="submitDecision('accepted')">{{ busyAction === 'deciding' ? '正在提交…' : '标记通过' }}</button>
      </div>
      <p v-if="feedback" class="acceptance-feedback" role="status" aria-live="polite">{{ feedback }}</p>
      <p v-if="errorMessage" class="acceptance-error" role="alert">{{ errorMessage }}</p>
    </div>
  </section>
</template>

<style scoped>
.turn-acceptance { min-width: 0; margin-top: 10px; font-size: 13px; line-height: 1.5; color: var(--ink-secondary); border: 1px solid var(--line); border-radius: 12px; background: var(--surface); }
.acceptance-summary { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 10px; width: 100%; min-height: 42px; padding: 7px 12px; border-radius: 11px; background: transparent; font: inherit; text-align: left; color: inherit; cursor: pointer; }
.acceptance-summary:hover, .acceptance-actions button:hover:not(:disabled) { background: var(--subtle); }
.turn-acceptance :is(button,textarea):focus-visible { outline: 2px solid var(--blue); outline-offset: 2px; }
.summary-label, .summary-divider, .summary-chevron, .summary-files { color: var(--muted); }
.review { display: inline-flex; align-items: center; gap: 5px; font-weight: 600; border-radius: 6px; padding: 2px 7px; }
.pending { color: var(--ink-secondary); background: transparent; }
.accepted { color: #166534; background: #edf9f0; }
.rejected { color: #ab2633; background: #fff1f2; }
.summary-files { font-size: 12px; overflow-wrap: anywhere; }
.summary-chevron { margin-left: auto; flex-shrink: 0; }
[aria-expanded=true] .summary-chevron { transform: rotate(180deg); }
.acceptance-details { border-top: 1px solid var(--line); margin: 0 12px; padding: 12px 0; }
.criteria-section h3 { margin: 0 0 5px; font-size: 13px; font-weight: 650; color: var(--ink); }
.criteria-text { margin: 0; line-height: 1.6; overflow-wrap: anywhere; white-space: pre-wrap; }
.file-checks { display: grid; gap: 6px; padding: 9px 10px; margin: 10px 0 0; list-style: none; border-radius: 7px; background: var(--subtle); }
.file-checks li { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; min-width: 0; }
.file-checks code { min-width: 0; overflow-wrap: anywhere; white-space: normal; font: 12px/1.5 ui-monospace, Consolas, monospace; }
.file-status { flex-shrink: 0; color: var(--muted); }
.file-status-present, .acceptance-feedback { color: #166534; }
.file-status-missing, .file-status-unsafe, .file-status-not-file, .blocked, .acceptance-error { color: #b42332; }
.file-caveat, .no-files, .offline-note, .note-count { color: var(--muted); font-size: 12px; }
.acceptance-details p:not(.criteria-text) { margin: 7px 0 0; overflow-wrap: anywhere; }
.note-label { display: block; margin: 12px 0 5px; font-weight: 550; }
.acceptance-details textarea { display: block; box-sizing: border-box; width: 100%; min-height: 68px; resize: vertical; padding: 8px 10px; border: 1px solid var(--line-strong); border-radius: 8px; background: var(--surface); color: var(--ink); font: inherit; }
.note-count { margin-top: 3px; text-align: right; }
.accept-blocked { color: #854d0e; }
.acceptance-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 7px; margin-top: 10px; }
.acceptance-actions button { min-height: 36px; padding: 5px 10px; border: 1px solid var(--line-strong); border-radius: 8px; color: inherit; font: inherit; cursor: pointer; }
.acceptance-actions button:disabled { opacity: .5; cursor: not-allowed; }
.action-spacer { flex: 1; }
.acceptance-actions .accept-button { border-color: var(--accent); background: var(--accent); color: white; }
.acceptance-actions .accept-button:hover:not(:disabled) { background: var(--accent-hover); }
.acceptance-actions .reject-button { color: #b42332; }
@media (max-width: 540px) {
  .acceptance-summary { gap: 5px; padding-inline: 9px; font-size: 12px; }
  .summary-files { order: 1; width: 100%; }
  .action-spacer { display: none; }
  .acceptance-actions button { flex: 1 1 auto; }
  .acceptance-actions .check-button { flex-basis: 100%; }
}
</style>
