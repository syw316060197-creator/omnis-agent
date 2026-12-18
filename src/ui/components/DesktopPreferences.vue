<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { Check, LogOut, RefreshCw } from 'lucide-vue-next'
import type { DesktopPreferences } from '../../shared/desktop.js'
import { errorText } from '../api'

const emit = defineEmits<{ dirtyChange: [dirty: boolean]; busyChange: [busy: boolean] }>()
const defaults: DesktopPreferences = { closeToTray: false, launchAtLogin: false, notifications: false }
const saved = ref<DesktopPreferences>({ ...defaults }), draft = ref<DesktopPreferences>({ ...defaults })
const loading = ref(true), saving = ref(false), error = ref(''), notice = ref('')
const dirty = computed(() => JSON.stringify(saved.value) !== JSON.stringify(draft.value))

watch(dirty, value => emit('dirtyChange', value))
watch(saving, value => emit('busyChange', value))

async function load() {
  if (!window.omnis) { loading.value = false; return }
  loading.value = true; error.value = ''
  try { saved.value = { ...await window.omnis.desktopPreferences() }; draft.value = { ...saved.value } }
  catch (cause) { error.value = errorText(cause) }
  finally { loading.value = false }
}

async function save() {
  if (!window.omnis || !dirty.value || saving.value) return
  saving.value = true; error.value = ''; notice.value = ''
  try {
    saved.value = { ...await window.omnis.updateDesktopPreferences({ ...draft.value }) }
    draft.value = { ...saved.value }
    notice.value = '桌面设置已保存。'
  } catch (cause) { error.value = errorText(cause) }
  finally { saving.value = false }
}

async function exitDesktop() {
  if (!window.omnis || saving.value) return
  try { await window.omnis.exitDesktop() }
  catch (cause) { error.value = errorText(cause) }
}

onMounted(() => { void load() })
</script>

<template>
  <section class="desktop-preferences" aria-labelledby="desktop-preferences-title">
    <div class="desktop-preferences-heading"><div><h3 id="desktop-preferences-title">Windows 桌面行为</h3><p>默认关闭，保存后生效。</p></div><button class="text-button" :disabled="loading || saving || dirty" @click="load"><RefreshCw :size="13" />刷新</button></div>
    <p v-if="loading" class="muted small" role="status">正在读取桌面设置…</p>
    <fieldset v-else class="desktop-preferences-options" :disabled="saving">
      <label><input v-model="draft.closeToTray" type="checkbox" /><span><strong>关闭主窗口时收起到托盘</strong><small>应用和本机服务会在后台运行，可从托盘退出。</small></span></label>
      <label><input v-model="draft.launchAtLogin" type="checkbox" /><span><strong>Windows 登录时启动 OmnisAgent</strong><small>登录后自动打开工作台。</small></span></label>
      <label><input v-model="draft.notifications" type="checkbox" /><span><strong>计划任务结束时显示通知</strong><small>只通知完成或失败，不显示任务内容。</small></span></label>
    </fieldset>
    <p v-if="error" class="inline-error" role="alert">{{ error }}</p>
    <div class="desktop-preferences-footer"><span v-if="notice && !dirty" class="desktop-preferences-success" role="status"><Check :size="14" />{{ notice }}</span><span v-else-if="dirty" class="muted small" role="status">更改尚未保存。</span><button class="button primary" :disabled="loading || saving || !dirty" @click="save">{{ saving ? '保存中…' : '保存桌面设置' }}</button></div>
    <div class="desktop-preferences-exit"><div><strong>退出应用</strong><small>关闭 OmnisAgent，并停止本应用启动的本机服务。由其他程序启动的服务仍会继续运行。</small></div><button class="button secondary" :disabled="saving" @click="exitDesktop"><LogOut :size="14" />退出并停止</button></div>
  </section>
</template>

<style scoped>
.desktop-preferences { display:grid; gap:12px; margin:12px 0; padding:13px; border:1px solid var(--line); border-radius:10px; background:var(--surface,#fff); }
.desktop-preferences-heading,.desktop-preferences-footer,.desktop-preferences-exit { display:flex; align-items:center; justify-content:space-between; gap:12px; }
.desktop-preferences-heading h3 { margin:0; font-size:14px; }
.desktop-preferences-heading p,.desktop-preferences-exit small { display:block; margin:4px 0 0; color:var(--muted); font-size:11px; line-height:1.5; }
.desktop-preferences-options { display:grid; gap:0; min-width:0; border:0; padding:0; margin:0; }
.desktop-preferences-options label { display:flex; flex-direction:row; align-items:flex-start; gap:10px; cursor:pointer; margin:0; padding:10px 6px; border-radius:7px; font-size:13px; line-height:20px; }
.desktop-preferences-options label:hover { background:#f7f8fb; }
.desktop-preferences-options input { width:16px; height:16px; flex:0 0 16px; padding:0; margin:2px 0 0; cursor:pointer; accent-color:var(--accent); }
.desktop-preferences-options span,.desktop-preferences-exit > div { display:grid; gap:3px; min-width:0; }
.desktop-preferences-options small { color:var(--muted); font-size:11px; line-height:1.45; }
.desktop-preferences-footer .button { margin-left:auto; flex:none; }
.desktop-preferences-heading button,.desktop-preferences-exit button { flex:none; }
.desktop-preferences-exit,.desktop-preferences-footer { flex-wrap:wrap; }
.desktop-preferences-exit > div { flex:1 1 210px; }
.desktop-preferences-footer { border-top:1px solid var(--line); padding-top:10px; }
.desktop-preferences-footer .muted,.desktop-preferences-success { font-size:11px; }
.desktop-preferences-success { display:inline-flex; align-items:center; gap:5px; color:var(--success); }
.desktop-preferences-exit { padding-top:11px; border-top:1px solid var(--line); }
.desktop-preferences-exit strong { font-size:12px; }
</style>
