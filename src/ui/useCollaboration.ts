import { onBeforeUnmount, ref, watch, type Ref } from 'vue'
import type { CollaborationDetail } from '../shared/collaboration'
import type { SessionDetail } from '../shared/types'
import { api, ApiError, errorText } from './api'

/** Child evidence belongs to the selected parent turn, never to the message stream. */
export function useCollaboration(sessionId: Ref<string | null>, detail: Ref<SessionDetail | null>, authenticated: Ref<boolean>, onFailure: (cause: unknown) => void) {
  const details = ref<Record<string, CollaborationDetail>>({})
  const loading = ref<Record<string, boolean>>({})
  const errors = ref<Record<string, string>>({})
  interface Read { again: boolean; controller: AbortController }
  const reads = new Map<string, Read>()
  let generation = 0, stopped = false
  const parents = () => authenticated.value && detail.value?.session.id === sessionId.value ? detail.value.turns.filter(turn => turn.collaboration === true) : []
  const owns = (turnId: string) => parents().some(turn => turn.id === turnId)
  function reset() {
    generation++
    for (const read of reads.values()) read.controller.abort()
    reads.clear(); details.value = {}; loading.value = {}; errors.value = {}
  }
  async function refresh(turnId?: string) {
    const ids = turnId ? (owns(turnId) ? [turnId] : []) : parents().map(turn => turn.id)
    await Promise.all(ids.map(load))
  }
  async function load(turnId: string): Promise<void> {
    const existing = reads.get(turnId)
    if (existing) { existing.again = true; return }
    const selected = sessionId.value, epoch = generation
    const read: Read = { again: false, controller: new AbortController() }
    const current = () => !stopped && generation === epoch && sessionId.value === selected && reads.get(turnId) === read && owns(turnId)
    reads.set(turnId, read); loading.value = { ...loading.value, [turnId]: true }
    try {
      do {
        read.again = false
        try {
          const result = await api<CollaborationDetail>(`/turns/${encodeURIComponent(turnId)}/collaboration`, { signal: AbortSignal.any([read.controller.signal, AbortSignal.timeout(15000)]) })
          if (!current()) return
          if (result.turnId !== turnId) throw new Error('协作详情与当前任务不匹配，请重新加载。')
          details.value = { ...details.value, [turnId]: result }
          const next = { ...errors.value }; delete next[turnId]; errors.value = next
        } catch (cause) {
          if (!current()) return
          errors.value = { ...errors.value, [turnId]: errorText(cause) }
          // Only a current credential failure can unpair the workbench.
          if (cause instanceof ApiError && cause.status === 401) onFailure(cause)
        }
      } while (read.again && current())
    } finally {
      if (reads.get(turnId) === read) {
        reads.delete(turnId)
        const next = { ...loading.value }; delete next[turnId]; loading.value = next
      }
    }
  }
  watch([sessionId, authenticated], reset, { flush: 'sync' })
  watch(() => parents().map(turn => [turn.id, turn.status] as const), (next, previous = []) => {
    const before = new Map(previous), visible = new Set(next.map(([id]) => id))
    for (const [id, read] of reads) if (!visible.has(id)) { read.controller.abort(); reads.delete(id) }
    details.value = Object.fromEntries(Object.entries(details.value).filter(([id]) => visible.has(id)))
    loading.value = Object.fromEntries(Object.entries(loading.value).filter(([id]) => visible.has(id)))
    errors.value = Object.fromEntries(Object.entries(errors.value).filter(([id]) => visible.has(id)))
    for (const [id, status] of next) if (!before.has(id) || before.get(id) !== status) void load(id)
  }, { flush: 'sync' })
  onBeforeUnmount(() => { stopped = true; reset() })
  return { details, loading, errors, refresh, reset }
}
