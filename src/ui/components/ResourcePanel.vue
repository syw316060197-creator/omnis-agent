<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { BookOpen, Code2, FileText, Folder, FolderOpen, GitCompareArrows, Globe2, LockKeyhole, Package, Pin, PinOff, RotateCw, X } from 'lucide-vue-next'
import type { Asset, Workspace } from '../../shared/types'
import BrowserPreview from './BrowserPreview.vue'
import DocumentsPanel from './DocumentsPanel.vue'
import FilesPanel from './FilesPanel.vue'
import DiffPanel from './DiffPanel.vue'
import MemoryPanel from './MemoryPanel.vue'
import AssetsPanel from './AssetsPanel.vue'

export type PanelTab = 'documents' | 'files' | 'diff' | 'memory' | 'assets' | 'browser'
export type PanelGroup = 'writing' | 'materials' | 'development'
export interface DocumentReference { assetId?: string; assetVersion?: number | string; name: string; content: string; workspaceId: string }
export interface SourceMessage { id: string; sessionId: string; content: string; title?: string }
const props = withDefaults(defineProps<{
  workspace: Workspace | null; sessionId: string | null; turnId?: string | null; revision: number; activeTab: PanelTab
  visible: boolean; canAppend?: boolean; pinned?: boolean; sourceMessage?: SourceMessage | null; assetId?: string | null
  documentDraftId?: string | null
  recommendedTab?: PanelTab | null
}>(), { pinned: false, sourceMessage: null, assetId: null, recommendedTab: null })
const emit = defineEmits<{
  tab: [tab: PanelTab]; close: []; pin: []; addMemory: []; source: [sessionId: string, messageId: string | null]; capability: [id: string]
  appendPage: [page: { url: string; title: string; text: string }]; saved: [asset: Asset]
  reference: [payload: DocumentReference]; openDocument: [asset: Asset]; dirtyChange: [sessionId: string | null, dirty: boolean]; error: [message: string]
}>()
const refreshKey = ref(0)
const group = ref<PanelGroup>('materials')
const emittedTab = ref<PanelTab | null>(null)
const groups = [
  { id: 'writing' as const, label: '写作', icon: FileText, tabs: [{ id: 'documents' as const, name: '文稿', icon: FileText }, { id: 'assets' as const, name: '成果', icon: Package }] },
  { id: 'materials' as const, label: '资料', icon: Folder, tabs: [{ id: 'files' as const, name: '文件', icon: FolderOpen }, { id: 'memory' as const, name: '记忆', icon: BookOpen }] },
  { id: 'development' as const, label: '开发', icon: Code2, tabs: [{ id: 'files' as const, name: '文件', icon: FolderOpen }, { id: 'diff' as const, name: '差异', icon: GitCompareArrows }, ...(window.omnis ? [{ id: 'browser' as const, name: '网页', icon: Globe2 }] : [])] },
]
const selectedGroup = computed(() => groups.find(item => item.id === group.value)!)
const isGit = computed(() => props.workspace?.isGit ?? false)
function groupFor(tab: PanelTab): PanelGroup { return tab === 'documents' || tab === 'assets' ? 'writing' : tab === 'diff' || tab === 'browser' ? 'development' : 'materials' }
function defaultTab(next: PanelGroup): PanelTab { return next === 'writing' ? 'documents' : next === 'development' ? 'diff' : 'files' }
function selectGroup(next: PanelGroup) {
  group.value = next
  const tab = defaultTab(next)
  if (props.activeTab !== tab) { emittedTab.value = tab; emit('tab', tab) }
}
function selectTab(tab: PanelTab) { if (props.activeTab !== tab) { emittedTab.value = tab; emit('tab', tab) } }
watch(() => props.activeTab, tab => {
  if (emittedTab.value === tab) { emittedTab.value = null; return }
  group.value = groupFor(tab)
}, { immediate: true })
watch(() => props.recommendedTab, tab => { if (tab && !props.pinned && props.activeTab !== tab) { emittedTab.value = tab; group.value = groupFor(tab); emit('tab', tab) } })
</script>

<template>
  <aside class="inspector unified-inspector" aria-label="工作区工具">
    <header class="inspector-title resource-header"><div class="inspector-title-copy"><strong>工作区</strong><span v-if="workspace" :title="workspace.name">{{ workspace.name }}</span></div><div class="row resource-actions"><button class="icon-button" :class="{ active: pinned }" :aria-label="pinned ? '取消固定工具' : '固定工具'" :title="pinned ? '取消固定' : '固定当前工具'" @click="emit('pin')"><Pin v-if="pinned" :size="14" /><PinOff v-else :size="14" /></button><button class="icon-button" aria-label="刷新工具内容" @click="refreshKey++"><RotateCw :size="14" /></button><button class="icon-button inspector-close" aria-label="关闭项目工具" @click="emit('close')"><X :size="16" /></button></div></header>
    <nav class="tool-groups resource-groups" aria-label="工作区工具分组"><button v-for="item in groups" :key="item.id" :class="{ active: group === item.id }" :aria-pressed="group === item.id" @click="selectGroup(item.id)"><component :is="item.icon" :size="15" /><span>{{ item.label }}</span></button></nav>
    <nav class="tool-tabs unified-tool-tabs resource-tabs" :aria-label="`${selectedGroup.label}工具`"><button v-for="tab in selectedGroup.tabs" :key="tab.id" :class="{ active: activeTab === tab.id }" :aria-pressed="activeTab === tab.id" @click="selectTab(tab.id)"><component :is="tab.icon" :size="14" /><span>{{ tab.name }}</span></button></nav>
    <BrowserPreview v-if="activeTab === 'browser'" :visible="visible" :can-append="canAppend" @append="emit('appendPage', $event)" />
    <div v-else-if="!workspace" class="panel-empty"><FolderOpen :size="28" /><h3>先选择一个工作区</h3><p>在这里查看项目文件、记忆、差异和保存的成果。</p></div>
    <template v-else-if="visible">
      <DocumentsPanel v-if="activeTab === 'documents'" :key="`${workspace.id}:${sessionId}:${assetId ?? 'new'}:${documentDraftId ?? ''}:${refreshKey}`" :workspace-id="workspace.id" :session-id="sessionId" :source-message="sourceMessage" :asset-id="assetId" :draft-id="documentDraftId" :revision="revision" @saved="emit('saved', $event)" @reference="emit('reference', $event)" @open-source="(id, messageId) => emit('source', id, messageId)" @dirty-change="(id, dirty) => emit('dirtyChange', id, dirty)" @error="emit('error', $event)" />
      <FilesPanel v-else-if="activeTab === 'files'" :key="`${workspace.id}:${refreshKey}`" :workspace="workspace" :revision="revision" />
      <DiffPanel v-else-if="activeTab === 'diff'" :key="`${workspace.id}:${refreshKey}`" :workspace="workspace" :revision="revision" />
      <MemoryPanel v-else-if="activeTab === 'memory'" :key="`${workspace.id}:${sessionId}:${refreshKey}`" :workspace-id="workspace.id" :session-id="sessionId" :revision="revision" @add="emit('addMemory')" @source="(id, messageId) => emit('source', id, messageId)" @capability="emit('capability', $event)" />
      <AssetsPanel v-else-if="activeTab === 'assets'" :key="`${workspace.id}:${sessionId}:${refreshKey}`" :workspace-id="workspace.id" :session-id="sessionId" :revision="revision" @open-document="asset => { selectGroup('writing'); emit('openDocument', asset) }" @reference="emit('reference', $event)" @open-source="(id, messageId) => emit('source', id, messageId)" @changed="refreshKey++" />
    </template>
    <div v-if="group === 'development' && !isGit && activeTab === 'diff' && workspace" class="panel-notice read-only-notice"><LockKeyhole :size="14" /><span>此工作区不是 Git 仓库，差异查看不可用。文件浏览仍可使用。</span></div>
  </aside>
</template>

<style scoped>
.unified-inspector .inspector-title.resource-header { height:48px; min-height:48px; display:flex; align-items:center; justify-content:space-between; gap:8px; padding:0 12px; }
.resource-header .inspector-title-copy { flex:1; min-width:0; overflow:hidden; align-items:center; gap:6px; }
.resource-header .inspector-title-copy strong { flex:none; font-size:12px; }
.resource-header .inspector-title-copy span { flex:1; min-width:0; font-size:12px; }
.resource-actions { flex:0 0 auto; gap:4px; }
.resource-actions > .icon-button { width:28px; height:28px; display:inline-flex; align-items:center; justify-content:center; }
.resource-actions svg,.resource-groups button > svg,.resource-tabs button > svg { display:block; flex:none; }
.resource-groups { gap:4px; padding:6px 8px; }
.resource-groups button { min-width:0; min-height:31px; gap:6px; padding:0 4px; font-size:12px; line-height:1.2; white-space:nowrap; }
.resource-tabs { height:35px; align-items:center; gap:6px; padding:0 10px; }
.resource-tabs button { min-height:28px; display:inline-flex; align-items:center; gap:6px; padding:5px 8px; font-size:12px; line-height:1.2; }
</style>
