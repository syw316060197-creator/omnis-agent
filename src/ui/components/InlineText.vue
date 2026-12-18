<script setup lang="ts">
import { computed } from 'vue'
import { inlineTokens } from '../state'
import WebLink from './WebLink.vue'
const props = defineProps<{ text: string }>()
const tokens = computed(() => inlineTokens(props.text))
</script>
<template><template v-for="(token, index) in tokens" :key="index"><code v-if="token.kind === 'code'">{{ token.text }}</code><strong v-else-if="token.kind === 'strong'">{{ token.text }}</strong><em v-else-if="token.kind === 'italic'">{{ token.text }}</em><del v-else-if="token.kind === 'strike'">{{ token.text }}</del><WebLink v-else-if="token.kind === 'link'" :href="token.href!">{{ token.text }}</WebLink><template v-else>{{ token.text }}</template></template></template>
