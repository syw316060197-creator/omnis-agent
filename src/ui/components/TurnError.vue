<script setup lang="ts">
import { computed } from 'vue'
import type { Turn } from '../../shared/types'

const props = defineProps<{ turn: Turn }>()
const summary = computed(() => {
  const { engineId, status, error } = props.turn
  if (status === 'interrupted') return '任务中断了，请确认主机已连接后重试。'
  const reason = error || ''
  if (engineId === 'codex') {
    if (/\b401\b|unauthorized|not logged in|sign in|login required/i.test(reason)) return '本机 Codex 未通过身份验证，请检查登录状态。'
    if (/websocket|failed to connect|stream disconnected|connection (?:reset|closed)/i.test(reason)) return '本机 Codex 没能连上服务，请检查网络和登录状态。'
  }
  if (engineId === 'openai' && /\b(401|403)\b/.test(reason)) return '模型服务拒绝了请求，请检查 API 密钥和模型权限。'
  if (/\b429\b|rate limit/i.test(reason)) return '模型服务限制了请求，请检查额度或稍后再试。'
  if (/timed? ?out|timeout/i.test(reason)) return '请求超时，请检查连接后重试。'
  if (/model.*(?:unavailable|not found|does not exist|unsupported|not supported)/i.test(reason)) return '当前模型不可用，请检查模型名称和访问权限。'
  if (reason.length < 140 && /[\u4e00-\u9fff]/.test(reason) && !reason.includes('\n')) return reason
  return '这次请求未能完成，可以查看详情后重试。'
})
</script>

<template>
  <div class="turn-failure">
    <div role="status">{{ summary }}</div>
    <details v-if="turn.error && summary !== turn.error"><summary>技术详情</summary><pre>{{ turn.error }}</pre></details>
  </div>
</template>

<style scoped>
.turn-failure { margin-top: 4px; font-size: 12px; line-height: 1.6; overflow-wrap: anywhere; color: #862626; }
.turn-failure summary { width: fit-content; cursor: pointer; margin-top: 5px; font-size: 12px; color: var(--muted); }
.turn-failure pre { white-space: pre-wrap; overflow-wrap: anywhere; margin: 6px 0 0; padding: 8px; max-height: 160px; overflow: auto; border-radius: 6px; background: #f7f4f4; color: var(--ink-secondary); font-size: 11px; }
</style>
