<script setup lang="ts">
import { computed } from 'vue'
import { tokenizeSource } from '../workbench'
const props = defineProps<{ content: string; path: string }>()
const tokens = computed(() => tokenizeSource(props.content, props.path))
</script>
<template><pre class="source-code"><code><span v-for="(token, index) in tokens" :key="index" :class="`syntax-${token.kind}`">{{ token.text }}</span></code></pre></template>
