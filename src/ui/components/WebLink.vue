<script setup lang="ts">
import { ref } from 'vue'
import { errorText } from '../api'
import { activateWebLink } from '../navigation'
defineOptions({ inheritAttrs: false })
const props = defineProps<{ href: string }>()
const error = ref('')
async function activate(event: MouseEvent) {
  error.value = ''
  try { await activateWebLink(event, props.href, window.omnis) }
  catch (cause) { error.value = errorText(cause) }
}
</script>
<template><a v-bind="$attrs" :href="href" target="_blank" rel="noopener noreferrer" @click="activate" @auxclick.middle="activate"><slot /></a><span v-if="error" class="inline-error" role="alert">{{ error }}</span></template>
