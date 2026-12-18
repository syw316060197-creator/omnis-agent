<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { ArrowLeft, BookOpen, Check, ChevronRight, FileText, Folder, LoaderCircle, Package, Plus, Search, X } from 'lucide-vue-next'
import type { Asset, FileEntry, Memory, Workspace } from '../../shared/types'
import type { DocumentReference } from './ResourcePanel.vue'
import { api, errorText } from '../api'
import { formatBytes } from '../state'

const props = defineProps<{ workspace: Workspace; selectedNames: string[]; disabled?: boolean }>()
const emit = defineEmits<{ close: []; reference: [snapshot: DocumentReference] }>()
const tab = ref<'files' | 'memory' | 'assets'>('files'), query = ref(''), path = ref('')
const files = ref<FileEntry[]>([]), memories = ref<Memory[]>([]), assets = ref<Asset[]>([])
const preview = ref<DocumentReference | null>(null), loading = ref(false), loadingPreview = ref(false), error = ref('')
const fileResults = computed(() => files.value.filter(item => item.name.toLocaleLowerCase().includes(query.value.toLocaleLowerCase())))
const memoryResults = computed(() => memories.value.filter(item => item.title.toLocaleLowerCase().includes(query.value.toLocaleLowerCase())))
const assetResults = computed(() => assets.value.filter(item => item.status === 'available' && item.kind === 'artifact' && item.name.toLocaleLowerCase().includes(query.value.toLocaleLowerCase())))
const canReference = computed(() => !!preview.value && !loading.value && !loadingPreview.value && preview.value.workspaceId === props.workspace.id && !props.disabled && !props.selectedNames.includes(preview.value.name))
let epoch = 0, previewEpoch = 0
function clearPreview() { previewEpoch++; loadingPreview.value = false; preview.value = null; error.value = '' }
async function load() {
  const current = ++epoch; error.value = ''; loading.value = true
  const workspaceId = props.workspace.id
  const base = `/workspaces/${encodeURIComponent(props.workspace.id)}`
  try {
    if (tab.value === 'files') { const data = await api<{ entries: FileEntry[] }>(`${base}/files?path=${encodeURIComponent(path.value)}`); if (current === epoch) files.value = data.entries }
    else if (tab.value === 'memory') { const data = await api<Memory[]>(`/memories?workspaceId=${encodeURIComponent(workspaceId)}`); if (current === epoch) memories.value = data }
    else { const data = await api<Asset[]>(`/assets?workspaceId=${encodeURIComponent(workspaceId)}`); if (current === epoch) assets.value = data }
  } catch (cause) { if (current === epoch) error.value = errorText(cause) }
  finally { if (current === epoch) loading.value = false }
}
async function openFile(entry: FileEntry) {
  clearPreview()
  if (entry.type === 'directory') { path.value = entry.path; query.value = ''; void load(); return }
  const current = ++previewEpoch, workspaceId = props.workspace.id; loadingPreview.value = true; error.value = ''
  try {
    const file = await api<{ content: string; truncated: boolean }>(`/workspaces/${encodeURIComponent(workspaceId)}/file?path=${encodeURIComponent(entry.path)}`)
    if (current !== previewEpoch || workspaceId !== props.workspace.id) return
    if (file.truncated || new TextEncoder().encode(file.content).length > 64 * 1024) throw new Error('这个文件超过 64 KiB，请摘录后通过文本附件添加。')
    preview.value = { workspaceId, name: entry.name, content: file.content }
  } catch (cause) { if (current === previewEpoch) error.value = errorText(cause) }
  finally { if (current === previewEpoch) loadingPreview.value = false }
}
function openMemory(memory: Memory) { previewEpoch++; loadingPreview.value = false; preview.value = { workspaceId: memory.workspaceId, name: `${memory.title.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 185)}.md`, content: memory.content }; error.value = '' }
async function openAsset(asset: Asset) {
  clearPreview()
  const current = ++previewEpoch, workspaceId = props.workspace.id; loadingPreview.value = true; error.value = ''
  try { const data = await api<DocumentReference>(`/assets/${encodeURIComponent(asset.id)}/reference`); if (current === previewEpoch && workspaceId === props.workspace.id && data.workspaceId === workspaceId) preview.value = data }
  catch (cause) { if (current === previewEpoch) error.value = errorText(cause) }
  finally { if (current === previewEpoch) loadingPreview.value = false }
}
function add() { if (canReference.value && preview.value) { emit('reference', { ...preview.value }); emit('close') } }
function parentDirectory() { clearPreview(); path.value = path.value.split(/[\\/]/).slice(0, -1).join('/'); query.value = ''; void load() }
watch(query, clearPreview, { flush: 'sync' })
watch(tab, () => { previewEpoch++; loadingPreview.value = false; preview.value = null; query.value = ''; void load() })
watch(() => props.workspace.id, () => { previewEpoch++; loadingPreview.value = false; path.value = ''; preview.value = null; void load() }, { immediate: true })
onBeforeUnmount(() => { epoch++; previewEpoch++ })
</script>

<template>
  <div class="modal-scrim" @click.self="emit('close')">
    <section class="modal reference-dialog" role="dialog" aria-modal="true" aria-labelledby="reference-title">
      <header class="modal-header"><div><h2 id="reference-title">引用项目资料</h2><p>{{ workspace.name }} · 仅发送你选中的文本快照</p></div><button class="icon-button" aria-label="关闭引用选择" @click="emit('close')"><X :size="18" /></button></header>
      <nav class="reference-tabs" aria-label="引用来源"><button :class="{ active: tab === 'files' }" @click="tab = 'files'"><Folder :size="15" />文件</button><button :class="{ active: tab === 'memory' }" @click="tab = 'memory'"><BookOpen :size="15" />记忆</button><button :class="{ active: tab === 'assets' }" @click="tab = 'assets'"><Package :size="15" />成果</button></nav>
      <div class="reference-body"><div class="reference-items"><label class="panel-filter"><Search :size="13" /><input v-model="query" placeholder="筛选当前列表…" aria-label="筛选可引用资料" /></label><div v-if="tab === 'files' && path" class="reference-path"><button class="icon-button tiny" aria-label="返回上级目录" @click="parentDirectory"><ArrowLeft :size="13" /></button><span>{{ path }}</span></div><div v-if="loading" class="panel-loading"><LoaderCircle :size="16" class="spin" />读取资料…</div><template v-else-if="tab === 'files'"><button v-for="file in fileResults" :key="file.path" class="reference-item" @click="openFile(file)"><Folder v-if="file.type === 'directory'" :size="15" /><FileText v-else :size="15" /><span><strong>{{ file.name }}</strong><small>{{ file.type === 'directory' ? '文件夹' : formatBytes(file.sizeBytes) }}</small></span><ChevronRight v-if="file.type === 'directory'" :size="13" /><Check v-else-if="selectedNames.includes(file.name)" :size="14" /></button><p v-if="!fileResults.length" class="reference-empty">{{ query ? '没有匹配的文件' : '当前目录没有文件' }}</p></template><template v-else-if="tab === 'memory'"><button v-for="memory in memoryResults" :key="memory.id" class="reference-item" @click="openMemory(memory)"><BookOpen :size="15" /><span><strong>{{ memory.title }}</strong><small>项目记忆</small></span></button><p v-if="!memoryResults.length" class="reference-empty">还没有可引用的记忆</p></template><template v-else><button v-for="asset in assetResults" :key="asset.id" class="reference-item" @click="openAsset(asset)"><FileText :size="15" /><span><strong>{{ asset.name }}</strong><small>{{ formatBytes(asset.sizeBytes) }}</small></span><Check v-if="selectedNames.includes(asset.name)" :size="14" /></button><p v-if="!assetResults.length" class="reference-empty">还没有可引用的成果</p></template></div><div class="reference-preview"><div v-if="loadingPreview" class="panel-loading"><LoaderCircle :size="16" class="spin" />读取文本…</div><template v-else-if="preview"><header><FileText :size="15" /><strong>{{ preview.name }}</strong></header><pre>{{ preview.content }}</pre></template><div v-else class="reference-preview-empty"><BookOpen :size="30" stroke-width="1.4" /><p>选择一份资料<br />预览这轮将发送的内容</p></div></div></div>
      <p v-if="error" class="reference-error inline-error" role="alert">{{ error }}</p>
      <footer class="reference-footer"><span>最多 4 份 · 每份 64 KiB · 合计 128 KiB</span><button class="button primary" :disabled="!canReference" @click="add"><Check v-if="preview && selectedNames.includes(preview.name)" :size="14" /><Plus v-else :size="14" />{{ preview && selectedNames.includes(preview.name) ? '已引用' : '添加到本轮' }}</button></footer>
    </section>
  </div>
</template>

<style scoped>
.reference-items { min-width: 0; }
.reference-items .panel-filter { display: flex; flex-direction: row; align-items: center; min-width: 0; margin: 0 0 8px; }
.reference-items .panel-filter input { flex: 1; min-width: 0; width: 100%; height: 100%; margin: 0; border: 0; border-radius: 0; padding: 0; background: transparent; box-shadow: none; outline: none; }
.reference-items .panel-filter svg { flex: none; }
.reference-footer { flex-wrap: wrap; gap: 8px; }
@media (max-width: 620px) { .reference-items .panel-filter { width: 100%; } }
</style>
