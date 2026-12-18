<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { ArrowUpRight, BookOpen, Download, FileText, History, Printer, RotateCcw, Save } from 'lucide-vue-next'
import type { Asset, Message } from '../../shared/types'
import type { DocumentSnapshot, DocumentVersion } from '../../shared/documents'
import { api, ApiError, errorText } from '../api'
import { assetReference, documentDrafts, officeExportName, officeExportTitle, savedDocumentDraft, type EditableDocumentDraft } from '../documents'
import DesktopHandoff from './DesktopHandoff.vue'

const props = defineProps<{ workspaceId: string; sessionId: string | null; sourceMessage?: Pick<Message, 'id' | 'sessionId' | 'content'> & { title?: string } | null; assetId?: string | null; draftId?: string | null; revision?: number }>()
const emit = defineEmits<{ saved: [asset: Asset]; reference: [reference: { assetId?: string; assetVersion?: number | string; name: string; content: string; workspaceId: string }]; 'open-source': [sessionId: string, messageId: string | null]; 'dirty-change': [sessionId: string, dirty: boolean]; error: [message: string] }>()
const store = documentDrafts()
function blank(): EditableDocumentDraft { return { title: '未命名文稿', content: '', baselineTitle: '未命名文稿', baselineContent: '', snapshot: null, versions: [], baseVersion: 0, conflict: false, pending: null } }
const draft = ref<EditableDocumentDraft>(blank()), historical = ref<DocumentSnapshot | null>(null)
const loading = ref(false), saving = ref(false), error = ref(''), notice = ref('')
const exporting = ref(false), officeFormat = ref<'docx' | 'xlsx' | 'pptx'>('docx')
const printing = ref(false)
let identity = '', scope = { workspaceId: '', sessionId: null as string | null }, epoch = 0, disposed = false, historyEpoch = 0
const dirty = computed(() => draft.value.title !== draft.value.baselineTitle || draft.value.content !== draft.value.baselineContent)
const visibleAsset = computed(() => historical.value?.asset ?? draft.value.snapshot?.asset ?? null)
const visibleProvenance = computed(() => historical.value?.provenance ?? draft.value.snapshot?.provenance ?? null)
const visibleTitle = computed(() => historical.value ? historical.value.asset.name.replace(/\.md$/i, '') : draft.value.title)
const visibleContent = computed(() => historical.value?.content ?? draft.value.content)
const bodyBytes = computed(() => new TextEncoder().encode(visibleContent.value).length)
const canEdit = computed(() => !!props.sessionId && !loading.value && !saving.value && !draft.value.pending && !historical.value)
const source = computed(() => visibleAsset.value ? { sessionId: visibleAsset.value.sessionId, messageId: visibleAsset.value.sourceMessageId ?? null } : props.sourceMessage ? { sessionId: props.sourceMessage.sessionId, messageId: props.sourceMessage.id } : null)
const canSave = computed(() => canEdit.value && !draft.value.conflict && dirty.value && !!draft.value.title.trim() && !!draft.value.content.trim())
function targetKey(docId?: string) { return store.key(props.workspaceId, props.sessionId, docId ? `doc:${docId}` : props.assetId ? `asset:${props.assetId}` : props.sourceMessage?.id ? `source:${props.sourceMessage.id}` : props.draftId ?? 'new') }
function notifyDirty() { if (scope.sessionId) emit('dirty-change', scope.sessionId, store.dirty(scope.workspaceId, scope.sessionId)) }
function stash() { if (identity) { store.set(identity, draft.value); notifyDirty() } }
function restoreDraft(value: EditableDocumentDraft) { draft.value = value; historical.value = null; stash() }
async function loadTarget() {
  const version = ++epoch; historyEpoch++; loading.value = true; error.value = ''; notice.value = ''; historical.value = null
  saving.value = false
  scope = { workspaceId: props.workspaceId, sessionId: props.sessionId }; identity = targetKey()
  const local = store.get(identity)
  try {
    if (!props.assetId) {
      if (local) restoreDraft(local)
      else {
        const sourceMessage = props.sourceMessage
        const value = blank()
        if (sourceMessage) { value.title = sourceMessage.title || '未命名文稿'; value.content = sourceMessage.content; value.baselineTitle = ''; value.baselineContent = ''; value.sourceOriginal = { title: value.title, content: value.content } }
        restoreDraft(value)
      }
      return
    }
    const selected = await api<DocumentSnapshot>(`/assets/${encodeURIComponent(props.assetId)}/document`)
    if (version !== epoch || disposed) return
    const documentKey = targetKey(selected.document.id), cached = store.get(documentKey) ?? local
    identity = documentKey
    const head = selected.asset.id === selected.document.currentAssetId ? selected : await api<DocumentSnapshot>(`/documents/${encodeURIComponent(selected.document.id)}`)
    if (version !== epoch || disposed) return
    if (cached && (cached.pending || cached.title !== cached.baselineTitle || cached.content !== cached.baselineContent)) restoreDraft(cached)
    else restoreDraft(savedDocumentDraft(head))
    if (selected.asset.id !== head.asset.id) historical.value = selected
    const versions = await api<DocumentVersion[]>(`/documents/${encodeURIComponent(selected.document.id)}/versions`)
    if (version === epoch && !disposed) { draft.value.versions = versions; stash() }
  } catch (cause) { if (version === epoch && !disposed) { if (local) restoreDraft(local); error.value = errorText(cause) } }
  finally { if (version === epoch && !disposed) loading.value = false }
}
async function selectVersion(id: string) {
  if (!draft.value.snapshot) return
  const version = ++historyEpoch, targetEpoch = epoch
  if (id === 'draft') { historical.value = null; notice.value = ''; return }
  error.value = ''
  try {
    const selected = await api<DocumentSnapshot>(`/assets/${encodeURIComponent(id)}/document`)
    if (version !== historyEpoch || targetEpoch !== epoch || disposed) return
    historical.value = selected
    notice.value = `正在查看已保存的 v${selected.asset.version}；编辑草稿保留在本机会话中。`
  } catch (cause) { if (version === historyEpoch && targetEpoch === epoch && !disposed) error.value = errorText(cause) }
}
function requestId() { return globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}` }
async function exportOffice() {
  if (!visibleContent.value.trim() || exporting.value) return
  exporting.value = true; error.value = ''
  try {
    const response = await fetch('/api/office/export', { method: 'POST', credentials: 'same-origin', cache: 'no-store', headers: { Accept: 'application/octet-stream, application/json', 'Content-Type': 'application/json' }, body: JSON.stringify({ title: officeExportTitle(visibleTitle.value), content: visibleContent.value, format: officeFormat.value }) })
    if (!response.ok) { const failure = await response.json().catch(() => null) as { error?: string } | null; throw new ApiError(failure?.error ?? `导出失败（${response.status}）`, response.status) }
    const blob = await response.blob(), url = URL.createObjectURL(blob), anchor = document.createElement('a')
    anchor.href = url
    const disposition = response.headers.get('content-disposition') ?? '', encoded = /filename\*=UTF-8''([^;]+)/i.exec(disposition)?.[1], plain = /filename="([^"]+)"/i.exec(disposition)?.[1]
    let filename = officeExportName(visibleTitle.value, officeFormat.value)
    try { if (encoded) filename = decodeURIComponent(encoded); else if (plain) filename = plain } catch { /* use a safe local filename if the response header is malformed */ }
    anchor.download = filename.split(/[\\/]/).at(-1)!.replace(/[\x00-\x1f\x7f]/g, '') || officeExportName(visibleTitle.value, officeFormat.value)
    document.body.append(anchor); anchor.click(); anchor.remove(); window.setTimeout(() => URL.revokeObjectURL(url), 1000)
  } catch (cause) { error.value = errorText(cause); emit('error', error.value) }
  finally { exporting.value = false }
}
async function printDocument() {
  if (!visibleContent.value.trim()) return
  if (window.omnis?.saveDocumentPdf) {
    printing.value = true
    try {
      if (await window.omnis.saveDocumentPdf(visibleTitle.value, visibleContent.value)) notice.value = 'PDF 已保存。'
    } catch (cause) { error.value = errorText(cause); emit('error', error.value) }
    finally { printing.value = false }
    return
  }
  const printWindow = window.open('', '_blank')
  if (!printWindow) { error.value = '浏览器拦截了打印窗口，请允许此本地页面打开弹窗后重试。'; emit('error', error.value); return }
  printWindow.opener = null
  const printDocument = printWindow.document
  printDocument.documentElement.lang = 'zh-CN'
  const style = printDocument.createElement('style')
  style.textContent = 'body{font:12pt/1.65 Arial,"Microsoft YaHei",sans-serif;margin:22mm;color:#182033}h1{font-size:20pt;margin:0 0 18pt}pre{white-space:pre-wrap;overflow-wrap:anywhere;font:10.5pt/1.65 ui-monospace,Consolas,monospace} @page{margin:18mm}'
  const heading = printDocument.createElement('h1'); heading.textContent = visibleTitle.value
  const body = printDocument.createElement('pre'); body.textContent = visibleContent.value
  printDocument.head.replaceChildren(style); printDocument.body.replaceChildren(heading, body)
  printDocument.title = visibleTitle.value
  printWindow.addEventListener('afterprint', () => printWindow.close(), { once: true })
  printing.value = true
  window.setTimeout(() => { if (printWindow.closed) { printing.value = false; return }; printWindow.focus(); printWindow.print(); printing.value = false }, 80)
}
async function save(asNew = false) {
  if (!canEdit.value || draft.value.pending || (!asNew && draft.value.conflict)) return
  if (!draft.value.title.trim() || !draft.value.content.trim()) { error.value = '标题和正文不能为空。'; return }
  if (new TextEncoder().encode(draft.value.content).length > 512 * 1024) { error.value = '文稿超过 512 KiB 限制。'; return }
  const create = !draft.value.snapshot || asNew
  const body: Record<string, unknown> = { sessionId: props.sessionId, requestId: requestId(), title: draft.value.title.trim(), content: draft.value.content }
  if (create) {
    body.workspaceId = props.workspaceId
    const provenance = draft.value.snapshot?.asset.sourceMessageId ? { sessionId: draft.value.snapshot.asset.sessionId, sourceMessageId: draft.value.snapshot.asset.sourceMessageId } : props.sourceMessage ? { sessionId: props.sourceMessage.sessionId, sourceMessageId: props.sourceMessage.id } : null
    if (provenance) { body.sessionId = provenance.sessionId; body.sourceMessageId = provenance.sourceMessageId }
  } else body.baseVersion = draft.value.baseVersion
  const original = draft.value.sourceOriginal
  const preserving = create && !asNew && props.sourceMessage && original && draft.value.title === original.title && draft.value.content === original.content
  draft.value.pending = preserving
    ? { method: 'POST', path: '/documents/from-message', body: { messageId: props.sourceMessage!.id } }
    : { method: create ? 'POST' : 'PUT', path: create ? '/documents' : `/documents/${encodeURIComponent(draft.value.snapshot!.document.id)}`, body }
  stash(); await sendPending()
}
async function sendPending() {
  const target = draft.value, pending = target.pending, targetKey = identity, targetScope = { ...scope }, version = epoch, previousSnapshot = target.snapshot
  if (!pending || saving.value) return
  saving.value = true; error.value = ''; notice.value = ''
  try {
    const saved = await api<DocumentSnapshot>(pending.path, { method: pending.method, body: pending.body })
    target.pending = null; target.snapshot = saved; target.title = saved.document.title; target.content = saved.content
    target.baselineTitle = target.title; target.baselineContent = target.content; target.baseVersion = saved.document.currentVersion; target.conflict = false
    const savedKey = store.key(targetScope.workspaceId, targetScope.sessionId, `doc:${saved.document.id}`)
    if (previousSnapshot && previousSnapshot.document.id !== saved.document.id) store.set(targetKey, savedDocumentDraft(previousSnapshot))
    else store.link(targetKey, savedKey)
    store.set(savedKey, target)
    if (disposed || version !== epoch) return
    identity = savedKey; historical.value = null; notice.value = `已保存 v${saved.asset.version} · ${new Date(saved.asset.createdAt).toLocaleString()}`
    notifyDirty(); emit('saved', saved.asset)
    try { const versions = await api<DocumentVersion[]>(`/documents/${encodeURIComponent(saved.document.id)}/versions`); if (!disposed && version === epoch) { target.versions = versions; stash() } } catch { /* a confirmed save remains saved if history refresh is unavailable */ }
  } catch (cause) {
    if (cause instanceof ApiError && cause.status >= 400 && cause.status < 500) { target.pending = null; if (cause.status === 409) target.conflict = true }
    store.set(targetKey, target)
    if (disposed || version !== epoch) return
    error.value = target.conflict ? `${errorText(cause)} 草稿仍保留，可以查看最新版本或另存为新文稿。` : errorText(cause)
    notifyDirty()
  } finally { if (!disposed && version === epoch) saving.value = false }
}
async function viewLatest() {
  if (!draft.value.snapshot) return
  const version = ++historyEpoch, targetEpoch = epoch
  try { const latest = await api<DocumentSnapshot>(`/documents/${encodeURIComponent(draft.value.snapshot.document.id)}`); if (version === historyEpoch && targetEpoch === epoch && !disposed) { historical.value = latest; notice.value = '正在查看最新保存的版本；你的草稿保留在「当前草稿」中。' } }
  catch (cause) { if (version === historyEpoch && targetEpoch === epoch && !disposed) error.value = errorText(cause) }
}
async function restoreSelected() {
  const selected = historical.value
  if (!selected || !draft.value.snapshot || !props.sessionId || draft.value.pending || saving.value) return
  if (dirty.value) { error.value = '先保存当前草稿或另存副本，再恢复历史版本。'; return }
  draft.value.pending = { method: 'POST', path: `/documents/${encodeURIComponent(selected.document.id)}/restore`, body: { sessionId: props.sessionId, baseVersion: draft.value.baseVersion, versionId: selected.asset.id, requestId: requestId() } }
  stash(); await sendPending()
}
async function reference() {
  const asset = visibleAsset.value
  if (!asset) return
  const version = epoch, content = visibleContent.value
  try {
    const saved = await api<DocumentSnapshot>(`/assets/${encodeURIComponent(asset.id)}/document`)
    if (version !== epoch || disposed) return
    const snapshot = assetReference(asset, content)
    if (content === saved.content) emit('reference', snapshot)
    else emit('reference', { name: asset.name.replace(/[.]md$/i, '').slice(0, 190) + '（草稿）.md', content, workspaceId: asset.workspaceId })
  } catch (cause) { if (version === epoch && !disposed) error.value = errorText(cause) }
}
watch(() => [props.workspaceId, props.sessionId, props.sourceMessage?.id, props.assetId, props.draftId], () => { stash(); void loadTarget() }, { immediate: true })
watch(() => [draft.value.title, draft.value.content], stash)
watch(() => props.revision, () => { if (!dirty.value && !draft.value.pending && !saving.value) void loadTarget() })
onBeforeUnmount(() => { stash(); disposed = true; epoch++; historyEpoch++ })
</script>

<template>
  <div class="panel-content documents-panel">
    <p v-if="error" class="panel-error" role="alert">{{ error }}<button v-if="draft.pending" class="text-button" :disabled="saving" @click="sendPending">重试同一次保存</button><button v-else class="text-button" @click="error = ''">关闭提示</button></p>
    <p v-if="notice" class="panel-notice" role="status">{{ notice }}</p>
    <p v-if="draft.pending && !saving" class="panel-notice">保存结果尚未确认，重试会继续使用原正文和请求标识。</p>
    <div class="document-toolbar"><span>{{ historical ? `已保存 v${historical.asset.version}` : draft.snapshot ? `当前草稿 · 基于 v${draft.baseVersion}` : '新文稿' }}<small v-if="dirty"> · 未保存</small></span><button class="icon-button" :disabled="!visibleAsset" aria-label="引用可见文稿" @click="reference"><BookOpen :size="15" /></button><a v-if="visibleAsset" class="icon-button" :href="`/api/assets/${encodeURIComponent(visibleAsset.id)}/download`" :download="visibleAsset.name" aria-label="下载已保存版本"><Download :size="15" /></a><button v-if="source" class="text-button" @click="emit('open-source', source.sessionId, source.messageId)"><ArrowUpRight :size="13" />来源</button></div>
    <div v-if="draft.snapshot" class="document-version-bar"><History :size="14" /><label for="document-version-select">版本</label><select id="document-version-select" :value="historical?.asset.id ?? 'draft'" :disabled="saving || !!draft.pending" @change="selectVersion(($event.target as HTMLSelectElement).value)"><option value="draft">当前草稿</option><option v-for="version in draft.versions" :key="version.id" :value="version.id" :disabled="version.status === 'trashed'">v{{ version.version }} · {{ new Date(version.createdAt).toLocaleString() }}{{ version.status === 'trashed' ? ' · 回收站' : '' }}</option></select><button v-if="historical" class="text-button" :disabled="saving || !!draft.pending" @click="restoreSelected"><RotateCcw :size="13" />恢复为新版本</button></div>
    <div class="document-output-bar" role="group" aria-label="导出文稿和打印">
      <select v-model="officeFormat" aria-label="Office 导出格式"><option value="docx">Word（DOCX）</option><option value="xlsx">Excel（XLSX）</option><option value="pptx">PowerPoint（PPTX）</option></select>
      <button class="button compact document-output-action" :disabled="exporting || !visibleContent.trim()" :aria-busy="exporting" :aria-label="exporting ? '正在生成 Office 文稿' : '导出所选 Office 格式'" title="导出所选 Office 格式" @click="exportOffice"><Download :size="14" /><span>{{ exporting ? '生成中…' : '导出' }}</span></button>
      <button class="button compact document-output-action" :disabled="printing || !visibleContent.trim()" :aria-busy="printing" :aria-label="printing ? '正在准备打印或 PDF' : '打印文稿或保存为 PDF'" title="打印文稿或保存为 PDF" @click="printDocument"><Printer :size="14" /><span>{{ printing ? '准备中…' : '打印 / PDF' }}</span></button>
    </div>
    <DesktopHandoff :title="visibleTitle" :text="visibleContent" />
    <div v-if="loading" class="loading-line" role="status">正在载入文稿…</div>
    <template v-else>
      <template v-if="historical"><label class="document-title-label">已保存标题<input :value="visibleTitle" readonly /></label><label class="document-body-label">已保存 Markdown<textarea :value="visibleContent" readonly /></label><button class="text-button document-return" @click="historical = null">返回当前草稿</button></template>
      <template v-else><label class="document-title-label">标题<input v-model="draft.title" :disabled="!canEdit" maxlength="200" placeholder="文稿标题" /></label><label class="document-body-label">Markdown 正文<textarea v-model="draft.content" :disabled="!canEdit" spellcheck="true" placeholder="从已完成的助手回复开始，或直接写作…" /></label></template>
      <div class="document-footer"><span>{{ bodyBytes.toLocaleString() }} / 524,288 字节</span><div class="row"><button v-if="draft.conflict" class="text-button" :disabled="saving || !!draft.pending" @click="viewLatest">查看最新版本</button><button v-if="dirty && draft.snapshot && !historical" class="button compact" :disabled="!canEdit" @click="save(true)"><FileText :size="14" />另存副本</button><button class="button compact primary" :disabled="!canSave" @click="save()"><Save :size="14" />{{ saving ? '保存中…' : draft.snapshot ? '保存新版本' : '保存为成果' }}</button></div></div>
      <p class="document-provenance"><template v-if="visibleAsset"><span v-if="visibleAsset.sessionId !== sessionId" class="document-cross-session">跨会话成果 · </span>来源：<button class="source-link" @click="emit('open-source', visibleAsset.sessionId, visibleAsset.sourceMessageId ?? null)">{{ visibleProvenance?.sessionTitle || '来源会话' }}</button>{{ visibleProvenance?.sessionArchived ? '（已归档）' : '' }} · {{ visibleAsset.sourceMessageId ? '原助手消息' : '手动创建' }} · {{ new Date(visibleAsset.createdAt).toLocaleString() }}</template><template v-else>保存后成为当前工作区可检索、可引用的成果。</template></p>
    </template>
  </div>
</template>

<style scoped>
.document-toolbar,.document-version-bar,.document-footer { display:flex; align-items:center; gap:8px; }
.document-toolbar { position:sticky; top:0; z-index:1; padding:8px 10px; border-bottom:1px solid var(--line); background:var(--surface,#fff); }
.document-toolbar > span { flex:1; font-size:12px; font-weight:600; }
.document-toolbar small { color:var(--warning,#9a5c0a); font-weight:500; }
.document-version-bar { padding:8px 10px; color:var(--muted); font-size:11px; }
.document-version-bar select { flex:1; min-width:0; height:29px; border:1px solid var(--line); border-radius:6px; padding:0 6px; background:#fff; }
.document-output-bar { display:flex; align-items:center; gap:6px; min-width:0; padding:7px 10px; border-bottom:1px solid var(--line); }
.document-output-bar select { flex:1; width:1px; min-width:0; height:29px; border:1px solid var(--line); border-radius:6px; padding:0 6px; background:#fff; color:var(--ink); font-size:12px; text-overflow:ellipsis; }
.document-output-bar .document-output-action { flex:none; gap:4px; padding:4px 7px; font-size:12px; }
.document-output-action svg { display:block; flex:none; }
.document-provenance { padding:0 10px; color:var(--muted); font-size:11px; line-height:1.5; }
.document-title-label,.document-body-label { display:flex; flex-direction:column; gap:5px; padding:9px 10px 0; font-size:11px; font-weight:600; color:var(--muted); }
.document-title-label input,.document-body-label textarea { width:100%; border:1px solid var(--line); border-radius:8px; padding:10px 12px; color:var(--ink); background:#fff; outline:none; }
.document-title-label input:focus,.document-body-label textarea:focus { border-color:#8885db; box-shadow:0 0 0 3px #7774de16; }
.document-title-label input { font-size:14px; font-weight:600; }
.document-body-label { flex:1; min-height:240px; }
.document-body-label textarea { flex:1; min-height:200px; resize:vertical; font:13px/1.7 ui-monospace,Consolas,monospace; }
.document-footer { justify-content:space-between; padding:8px 10px; border-top:1px solid var(--line); font-size:10px; color:var(--muted); }
.document-footer .row { gap:5px; flex-wrap:wrap; justify-content:flex-end; }
.document-return { align-self:flex-start; margin:5px 10px; }
.documents-panel { display:flex; min-height:0; flex-direction:column; }
@media (max-width:350px) {
  .document-output-bar { gap:4px; padding:6px 8px; }
  .document-output-bar .document-output-action { gap:3px; padding:4px 6px; }
}
</style>
