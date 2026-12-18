<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { Archive, ArrowUpRight, FileText, Folder, LoaderCircle, MessageSquare, Search, X } from 'lucide-vue-next'
import type { Asset, Session, Workspace } from '../../shared/types'
import { api, errorText } from '../api'
import { workspaceSessionSections } from '../shell'

const props = defineProps<{ workspaces: Workspace[]; sessions: Session[]; workspaceId: string | null; revision: number }>()
const emit = defineEmits<{ close: []; select: [id: string]; workspace: [id: string]; asset: [asset: Asset] }>()
const query = ref(''), assets = ref<Asset[]>([]), loading = ref(false), error = ref('')
const needle = computed(() => query.value.trim().toLocaleLowerCase())
const active = computed(() => workspaceSessionSections(props.workspaces, props.sessions, query.value, false))
const archived = computed(() => workspaceSessionSections(props.workspaces, props.sessions, query.value, true))
const workspaceMatches = computed(() => needle.value ? props.workspaces.filter(workspace => workspace.name.toLocaleLowerCase().includes(needle.value)) : [])
const assetMatches = computed(() => assets.value.filter(asset => asset.status === 'available' && asset.kind === 'artifact' && (!needle.value || asset.name.toLocaleLowerCase().includes(needle.value))))
const currentWorkspace = computed(() => props.workspaces.find(workspace => workspace.id === props.workspaceId))
const hasResults = computed(() => !!(workspaceMatches.value.length || active.value.length || archived.value.length || assetMatches.value.length))
let epoch = 0
async function loadAssets() {
  const current = ++epoch, workspaceId = props.workspaceId; assets.value = []; error.value = ''
  if (!workspaceId) { loading.value = false; return }
  loading.value = true
  try { const data = await api<Asset[]>(`/assets?workspaceId=${encodeURIComponent(workspaceId)}`); if (current === epoch && workspaceId === props.workspaceId) assets.value = data.filter(asset => asset.workspaceId === workspaceId) }
  catch (cause) { if (current === epoch) error.value = errorText(cause) }
  finally { if (current === epoch) loading.value = false }
}
function selectFirst() {
  const session = active.value[0]?.sessions[0] ?? archived.value[0]?.sessions[0]
  if (session) emit('select', session.id)
  else if (assetMatches.value[0]) emit('asset', assetMatches.value[0])
  else if (workspaceMatches.value[0]) emit('workspace', workspaceMatches.value[0].id)
}
watch(() => [props.workspaceId, props.revision], () => { void loadAssets() }, { immediate: true })
onBeforeUnmount(() => { epoch++ })
</script>

<template>
  <div class="modal-scrim command-scrim" @click.self="emit('close')">
    <section class="command-dialog" role="dialog" aria-modal="true" aria-labelledby="command-title">
      <header class="command-search"><Search :size="20" /><input v-model="query" autofocus aria-label="查找工作区、会话或成果" placeholder="查找工作区、会话或成果…" @keydown.enter.prevent="selectFirst" /><button class="icon-button" aria-label="关闭查找" @click="emit('close')"><X :size="17" /></button></header>
      <h2 id="command-title" class="visually-hidden">查找工作台</h2>
      <div class="command-results">
        <section v-if="workspaceMatches.length" class="search-result-group"><h3>工作区</h3><button v-for="item in workspaceMatches" :key="item.id" class="command-result" @click="emit('workspace', item.id)"><Folder :size="16" /><span><strong>{{ item.name }}</strong><small>工作区</small></span><ArrowUpRight :size="14" /></button></section>
        <section v-for="group in active" :key="group.workspace.id" class="search-result-group"><h3>{{ group.workspace.name }} <span>对话</span></h3><button v-for="item in group.sessions" :key="item.id" class="command-result" @click="emit('select', item.id)"><MessageSquare :size="16" /><span><strong>{{ item.title }}</strong><small>{{ group.workspace.name }}</small></span><ArrowUpRight :size="14" /></button></section>
        <section v-if="assetMatches.length" class="search-result-group"><h3>{{ currentWorkspace?.name }} <span>成果</span></h3><button v-for="item in assetMatches" :key="item.id" class="command-result" @click="emit('asset', item)"><FileText :size="16" /><span><strong>{{ item.name }}</strong><small>{{ currentWorkspace?.name }} · 成果</small></span><ArrowUpRight :size="14" /></button></section>
        <section v-for="group in archived" :key="`archived-${group.workspace.id}`" class="search-result-group archived-results"><h3><Archive :size="12" />{{ group.workspace.name }} <span>归档</span></h3><button v-for="item in group.sessions" :key="item.id" class="command-result" @click="emit('select', item.id)"><MessageSquare :size="16" /><span><strong>{{ item.title }}</strong><small>{{ group.workspace.name }} · 已归档</small></span><ArrowUpRight :size="14" /></button></section>
        <div v-if="!hasResults" class="command-empty"><Search :size="27" /><strong>{{ query ? '没有找到匹配内容' : '还没有会话或成果' }}</strong><p>{{ query ? '试试工作区名称、会话标题或成果文件名。' : '从一个新对话开始，保存的成果也会出现在这里。' }}</p></div>
        <p v-if="loading" class="search-load-note" role="status"><LoaderCircle :size="13" class="spin" />正在读取当前工作区成果…</p><p v-if="error" class="search-load-note inline-error" role="alert">成果暂时不可用：{{ error }}<button class="text-button" @click="loadAssets">重试</button></p>
      </div>
      <footer class="command-footer"><span>会话跨工作区检索 · 成果限当前工作区</span><span><kbd>Enter</kbd> 打开 <kbd>Esc</kbd> 关闭</span></footer>
    </section>
  </div>
</template>

<style scoped>
.command-search { min-width: 0; }
.command-search input { min-width: 0; width: 100%; }
.command-search > svg, .command-search > button { flex: none; }
</style>
