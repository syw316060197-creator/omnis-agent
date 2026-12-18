<script setup lang="ts">
import { computed, nextTick, ref } from 'vue'
import { ChevronDown, ShieldCheck, X } from 'lucide-vue-next'
import type { Attachment, CompletionCriteria, Engine, TaskKind, Workspace } from '../../shared/types'
import { engineStatusLabel, taskKindLabels } from '../workbench'

const props = defineProps<{
  workspace?: Workspace | null
  engine?: Engine
  taskKind: TaskKind
  disabled?: boolean
  draft: CompletionCriteria | null
  suggestion: string
  attachments: Attachment[]
  approvedMcpNames?: string[]
  collaboration?: boolean
  autoDelegate?: boolean
  collaborationSummary?: string
  delegates?: string
}>()
const emit = defineEmits<{ 'update:draft': [value: CompletionCriteria | null] }>()
const expanded = ref(false)
const pendingFile = ref('')
const fileInput = ref<HTMLInputElement>()
const criteriaInput = ref<HTMLTextAreaElement>()
const files = computed(() => props.draft?.requiredFiles ?? [])
const criteria = computed(() => props.draft?.text ?? '')
const isolated = computed(() => props.taskKind === 'coding' && props.collaboration && !props.autoDelegate)
const scope = computed(() => {
  const engine = props.engine
  if (props.taskKind === 'diagnostic') return ['只读检查', '查看工作区条目和 Git 差异摘要，不写入文件。', '本机诊断，不调用模型']
  if (props.taskKind === 'analysis') return ['只读分析', '可列目录、读取、搜索文件和查看差异。', '受控项目工具，不加载自定义 MCP']
  if (props.taskKind === 'conversation') {
    if (engine?.id === 'openai') return ['普通对话', '不授予项目写入权限。', props.attachments.some(file => file.kind === 'image') ? '包含图片，工具关闭' : '可用已配置的工坊能力，不加载自定义 MCP']
    return ['只读对话', '不授予项目写入和命令执行权限。', '原生工具关闭，不加载自定义 MCP']
  }
  if (isolated.value) return ['隔离编程', '在独立工作树中修改文件和执行命令，结果进入集成分支，不自动合入原目录。', '仅规划使用只读项目工具，不加载自定义 MCP']
  const write = engine?.capabilities.fileWrite && engine.capabilities.shellExec
  const mcp = engine?.id === 'codex' && !props.autoDelegate && props.approvedMcpNames?.length
    ? '已批准的 MCP · ' + props.approvedMcpNames.join('、') : '不加载自定义 MCP'
  return [write ? '可写入项目' : '写入未确认', write ? '可修改工作区文件并执行命令。' : '当前工具未声明完整编程权限。', mcp]
})
const collaborationLabel = computed(() => {
  if (props.autoDelegate) return [props.collaborationSummary || '自动协作', props.delegates, '子任务仅接收独立文本，不操作主项目。'].filter(Boolean).join(' · ')
  if (!props.collaboration) return '关闭'
  return (props.collaborationSummary || '手动协作') + (isolated.value ? ' · 子任务在独立工作树执行' : ' · 子任务只读分析')
})
const filePath = computed(() => pendingFile.value.trim().replaceAll('\\', '/'))
const fileError = computed(() => {
  const path = filePath.value
  if (!path) return ''
  if (path.length > 512 || path.includes(':') || path.includes('\0') || path.split('/').some(part => !part || part === '.' || part === '..')) return '请填写工作区内的相对路径，例如 docs/report.md。'
  if (files.value.includes(path)) return '此文件已添加。'
  return files.value.length >= 20 ? '最多添加 20 个文件。' : ''
})
function update(text: string, requiredFiles = files.value) {
  if (props.disabled) return
  emit('update:draft', !text && !requiredFiles.length ? null : { text, requiredFiles: [...requiredFiles] })
}
function addFile() {
  if (!filePath.value || props.disabled) return true
  if (fileError.value) {
    expanded.value = true
    void nextTick(() => fileInput.value?.focus())
    return false
  }
  update(criteria.value, [...files.value, filePath.value])
  pendingFile.value = ''
  return true
}
function enterFile(event: KeyboardEvent) {
  if (event.isComposing) return
  event.preventDefault()
  addFile()
}
defineExpose({ addFile })
</script>

<template>
  <div class="task-preflight" :class="{ expanded }">
    <button v-if="draft && !disabled" type="button" class="text-button" @click="pendingFile = ''; emit('update:draft', null)">移除额外要求</button>
    <button type="button" class="preflight-toggle" :aria-expanded="expanded" aria-controls="preflight-panel" aria-label="查看本次任务预检" @click="expanded = !expanded">
      <ShieldCheck :size="15" aria-hidden="true" /><strong>本次要求</strong>
      <span class="scope-hint" :class="{ writable: taskKind === 'coding' }">{{ scope[0] }}</span>
      <span class="scope-engine">{{ engine?.name }} · {{ engineStatusLabel(engine) }}</span>
      <span v-if="fileError" class="invalid">路径有误</span><span v-else-if="files.length || filePath">{{ files.length + Number(!!filePath) }} 个文件</span>
      <span v-else-if="criteria.trim()" class="custom">已填要求</span>
      <ChevronDown :size="14" aria-hidden="true" />
    </button>
    <div v-if="expanded" id="preflight-panel" class="preflight-panel">
      <nav v-if="!disabled" class="preflight-jump" aria-label="预检内容">
        <button type="button" @click="criteriaInput?.focus()">编辑完成标准</button>
        <button type="button" :disabled="files.length >= 20" @click="fileInput?.focus()">指定必需文件</button>
      </nav>
      <dl>
        <div><dt>工作区</dt><dd>{{ workspace?.name || '通用空间' }} · {{ workspace?.path || '发送时创建或使用默认目录' }}</dd></div>
        <div><dt>任务与引擎</dt><dd>{{ taskKindLabels[taskKind] }} · {{ engine?.name || '待选择' }} · {{ engineStatusLabel(engine) }}</dd></div>
        <div><dt>执行权限</dt><dd>{{ scope[1] }}<span v-if="engine && !['local', 'openai'].includes(engine.id)">主机隔离与网络权限未确认。</span></dd></div>
        <div><dt>工具与 MCP</dt><dd>{{ scope[2] }}</dd></div>
        <div><dt>协作</dt><dd>{{ collaborationLabel }}</dd></div>
        <div><dt>附件</dt><dd>{{ attachments.map(file => file.name).join('、') || '无' }}</dd></div>
      </dl>
      <div class="criteria-heading">
        <label for="preflight-criteria-text">额外要求（可选）</label>
        <button v-if="criteria !== suggestion" type="button" class="text-button" :disabled="disabled" @click="update(suggestion)">使用建议</button>
        <button v-else type="button" class="text-button" :disabled="disabled" @click="update('')">清空</button>
      </div>
      <textarea ref="criteriaInput" id="preflight-criteria-text" :value="criteria" rows="2" maxlength="4000" aria-label="完成标准" :disabled="disabled" :placeholder="suggestion" @input="update(($event.target as HTMLTextAreaElement).value)" />
      <div class="file-entry">
        <input ref="fileInput" aria-label="必需文件相对路径" :value="pendingFile" :aria-invalid="!!fileError" :disabled="disabled || files.length >= 20" placeholder="必需文件，如 docs/report.md" @input="pendingFile = ($event.target as HTMLInputElement).value" @keydown.enter="enterFile" />
        <button class="button secondary" type="button" :disabled="disabled || !filePath || !!fileError" @click="addFile">添加文件</button>
      </div>
      <p v-if="fileError" class="invalid" role="alert">{{ fileError }}</p>
      <ul v-if="files.length" aria-label="必需文件">
        <li v-for="path in files" :key="path"><code>{{ path }}</code><button type="button" :disabled="disabled" :aria-label="'移除文件 ' + path" @click="update(criteria, files.filter(file => file !== path))"><X :size="14" /></button></li>
      </ul>
      <small>{{ isolated ? '核验原工作区，不检查集成分支。' : '' }}填写要求或指定文件后，可在回复下方核对结果。{{ files.length >= 20 ? '已达 20 个文件上限。' : '' }}</small>
    </div>
  </div>
</template>
