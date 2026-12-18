<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { RefreshCw, CircleCheck, CircleAlert, Terminal } from 'lucide-vue-next'
import type { Bootstrap, EngineDiagnosticSummary, EngineEvidenceCategory } from '../../shared/types'
import { api, errorText } from '../api'
import { engineStatusLabel } from '../workbench'

const props = defineProps<{ data: Bootstrap; online: boolean }>()
const emit = defineEmits<{ changed: [] }>()
const diagnostics = ref<Record<string, EngineDiagnosticSummary>>({ ...props.data.engineDiagnostics })
const busy = ref('')
const error = ref('')
const nativeIds = new Set(['codex', 'claude', 'gemini', 'deepseek'])
const engines = computed(() => [...props.data.engines].sort((a, b) => Number(nativeIds.has(b.id)) - Number(nativeIds.has(a.id))))
const labels: Record<EngineEvidenceCategory, string> = { resume: '会话续接', read: '文件读取', write: '文件写入', cancel: '取消任务', usage: '用量返回' }
const categories = Object.keys(labels) as EngineEvidenceCategory[]
const formatter = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short' })
function time(at?: string | null) { return at && Number.isFinite(Date.parse(at)) ? formatter.format(new Date(at)) : '' }
function merge(values: Record<string, EngineDiagnosticSummary> = {}) {
  for (const [id, item] of Object.entries(values)) {
    if ((diagnostics.value[id]?.checkedAt ?? '') <= (item.checkedAt ?? '')) diagnostics.value[id] = item
  }
}
watch(() => props.data.engineDiagnostics, value => merge(value))
function evidenceState(id: string, category: EngineEvidenceCategory) {
  const at = props.data.engineEvidence?.[id]?.[category]
  if (at) return '已观察 · ' + time(at)
  if (id === 'deepseek' && (category === 'read' || category === 'write')) return '无法观测'
  return '暂无记录'
}
function diagnosticLabel(value?: EngineDiagnosticSummary) {
  if (!value) return '版本待检查'
  if (value.status === 'checked') return '版本 ' + value.version
  if (value.status === 'not-found') return '未找到命令行程序'
  const failures = { timeout: '超时', 'output-limit': '输出超限', execution: '启动失败', 'nonzero-exit': '退出异常', 'empty-output': '无版本输出', 'invalid-version': '无法识别版本' }
  return '检查失败 · ' + failures[value.failure ?? 'execution']
}
async function check(id = 'all') {
  if (busy.value || !props.online) return
  busy.value = id
  error.value = ''
  try {
    const options = { method: 'POST', body: {} }
    if (id === 'all') merge(await api<Record<string, EngineDiagnosticSummary>>('/engines/diagnostics', options))
    else merge({ [id]: await api<EngineDiagnosticSummary>('/engines/' + id + '/diagnostics', options) })
    emit('changed')
  } catch (cause) { error.value = errorText(cause) }
  finally { busy.value = '' }
}
</script>

<template>
  <section class="settings-engine-section" aria-label="主机引擎状态">
    <header class="settings-page-heading">
      <div><h3>引擎状态</h3><p>版本检查只读取本机 CLI 版本，不发送模型请求，也不验证登录。</p></div>
      <button type="button" class="button secondary" :disabled="!online || !!busy" @click="check()"><RefreshCw :size="14" :class="{ spin: busy === 'all' }" />{{ busy === 'all' ? '检查中…' : '检查所有 CLI 版本' }}</button>
    </header>
    <p v-if="!online" class="inline-error" role="status">主机离线，当前显示上次保存的结果。</p>
    <p v-if="error" class="inline-error" role="alert">{{ error }}</p>
    <p class="settings-engine-note">“暂无记录”表示尚未观察到该操作。“无法观测”表示当前工具没有提供相应回执。</p>
    <div class="engine-list">
      <article v-for="engine in engines" :key="engine.id" class="engine-card" :aria-label="engine.name + ' 引擎状态'">
        <div class="row spread">
          <strong><Terminal :size="16" aria-hidden="true" />{{ engine.name }}</strong>
          <span class="status-pill" :class="engine.ready ? 'completed' : 'interrupted'">
            <component :is="engine.ready ? CircleCheck : CircleAlert" :size="13" aria-hidden="true" />{{ engineStatusLabel(engine) }}
          </span>
        </div>
        <p v-if="engine.reason && diagnostics[engine.id]?.status !== 'not-found'" class="engine-reason">{{ engine.reason }}</p>
        <template v-if="nativeIds.has(engine.id)">
          <div class="engine-diagnostic" role="status" :aria-busy="busy === engine.id || busy === 'all'">
            <div class="engine-check-row">
              <span :class="diagnostics[engine.id]?.status">{{ diagnosticLabel(diagnostics[engine.id]) }}</span>
              <button type="button" class="text-button" :disabled="!online || !!busy" :aria-label="'检查 ' + engine.name + ' 版本'" @click="check(engine.id)">{{ busy === engine.id || busy === 'all' ? '检查中…' : '检查版本' }}</button>
            </div>
            <small><template v-if="diagnostics[engine.id]?.status !== 'not-found'">{{ engine.ready || diagnostics[engine.id]?.discovery === 'found' ? '命令已找到' : '命令待确认' }} · </template>认证未验证</small>
            <small v-if="diagnostics[engine.id]?.checkedAt">最近检查 {{ time(diagnostics[engine.id]?.checkedAt) }}</small>
            <small v-if="diagnostics[engine.id] && (diagnostics[engine.id]?.discovery === 'found') !== engine.ready">命令状态已变化，重启主机服务后刷新可用状态。</small>
          </div>
          <div class="engine-evidence">
            <strong>实际运行记录</strong>
            <div class="engine-evidence-grid">
              <span v-for="category in categories" :key="category"><small>{{ labels[category] }}</small><b :class="{ observed: !!data.engineEvidence?.[engine.id]?.[category] }">{{ evidenceState(engine.id, category) }}</b></span>
            </div>
          </div>
        </template>
        <p v-else>{{ engine.description }}</p>
        <details class="engine-declared"><summary>引擎声明能力</summary>
          <div class="capabilities">
            <span>{{ engine.capabilities.tools ? '可调用工具' : '对话 / 诊断' }}</span>
            <span>{{ engine.capabilities.fileWrite || engine.capabilities.write ? '支持写入' : '不写入项目' }}</span>
            <span>{{ engine.capabilities.steer ? '支持实时指引' : '追加任务排队' }}</span>
          </div>
        </details>
      </article>
    </div>
  </section>
</template>
