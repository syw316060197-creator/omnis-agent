<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ArrowLeft, Camera, ExternalLink, Globe2, ScanText, RotateCw, MousePointer2, PanelsTopLeft, ListChecks } from 'lucide-vue-next'
import { errorText } from '../api'
import { safeWebUrl } from '../state'
import { canEmbedPreview, PreviewPlacement } from '../preview'
import type { BrowserControlRef, DesktopControlRef, DesktopWindowTarget } from '../../shared/types'
import WebLink from './WebLink.vue'
import DesktopHandoff from './DesktopHandoff.vue'
const props = defineProps<{ visible: boolean; canAppend?: boolean }>()
const emit = defineEmits<{ append: [page: { url: string; title: string; text: string }] }>()
const url = ref('')
const current = ref('')
const host = ref<HTMLElement | null>(null)
const desktop = !!window.omnis
const desktopWidth = ref(canEmbedPreview(window.innerWidth))
const pageVisible = ref(!document.hidden)
const allowed = computed(() => desktop && desktopWidth.value && props.visible && pageVisible.value)
const error = ref('')
const busy = ref(false)
const inspection = ref<{ url: string; title: string; text: string } | null>(null)
const browserControls = ref<BrowserControlRef[]>([])
const browserActionsOpen = ref(false)
const browserText = ref<Record<number, string>>({})
const desktopControls = ref<DesktopControlRef[]>([])
const desktopWindows = ref<DesktopWindowTarget[]>([])
const selectedDesktopWindowId = ref('')
const desktopActionsOpen = ref(false)
const desktopText = ref<Record<number, string>>({})
let observer: ResizeObserver | undefined
let resizeTimer: ReturnType<typeof setTimeout> | undefined
let disposed = false
const placement = window.omnis ? new PreviewPlacement(window.omnis, () => {
  const bounds = host.value?.getBoundingClientRect()
  return {
    allowed: !disposed && allowed.value && !inspection.value,
    url: current.value,
    bounds: bounds ? { x: Math.round(bounds.x), y: Math.round(bounds.y), width: Math.round(bounds.width), height: Math.round(bounds.height) } : null,
  }
}, observed => { current.value = observed; url.value = observed }) : undefined
async function hide() { await placement?.hide() }
async function place(navigateRequested = false) {
  if (disposed) return
  if (!allowed.value || !current.value || !host.value || inspection.value) { await hide(); return }
  try { await placement?.place(navigateRequested) }
  catch (cause) { if (!disposed) error.value = errorText(cause) }
}
async function navigate() {
  const target = safeWebUrl(url.value.trim())
  if (!target) { error.value = '请输入完整的 http:// 或 https:// 地址。'; return }
  current.value = target; url.value = target; error.value = ''; inspection.value = null
  if (allowed.value) { await nextTick(); await place(true) }
}
async function action(operation: 'back' | 'reload' | 'screenshot' | 'inspect') {
  if (!window.omnis || disposed) return
  busy.value = true; error.value = ''
  try {
    if (operation === 'back') {
      await window.omnis.browserBack()
      if (disposed) return
      const observed = await window.omnis.browserInspect()
      if (disposed) return
      const observedUrl = safeWebUrl(observed.url)
      if (observedUrl) { current.value = observedUrl; url.value = observedUrl }
    }
    if (operation === 'reload') await window.omnis.browserReload()
    if (operation === 'inspect') { const observed = await window.omnis.browserInspect(); if (disposed) return; inspection.value = observed; await hide() }
    if (operation === 'screenshot') {
      const { dataUrl } = await window.omnis.browserScreenshot()
      if (disposed) return
      const anchor = document.createElement('a'); anchor.href = dataUrl; anchor.download = `omnis-preview-${Date.now()}.png`; anchor.click()
    }
  } catch (cause) { if (!disposed) error.value = errorText(cause) }
  finally { busy.value = false }
}
async function loadBrowserControls() {
  if (!window.omnis || !current.value || disposed) return
  busy.value = true; error.value = ''
  try { browserControls.value = await window.omnis.browserControls(); browserText.value = {}; browserActionsOpen.value = true }
  catch (cause) { if (!disposed) error.value = errorText(cause) }
  finally { busy.value = false }
}
async function operateBrowser(control: BrowserControlRef, operation: 'click' | 'type') {
  if (!window.omnis || busy.value || disposed) return
  busy.value = true; error.value = ''
  try {
    if (operation === 'click') await window.omnis.browserClick({ ...control })
    else { await window.omnis.browserType({ ...control }, browserText.value[control.id] ?? ''); browserText.value[control.id] = '' }
    browserControls.value = await window.omnis.browserControls()
  } catch (cause) { if (!disposed) error.value = errorText(cause) }
  finally { busy.value = false }
}
async function scrollBrowser(direction: 'up' | 'down') {
  if (!window.omnis || busy.value || disposed) return
  busy.value = true; error.value = ''
  try { await window.omnis.browserScroll(direction) }
  catch (cause) { if (!disposed) error.value = errorText(cause) }
  finally { busy.value = false }
}
async function loadDesktopWindows() {
  if (!window.omnis || busy.value || disposed) return
  busy.value = true; error.value = ''; desktopControls.value = []; selectedDesktopWindowId.value = ''
  try { desktopWindows.value = await window.omnis.desktopWindows(); desktopActionsOpen.value = true }
  catch (cause) { if (!disposed) error.value = errorText(cause) }
  finally { busy.value = false }
}
async function selectDesktopWindow() {
  if (!window.omnis || busy.value || !selectedDesktopWindowId.value) { desktopControls.value = []; return }
  const target = desktopWindows.value.find(item => item.id === selectedDesktopWindowId.value)
  if (!target) { desktopControls.value = []; return }
  busy.value = true; error.value = ''; desktopText.value = {}
  try { desktopControls.value = await window.omnis.desktopControls({ ...target }) }
  catch (cause) { if (!disposed) error.value = errorText(cause); desktopControls.value = [] }
  finally { busy.value = false }
}
async function operateDesktop(control: DesktopControlRef, operation: 'click' | 'type' | 'scroll', direction?: 'up' | 'down') {
  if (!window.omnis || busy.value || disposed) return
  const target = desktopWindows.value.find(item => item.id === selectedDesktopWindowId.value)
  if (!target) { error.value = '请先选择一个本机窗口。'; return }
  busy.value = true; error.value = ''
  try {
    if (operation === 'click') await window.omnis.desktopClick({ ...target }, { ...control })
    else if (operation === 'type') { await window.omnis.desktopType({ ...target }, { ...control }, desktopText.value[control.id] ?? ''); desktopText.value[control.id] = '' }
    else if (direction) await window.omnis.desktopScroll({ ...target }, { ...control }, direction)
    desktopControls.value = await window.omnis.desktopControls({ ...target })
  } catch (cause) { if (!disposed) error.value = errorText(cause) }
  finally { busy.value = false }
}
function resized() { desktopWidth.value = canEmbedPreview(window.innerWidth); clearTimeout(resizeTimer); resizeTimer = setTimeout(() => { void place() }, 100) }
function visibility() { pageVisible.value = !document.hidden }
watch(allowed, async value => { if (!value) await hide(); else { await nextTick(); if (!disposed && !inspection.value) await place() } }, { flush: 'sync' })
onMounted(() => { observer = new ResizeObserver(resized); if (host.value) observer.observe(host.value); window.addEventListener('resize', resized); document.addEventListener('visibilitychange', visibility) })
onBeforeUnmount(() => { disposed = true; observer?.disconnect(); clearTimeout(resizeTimer); window.removeEventListener('resize', resized); document.removeEventListener('visibilitychange', visibility); void placement?.dispose() })
</script>
<template>
  <div class="browser-panel">
    <form class="browser-address" @submit.prevent="navigate"><Globe2 :size="15" /><input v-model="url" placeholder="https://example.com" aria-label="预览网址" /><button class="button compact" type="submit">打开</button></form>
    <div v-if="desktop && desktopWidth" class="browser-toolbar"><button class="icon-button" aria-label="后退" :disabled="!current || busy" @click="action('back')"><ArrowLeft :size="15" /></button><button class="icon-button" aria-label="刷新预览" :disabled="!current || busy" @click="action('reload')"><RotateCw :size="15" /></button><button class="icon-button" aria-label="下载网页截图" :disabled="!current || busy" @click="action('screenshot')"><Camera :size="15" /></button><button class="icon-button" aria-label="读取网页文本" :disabled="!current || busy" @click="action('inspect')"><ScanText :size="15" /></button><WebLink v-if="current" :href="current" class="icon-button" aria-label="在浏览器打开"><ExternalLink :size="15" /></WebLink></div>
    <div v-if="desktop && desktopWidth" class="browser-command-toolbar">
      <button class="text-button" :disabled="!current || busy" :aria-expanded="browserActionsOpen" @click="browserActionsOpen ? browserActionsOpen = false : loadBrowserControls()"><ListChecks :size="13" />网页操作</button>
      <button class="text-button" :disabled="busy" :aria-expanded="desktopActionsOpen" @click="desktopActionsOpen ? desktopActionsOpen = false : loadDesktopWindows()"><PanelsTopLeft :size="13" />本机窗口</button>
    </div>
    <p v-if="error" class="inline-error" role="alert">{{ error }}</p>
    <section v-if="browserActionsOpen && desktop && desktopWidth" class="browser-actions">
      <header><strong><MousePointer2 :size="14" />网页操作</strong><button class="text-button" :disabled="busy" @click="loadBrowserControls">刷新控件</button></header>
      <div class="browser-scroll-controls"><button class="button compact secondary" :disabled="busy" @click="scrollBrowser('up')">向上滚动</button><button class="button compact secondary" :disabled="busy" @click="scrollBrowser('down')">向下滚动</button></div>
      <div v-if="browserControls.length" class="browser-control-list">
        <div v-for="control in browserControls" :key="control.id + ':' + control.role" class="browser-control">
          <span class="browser-control-label" :title="control.label">{{ control.label }}<small>{{ control.role === 'text' ? '文本框' : control.role === 'link' ? '链接' : '按钮' }}</small></span>
          <template v-if="control.role === 'text'"><input v-model="browserText[control.id]" class="browser-control-input" maxlength="2048" aria-label="输入到所选网页文本框" placeholder="单行文字" @keydown.enter.prevent="operateBrowser(control, 'type')" /><button class="button compact" :disabled="busy || !browserText[control.id]" @click="operateBrowser(control, 'type')">输入</button></template>
          <button v-else class="button compact secondary" :disabled="busy" @click="operateBrowser(control, 'click')">点击</button>
        </div>
      </div>
      <p v-else class="browser-control-empty">当前页面没有可安全操作的控件。</p>
      <p class="browser-action-note">输入不会按 Enter 或自动提交。密码、登录和验证码区域会被跳过。</p>
    </section>
    <section v-if="desktopActionsOpen && desktop && desktopWidth" class="browser-actions desktop-actions">
      <header><strong><PanelsTopLeft :size="14" />本机窗口</strong><button class="text-button" :disabled="busy" @click="loadDesktopWindows">刷新窗口</button></header>
      <select v-model="selectedDesktopWindowId" aria-label="选择要操作的本机窗口" :disabled="busy" @change="selectDesktopWindow"><option value="">选择一个窗口…</option><option v-for="item in desktopWindows" :key="item.id" :value="item.id">{{ item.processName }} · {{ item.title }}</option></select>
      <div v-if="selectedDesktopWindowId && desktopControls.length" class="browser-control-list">
        <div v-for="control in desktopControls" :key="control.id + ':' + control.role" class="browser-control">
          <span class="browser-control-label" :title="control.label">{{ control.label }}<small>{{ control.role === 'text' ? '文本框' : control.role === 'link' ? '链接' : control.role === 'scroll' ? '滚动区域' : '按钮' }}</small></span>
          <template v-if="control.role === 'text'"><input v-model="desktopText[control.id]" class="browser-control-input" maxlength="2048" aria-label="输入到所选本机文本框" placeholder="单行文字" @keydown.enter.prevent="operateDesktop(control, 'type')" /><button class="button compact" :disabled="busy || !desktopText[control.id]" @click="operateDesktop(control, 'type')">输入</button></template>
          <template v-else-if="control.role === 'scroll'"><button class="button compact secondary" :disabled="busy" aria-label="向上滚动所选本机区域" @click="operateDesktop(control, 'scroll', 'up')">↑</button><button class="button compact secondary" :disabled="busy" aria-label="向下滚动所选本机区域" @click="operateDesktop(control, 'scroll', 'down')">↓</button></template>
          <button v-else class="button compact secondary" :disabled="busy" @click="operateDesktop(control, 'click')">点击</button>
        </div>
      </div>
      <p v-else-if="selectedDesktopWindowId" class="browser-control-empty">这个窗口没有发现可操作控件。</p>
      <p v-else class="browser-control-empty">选择窗口后读取可见控件名称。</p>
      <p class="browser-action-note">每次操作都需本机确认。只读取控件名称和类型，跳过密码与登录区域，不读取字段内容。</p>
    </section>
    <div v-if="inspection" class="inspection">
      <div class="inspection-actions">
        <button class="text-button" @click="inspection = null; place()">返回预览</button>
        <button class="button compact" :disabled="!canAppend || !inspection.text" @click="emit('append', inspection)">追加到输入框</button>
      </div>
      <strong>{{ inspection.title || '页面文本' }}</strong>
      <small class="muted">{{ inspection.url }}</small>
      <p class="panel-footnote">网页内容仅作参考，追加后由你核对并发送。</p>
      <pre>{{ inspection.text || '没有可读取的文本。' }}</pre>
      <DesktopHandoff v-if="inspection.text" :title="inspection.title || '网页摘录'" :text="inspection.text" />
    </div>
    <div v-show="!inspection" ref="host" class="browser-host"><div v-if="!current || !desktop || !desktopWidth" class="panel-empty"><Globe2 :size="30" stroke-width="1.2" /><h3>{{ desktop && desktopWidth ? '在旁边查看网页' : '打开外部网页' }}</h3><p>{{ desktop && desktopWidth ? '输入网址后打开独立预览。页面内容与工作台相互隔离。' : '内嵌网页预览适用于 Windows 桌面端的大屏布局。在这里可使用浏览器打开链接。' }}</p><WebLink v-if="current" class="button secondary" :href="current">在浏览器打开<ExternalLink :size="14" /></WebLink></div></div>
    <p v-if="desktop && desktopWidth" class="panel-footnote">截图直接下载到本机，不会自动加入项目产物。</p>
  </div>
</template>
<style scoped>
.inspection { padding-top: 0; overflow-wrap: anywhere; overscroll-behavior: contain; }
.inspection-actions { position: sticky; top: 0; z-index: 1; display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 5px 0; margin-bottom: 8px; border-bottom: 1px solid var(--line); background: white; }
.browser-command-toolbar { display: flex; gap: 12px; padding: 0 0 8px; flex-shrink: 0; }
.browser-command-toolbar button { display: flex; gap: 4px; align-items: center; font-size: 11px; }
.browser-actions { flex-shrink: 0; max-height: 230px; overflow: auto; margin-bottom: 8px; padding: 9px; border: 1px solid var(--line); border-radius: 8px; background: var(--subtle); }
.browser-actions header { display: flex; justify-content: space-between; align-items: center; gap: 8px; margin-bottom: 7px; font-size: 11px; }
.browser-actions strong { display: flex; gap: 5px; align-items: center; color: var(--ink); }
.browser-scroll-controls { display: flex; gap: 5px; margin-bottom: 6px; }
.browser-control-list { display: flex; flex-direction: column; gap: 7px; }
.browser-control { display: flex; gap: 5px; align-items: center; }
.browser-control-label { flex: 1; min-width: 55px; font-size: 11px; overflow-wrap: anywhere; }
.browser-control-label small { display: block; color: var(--muted); font-size: 9px; margin-top: 2px; }
.browser-control-input { min-width: 0; width: 90px; border: 1px solid var(--line); border-radius: 5px; padding: 5px; background: white; font-size: 11px; }
.browser-actions select { max-width: 100%; width: 100%; border: 1px solid var(--line); border-radius: 5px; padding: 5px; font-size: 11px; margin-bottom: 8px; }
.browser-actions .button { padding: 4px 6px; font-size: 10px; white-space: nowrap; }
.browser-action-note, .browser-control-empty { font-size: 10px; color: var(--muted); line-height: 1.6; margin: 7px 0 0; }
</style>
