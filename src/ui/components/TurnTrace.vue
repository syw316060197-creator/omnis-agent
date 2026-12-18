<script setup lang="ts">
import { computed } from 'vue'
import { Terminal, FileCode2, Wrench } from 'lucide-vue-next'
import type { TraceStep } from '../../shared/evolution'
import type { LiveProgressStep } from '../useWorkbench'
const props = defineProps<{ steps: (TraceStep | LiveProgressStep)[]; capture?: string; live?: boolean }>()
const labels: Record<string, string> = { command: '命令', file: '文件', tool: '工具', message: '消息' }
const count = computed(() => props.steps.length)
</script>
<template><details v-if="count" class="turn-trace" :open="live"><summary>{{ live ? '执行步骤' : '实际执行记录' }} · {{ count }}<small v-if="capture === 'partial'">部分记录</small></summary><details v-for="(step, index) in steps" :key="`${step.at}:${index}`" class="trace-step"><summary><Terminal v-if="step.kind === 'command'" :size="12" /><FileCode2 v-else-if="step.kind === 'file'" :size="12" /><Wrench v-else :size="12" /><span class="step-kind">{{ labels[step.kind] || step.kind }}</span><code>{{ step.label }}</code><small v-if="step.exitCode != null">退出 {{ step.exitCode }}</small></summary><pre v-if="step.output">{{ step.output }}</pre><p v-else>这一步没有捕获到输出。</p><small v-if="step.durationMs != null">{{ step.durationMs }} ms</small></details></details></template>
