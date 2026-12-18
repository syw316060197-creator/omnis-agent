<script setup lang="ts">
import type { Turn } from '../../shared/types'
defineProps<{ turn?: Turn }>()
</script>

<template>
  <span v-if="turn?.nativeSession" class="native-session-status" :title="'主机记录于 ' + new Date(turn.nativeSession.updatedAt).toLocaleString('zh-CN')">原生{{ turn.nativeSession.resumed ? '会话已续接' : '新会话' }} · {{ turn.nativeSession.model || '本机默认模型' }}</span>
</template>
