<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, reactive, ref, shallowRef, watch } from 'vue'
import { ArrowLeft, BookOpen, Download, Library, NotebookPen, Plus, Search, Trash2, Upload, X } from 'lucide-vue-next'
import type { Asset, Attachment, Workspace } from '../../shared/types'
import type { LibraryItemDetail, LibraryItemSummary, LibraryItemVersion, LibraryListResult, LibraryReference, LibrarySource } from '../../shared/library'
import { api, ApiError, errorText } from '../api'
import { ATTACHMENT_ACCEPT, readAttachments } from '../attachments'
import { formatBytes, formatDate } from '../state'
import DesktopHandoff from './DesktopHandoff.vue'

const props = defineProps<{ workspace: Workspace | null; sessionId: string | null; online: boolean; canAttach: boolean }>()
const emit = defineEmits<{ close: []; reference: [value: LibraryReference & { workspaceId: string | null }]; source: [id: string] }>()
const query = ref(''), trash = ref(false), more = ref(false), loading = ref(false), busy = ref(false), error = ref('')
const items = shallowRef<LibraryItemSummary[]>([]), item = shallowRef<LibraryItemDetail | null>(null)
const versions = shallowRef<LibraryItemVersion[]>([]), historyOpen = ref(false)
const assets = shallowRef<Asset[]>([]), picker = ref<HTMLInputElement>()
const editing = ref(false), picking = ref(false), discard = ref(false)
const original = shallowRef<Attachment | null>(null), source = shallowRef<LibrarySource | null>(null)
const draft = reactive({ title: '', category: '', tags: '', content: '' })
const labels = { note: '笔记', file: '文件', result: '成果' }
const readonlyFile = computed(() => !!original.value || item.value?.kind === 'file')
const locked = computed(() => busy.value || !props.online)
const path = (id: string) => '/library/items/' + encodeURIComponent(id)
let listEpoch = 0, viewEpoch = 0, timer: ReturnType<typeof setTimeout> | undefined

async function list(append = false) {
  const epoch = ++listEpoch
  if (!props.online) { loading.value = false; return }
  const params = new URLSearchParams({ status: trash.value ? 'trashed' : 'available', limit: '40', offset: String(append ? items.value.length : 0) })
  if (query.value.trim()) params.set('q', query.value.trim())
  loading.value = true
  try {
    const data = await api<LibraryListResult>('/library?' + params)
    if (epoch !== listEpoch) return
    items.value = append ? [...items.value, ...data.items] : data.items
    more.value = data.hasMore
    if (item.value && !items.value.some(row => row.id === item.value?.id)) resetView()
  } catch (cause) { if (epoch === listEpoch) error.value = errorText(cause) }
  finally { if (epoch === listEpoch) loading.value = false }
}
function resetView() {
  viewEpoch++
  item.value = null
  historyOpen.value = editing.value = discard.value = picking.value = false
  original.value = source.value = null
  versions.value = []
  error.value = ''
}
function filter(showTrash: boolean) {
  if (editing.value || busy.value) return
  resetView()
  trash.value = showTrash
  query.value = ''
  items.value = []
  void list()
}
async function select(row: LibraryItemSummary) {
  if (editing.value || locked.value || loading.value || !items.value.some(item => item.id === row.id)) return
  resetView()
  const epoch = viewEpoch
  try {
    const data = await api<LibraryItemDetail>(path(row.id))
    if (epoch === viewEpoch && data.id === row.id && items.value.some(item => item.id === row.id)) item.value = data
  } catch (cause) { if (epoch === viewEpoch) error.value = errorText(cause) }
}
function edit(current?: LibraryItemDetail) {
  if (!current) resetView()
  Object.assign(draft, { title: current?.title ?? '', category: current?.category ?? '', tags: current?.tags.join('，') ?? '', content: current?.contentText ?? '' })
  editing.value = true
}
async function importFile(event: Event) {
  const input = event.target as HTMLInputElement, file = input.files?.[0]
  input.value = ''
  if (!file || locked.value || editing.value) return
  busy.value = true
  try {
    const [attachment] = await readAttachments([file])
    edit()
    original.value = attachment!
    draft.title = file.name
  } catch (cause) { error.value = errorText(cause) }
  finally { busy.value = false }
}
async function pickResult() {
  if (!props.workspace || locked.value) return
  resetView()
  const epoch = viewEpoch
  const id = props.workspace.id
  busy.value = true
  try {
    const rows = await api<Asset[]>('/assets?workspaceId=' + encodeURIComponent(id))
    if (epoch !== viewEpoch || props.workspace?.id !== id) return
    assets.value = rows.filter(a => a.status === 'available' && a.kind === 'artifact')
    picking.value = true
  } catch (cause) { error.value = errorText(cause) }
  finally { busy.value = false }
}
async function importResult(asset: Asset) {
  if (locked.value) return
  const epoch = viewEpoch
  busy.value = true
  try {
    const data = await api<LibraryReference & {workspaceId: string}>('/assets/' + encodeURIComponent(asset.id) + '/reference')
    if (epoch !== viewEpoch || props.workspace?.id !== data.workspaceId) return
    edit()
    source.value = { kind: 'result', label: asset.name, sessionId: asset.sessionId, ...(asset.sourceMessageId ? { messageId: asset.sourceMessageId } : {}) }
    draft.title = asset.name
    draft.content = data.content
  } catch (cause) { error.value = errorText(cause) }
  finally { busy.value = false }
}
async function save() {
  if (locked.value || !editing.value) return
  busy.value = true
  error.value = ''
  const meta = { title: draft.title.trim(), category: draft.category.trim() || null, tags: draft.tags.split(/[,，]/).map(s => s.trim()).filter(Boolean) }
  const content = readonlyFile.value ? {} : { content: draft.content }
  const current = item.value
  try {
    const body = current ? { ...meta, ...content, baseVersion: current.version }
      : original.value ? { ...meta, attachment: original.value }
      : { ...meta, ...content, kind: source.value ? 'result' : 'note', source: source.value ?? undefined }
    const data = await api<LibraryItemDetail>(current ? path(current.id) : original.value ? '/library/imports' : '/library/items', {
      method: current ? 'PUT' : 'POST', body,
    })
    resetView()
    item.value = data
    trash.value = false
    query.value = ''
    await list()
  } catch (cause) {
    error.value = cause instanceof ApiError && cause.status === 409 ? '其他设备已更新这份资料。你的编辑还在，可先复制内容，再取消编辑并重新打开。' : errorText(cause)
  } finally { busy.value = false }
}
async function action(operation: 'trash' | 'restore' | 'reference' | 'versions') {
  const current = item.value, epoch = viewEpoch, workspaceId = props.workspace?.id ?? null, session = props.sessionId
  if (!current || locked.value || loading.value || !items.value.some(row => row.id === current.id) || operation === 'reference' && (!props.canAttach || current.status !== 'available')) return
  const url = path(current.id) + '/' + operation
  busy.value = true
  error.value = ''
  try {
    if (operation === 'versions') {
      const rows = await api<LibraryItemVersion[]>(url)
      if (epoch !== viewEpoch || current.id !== item.value?.id) return
      versions.value = rows
      historyOpen.value = true
    } else if (operation === 'reference') {
      const ref = await api<LibraryReference>(url)
      if (epoch !== viewEpoch || session !== props.sessionId || workspaceId !== (props.workspace?.id ?? null) || !props.online || !props.canAttach) return
      if (ref.content !== current.contentText) throw new Error('资料已更新，请重新打开并核对后引用。')
      const title = ref.name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').slice(0, 190)
      emit('reference', { ...ref, name: /\.(md|txt)$/i.test(title) ? title : title + '.md', workspaceId })
    } else {
      await api(url, { method: 'POST', body: {} })
      if (epoch !== viewEpoch) return
      resetView()
      await list()
    }
  } catch (cause) { if (epoch === viewEpoch) error.value = errorText(cause) }
  finally { busy.value = false }
}
function close() {
  if (busy.value) return
  if (editing.value) { discard.value = true; return }
  emit('close')
}
function escape(event: KeyboardEvent) {
  if (event.key === 'Escape') { event.stopImmediatePropagation(); close() }
}
function warn(event: BeforeUnloadEvent) { if (editing.value) { event.preventDefault(); event.returnValue = '' } }
watch(query, () => {
  clearTimeout(timer)
  listEpoch++
  resetView()
  items.value = []; more.value = false; loading.value = props.online
  timer = setTimeout(() => void list(), 200)
}, { flush: 'sync' })
watch(() => props.online, () => void list())
watch(() => props.workspace?.id, () => { if (picking.value) resetView() })
onMounted(() => {
  void list()
  window.addEventListener('keydown', escape, true)
  window.addEventListener('beforeunload', warn)
})
onBeforeUnmount(() => {
  listEpoch++; viewEpoch++; clearTimeout(timer)
  window.removeEventListener('keydown', escape, true)
  window.removeEventListener('beforeunload', warn)
})
</script>

<template>
  <div class="modal-scrim" @click.self="close">
    <section class="modal library-panel" role="dialog" aria-modal="true" aria-labelledby="library-title">
      <header class="modal-header">
        <h2 id="library-title"><Library :size="18" />个人资料库</h2>
        <div class="lib-tools">
          <input ref="picker" hidden type="file" :accept="ATTACHMENT_ACCEPT" @change="importFile" />
          <button v-if="workspace" class="button compact" :disabled="locked || editing" @click="pickResult">收录成果</button>
          <button class="button compact" :disabled="locked || editing" @click="picker?.click()"><Upload :size="14" />导入文件</button>
          <button class="button primary compact" :disabled="locked || editing" @click="edit()"><Plus :size="14" />新建笔记</button>
          <button class="icon-button" aria-label="关闭资料库" @click="close"><X :size="16" /></button>
        </div>
      </header>
      <p v-if="!online" class="panel-error" role="status">主机已离线。重连后再保存或引用资料。</p>
      <p v-if="error" class="panel-error" role="alert">{{ error }}</p>
      <div class="lib-grid" :class="{ focused: item || editing || picking }">
        <aside>
          <label class="lib-search"><Search :size="15" /><input v-model="query" type="search" aria-label="搜索资料" placeholder="搜索标题、正文、分类或标签" :disabled="editing" maxlength="160" /></label>
          <nav>
            <button :aria-pressed="!trash" :disabled="busy || editing" @click="filter(false)">全部</button>
            <button :aria-pressed="trash" :disabled="busy || editing" @click="filter(true)">回收站</button>
          </nav>
          <div class="lib-list">
            <button v-for="row in items" :key="row.id" class="library-row" :aria-pressed="row.id === item?.id" :disabled="editing || locked" @click="select(row)">
              <span><strong>{{ row.title }}</strong><small>{{ formatDate(row.updatedAt) }}</small></span>
              <small>{{ labels[row.kind] }} · {{ row.category || '未分类' }}</small>
              <span v-if="row.excerpt" class="excerpt">{{ row.excerpt }}</span>
            </button>
            <p v-if="!items.length">{{ loading ? '正在读取…' : query ? '没有匹配的资料' : trash ? '回收站为空' : '还没有资料' }}</p>
            <button v-if="more" class="text-button" :disabled="loading || locked" @click="list(true)">加载更多</button>
          </div>
        </aside>
        <section class="lib-detail">
          <button v-if="!editing && (item || picking)" class="lib-back text-button" :disabled="busy" @click="resetView"><ArrowLeft :size="14" />返回列表</button>
          <form v-if="editing" @submit.prevent="save"><fieldset :disabled="busy">
            <h3>{{ item ? '编辑资料' : original ? '导入文件' : source ? '收录成果' : '新建笔记' }}</h3>
            <p v-if="original">保留原文件 {{ original.name }}。文本最多 64 KiB，图片及办公文件最多 384 KiB。</p>
            <label>标题<input v-model="draft.title" aria-label="资料标题" required maxlength="200" /></label>
            <div class="lib-fields">
              <label>分类<input v-model="draft.category" aria-label="资料分类" placeholder="例如 项目资料" maxlength="64" /></label>
              <label>标签<input v-model="draft.tags" aria-label="资料标签" placeholder="用逗号分隔" maxlength="400" /></label>
            </div>
            <label v-if="!readonlyFile">正文<textarea v-model="draft.content" aria-label="笔记正文" rows="10" required placeholder="记下值得保留的内容…" /></label>
            <div v-if="discard" class="lib-tools" role="alert">放弃这次编辑吗？<button type="button" class="button compact" @click="discard = false">继续编辑</button><button type="button" class="button compact" @click="resetView">放弃编辑</button></div>
            <footer v-else class="lib-tools">
              <button type="button" class="button compact" :disabled="busy" @click="discard = true">取消</button>
              <button class="button primary compact" :disabled="locked || !draft.title.trim() || (!readonlyFile && !draft.content.trim())">保存资料</button>
            </footer>
          </fieldset></form>
          <template v-else-if="picking">
            <h3>从「{{ workspace?.name }}」收录成果</h3>
            <p>选择一个已保存的版本，核对文本后保存到个人资料库。最多 64 KiB。</p>
            <button v-for="asset in assets" :key="asset.id" class="library-row" :disabled="locked" @click="importResult(asset)">{{ asset.name }} · {{ asset.version ? 'v' + asset.version : '会话导出' }} · {{ formatBytes(asset.sizeBytes) }}</button>
            <p v-if="!assets.length">这个工作区还没有可收录的成果。</p>
          </template>
          <template v-else-if="item">
            <div class="lib-meta">{{ labels[item.kind] }} · {{ item.category || '未分类' }} · {{ formatBytes(item.sizeBytes) }} · v{{ item.version }}</div>
            <h3>{{ item.title }}</h3>
            <div v-if="item.tags.length" class="lib-tags"><span v-for="tag in item.tags" :key="tag">{{ tag }}</span></div>
            <p v-if="item.source.label || item.filename">来源 · {{ item.source.label || item.filename }}
              <button v-if="item.source.sessionId" class="text-button" :disabled="locked" @click="emit('source', item.source.sessionId)">打开来源会话</button>
            </p>
            <div class="lib-tools">
              <template v-if="item.status === 'available'">
                <button class="button primary compact" :disabled="locked || !item.contentText || !canAttach" @click="action('reference')"><BookOpen :size="14" />引用到当前对话</button>
                <button class="button compact" :disabled="locked" @click="edit(item)">编辑资料</button>
                <a v-if="online" class="button compact" :href="'/api' + path(item.id) + '/download'" download><Download :size="14" />{{ item.kind === 'file' ? '下载原件' : '下载' }}</a>
                <button class="icon-button" :disabled="locked" aria-label="移入回收站" @click="action('trash')"><Trash2 :size="15" /></button>
              </template>
              <button v-else class="button compact" :disabled="locked" @click="action('restore')">恢复资料</button>
            </div>
            <p v-if="item.status === 'available' && item.contentText">引用会把这份文本加入「{{ workspace?.name || '通用工作区' }}」的输入框，发送前可移除。</p>
            <pre v-if="item.contentText" class="lib-content">{{ item.contentText }}</pre>
            <p v-else>此文件没有可引用的文本。</p>
            <DesktopHandoff v-if="item.contentText && item.status === 'available'" :key="item.id" :title="item.title" :text="item.contentText" />
            <button v-if="item.version > 1 && !historyOpen" class="text-button" :disabled="locked" @click="action('versions')">查看历史版本</button>
            <details v-for="row in versions" :key="row.version"><summary>v{{ row.version }} · {{ row.title }} · {{ formatDate(row.createdAt) }}</summary><pre class="lib-content">{{ row.contentText }}</pre></details>
          </template>
          <div v-else class="lib-empty"><NotebookPen :size="30" /><h3>把常用资料放在一起</h3><p>保存笔记、导入文件，或从当前工作区收录一份成果。配对设备可以查看，内容仅在你选择引用后加入对话。</p></div>
        </section>
      </div>
    </section>
  </div>
</template>

<style scoped>
.library-panel { max-width: 960px; height: min(740px, 88dvh); font-size: 13px; }
.library-panel h2, .lib-tools, .lib-fields, .lib-tags, .lib-search, nav, .library-row > span { display:flex; align-items:center; gap:8px }
.lib-tools,.lib-tags { flex-wrap:wrap }
.lib-grid { flex:1; display:grid; min-height:0; grid-template-columns:minmax(230px,32%) minmax(0,1fr); }
aside { background:#fafafc; border-right:1px solid var(--line); display:flex; flex-direction:column; min-height:0; padding:15px 12px 8px; gap:10px }
.library-panel label { margin:0; font-size:12px; color:var(--ink-secondary) }
.library-panel label.lib-search { flex-direction:row; min-width:0; border:1px solid var(--line); background:white; border-radius:9px; padding:0 10px; color:var(--muted) }
.lib-search:focus-within { border-color:#807acc }
.library-panel .lib-search input { flex:1; min-width:0; width:0; border:0; padding-inline:0; box-shadow:none }
nav button,.lib-tags span { color:#635f7b; padding:5px 9px; border-radius:6px; font-size:12px }
nav button[aria-pressed=true],.lib-tags span { color:#5753bb; background:#eeedff }
.lib-list,.lib-detail { overflow-y:auto; min-height:0; overflow-wrap:anywhere }
.library-row { display:grid; gap:5px; padding:12px; border-radius:9px; width:100%; text-align:left; grid-template-columns:minmax(0,1fr) }
.library-row > span { justify-content:space-between }
.library-row strong,.excerpt { white-space:nowrap; text-overflow:ellipsis; overflow:hidden }
.library-row small,.excerpt,p,.lib-meta { font-size:12px; color:var(--muted); line-height:1.65 }
.library-row small { flex-shrink:0 }
.library-row:hover { background:#f4f4f8 }
.library-row[aria-pressed=true] { background:#edecfb }
.lib-detail { padding:26px; display:flex; flex-direction:column; align-items:stretch; gap:15px }
.lib-detail > * { flex-shrink:0 }
.lib-detail h3 { font-size:20px; letter-spacing:-.3px }
.lib-detail fieldset { min-width:0; border:none; padding:0; margin:0; display:grid; gap:16px }
.lib-fields label { flex:1; min-width:0 }
.lib-detail label { display:grid; gap:6px }
.lib-detail footer { justify-content:flex-end }
.lib-content { color:var(--ink-secondary); font-size:14px; line-height:1.85; font-family:inherit; white-space:pre-wrap; overflow-wrap:anywhere; border-top:1px solid var(--line); padding-block:16px }
.lib-empty { max-width:315px; margin:auto; text-align:center; color:#6d66c7 }
.lib-empty h3 { color:var(--ink-secondary); font-size:16px; margin:14px 0 8px }
.lib-back { display:none }
summary { cursor:pointer }
@media(max-width:690px) {
  .library-panel { height:94dvh }
  .modal-header { padding:12px; flex-wrap:wrap; gap:10px }
  .modal-header .icon-button { position:absolute; top:6px; right:9px }
  .modal-header { position:relative }
  .modal-header h2 { width:100%; padding-right:36px }
  .lib-grid { display:flex; flex-direction:column }
  .lib-grid aside { flex:1; border:0 }
  .lib-grid.focused aside,.lib-grid:not(.focused) .lib-detail { display:none }
  .lib-detail { padding:15px; gap:12px }
  .lib-back { display:flex; align-items:center; gap:6px; align-self:flex-start }
  .lib-tools { gap:6px }
  .lib-tools .button { min-height:34px }
}
</style>
