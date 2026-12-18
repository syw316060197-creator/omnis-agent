<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import {
  Blocks, CalendarClock, Check, Copy, ExternalLink, KeyRound, Monitor, Plug, Activity, Settings2, ShieldCheck, SlidersHorizontal, X,
} from 'lucide-vue-next'
import type { Bootstrap } from '../../shared/types'
import { errorText } from '../api'
import EngineDiagnostics from './EngineDiagnostics.vue'
import { useSettingsDefaults } from '../useSettingsDefaults'
import { chooseDefaultEngine } from '../../shared/default-engine'
import { engineNames } from '../workbench'
import ModelConnections from './ModelConnections.vue'
import SchedulesPanel from './SchedulesPanel.vue'
import ManagedMcpPanel from './ManagedMcpPanel.vue'
import DesktopPreferences from './DesktopPreferences.vue'
import WebLink from './WebLink.vue'
import '../settings.css'

const props = defineProps<{ data: Bootstrap; online?: boolean }>()
const emit = defineEmits<{ close: []; saved: []; logout: []; openSession: [id: string] }>()
const section = ref<'models' | 'execution' | 'engines' | 'connection' | 'schedules' | 'mcp'>('models')
const { draft, dirty, saving, error, notice, save, sync } = useSettingsDefaults(props.data.settings, () => emit('saved'))
const desktopDirty = ref(false), desktopBusy = ref(false)
const modelDirty = ref(false), modelBusy = ref(false), closeWarning = ref(false)
const pairing = ref<{ url: string; token: string; lanUrls: string[] } | null>(null)
const pairingLoading = ref(false), connectionError = ref(''), copied = ref(false)
const desktop = !!window.omnis
const lanEnabled = computed(() => !['127.0.0.1', 'localhost', '::1'].includes(props.data.settings.host))
const busy = computed(() => saving.value || modelBusy.value || desktopBusy.value)
const defaultEngine = computed(() => props.data.engines.find(engine => engine.id === draft.defaultEngineId))
const autoEngine = computed(() => props.data.engines.find(engine => engine.id === chooseDefaultEngine(props.data.engines)))
const nativeModels = [{ id: 'codex', field: 'codexModel' }, { id: 'claude', field: 'claudeModel' }, { id: 'gemini', field: 'geminiModel' }, { id: 'deepseek', field: 'deepseekModel' }] as const
const delegationTools = computed(() => (['codex', 'claude', 'gemini', 'deepseek', 'openai'] as const).map(id => ({ id, engine: props.data.engines.find(engine => engine.id === id) })))
function delegationReason(id: string): string {
  const engine = props.data.engines.find(item => item.id === id)
  return !engine?.ready ? engine?.reason || '主机未就绪' : !engine.capabilities.textDelegation ? '暂不支持独立文本委派' : '仅交接独立文字材料'
}
watch(() => props.data.settings, sync)
function requestClose() {
  if (busy.value) return
  if (dirty.value || modelDirty.value || desktopDirty.value) { closeWarning.value = true; return }
  emit('close')
}
defineExpose({ requestClose })
async function reveal() {
  if (pairing.value) { pairing.value = null; return }
  pairingLoading.value = true; connectionError.value = ''
  try { pairing.value = await window.omnis!.connectionInfo() } catch (cause) { connectionError.value = errorText(cause) }
  finally { pairingLoading.value = false }
}
async function copyToken() {
  try { await navigator.clipboard.writeText(pairing.value!.token); copied.value = true; setTimeout(() => { copied.value = false }, 1500) }
  catch { connectionError.value = '无法自动复制，请选中令牌手动复制。' }
}
</script>

<template>
  <div class="modal-scrim settings-center-scrim" @click.self="requestClose">
    <section class="modal settings-center-modal" role="dialog" aria-modal="true" aria-labelledby="settings-title">
      <header class="modal-header settings-center-header"><div class="title-with-icon"><Settings2 :size="20" /><div><h2 id="settings-title">工作台设置</h2><p>Windows 主机与手机共用此配置。</p></div></div><button class="icon-button" aria-label="关闭设置" :disabled="busy" @click="requestClose"><X :size="19" /></button></header>
      <div v-if="closeWarning" class="settings-exit-warning settings-confirm" role="alert"><p>有未保存的修改。关闭设置会放弃这些修改。</p><div class="settings-button-row"><button class="button secondary" @click="closeWarning = false">继续编辑</button><button class="button primary" :disabled="busy" @click="emit('close')">放弃修改并关闭</button></div></div>
      <div class="settings-center-layout">
        <nav class="settings-navigation" aria-label="设置分类">
          <button :class="{ active: section === 'models' }" :aria-current="section === 'models' ? 'page' : undefined" @click="section = 'models'"><Plug :size="17" aria-hidden="true" /><span>模型</span><span v-if="modelDirty" class="settings-nav-dot" role="img" aria-label="模型连接有未保存的修改" /></button>
          <button :class="{ active: section === 'engines' }" :aria-current="section === 'engines' ? 'page' : undefined" @click="section = 'engines'"><Activity :size="17" aria-hidden="true" /><span>引擎状态</span></button>
          <button :class="{ active: section === 'execution' }" :aria-current="section === 'execution' ? 'page' : undefined" @click="section = 'execution'"><SlidersHorizontal :size="17" aria-hidden="true" /><span>执行</span><span v-if="dirty" class="settings-nav-dot" role="img" aria-label="执行默认值有未保存的修改" /></button>
          <button :class="{ active: section === 'schedules' }" :aria-current="section === 'schedules' ? 'page' : undefined" @click="section = 'schedules'"><CalendarClock :size="17" aria-hidden="true" /><span>定时任务</span></button>
          <button :class="{ active: section === 'mcp' }" :aria-current="section === 'mcp' ? 'page' : undefined" @click="section = 'mcp'"><Blocks :size="17" aria-hidden="true" /><span>MCP</span></button>
          <button :class="{ active: section === 'connection' }" :aria-current="section === 'connection' ? 'page' : undefined" @click="section = 'connection'"><Monitor :size="17" aria-hidden="true" /><span>设备</span><span v-if="desktopDirty" class="settings-nav-dot" role="img" aria-label="桌面设置有未保存的修改" /></button>
        </nav>

        <div class="settings-center-content">
          <div v-show="section === 'models'"><ModelConnections @saved="emit('saved')" @dirty-change="modelDirty = $event" @busy-change="modelBusy = $event" /></div>

          <div v-show="section === 'execution'" class="settings-execution-page">
            <div class="settings-page-heading"><div><h3>执行与默认值</h3><p>默认工具用于新对话，模型与协作预算用于新任务。</p></div><span v-if="dirty" class="settings-dirty">未保存</span></div>
            <form class="settings-defaults-form" @submit.prevent="save">
              <fieldset :disabled="saving" class="settings-fieldset">
                <div class="settings-defaults-grid">
                  <label>新对话默认工具<select v-model="draft.defaultEngineId" aria-label="新对话默认工具"><option value="auto">自动选择</option><option v-for="engine in data.engines" :key="engine.id" :value="engine.id" :disabled="!engine.ready">{{ engine.name }}{{ engine.ready ? '' : ' · 不可用' }}</option></select><small>优先使用已连接的 API，其次使用可用的本机模型。</small></label>
                  <label>默认任务时限<input v-model.number="draft.defaultTimeoutSeconds" type="number" min="1" max="3600" step="1" required /><small>秒；1–3600。单次任务指定的时限优先。</small></label>
                </div>
                <div v-if="draft.defaultEngineId === 'auto'" class="settings-info"><Check :size="15" /><span>按主机当前状态，新对话将使用{{ autoEngine ? `「${autoEngine.name}」` : '可用的执行引擎' }}。</span></div>
                <div v-else-if="!defaultEngine?.ready" class="settings-default-blocker" role="status"><p>{{ defaultEngine?.name || '所选引擎' }}暂不可用。{{ defaultEngine?.reason || '请检查主机上的引擎配置。' }}</p><button v-if="draft.defaultEngineId === 'openai'" class="text-button" type="button" @click="section = 'models'">配置并启用模型连接</button><p v-else-if="draft.defaultEngineId === 'codex'" class="muted small">在 Windows 主机安装并登录 Codex 后，请重启执行服务以重新检测。此选择会保留。</p></div>
                <div class="settings-defaults-grid"><label v-for="item in nativeModels" :key="item.id">{{ engineNames[item.id] }} 模型<input v-model="draft[item.field]" :aria-label="engineNames[item.id] + ' 模型'" :placeholder="item.id === 'gemini' ? '请输入固定模型 ID' : '使用本机 ' + engineNames[item.id] + ' 默认模型'" maxlength="200" autocomplete="off" spellcheck="false" /><small>{{ item.id === 'gemini' ? '编程时需要固定模型。' : '留空采用此工具的本机配置。' }}</small></label></div>
                <div class="settings-defaults-grid"><label>最多同时执行<input v-model.number="draft.maxParallel" aria-label="最多同时执行" type="number" min="1" max="16" step="1" required /><small>全局 1–16 个任务，包含协作阶段；同一对话按顺序执行。</small></label><label>自动归档闲置对话<input v-model.number="draft.autoArchiveDays" type="number" min="0" max="365" step="1" required /><small>天；0 表示关闭。归档后记录仍保留。</small></label></div>
                <section class="settings-delegation"><h4>自动协作授权</h4><p class="muted small">默认不授权。主工具只会使用已勾选且可用的其他工具；每次任务仍须主动开启自动协作，可能增加费用。</p><div class="settings-delegation-tools"><label v-for="item in delegationTools" :key="item.id" class="settings-delegation-tool"><input v-model="draft.delegationEngines" :value="item.id" type="checkbox" :aria-label="'允许委派给 ' + (item.engine?.name || engineNames[item.id])" :disabled="(!item.engine?.ready || !item.engine?.capabilities.textDelegation) && !draft.delegationEngines.includes(item.id)" /><span><strong>{{ item.engine?.name || engineNames[item.id] }}</strong><small>{{ delegationReason(item.id) }}</small></span></label></div>
                <div class="settings-defaults-grid"><label>每批最多子任务<input v-model.number="draft.maxCollaborationTasks" aria-label="每批最多子任务" type="number" min="0" step="1" required /><small>默认 0，不限条数。超出并发的任务排队执行。</small></label><label>每轮协作 Token 预算<input v-model.number="draft.delegationTokenBudget" aria-label="每轮协作 Token 预算" type="number" min="0" max="10000000" step="1" required /><small>0 表示不限制。按已结算用量在下次派发前检查，在途用量可能超出。</small></label></div></section>
              </fieldset>
              <p v-if="error" class="inline-error" role="alert">{{ error }}</p>
              <div class="settings-defaults-footer"><span v-if="notice && !dirty" class="settings-success" role="status"><Check :size="14" />{{ notice }}</span><span v-else class="muted small">保存不会打断正在执行的任务。</span><button class="button primary" type="submit" :disabled="saving || !dirty">{{ saving ? '保存中…' : '保存默认值' }}</button></div>
            </form>

          </div>

          <KeepAlive><SchedulesPanel v-if="section === 'schedules'" :data="data" :online="online !== false" @open-session="id => { if (dirty || modelDirty || desktopDirty || busy) requestClose(); else emit('openSession', id) }" /></KeepAlive>
          <EngineDiagnostics v-show="section === 'engines'" :data="data" :online="online !== false" @changed="emit('saved')" />
          <KeepAlive><ManagedMcpPanel v-if="section === 'mcp'" @changed="emit('saved')" /></KeepAlive>
          <section v-show="section === 'connection'" class="settings-connection-page">
            <div class="settings-page-heading"><div><h3>设备与连接</h3><p>从自己的设备安全访问这台 Windows 主机。</p></div></div>
            <div class="notice"><ShieldCheck :size="18" /><span>Windows 主机关机时不会执行任务。手机与主机断开连接时，无法提交或确认当前状态；主机上的任务可能仍在继续。</span></div>
            <DesktopPreferences v-if="desktop" @dirty-change="desktopDirty = $event" @busy-change="desktopBusy = $event" />
            <div class="config-facts"><span>当前连接</span><code>{{ data.settings.host }}:{{ data.settings.port }}</code><span>数据目录</span><code>{{ data.settings.dataDir }}</code></div>
            <p v-if="!lanEnabled" class="muted small settings-connection-note">当前仅允许本机连接。手机访问需在 Windows 主机设置 OMNIS_HOST=0.0.0.0 并重启服务，同时允许该端口的局域网访问。</p>
            <button v-if="desktop" class="button secondary" :disabled="pairingLoading" @click="reveal"><KeyRound :size="15" />{{ pairing ? '隐藏配对信息' : pairingLoading ? '读取中…' : '显示配对信息' }}</button><p v-else class="muted small settings-connection-note">在 Windows 桌面端的设置中显示配对令牌，或从主机数据目录的 access-token 文件读取。</p>
            <div v-if="pairing" class="pairing-card"><label>配对令牌<div class="token-row"><input :value="pairing.token" readonly aria-label="配对令牌" @focus="($event.target as HTMLInputElement).select()" /><button class="icon-button" aria-label="复制配对令牌" @click="copyToken"><Check v-if="copied" :size="16" /><Copy v-else :size="16" /></button></div></label><p class="muted small">在同一局域网的手机浏览器打开地址，再输入令牌。令牌可访问此工作台，请只在自己的设备使用。</p><WebLink v-for="url in pairing.lanUrls" :key="url" :href="url" class="pairing-link">{{ url }}<ExternalLink :size="13" /></WebLink><p v-if="!pairing.lanUrls.length" class="muted small">未发现可用的局域网地址。</p></div>
            <p v-if="connectionError" class="inline-error" role="alert">{{ connectionError }}</p>
            <div class="settings-footer"><span class="muted small">OmnisAgent · 本机工作台</span><button class="text-button danger" @click="emit('logout')">退出配对</button></div>
          </section>
        </div>
      </div>
    </section>
  </div>
</template>
