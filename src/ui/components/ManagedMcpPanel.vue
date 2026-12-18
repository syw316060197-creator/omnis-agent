<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue'
import { Check, Pencil, Plus, RefreshCw, ShieldAlert, Trash2, X } from 'lucide-vue-next'
import type { ManagedMcpEntry } from '../../shared/managed-mcp'
import { api, errorText } from '../api'

const emit = defineEmits<{ changed: [] }>()
const entries = ref<ManagedMcpEntry[]>([])
const loading = ref(false), busy = ref(false), error = ref(''), notice = ref('')
const editingId = ref<string | null>(null), pendingEnable = ref<ManagedMcpEntry | null>(null), removingId = ref<string | null>(null)
const draft = reactive({ name: '', command: '', argsText: '[]' })

function resetDraft() { editingId.value = null; draft.name = ''; draft.command = ''; draft.argsText = '[]' }
function parseArgs(): string[] {
  let value: unknown
  try { value = JSON.parse(draft.argsText) } catch { throw new Error('参数必须是 JSON 字符串数组，例如 ["--readonly"]。') }
  if (!Array.isArray(value) || value.some(argument => typeof argument !== 'string')) throw new Error('参数必须是 JSON 字符串数组，例如 ["--readonly"]。')
  return value
}
async function refresh() {
  loading.value = true; error.value = ''
  try { entries.value = await api<ManagedMcpEntry[]>('/managed-mcp') }
  catch (cause) { error.value = errorText(cause) }
  finally { loading.value = false }
}
async function refreshAfterChange() {
  emit('changed')
  await refresh()
}
function edit(entry: ManagedMcpEntry) {
  pendingEnable.value = null; removingId.value = null; editingId.value = entry.id
  draft.name = entry.name; draft.command = entry.command; draft.argsText = JSON.stringify(entry.args, null, 2)
}
async function save() {
  if (busy.value) return
  error.value = ''; notice.value = ''
  let args: string[]
  try { args = parseArgs() } catch (cause) { error.value = errorText(cause); return }
  const current = entries.value.find(entry => entry.id === editingId.value)
  const body: Record<string, unknown> = current
    ? { ...(draft.name !== current.name ? { name: draft.name } : {}), ...(draft.command !== current.command ? { command: draft.command } : {}), ...(JSON.stringify(args) !== JSON.stringify(current.args) ? { args } : {}) }
    : { name: draft.name, command: draft.command, args }
  if (current && !Object.keys(body).length) { notice.value = '没有待保存的修改。'; return }
  busy.value = true
  try {
    if (current) await api<ManagedMcpEntry>(`/managed-mcp/${encodeURIComponent(current.id)}`, { method: 'PATCH', body })
    else await api<ManagedMcpEntry>('/managed-mcp', { method: 'POST', body })
    resetDraft(); notice.value = current ? '配置已保存；此版本需要重新确认后才能启用。' : '已注册并保持停用。'; await refreshAfterChange()
  } catch (cause) { error.value = errorText(cause) }
  finally { busy.value = false }
}
async function confirmEnable() {
  const entry = pendingEnable.value
  if (!entry || busy.value) return
  busy.value = true; error.value = ''; notice.value = ''
  try { await api<ManagedMcpEntry>(`/managed-mcp/${encodeURIComponent(entry.id)}`, { method: 'PATCH', body: { enabled: true, confirmVersion: entry.version } }); pendingEnable.value = null; notice.value = `已启用配置版本 v${entry.version}。`; await refreshAfterChange() }
  catch (cause) { error.value = errorText(cause) }
  finally { busy.value = false }
}
async function disable(entry: ManagedMcpEntry) {
  if (busy.value) return
  busy.value = true; error.value = ''; notice.value = ''
  try { await api<ManagedMcpEntry>(`/managed-mcp/${encodeURIComponent(entry.id)}`, { method: 'PATCH', body: { enabled: false } }); notice.value = '已停用。'; await refreshAfterChange() }
  catch (cause) { error.value = errorText(cause) }
  finally { busy.value = false }
}
async function remove(entry: ManagedMcpEntry) {
  if (busy.value) return
  busy.value = true; error.value = ''; notice.value = ''
  try { await api<{ ok: true }>(`/managed-mcp/${encodeURIComponent(entry.id)}`, { method: 'DELETE' }); removingId.value = null; if (editingId.value === entry.id) resetDraft(); notice.value = '已移除注册。'; await refreshAfterChange() }
  catch (cause) { error.value = errorText(cause) }
  finally { busy.value = false }
}
onMounted(() => { void refresh() })
</script>

<template>
  <section class="managed-mcp-panel" aria-labelledby="managed-mcp-title">
    <div class="settings-page-heading">
      <div><h3 id="managed-mcp-title">本地 MCP 管理</h3><p>只管理你明确注册的本机程序；OmnisAgent 不会自动发现、探测或启动它们。</p></div>
      <button class="button secondary" type="button" :disabled="busy || loading" @click="refresh"><RefreshCw :size="14" />刷新</button>
    </div>
    <div class="settings-info"><ShieldAlert :size="16" /><span>启用后，选中的 Codex 编码任务会让 Codex 按此路径在 Windows 主机启动程序。程序以 Codex 所在账户的本机权限运行；Codex 自身的权限与确认规则仍然适用。只注册你信任的可执行文件及参数。后台任务、分析、规划和协作子任务不会加载这些配置。</span></div>

    <p v-if="loading && !entries.length" class="settings-loading" role="status">正在读取已注册的 MCP…</p>
    <div v-else-if="!entries.length" class="model-empty"><span class="model-empty-icon"><ShieldAlert :size="22" /></span><div><h4>尚未注册本地 MCP</h4><p>填写绝对执行文件路径和 JSON 参数数组。注册不会运行或检测程序。</p></div></div>

    <div v-if="entries.length" class="managed-mcp-list" aria-label="已注册的本地 MCP">
      <article v-for="entry in entries" :key="entry.id" class="managed-mcp-entry">
        <div class="row spread"><div><strong>{{ entry.name }}</strong><span class="status-pill" :class="entry.enabled && entry.approvedVersion === entry.version ? 'completed' : 'interrupted'">{{ entry.enabled ? `已启用 · v${entry.version}` : `已停用 · v${entry.version}` }}</span></div><code>{{ entry.command }}</code></div>
        <p class="muted small managed-mcp-args">参数：<code>{{ JSON.stringify(entry.args) }}</code></p>
        <p v-if="!entry.enabled && entry.approvedVersion === null" class="muted small">启用前须单独确认当前配置版本。</p>
        <div class="settings-button-row managed-mcp-actions">
          <button class="text-button" type="button" :disabled="busy" @click="edit(entry)"><Pencil :size="14" />编辑</button>
          <button v-if="entry.enabled" class="button secondary" type="button" :disabled="busy" @click="disable(entry)">停用</button>
          <button v-else class="button primary" type="button" :disabled="busy" @click="pendingEnable = entry">启用…</button>
          <button class="text-button danger" type="button" :disabled="busy" @click="removingId = removingId === entry.id ? null : entry.id"><Trash2 :size="14" />移除</button>
        </div>
        <div v-if="pendingEnable?.id === entry.id" class="settings-confirm" role="alert">
          <p>确认允许 Codex 启动“{{ entry.name }}”的本机程序 <code>{{ entry.command }}</code>？当前版本为 v{{ entry.version }}。继续后该版本配置可被纳入选中的编码任务。</p>
          <div class="settings-button-row"><button class="button secondary" type="button" :disabled="busy" @click="pendingEnable = null">取消</button><button class="button primary" type="button" :disabled="busy" @click="confirmEnable">确认启用 v{{ entry.version }}</button></div>
        </div>
        <div v-if="removingId === entry.id" class="settings-confirm settings-confirm-danger" role="alert"><p>移除后，此注册配置将不再提供给 Codex。不会删除本机程序。</p><div class="settings-button-row"><button class="button secondary" type="button" :disabled="busy" @click="removingId = null">取消</button><button class="button danger-button" type="button" :disabled="busy" @click="remove(entry)">确认移除</button></div></div>
      </article>
    </div>

    <form class="managed-mcp-form" @submit.prevent="save">
      <div class="settings-section-heading"><h4>{{ editingId ? '编辑 MCP 配置' : '注册本地 MCP' }}</h4><button v-if="editingId" class="text-button" type="button" :disabled="busy" @click="resetDraft"><X :size="14" />取消编辑</button></div>
      <fieldset class="settings-fieldset" :disabled="busy">
        <label>安全名称<input v-model="draft.name" aria-label="MCP 安全名称" placeholder="例如：local_reader" maxlength="120" required autocomplete="off" spellcheck="false" /><small>保存时会转换为安全的 Codex 配置名称；同名与 OmnisAgent 保留名称会被拒绝。</small></label>
        <label>本机执行文件绝对路径<input v-model="draft.command" aria-label="MCP 执行文件绝对路径" placeholder="例如：C:\Tools\reader.exe" maxlength="2048" required autocomplete="off" spellcheck="false" /><small>使用主机上的完整路径。不经过 shell，不运行或探测此程序。</small></label>
        <label>参数 JSON 数组<textarea v-model="draft.argsText" aria-label="MCP 参数 JSON" rows="4" spellcheck="false" placeholder='["--readonly"]' /><small>每项单独作为一个命令行参数；不要包含凭据或内联环境变量。留空参数写作 []。</small></label>
      </fieldset>
      <p v-if="error" class="inline-error" role="alert">{{ error }}</p>
      <p v-if="notice" class="settings-success" role="status"><Check :size="14" />{{ notice }}</p>
      <div class="settings-button-row managed-mcp-submit"><span class="muted small">新注册会保持停用；编辑后需要重新确认新版本。</span><button class="button primary" type="submit" :disabled="busy">{{ busy ? '保存中…' : editingId ? '保存修改' : '注册本地 MCP' }}</button></div>
    </form>
  </section>
</template>
