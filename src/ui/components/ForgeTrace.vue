<script setup lang="ts">
import { reactive, ref } from 'vue'
import type { ExecutionTrace, TraceSample } from '../../shared/evolution'
import { errorText } from '../api'
import { parseJson, feedbackLabels, formatDuration } from '../evolution'
import { formatCost, statusLabels } from '../state'
const props = defineProps<{ trace: ExecutionTrace; busy: boolean }>()
const emit = defineEmits<{ feedback: [body: { verdict: ExecutionTrace['feedback']; family?: string; sample?: TraceSample | null }]; source: [sessionId: string] }>()
const form = reactive({ verdict: props.trace.feedback, family: props.trace.family, hasSample: !!props.trace.sample, input: JSON.stringify(props.trace.sample?.input ?? null, null, 2), expected: JSON.stringify(props.trace.sample?.expected ?? null, null, 2) })
const error = ref(''), editing = ref(false)
function save() {
  error.value = ''
  try { emit('feedback', { verdict: form.verdict, family: form.family.trim(), sample: form.hasSample ? { input: parseJson(form.input, '历史样本输入'), expected: parseJson(form.expected, '历史样本预期结果') } : null }) }
  catch (cause) { error.value = errorText(cause) }
}
function edit() {
  Object.assign(form, { verdict: props.trace.feedback, family: props.trace.family, hasSample: !!props.trace.sample, input: JSON.stringify(props.trace.sample?.input ?? null, null, 2), expected: JSON.stringify(props.trace.sample?.expected ?? null, null, 2) }); error.value = ''; editing.value = !editing.value
}
</script>
<template>
  <article class="forge-trace forge-stack">
    <div class="forge-section-heading"><div><h2>执行记录</h2><p>{{ new Date(trace.startedAt).toLocaleString('zh-CN') }} · {{ statusLabels[trace.status] }}</p></div><button class="button compact" @click="emit('source', trace.sessionId)">来源对话</button></div>
    <p class="forge-prompt">{{ trace.prompt }}</p>
    <dl class="forge-facts"><dt>引擎 / 模型</dt><dd>{{ trace.engineId }} / {{ trace.model || '未知' }}</dd><dt>真实观察</dt><dd>{{ { observed: '已观察到执行事件', partial: '部分可观测 / 内容已截断', unavailable: '引擎未提供可观察事件' }[trace.capture] }}</dd><dt>时长</dt><dd>{{ formatDuration(trace.durationMs) }}</dd><dt>Tokens</dt><dd>输入 {{ trace.usage.inputTokens ?? '未知' }} · 输出 {{ trace.usage.outputTokens ?? '未知' }} · 缓存 {{ trace.usage.cachedTokens ?? '未知' }}</dd><dt>费用</dt><dd>{{ formatCost(trace.usage.costUsd) }}</dd><dt>明确评价</dt><dd>{{ feedbackLabels[trace.feedback] }}</dd><dt>任务家族</dt><dd>{{ trace.family || '尚未归类' }}</dd></dl>
    <p v-if="trace.error" class="inline-error">{{ trace.error }}</p>
    <p class="forge-note">执行完成只表示主机返回了结果。只有你的“确认可用”才作为成功经验；未评价不推断满意。</p>
    <button class="button secondary forge-fit" :disabled="busy || trace.status !== 'completed'" @click="edit">{{ editing ? '收起评价编辑' : '评价 / 家族 / 历史样本' }}</button><p v-if="trace.status !== 'completed'" class="forge-note">只有已完成的执行记录可以保存评价与可信样本。</p>
    <form v-if="editing" class="forge-form forge-inset" @submit.prevent="save"><label>明确评价<select v-model="form.verdict"><option value="unrated">尚未评价 / 撤回评价</option><option value="accepted">确认可用</option><option value="corrected">需要修正</option></select></label><label>任务家族<input v-model="form.family" maxlength="100" placeholder="归到同一种任务，例如：清洗账单" /></label><label class="forge-check"><input v-model="form.hasSample" type="checkbox" />保存 JSON 输入与正确预期结果</label><template v-if="form.hasSample"><label>JSON 输入<textarea v-model="form.input" class="forge-code-input" rows="5" spellcheck="false" /></label><label>正确预期结果（JSON）<textarea v-model="form.expected" class="forge-code-input" rows="5" spellcheck="false" /></label></template><p class="forge-note">仅已完成且明确“确认可用”的记录能提供历史验证证据。修改样本、取消勾选或撤回确认，会使关联验证失效并撤下受影响的固态能力。</p><p v-if="error" class="inline-error" role="alert">{{ error }}</p><button class="button primary forge-fit" :disabled="busy" type="submit">{{ busy ? '保存中…' : '保存明确评价' }}</button></form>
    <details v-if="trace.sample" class="forge-disclosure"><summary>已存历史样本 · {{ trace.feedback === 'accepted' ? '用户确认来源' : '当前不可作为晋级证据' }}</summary><h3>输入</h3><pre class="forge-code">{{ JSON.stringify(trace.sample.input, null, 2) }}</pre><h3>正确预期结果</h3><pre class="forge-code">{{ JSON.stringify(trace.sample.expected, null, 2) }}</pre></details>
    <div class="forge-section-heading"><h3>已观察步骤 · {{ trace.steps.length }}</h3></div><p v-if="!trace.steps.length" class="forge-note">{{ trace.capture === 'unavailable' ? '该引擎未提供步骤，无法还原未观察到的操作。' : '这次执行没有返回可展示的步骤。' }}</p><details v-for="(step, index) in trace.steps" :key="index" class="forge-disclosure"><summary><span class="forge-tag">{{ step.kind }}</span> {{ step.label }}</summary><p>{{ new Date(step.at).toLocaleString('zh-CN') }} · 耗时 {{ formatDuration(step.durationMs) }} · 退出码 {{ step.exitCode ?? '未知' }}</p><pre v-if="step.output !== undefined" class="forge-code">{{ step.output || '（空输出）' }}</pre></details>
  </article>
</template>
