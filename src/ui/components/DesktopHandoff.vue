<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import type { DesktopControlRef, DesktopWindowTarget } from '../../shared/types'
import { errorText } from '../api'

const props = defineProps<{ title: string; text: string }>()
const MAX_BYTES = 512 * 1024
const expanded = ref(false), busy = ref(false), error = ref(''), notice = ref('')
const windows = ref<DesktopWindowTarget[]>([]), controls = ref<DesktopControlRef[]>([])
const selectedWindowId = ref(''), selectedControlKey = ref(''), content = ref(props.text)
const pending = ref<{ target: DesktopWindowTarget; control: DesktopControlRef; title: string; text: string } | null>(null)
const available = computed(() => typeof window !== 'undefined' && !!window.omnis?.desktopHandoff)
const selectedWindow = computed(() => windows.value.find(item => item.id === selectedWindowId.value) ?? null)
const controlKey = (control: DesktopControlRef) => `${control.id}:${control.role}`
const selectedControl = computed(() => controls.value.find(item => controlKey(item) === selectedControlKey.value) ?? null)
const handoffTitle = computed(() => props.title.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 200) || '文字交接')
const contentBytes = computed(() => new TextEncoder().encode(content.value).length)
const contentHasUnsupportedControls = computed(() => /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(content.value))
const previewTarget = computed(() => pending.value?.target ?? selectedWindow.value)
const previewControl = computed(() => pending.value?.control ?? selectedControl.value)
const previewTitle = computed(() => pending.value?.title ?? handoffTitle.value)
const previewText = computed(() => pending.value?.text ?? content.value)
const previewBytes = computed(() => new TextEncoder().encode(previewText.value).length)
const canHandoff = computed(() => available.value && !busy.value && !!selectedWindow.value && !!selectedControl.value &&
  !!content.value.trim() && contentBytes.value <= MAX_BYTES && !contentHasUnsupportedControls.value)

watch(() => [props.title, props.text], () => {
  content.value = props.text
  error.value = ''
  notice.value = ''
})

async function openHandoff() {
  if (!window.omnis?.desktopHandoff || busy.value) return
  expanded.value = true; busy.value = true; error.value = ''; notice.value = ''
  windows.value = []; controls.value = []; selectedWindowId.value = ''; selectedControlKey.value = ''
  try { windows.value = await window.omnis.desktopWindows() }
  catch (cause) { error.value = errorText(cause) }
  finally { busy.value = false }
}

async function selectWindow() {
  controls.value = []; selectedControlKey.value = ''; error.value = ''
  const target = selectedWindow.value
  if (!window.omnis || !target || busy.value) return
  busy.value = true
  try { controls.value = await window.omnis.desktopControls({ ...target }) }
  catch (cause) { error.value = errorText(cause); controls.value = [] }
  finally { busy.value = false }
}

async function handoff() {
  if (!canHandoff.value || !window.omnis?.desktopHandoff || !selectedWindow.value || !selectedControl.value) return
  const selection = {
    target: { ...selectedWindow.value }, control: { ...selectedControl.value },
    title: handoffTitle.value, text: content.value,
  }
  pending.value = selection; busy.value = true; error.value = ''; notice.value = ''
  try {
    await window.omnis.desktopHandoff(selection.target, selection.control, selection.title, selection.text)
    notice.value = '已交接到所选应用输入框。'
  } catch (cause) { error.value = errorText(cause) }
  finally { pending.value = null; busy.value = false }
}
</script>

<template>
  <section v-if="available" class="desktop-handoff">
    <header>
      <strong>跨应用交接</strong>
      <button class="text-button" :disabled="busy" :aria-expanded="expanded" @click="expanded ? expanded = false : openHandoff()">
        {{ expanded ? '收起' : '交接到其他应用' }}
      </button>
    </header>
    <template v-if="expanded">
      <div class="handoff-row">
        <label>目标应用
          <select v-model="selectedWindowId" :disabled="busy || !windows.length" aria-label="选择要接收文本的 Windows 应用" @change="selectWindow">
            <option value="">选择一个应用窗口…</option>
            <option v-for="item in windows" :key="item.id" :value="item.id">{{ item.processName }} · {{ item.title }}</option>
          </select>
        </label>
        <button class="button compact secondary" :disabled="busy" @click="openHandoff">刷新窗口</button>
      </div>
      <label v-if="selectedWindow" class="handoff-field">输入框
        <select v-model="selectedControlKey" :disabled="busy || !controls.length" aria-label="选择目标应用中的文本输入框">
          <option value="">选择一个文本输入框…</option>
          <option v-for="control in controls.filter(item => item.role === 'text')" :key="controlKey(control)" :value="controlKey(control)">{{ control.label }}</option>
        </select>
      </label>
      <div v-if="previewTarget" class="handoff-preview">
        <strong>目标预览：{{ previewTarget.processName }} · {{ previewTarget.title }}<template v-if="previewControl"> → {{ previewControl.label }}</template><template v-else> · 请选择文本框</template></strong>
        <label>内容标题<input :value="previewTitle" readonly /></label>
        <label>即将交接的文本
          <textarea :value="previewText" :disabled="busy" :maxlength="MAX_BYTES" spellcheck="false" aria-label="预览并编辑即将交接的文本" @input="content = ($event.target as HTMLTextAreaElement).value" />
        </label>
        <small>{{ previewBytes.toLocaleString() }} / 524,288 字节</small>
        <button v-if="previewControl" class="button compact primary" :disabled="!canHandoff" @click="handoff">{{ busy ? '等待本机确认…' : '确认并交接文本' }}</button>
      </div>
      <p v-else class="handoff-note">选择一个窗口和其中的文本框后，会显示完整目标与正文预览。</p>
      <p v-if="windows.length === 0 && !busy" class="handoff-note">没有可用窗口；可刷新后重新选择。</p>
      <p v-if="controls.length && !controls.some(item => item.role === 'text')" class="handoff-note">此窗口没有可安全使用的文本框。</p>
      <p class="handoff-note">交接会替换所选字段内容，不会提交表单；每次都需在本机弹窗确认。密码及登录相关控件会被跳过。</p>
      <p v-if="error" class="inline-error" role="alert">{{ error }}</p>
      <p v-if="notice" class="handoff-notice" role="status">{{ notice }}</p>
    </template>
    <p v-else-if="error" class="inline-error" role="alert">{{ error }}</p>
    <p v-else-if="notice" class="handoff-notice" role="status">{{ notice }}</p>
  </section>
</template>

<style scoped>
.desktop-handoff { display:flex; flex-direction:column; gap:7px; margin:8px 0; padding:9px; border:1px solid var(--line); border-radius:8px; background:var(--subtle); }
.desktop-handoff header { display:flex; align-items:center; justify-content:space-between; gap:8px; color:var(--ink); font-size:11px; }
.handoff-row { display:flex; align-items:flex-end; gap:7px; }
.handoff-row label,.handoff-field,.handoff-preview label { display:flex; flex:1; min-width:0; flex-direction:column; gap:4px; color:var(--muted); font-size:10px; }
.desktop-handoff select,.handoff-preview input,.handoff-preview textarea { min-width:0; width:100%; border:1px solid var(--line); border-radius:5px; padding:6px; color:var(--ink); background:var(--surface,#fff); font:inherit; font-size:11px; line-height:1.5; }
.handoff-preview { display:flex; flex-direction:column; gap:7px; padding-top:3px; }
.handoff-preview > strong { font-size:10px; line-height:1.5; overflow-wrap:anywhere; }
.handoff-preview textarea { min-height:110px; resize:vertical; white-space:pre-wrap; overflow-wrap:anywhere; font:11px/1.6 ui-monospace,Consolas,monospace; }
.handoff-preview small,.handoff-note,.handoff-notice { margin:0; color:var(--muted); font-size:10px; line-height:1.5; }
.handoff-notice { color:var(--success,#287044); }
.desktop-handoff .button { align-self:flex-start; }
</style>
