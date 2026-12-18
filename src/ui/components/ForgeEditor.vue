<script setup lang="ts">
import { computed, onBeforeUnmount, reactive, ref } from 'vue'
import type { Capability, CapabilityDraft, ExecutionTrace } from '../../shared/evolution'
import { errorText } from '../api'
import { parseDraftFields, type DraftFields } from '../evolution'
const props = defineProps<{ item?: Capability; traces: ExecutionTrace[]; busy: boolean; mode?: 'revision' | 'replacement' }>()
const emit = defineEmits<{ save: [draft: Omit<CapabilityDraft, 'workspaceId'>]; cancel: [] }>()
const fields = reactive<DraftFields>({ name: props.item?.name ?? '', summary: props.item?.summary ?? '', kind: props.item?.kind ?? 'skill', skillMarkdown: props.item?.skillMarkdown ?? '', source: props.item?.source ?? '', schema: JSON.stringify(props.item?.inputSchema ?? { type: 'object', properties: {}, additionalProperties: false }, null, 2), tests: JSON.stringify(props.item?.tests.filter(test => test.provenance === 'user').map(({ name, input, expected }) => ({ name, input, expected })) ?? [], null, 2) })
fields.runtime = props.item?.runtime ?? 'quickjs'
const family = ref(props.item?.family ?? '')
const traceIds = ref<string[]>([])
const error = ref('')
const importText = ref('')
const stage = ref<'recipe' | 'source' | 'tests'>('recipe')
const eligible = computed(() => props.traces.filter(trace => trace.status === 'completed' && trace.feedback === 'accepted'))
const sourcePlaceholder = computed(() => fields.runtime === 'uv-python' ? '# /// script\n# requires-python = ">=3.11"\n# dependencies = []\n# ///\nimport json, sys\ndata = json.load(sys.stdin)\nprint(json.dumps(data))' : 'function run(input) { return input }')
let live = true, fileEpoch = 0
onBeforeUnmount(() => { live = false; fileEpoch++ })
function importDraft() {
  error.value = ''
  try {
    const data: unknown = JSON.parse(importText.value)
    if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('导入内容需要是能力草稿 JSON 对象。')
    const value = data as Record<string, unknown>
    if (!['skill', 'tool'].includes(String(value.kind)) || typeof value.name !== 'string' || typeof value.skillMarkdown !== 'string') throw new Error('草稿需要 kind（skill/tool）、name 与 skillMarkdown。')
    const proposed: DraftFields = { name: value.name, summary: typeof value.summary === 'string' ? value.summary : '', kind: props.item?.kind ?? value.kind as 'skill' | 'tool', skillMarkdown: value.skillMarkdown, source: typeof value.source === 'string' ? value.source : '', schema: JSON.stringify(value.inputSchema ?? { type: 'object' }, null, 2), tests: JSON.stringify(value.tests ?? [], null, 2) }
    if (value.runtime !== undefined && value.runtime !== 'quickjs' && value.runtime !== 'uv-python') throw new Error('草稿运行时需要 quickjs 或 uv-python。')
    proposed.runtime = value.runtime ?? 'quickjs'
    parseDraftFields(proposed); Object.assign(fields, proposed); importText.value = ''; stage.value = 'recipe'
  } catch (cause) { error.value = cause instanceof SyntaxError ? '导入 JSON 无法解析，请检查格式。' : errorText(cause) }
}
async function readFile(event: Event, target: 'skillMarkdown' | 'source' | 'import') {
  const input = event.target as HTMLInputElement, file = input.files?.[0]
  if (!file) return
  const epoch = ++fileEpoch
  error.value = ''
  try {
    const limit = target === 'import' ? 1024 * 1024 : target === 'source' ? fields.runtime === 'uv-python' ? 262144 : 65536 : 16384
    if (file.size > limit) throw new Error(`文件超过 ${limit / 1024} KiB 限制。`)
    const content = await file.text()
    if (!live || epoch !== fileEpoch) return
    if (target === 'import') importText.value = content
    else fields[target] = content
  } catch (cause) { if (live && epoch === fileEpoch) error.value = errorText(cause) }
  finally { input.value = '' }
}
function save() {
  error.value = ''
  try { emit('save', { ...parseDraftFields(fields), ...(!props.item ? { traceIds: traceIds.value, family: family.value.trim() } : {}) }) }
  catch (cause) { error.value = errorText(cause) }
}
</script>
<template>
  <form class="forge-editor forge-form" @submit.prevent="save">
    <div class="forge-section-heading"><div><h2>{{ mode === 'replacement' ? `编写 ${item?.name} 的替代候选` : item ? `修订 ${item.name}` : '添加能力' }}</h2><p>{{ mode === 'replacement' ? `创建独立候选草稿，原方法 v${item?.version} 及其文件保留。保存不会调用模型或启用候选。` : item ? `保存为 v${item.version + 1}，原版本与文件会保留。` : '手动导入或编写配方，不需要调用模型。' }}</p></div><button class="button compact" type="button" :disabled="busy" @click="emit('cancel')">返回</button></div>
    <details class="forge-disclosure"><summary>从 JSON 草稿导入</summary><p>字段：kind、name、summary、skillMarkdown；工具另含 source、inputSchema、tests。tests 仅含 name、input、expected。</p><label>草稿 JSON<textarea v-model="importText" rows="5" spellcheck="false" placeholder="粘贴能力草稿 JSON" /></label><div class="forge-actions"><label class="forge-file">读取 JSON 文件<input type="file" accept=".json,application/json" @change="readFile($event, 'import')" /></label><button type="button" class="button compact" :disabled="!importText.trim() || busy" @click="importDraft">填入编辑器</button></div></details>
    <div class="forge-two-fields"><label>名称<input v-model="fields.name" required maxlength="100" placeholder="这项能力做什么" /></label><label>形态<select v-model="fields.kind" :disabled="!!item"><option value="skill">液态 · 配方 / SKILL.md</option><option value="tool">固态 · JSON 工具</option></select></label></div>
    <label v-if="fields.kind === 'tool'">运行时<select v-model="fields.runtime"><option value="quickjs">QuickJS · 隔离 JavaScript</option><option value="uv-python">uv Python · 原生主机执行</option></select><small v-if="fields.runtime === 'uv-python'">保存后仍需逐版本批准。验证和运行可读写主机文件、访问网络，并可能下载声明的依赖。</small></label><label>用途摘要<textarea v-model="fields.summary" rows="2" maxlength="500" placeholder="说明适用任务与边界" /></label>
    <nav class="forge-detail-tabs" aria-label="能力编辑内容"><button type="button" :class="{ active: stage === 'recipe' }" @click="stage = 'recipe'">配方</button><button v-if="fields.kind === 'tool'" type="button" :class="{ active: stage === 'source' }" @click="stage = 'source'">源码与输入结构</button><button type="button" :class="{ active: stage === 'tests' }" @click="stage = 'tests'">样本</button></nav>
    <section v-show="stage === 'recipe'" class="forge-stack"><p class="forge-note">液态配方可以记录 Python、ffmpeg 和本机操作，由执行引擎按需阅读。固态工具可以选择隔离 QuickJS，或逐版本批准的原生 uv Python。</p><label>完整 SKILL.md<textarea v-model="fields.skillMarkdown" class="forge-code-input" rows="12" maxlength="16384" spellcheck="false" placeholder="# 能力名称&#10;&#10;## 输入与步骤&#10;写明操作、边界和验收方法。" /></label><label class="forge-file">读取 Markdown 文件<input type="file" accept=".md,.txt,text/plain,text/markdown" @change="readFile($event, 'skillMarkdown')" /></label></section>
    <section v-if="fields.kind === 'tool'" v-show="stage === 'source'" class="forge-stack"><p v-if="fields.runtime === 'uv-python'" class="forge-warning">Python 源码使用 PEP 723 头声明 Python ≥ 3.11 和依赖。通过 sys.stdin 读取 JSON，并且只打印一个 JSON 结果。输入 / 输出各限 256 KiB、执行最多 10 秒。此运行时可以访问主机文件和网络。</p><p v-else class="forge-note">同步 JavaScript：定义 function run(input)，返回 JSON。无法读取文件、网络或进程。源码和每次输入 / 输出各限 64 KiB。</p><label>完整 {{ fields.runtime === 'uv-python' ? 'source.py' : 'source.js' }}<textarea v-model="fields.source" class="forge-code-input" rows="14" spellcheck="false" :placeholder="sourcePlaceholder" /></label><label class="forge-file">读取源码文件<input type="file" accept=".js,.py,.txt,text/javascript,text/plain" @change="readFile($event, 'source')" /></label><label>输入 JSON Schema<textarea v-model="fields.schema" class="forge-code-input" rows="8" spellcheck="false" /></label><p class="forge-note">支持 type、properties、required、additionalProperties、items、enum、数值 / 长度 / 数组长度边界和 description。不支持 $ref、正则表达式与其他扩展。</p></section>
    <section v-show="stage === 'tests'" class="forge-stack"><label>你的输入与预期结果（JSON 数组，最多 20 项）<textarea v-model="fields.tests" class="forge-code-input" rows="10" spellcheck="false" placeholder='[{"name":"用例名称","input":{},"expected":{}}]' /></label><p class="forge-note">预期结果需要由你核对。生成器自称通过的测试不能作为启用证据。</p><template v-if="!item"><label>任务家族<input v-model="family" maxlength="100" placeholder="可选，例如：数据清洗" /></label><fieldset class="forge-checklist"><legend>关联已确认的历史记录</legend><label v-for="entry in eligible" :key="entry.id"><input v-model="traceIds" type="checkbox" :value="entry.id" :disabled="traceIds.length >= 20 && !traceIds.includes(entry.id)" /><span>{{ entry.prompt }}<small>{{ entry.family || '未分家族' }} · {{ entry.sample ? '有 JSON 样本' : '仅来源记录' }}</small></span></label><p v-if="!eligible.length">暂无已确认记录。可以先在“执行记录”明确评价并保存样本。</p></fieldset></template><div v-else class="forge-note">历史来源随能力版本保留；这里仅编辑用户测试。若源记录的样本被更改或撤回，关联验证会失效。</div></section>
    <p v-if="error" class="inline-error" role="alert">{{ error }}</p>
    <div class="forge-actions"><button class="button primary" type="submit" :disabled="busy">{{ busy ? '正在保存…' : mode === 'replacement' ? '保存独立替代候选' : item?.kind === 'skill' ? '保存并启用新配方' : item ? '保存新版本' : '创建能力' }}</button><button class="button secondary" type="button" :disabled="busy" @click="emit('cancel')">取消</button><span class="forge-note">{{ mode === 'replacement' ? '保存为候选草稿；需对照后按模型范围启用。' : fields.kind === 'tool' ? '保存为草稿；验证后才能启用。' : '保存后配方即可按需读取。' }}</span></div>
  </form>
</template>
