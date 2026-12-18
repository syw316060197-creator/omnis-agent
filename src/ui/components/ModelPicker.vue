<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, useId, watch } from 'vue'
import { Check, ChevronDown, LoaderCircle, RefreshCw } from 'lucide-vue-next'

const props = withDefaults(defineProps<{
  modelValue: string
  options: string[]
  label: string
  id?: string
  maxlength?: number
  placeholder?: string
  readonly?: boolean
  disabled?: boolean
  showFetch?: boolean
  fetching?: boolean
  fetchDisabled?: boolean
  required?: boolean
}>(), {
  id: undefined,
  maxlength: 200,
  placeholder: '跟随当前连接',
  readonly: false,
  disabled: false,
  showFetch: false,
  fetching: false,
  fetchDisabled: false,
  required: false,
})

const emit = defineEmits<{ 'update:modelValue': [value: string]; fetch: [show: () => void] }>()
const generatedId = useId().replaceAll(':', '')
const id = computed(() => props.id || 'model-picker-' + generatedId)
const listId = computed(() => props.id === 'model-id' ? 'model-results' : id.value + '-options')
const host = ref<HTMLElement | null>(null)
const input = ref<HTMLInputElement | null>(null)
const list = ref<HTMLElement | null>(null)
const open = ref(false)
const filter = ref('')
const highlighted = ref(-1)
const menuStyle = ref<Record<string, string>>({})
const listPointerDown = ref(false)
const options = computed(() => {
  const query = filter.value.trim().toLocaleLowerCase()
  return props.options.filter(value => value.toLocaleLowerCase().includes(query))
})
const listVisible = computed(() => open.value && !props.readonly && !props.disabled && props.options.length > 0)
const canFetch = computed(() => !props.disabled && !props.fetching && !props.fetchDisabled)

function positionList() {
  const field = input.value?.getBoundingClientRect?.()
  if (!field || !list.value) return
  const viewportWidth = document.documentElement?.clientWidth || window.innerWidth
  const viewportHeight = document.documentElement?.clientHeight || window.innerHeight
  if (field.bottom <= 0 || field.top >= viewportHeight) { close(); return }
  const width = Math.min(field.width, Math.max(0, viewportWidth - 16))
  const left = Math.min(Math.max(8, field.left), Math.max(8, viewportWidth - width - 8))
  const desiredHeight = Math.min(260, Math.max(120, viewportHeight * 0.55))
  const above = Math.max(0, field.top - 12)
  const below = Math.max(0, viewportHeight - field.bottom - 12)
  const opensUp = below < Math.min(desiredHeight, 180) && above > below
  const room = opensUp ? above : below
  const height = Math.min(desiredHeight, room)
  const top = opensUp ? field.top - 4 : field.bottom + 4
  menuStyle.value = { left: left + 'px', top: top + 'px', width: width + 'px', maxHeight: height + 'px', transform: opensUp ? 'translateY(-100%)' : 'none' }
}

function close() {
  open.value = false
  filter.value = ''
  highlighted.value = -1
}

function openList() {
  if (props.readonly || props.disabled || !props.options.length) return
  if (!open.value) {
    filter.value = ''
    highlighted.value = -1
  }
  open.value = true
  void nextTick(positionList)
}

function openAll() {
  if (props.readonly || props.disabled || !props.options.length) return
  filter.value = ''
  highlighted.value = -1
  open.value = true
  void nextTick(positionList)
}

function requestModels() {
  if (!canFetch.value || !input.value) return
  const field = input.value
  field.focus({ preventScroll: true })
  emit('fetch', () => {
    // A slow response must not move focus back from another field.
    if (input.value === field && document.activeElement === field) openAll()
  })
}

function toggleList() {
  if (listVisible.value) close()
  else openList()
  input.value?.focus({ preventScroll: true })
}

function inputValue(event: Event) {
  if (props.readonly || props.disabled) return
  const value = (event.target as HTMLInputElement).value
  emit('update:modelValue', value)
  filter.value = value.trim().toLocaleLowerCase()
  highlighted.value = -1
  open.value = true
}

function select(value: string) {
  if (props.readonly || props.disabled) return
  emit('update:modelValue', value)
  close()
  input.value?.focus({ preventScroll: true })
}

function choiceId(index: number) { return props.id === 'model-id' ? 'model-choice-' + index : id.value + '-choice-' + index }

function move(key: string) {
  const count = options.value.length
  if (!count) return
  if (!listVisible.value) openList()
  const current = Math.max(0, highlighted.value)
  if (key === 'ArrowDown') highlighted.value = highlighted.value < 0 ? 0 : (highlighted.value + 1) % count
  else if (key === 'ArrowUp') highlighted.value = highlighted.value <= 0 ? count - 1 : highlighted.value - 1
  else if (key === 'PageDown') highlighted.value = Math.min(count - 1, current + Math.max(1, Math.floor((list.value?.clientHeight || 240) / 38) - 1))
  else if (key === 'PageUp') highlighted.value = Math.max(0, current - Math.max(1, Math.floor((list.value?.clientHeight || 240) / 38) - 1))
  else if (key === 'Home') highlighted.value = 0
  else if (key === 'End') highlighted.value = count - 1
  void nextTick(() => list.value?.children[highlighted.value]?.scrollIntoView?.({ block: 'nearest' }))
}

function keydown(event: KeyboardEvent) {
  if (event.isComposing || props.disabled || props.readonly) return
  if (event.key === 'Escape' && listVisible.value) {
    event.preventDefault(); event.stopPropagation(); close(); return
  }
  if (event.key === 'Enter') {
    event.preventDefault()
    const choice = listVisible.value ? options.value[highlighted.value] : undefined
    if (choice) select(choice)
    else close()
    return
  }
  if (['ArrowDown', 'ArrowUp'].includes(event.key) && !listVisible.value) {
    event.preventDefault()
    openList()
  }
  if (listVisible.value && ['ArrowDown', 'ArrowUp', 'PageDown', 'PageUp', 'Home', 'End'].includes(event.key)) {
    event.preventDefault()
    move(event.key)
  }
}

function focusOut(event: FocusEvent) {
  const next = event.relatedTarget as Node | null
  if (next && list.value?.contains(next)) return
  if (!next && listPointerDown.value) return
  listPointerDown.value = false
  close()
}

function pointInList(event: PointerEvent) {
  const rect = list.value?.getBoundingClientRect?.()
  return !!rect && event.clientX >= rect.left && event.clientX <= rect.right && event.clientY >= rect.top && event.clientY <= rect.bottom
}

function outsidePointer(event: PointerEvent) {
  const target = event.target as Node | null
  if (target && (host.value?.contains(target) || list.value?.contains(target))) { listPointerDown.value = true; return }
  if (pointInList(event)) { listPointerDown.value = true; return }
  listPointerDown.value = false
  close()
}

function releasePointer() {
  if (!listPointerDown.value) return
  setTimeout(() => {
    listPointerDown.value = false
    if (document.activeElement !== input.value) close()
  }, 0)
}

function cancelPointer() {
  listPointerDown.value = false
  const active = document.activeElement as Node | null
  if (active !== input.value && !host.value?.contains(active) && !list.value?.contains(active)) close()
}

function reposition() { if (listVisible.value) positionList() }
watch(listVisible, visible => {
  if (!visible) {
    if (open.value) close()
    return
  }
  void nextTick(positionList)
}, { flush: 'post' })
onMounted(() => {
  document.addEventListener?.('pointerdown', outsidePointer, true)
  document.addEventListener?.('pointerup', releasePointer, true)
  document.addEventListener?.('pointercancel', cancelPointer, true)
  window.addEventListener?.('resize', reposition)
  window.addEventListener?.('scroll', reposition, true)
})
onBeforeUnmount(() => {
  document.removeEventListener?.('pointerdown', outsidePointer, true)
  document.removeEventListener?.('pointerup', releasePointer, true)
  document.removeEventListener?.('pointercancel', cancelPointer, true)
  window.removeEventListener?.('resize', reposition)
  window.removeEventListener?.('scroll', reposition, true)
})

defineExpose({ focus: () => input.value?.focus({ preventScroll: true }), open: openList, openAll })
</script>

<template>
  <div ref="host" class="model-picker-control" @focusout="focusOut">
    <label :for="id">{{ label }}</label>
    <div class="model-input-row" :class="{ 'has-models': options.length && showFetch && !readonly }">
      <input :id="id" ref="input" :value="modelValue" :readonly="readonly" :disabled="disabled" :required="required" role="combobox" aria-autocomplete="list" :aria-expanded="listVisible" :aria-controls="listVisible ? listId : undefined" :aria-activedescendant="listVisible && highlighted >= 0 ? choiceId(highlighted) : undefined" :aria-label="label" :placeholder="placeholder" :maxlength="maxlength" autocomplete="off" spellcheck="false" @click="openList" @input="inputValue" @keydown="keydown" />
      <div v-if="!readonly && (options.length || showFetch)" class="model-input-buttons">
        <button v-if="options.length" type="button" :disabled="disabled" aria-label="展开模型列表" :aria-expanded="listVisible" @mousedown.prevent @click="toggleList"><ChevronDown :size="16" /></button>
        <button v-if="showFetch" type="button" title="获取模型列表" :aria-label="id === 'model-id' ? '获取模型列表' : '获取' + label + '列表'" :aria-busy="fetching" :disabled="!canFetch" @mousedown.prevent @click="requestModels"><LoaderCircle v-if="fetching" class="settings-spin" :size="16" /><RefreshCw v-else :size="16" /></button>
      </div>
    </div>
    <Teleport to="body">
      <ul v-if="listVisible" :id="listId" ref="list" class="model-picker-list" role="listbox" :aria-label="label + '可用模型'" :style="menuStyle">
        <li v-for="(option, index) in options" :id="choiceId(index)" :key="option" role="option" :aria-selected="option === modelValue" :class="{ highlighted: highlighted === index }" @click="select(option)">{{ option }}<Check v-if="option === modelValue" :size="14" /></li>
        <li v-if="!options.length" class="muted" role="presentation">没有匹配项，可直接使用输入的 ID。</li>
      </ul>
    </Teleport>
  </div>
</template>

<style scoped>
.model-picker-control { min-width: 0; }
.model-picker-control > label { display: block; margin-bottom: 6px; }
.model-picker-list { position: fixed; z-index: 120; box-sizing: border-box; overflow-x: hidden; overflow-y: auto; overscroll-behavior-y: contain; -webkit-overflow-scrolling: touch; touch-action: pan-y; margin: 0; padding: 4px; list-style: none; border: 1px solid var(--line-strong, #cbd5e1); border-radius: 9px; background: #fff; box-shadow: 0 6px 22px #10182f26; }
.model-picker-list li { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-width: 0; padding: 8px 9px; border-radius: 5px; color: var(--ink, #172033); font-size: 12px; line-height: 1.5; overflow-wrap: anywhere; word-break: break-word; }
.model-picker-list li svg { flex: none; }
.model-picker-list [role="option"] { cursor: pointer; }
.model-picker-list [aria-selected="true"] { color: var(--accent, #5654c8); font-weight: 600; }
.model-picker-list [role="option"]:hover, .model-picker-list .highlighted { background: #f0f0ff; }
</style>
