<script setup lang="ts">
import { computed, ref } from 'vue'
import { BookOpen, Target } from 'lucide-vue-next'
import { Archive, ChevronDown, ChevronRight, Circle, Folder, FolderGit2, FolderPlus, Library, ListTodo, MessageSquare, Package, PanelLeftClose, Pencil, Plus, RotateCcw, Search, Settings2, Sparkles, X } from 'lucide-vue-next'
import type { Engine, Session, SessionActivityState, Workspace } from '../../shared/types'
import { formatDate } from '../state'
import { workspaceSessionSections } from '../shell'

const props = defineProps<{
  workspaces: Workspace[]; sessions: Session[]; engines?: Engine[]; states: Record<string, SessionActivityState>
  workspaceId: string | null; sessionId: string | null; archived: boolean; open: boolean
  busy: boolean; connected: string; connectionLabel: string; capabilitiesOpen: boolean; guideOpen: boolean
  running: number; queued: number; settingsAvailable: boolean; noticeCount?: number
}>()
const emit = defineEmits<{
  newSession: [workspaceId?: string]; general: []; search: []; tasks: []; library: []; artifacts: []; workspace: [id: string]
  select: [id: string]; rename: [session: Session]; archive: [session: Session]; renameWorkspace: [workspace: Workspace]
  addWorkspace: []; toggleArchive: []; capabilities: []; guide: []; settings: []; close: []; collapse: []; goal: []
}>()
const collapsed = ref(new Set<string>())
const sections = computed(() => workspaceSessionSections(props.workspaces, props.sessions, '', props.archived))
const attention = computed(() => Object.values(props.states).filter(state => state === 'attention').length)
function toggle(id: string) {
  const next = new Set(collapsed.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  collapsed.value = next
}
const labels: Record<SessionActivityState, string> = { running: '执行中', queued: '排队中', attention: '需处理' }
function engineName(id: string): string { return props.engines?.find(engine => engine.id === id)?.name ?? id }
</script>

<template>
  <aside class="sidebar unified-sidebar" :class="{ open }" aria-label="工作区和对话">
    <nav class="sidebar-rail" aria-label="工作台工具">
      <button class="sidebar-nav-action" title="任务中心" @click="emit('tasks')"><ListTodo :size="16" /><span>任务中心</span><span v-if="running + queued + attention" class="nav-count" :class="{ attention: !running && !queued && attention }">{{ running + queued + attention }}</span></button>
      <button class="sidebar-nav-action" title="自主目标" :disabled="busy || (!workspaceId && connected !== 'online')" @click="emit('goal')"><Target :size="16" /><span>自主目标</span><span v-if="noticeCount" class="nav-count attention" aria-live="polite" :aria-label="noticeCount + ' 条提醒'">{{ noticeCount }}</span></button>
      <button class="sidebar-nav-action" title="个人资料库" aria-label="个人资料库" @click="emit('library')"><Library :size="16" /><span>资料库</span></button>
      <button class="sidebar-nav-action" title="成果" @click="emit('artifacts')"><Package :size="16" /><span>成果</span></button>
    </nav>
    <div class="brand-row">
      <span class="brand-mark"><Circle :size="17" stroke-width="2.6" /><i /></span>
      <strong>OmnisAgent</strong>
      <button class="icon-button desktop-only sidebar-close" aria-label="折叠导航" @click="emit('collapse')"><PanelLeftClose :size="16" /></button>
      <button class="icon-button mobile-only sidebar-close" aria-label="关闭导航" @click="emit('close')"><X :size="17" /></button>
    </div>

    <div class="sidebar-primary">
      <button class="new-session" :disabled="busy" @click="emit('newSession')"><Plus :size="16" /><span>新对话</span><kbd>Ctrl ⇧ N</kbd></button>
      <button class="sidebar-nav-action" @click="emit('search')"><Search :size="16" /><span>查找</span><kbd>Ctrl K</kbd></button>
      <button class="sidebar-nav-action" @click="emit('general')"><MessageSquare :size="16" /><span>通用对话</span></button>
    </div>

    <div class="sidebar-section-label workspaces-label"><span>{{ archived ? '归档对话' : '工作区' }}</span><div class="row"><button class="icon-button tiny" :class="{ active: archived }" :aria-label="archived ? '返回活动对话' : '查看归档对话'" :title="archived ? '返回活动对话' : '查看归档对话'" @click="emit('toggleArchive')"><Archive :size="13" /></button><button class="icon-button tiny" aria-label="添加工作区" title="添加工作区" @click="emit('addWorkspace')"><Plus :size="14" /></button></div></div>
    <nav class="workspace-session-tree" aria-label="全部工作区对话">
      <section v-for="item in workspaces" :key="item.id" class="workspace-section" :class="{ current: workspaceId === item.id }">
        <div class="workspace-section-head">
          <button class="workspace-disclosure" :aria-expanded="!collapsed.has(item.id)" :aria-label="`${collapsed.has(item.id) ? '展开' : '收起'} ${item.name}`" @click="toggle(item.id)"><ChevronRight v-if="collapsed.has(item.id)" :size="12" /><ChevronDown v-else :size="12" /></button>
          <button class="workspace-section-title" :title="item.name" @click="emit('workspace', item.id)"><FolderGit2 v-if="item.isGit" :size="14" /><Folder v-else :size="14" /><span>{{ item.name }}</span></button>
          <div class="workspace-head-actions"><button class="icon-button tiny" :aria-label="`重命名 ${item.name}`" @click="emit('renameWorkspace', item)"><Pencil :size="11" /></button><button class="icon-button tiny" :aria-label="`在 ${item.name} 新建对话`" :disabled="busy" @click="emit('newSession', item.id)"><Plus :size="13" /></button></div>
        </div>
        <div v-if="!collapsed.has(item.id)" class="workspace-session-children">
          <div v-for="session in sections.find(section => section.workspace.id === item.id)?.sessions || []" :key="session.id" class="session-item" :class="{ selected: sessionId === session.id && !capabilitiesOpen && !guideOpen }">
            <button class="session-row" :title="session.title" :aria-description="engineName(session.engineId) + ' · ' + formatDate(session.updatedAt)" @click="emit('select', session.id)">
              <span v-if="states[session.id]" class="session-dot" :class="states[session.id]" :title="labels[states[session.id]!]" /><MessageSquare v-else :size="13" />
              <div :title="[session.title, engineName(session.engineId), formatDate(session.updatedAt)].join(' · ')"><span>{{ session.title }}</span><small v-if="states[session.id]">{{ labels[states[session.id]!] }}</small></div>
            </button>
            <div class="session-item-actions"><button class="icon-button tiny" aria-label="重命名对话" @click="emit('rename', session)"><Pencil :size="11" /></button><button class="icon-button tiny" :aria-label="session.archived ? '恢复对话' : '归档对话'" @click="emit('archive', session)"><RotateCcw v-if="session.archived" :size="11" /><Archive v-else :size="11" /></button></div>
          </div>
          <button v-if="!sections.some(section => section.workspace.id === item.id)" class="workspace-empty-action" :disabled="busy" @click="emit('newSession', item.id)">{{ archived ? '没有归档对话' : '开始一段对话' }}</button>
        </div>
      </section>
      <button v-if="!workspaces.length" class="sidebar-empty-start" @click="emit('newSession')"><MessageSquare :size="21" /><strong>从一句话开始</strong><span>写作、分析和项目工作都在这里。</span></button>
      <button class="sidebar-add-workspace" @click="emit('addWorkspace')"><FolderPlus :size="14" /><span>添加工作区</span></button>
    </nav>

    <footer class="sidebar-footer">
      <nav class="sidebar-pages" aria-label="工作台页面">
        <button class="sidebar-capabilities" :class="{ active: capabilitiesOpen }" :aria-current="capabilitiesOpen ? 'page' : undefined" @click="emit('capabilities')"><Sparkles :size="16" /><span>能力工坊</span></button>
        <button class="sidebar-capabilities" :class="{ active: guideOpen }" :aria-current="guideOpen ? 'page' : undefined" @click="emit('guide')"><BookOpen :size="16" /><span>使用指南</span></button>
      </nav>
      <div class="host-state"><span class="status-dot" :class="connected" /><div><strong>{{ connectionLabel }}</strong><small>Windows 本机执行</small></div><button class="icon-button" aria-label="打开设置" :disabled="!settingsAvailable" @click="emit('settings')"><Settings2 :size="16" /></button></div>
    </footer>
  </aside>
</template>
