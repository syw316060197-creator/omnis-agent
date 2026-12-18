<script setup lang="ts">
import { computed, ref } from 'vue'
import { Check, Copy } from 'lucide-vue-next'
import { parseMarkdown } from '../state'
import InlineText from './InlineText.vue'
const props = defineProps<{ content: string }>()
const blocks = computed(() => parseMarkdown(props.content))
const copied = ref<number | null>(null)
async function copy(text: string, index: number) {
  try { await navigator.clipboard.writeText(text); copied.value = index; setTimeout(() => { copied.value = null }, 1800) } catch { copied.value = null }
}
</script>
<template>
  <div class="message-body">
    <template v-for="(block, index) in blocks" :key="index">
      <div v-if="block.kind === 'code'" class="code-block">
        <div class="code-head">
          <span>{{ block.language || 'text' }}</span>
          <button class="code-copy-btn" :aria-label="copied === index ? '已复制' : '复制代码'" @click="copy(block.text, index)">
            <Check v-if="copied === index" :size="12" /><Copy v-else :size="12" />
            <span>{{ copied === index ? '已复制' : '复制' }}</span>
          </button>
        </div>
        <pre><code>{{ block.text }}</code></pre>
      </div>
      <hr v-else-if="block.kind === 'rule'" class="message-rule" />
      <h3 v-else-if="block.kind === 'heading'" :class="`h-level-${Math.min(block.level ?? 3, 4)}`"><InlineText :text="block.text" /></h3>
      <div v-else-if="block.kind === 'table'" class="message-table-wrap">
        <table class="message-table">
          <thead><tr><th v-for="(cell, cIndex) in block.headers" :key="cIndex"><InlineText :text="cell" /></th></tr></thead>
          <tbody><tr v-for="(row, rIndex) in block.rows" :key="rIndex"><td v-for="(cell, cIndex) in row" :key="cIndex"><InlineText :text="cell" /></td></tr></tbody>
        </table>
      </div>
      <blockquote v-else-if="block.kind === 'quote'"><InlineText :text="block.text" /></blockquote>
      <div v-else-if="block.kind === 'list'" class="message-list-item" :style="{ paddingLeft: `${(block.depth ?? 0) * 16}px` }">
        <span class="list-marker" :class="{ ordered: block.ordered }" aria-hidden="true">{{ block.marker || '•' }}</span>
        <span><InlineText :text="block.text" /></span>
      </div>
      <p v-else><InlineText :text="block.text" /></p>
    </template>
  </div>
</template>
