<script setup lang="ts">
import { onBeforeUnmount, ref } from 'vue'
import { ChevronDown, ChevronRight, FileCode2, Folder, FolderOpen, LoaderCircle } from 'lucide-vue-next'
import type { FileEntry } from '../../shared/types'
import { api, errorText } from '../api'
import { formatBytes } from '../state'
const props = defineProps<{ workspaceId: string; entry: FileEntry; depth?: number }>()
const emit = defineEmits<{ select: [entry: FileEntry] }>()
const expanded = ref(false), loading = ref(false), loaded = ref(false), error = ref(''), children = ref<FileEntry[]>([])
let disposed = false
async function toggle() {
  if (props.entry.type === 'file') { emit('select', props.entry); return }
  expanded.value = !expanded.value
  if (!expanded.value || loaded.value || loading.value) return
  loading.value = true; error.value = ''
  try { const data = await api<{ entries: FileEntry[] }>(`/workspaces/${encodeURIComponent(props.workspaceId)}/files?path=${encodeURIComponent(props.entry.path)}`); if (!disposed) { children.value = data.entries; loaded.value = true } }
  catch (cause) { if (!disposed) error.value = errorText(cause) }
  finally { if (!disposed) loading.value = false }
}
onBeforeUnmount(() => { disposed = true })
</script>
<template>
  <li role="treeitem" :aria-expanded="entry.type === 'directory' ? expanded : undefined">
    <button class="file-row tree-row" :style="{ paddingLeft: `${10 + (depth ?? 0) * 14}px` }" @click="toggle">
      <LoaderCircle v-if="loading" :size="12" class="spin" /><ChevronDown v-else-if="entry.type === 'directory' && expanded" :size="12" /><ChevronRight v-else-if="entry.type === 'directory'" :size="12" /><span v-else class="tree-indent" />
      <FolderOpen v-if="entry.type === 'directory' && expanded" :size="15" class="folder-icon" /><Folder v-else-if="entry.type === 'directory'" :size="15" class="folder-icon" /><FileCode2 v-else :size="15" />
      <span :title="entry.path">{{ entry.name }}</span><small v-if="entry.type === 'file'">{{ formatBytes(entry.sizeBytes) }}</small>
    </button>
    <div v-if="expanded && error" class="panel-error">{{ error }}<button class="text-button" @click="expanded = false; toggle()">重试</button></div>
    <ul v-if="expanded && loaded" role="group" class="file-tree"><FileTreeNode v-for="child in children" :key="child.path" :workspace-id="workspaceId" :entry="child" :depth="(depth ?? 0) + 1" @select="emit('select', $event)" /><li v-if="!children.length" class="panel-footnote">空目录</li></ul>
  </li>
</template>
