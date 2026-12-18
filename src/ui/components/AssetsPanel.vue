<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { ArrowUpRight, BookOpen, Download, File, FileText, Package, RotateCcw, Search, Trash2 } from 'lucide-vue-next'
import type { Asset, Bootstrap, UsageBucket, UsageSummary } from '../../shared/types'
import { api, errorText } from '../api'
import { formatBytes, formatCost, formatDate } from '../state'

type RefPayload = { assetId: string; name: string; content: string; workspaceId: string }
const props = defineProps<{ workspaceId: string; sessionId: string | null; turnId?: string | null; revision?: number }>()
const emit = defineEmits<{ 'open-document': [asset: Asset]; reference: [reference: RefPayload]; 'open-source': [sessionId: string, messageId: string | null]; changed: [] }>()
const assets = ref<Asset[]>([]), sessionTitles = ref<Record<string, string>>({}), usage = ref<UsageSummary | null>(null), trash = ref(false), loading = ref(false), error = ref(''), busy = ref(''), query = ref(''), onlySession = ref(false), showVersions = ref(false), showUsage = ref(false)
const visible = computed(() => {
  const scoped = assets.value.filter(asset => asset.kind === 'artifact' && asset.status === (trash.value ? 'trashed' : 'available'))
  let versions = scoped
  if (!showVersions.value && !trash.value) {
    const latest = new Map<string, number>()
    for (const asset of scoped) if (asset.documentId) latest.set(asset.documentId, Math.max(latest.get(asset.documentId) ?? 0, asset.version ?? 0))
    versions = scoped.filter(asset => !asset.documentId || asset.version === latest.get(asset.documentId))
  }
  const words = query.value.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean)
  return versions.filter(asset => (!onlySession.value || !props.sessionId || asset.sessionId === props.sessionId) && words.every(word => `${asset.name} ${sessionTitles.value[asset.sessionId] ?? ''}`.toLocaleLowerCase().includes(word))).sort((a, b) => b.createdAt.localeCompare(a.createdAt) || (b.version ?? 0) - (a.version ?? 0))
})
const scopes = computed(() => [{ label: '本轮', bucket: usage.value?.turn }, { label: '本会话', bucket: usage.value?.session }, { label: '工作区', bucket: usage.value?.workspace }].filter((item): item is { label: string; bucket: UsageBucket } => !!item.bucket))
let epoch = 0, actionEpoch = 0, disposed = false
async function load() {
  const version = ++epoch; loading.value = true; error.value = ''
  const workspaceId = props.workspaceId, usageQuery = new URLSearchParams(); if (props.sessionId) usageQuery.set('sessionId', props.sessionId); if (props.turnId) usageQuery.set('turnId', props.turnId)
  try {
    const [files, summary, bootstrap] = await Promise.all([api<Asset[]>(`/assets?workspaceId=${encodeURIComponent(workspaceId)}`), api<UsageSummary>(`/workspaces/${encodeURIComponent(workspaceId)}/usage?${usageQuery}`), api<Bootstrap>('/bootstrap')])
    if (!disposed && version === epoch) { assets.value = files; usage.value = summary; sessionTitles.value = Object.fromEntries(bootstrap.sessions.map(session => [session.id, session.title])) }
  } catch (cause) { if (!disposed && version === epoch) error.value = errorText(cause) }
  finally { if (!disposed && version === epoch) loading.value = false }
}
async function action(id: string, operation: 'export' | 'trash' | 'restore' | 'reference') {
  const version = ++actionEpoch, current = () => !disposed && version === actionEpoch
  busy.value = id; error.value = ''
  try {
    if (operation === 'reference') { const reference = await api<RefPayload>(`/assets/${encodeURIComponent(id)}/reference`); if (current()) emit('reference', reference); return }
    await api(operation === 'export' ? `/sessions/${encodeURIComponent(id)}/export` : `/assets/${encodeURIComponent(id)}/${operation}`, { method: 'POST' })
    if (current()) { if (operation === 'export') trash.value = false; await load(); emit('changed') }
  } catch (cause) { if (current()) error.value = errorText(cause) }
  finally { if (current()) busy.value = '' }
}
watch(() => [props.workspaceId, props.sessionId, props.turnId], () => { actionEpoch++; assets.value = []; usage.value = null; busy.value = ''; onlySession.value = false; void load() }, { immediate: true })
watch(() => props.revision, () => { void load() })
onBeforeUnmount(() => { disposed = true; epoch++; actionEpoch++ })
</script>

<template>
  <div class="panel-content assets-panel">
    <p v-if="error" class="panel-error" role="alert">{{ error }}<button class="text-button" @click="load">重试</button></p>
    <div class="panel-toolbar asset-toolbar"><div class="segmented small"><button :class="{ active: !trash }" @click="trash = false">成果</button><button :class="{ active: trash }" @click="trash = true">回收站</button></div><button class="button compact" :disabled="!sessionId || !!busy" @click="sessionId && action(sessionId, 'export')"><Download :size="14" />会话导出</button></div>
    <p class="panel-intro">当前工作区各会话的成果。按最近保存排序，归档会话的成果也会保留。</p>
    <label class="asset-search"><Search :size="14" /><input v-model="query" type="search" aria-label="搜索工作区成果" placeholder="按成果名或来源会话查找" maxlength="256" /></label>
    <div class="asset-filters"><label v-if="sessionId"><input v-model="onlySession" type="checkbox" />只看本会话</label><label v-if="!trash"><input v-model="showVersions" type="checkbox" />显示历史版本</label><span>{{ visible.length }} 项</span></div>
    <div v-if="loading && !visible.length" class="loading-line" role="status">正在读取工作区成果…</div>
    <article v-for="asset in visible" :key="asset.id" class="asset-card">
      <div class="asset-icon"><FileText v-if="asset.documentId" :size="18" /><File v-else :size="18" /></div>
      <div class="asset-info"><button v-if="asset.documentId && asset.status === 'available'" class="asset-name" :title="asset.name" @click="emit('open-document', asset)">{{ asset.name }}</button><strong v-else :title="asset.name">{{ asset.name }}</strong><span>{{ asset.documentId ? `文稿 · v${asset.version}` : '会话导出' }} · {{ formatBytes(asset.sizeBytes) }} · {{ formatDate(asset.createdAt) }}</span><button class="asset-source" @click="emit('open-source', asset.sessionId, asset.sourceMessageId ?? null)"><ArrowUpRight :size="11" />{{ sessionTitles[asset.sessionId] || '来源会话' }}{{ asset.sourceMessageId ? ' · 来源消息' : '' }}</button></div>
      <div class="asset-actions"><template v-if="asset.status === 'available'"><button class="icon-button" :disabled="!!busy" aria-label="引用成果" @click="action(asset.id, 'reference')"><BookOpen :size="15" /></button><a class="icon-button" :href="`/api/assets/${encodeURIComponent(asset.id)}/download`" :download="asset.name" aria-label="下载成果"><Download :size="15" /></a></template><button class="icon-button" :disabled="!!busy" :aria-label="asset.status === 'trashed' ? '恢复成果版本' : '将成果版本移入回收站'" @click="action(asset.id, asset.status === 'trashed' ? 'restore' : 'trash')"><RotateCcw v-if="asset.status === 'trashed'" :size="15" /><Trash2 v-else :size="15" /></button></div>
    </article>
    <div v-if="!loading && !visible.length" class="panel-empty"><Package :size="28" /><h3>{{ query.trim() ? '未找到匹配成果' : trash ? '回收站为空' : '工作区还没有成果' }}</h3><p>{{ query.trim() ? '试试其他名称或来源会话。' : trash ? '每个已保存版本可以单独恢复。' : '从已完成的助手回复保存文稿，或导出会话。' }}</p></div>
    <details class="usage-card" :open="showUsage" @toggle="showUsage = ($event.target as HTMLDetailsElement).open"><summary>实际用量</summary><div v-for="scope in scopes" :key="scope.label" class="usage-scope"><strong>{{ scope.label }} <small>{{ scope.bucket.turns }} 轮</small></strong><dl><dt>输入</dt><dd>{{ scope.bucket.inputTokens ?? '未知' }}</dd><dt>输出</dt><dd>{{ scope.bucket.outputTokens ?? '未知' }}</dd><dt>费用</dt><dd>{{ formatCost(scope.bucket.costUsd) }}</dd></dl><p v-if="scope.bucket.unknownTurns">{{ scope.bucket.unknownTurns }} 轮用量不完整；已知输入 {{ scope.bucket.knownInputTokens }} / 输出 {{ scope.bucket.knownOutputTokens }} tokens。</p></div><p v-if="!scopes.length">{{ loading ? '正在读取统计…' : '尚无用量统计。' }}</p><p class="panel-footnote">只显示主机记录的数据。未知用量不会按零计算。</p></details>
  </div>
</template>

<style scoped>
.asset-toolbar { gap:8px; justify-content:space-between; }
.asset-search { display:flex; align-items:center; gap:6px; margin:0 10px 8px; padding:0 8px; border:1px solid var(--line); border-radius:7px; color:var(--muted); }
.asset-search input { flex:1; min-width:0; border:0; outline:0; box-shadow:none; font-size:12px; }
.asset-filters { display:flex; gap:10px; align-items:center; padding:0 10px 8px; font-size:11px; color:var(--muted); }
.asset-filters label { display:flex; flex-direction:row; align-items:center; gap:4px; }
.asset-filters input { width:auto; }
.asset-filters > span { margin-left:auto; }
.asset-actions { display:flex; flex-wrap:wrap; justify-content:flex-end; gap:2px; }
.asset-name { display:block; width:100%; overflow:hidden; text-align:left; text-overflow:ellipsis; white-space:nowrap; color:var(--ink); font-size:12px; font-weight:600; border:0; padding:0; background:transparent; cursor:pointer; }
.asset-name:hover { color:var(--accent,#315f93); text-decoration:underline; }
.asset-source { display:flex; align-items:center; gap:3px; overflow:hidden; max-width:100%; margin-top:3px; padding:0; border:0; background:transparent; color:var(--muted); font-size:10px; white-space:nowrap; text-overflow:ellipsis; cursor:pointer; }
.asset-card { align-items:flex-start; }
.asset-info { min-width:0; }
.usage-card { margin-top:12px; }
.usage-card summary { cursor:pointer; font-size:12px; font-weight:600; }
@media(max-width:400px) { .asset-actions { max-width:34px; } .asset-card { gap:6px; } }
</style>
