<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { ArrowLeft, Check, Copy, FolderOpen, Search } from 'lucide-vue-next'
import type { FileEntry, Workspace } from '../../shared/types'
import { api, errorText } from '../api'
import FileTreeNode from './FileTreeNode.vue'
import SourceCode from './SourceCode.vue'
const props = defineProps<{ workspace: Workspace; revision: number }>()
const entries = ref<FileEntry[]>([]), query = ref(''), loading = ref(false), error = ref(''), copied = ref(false)
const selected = ref<{ path: string; content: string; truncated: boolean } | null>(null)
let epoch = 0, disposed = false
const visible = computed(() => entries.value.filter(entry => entry.name.toLocaleLowerCase().includes(query.value.trim().toLocaleLowerCase())))
async function load() {
  const version = ++epoch; loading.value = true; error.value = ''
  try { const data = await api<{ entries: FileEntry[] }>(`/workspaces/${encodeURIComponent(props.workspace.id)}/files?path=`); if (!disposed && version === epoch) entries.value = data.entries }
  catch (cause) { if (!disposed && version === epoch) error.value = errorText(cause) }
  finally { if (!disposed && version === epoch) loading.value = false }
}
async function open(entry: FileEntry) {
  const version = ++epoch; loading.value = true; error.value = ''; copied.value = false
  try { const data = await api<{ path: string; content: string; truncated: boolean }>(`/workspaces/${encodeURIComponent(props.workspace.id)}/file?path=${encodeURIComponent(entry.path)}`); if (!disposed && version === epoch) selected.value = data }
  catch (cause) { if (!disposed && version === epoch) error.value = errorText(cause) }
  finally { if (!disposed && version === epoch) loading.value = false }
}
async function copy() { if (selected.value) try { await navigator.clipboard.writeText(selected.value.content); copied.value = true } catch { error.value = '无法自动复制，请选择文件文本手动复制。' } }
watch(() => props.workspace.id, () => { selected.value = null; entries.value = []; query.value = ''; void load() }, { immediate: true })
onBeforeUnmount(() => { disposed = true; epoch++ })
</script>
<template>
  <div class="panel-content files-panel">
    <div v-if="error" class="panel-error" role="alert">{{ error }}<button class="text-button" @click="load">重试</button></div>
    <template v-if="selected"><div class="panel-toolbar"><button class="icon-button" aria-label="返回文件树" @click="epoch++; selected = null; loading = false"><ArrowLeft :size="15" /></button><span class="filename" :title="selected.path">{{ selected.path }}</span><button class="icon-button" :aria-label="copied ? '已复制' : '复制文件内容'" @click="copy"><Check v-if="copied" :size="14" /><Copy v-else :size="14" /></button></div><p v-if="selected.truncated" class="truncated-note">文件较大，仅显示前 256 KiB。</p><SourceCode :content="selected.content || '（空文件）'" :path="selected.path" /></template>
    <template v-else><div class="panel-toolbar"><strong>{{ workspace.name }}</strong><button class="text-button" @click="load">刷新根目录</button></div><label class="panel-filter"><Search :size="13" /><input v-model="query" placeholder="过滤根目录…" aria-label="过滤根目录文件" /></label><ul class="file-tree" role="tree" aria-label="工作区文件树"><FileTreeNode v-for="entry in visible" :key="`${workspace.id}:${entry.path}`" :workspace-id="workspace.id" :entry="entry" @select="open" /></ul><div v-if="!loading && !visible.length && !error" class="panel-empty compact-empty"><FolderOpen :size="26" /><p>{{ query ? '没有匹配的文件。' : '这个目录还没有可查看的文件。' }}</p></div><p class="panel-footnote">展开目录时读取内容，仅浏览工作区内的文本文件。</p></template>
    <div v-if="loading" class="loading-line" role="status">正在读取文件…</div>
  </div>
</template>
