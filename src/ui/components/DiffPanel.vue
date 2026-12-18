<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { GitCompareArrows } from 'lucide-vue-next'
import type { Workspace } from '../../shared/types'
import { api, errorText } from '../api'
import { parseGitDiff } from '../state'
import { sideBySideDiff } from '../workbench'
const props = defineProps<{ workspace: Workspace; revision: number }>()
const diff = ref<{ diff: string; truncated: boolean } | null>(null), loading = ref(false), error = ref(''), mode = ref<'unified' | 'split'>('unified')
let epoch = 0, disposed = false
const files = computed(() => parseGitDiff(diff.value?.diff ?? ''))
async function load() { const current = ++epoch; loading.value = true; error.value = ''; try { const data = await api<{ diff: string; truncated: boolean }>(`/workspaces/${encodeURIComponent(props.workspace.id)}/diff`); if (!disposed && current === epoch) diff.value = data } catch (cause) { if (!disposed && current === epoch) error.value = errorText(cause) } finally { if (!disposed && current === epoch) loading.value = false } }
watch(() => [props.workspace.id, props.revision], () => { void load() }, { immediate: true })
onBeforeUnmount(() => { disposed = true; epoch++ })
</script>
<template>
  <div class="panel-content diff-panel"><div class="panel-toolbar"><span>{{ files.length }} 个变更文件</span><div class="segmented small"><button :class="{ active: mode === 'unified' }" @click="mode = 'unified'">统一</button><button :class="{ active: mode === 'split' }" @click="mode = 'split'">双栏</button></div></div><p class="panel-footnote">当前工作区的未提交差异，可能包含其他会话的改动。</p><p v-if="error" class="panel-error" role="alert">{{ error }}<button class="text-button" @click="load">重试</button></p><p v-if="diff?.truncated" class="truncated-note">差异较大，内容已截断。</p><div v-if="loading" class="loading-line">正在读取差异…</div>
    <details v-for="file in files" :key="file.path" class="diff-file-card" open><summary class="diff-file-head"><span class="diff-file-path" :title="file.path">{{ file.path }}</span><span class="diff-stats"><em class="stat-add">+{{ file.added }}</em> <em class="stat-del">-{{ file.removed }}</em></span></summary><pre v-if="mode === 'unified'" class="diff-content"><span v-for="(line, index) in file.lines" :key="index" :class="line.kind">{{ line.text }}{{ '\n' }}</span></pre><div v-else class="split-diff"><div class="split-diff-head"><span>修改前</span><span>修改后</span></div><div v-for="(row, index) in sideBySideDiff(file.lines)" :key="index" class="split-diff-row" :class="{ meta: row.meta !== undefined }"><pre v-if="row.meta !== undefined">{{ row.meta }}</pre><template v-else><pre :class="row.left?.kind"><small>{{ row.left?.number }}</small><code>{{ row.left?.text }}</code></pre><pre :class="row.right?.kind"><small>{{ row.right?.number }}</small><code>{{ row.right?.text }}</code></pre></template></div></div></details>
    <div v-if="!loading && !files.length && !error" class="panel-empty"><GitCompareArrows :size="28" /><h3>{{ workspace.isGit ? '工作区没有差异' : '这里不是 Git 仓库' }}</h3><p>实际文件变更会显示在这里。</p></div>
  </div>
</template>

<style scoped>
.diff-panel > .diff-file-card { flex: 0 0 auto; }
</style>
