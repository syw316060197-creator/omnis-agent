import { ref, shallowRef } from 'vue'
import type { ArchivistJob, ArchivistOverview, ArchivistSettings } from '../shared/archivist'
import type { LayeredMemory, MemoryCuration, MemoryKnowledgeOverview, MemoryReviewRequest, MemoryRevision, MemorySkillCandidate, MemoryTaskRecallOverride, MemoryTaskRecallState } from '../shared/memory-layers'
import { api, errorText } from './api'
import { requestId } from './state'

export function useMemories(request: typeof api = api) {
  const memories = shallowRef<LayeredMemory[]>([]), overview = shallowRef<ArchivistOverview | null>(null), knowledge = shallowRef<MemoryKnowledgeOverview | null>(null), recall = shallowRef<MemoryTaskRecallState | null>(null)
  const loading = ref(false), busy = ref(''), error = ref(''), notice = ref(''), query = ref(''), searchScope = ref<'workspace' | 'personal'>('workspace')
  const history = shallowRef<Record<string, MemoryRevision[]>>({}), pendingChanges = new Map<string, string>()
  let workspace: string | null = null, session: string | null = null, scope = 0, load = 0, overviewLoad = 0, recallLoad = 0, action = 0, disposed = false
  function memoriesPath(workspaceId: string, search: string, selectedScope: 'workspace' | 'personal' = 'workspace') {
    if (selectedScope === 'personal') return `/memory-knowledge/search?workspaceId=${encodeURIComponent(workspaceId)}&q=${encodeURIComponent(search.trim())}&scope=personal`
    const base = `/memories?workspaceId=${encodeURIComponent(workspaceId)}`
    return search.trim() ? `${base}&q=${encodeURIComponent(search.trim())}` : base
  }
  function setScope(workspaceId: string | null, sessionId: string | null) { scope++; load++; overviewLoad++; recallLoad++; action++; workspace = workspaceId; session = sessionId; searchScope.value = 'workspace'; memories.value = []; overview.value = null; knowledge.value = null; recall.value = null; history.value = {}; loading.value = false; busy.value = ''; error.value = ''; notice.value = '' }
  function setSearchScope(value: 'workspace' | 'personal') { searchScope.value = value }
  async function refresh() {
    if (!workspace || disposed) return
    const epoch = scope, sequence = ++load, overviewSequence = ++overviewLoad, actionAtStart = action, mutationInFlight = !!busy.value, searchAtStart = query.value, searchScopeAtStart = searchScope.value
    const currentMemory = () => !disposed && epoch === scope && sequence === load
    const currentOverview = () => !disposed && epoch === scope && overviewSequence === overviewLoad
    loading.value = true
    const [memoryResult, overviewResult, knowledgeResult] = await Promise.allSettled([
      request<LayeredMemory[]>(memoriesPath(workspace, searchAtStart, searchScopeAtStart)),
      request<ArchivistOverview>(`/archivist?workspaceId=${encodeURIComponent(workspace)}`),
      request<MemoryKnowledgeOverview>(`/memory-knowledge?workspaceId=${encodeURIComponent(workspace)}`),
    ])
    if (currentMemory() && memoryResult.status === 'fulfilled') memories.value = memoryResult.value
    if (currentOverview() && overviewResult.status === 'fulfilled') overview.value = overviewResult.value
    if (currentOverview() && knowledgeResult.status === 'fulfilled') knowledge.value = knowledgeResult.value
    if (!mutationInFlight && action === actionAtStart) {
      const failure = currentMemory() && memoryResult.status === 'rejected' ? memoryResult.reason
        : currentOverview() && overviewResult.status === 'rejected' ? overviewResult.reason
          : currentOverview() && knowledgeResult.status === 'rejected' ? knowledgeResult.reason : undefined
      if (failure !== undefined) error.value = errorText(failure)
      else if ((currentMemory() && memoryResult.status === 'fulfilled') || (currentOverview() && overviewResult.status === 'fulfilled')) error.value = ''
    }
    if (currentMemory()) loading.value = false
  }
  async function search(value: string, selectedScope: 'workspace' | 'personal' = searchScope.value) {
    query.value = value.slice(0, 256)
    searchScope.value = selectedScope
    if (!workspace || disposed) return
    const epoch = scope, sequence = ++load, actionAtStart = action, mutationInFlight = !!busy.value, searchAtStart = query.value
    const current = () => !disposed && epoch === scope && sequence === load
    loading.value = true
    try {
      const data = await request<LayeredMemory[]>(memoriesPath(workspace, searchAtStart, selectedScope))
      if (current()) { memories.value = data; if (!mutationInFlight && action === actionAtStart) error.value = '' }
    } catch (cause) { if (current() && !mutationInFlight && action === actionAtStart) error.value = errorText(cause) }
    finally { if (current()) loading.value = false }
  }
  async function refreshTaskRecall() {
    if (!workspace || !session || disposed) return null
    const selectedWorkspace = workspace, selectedSession = session, epoch = scope, sequence = ++recallLoad
    try {
      const data = await request<MemoryTaskRecallState>(`/memory-knowledge/recall?workspaceId=${encodeURIComponent(selectedWorkspace)}&sessionId=${encodeURIComponent(selectedSession)}`)
      if (!disposed && epoch === scope && sequence === recallLoad && selectedWorkspace === workspace && selectedSession === session && data.workspaceId === workspace && data.sessionId === session) recall.value = data
      return data
    } catch (cause) { if (!disposed && epoch === scope && sequence === recallLoad && selectedWorkspace === workspace && selectedSession === session) error.value = errorText(cause); return null }
  }
  function setTaskRecall(id: string, changes: Partial<Pick<MemoryTaskRecallOverride, 'excluded' | 'includePersonal'>> & { correction?: string | null }) {
    const selectedWorkspace = workspace, selectedSession = session
    if (!selectedWorkspace || !selectedSession) return Promise.resolve(null)
    return mutate(`recall:${id}`, () => request<MemoryTaskRecallState>(`/memory-knowledge/recall/${encodeURIComponent(selectedSession)}/${encodeURIComponent(id)}`, { method: 'PATCH', body: { workspaceId: selectedWorkspace, ...changes } }), data => {
      recall.value = data
      notice.value = changes.correction === null ? '已清除下一任务的临时纠正。' : changes.correction ? '已保存下一任务的临时纠正；该任务领取后即不再带入后续任务。' : changes.excluded === true ? '下一任务将排除此记忆。' : changes.includePersonal === true ? '下一任务将使用此个人偏好。' : '下一任务的记忆选择已更新。'
    })
  }
  function curate(id: string, changes: Partial<Pick<MemoryCuration, 'layer' | 'priority' | 'pinned' | 'scope' | 'excludedFromRecall'>> & { expiresAt?: string | null }) {
    const selectedWorkspace = workspace
    if (!selectedWorkspace) return Promise.resolve(null)
    return mutate(`curate:${id}`, () => request<LayeredMemory>(`/memory-knowledge/memories/${encodeURIComponent(id)}`, { method: 'PATCH', body: { workspaceId: selectedWorkspace, ...changes } }), row => {
      memories.value = memories.value.map(item => item.id === id ? row : item)
      if (knowledge.value) knowledge.value = { ...knowledge.value, memories: knowledge.value.memories.map(item => item.id === id ? row : item) }
      notice.value = '记忆分类与优先级已保存。'
    })
  }
  function discover() {
    return mutate('discover', () => request<MemoryKnowledgeOverview>('/memory-knowledge/discover', { method: 'POST', body: { workspaceId: workspace } }), data => {
      knowledge.value = data
      memories.value = data.memories
      notice.value = '已从当前项目的重复来源中生成待审候选。'
    })
  }
  function review(candidate: MemorySkillCandidate, verdict: MemoryReviewRequest['verdict'], approved = false) {
    const selectedWorkspace = workspace
    const current = knowledge.value?.candidates.find(item => item.id === candidate.id)
    if (!selectedWorkspace || candidate.workspaceId !== selectedWorkspace || !candidate.sourceFingerprint || !current || current.stale
      || current.workspaceId !== selectedWorkspace || current.sourceFingerprint !== candidate.sourceFingerprint
      || current.name !== candidate.name || current.summary !== candidate.summary || current.skillMarkdown !== candidate.skillMarkdown
      || JSON.stringify(current.sources) !== JSON.stringify(candidate.sources)) return Promise.resolve(null)
    return mutate(`review:${candidate.id}`, () => request<MemorySkillCandidate>(`/memory-knowledge/candidates/${encodeURIComponent(candidate.id)}/review`, { method: 'POST', body: { workspaceId: selectedWorkspace, verdict, sourceFingerprint: current.sourceFingerprint, ...(verdict === 'accepted' ? { approved } : {}) } }), data => {
      if (knowledge.value) knowledge.value = { ...knowledge.value, candidates: knowledge.value.candidates.map(item => item.id === data.id ? data : item) }
      notice.value = data.capabilityId ? '已创建项目技能配方；你可以在能力工坊审阅。' : verdict === 'dismissed' ? '候选已记录为不采用。' : '已记录审阅结果。'
    })
  }
  async function mutate<T>(label: string, operation: () => Promise<T>, apply: (value: T) => void): Promise<T | null> {
    if (!workspace || disposed || busy.value) return null
    const epoch = scope, sequence = ++action, current = () => !disposed && epoch === scope && sequence === action
    load++; overviewLoad++; recallLoad++; loading.value = false; busy.value = label; error.value = ''; notice.value = ''
    try { const result = await operation(); if (!current()) return null; load++; apply(result); return result }
    catch (cause) { if (current()) error.value = errorText(cause); return null }
    finally { if (current()) busy.value = '' }
  }
  async function save(id: string, content: { title: string; content: string }) {
    const saved = await change(id, 'correct', content, row => {
      if (query.value.trim()) memories.value = memories.value.filter(item => item.id !== row.id)
      else memories.value = [row, ...memories.value.filter(item => item.id !== row.id)]
      notice.value = '长期记忆已更正，历史与来源已保留；可以撤销。'
    })
    if (saved && query.value.trim()) await search(query.value)
    return saved
  }
  function applyMemory(row: LayeredMemory) { memories.value = [row, ...memories.value.filter(item => item.id !== row.id)]; if (knowledge.value) knowledge.value = { ...knowledge.value, memories: knowledge.value.memories.map(item => item.id === row.id ? row : item) }; history.value = Object.fromEntries(Object.entries(history.value).filter(([id]) => id !== row.id)) }
  function change(id: string, actionName: 'correct' | 'forget' | 'restore' | 'undo', changes: Record<string, unknown> = {}, apply = applyMemory) {
    const selectedWorkspace = workspace, selectedScope = searchScope.value
    if (!selectedWorkspace) return Promise.resolve(null)
    const identity = JSON.stringify([selectedWorkspace, selectedScope, id, actionName, changes]), identityId = pendingChanges.get(identity) ?? requestId()
    pendingChanges.set(identity, identityId)
    return mutate(id, () => request<LayeredMemory>(`/memory-knowledge/memories/${encodeURIComponent(id)}/${actionName}`, { method: 'POST', body: { workspaceId: selectedWorkspace, ...(selectedScope === 'personal' ? { scope: 'personal' } : {}), ...changes, requestId: identityId } }), row => {
      pendingChanges.delete(identity); apply(row)
      if (actionName === 'forget') notice.value = '已忘记，后续停止使用；后台不会从旧来源重新提炼，可撤回。'
      else if (actionName === 'restore') notice.value = '已撤回忘记。来源失效或到期的内容仍不会召回。'
      else if (actionName === 'undo') notice.value = '已撤销上次修改，历史记录已保留。'
    })
  }
  function remove(id: string) { return change(id, 'forget') }
  function restore(id: string) { return change(id, 'restore') }
  function undo(id: string) { return change(id, 'undo') }
  async function loadHistory(id: string) {
    const selectedWorkspace = workspace, selectedScope = searchScope.value, epoch = scope, actionAtStart = action, mutationInFlight = !!busy.value
    if (!selectedWorkspace || disposed) return
    try {
      const rows = await request<MemoryRevision[]>(`/memory-knowledge/memories/${encodeURIComponent(id)}/history?workspaceId=${encodeURIComponent(selectedWorkspace)}${selectedScope === 'personal' ? '&scope=personal' : ''}`)
      if (!disposed && epoch === scope && actionAtStart === action && selectedScope === searchScope.value && !mutationInFlight) history.value = { ...history.value, [id]: rows }
    } catch (cause) { if (!disposed && epoch === scope && actionAtStart === action && selectedScope === searchScope.value && !mutationInFlight) error.value = errorText(cause) }
  }
  function applyJob(job: ArchivistJob) { if (overview.value) overview.value = { ...overview.value, jobs: [job, ...overview.value.jobs.filter(item => item.id !== job.id)] }; notice.value = '已读取主机确认的整理任务状态。' }
  function remember() { if (!session) return Promise.resolve(null); const id = session; return mutate('remember', () => request<ArchivistJob>(`/sessions/${encodeURIComponent(id)}/remember`, { method: 'POST' }), applyJob) }
  function jobAction(id: string, operation: 'cancel' | 'retry') { return mutate(id, () => request<ArchivistJob>(`/archivist/jobs/${encodeURIComponent(id)}/${operation}`, { method: 'POST' }), applyJob) }
  function saveSettings(settings: ArchivistSettings) { return mutate('settings', () => request<ArchivistSettings>('/archivist/settings', { method: 'PATCH', body: settings }), data => { if (overview.value) overview.value = { ...overview.value, settings: data }; notice.value = '记忆整理设置已保存。' }) }
  function dispose() { disposed = true; scope++; load++; overviewLoad++; recallLoad++; action++ }
  return { memories, overview, knowledge, recall, history, loading, busy, error, notice, query, searchScope, setScope, setSearchScope, refresh, search, refreshTaskRecall, setTaskRecall, save, curate, discover, review, remove, restore, undo, loadHistory, remember, jobAction, saveSettings, dispose }
}
